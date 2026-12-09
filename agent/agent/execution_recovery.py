"""Observations for the existing SDK coordinator, not a second agent runtime."""
from __future__ import annotations

import httpx
import re
from datetime import datetime

from .diagnostics import public_diagnostic_text
from .execution_failure import normalize_execution_failure, execution_failure
from .runtime_control import RunInterrupted
from .task_report import saved_outputs

_PAID = {'llm', 'image.generate', 'image.edit'}
_READ_ONLY_TOOL_PREFIXES = ('get_', 'list_', 'read_', 'view_', 'compare_', 'search_', 'query_', 'find_', 'validate_')


def _recorded_before_resume(issue, run):
    """Only authoritative, timezone-aware timestamps establish causal order."""
    def timestamp(value):
        if not isinstance(value, str):
            return None
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            return None
        return parsed if parsed.tzinfo is not None else None
    failed_at, resumed_at = timestamp(issue.get('createdAt')), timestamp(run.get('createdAt'))
    return failed_at is not None and resumed_at is not None and failed_at <= resumed_at


def resume_context(snapshot, workspace, run, *, activity_reader=None):
    goal = workspace.get('goal') or {}
    if run.get('goalId') and (goal.get('id') != run['goalId'] or goal.get('status') == 'stopped'):
        raise RunInterrupted('The goal was stopped or replaced. Existing results are preserved.' if run.get('locale') == 'en'
                             else '当前目标已停止或被替换，保留已有结果。')
    events = set(run.get('resumeEventIds') or [])
    triggers = {event.get('runId') for event in workspace.get('events', []) if event.get('id') in events}
    triggers.add(run.get('parentRunId') if run.get('operation') == 'resume' else run['id'])
    triggers.discard(None)
    runs = [row for row in snapshot.get('runs', []) if not run.get('goalId') or row.get('goalId') == run['goalId']]
    related = set(triggers)|{run['id']}
    for _ in runs:
        children = {row['id'] for row in runs if row.get('parentRunId') in related}
        if children <= related: break
        related.update(children)
    related_work = [row for row in runs if row['id'] in related and row.get('operation') in {'execute','generate','delegate','export'}]
    records = [row for row in snapshot.get('nodeRuns', []) if row.get('runId') in related]
    task_id = (snapshot.get('task') or {}).get('id') or run.get('taskId')
    ancestors = set()
    if run.get('operation') == 'resume' and run.get('goalId'):
        by_id = {row['id']: row for row in snapshot.get('runs', [])}
        parent_id = run.get('parentRunId')
        while parent_id and parent_id != run['id'] and parent_id not in ancestors:
            parent = by_id.get(parent_id)
            if (not parent or parent.get('goalId') != run['goalId']
                    or parent.get('taskId') is not None and parent['taskId'] != task_id):
                break
            ancestors.add(parent_id)
            parent_id = parent.get('parentRunId')
    resolved, tool_issues = set(), []
    # Tool admission can fail before there is an execute run or node record.
    # Activity reads the complete persisted issue history, independent of native
    # message compaction and conversation-event pagination.
    if activity_reader and task_id and goal.get('id'):
        try:
            activity = activity_reader(task_id, goal['id'])
        except httpx.HTTPError:
            activity = None  # Without an authoritative resolution, retain the original failure.
        if isinstance(activity,dict) and activity.get('goalId') == goal['id']:
            resolved = {(issue.get('id'),issue.get('runId')) for issue in activity.get('issues', [])
                        if issue.get('state') == 'resolved'}
            tool_issues = [issue for issue in activity.get('issues', [])
                           if issue.get('runId') in related | ancestors and issue.get('toolCallId')
                           and (issue.get('runId') not in ancestors or _recorded_before_resume(issue, run))
                           and issue.get('id') == f"tool:{issue['runId']}:{issue['toolCallId']}"
                           and issue.get('submission') in {'not_sent', 'unknown'}
                           and not str(issue.get('toolName') or '').startswith(_READ_ONLY_TOOL_PREFIXES)
                           # Legacy generic errors without a tool identity do
                           # not establish that any write was attempted.
                           and not (issue.get('code') == 'TOOL_FAILED' and issue.get('submission') == 'unknown'
                                    and not issue.get('toolName'))
                           # This rejection already has a dedicated delivery
                           # scope/status-only closure path. Replaying its plan
                           # payload would undo that protection.
                           and not (issue.get('code') == 'DELIVERY_SCOPE_CHANGED' and issue.get('submission') == 'not_sent')
                           # A refused admission that points at another unknown
                           # request is settled by current project activity,
                           # rather than being a second uncertain paid request.
                           and issue.get('code') != 'EXECUTION_UNCONFIRMED'
                           and isinstance(issue.get('code'), str)
                           and re.fullmatch(r'[A-Z][A-Z0-9_]{0,63}', issue['code'])]
    failures, unknown, uncertain_records = [], set(), set()
    recovered_attempts = 0
    for row in records:
        if row.get('status')=='running':continue
        problem=normalize_execution_failure(row)
        if not problem:continue
        if problem['recovery'] != 'verify' and (row.get('id'), row.get('runId')) in resolved:
            recovered_attempts += 1
            continue
        paid = row.get('nodeType') in _PAID
        if row.get('nodeId'): problem = {**problem,'nodeId':row['nodeId']}
        failures.append(problem)
        if problem['recovery'] == 'verify':
            uncertain_records.add(row.get('runId'))
        if paid and row.get('nodeId') and (row.get('status') == 'unknown' or problem['recovery'] == 'verify'):
            unknown.add(row['nodeId'])
    recorded_runs = {row.get('runId') for row in records if row.get('status') in {'failed','unknown'}}
    nodes={node['id']:node for node in snapshot.get('task',{}).get('graph',{}).get('nodes',[])}
    for row in related_work:
        if row.get('status') not in {'failed','unknown'}: continue
        if (row['id'] in recorded_runs and not row.get('dispatchUnconfirmed')
                and (row['status'] != 'unknown' or row['id'] in uncertain_records)):continue
        paid_ids=[ident for ident in row.get('imageNodeIds') or [] if nodes.get(ident,{}).get('type') in _PAID or ident not in nodes]
        problem=normalize_execution_failure(row,paid=bool(paid_ids))
        if problem:
            if problem['recovery'] != 'verify' and (row['id'], row['id']) in resolved:
                recovered_attempts += 1
                continue
            failures.append(problem)
            if problem['recovery']=='verify':unknown.update(paid_ids)
    seen_tools = set()
    for issue in tool_issues:
        identity = (issue['runId'], issue['toolCallId'])
        if identity in seen_tools:
            continue
        seen_tools.add(identity)
        # An optimistic resolution cannot establish the outcome of an unknown
        # write. Only definite not-sent rejections can be settled this way.
        if issue.get('state') == 'resolved' and issue['submission'] == 'not_sent':
            recovered_attempts += 1
            continue
        verify = issue['submission'] == 'unknown'
        failures.append({'schemaVersion': 1, 'code': issue['code'],
                         'category': 'submission_unknown' if verify else 'input',
                         'phase': 'execution' if verify else 'validation',
                         'submission': issue['submission'], 'recovery': 'verify' if verify else 'repair',
                         'message': public_diagnostic_text(issue.get('message') or issue['code'])[:1000],
                         'toolName': issue.get('toolName'),
                         'runId': issue['runId'], 'toolCallId': issue['toolCallId']})
    # Include active work for the same goal, even if a different child woke us.
    pending = any(row['id'] != run['id'] and row.get('status') in {'queued','running'} for row in runs)
    waiting_user = goal.get('status') == 'waiting_user' or any(q.get('status') == 'open' for q in goal.get('questions') or [])
    mode = ('review' if run.get('deliveryReview') else 'verify' if unknown or any(f['recovery']=='verify' for f in failures)
            else 'repair' if failures else 'continue')
    return {'mode':mode,'goalId':goal.get('id'),'goalStatus':goal.get('status'),
            'hasExecutionWork':any(row.get('operation') in {'execute','generate','delegate','export'} for row in runs),
            'hasRelatedExecutionWork':bool(related_work),
            'savedOutputs':saved_outputs(snapshot, related), 'recoveredAttempts': recovered_attempts,
            'resolvedToolCalls': [{'runId': issue['runId'], 'toolCallId': issue['toolCallId']} for issue in tool_issues
                                  if issue.get('state') == 'resolved' and issue['submission'] == 'not_sent'],
            'summaryRevision': [workspace.get('semanticRevision'), snapshot.get('task', {}).get('revision'),
                next((m.get('id') for m in reversed(snapshot.get('task', {}).get('messages', [])) if m.get('role')=='user'), None)],
            'triggerRunIds':sorted(triggers),
            'relatedRunIds':sorted(related | ancestors), 'ancestorRunIds': sorted(ancestors),
            'observedAncestorToolCalls': [{'runId': issue['runId'], 'toolCallId': issue['toolCallId']}
                                          for issue in tool_issues if issue['runId'] in ancestors],
            'eligibleAncestorToolCalls': [{'runId': issue['runId'], 'toolCallId': issue['toolCallId']}
                                          for issue in tool_issues if issue['runId'] in ancestors and issue['submission'] == 'not_sent'],
            'failures':failures,'unknownNodeIds':sorted(unknown),
            'successfulNodeIds':sorted({row['nodeId'] for row in records if row.get('status')=='succeeded' and not row.get('stale')}),
            'pending':pending,'waitingUser':waiting_user,
            'questions':[q for q in goal.get('questions') or [] if q.get('status')=='open']}


def recover_tool_error(exc, request):
    """Native ToolErrorMiddleware hook: expose known input errors, never replay."""
    from langchain_core.tools import ToolException
    from .image_model import UnknownSubmission
    if isinstance(exc,(RunInterrupted,UnknownSubmission)) or not isinstance(exc,(ValueError,KeyError,FileNotFoundError,ToolException)):
        return None
    # Paid/dispatch tools handle their known pre-submission failures explicitly.
    # Unexpected exceptions here cannot prove whether a side effect happened.
    if request.tool_call['name'] in {'run_nodes','edit_canvas_image','execute_nodes','export_results'}:
        return None
    import json
    problem=execution_failure(exc,phase='validation')
    return json.dumps({'failure':problem,'instruction':'Inspect current state and actual inputs. Correct within the user goal, then validate. Do not blindly replay writes or change user constraints.'},ensure_ascii=False)

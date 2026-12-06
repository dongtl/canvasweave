"""Observations for the existing SDK coordinator, not a second agent runtime."""
from __future__ import annotations

from .execution_failure import normalize_execution_failure, execution_failure
from .runtime_control import RunInterrupted

_PAID = {'llm', 'image.generate', 'image.edit'}


def resume_context(snapshot, workspace, run):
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
    outcomes = [row for row in related_work if row.get('operation') != 'export']
    records = [row for row in snapshot.get('nodeRuns', []) if row.get('runId') in related]
    latest = {row.get('nodeId'):row for row in records if row.get('nodeId')}
    failures, unknown = [], set()
    for row in records:
        if row.get('status')=='running':continue
        problem=normalize_execution_failure(row)
        if not problem:continue
        newer = latest.get(row.get('nodeId')) or {}
        if problem['recovery']!='verify' and newer.get('status')=='succeeded' and not newer.get('stale'):
            continue
        paid = row.get('nodeType') in _PAID
        if row.get('nodeId'): problem = {**problem,'nodeId':row['nodeId']}
        failures.append(problem)
        if paid and row.get('nodeId') and (row.get('status') == 'unknown' or problem['recovery'] == 'verify'):
            unknown.add(row['nodeId'])
    recorded_runs = {row.get('runId') for row in records if row.get('status') in {'failed','unknown'}}
    nodes={node['id']:node for node in snapshot.get('task',{}).get('graph',{}).get('nodes',[])}
    for row in outcomes:
        if row.get('status') not in {'failed','unknown'}: continue
        if row['id'] in recorded_runs and not row.get('dispatchUnconfirmed'):continue
        paid_ids=[ident for ident in row.get('imageNodeIds') or [] if nodes.get(ident,{}).get('type') in _PAID or ident not in nodes]
        problem=normalize_execution_failure(row,paid=bool(paid_ids))
        if problem:
            failures.append(problem)
            if problem['recovery']=='verify':unknown.update(paid_ids)
    # Include active work for the same goal, even if a different child woke us.
    pending = any(row['id'] != run['id'] and row.get('status') in {'queued','running'} for row in runs)
    waiting_user = goal.get('status') == 'waiting_user' or any(q.get('status') == 'open' for q in goal.get('questions') or [])
    mode = ('review' if run.get('deliveryReview') else 'verify' if unknown or any(f['recovery']=='verify' for f in failures)
            else 'repair' if failures else 'continue')
    return {'mode':mode,'goalId':goal.get('id'),'goalStatus':goal.get('status'),
            'hasExecutionWork':any(row.get('operation') in {'execute','generate','delegate','export'} for row in runs),
            'hasRelatedExecutionWork':bool(related_work),
            'triggerRunIds':sorted(triggers),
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

"""Classify repeated, still-open preflight rejections in the native checkpoint."""
import json

from langchain_core.messages import ToolMessage

from .activity_evidence import GOAL_REJECTION_FIELDS
from .business import GOAL_FIELD_HINTS, acceptance_field_error


def first_rejected_field(text):
    try:
        problem = json.loads(text)['problem']
        item = problem['details']['fieldErrors'][0]
        if problem['code'] == 'INVALID_GOAL':
            path = item['path']
            return path if path in GOAL_FIELD_HINTS or path == 'goal' else None
        field = acceptance_field_error(item['path'], item['code'])
    except (ValueError, TypeError, KeyError, IndexError):
        return None
    return field['path'] if field else None


def _signature(row):
    problem = row['problem']
    code, scope = problem.get('code'), problem.get('scope')
    if row['toolName'] == 'update_task_goal':
        if code == 'DELIVERY_SCOPE_CHANGED':
            scope = (problem.get('details') or {}).get('currentScopeHash')
        elif code in ('GOAL_NOT_READY', 'DELIVERY_NOT_READY', 'DELIVERY_REVIEW_ONLY'):
            scope = code  # Optional arguments do not change the refused transition or review policy.
        elif code == 'INVALID_GOAL' and row.get('rejectionField') in GOAL_FIELD_HINTS:
            scope = row['rejectionField']
        else:
            scope = GOAL_REJECTION_FIELDS.get(code, scope)
    return row['toolName'], scope, code, row.get('rejectionField')


def current_rejections(messages, evidence, owner):
    """Diagnostic reads and unrelated saved writes cannot advance an old stall."""
    signatures = set()
    for message in reversed(messages):
        if not isinstance(message, ToolMessage):
            break
        row = evidence.get(f'{owner}:{message.tool_call_id}', {})
        if row.get('rejectionBatch') and row.get('state') == 'open':
            signatures.add(_signature(row))
    return signatures


def rejection_rounds(evidence, recovery, owner, signatures):
    """Use the reconciled API/local failures so a saved correction wins."""
    batches = {}
    most = 0
    for problem in recovery.get('failures', []):
        if problem.get('runId') != owner or problem.get('submission') != 'not_sent':
            continue
        row = evidence.get(f"{owner}:{problem.get('toolCallId')}", {})
        batch = row.get('rejectionBatch')
        if not batch or row.get('goalId') != recovery.get('goalId') or row.get('state') != 'open':
            continue
        key = _signature(row)
        if signatures is not None and key not in signatures:
            continue
        rounds = batches.setdefault(key, set())
        rounds.add(batch)
        most = max(most, len(rounds))
        if most == 3:
            break
    return most

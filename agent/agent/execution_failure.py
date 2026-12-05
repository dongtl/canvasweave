"""Structured outcomes for the existing coordinator; never an automatic replay policy."""
from __future__ import annotations

import hashlib
import json
import re

import httpx

from .diagnostics import safe_error
from .image_model import UnknownSubmission, ImageRequestRejected
from .runtime_control import RunInterrupted


class ProviderRequestRejected(ValueError):
    """A definite provider response without copying its body or request URL."""
    def __init__(self, status_code):
        self.status_code, self.code, self.param = status_code, None, None
        super().__init__(f'Provider rejected the request (HTTP {status_code})')


def execution_failure(exc, *, phase, node=None, inputs=None, record=None, paid=False):
    if isinstance(exc, RunInterrupted):
        raise exc
    record = record or {}
    receipt = record.get('modelReceipt') or {}
    submission = receipt.get('submission') or getattr(exc, 'submission', None)
    configuration_code = getattr(exc, 'code', None)
    configuration_error = (getattr(exc, 'submission', None) == 'not_sent' and
                           isinstance(configuration_code, str) and
                           re.fullmatch(r'MODEL_[A-Z0-9_]{1,120}', configuration_code))
    uncertain = (isinstance(exc, UnknownSubmission) or (paid and bool(record.get('outputs'))) or
                 isinstance(exc,(ProviderRequestRejected,ImageRequestRejected)) and exc.status_code in {408,499})
    if uncertain or submission == 'unknown':
        category, recovery, code = 'submission_unknown', 'verify', 'EXECUTION_OUTCOME_UNCONFIRMED'
        submission = 'unknown' if uncertain or submission == 'unknown' else 'sent'
    elif isinstance(exc, (ImageRequestRejected,ProviderRequestRejected)):
        category, code, submission = 'provider', 'PROVIDER_REQUEST_REJECTED', 'sent'
        recovery = ('human' if exc.status_code in {401,403,429} or exc.param == 'model' or
                    (exc.code or '').lower() in {'accountoverdue','invalidendpoint.closedendpoint','modelnotfound','modelnotopen'} else 'diagnose')
    elif submission == 'sent':
        category, recovery, code = 'submission_unknown', 'verify', 'EXECUTION_OUTCOME_UNCONFIRMED'
    elif paid and phase == 'execution' and submission != 'not_sent':
        category, recovery, code, submission = 'submission_unknown', 'verify', 'EXECUTION_OUTCOME_UNCONFIRMED', 'unknown'
    else:
        submission = 'not_sent' if paid or phase == 'validation' else 'local'
        if configuration_error:
            category, recovery, code = 'configuration', 'human', configuration_code
        elif isinstance(exc, PermissionError):
            category, recovery, code = 'configuration', 'human', 'EXECUTION_PERMISSION_DENIED'
        elif phase == 'validation' or isinstance(exc, ValueError):
            category, recovery, code = 'input', 'repair', 'INPUT_VALIDATION_FAILED'
        elif isinstance(exc, (FileNotFoundError, KeyError)):
            category, recovery, code = 'dependency', 'repair', 'EXECUTION_DEPENDENCY_UNAVAILABLE'
        elif isinstance(exc, httpx.HTTPStatusError):
            category, recovery, code = 'provider', 'human' if exc.response.status_code in {401,403} else 'diagnose', 'UPSTREAM_REQUEST_FAILED'
        else:
            category, recovery, code = 'internal', 'diagnose', 'EXECUTION_FAILED'
    # HTTP exception strings may contain authenticated URLs or echoed provider payloads.
    message = (f'Upstream service returned HTTP {exc.response.status_code}' if isinstance(exc, httpx.HTTPStatusError)
               else safe_error(exc)['message'])[:1000]
    failure = {'schemaVersion': 1, 'code': code, 'category': category, 'phase': phase,
               'submission': submission, 'recovery': recovery, 'message': message or code}
    if node and isinstance(node.get('id'), str):
        failure['nodeId'] = node['id']
    if record.get('inputHash'):
        failure['inputHash'] = record['inputHash']
    elif inputs:
        failure['inputHash'] = hashlib.sha256(json.dumps(inputs, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()
    return failure


def normalize_execution_failure(record, *, paid=None):
    """Read persisted evidence once; a status or optimistic hint cannot erase a receipt."""
    if paid is None:paid=record.get('nodeType') in {'llm','image.generate','image.edit'}
    status=record.get('status');problem=record.get('failure')
    receipt=(record.get('modelReceipt') or {}).get('submission')
    rejected=bool(problem and problem.get('category')=='provider' and
                  problem.get('code')=='PROVIDER_REQUEST_REJECTED' and
                  problem.get('recovery') in {'diagnose','human'})
    uncertain=(status=='unknown' or paid and (
        status=='running' or receipt=='unknown' or
        status!='succeeded' and bool(record.get('outputs')) or
        receipt=='sent' and status!='succeeded' and not rejected or
        problem and problem.get('recovery')=='verify' or
        status=='failed' and problem is None))
    if uncertain:
        result=execution_failure(UnknownSubmission('An earlier execution needs an authoritative result before replay'),
                                 phase=(problem or {}).get('phase','execution'),record=record,paid=paid)
        reason=(problem or {}).get('message') or record.get('error')
        if isinstance(reason,str) and reason.strip():
            result['message']='Verify prior submission before replay. '+safe_error(ValueError(reason))['message'][:900]
    elif status=='failed':
        result=problem or execution_failure(ValueError(record.get('error') or 'Inspect the failed local operation and its actual inputs'),phase='execution')
    else:return None
    ident=record.get('nodeId') or (problem or {}).get('nodeId')
    return {**result,**({'nodeId':ident} if ident else {})}

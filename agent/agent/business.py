"""Internal business API client. All asset IDs are checked against the current task."""
import json
import re
import httpx
from urllib.parse import quote
from time import perf_counter
from .diagnostics import current_request_id, event, public_diagnostic_text
from .runtime_control import current_run_id


def _api_error(exc: httpx.HTTPStatusError) -> dict:
    try:
        error = exc.response.json().get('error')
    except (ValueError, AttributeError):
        return {}
    return error if isinstance(error, dict) else {}


def api_error_code(exc: httpx.HTTPStatusError) -> str | None:
    code = _api_error(exc).get('code')
    return code if isinstance(code, str) else None


def _delivery_scope_details(details):
    statuses = {'needs_plan', 'waiting_run', 'reviewing', 'needs_adjustment', 'not_checked', 'ready'}
    if not isinstance(details, dict):
        return None
    changed = details.get('changedFields')
    if not (details.get('submission') == 'not_sent' and details.get('currentStatus') == 'ready'
            and isinstance(details.get('requestedStatus'), str) and details['requestedStatus'] in statuses
            and all(isinstance(details.get(key), str) and re.fullmatch(r'[0-9a-f]{64}', details[key])
                    for key in ('currentScopeHash', 'requestedScopeHash'))
            and isinstance(changed, list) and 1 <= len(changed) <= 2
            and all(field in ('plan', 'acceptance') for field in changed)
            and details.get('nextAction') == 'retry_status_only_or_review_changed_scope'):
        return None
    return {key: details[key] for key in ('submission', 'currentStatus', 'requestedStatus',
            'currentScopeHash', 'requestedScopeHash', 'changedFields', 'nextAction')}


def api_error_problem(exc: httpx.HTTPStatusError, *, submission, message, preserve_message=False, code=None):
    """Read bounded platform diagnostics; exclude arbitrary response fields and provider bodies."""
    error = _api_error(exc)
    candidate = code or error.get('code')
    code = candidate if isinstance(candidate, str) and re.fullmatch(r'[A-Z][A-Z0-9_]{0,63}', candidate) else 'TOOL_FAILED'
    if preserve_message and isinstance(error.get('message'), str):
        message = public_diagnostic_text(error['message'])[:1000] or message
    result = {'code': code, 'message': message, 'submission': submission}
    if code == 'DELIVERY_SCOPE_CHANGED' and (details := _delivery_scope_details(error.get('details'))):
        result['details'] = details
    return result


class AssetUnavailable(ValueError):
    """Task asset is absent or exceeds the supported download size."""


def has_unresolved_image_submission(node, assets):
    data = node["data"]
    if data.get("phase") != "submitted":
        return False
    operation_id = data.get("operationId")
    submission_hash = data.get("submissionHash", data.get("inputHash"))
    for asset in assets:
        if asset["kind"] != "generated" or asset.get("nodeId") != node["id"]:
            continue
        metadata = asset.get("metadata", {})
        if operation_id and metadata.get("operationId") == operation_id:
            return False
        if not operation_id and submission_hash and submission_hash == metadata.get("backgroundHash"):
            return False
    return True


class BusinessAPI:
    def __init__(self, base_url: str, token: str, transport=None):
        self.client = httpx.Client(base_url=base_url, headers={"X-Internal-Token": token}, transport=transport,
                                   timeout=60, event_hooks={'request': [self._request], 'response': [self._response]})

    @staticmethod
    def _request(request):
        run_id = current_run_id.get()
        if run_id:
            request.headers['X-Agent-Run-ID'] = run_id
        rid = current_request_id()
        if rid:
            request.headers['X-Request-ID'] = rid
        request.extensions['started_at'] = perf_counter()

    @staticmethod
    def _response(response):
        started = response.request.extensions.get('started_at', perf_counter())
        event('business.response', 'Business API response', method=response.request.method,
              path=response.request.url.path, status=response.status_code,
              duration_ms=round((perf_counter()-started)*1000),
              level='error' if response.status_code >= 500 else 'info')

    def snapshot(self, task_id: str):
        r = self.client.get(f"/internal/tasks/{task_id}"); r.raise_for_status(); return r.json()

    def goal_activity(self, task_id: str, goal_id: str):
        r = self.client.get(f"/api/tasks/{quote(task_id, safe='')}/activities/{quote('goal:'+goal_id, safe='')}")
        r.raise_for_status()
        return r.json()

    def canvas_context(self, task_id: str, node_ids=None, after_sequence=None, node_limit=25, include_details=False):
        params = {'nodeLimit': node_limit, 'includeDetails': str(include_details).lower()}
        if node_ids is not None:
            params['nodeIds'] = json.dumps(node_ids, ensure_ascii=False)
        if after_sequence is not None:
            params['afterSequence'] = after_sequence
        response = self.client.get(f'/internal/tasks/{quote(task_id, safe="")}/canvas-context', params=params)
        response.raise_for_status()
        return response.json()

    def canvas_changes(self, task_id: str, after_sequence=0, through_sequence=None, node_id=None, limit=20):
        params = {'afterSequence': after_sequence, 'limit': limit}
        if through_sequence is not None:
            params['throughSequence'] = through_sequence
        if node_id:
            params['nodeId'] = node_id
        response = self.client.get(f'/internal/tasks/{quote(task_id, safe="")}/canvas-changes', params=params)
        response.raise_for_status()
        return response.json()

    def canvas_images(self, task_id: str, parent_run_id: str):
        response = self.client.get(f'/internal/tasks/{quote(task_id, safe="")}/canvas-images',
                                   params={'parentRunId': parent_run_id})
        response.raise_for_status()
        return response.json()

    def select_canvas_image(self, task_id: str, content_id: str, payload: dict):
        response = self.client.post(
            f'/internal/tasks/{quote(task_id, safe="")}/canvas-images/{quote(content_id, safe="")}/select',
            json=payload)
        response.raise_for_status()
        return response.json()

    def edit_canvas_image(self, task_id: str, content_id: str, payload: dict):
        response = self.client.post(
            f'/internal/tasks/{quote(task_id, safe="")}/canvas-images/{quote(content_id, safe="")}/edit',
            json=payload)
        response.raise_for_status()
        return response.json()

    def skills(self):
        r = self.client.get("/api/resources/skills"); r.raise_for_status(); return r.json().get("skills", [])

    def prompt_resources(self, query: str = '', category: str = ''):
        response = self.client.get('/api/resources/prompts', params={'query': query, 'category': category})
        response.raise_for_status()
        return response.json()

    def prompt_resource(self, key: str):
        response = self.client.get('/api/resources/prompts/' + quote(key, safe=''))
        response.raise_for_status()
        return response.json()

    def workspace(self, task_id: str):
        response = self.client.get(f'/internal/tasks/{task_id}/workspace')
        response.raise_for_status(); return response.json()

    def delivery_report(self, task_id: str, goal_id: str | None = None):
        params = {'goalId': goal_id} if goal_id is not None else None
        response = self.client.get(f'/internal/tasks/{task_id}/delivery', params=params)
        response.raise_for_status()
        return response.json()

    def start_delivery_session(self, task_id: str, run_id: str, request_kind: str, *, review_mode: str | None = None):
        path = f'/internal/tasks/{task_id}/delivery/sessions'
        payload = {'parentRunId': run_id, 'requestKind': request_kind}
        if review_mode is not None:
            payload['reviewMode'] = review_mode
        return self._write_delivery(path, payload)

    def record_delivery_observation(self, task_id: str, session_id: str, run_id: str, batch: dict):
        path = f'/internal/tasks/{task_id}/delivery/sessions/{session_id}/observations'
        return self._write_delivery(path, {'parentRunId': run_id, 'batchId': batch['id'], 'images': batch['images']})

    def record_delivery_review(self, task_id: str, session_id: str, run_id: str, batch_id: str, results: list,
                               *, not_checked_reason: str | None = None):
        path = f'/internal/tasks/{task_id}/delivery/sessions/{session_id}/reviews'
        payload = {'parentRunId': run_id, 'batchId': batch_id, 'results': results}
        if not_checked_reason is not None:
            payload['notCheckedReason'] = not_checked_reason
        return self._write_delivery(path, payload)

    def _write_delivery(self, path, payload):
        response = self.client.post(path, json=payload)
        response.raise_for_status()
        return response.json()

    def update_goal(self, task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/goal', json=payload)
        response.raise_for_status(); return response.json()

    def delegate(self, task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/agent-tasks', json=payload)
        response.raise_for_status(); return response.json()

    def agent_task_result(self, task_id: str, agent_task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/agent-tasks/{agent_task_id}/result', json=payload)
        response.raise_for_status(); return response.json()

    def control_agent_task(self, task_id: str, agent_task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/agent-tasks/{agent_task_id}/control', json=payload)
        response.raise_for_status(); return response.json()

    def command(self, task_id: str, payload: dict):
        """Single idempotent edit attempt; conflicts require fresh reasoning, not a new revision number."""
        response = self.client.post(f'/internal/tasks/{task_id}/commands', json=payload)
        response.raise_for_status(); return response.json()

    def save_node_run(self, task_id: str, run_id: str, record: dict):
        if record.get('taskId') != task_id or record.get('runId') != run_id:
            raise ValueError('NodeRun owner mismatch')
        response = self.client.post(f'/internal/tasks/{task_id}/runs/{run_id}/node-runs', json=record)
        response.raise_for_status()
        return response.json()

    def complete_execution(self, task_id: str, run_id: str, result: dict):
        path = f'/internal/tasks/{quote(task_id, safe="")}/runs/{quote(run_id, safe="")}/completion'
        response = self.client.post(path, json=result, timeout=3)
        response.raise_for_status()

    def workflow_operations(self):
        response = self.client.get('/internal/workflow-operations')
        response.raise_for_status()
        return response.json()

    def conversation_event(self, task_id: str, run_id: str, event_record: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/runs/{run_id}/events', json=event_record)
        response.raise_for_status()
        return response.json()

    def submit_run(self, task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/runs', json=payload)
        response.raise_for_status()
        return response.json()

    def ask_question(self, task_id: str, payload: dict):
        response = self.client.post(f'/internal/tasks/{task_id}/questions', json=payload)
        response.raise_for_status()
        return response.json()

    def asset(self, task_id: str, asset_id: str) -> bytes:
        snap = self.snapshot(task_id)
        if not any(a["id"] == asset_id and a["taskId"] == task_id for a in snap["assets"]):
            raise AssetUnavailable("Asset does not belong to current task")
        r = self.client.get(f"/api/assets/{asset_id}/file"); r.raise_for_status()
        if len(r.content) > 25 * 1024 * 1024:
            raise AssetUnavailable("Asset download exceeds limit")
        return r.content

    def upload(self, task_id: str, raw: bytes, metadata: dict):
        if metadata["taskId"] != task_id:
            raise ValueError("Cross-task upload rejected")
        r = self.client.post(f"/internal/tasks/{task_id}/assets", files={"file": (metadata["filename"], raw, metadata["mimeType"])},
                             data={"metadata": json.dumps(metadata, ensure_ascii=False)})
        r.raise_for_status(); return r.json()

    def actions(self, task_id: str, build, message=None, retries=3, *, expected_summary_evidence=None):
        for _ in range(retries):
            snap = self.snapshot(task_id)
            ops = build(snap)
            payload = {"expectedRevision": snap["task"]["revision"], "operations": ops}
            if message:
                payload["message"] = message
            if expected_summary_evidence:
                # The builder refreshes both the text and its signed evidence
                # on each attempt. Never retry a guarded write as unsigned.
                evidence = expected_summary_evidence()
                if not evidence:
                    continue
                payload["expectedSummaryEvidence"] = evidence
            r = self.client.post(f"/internal/tasks/{task_id}/actions", json=payload)
            if r.status_code == 409:
                continue
            r.raise_for_status(); return r.json()
        if expected_summary_evidence:
            raise RuntimeError("The latest task facts could not be confirmed for saving the summary.")
        raise RuntimeError("Workflow revision changed repeatedly")

    def update_node(self, task_id: str, node_id: str, data: dict, expected_input: dict | None = None):
        def build(snap):
            node = next((n for n in snap["task"]["graph"]["nodes"] if n["id"] == node_id), None)
            if node is None:
                raise ValueError("Node no longer exists")
            if expected_input and any(node["data"].get(k) != v for k, v in expected_input.items()):
                raise ValueError("Node parameters changed; result retained without overwriting")
            return [{"type": "update_node", "id": node_id, "data": data}]
        return self.actions(task_id, build)

    def claim_image_submission(self, task_id: str, node_id: str, operation_id: str,
                               submission_hash: str, expected_input: dict) -> bool:
        """Claim the paid call using the task revision, rechecking on every conflict.

        False means another execution saved this background and it can be reused.
        An unresolved submission must be checked manually, even after input edits.
        """
        claimed = False
        def build(snap):
            nonlocal claimed
            claimed = False
            node = next((n for n in snap["task"]["graph"]["nodes"] if n["id"] == node_id), None)
            if node is None:
                raise ValueError("Node no longer exists")
            if any(node["data"].get(k) != v for k, v in expected_input.items()):
                raise ValueError("Node parameters changed; result retained without overwriting")
            if has_unresolved_image_submission(node, snap["assets"]):
                raise ValueError("Prior image submission needs manual outcome check before retry")
            if any(asset["kind"] == "generated" and asset.get("nodeId") == node_id
                   and asset.get("metadata", {}).get("backgroundHash") == submission_hash
                   for asset in snap["assets"]):
                return []
            claimed = True
            return [{"type":"update_node", "id":node_id, "data":{
                "operationId":operation_id, "phase":"submitted", "submissionHash":submission_hash}}]
        self.actions(task_id, build)
        return claimed

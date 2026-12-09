"""Platform-owned durable delegation; Deep Agents remains the reasoning engine."""
from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable
from typing import Annotated, Literal

import httpx
from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool
from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, ValidationError, field_validator
from pydantic_core import PydanticCustomError

from .business import ACCEPTANCE_FIELD_ERROR_LIMIT, GOAL_FIELD_HINTS, acceptance_field_error, api_error_code, api_error_problem


class _AcceptanceFields(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True)


def _integer_from_json(value):
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def _unique_entries(values):
    if len(values) != len(set(values)):
        raise PydanticCustomError('duplicate_entry', 'Entries must be unique.')
    return values


# Match the API's ECMAScript trim locally. Providers consume a plain string schema.
_NON_WHITESPACE = re.compile(r'[^\x09-\x0d\x20\xA0\u1680\u2000-\u200A\u2028\u2029\u202f\u205f\u3000\ufeff]')


def _nonblank_description(value: str) -> str:
    try:
        value.encode('utf-8')
    except UnicodeEncodeError:
        raise PydanticCustomError('string_unicode', 'Description must be valid Unicode.') from None
    if not _NON_WHITESPACE.search(value):
        raise PydanticCustomError('nonempty_text_required', 'Description must contain a non-whitespace character.')
    return value


_MAX_SAFE_INTEGER = (1 << 53) - 1
_AcceptanceId = Annotated[str, Field(max_length=128, pattern=r'^[A-Za-z0-9][A-Za-z0-9_.:-]*$')]
_Description = Annotated[str, AfterValidator(_nonblank_description), Field(description='Non-blank acceptance description.')]
_PositiveInteger = Annotated[int, Field(ge=1, le=_MAX_SAFE_INTEGER), BeforeValidator(_integer_from_json)]
_OutputIndex = Annotated[int, Field(ge=0, le=_MAX_SAFE_INTEGER), BeforeValidator(_integer_from_json)]
_Ids = Annotated[list[_AcceptanceId], AfterValidator(_unique_entries), Field(json_schema_extra={'uniqueItems': True})]
_Indexes = Annotated[list[_OutputIndex], AfterValidator(_unique_entries),
                     Field(min_length=1, json_schema_extra={'uniqueItems': True})]


class _Check(_AcceptanceFields):
    id: _AcceptanceId
    description: _Description


class _StructuralCheck(_Check):
    kind: Literal['structural']
    rule: Literal['media_type', 'count', 'independent', 'reference_coverage', 'current_inputs']


class _VisualCheck(_Check):
    kind: Literal['visual']
    scope: Literal['output', 'sources'] | None = None


class _AcceptanceItem(_AcceptanceFields):
    id: _AcceptanceId
    description: _Description
    role: Literal['intermediate', 'final']
    mediaType: _AcceptanceId = Field(description='Delivery category ID, for example image. MIME types belong to asset metadata.')
    expectedCount: _PositiveInteger
    production: Literal['independent', 'batch']
    inputItemIds: _Ids | None = None
    checks: list[Annotated[_StructuralCheck | _VisualCheck, Field(discriminator='kind')]]

    @field_validator('checks')
    @classmethod
    def _unique_checks(cls, checks):
        _unique_entries([check.id for check in checks])
        return checks


class _AcceptanceBinding(_AcceptanceFields):
    itemId: _AcceptanceId
    nodeId: _AcceptanceId
    output: _AcceptanceId
    indexes: _Indexes | None = None


class _Acceptance(_AcceptanceFields):
    schemaVersion: Literal[1]
    revision: _PositiveInteger
    sourceMessageIds: _Ids = Field(min_length=1)
    items: list[_AcceptanceItem] = Field(min_length=1)
    bindings: list[_AcceptanceBinding]

    @field_validator('schemaVersion', mode='before')
    @classmethod
    def _schema_version_is_number(cls, value):
        if isinstance(value, bool):
            raise ValueError('Schema version must be a number.')
        return value

    @field_validator('items')
    @classmethod
    def _unique_items(cls, items):
        _unique_entries([item.id for item in items])
        return items

    @field_validator('bindings')
    @classmethod
    def _unique_bindings(cls, bindings):
        _unique_entries([(binding.itemId, binding.nodeId, binding.output) for binding in bindings])
        return bindings


class _GoalUpdateArgs(_AcceptanceFields):
    status: Literal['active', 'waiting_run', 'waiting_user', 'deliverable', 'completed', 'stopped'] = 'active'
    requirement: str = Field(default='', description='Exact original user text if supplied. Omit on updates.')
    plan: list[dict] | None = None
    constraints: list[str] | None = None
    acceptance: _Acceptance | None = None
    continued_from_goal_id: str = ''


_DELIVERY_HINTS = {
    'DELIVERY_REVIEW_ONLY': '本轮仅审阅已有成果，不能修改目标、计划、约束或验收标准；保留具体问题和检查结果。',
    'GOAL_REQUIREMENT_IMMUTABLE': '目标的用户原文不可改写。保留原文，通过来源消息和新版清单记录真实后续要求。',
    'GOAL_NOT_FOUND': '目标不存在。用 list_agent_tasks 读取当前目标或核对历史目标 ID。',
    'INVALID_ACCEPTANCE': '检查验收清单的结构、真实来源消息、条件类型及节点输出绑定。',
    'ACCEPTANCE_REVISION_CONFLICT': '验收版本已变化。读取当前清单，再基于最新版本提交变更。',
    'ACCEPTANCE_AUTHORITY_REQUIRED': '修改验收要求需要当前真实用户对话和来源消息。接续运行只能补未绑定项。',
    'DELIVERY_NOT_READY': '交付尚未验收通过。调用 read_delivery_status 读取具体未完成项。',
    'DELIVERY_SCOPE_CHANGED': '原范围已有验收结果。只保存目标状态时省略计划和验收。确需改变范围时，审阅更新后的范围。',
    'DELIVERY_USER_REVIEW_REQUIRED': '重新审阅只能由最新的真实用户对话发起。',
    'DELIVERY_REQUIREMENTS_CHANGED': '用户要求已更新。读取当前报告，当前用户确认时才重新审阅。',
    'DELIVERY_SESSION_STALE': '审阅范围已变化。调用 read_delivery_status 读取当前范围。',
    'GOAL_AUTHORITY_REQUIRED': '专家不能直接完成主目标，请交给协调对话。',
    'GOAL_STOPPED': '目标已停止、等待用户或被替换。读取当前目标状态。',
    'GOAL_NOT_READY': '读取当前目标、计划和待答问题，等待未结束的工作。',
    'INVALID_PLAN': '读取当前画布和实际计划后修正。',
    'INVALID_GOAL': '核对目标更新参数。',
    'RUN_CANCELLED': '本次运行已取消。读取当前目标状态。',
    'RUN_FINISHED': '本次运行已结束。读取当前目标状态。',
    'RUN_NOT_FOUND': '上级运行已不可用。读取当前目标状态。',
    'QUESTION_PENDING': '当前仍有待答问题。读取当前目标并等待答复。',
    'QUESTION_CLOSED': '问题已关闭。读取当前目标和待答问题。',
}
_UNSENT_GOAL_UPDATES = {'DELIVERY_SCOPE_CHANGED', 'DELIVERY_NOT_READY', 'GOAL_NOT_READY', 'GOAL_STOPPED',
                        'RUN_CANCELLED', 'RUN_FINISHED', 'GOAL_AUTHORITY_REQUIRED', 'DELIVERY_REVIEW_ONLY',
                        'GOAL_REQUIREMENT_IMMUTABLE', 'INVALID_GOAL', 'INVALID_PLAN', 'INVALID_ACCEPTANCE',
                        'ACCEPTANCE_AUTHORITY_REQUIRED', 'ACCEPTANCE_REVISION_CONFLICT', 'RUN_NOT_FOUND'}
_TOOL_VALIDATION_HINT = '参数格式不正确，请按工具字段重新组织。'
_ACCEPTANCE_FIELD_REASONS = {
    'schemaVersion': 'invalid_schema_version', 'revision': 'positive_integer_required',
    'id': 'invalid_id', 'itemId': 'invalid_id', 'nodeId': 'invalid_id', 'output': 'invalid_id',
    'description': 'nonempty_text_required', 'role': 'invalid_role', 'mediaType': 'invalid_media_type',
    'expectedCount': 'positive_integer_required', 'production': 'invalid_production',
    'kind': 'invalid_kind', 'rule': 'invalid_rule', 'scope': 'invalid_scope',
}


def _json(value):
    return json.dumps(value, ensure_ascii=False, default=str)


def _local_acceptance_field_error(loc, error_type):
    parts = list(loc)
    code = None
    if error_type in {'union_tag_not_found', 'union_tag_invalid'}:
        parts.append('kind')
    if error_type == 'extra_forbidden':
        if parts[-2:] == ['structural', 'scope']:
            code = 'unexpected_scope'
        elif parts[-2:] == ['visual', 'rule']:
            code = 'unexpected_rule'
        else:
            parts.pop()  # An unknown key can contain arbitrary content.
            code = 'invalid_field'

    field = parts[-1]
    if code is None:
        if error_type == 'duplicate_entry':
            code = 'duplicate_entry'
        elif error_type == 'too_short' and field in {'sourceMessageIds', 'items', 'indexes'}:
            code = 'nonempty_array_required'
        elif isinstance(field, int):
            code = {'sourceMessageIds': 'invalid_id', 'inputItemIds': 'invalid_id',
                    'indexes': 'nonnegative_integer_required'}.get(parts[-2], 'object_required')
        else:
            code = _ACCEPTANCE_FIELD_REASONS.get(field, 'object_required' if field == 'acceptance' else 'array_required')

    path = 'acceptance'
    for part in parts[1:]:
        if isinstance(part, int):
            path += f'[{part}]'
        elif part not in {'structural', 'visual'}:
            path += f'.{part}'
    return acceptance_field_error(path, code)


def _goal_validation_feedback(error: ValidationError) -> str:
    issues = []
    errors = error.errors(include_input=False, include_context=False, include_url=False)
    code = 'INVALID_ACCEPTANCE'
    for issue in errors:
        if issue['loc'][:1] != ('acceptance',):
            continue
        field = _local_acceptance_field_error(issue['loc'], issue['type'])
        if field:
            issues.append(field)
            if len(issues) == ACCEPTANCE_FIELD_ERROR_LIMIT:
                break
    if not issues:
        # Only schema-owned top-level paths can leave the validator. An extra
        # field name and arbitrary keys inside a malformed plan may be private.
        location = errors[0]['loc']
        path = location[0] if location and location[0] in GOAL_FIELD_HINTS else 'goal'
        reason, message = GOAL_FIELD_HINTS.get(path, ('invalid_field', '请仅填写工具定义的目标字段。'))
        issues = [{'path': path, 'code': reason, 'message': message}]
        code = 'INVALID_PLAN' if path == 'plan' else 'INVALID_GOAL'
    return _json({'problem': {'code': code, 'message': _TOOL_VALIDATION_HINT,
                              'submission': 'not_sent', 'details': {'fieldErrors': issues}},
                  'instruction': _DELIVERY_HINTS[code]})


def _call(action, *, goal_update=False):
    try:
        return action()
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code not in {400, 404, 409, 422, 429}:
            raise
        code = api_error_code(exc)
        hint = _DELIVERY_HINTS.get(code, '任务状态或输入已变化，请读取最新任务后调整。')
        problem = api_error_problem(exc, message=hint,
            submission='not_sent' if goal_update and code in _UNSENT_GOAL_UPDATES else 'unknown',
            preserve_message=code in {'DELIVERY_SCOPE_CHANGED', 'GOAL_NOT_READY', 'INVALID_PLAN', 'QUESTION_PENDING', 'QUESTION_CLOSED'})
        raise ToolException(_json({'problem': problem, 'instruction': hint})) from None


def build_team_tools(api, task_id: str, run_id: str, catalog,
                     emit: Callable, ensure_running: Callable, *, request_review: Callable | None = None,
                     verify_results: Callable | None = None):
    @tool
    def list_agent_roles() -> str:
        """List registered specialist roles. Choose by actual capabilities, not invented role names."""
        ensure_running()
        return _json([{'id': role['id'], 'name': role.get('name'), 'description': role.get('description'),
                       'tools': role.get('tools', []), 'skills': role.get('skills', [])}
                      for role in catalog.snapshot()['roles']])

    @tool
    def delegate_task(role: str, title: str, instructions: str, runtime: ToolRuntime,
                      context: str = '', depends_on: list[str] | None = None,
                      input_refs: list[str] | None = None) -> str:
        """Queue a durable specialist task; give scope, evidence refs and acceptance criteria.

        Returns immediately. Independent tasks may run concurrently. Use dependencies for
        required earlier results. Completion wakes the coordinator automatically; do not poll.
        Use a general role with specific instructions for a new temporary specialization.
        """
        ensure_running()
        try:
            if catalog.role(role) is None: raise ValueError('Unknown role')
        except (ValueError, KeyError):
            raise ToolException('该角色不存在，请先调用 list_agent_roles 选择可用角色。') from None
        if not title.strip() or not instructions.strip() or not runtime.tool_call_id:
            raise ToolException('委派需要标题、具体任务及工具调用标识。')
        payload = {'requestId': str(uuid.uuid5(uuid.NAMESPACE_URL, f'{run_id}:delegate:{runtime.tool_call_id}')),
                   'parentRunId': run_id, 'role': role, 'title': title, 'instructions': instructions,
                   'context': context, 'dependsOn': depends_on or [], 'inputRefs': input_refs or []}
        result = _call(lambda: api.delegate(task_id, payload))
        emit({'type': 'status', 'text': '已安排专家：' + title[:100]})
        return _json(result)

    @tool
    def list_agent_tasks() -> str:
        """Read current team progress, results and persistent plan; do not loop while waiting."""
        ensure_running()
        workspace = _call(lambda: api.workspace(task_id))
        return _json({'goal': workspace.get('goal'), 'agentTasks': workspace.get('agentTasks', [])})

    @tool
    def steer_agent_task(agent_task_id: str, message: str) -> str:
        """Send a correction to a specialist using its stable task ID. Preserves prior results."""
        ensure_running()
        return _json(_call(lambda: api.control_agent_task(task_id, agent_task_id,
            {'action': 'steer', 'message': message})))

    @tool
    def cancel_agent_task(agent_task_id: str) -> str:
        """Stop a delegated task. Already submitted external work retains its true outcome."""
        ensure_running()
        return _json(_call(lambda: api.control_agent_task(task_id, agent_task_id, {'action': 'cancel'})))

    @tool(args_schema=_GoalUpdateArgs)
    def update_task_goal(status: str = 'active', requirement: str = '',
                         plan: list[dict] | None = None, constraints: list[str] | None = None,
                         acceptance: _Acceptance | None = None, continued_from_goal_id: str = '') -> str:
        """Persist goal and plan. Status: active/waiting_run/waiting_user/deliverable/completed/stopped.

        Preserve user requirements. Completed requires actual results and inspection.
        A queued delegation or image run is waiting_run, never completed.
        Plan steps use {id, title, nodeIds: [existing IDs], runIds: [], status: "planned",
        required: true}. Bind steps to real canvas nodes after creation. Execution status
        is derived by the server; changing text cannot complete a running step.
        Save typed acceptance and actual node output bindings before paid image execution.
        Separate independent items from a same-prompt batch. Preserve original requirement
        verbatim or omit it. Use read_delivery_status for current or prior goals.
        """
        ensure_running()
        if status not in {'active', 'waiting_run', 'waiting_user', 'deliverable', 'completed', 'stopped'}:
            raise ToolException('目标状态无效。')
        payload = {'parentRunId': run_id, 'status': status}
        if requirement: payload['requirement'] = requirement
        if plan is not None: payload['plan'] = plan
        if constraints is not None: payload['constraints'] = constraints
        if acceptance is not None: payload['acceptance'] = acceptance.model_dump(exclude_none=True)
        if continued_from_goal_id: payload['continuedFromGoalId'] = continued_from_goal_id
        return _json(_call(lambda: api.update_goal(task_id, payload), goal_update=True))

    @tool
    def read_delivery_status(goal_id: str = '') -> str:
        """Read authoritative delivery status, generated outputs, checks and findings. To continue a past goal, pass its ID to read its archived acceptance and review history."""
        ensure_running()
        return _json(_call(lambda: api.delivery_report(task_id, goal_id or None)))

    @tool
    def request_delivery_review(mode: Literal['full', 'missing_only'] | None = None) -> str:
        """Review existing images only when the current user explicitly asks. Omit mode or use full for rereview. Use missing_only only when the user explicitly requests remaining unchecked conditions and gives no new or unclear acceptance requirements. Read status for routine progress. Does not generate or repair images."""
        ensure_running()
        return _json(_call(request_review if mode is None else lambda: request_review(mode)))

    @tool
    def verify_current_results() -> str:
        """Verify existing outputs for this authorised creation task using the current acceptance plan. Reuses the platform's idempotent review session; does not generate images or change acceptance. After findings, normal correction tools remain available. Explicit user-only rereviews use request_delivery_review instead."""
        ensure_running()
        return _json(_call(verify_results))

    @tool
    def ask_user(question: str, runtime: ToolRuntime, options: list[str] | None = None,
                 node_ids: list[str] | None = None) -> str:
        """Persist one blocking question when a necessary decision cannot be inferred.

        Returns a question ID and waits for the user's answer in this same goal.
        Ask a concise question, optionally with choices. Do not ask again while one
        is open, invent the answer or start additional work that depends on it.
        Routine authorized creation and execution do not require this tool.
        """
        ensure_running()
        if not question.strip() or not runtime.tool_call_id:
            raise ToolException('请填写具体问题，并保留本次工具调用标识。')
        return _json(_call(lambda: api.ask_question(task_id, {
            'id': str(uuid.uuid5(uuid.NAMESPACE_URL, f'{run_id}:question:{runtime.tool_call_id}')),
            'parentRunId': run_id, 'text': question, 'options': options or [], 'nodeIds': node_ids or []})))

    tools = [list_agent_roles, delegate_task, list_agent_tasks, steer_agent_task,
             cancel_agent_task, update_task_goal, ask_user]
    if callable(getattr(api, 'delivery_report', None)):
        tools.append(read_delivery_status)
    if request_review is not None:
        tools.append(request_delivery_review)
    if verify_results is not None:
        tools.append(verify_current_results)
    for item in tools:
        item.handle_tool_error = True
        item.handle_validation_error = _TOOL_VALIDATION_HINT
    update_task_goal.handle_validation_error = _goal_validation_feedback
    return tools


def observation_context(snapshot: dict, workspace: dict, run: dict) -> str:
    """Fresh bounded facts injected on every coordinator/specialist turn, not remembered guesses."""
    task = snapshot['task']
    goal_id = run.get('goalId') or (workspace.get('goal') or {}).get('id')
    goal_runs = {row['id'] for row in snapshot.get('runs', []) if row.get('goalId') == goal_id}
    members = [row for row in workspace.get('agentTasks', []) if not goal_id or row.get('goalId', goal_id) == goal_id]
    observations = {
        'task': {key: task.get(key) for key in ('id', 'title', 'requirement', 'revision')},
        'semanticRevision': workspace.get('semanticRevision'), 'layoutRevision': workspace.get('layoutRevision'),
        'goal': workspace.get('goal'),
        'userMessages': [{'id': row.get('id'), 'runId': row.get('runId'), 'text': str(row.get('text', ''))}
                         for row in task.get('messages', [])
                         if row.get('role') == 'user' and row.get('runId') in goal_runs],
        'nodeIndex': [{'id': node['id'], 'type': node['type'], 'label': node.get('data', {}).get('label')}
                      for node in task.get('graph', {}).get('nodes', [])[:80]],
        'assetCount': len(snapshot.get('assets', [])),
        'team': [{key: row.get(key) for key in ('id', 'role', 'title', 'status', 'summary', 'artifactRefs',
                                              'proposal', 'unresolved', 'steering') if key in row}
                 for row in members[-24:]],
        'entries': [{key: row.get(key) for key in ('id', 'kind', 'title', 'content', 'refs', 'status')}
                    for row in workspace.get('entries', [])[-20:]],
        'runs': [{key: row.get(key) for key in ('id', 'operation', 'status', 'error', 'goalId', 'parentRunId') if key in row}
                 for row in snapshot.get('runs', []) if row.get('goalId') == goal_id][-20:],
        'events': [{key: row.get(key) for key in ('id', 'sequence', 'type', 'goalId', 'runId', 'agentTaskId', 'createdAt')}
                   for row in workspace.get('events', [])[-12:]],
        'trigger': {key: run.get(key) for key in ('id', 'operation', 'goalId', 'agentTaskId', 'resumeEventIds')},
        'contextRefs': run.get('contextRefs', []),
    }
    # Index paging is explicit; selected records retain their complete contents.
    observations['indexPaging'] = {'nodeCount': len(task.get('graph', {}).get('nodes', [])),
        'teamCount': len(members), 'entryCount': len(workspace.get('entries', [])),
        'readMoreWith': ['get_latest_task', 'list_agent_tasks', 'read_workspace_entries']}
    return _json(observations)


def result_references(snapshot: dict, run_id: str, goal_id: str | None = None) -> list[dict]:
    """Collect real image outputs from this run and its descendants/goal, including child runs."""
    from .output_selection import latest_effective_node_runs
    related = {run_id}
    for _ in range(len(snapshot.get('runs', [])) + 1):
        added = {row['id'] for row in snapshot.get('runs', []) if row.get('parentRunId') in related
                 or (goal_id and row.get('goalId') == goal_id)}
        if added <= related: break
        related.update(added)
    assets = {asset['id']: asset for asset in snapshot.get('assets', [])}
    refs = []
    for record in latest_effective_node_runs(snapshot):
        if record.get('runId') not in related or record.get('status') != 'succeeded': continue
        pending = [record.get('outputs') or {}]
        while pending:
            item = pending.pop()
            if isinstance(item, dict):
                asset = assets.get(item.get('assetId')) if isinstance(item.get('assetId'), str) else None
                if (asset and asset.get('nodeId') and isinstance(item.get('version'), int)
                        and asset.get('version') == item['version'] and asset.get('mimeType', '').startswith('image/')):
                    ref = {'assetId': asset['id'], 'nodeId': asset['nodeId'], 'version': item['version']}
                    if ref not in refs: refs.append(ref)
                else: pending.extend(item.values())
            elif isinstance(item, list): pending.extend(item)
    return refs

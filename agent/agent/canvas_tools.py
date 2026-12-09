"""Versioned canvas tools shared by the Deep Agents chat harness."""
from __future__ import annotations

import json
import uuid
from typing import Callable

import httpx
from langchain_core.tools import ToolException, tool
from langchain.tools import ToolRuntime

from .business import api_error_code, api_error_problem
from .diagnostics import event, redact
from .node_definitions import list_definitions
from .tool_schemas import BindInputArgs, FlowValue, PatchOperation
from .v2 import build_patch, validate_executable_graph
from .workflow_advisories import image_workflow_advisories
from .canvas_content_tools import build_canvas_content_tools
from .canvas_read_tools import build_canvas_read_tools
from .execution_failure import execution_failure
from .execution_preflight import inspect_execution_inputs
from .image_model import UnknownSubmission


_EXECUTION_VALIDATION_HINTS = {
    'ACCEPTANCE_REQUIRED': '先用 update_task_goal 保存验收清单，包含真实用户消息和各交付项。',
    'ACCEPTANCE_BINDING_REQUIRED': '用 read_delivery_status 读取当前交付项，再用 update_task_goal 保存图片节点的实际输出绑定。',
    'INVALID_ACCEPTANCE_BINDING': '检查独立交付项是否各用单独的单图节点，确认绑定字段、索引和实际来源图输入。',
    'ACCEPTANCE_REVISION_CONFLICT': '验收版本已变化。用 read_delivery_status 读取当前验收版本。',
    'DELIVERY_REQUIREMENTS_CHANGED': '用户要求已变化。读取当前交付状态，等待用户明确要求重新审阅。',
    'DELIVERY_NOT_READY': '尚未满足交付要求。用 read_delivery_status 查看缺项和正在运行的步骤。',
    'GOAL_STOPPED': '当前目标已停止或等待用户，不会提交执行。',
    'RUN_CANCELLED': '当前运行已取消，不会提交执行。',
    'INVALID_RUN': '核对执行范围、节点、计划步骤和画布版本。',
    'INVALID_REVISION': '调用 get_latest_task 读取画布版本。',
    'INVALID_GRAPH': '读取并检查最新画布后再执行。',
    'NODE_NOT_FOUND': '所选执行节点已不存在。调用 get_latest_task 选择当前节点。',
    'TASK_NOT_FOUND': '当前项目已不可用。',
    'MODEL_SNAPSHOT_REQUIRED': '原运行缺少模型选择记录，本次未提交。使用当前模型设置需要用户明确发起新任务。',
    'RUN_FINISHED': '上级运行已结束。读取当前执行状态。',
    'REVIEW_ONLY': '本轮只审阅已有成果。保留当前结果。',
    'PLAN_STEP_NOT_FOUND': '读取当前目标的计划并核对执行步骤。',
    'REVISION_CONFLICT': '画布版本已变化。调用 get_latest_task 读取最新版本。',
}


class CanvasEditRejected(Exception):
    """Expected local edit rejection; contains only a static category."""

    def __init__(self, reason: str = 'invalid_input', field_errors: list[dict] | None = None):
        self.reason = reason
        self.field_errors = field_errors
        super().__init__(reason)


def _local_edit_fields(exc: ValueError) -> list[dict] | None:
    """Recognize owned validation reasons, never reflect node IDs or arbitrary field names."""
    reasons = {
        'Invalid node input: ': ('data.inputsValues.', 'unsupported input field for this node type'),
        'Invalid node config: ': ('data.config.', 'unsupported config field or invalid declared type'),
        'Invalid constant type: ': ('data.inputsValues.', 'constant content must match the declared input type'),
    }
    text = str(exc)
    for prefix, (path, reason) in reasons.items():
        if text.startswith(prefix):
            field = text[len(prefix):].rsplit('.', 1)[-1]
            registered = {name for definition in list_definitions() for name in definition['inputSchema']['properties']}
            return [{'path': path + (field if field in registered else '<field>'), 'reason': reason}]
    return None


def _reply(tool_name: str, reason: str, detail: str = '', *, code: str | None = None,
           field_errors: list[dict] | None = None) -> str:
    event('tool.rejected', 'Workflow tool rejected', level='warning',
          operation=tool_name, status=reason)
    if reason == 'revision_conflict':
        message = 'Workflow revision changed. Call get_latest_task, inspect the graph, then retry with its revision.'
    else:
        message = ('Invalid workflow edit. ' + (detail + '\n' if detail else '') +
            'Read get_workflow_operations, list_node_definitions and get_latest_task, then correct the operation fields. '
            '保留原任务需要的提示词、素材和引用，修正对应字段；不要删除输入来消除错误。')
    code = code or {'revision_conflict': 'REVISION_CONFLICT', 'invalid_schema': 'INVALID_TOOL_SCHEMA'}.get(reason, 'INVALID_GRAPH')
    return json.dumps({'submitted': False, 'problem': {'code': code, 'message': message,
        'submission': 'not_sent'}, **({'fieldErrors': field_errors} if field_errors else {})}, ensure_ascii=False)


def _schema_reply(tool_name: str) -> Callable:
    def reply(_error):
        # Validation locations may include user-supplied dictionary keys.
        # Reveal only contract names and registered node input/config names.
        fields = {'expected_revision', 'operations', 'node', 'id', 'type', 'definitionVersion',
                  'position', 'x', 'y', 'data', 'label', 'config', 'inputsValues', 'unsetData',
                  'promptResource', 'key', 'name', 'contentHash',
                  'edges', 'sourceNodeID', 'targetNodeID', 'sourcePortID', 'targetPortID',
                  'inputName', 'value', 'content', 'node_id', 'input_name', 'source_id',
                  'target_id', 'source_port_id', 'target_port_id',
                  'add_node', 'update_node', 'remove_node', 'set_edges', 'bind_input'}
        fields.update(name for definition in list_definitions()
                      for name in definition['inputSchema']['properties'])
        hints = {
            'missing': 'required field', 'model_type': 'expected an object',
            'dict_type': 'expected an object', 'list_type': 'expected an array',
            'string_type': 'expected a string', 'int_type': 'expected an integer',
            'int_parsing': 'expected an integer', 'float_type': 'expected a number',
            'float_parsing': 'expected a number', 'extra_forbidden': 'unsupported field',
            'literal_error': 'expected one of the schema choices',
            'union_tag_invalid': 'unsupported operation type; see get_workflow_operations',
            'union_tag_not_found': 'required operation type',
            'selector_segment': 'use separate selector segments, e.g. ["gen","images","0"]',
            'too_short': 'expected [source node ID, output field, ...path segments]',
        }
        details = []
        field_errors = []
        # Never echo ValidationError's input/context/message: these may contain
        # the private prompt, asset data or an invalid discriminator value.
        errors = _error.errors(include_input=False, include_context=False, include_url=False)
        for item in errors[:10]:
            parts = []
            location = item['loc']
            for index, part in enumerate(location):
                if index == 2 and item['loc'][0] == 'operations' and isinstance(item['loc'][1], int):
                    continue  # Pydantic union discriminator, not a payload field.
                if part in {'constant', 'ref', 'template', 'collection'} and index > 0 and location[index - 1] != 'inputsValues':
                    continue  # FlowValue discriminators are not payload fields.
                if isinstance(part, int):
                    parts.append(f'[{part}]')
                else:
                    name = part if isinstance(part, str) and part in fields else '<field>'
                    parts.append(('.' if parts else '') + name)
            hint = hints.get(item['type'], 'does not match the declared tool schema')
            if 'collection' in location and item['type'] in {'union_tag_invalid', 'union_tag_not_found', 'model_type', 'model_attributes_type'}:
                hint = 'each collection member must be constant or ref'
            elif ('inputsValues' in location or (location and location[0] == 'value')) and item['type'] in {
                'model_type', 'model_attributes_type', 'dict_type', 'union_tag_invalid', 'union_tag_not_found',
            }:
                hint = 'each input needs {type: constant|ref|template|collection, content: ...}'
            path = ''.join(parts)
            details.append(path + ': ' + hint)
            field_errors.append({'path': path, 'reason': hint})
        if len(errors) > len(details):
            details.append(f'{len(errors) - len(details)} further field errors; fix these and retry.')
        return _reply(tool_name, 'invalid_schema', '\n'.join(details), field_errors=field_errors)
    return reply


def _api_edit_detail(exc: httpx.HTTPStatusError) -> str:
    """Keep the API's semantic error code without reflecting response payloads."""
    hints = {
        'INVALID_INPUT': '检查 inputsValues/value 的绑定结构、引用 selector 和上游依赖。每个输入须使用 {type: constant|ref|template|collection, content: ...}。',
        'INVALID_ASSET': '素材引用与任务资产不匹配。读取素材列表，核对 assetId、version、mimeType；文档不能伪装为图片。',
        'ASSET_REFERENCE_VERSION_UNDECLARED': '素材未声明 version。调用 get_latest_task 读取 assetRefs，保留 assetId 与实际 mimeType，省略 version；画布显示 V1 不代表素材有 version=1。',
        'ASSET_REFERENCE_VERSION_MISMATCH': '引用 version 与素材真实声明版本不一致。调用 get_latest_task 读取 assetRefs，复制当前素材的准确版本。',
        'ASSET_REFERENCE_MIME_MISMATCH': '引用 mimeType 与素材真实类型不一致。调用 get_latest_task 读取 assetRefs 并复制实际 mimeType；文档不能伪装为图片。',
        'INVALID_GRAPH': '检查节点结构、重复 ID、连线端口和循环依赖。',
        'INVALID_OPERATIONS': '操作结构不符合 API 契约，读取 get_workflow_operations 核对 type 和对应字段。',
        'INVALID_COMMAND': '检查命令标识、expectedRevision 与 operations 数组。',
        'NODE_NOT_FOUND': '节点不存在；读取最新画布后修正节点引用。',
    }
    # Match only API-owned fixed messages. Generic code-only feedback hid the
    # missing dependency and made the model repeat an unchanged rejected edit.
    reasons = {
        ('INVALID_INPUT', 'Input reference must name an upstream ancestor'):
            '输入引用的来源已不是上游节点。set_edges 会替换全部连线；读取最新完整 edges，保留仍被已有 inputsValues 引用的上游连线，再追加新连线。',
        ('INVALID_INPUT', 'Input reference selector is invalid'):
            'ref.content 必须为 [真实上游节点ID, 输出字段, 路径段...]；数组下标单独填写，例如 ["gen","images","0"]。',
        ('INVALID_INPUT', 'Input binding is invalid'):
            '每个输入须使用 {type: constant|ref|template|collection, content: ...}；即使常量为 null 也需要 content 字段。',
        ('INVALID_INPUT', 'Collection content must be an array'):
            'collection.content 须为数组，数组成员使用 constant 或 ref。',
        ('INVALID_INPUT', 'Collection members must be constant or ref'):
            'collection 成员仅支持 constant 或 ref，不支持模板或嵌套集合。',
        ('INVALID_INPUT', 'Collection bindings and members accept only type and content'):
            'collection 和成员的字段为 type、content；分支端口应声明在 set_edges 的对应连线中。',
        ('INVALID_INPUT', 'Collection condition sources require explicit branch edges in the same batch'):
            '请在同批 patch_workflow 的 set_edges 为每个新条件来源添加明确的 true/false 分支边，保留已有边。',
        ('INVALID_INPUT', 'Condition source port must be true or false'):
            '条件分支的 sourcePortID 须为 true 或 false。',
        ('INVALID_INPUT', 'Template must be text'):
            'template.content 须为文本；请用 collection 组合数组输入。',
        ('INVALID_INPUT', 'Template reference is malformed'):
            '检查模板的 {{节点ID.输出字段}} 引用是否完整闭合。',
        ('INVALID_GRAPH', 'Graph contains a cycle'):
            '连线形成了循环依赖。保留已有有效引用，移除新增的回路后重新提交。',
        ('INVALID_GRAPH', 'Edge references an invalid node'):
            '连线两端必须为最终画布中存在且不同的节点 ID。',
        ('INVALID_GRAPH', 'Node is invalid or duplicated'):
            '节点结构不合法或 ID 重复。读取最新画布；已有节点用 update_node，新节点分配未使用的 ID。',
    }
    try:
        detail = exc.response.json().get('error', {})
        code = detail.get('code') if isinstance(detail, dict) else None
        message = detail.get('message') if isinstance(detail, dict) else None
    except (ValueError, AttributeError):
        return ''
    if isinstance(code, str) and isinstance(message, str) and (code, message) in reasons:
        return code + ': ' + reasons[(code, message)]
    return code + ': ' + hints[code] if isinstance(code, str) and code in hints else ''


def _client_rejection(exc: httpx.HTTPStatusError) -> str | None:
    if exc.response.status_code == 409:
        return 'revision_conflict' if api_error_code(exc) == 'REVISION_CONFLICT' else None
    if exc.response.status_code in {400, 422}:
        return 'invalid_input'
    if exc.response.status_code == 404:
        try:
            code = exc.response.json().get('error', {}).get('code')
        except (ValueError, AttributeError):
            return None
        if code == 'NODE_NOT_FOUND':
            return 'invalid_input'
    return None


def build_canvas_tools(api, task_id: str, parent_run_id: str,
                       emit: Callable[[dict], None], ensure_running: Callable[[], None],
                       image_model_id=None):
    """Build scoped tools; all edits use the API's current revision and validation."""

    def asset_reader(ident):
        ensure_running()
        return api.asset(task_id, ident)

    def inspect(snap, scope, node_id):
        inspection = inspect_execution_inputs(snap, scope, node_id or None, image_model_id,
            asset_reader=asset_reader if callable(getattr(api, 'asset', None)) else None)
        for ident in inspection['deferredReferenceNodeIds']:
            node = next(item for item in snap['task']['graph']['nodes'] if item['id'] == ident)
            inspection['failures'].append(execution_failure(ValueError(
                'Reference image bytes could not be checked; restore the local asset reader before submitting'),
                phase='validation', node=node, paid=True))
        return inspection

    def submit(expected_revision: int, operations: list[dict], *, validate_locally: bool = True):
        if hasattr(api, 'command'):
            identity = json.dumps({'revision': expected_revision, 'operations': operations}, sort_keys=True, ensure_ascii=False)
            return api.command(task_id, {'commandId': str(uuid.uuid5(uuid.NAMESPACE_URL, parent_run_id + ':' + identity)),
                                         'parentRunId': parent_run_id, 'expectedRevision': expected_revision,
                                         'operations': operations})
        def build(snap):
            if snap['task']['revision'] != expected_revision:
                raise CanvasEditRejected('revision_conflict')
            if validate_locally:
                try:
                    build_patch(snap['task'], operations)
                except ValueError as exc:
                    raise CanvasEditRejected(field_errors=_local_edit_fields(exc)) from exc
            return operations
        return api.actions(task_id, build)

    def editable(tool_name: str, action: Callable[[], object]) -> str:
        ensure_running()
        try:
            result = action()
            if isinstance(result, dict) and isinstance(result.get('task'), dict):
                # Return the receipt, not another complete copy of task history.
                result = {'revision': result['task'].get('revision'), **{key: result[key]
                    for key in ('commandId', 'changes', 'semanticRevision', 'layoutRevision') if key in result}}
                if isinstance(result.get('changes'), dict):
                    result['changes'] = dict(result['changes'])
                    # Older API versions equated a nonempty graph with readiness.
                    result['changes'].pop('canExecute', None)
                result.update(executionValidation='not_checked', runSubmitted=False,
                              nextStep='画布修改已保存，尚未提交执行。按原任务继续补齐输入与配置，调用 validate_workflow 校验；用户已要求执行时，校验后调用 run_nodes。')
            return 'Workflow patch saved' + ('\n' + json.dumps(result, ensure_ascii=False, default=str) if result else '')
        except CanvasEditRejected as exc:
            detail = '\n'.join(row['path'] + ': ' + row['reason'] for row in exc.field_errors or [])
            raise ToolException(_reply(tool_name, exc.reason, detail, field_errors=exc.field_errors)) from None
        except httpx.HTTPStatusError as exc:
            category = _client_rejection(exc)
            if category is None:
                raise
            code = api_error_code(exc)
            supported = {'INVALID_INPUT', 'INVALID_ASSET', 'INVALID_GRAPH', 'INVALID_OPERATIONS',
                'INVALID_COMMAND', 'NODE_NOT_FOUND', 'REVISION_CONFLICT', 'INVALID_REVISION',
                'ASSET_REFERENCE_VERSION_UNDECLARED', 'ASSET_REFERENCE_VERSION_MISMATCH',
                'ASSET_REFERENCE_MIME_MISMATCH'}
            raise ToolException(_reply(tool_name, category, _api_edit_detail(exc),
                code=code if code in supported else 'INVALID_INPUT')) from None

    @tool
    def list_node_definitions(query: str = '', offset: int = 0, limit: int = 20) -> str:
        """Search executable node types/labels/descriptions; all query words must match one node. For different types, query each separately or leave query empty. Returns full schemas in pages; zero matches includes suggested types."""
        ensure_running()
        if offset < 0 or limit < 1:
            return 'Invalid page. Use offset >= 0 and limit >= 1.'
        terms = query.casefold().split()
        definitions = list_definitions(getattr(image_model_id, 'model', image_model_id))
        matches = [item for item in definitions if all(term in
                   (item['type'] + ' ' + item['label'] + ' ' + item['description']).casefold() for term in terms)]
        suggestions = [{'type': item['type'], 'label': item['label']} for item in definitions if not matches
                       and any(term in (item['type'] + ' ' + item['label'] + ' ' + item['description']).casefold() for term in terms)]
        return json.dumps({'total': len(matches), 'offset': offset,
                           'nextOffset': offset + limit if offset + limit < len(matches) else None,
                           'suggestedTypes': suggestions,
                           'definitions': matches[offset:offset + limit]}, ensure_ascii=False)

    @tool
    def read_task_conversation(offset: int = 0, limit: int = 20) -> str:
        """Read saved task conversation in pages without cutting message text; recover older requirements after compaction."""
        ensure_running()
        if offset < 0 or not 1 <= limit <= 100:
            return 'Invalid page. Use offset >= 0 and limit 1..100.'
        messages = api.snapshot(task_id)['task'].get('messages', [])
        return json.dumps({'messages': messages[offset:offset + limit], 'total': len(messages),
                           'nextOffset': offset + limit if offset + limit < len(messages) else None}, ensure_ascii=False)

    @tool
    def get_latest_task(node_offset: int = 0, node_limit: int = 25,
                        edge_offset: int = 0, edge_limit: int = 100,
                        asset_offset: int = 0, asset_limit: int = 25, asset_id: str = '') -> str:
        """Read current revision and complete paged graph, assets and run summaries; no string truncation."""
        ensure_running()
        if min(node_offset, edge_offset, asset_offset) < 0 or not all(
                1 <= value <= cap for value, cap in
                ((node_limit, 50), (edge_limit, 200), (asset_limit, 50))):
            return 'Invalid page. Offsets must be nonnegative; limits: nodes 1..50, edges 1..200, assets 1..50.'
        snap = api.snapshot(task_id)
        task = snap['task']; graph = task['graph']
        assets = snap.get('assets', [])
        if asset_id:
            assets = [asset for asset in assets if asset.get('id') == asset_id and asset.get('taskId') == task_id]
        selected_assets = assets[asset_offset:asset_offset + asset_limit]
        return json.dumps({
            'taskId': task_id, 'revision': task['revision'],
            'schemaVersion': graph.get('schemaVersion', 1),
            'title': task.get('title', ''), 'requirement': task.get('requirement', ''),
            'messageCount': len(task.get('messages', [])), 'readHistoryWith': 'read_task_conversation',
            'nodes': graph['nodes'][node_offset:node_offset + node_limit],
            'nodeCount': len(graph['nodes']), 'nodeOffset': node_offset,
            'edges': graph['edges'][edge_offset:edge_offset + edge_limit],
            'edgeCount': len(graph['edges']), 'edgeOffset': edge_offset,
            'assets': selected_assets,
            'assetRefs': [{'assetId': asset['id'],
                **({'version': asset['version']} if asset.get('version') is not None else {}),
                **({'mimeType': asset['mimeType']} if asset.get('mimeType') is not None else {})}
                for asset in selected_assets],
            'assetCount': len(assets), 'assetOffset': asset_offset,
            'recentRuns': snap.get('runs', [])[-10:],
            'recentNodeRuns': snap.get('nodeRuns', [])[-20:],
        }, ensure_ascii=False, default=str)

    @tool
    def get_node(node_id: str) -> str:
        """Read one current node, its incident edges and recent execution records."""
        ensure_running()
        snap = api.snapshot(task_id)
        graph = snap['task']['graph']
        node = next((item for item in graph['nodes'] if item['id'] == node_id), None)
        if node is None: return 'Node missing; call get_latest_task.'
        return json.dumps({'revision': snap['task']['revision'], 'node': node,
                           'edges': [edge for edge in graph['edges'] if node_id in
                                     {edge['sourceNodeID'], edge['targetNodeID']}],
                           'nodeRuns': [row for row in snap.get('nodeRuns', [])
                                        if row.get('nodeId') == node_id][-10:]},
                          ensure_ascii=False, default=str)

    @tool
    def get_workflow_operations() -> str:
        """Read the API-owned operation schema for atomic canvas edits and bind_input."""
        ensure_running()
        return json.dumps(api.workflow_operations(), ensure_ascii=False)

    @tool
    def validate_workflow(scope: str = 'all', node_id: str = '') -> str:
        """Check node definitions, required bindings, edges and references without running or charging."""
        ensure_running()
        snap = api.snapshot(task_id)
        try:
            inspection=inspect(snap,scope,node_id)
            order=[ident for ident in inspection['selectedNodeIds'] if ident not in inspection['deferredActivationNodeIds']+inspection['inactiveNodeIds']]
            warnings = image_workflow_advisories(snap['task']['graph'], order)
            needs_adjustment = [item for item in warnings
                                if item['code'] in {'DOCUMENT_TEXT_AS_IMAGE_PROMPT', 'PRESERVE_WITHOUT_REFERENCE'}]
            return json.dumps({'valid':not inspection['failures'], 'revision': snap['task']['revision'],
                               'readyForAgentRun': not needs_adjustment and not inspection['failures'],
                               'agentRunStatus': 'needs_adjustment' if needs_adjustment or inspection['failures'] else 'ready',
                               **({'issue':inspection['failures'][0]['message']} if inspection['failures'] else {}),
                               'warnings': warnings,**inspection}, ensure_ascii=False)
        except ValueError as exc:
            return json.dumps({'valid': False, 'revision': snap['task']['revision'],
                               'readyForAgentRun': False, 'agentRunStatus': 'invalid',
                               'issue': redact(str(exc))[:500]}, ensure_ascii=False)

    @tool
    def patch_workflow(expected_revision: int, operations: list[PatchOperation]) -> str:
        """Apply one atomic batch: typed add_node, update_node, remove_node, set_edges or bind_input."""
        # An explicit constant null is data, not an omitted optional field.
        payload = [item.model_dump(exclude_unset=True) for item in operations]
        return editable('patch_workflow', lambda: submit(expected_revision, payload,
                        validate_locally=not any(item['type'] == 'bind_input' for item in payload)))
    patch_workflow.handle_validation_error = _schema_reply('patch_workflow')
    patch_workflow.handle_tool_error = True

    @tool(args_schema=BindInputArgs)
    def bind_input(expected_revision: int, node_id: str, input_name: str,
                   value: FlowValue, source_port_id: str = '') -> str:
        """Bind a constant, ref, text template or ordered collection to one input. Use patch_workflow for new conditional collection edges."""
        operation = {'type': 'bind_input', 'id': node_id, 'inputName': input_name,
                     'value': value.model_dump()}
        if source_port_id: operation['sourcePortID'] = source_port_id
        return editable('bind_input', lambda: submit(expected_revision, [operation], validate_locally=False))
    bind_input.handle_validation_error = _schema_reply('bind_input')
    bind_input.handle_tool_error = True

    @tool
    def connect_ports(expected_revision: int, source_id: str, target_id: str,
                      source_port_id: str = '', target_port_id: str = '') -> str:
        """Connect two nodes by port; use a condition's true/false source port explicitly."""
        def action():
            snap = api.snapshot(task_id)
            if snap['task']['revision'] != expected_revision and not hasattr(api, 'command'):
                raise CanvasEditRejected('revision_conflict')
            edges = list(snap['task']['graph']['edges'])
            edge = {'sourceNodeID': source_id, 'targetNodeID': target_id}
            if source_port_id: edge['sourcePortID'] = source_port_id
            if target_port_id: edge['targetPortID'] = target_port_id
            if edge not in edges: edges.append(edge)
            return submit(expected_revision, [{'type': 'set_edges', 'edges': edges}])
        return editable('connect_ports', action)
    connect_ports.handle_validation_error = _schema_reply('connect_ports')
    connect_ports.handle_tool_error = True

    @tool
    def canvas_focus(node_ids: list[str]) -> str:
        """Focus current canvas nodes for the user without modifying the workflow."""
        ensure_running()
        snap = api.snapshot(task_id)
        existing = {node['id'] for node in snap['task']['graph']['nodes']}
        if not node_ids or len(node_ids) > 20 or any(node_id not in existing for node_id in node_ids):
            return 'Node selection changed. Call get_latest_task and choose existing node IDs.'
        emit({'type': 'canvas.focus', 'nodeIds': node_ids})
        return 'Canvas focus sent'

    @tool
    def run_nodes(expected_revision: int, runtime: ToolRuntime, scope: str = 'all', node_id: str = '', step_id: str = '') -> str:
        """Queue a separate run at the revision read from get_latest_task. node_id accepts one existing node ID, never a comma-separated list. To run the whole graph use scope='all' and omit node_id. Pass step_id from the durable goal plan when this execution fulfills that step. Returns the run ID immediately; completion and progress follow the saved execution, not this receipt."""
        ensure_running()
        snap = api.snapshot(task_id)
        if node_id and not any(node['id'] == node_id for node in snap['task']['graph']['nodes']):
            raise ToolException('未提交：node_id 必须是最新画布中的单个节点 ID，不能拼接多个 ID。先调用 get_latest_task；运行整图请使用 scope=all 并省略 node_id。')
        if snap['task']['revision'] == expected_revision or hasattr(api, 'command'):
            inspection=inspect(snap,scope,node_id)
            if inspection['failures']:
                raise ToolException(json.dumps({'submitted':False,
                    'status':'needs_verification' if any(item['recovery']=='verify' for item in inspection['failures']) else 'needs_adjustment',
                    **inspection,'message':'未提交。读取具体失败、实际输入与节点能力，按原目标修正计划或输入后重新校验，保留已有结果。提交结果未知时先核实，不重复执行。'},ensure_ascii=False))
            order=[ident for ident in inspection['selectedNodeIds'] if ident not in inspection['deferredActivationNodeIds']+inspection['inactiveNodeIds']]
            raw_document_prompts = [item for item in image_workflow_advisories(snap['task']['graph'], order)
                                    if item['code'] in {'DOCUMENT_TEXT_AS_IMAGE_PROMPT', 'PRESERVE_WITHOUT_REFERENCE'}]
            if raw_document_prompts:
                event('tool.rejected', 'Agent image run needs an image brief', level='warning',
                      operation='run_nodes', status='needs_adjustment')
                return json.dumps({'submitted': False, 'status': 'needs_adjustment',
                    'code': raw_document_prompts[0]['code'],
                    'nodeIds': [item['nodeId'] for item in raw_document_prompts],
                    'message': '未提交：' + '；'.join(item['message'] for item in raw_document_prompts)}, ensure_ascii=False)
        if not runtime.tool_call_id:
            return 'Tool call identity is missing; ask the assistant to retry this tool call.'
        request_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f'{parent_run_id}:{runtime.tool_call_id}'))
        try:
            submitted = api.submit_run(task_id, {'scope': scope, **({'nodeId': node_id} if node_id else {}),
                                                 'requestId': request_id, 'parentRunId': parent_run_id,
                                                 'expectedRevision': expected_revision,
                                                 **({'planStepId': step_id} if step_id else {})})
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if status not in {400, 404, 409, 422}:
                raise
            code = api_error_code(exc)
            hint = _EXECUTION_VALIDATION_HINTS.get(code)
            if status == 404 and code == 'RUN_NOT_FOUND':
                hint = '上级运行已不可用。读取最新任务状态。'
            if hint or status in {400, 404, 422}:
                if not hint:
                    code = 'EXECUTION_PRECHECK_FAILED'
                    hint = '调用 get_latest_task、validate_workflow 核对节点、范围和画布版本。'
                problem = api_error_problem(exc, code=code, message=hint, submission='not_sent',
                                            preserve_message=code in {'PLAN_STEP_NOT_FOUND', 'INVALID_REVISION'})
                raise ToolException(json.dumps({'submitted': False, 'problem': problem,
                    'instruction': '未提交。' + hint}, ensure_ascii=False)) from None
            # A conflicting admission may refer to an earlier submission. Its
            # outcome still needs verification before another execution request.
            hint = '核实已有运行或请求结果，保留现有产物，暂不重复提交。'
            problem = api_error_problem(exc, message=hint, submission='unknown')
            failure = execution_failure(UnknownSubmission(hint), phase='validation')
            raise ToolException(json.dumps({'submitted': False, 'status': 'needs_verification',
                'admissionCode': problem['code'], 'failures': [failure], 'problem': problem,
                'instruction': hint}, ensure_ascii=False)) from None
        run = submitted.get('run', submitted)
        return json.dumps({'runId': run['id'], 'status': run['status']}, ensure_ascii=False)
    run_nodes.handle_validation_error = _schema_reply('run_nodes')
    run_nodes.handle_tool_error = True

    @tool
    def query_available_skills() -> str:
        """Read optional business skill resources by their approved catalog."""
        ensure_running()
        return json.dumps(api.skills(), ensure_ascii=False)

    return [list_node_definitions, get_latest_task, read_task_conversation, get_node, get_workflow_operations,
            validate_workflow, patch_workflow, bind_input, connect_ports, canvas_focus,
            run_nodes, query_available_skills] + build_canvas_content_tools(api, task_id, parent_run_id, ensure_running) + build_canvas_read_tools(api, task_id, ensure_running)

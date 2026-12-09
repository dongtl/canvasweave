"""Bounded execution facts for the activity UI, independent of model prose."""
import hashlib
import json
import re
from .diagnostics import public_diagnostic_text
from .business import GOAL_FIELD_HINTS

GRAPH_EDIT_TOOLS = {'patch_workflow', 'bind_input', 'connect_ports'}
GOAL_REJECTION_FIELDS = {'INVALID_ACCEPTANCE': 'acceptance', 'INVALID_PLAN': 'plan'}


def goal_correction_matches(args, receipt, problem, scope, rejected_field=None):
    """The validated write must actually include the field the API rejected."""
    field = GOAL_REJECTION_FIELDS.get(problem.get('code'))
    if problem.get('code') == 'INVALID_GOAL' and rejected_field in GOAL_FIELD_HINTS:
        field = rejected_field
    if field:
        return args.get(field) is not None
    if problem.get('code') in {'GOAL_NOT_READY', 'DELIVERY_NOT_READY', 'DELIVERY_SCOPE_CHANGED'}:
        return receipt.get('status') in {'completed', 'deliverable'}
    if problem.get('code') == 'DELIVERY_REVIEW_ONLY':
        return (set(args) == {'status'} and args['status'] in ('completed', 'deliverable', 'waiting_user')
                and receipt.get('status') == args['status'])
    return problem.get('scope') == scope


def graph_edit_scope(name, args):
    """Hash edit identities/fields, never argument values or the old revision.

    The API recomputes this shape from the canonical saved command before it
    accepts resolution evidence. Missing/malformed targets cannot auto-resolve.
    """
    def string(value):
        return isinstance(value, str) and bool(value)
    def compact(value):
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    def ordered(values):
        return sorted(values, key=lambda value: compact(value).encode('utf-16-be'))
    def edge(value):
        if not isinstance(value, dict) or not all(string(value.get(key)) for key in ('sourceNodeID', 'targetNodeID')):
            raise ValueError
        # Ports are correctable parameters. The saved command still has to pass
        # API validation; only the connection's node endpoints identify scope.
        return [value['sourceNodeID'], value['targetNodeID']]
    try:
        if name == 'bind_input':
            operations = [{'type': 'bind_input', 'id': args.get('node_id'), 'inputName': args.get('input_name')}]
        elif name == 'patch_workflow':
            operations = args.get('operations')
        elif name == 'connect_ports':
            descriptor = ['connect_ports', *edge({'sourceNodeID': args.get('source_id'),
                'targetNodeID': args.get('target_id'), 'sourcePortID': args.get('source_port_id'),
                'targetPortID': args.get('target_port_id')})]
            return hashlib.sha256(compact([name, [descriptor]]).encode('utf-8')).hexdigest()
        else:
            return None
        if not isinstance(operations, list) or not operations:
            return None
        descriptors = []
        for operation in operations:
            if not isinstance(operation, dict):
                return None
            kind = operation.get('type')
            ident = (operation.get('node') or {}).get('id') if kind == 'add_node' else operation.get('id')
            if kind != 'set_edges' and not string(ident):
                return None
            if kind == 'bind_input' and string(operation.get('inputName')):
                descriptors.append([kind, ident, operation['inputName']])
            elif kind == 'add_node' and string(operation['node'].get('type')):
                definition = operation['node'].get('definitionVersion')
                descriptors.append([kind, ident, operation['node']['type'], definition if definition is not None else 1])
            elif kind == 'remove_node':
                descriptors.append([kind, ident])
            elif kind == 'update_node':
                data, unset = operation.get('data', {}), operation.get('unsetData', [])
                if not isinstance(data, dict) or not isinstance(unset, list) or not all(string(key) for key in unset):
                    return None
                fields = []
                for key, value in data.items():
                    if key in {'inputsValues', 'config'} and isinstance(value, dict) and value:
                        fields.extend(key + '.' + field for field in value)
                    else:
                        fields.append(key)
                descriptors.append([kind, ident, sorted(fields), sorted(unset), operation.get('position') is not None])
            elif kind == 'set_edges' and isinstance(operation.get('edges'), list):
                descriptors.append([kind, ordered([edge(item) for item in operation['edges']])])
            else:
                return None
        return hashlib.sha256(compact([name, ordered(descriptors)]).encode('utf-8')).hexdigest()
    except (ValueError, TypeError, AttributeError):
        return None

_PREFLIGHT = {
    'ACCEPTANCE_REQUIRED': '执行前缺少本次任务的检查项，未提交生成请求。',
    'ACCEPTANCE_BINDING_REQUIRED': '执行前缺少交付项与输出的对应关系，未提交生成请求。',
    'INVALID_ACCEPTANCE_BINDING': '交付项与实际输入输出不一致，未提交生成请求。',
    'ACCEPTANCE_REVISION_CONFLICT': '检查项版本已变化，未提交生成请求。',
    'REVISION_CONFLICT': '画布版本已变化，本次提交被执行前校验拦截。',
    'DELIVERY_REQUIREMENTS_CHANGED': '任务要求已更新，需要重新确认检查范围。',
    'DELIVERY_NOT_READY': '本次交付仍有待检查或调整的内容。',
    'GOAL_STOPPED': '任务已停止或等待补充，本次未提交执行。',
    'RUN_CANCELLED': '本次运行已取消，未提交执行。',
    'DOCUMENT_TEXT_AS_IMAGE_PROMPT': '资料原文尚未形成图片描述，本次未提交执行。',
    'PRESERVE_WITHOUT_REFERENCE': '保留原图细节需要明确引用，本次未提交执行。',
    'WORKFLOW_NOT_EXECUTABLE': '画布尚不满足执行条件，本次未提交执行。',
    'NODE_NOT_FOUND': '执行节点已变化，本次未提交执行。',
    'MODEL_SNAPSHOT_REQUIRED': '原运行缺少模型选择记录，本次未提交执行。',
    'TASK_NOT_FOUND': '项目不可用，本次未提交执行。',
    'INVALID_REVISION': '项目版本无效，本次未提交执行。',
    'TOOL_CALL_ID_MISSING': '工具调用身份缺失，本次未提交执行。',
}


class ToolEvidenceTracker:
    def __init__(self):
        self.calls = {}
        self.pending = {}
        self.edit_scopes = set()

    def start(self, call):
        args = call.get('args') or {}
        if not isinstance(args, dict):
            args = {}
        key = call['name'] + '\0' + str(args.get('scope', 'all')) + '\0' + str(args.get('node_id') or '')
        scope = hashlib.sha256(key.encode('utf-8')).hexdigest()
        edit_scope = graph_edit_scope(call['name'], args)
        if edit_scope:
            scope = edit_scope
            self.edit_scopes.add(scope)
        elif call['name'] == 'update_task_goal':
            # A status update cannot settle an invalid acceptance/plan write.
            fields = args.keys() & (GOAL_FIELD_HINTS.keys() | {'acceptance'})
            # The tool submits active for an omitted status. Use one scope for
            # these equivalent writes in both rejection counting and settlement.
            if args.get('status') == 'active':
                fields.discard('status')
            scope = hashlib.sha256(json.dumps([call['name'], sorted(fields)],
                ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()
        self.calls[call['id']] = (call['name'], scope)

    def restore(self, evidence):
        """Restore safe unresolved facts after native history compaction/reopen."""
        for row in evidence:
            problem = row.get('problem') or {}
            scope, call_id, name = problem.get('scope'), row.get('toolCallId'), row.get('toolName')
            if (row.get('state') != 'resolved' and problem.get('submission') == 'not_sent' and call_id
                    and isinstance(scope, str) and re.fullmatch('[a-f0-9]{64}', scope)
                    and name in {'run_nodes', *GRAPH_EDIT_TOOLS}):
                self.calls[call_id] = (name, scope)
                if name in GRAPH_EDIT_TOOLS:
                    self.edit_scopes.add(scope)
                if call_id not in self.pending.setdefault(scope, []):
                    self.pending[scope].append(call_id)

    def failed(self, call_id, name, text, receipt=None):
        scope = self.calls.get(call_id, ('', '0' * 64))[1]
        problem = receipt.get('problem') if isinstance(receipt, dict) else None
        if (isinstance(problem, dict) and isinstance(problem.get('code'), str)
                and re.fullmatch(r'[A-Z][A-Z0-9_]{0,63}', problem['code'])
                and isinstance(problem.get('message'), str) and problem['message'].strip()
                and problem.get('submission') in ('not_sent', 'unknown')):
            if (name == 'run_nodes' or name in GRAPH_EDIT_TOOLS and scope in self.edit_scopes) and problem['submission'] == 'not_sent' and call_id:
                self.pending.setdefault(scope, []).append(call_id)
            result = {'code': problem['code'], 'message': public_diagnostic_text(problem['message'])[:1000],
                      'submission': problem['submission'], 'scope': scope}
            if name == 'update_task_goal' and problem['code'] == 'DELIVERY_SCOPE_CHANGED' and isinstance(problem.get('details'), dict):
                result['details'] = problem['details']
            return result
        failures=receipt.get('failures') if isinstance(receipt,dict) else None
        if isinstance(failures,list) and failures and all(isinstance(row,dict) and row.get('schemaVersion')==1 and
                re.fullmatch(r'[A-Z][A-Z0-9_]{0,127}',str(row.get('code',''))) for row in failures):
            known=receipt.get('submitted') is False and all(row.get('submission') in {'not_sent','local'} for row in failures)
            if known and call_id:self.pending.setdefault(scope,[]).append(call_id)
            code=failures[0]['code']
            if known and code not in {'INPUT_VALIDATION_FAILED','EXECUTION_DEPENDENCY_UNAVAILABLE'}:code='EXECUTION_PRECHECK_FAILED'
            return {'code':code,'message':('输入或依赖校验未通过，本次未提交执行；助手可修正后继续。' if known
                    else '已有执行结果需要核实，保留现有产物，暂不重复提交。'), 'submission':'not_sent' if known else 'unknown','scope':scope}
        code = 'TOOL_FAILED'
        if name == 'run_nodes':
            if isinstance(receipt, dict) and receipt.get('submitted') is False and receipt.get('code') in _PREFLIGHT:
                code = receipt['code']
            elif text.startswith('Workflow is not executable:'):
                code = 'WORKFLOW_NOT_EXECUTABLE'
            elif text.startswith('Tool call identity is missing;'):
                code = 'TOOL_CALL_ID_MISSING'
            elif text.startswith('未提交：node_id'):
                code = 'NODE_NOT_FOUND'
            elif text.startswith('Workflow revision changed. Call get_latest_task'):
                code = 'REVISION_CONFLICT'
            elif text.startswith('未提交 · '):
                candidate = text.split(' · ', 2)[1]
                if candidate in _PREFLIGHT:
                    code = candidate
        known = code in _PREFLIGHT
        if known and call_id:
            self.pending.setdefault(scope, []).append(call_id)
        return {'code': code, 'message': _PREFLIGHT.get(code, '工具处理未完成，现有记录无法确认具体原因或提交情况。'),
                'submission': 'not_sent' if known else 'unknown', 'scope': scope}

    def completed(self, call_id, name, receipt):
        if not isinstance(receipt, dict):
            return {}
        scope = self.calls.get(call_id, ('', ''))[1]
        admitted = name == 'run_nodes' and isinstance(receipt.get('runId'), str)
        corrected = name in GRAPH_EDIT_TOOLS and scope in self.edit_scopes and isinstance(receipt.get('commandId'), str) and bool(receipt['commandId'])
        if not (admitted or corrected):
            return {}
        resolved = list(dict.fromkeys(self.pending.pop(scope, [])))
        return {'resolutionScope': scope, 'resolvesToolCallIds': resolved} if resolved else {}

    def finish(self, call_id, name, text, artifact=None, error=False):
        try:
            receipt_text = (text.partition('\n')[2] if name in GRAPH_EDIT_TOOLS and isinstance(text, str)
                            and text.startswith('Workflow patch saved\n') else text)
            receipt = json.loads(receipt_text)
        except (ValueError, TypeError):
            receipt = None
        local_rejection = name in {'run_nodes', *GRAPH_EDIT_TOOLS} and (
            isinstance(receipt, dict) and receipt.get('submitted') is False or
            isinstance(text, str) and text.startswith(('Workflow is not executable:', 'Tool call identity is missing;')))
        result = {'type':'tool.failed' if error or local_rejection else 'tool.completed', 'toolName':name or 'tool'}
        if call_id:
            result['toolCallId'] = call_id
        if result['type'] == 'tool.failed':
            result['problem'] = self.failed(call_id, name, text, receipt)
            return result
        if isinstance(receipt, dict):
            if name == 'run_nodes' and isinstance(receipt.get('runId'), str):
                result['relatedRunId'] = receipt['runId']
            if isinstance(receipt.get('commandId'), str):
                result['commandId'] = receipt['commandId']
        result.update(self.completed(call_id, name, receipt))
        read_kind = 'document' if name == 'read_workspace_document' else 'image'
        candidates = (artifact.get('images', []) if name == 'compare_workspace_images' and isinstance(artifact, dict)
                      else [artifact] if name == 'view_workspace_image' else [receipt] if name == 'read_workspace_document' else [])
        reads = []
        for ref in candidates:
            if not isinstance(ref, dict) or not isinstance(ref.get('assetId'), str):
                continue
            row = {'assetId':ref['assetId'], 'kind':read_kind}
            if isinstance(ref.get('version'), (int, str)):
                row['version'] = ref['version']
            if isinstance(ref.get('sourceHash'), str) and len(ref['sourceHash']) == 64:
                row['sha256'] = ref['sourceHash']
            reads.append(row)
        if reads:
            result['readAssets'] = reads
        return result

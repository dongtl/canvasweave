"""Offline checks for the model-facing graph edit tools."""
import copy
import json
import unittest
from unittest.mock import Mock
import httpx
from langchain.tools import ToolRuntime

from agent.runtime import AgentRuntime


class Actions:
    def __init__(self):
        self.graph = {'schemaVersion': 2, 'nodes': [], 'edges': []}
        self.revision = 0
        self.writes = []
        self.failure = None

    def snapshot(self, _task_id):
        return {'task': {'id': 'task', 'revision': self.revision,
                         'graph': copy.deepcopy(self.graph)}, 'assets': [], 'nodeRuns': []}

    def actions(self, task_id, build, message=None):
        if self.failure: raise self.failure
        ops = build(self.snapshot(task_id))
        self.writes.append(ops)
        self.revision += 1

    def workflow_operations(self):
        return {'operations': ['bind_input']}

    def submit_run(self, task_id, payload):
        self.submitted = payload
        return {'run': {'id': 'separate-run', 'status': 'queued'}}


class V2ToolTests(unittest.TestCase):
    def test_history_tool_returns_full_text_and_explicit_pagination(self):
        from agent.canvas_tools import build_canvas_tools
        text = '完整历史' * 5000
        api = Mock()
        api.snapshot.return_value = {'task': {'messages': [{'role': 'user', 'text': text}, {'role': 'user', 'text': '第二条'}]}}
        tools = {t.name: t for t in build_canvas_tools(api, 'task', 'run', lambda _: None, lambda: None)}
        result = json.loads(tools['read_task_conversation'].invoke({'limit': 1}))
        self.assertEqual(result['messages'][0]['text'], text)
        self.assertEqual(result['nextOffset'], 1)

    def setUp(self):
        self.api = Actions()
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = self.api
        runtime._ensure_running = Mock()
        self.tools = {item.name: item for item in runtime._tools_v2('task', 'run')}

    def test_catalog_schema_exposes_all_patch_variants(self):
        schema = str(self.tools['patch_workflow'].args_schema.model_json_schema())
        for name in ('add_node', 'update_node', 'remove_node', 'set_edges'):
            self.assertIn(name, schema)
        self.assertIn('expected_revision', schema)
        self.assertIn('operations', schema)

    def test_unsupported_operation_is_correctable_without_write(self):
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0,
                                                      'operations': [{'type': 'unsupported'}]})
        self.assertIn('get_workflow_operations', result)
        self.assertEqual(self.api.writes, [])

    def test_bare_node_inputs_report_each_field_and_binding_shape_without_payload(self):
        operation = {'type': 'add_node', 'node': {'id': 'image-1', 'type': 'image.generate',
            'position': {'x': 0, 'y': 0}, 'data': {'label': '图片', 'inputsValues': {
                'prompt': 'private prompt api_key=do-not-echo',
                'references': [{'assetId': 'private-asset-id'}]}}}}
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [operation]})
        self.assertIn('operations[0].node.data.inputsValues.prompt', result)
        self.assertIn('operations[0].node.data.inputsValues.references', result)
        self.assertIn('constant', result)
        self.assertIn('content', result)
        self.assertIn('保留', result)
        self.assertNotIn('private prompt', result)
        self.assertNotIn('do-not-echo', result)
        self.assertNotIn('private-asset-id', result)
        self.assertEqual(self.api.writes, [])

    def test_binding_missing_content_reports_field_without_echoing_values(self):
        result = self.tools['bind_input'].invoke({'expected_revision': 0, 'node_id': 'image-1',
            'input_name': 'prompt', 'value': {'type': 'constant'}})
        self.assertIn('value.content', result)
        self.assertIn('required', result)
        self.assertEqual(self.api.writes, [])

    def test_unknown_input_key_is_not_echoed_in_schema_error_path(self):
        operation = {'type': 'add_node', 'node': {'id': 'image-1', 'type': 'image.generate',
            'position': {'x': 0, 'y': 0}, 'data': {'label': '图片', 'inputsValues': {
                'private-asset-id': 'private prompt'}}}}
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [operation]})
        self.assertIn('operations[0].node.data.inputsValues.<field>', result)
        self.assertNotIn('private-asset-id', result)
        self.assertNotIn('private prompt', result)
        self.assertEqual(self.api.writes, [])

    def test_invalid_collection_bindings_are_rejected_at_the_tool_boundary(self):
        payload = {'expected_revision': 0, 'node_id': 'target', 'input_name': 'references'}
        cases = [
            ({'type': 'template', 'content': ['private-a']}, 'value.content', 'string'),
            ({'type': 'collection', 'content': [{'type': 'ref', 'content': ['source', 'images.0']}]},
             'value.content[0].content[1]', 'segments'),
            ({'type': 'collection', 'content': [{'type': 'collection', 'content': []}]},
             'value.content[0]', 'constant or ref'),
        ]
        for value, field, hint in cases:
            with self.subTest(value=value):
                result = self.tools['bind_input'].invoke({**payload, 'value': value})
                self.assertIn(field, result)
                self.assertIn(hint, result)
                self.assertNotIn('private-a', result)
        self.assertEqual(self.api.writes, [])

    def test_update_node_tool_checks_binding_shapes_before_a_mixed_batch_can_write(self):
        operations = [
            {'type': 'update_node', 'id': 'target',
             'data': {'inputsValues': {'references': {'type': 'template', 'content': ['private-a']}}}},
            {'type': 'bind_input', 'id': 'target', 'inputName': 'prompt',
             'value': {'type': 'constant', 'content': 'A prompt'}},
        ]
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': operations})
        self.assertIn('operations[0].data.inputsValues.references.content', result)
        self.assertIn('string', result)
        self.assertNotIn('private-a', result)
        self.assertEqual(self.api.writes, [])

    def test_valid_typed_node_inputs_keep_original_binding_values(self):
        values = {'text': {'type': 'constant', 'content': '用户原始文案'},
                  'files': {'type': 'constant', 'content': []}}
        operation = {'type': 'add_node', 'node': {'id': 'input-1', 'type': 'input',
            'position': {'x': 0, 'y': 0}, 'data': {'label': '输入', 'inputsValues': values}}}
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [operation]})
        self.assertIn('saved', result)
        self.assertEqual(self.api.writes[0][0]['node']['data']['inputsValues'], values)

    def test_api_asset_rejection_preserves_code_and_repair_hint_not_response_payload(self):
        request = httpx.Request('POST', 'http://offline.test/commands')
        response = httpx.Response(400, json={'error': {'code': 'INVALID_ASSET',
            'message': 'private payload api_key=do-not-echo', 'input': {'assetId': 'private-asset-id'}}}, request=request)
        self.api.failure = httpx.HTTPStatusError('private server detail', request=request, response=response)
        result = self.tools['bind_input'].invoke({'expected_revision': 0, 'node_id': 'image-1',
            'input_name': 'references', 'value': {'type': 'constant', 'content': []}})
        self.assertIn('INVALID_ASSET', result)
        self.assertIn('mimeType', result)
        self.assertIn('保留', result)
        for private in ('private payload', 'do-not-echo', 'private-asset-id', 'private server detail'):
            self.assertNotIn(private, result)
        self.assertEqual(self.api.writes, [])

    def test_saved_draft_does_not_repeat_legacy_api_claim_that_it_is_executable(self):
        self.api.command = lambda *_: {'task': {'revision': 1}, 'commandId': 'saved',
            'changes': {'canExecute': True, 'nodeIds': ['image-1']}}
        operation = {'type': 'add_node', 'node': {'id': 'image-1', 'type': 'image.generate',
            'position': {'x': 0, 'y': 0}, 'data': {'label': '未完成的图片节点'}}}
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [operation]})
        receipt = json.loads(result.split('\n', 1)[1])
        self.assertNotIn('canExecute', receipt['changes'])
        self.assertEqual(receipt['executionValidation'], 'not_checked')
        self.assertFalse(receipt['runSubmitted'])
        self.assertIn('validate_workflow', receipt['nextStep'])

    def test_add_node_and_revision_conflict(self):
        operation = {'type': 'add_node', 'node': {'id': 'input-1', 'type': 'input',
                     'definitionVersion': 1, 'position': {'x': 0, 'y': 0},
                     'data': {'label': '输入', 'config': {}, 'inputsValues': {}}}}
        self.assertIn('saved', self.tools['patch_workflow'].invoke(
            {'expected_revision': 0, 'operations': [operation]}))
        self.assertEqual(self.api.writes[0][0]['node']['id'], 'input-1')
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [operation]})
        self.assertIn('revision', result.lower())
        tool_result = self.tools['patch_workflow'].invoke({'type': 'tool_call', 'id': 'call-revision',
            'name': 'patch_workflow', 'args': {'expected_revision': 0, 'operations': [operation]}})
        self.assertEqual(tool_result.status, 'error')
        self.assertEqual(len(self.api.writes), 1)

    def test_unknown_infrastructure_error_propagates(self):
        self.api.failure = RuntimeError('database unavailable')
        with self.assertRaisesRegex(RuntimeError, 'database unavailable'):
            self.tools['patch_workflow'].invoke({'expected_revision': 0,
                                                 'operations': [{'type': 'remove_node', 'id': 'x'}]})

    def test_api_response_decode_error_is_not_treated_as_edit_error(self):
        self.api.failure = json.JSONDecodeError('invalid response', '{', 0)
        with self.assertRaises(json.JSONDecodeError):
            self.tools['patch_workflow'].invoke({'expected_revision': 0,
                                                 'operations': [{'type': 'remove_node', 'id': 'x'}]})

    def test_explicit_null_binding_survives_typed_patch(self):
        self.api.graph['nodes'] = [{'id': 'input-1', 'type': 'input', 'definitionVersion': 1,
                                    'position': {'x': 0, 'y': 0},
                                    'data': {'label': '输入', 'config': {}, 'inputsValues': {}}}]
        result = self.tools['patch_workflow'].invoke({'expected_revision': 0, 'operations': [
            {'type': 'bind_input', 'id': 'input-1', 'inputName': 'data',
             'value': {'type': 'constant', 'content': None}}]})
        self.assertIn('saved', result)
        self.assertIn('content', self.api.writes[0][0]['value'])
        self.assertIsNone(self.api.writes[0][0]['value']['content'])

    def test_known_missing_node_is_tool_error_but_other_404_propagates(self):
        request = httpx.Request('POST', 'http://offline.test/actions')
        def failure(code):
            response = httpx.Response(404, json={'error': {'code': code}}, request=request)
            return httpx.HTTPStatusError('offline 404', request=request, response=response)
        self.api.failure = failure('NODE_NOT_FOUND')
        result = self.tools['bind_input'].invoke({'type': 'tool_call', 'id': 'call-1',
            'name': 'bind_input', 'args': {'expected_revision': 0, 'node_id': 'x',
                'input_name': 'data', 'value': {'type': 'constant', 'content': None}}})
        self.assertEqual(result.status, 'error')
        self.assertIn('Invalid workflow edit', result.content)
        self.api.failure = failure('ROUTE_NOT_FOUND')
        with self.assertRaises(httpx.HTTPStatusError):
            self.tools['bind_input'].invoke({'expected_revision': 0, 'node_id': 'x',
                'input_name': 'data', 'value': {'type': 'constant', 'content': None}})

    def test_bind_and_connect_input_errors_return_tool_results(self):
        malformed = self.tools['bind_input'].invoke({'expected_revision': 0, 'node_id': 'x',
                                                      'input_name': 'text', 'flow_value_json': '{'})
        self.assertIn('Invalid workflow edit', malformed)
        missing = self.tools['connect_ports'].invoke({'expected_revision': 0,
                                                       'source_id': 'x', 'target_id': 'y'})
        self.assertIn('Invalid workflow edit', missing)
        schema = self.tools['bind_input'].invoke({'expected_revision': 0})
        self.assertIn('Invalid workflow edit', schema)
        self.assertEqual(self.api.writes, [])

    def test_bind_input_uses_shared_api_operation_and_run_nodes_only_queues(self):
        self.api.graph['nodes'] = [{'id': 'input-1', 'type': 'input', 'definitionVersion': 1,
                                    'position': {'x': 0, 'y': 0},
                                    'data': {'label': '输入', 'config': {}, 'inputsValues': {}}}]
        bound = self.tools['bind_input'].invoke({'expected_revision': 0, 'node_id': 'input-1',
                                                  'input_name': 'text',
                                                  'value': {'type': 'constant', 'content': 'hello'}})
        self.assertIn('saved', bound)
        self.assertEqual(self.api.writes[-1][0]['type'], 'bind_input')
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _x: None,
                              tool_call_id='call-1', store=None)
        result = self.tools['run_nodes'].invoke({'scope': 'all', 'expected_revision': 1, 'runtime': runtime})
        self.assertIn('separate-run', result)
        self.assertEqual(self.api.submitted['parentRunId'], 'run')
        self.assertEqual(self.api.submitted['expectedRevision'], 1)

    def test_run_nodes_rejects_comma_joined_ids_without_submission(self):
        self.api.submit_run = Mock()
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _x: None,
                              tool_call_id='bad-target', store=None)
        result = self.tools['run_nodes'].invoke({'expected_revision': 0, 'node_id': 'gen1,gen2,gen3', 'runtime': runtime})
        self.assertIn('get_latest_task', result)
        self.api.submit_run.assert_not_called()

    def test_run_submission_input_rejections_are_correctable_but_server_errors_escape(self):
        self.api.graph['nodes'] = [{'id': 'input-1', 'type': 'input', 'definitionVersion': 1,
                                    'position': {'x': 0, 'y': 0},
                                    'data': {'label': '输入', 'config': {}, 'inputsValues': {}}}]
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _x: None,
                              tool_call_id='queue-1', store=None)
        for status in (400, 404, 422, 500):
            with self.subTest(status=status):
                request = httpx.Request('POST', 'http://business/internal/tasks/task/runs')
                response = httpx.Response(status, request=request, json={'error': {'code': 'NODE_NOT_FOUND', 'message': 'private payload'}})
                self.api.submit_run = Mock(side_effect=httpx.HTTPStatusError('submission rejected', request=request, response=response))
                args = {'expected_revision': 0, 'scope': 'all', 'runtime': runtime}
                if status == 500:
                    with self.assertRaises(httpx.HTTPStatusError):
                        self.tools['run_nodes'].invoke(args)
                else:
                    result = self.tools['run_nodes'].invoke(args)
                    self.assertIn('未提交', result)
                    self.assertNotIn('private payload', result)

    def test_run_submission_acceptance_rejections_keep_fixed_code_and_recovery(self):
        self.api.graph['nodes'] = [{'id': 'input-1', 'type': 'input', 'definitionVersion': 1,
                                    'position': {'x': 0, 'y': 0},
                                    'data': {'label': '输入', 'config': {}, 'inputsValues': {}}}]
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='queue-1', store=None)
        for code, hint in [('ACCEPTANCE_REQUIRED', 'update_task_goal'), ('INVALID_ACCEPTANCE_BINDING', '独立')]:
            with self.subTest(code=code):
                request = httpx.Request('POST', 'http://business/internal/tasks/task/runs')
                response = httpx.Response(409, request=request, json={'error': {'code': code, 'message': 'private payload'}})
                self.api.submit_run = Mock(side_effect=httpx.HTTPStatusError('submission rejected', request=request, response=response))
                result = self.tools['run_nodes'].invoke({'expected_revision': 0, 'scope': 'all', 'runtime': runtime})
                self.assertIn(code, result)
                self.assertIn(hint, result)
                self.assertNotIn('private payload', result)
                self.assertNotIn('revision_conflict', result)


if __name__ == '__main__': unittest.main()

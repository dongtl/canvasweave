"""Language-facing canvas actions retain scope and never silently generate."""
import copy
import json
import unittest
from types import SimpleNamespace

import httpx
from langchain.tools import ToolRuntime
from langchain_core.messages import AIMessage

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.runtime_control import RunInterrupted


KEY = '["source","images",0]'


class CanvasBusiness:
    def __init__(self):
        self.reads, self.selections, self.edits = [], [], []
        self.failure = None
        self.images = [{'id': KEY, 'nodeId': 'source', 'output': 'images', 'index': 0,
                        'label': '主图', 'current': {'id': 'old', 'assetId': 'old', 'version': 1},
                        'versions': [{'id': str(i), 'assetId': str(i), 'version': i + 1} for i in range(45)],
                        'candidateCount': 1, 'pendingNodeIds': []}]

    def canvas_images(self, task_id, parent_run_id):
        self.reads.append((task_id, parent_run_id))
        return {'images': copy.deepcopy(self.images)}

    def select_canvas_image(self, task_id, content_id, payload):
        if self.failure:
            raise self.failure
        self.selections.append((task_id, content_id, copy.deepcopy(payload)))
        image = copy.deepcopy(self.images[0])
        image['current'] = {'id': payload['assetId'], 'assetId': payload['assetId'], 'version': 2}
        return {'task': {'revision': 9, 'messages': ['PRIVATE-TASK-CONTENT']}, 'images': [image]}

    def edit_canvas_image(self, task_id, content_id, payload):
        self.edits.append((task_id, content_id, copy.deepcopy(payload)))
        return {'task': {'revision': 10, 'messages': ['PRIVATE-TASK-CONTENT']},
                'run': {'id': 'candidate-run', 'status': 'queued'}, 'nodeId': 'candidate-step'}


class CanvasContentToolsTests(unittest.TestCase):
    def setUp(self):
        self.api = CanvasBusiness()
        self.tools = {tool.name: tool for tool in build_canvas_tools(
            self.api, 'task', 'parent', lambda _: None, lambda: None)}
        self.runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                                   tool_call_id='tool-call', store=None)

    def invoke(self, name, args):
        self.assertIn(name, self.tools)
        return self.tools[name].invoke(args)

    def test_content_summary_is_read_only_and_does_not_dump_all_versions(self):
        result = json.loads(self.invoke('read_canvas_images', {'limit': 1}))
        self.assertEqual(result['images'][0]['current']['assetId'], 'old')
        self.assertEqual(result['images'][0]['versionCount'], 45)
        self.assertNotIn('versions', result['images'][0])
        self.assertEqual(self.api.reads, [('task', 'parent')])
        self.assertEqual(self.api.selections, [])
        self.assertEqual(self.api.edits, [])

    def test_history_is_explicitly_paged_and_never_changes_current(self):
        result = json.loads(self.invoke('read_canvas_image_versions',
                                       {'content_id': KEY, 'offset': 9, 'limit': 7}))
        self.assertEqual([v['id'] for v in result['versions']], ['9', '10', '11', '12', '13', '14', '15'])
        self.assertEqual(result['nextOffset'], 16)
        self.assertEqual(self.api.images[0]['current']['assetId'], 'old')
        self.assertEqual(self.api.selections, [])

    def test_invalid_pagination_does_not_fetch_image_history(self):
        result = self.invoke('read_canvas_images', {'offset': -1})
        self.assertIn('分页范围不合法', result)
        result = self.invoke('read_canvas_image_versions', {'content_id': KEY, 'limit': 51})
        self.assertIn('分页范围不合法', result)
        self.assertEqual(self.api.reads, [])

    def test_selection_submits_exact_owner_current_guard_and_stable_identity_without_edit(self):
        args = {'content_id': KEY, 'asset_id': 'upload', 'expected_current_asset_id': 'old',
                'expected_revision': 8, 'runtime': self.runtime}
        first = json.loads(self.invoke('select_canvas_image', args))
        self.invoke('select_canvas_image', args)
        task_id, content_id, body = self.api.selections[0]
        self.assertEqual((task_id, content_id), ('task', KEY))
        self.assertEqual({k: body[k] for k in ['parentRunId', 'expectedRevision', 'assetId', 'expectedCurrentAssetId']},
                         {'parentRunId': 'parent', 'expectedRevision': 8, 'assetId': 'upload',
                          'expectedCurrentAssetId': 'old'})
        self.assertEqual(body['requestId'], self.api.selections[1][2]['requestId'])
        self.assertEqual(first['current']['assetId'], 'upload')
        self.assertFalse(first['runSubmitted'])
        self.assertNotIn('PRIVATE-TASK-CONTENT', str(first))
        self.assertEqual(self.api.edits, [])

    def test_edit_pins_explicit_base_and_returns_actual_queued_run_without_claiming_selection(self):
        result = json.loads(self.invoke('edit_canvas_image',
            {'content_id': KEY, 'base_asset_id': 'old', 'expected_revision': 8,
             'prompt': '把光线调暖，保留主体', 'runtime': self.runtime}))
        self.assertEqual(self.api.edits[0][2]['baseAssetId'], 'old')
        self.assertEqual(self.api.edits[0][2]['parentRunId'], 'parent')
        self.assertEqual(result['runId'], 'candidate-run')
        self.assertEqual(result['status'], 'queued')
        self.assertEqual(self.api.selections, [])
        self.assertEqual(self.api.images[0]['current']['assetId'], 'old')
        self.assertNotIn('PRIVATE-TASK-CONTENT', str(result))

    def test_stale_selection_points_to_current_image_and_revision_without_exposing_server_body(self):
        request = httpx.Request('POST', 'http://test/select')
        for code in ['CANVAS_SELECTION_CHANGED', 'REVISION_CONFLICT']:
            with self.subTest(code=code):
                self.api.failure = httpx.HTTPStatusError('rejected', request=request,
                    response=httpx.Response(409, request=request,
                        json={'error': {'code': code, 'message': 'not-shown-private'}}))
                text = self.invoke('select_canvas_image',
                    {'content_id': KEY, 'asset_id': 'upload', 'expected_current_asset_id': 'old',
                     'expected_revision': 8, 'runtime': self.runtime})
                self.assertIn('read_canvas_images', text)
                self.assertIn('get_latest_task', text)
                self.assertNotIn('not-shown-private', text)
        self.assertEqual(self.api.selections, [])

    def test_refused_edit_explains_when_to_stop_without_exposing_server_body(self):
        for status, code, guidance in [
            (401, 'UNAUTHORIZED', '无权'),
            (403, 'FORBIDDEN', '无权'),
            (404, 'RUN_NOT_FOUND', '不属于当前项目'),
            (409, 'RUN_FINISHED', '上级运行已结束'),
            (409, 'GOAL_STOPPED', '目标已停止'),
            (409, 'RUN_CANCELLED', '运行已取消'),
            (409, 'REVIEW_ONLY', '只能读取'),
            (409, 'IDEMPOTENCY_CONFLICT', '核对原请求'),
            (409, 'private-unrecognized-code', '不要自动重试'),
            (500, 'INTERNAL_ERROR', '不要自动重新提交生成'),
        ]:
            with self.subTest(code=code):
                def handle(request):
                    return httpx.Response(status, json={'error': {
                        'code': code, 'message': 'not-shown-private',
                    }})
                api = BusinessAPI('http://business', 'test-only-token', transport=httpx.MockTransport(handle))
                self.addCleanup(api.client.close)
                tools = {tool.name: tool for tool in build_canvas_tools(
                    api, 'task', 'parent', lambda _: None, lambda: None)}
                text = tools['edit_canvas_image'].invoke({
                    'content_id': KEY, 'base_asset_id': 'old', 'expected_revision': 8,
                    'prompt': 'warm light', 'runtime': self.runtime})
                self.assertIn(guidance, text)
                self.assertNotIn(code, text)
                self.assertNotIn('not-shown-private', text)
                self.assertNotIn('get_latest_task', text)
                if code == 'IDEMPOTENCY_CONFLICT':
                    self.assertIn('不要重新提交', text)

    def test_stopped_parent_cannot_read_or_change_selection(self):
        def stopped():
            raise RunInterrupted('stopped')
        tools = {tool.name: tool for tool in build_canvas_tools(
            self.api, 'task', 'parent', lambda _: None, stopped)}
        self.assertIn('read_canvas_images', tools)
        with self.assertRaises(RunInterrupted):
            tools['read_canvas_images'].invoke({})
        self.assertEqual(self.api.reads, [])

    def test_business_client_uses_authenticated_internal_content_routes(self):
        calls = []
        def handle(request):
            calls.append(request)
            return httpx.Response(200, json={'images': []})
        api = BusinessAPI('http://business', 'test-only-token', transport=httpx.MockTransport(handle))
        self.assertTrue(callable(getattr(api, 'canvas_images', None)))
        self.assertTrue(callable(getattr(api, 'select_canvas_image', None)))
        api.canvas_images('task', 'parent')
        api.select_canvas_image('task', KEY, {'parentRunId': 'parent', 'assetId': 'upload'})
        self.assertEqual(calls[0].url.params['parentRunId'], 'parent')
        self.assertEqual(calls[1].url.path, '/internal/tasks/task/canvas-images/' + KEY + '/select')
        self.assertEqual(json.loads(calls[1].content), {'parentRunId': 'parent', 'assetId': 'upload'})
        self.assertEqual(calls[1].headers['X-Internal-Token'], 'test-only-token')

    def test_review_only_middleware_blocks_both_free_selection_and_candidate_generation(self):
        from agent.delivery_review import AuthoritativeDeliveryMiddleware, ImageDeliveryReviewMiddleware
        middlewares = [AuthoritativeDeliveryMiddleware(lambda *_: None, review_only=True),
                       ImageDeliveryReviewMiddleware(lambda *_: {})]
        middlewares[1].review_only = True
        for middleware in middlewares:
            for name in ['select_canvas_image', 'edit_canvas_image']:
                with self.subTest(middleware=type(middleware).__name__, tool=name):
                    request = SimpleNamespace(state={'messages': []},
                        tool_call={'name': name, 'id': 'mutate', 'args': {}})
                    result = middleware.wrap_tool_call(request,
                        lambda _: self.fail('Review must not call a canvas writer'))
                    self.assertEqual(result.status, 'error')

    def test_simultaneous_review_request_prevents_canvas_mutation_in_the_same_turn(self):
        from agent.delivery_review import AuthoritativeDeliveryMiddleware
        middleware = AuthoritativeDeliveryMiddleware(lambda *_: None)
        message = AIMessage(content='', tool_calls=[
            {'name': 'request_delivery_review', 'args': {}, 'id': 'review'},
            {'name': 'edit_canvas_image', 'args': {}, 'id': 'edit'},
        ])
        request = SimpleNamespace(state={'messages': [message]},
                                  tool_call={'name': 'edit_canvas_image', 'id': 'edit', 'args': {}})
        result = middleware.wrap_tool_call(request, lambda _: self.fail('Review and generation cannot run together'))
        self.assertEqual(result.status, 'error')


if __name__ == '__main__':
    unittest.main()

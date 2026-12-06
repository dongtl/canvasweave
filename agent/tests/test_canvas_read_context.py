import json
import unittest
from types import SimpleNamespace

import httpx
from langchain_core.tools import ToolException
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.roles import default_roles
from agent.runtime import AgentRuntime
from agent.conversation import DeepConversation
from tests.test_deep_chat import ReplyModel


def context(scope=None):
    return {'protocol': 'canvas-context/1', 'projectId': 'project', 'goalId': 'goal',
        'view': {'taskRevision': 9, 'semanticRevision': 7, 'layoutRevision': 1, 'eventSequence': 109},
        'coverage': {'partial': True, 'totalNodes': 1000, 'includedNodeIds': scope or ['selected']},
        'control': {'goalStatus': 'active', 'unknownPaidRunIds': ['paid-old']},
        'nodes': [{'id': 'selected', 'configuration': {'inputsValues': {'prompt': {'preview': 'long',
            'characters': 20000, 'readWith': {'tool': 'get_node', 'node_id': 'selected'}}}}}],
        'relationships': [], 'changes': {'hasMore': True, 'total': 200, 'items': []},
        'readMore': [{'tool': 'read_canvas_changes', 'after_sequence': 0}]}


class CanvasReadContextTests(unittest.TestCase):
    def test_business_reads_encode_scope_and_fixed_watermark_without_losing_exact_values(self):
        requests = []
        long_value = '完整原文' * 4000
        def transport(request):
            requests.append(request)
            if request.url.path.endswith('canvas-changes'):
                return httpx.Response(200, json={'events': [{'sequence': 8, 'before': long_value, 'after': 'new'}],
                    'watermark': 109, 'total': 200, 'nextSequence': 8, 'hasMore': True})
            return httpx.Response(200, json=context(['中文 / node']))
        api = BusinessAPI('http://offline', 'token', httpx.MockTransport(transport))
        self.addCleanup(api.client.close)
        self.assertTrue(callable(getattr(api, 'canvas_context', None)), 'current canvas read API is required')
        self.assertTrue(callable(getattr(api, 'canvas_changes', None)), 'paged change read API is required')
        result = api.canvas_context('project', ['中文 / node'], after_sequence=5, node_limit=10)
        self.assertEqual(result['coverage']['totalNodes'], 1000)
        self.assertEqual(json.loads(requests[-1].url.params['nodeIds']), ['中文 / node'])
        self.assertEqual(requests[-1].url.params['afterSequence'], '5')
        changes = api.canvas_changes('project', after_sequence=7, through_sequence=109, node_id='deleted', limit=1)
        self.assertEqual(changes['events'][0]['before'], long_value)
        self.assertEqual(changes['nextSequence'], 8)
        self.assertEqual(dict(requests[-1].url.params), {'afterSequence': '7', 'throughSequence': '109', 'nodeId': 'deleted', 'limit': '1'})

    def test_registered_canvas_read_tools_preserve_coverage_and_fixed_page_boundaries(self):
        calls = []
        def current(task_id, **kwargs):
            calls.append((task_id, kwargs)); return context(kwargs.get('node_ids'))
        def changes(task_id, **kwargs):
            calls.append((task_id, kwargs)); return {'events': [{'sequence': 1, 'after': 'first'}],
                'total': 2, 'watermark': 109, 'hasMore': True, 'nextSequence': 1}
        api = SimpleNamespace(canvas_context=current, canvas_changes=changes)
        guards = []
        tools = {t.name: t for t in build_canvas_tools(api, 'project', 'run', lambda _: None, lambda: guards.append(True))}
        self.assertIn('read_canvas_context', tools)
        self.assertIn('read_canvas_changes', tools)
        data = json.loads(tools['read_canvas_context'].invoke({'node_ids': ['selected'], 'node_limit': 5}))
        self.assertEqual(data['coverage'], {'partial': True, 'totalNodes': 1000, 'includedNodeIds': ['selected']})
        page = json.loads(tools['read_canvas_changes'].invoke({'after_sequence': 0, 'through_sequence': 109, 'node_id': 'selected', 'limit': 1}))
        self.assertTrue(page['hasMore'])
        self.assertEqual(calls[-1], ('project', {'after_sequence': 0, 'through_sequence': 109, 'node_id': 'selected', 'limit': 1}))
        self.assertEqual(len(guards), 2)
        with self.assertRaises(ToolException):
            tools['read_canvas_changes'].invoke({'after_sequence': 10, 'through_sequence': 9})
        self.assertEqual(len(calls), 2)

    def test_native_reader_roles_can_discover_and_use_canvas_reads(self):
        api = SimpleNamespace(canvas_context=lambda *_args, **_kwargs: context())
        tools = {t.name: t for t in build_canvas_tools(api, 'project', 'run', lambda _: None, lambda: None)}
        for role in default_roles():
            allowed = {name: tools[name] for name in role['tools'] if name in tools}
            self.assertIn('read_canvas_context', allowed)
            self.assertIn('read_canvas_changes', allowed)
            self.assertEqual(json.loads(allowed['read_canvas_context'].invoke({}))['protocol'], 'canvas-context/1')

    def test_expanded_control_detail_read_is_explicit_and_complete(self):
        received = []
        def transport(request):
            received.append(request)
            return httpx.Response(200, json={'control': {'goal': {'requirement': '完整目标' * 4000}},
                'coverage': {'controlDetailsComplete': True}})
        api = BusinessAPI('http://offline', 'token', httpx.MockTransport(transport))
        self.addCleanup(api.client.close)
        tools = {t.name: t for t in build_canvas_tools(api, 'project', 'run', lambda _: None, lambda: None)}
        self.assertIn('include_details', tools['read_canvas_context'].args)
        result = json.loads(tools['read_canvas_context'].invoke({'include_details': True}))
        self.assertEqual(received[-1].url.params['includeDetails'], 'true')
        self.assertEqual(result['control']['goal']['requirement'], '完整目标' * 4000)

    def runtime(self, current):
        runtime = object.__new__(AgentRuntime)
        runtime._ensure_running = lambda *_: None
        snapshot = {'task': {'id': 'project', 'revision': 9, 'graph': {'nodes': [
            {'id': 'selected', 'type': 'input', 'data': {}}, {'id': 'unrelated', 'type': 'input', 'data': {}}]}}, 'assets': []}
        workspace = {'goal': {'id': 'goal', 'status': 'active'}, 'semanticRevision': 7,
            'agentTasks': [{'id': 'worker', 'runId': 'specialist', 'status': 'running', 'inputRefs': ['selected'], 'steering': []}]}
        runtime.api = SimpleNamespace(snapshot=lambda _: snapshot, workspace=lambda _: workspace, canvas_context=current)
        return runtime

    def test_specialist_observer_rebuilds_scoped_projection_with_explicit_coverage(self):
        calls = []
        def current(task_id, **kwargs):
            calls.append(kwargs); return context(kwargs.get('node_ids'))
        observe = self.runtime(current)._observer('project', {'id': 'specialist', 'goalId': 'goal', 'agentTaskId': 'worker'})
        first = json.loads(observe())
        self.assertEqual(first.get('protocol'), 'canvas-context/1')
        second = json.loads(observe())
        self.assertEqual(second['coverage']['totalNodes'], 1000)
        self.assertEqual(calls[0]['node_ids'], ['selected'])
        self.assertEqual(calls[1]['node_ids'], ['selected'])
        self.assertIsNone(calls[1].get('after_sequence'), 'rebuild baseline; never share a details-read cursor')
        self.assertEqual(observe.task_revision, 9)
        self.assertEqual(observe.semantic_revision, 7)

    def test_production_projection_failure_does_not_claim_cached_snapshot_is_current(self):
        def unavailable(*_args, **_kwargs): raise RuntimeError('canvas unavailable')
        observe = self.runtime(unavailable)._observer('project', {'id': 'run', 'goalId': 'goal'})
        with self.assertRaisesRegex(RuntimeError, 'canvas unavailable'):
            observe()

    def test_observer_retains_frozen_positions_versions_and_explicit_node_scope(self):
        frozen = [{'contentId': json.dumps(['selected', 'images', i]), 'assetId': 'historical-same-asset',
            'version': 18} for i in (1, 0)]
        calls = []
        def current(_task, **kwargs):
            calls.append(kwargs); return context()
        observe = self.runtime(current)._observer('project', {'id': 'run', 'goalId': 'goal',
            'nodeIds': ['unrelated'], 'canvasContext': frozen,
            'contextRefs': [{'assetId': 'historical-same-asset', 'version': 18}]})
        data = json.loads(observe())
        self.assertEqual(data['turnReferences'], frozen)
        self.assertEqual(calls[-1]['node_ids'], ['unrelated', 'selected'])
        self.assertEqual(data['selectedNodeIds'], ['unrelated'])

    def test_native_tools_read_exact_long_prompt_and_page_old_changes_at_fixed_watermark(self):
        long_value, pages = '完整提示词，保留结尾' * 3000, []
        snapshot = {'task': {'id': 'project', 'revision': 9, 'graph': {'schemaVersion': 2, 'edges': [],
            'nodes': [{'id': 'selected', 'type': 'input', 'data': {'inputsValues': {
                'prompt': {'type': 'constant', 'content': long_value}}}}]}}, 'assets': [], 'nodeRuns': []}
        def transport(request):
            if request.url.path.endswith('canvas-changes'):
                page = int(request.url.params['afterSequence'])
                pages.append(dict(request.url.params))
                return httpx.Response(200, json={'events': [{'sequence': page + 1, 'after': long_value,
                    'affectedNodeIds': ['deleted-before-window']}], 'total': 2, 'watermark': 109,
                    'hasMore': page == 0, 'nextSequence': page + 1 if page == 0 else None})
            return httpx.Response(200, json=snapshot)
        api = BusinessAPI('http://offline', 'token', httpx.MockTransport(transport))
        self.addCleanup(api.client.close)
        class ReadingModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                step = len(self._seen)
                if step == 1:
                    name, args = 'get_node', {'node_id': 'selected'}
                else:
                    name, args = 'read_canvas_changes', {'after_sequence': step - 2, 'through_sequence': 109,
                        'node_id': 'deleted-before-window', 'limit': 1}
                answer = (AIMessage(content='', tool_calls=[{'name': name, 'args': args, 'id': f'read-{step}'}])
                    if step <= 3 else AIMessage(content='完整原文和指定区间已读取'))
                return ChatResult(generations=[ChatGeneration(message=answer)])
        model = ReadingModel()
        DeepConversation(model, MemorySaver()).respond('project', 'run', '核查准确原文及已删除节点的旧修改', [], [],
            build_canvas_tools(api, 'project', 'run', lambda _: None, lambda: None),
            lambda _: None, lambda: None, observe=lambda: json.dumps(context()))
        outputs = [json.loads(m.content) for m in model._seen[-1] if m.type == 'tool']
        self.assertEqual(outputs[0]['node']['data']['inputsValues']['prompt']['content'], long_value)
        self.assertEqual([page['afterSequence'] for page in pages], ['0', '1'])
        self.assertEqual([page['throughSequence'] for page in pages], ['109', '109'])
        self.assertEqual(outputs[-1]['events'][0]['after'], long_value)
        self.assertFalse(outputs[-1]['hasMore'])


if __name__ == '__main__': unittest.main()

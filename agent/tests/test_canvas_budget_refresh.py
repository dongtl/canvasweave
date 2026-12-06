"""Real native requests must fit live data and recheck state at retry boundaries."""
import json
import unittest
from unittest.mock import patch

from deepagents import create_deep_agent
from deepagents.middleware.summarization import ContextOverflowError
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver

from agent.canvas_read_tools import build_canvas_read_tools
from agent.conversation import DeepConversation
from agent.model_context import ModelContext
from agent.runtime_control import RunInterrupted
from tests.test_canvas_harness_context import InspectModel, projection


def data_from(messages):
    content = next(m.content for m in messages if m.type == 'system')
    text = content if isinstance(content, str) else ''.join(b.get('text', '') for b in content if isinstance(b, dict))
    return json.loads(text.split('<canvas-data role="untrusted-platform-data">\n', 1)[1].split('\n</canvas-data>', 1)[0])


def large_projection():
    frozen = [{'contentId': json.dumps(['image', 'images', i]), 'assetId': 'same-old-version', 'version': 18} for i in (1, 0)]
    return {'protocol': 'canvas-context/1', 'projectId': 'project', 'goalId': 'goal',
        'view': {'taskRevision': 9, 'semanticRevision': 7, 'layoutRevision': 1, 'eventSequence': 1000},
        'coverage': {'partial': False, 'totalNodes': 25, 'includedNodeIds': [f'node-{i}' for i in range(25)]},
        'turnReferences': frozen, 'contextRefs': [{'assetId': 'same-old-version', 'version': 18}], 'selectedNodeIds': ['image'],
        'control': {'goal': {'id': 'goal', 'status': 'active', 'constraints': ['Do not generate']},
            'unknownPaidRunIds': ['charge-unknown'],
            'runs': [{'id': f'old-run-{i}', 'status': 'succeeded', 'error': '', 'operation': 'execute'} for i in range(300)] + [
                {'id': 'charge-unknown', 'status': 'unknown', 'nodeId': 'deleted', 'dispatchUnconfirmed': True},
                {'id': 'stopped-run', 'status': 'succeeded', 'cancelRequestedAt': 'yesterday', 'targetNodeIds': ['stopped-node']}],
            'agentTasks': [{'id': f'worker-{i}', 'status': 'succeeded', 'summary': 'Ordinary completed proposal ' * 80,
                'proposal': {'details': 'old evidence ' * 80}} for i in range(400)],
            'questions': [], 'readWith': {'tool': 'read_canvas_context', 'include_details': True}},
        'nodes': [{'id': 'image' if i == 0 else f'node-{i}', 'configuration': {'inputsValues': {
            'prompt': 'current prompt ' * 100}}, 'currentSelection': [{'contentId': f'{i}-{j}',
                'current': {'assetId': f'asset-{i}-{j}', 'version': 1}} for j in range(100)]} for i in range(25)],
        'relationships': [{'id': f'edge-{i}', 'kind': 'source', 'sourceNodeID': 'image',
            'targetNodeID': f'node-{i}', 'readOnly': True} for i in range(1200)],
        'changes': {'events': [{'id': f'event-{i}', 'sequence': i + 1, 'type': 'canvas.changed',
            'data': {'changes': [{'before': 'old prompt ' * 200, 'after': 'new prompt ' * 200}]}} for i in range(30)],
            'total': 300, 'watermark': 1000, 'nextSequence': 30, 'hasMore': True,
            'summary': {'totalChanges': 300, 'coverage': {'partial': False, 'intervalScannedCompletely': True},
                'items': [{'id': 'image', 'count': 300, 'latestSequence': 1000}]}}}


class CanvasBudgetRefreshTests(unittest.TestCase):
    def test_unknown_window_provider_overflow_narrows_once_then_reuses_native_history_recovery(self):
        for history_count in (1, 40):
            with self.subTest(history_count=history_count):
                current, graphs = large_projection(), []
                class ProviderLimited(InspectModel):
                    def _generate(self, messages, **kwargs):
                        self._seen.append(messages)
                        if any(m.type == 'system' for m in messages):
                            data = data_from(messages)
                            if len(json.dumps(data).encode()) > 70000 or len(messages) > 27:
                                raise ContextOverflowError('provider maximum context length exceeded')
                        return ChatResult(generations=[ChatGeneration(message=AIMessage(content='可继续读取'))])
                model, saver = ProviderLimited(), MemorySaver()
                def capture(**kwargs):
                    graph = create_deep_agent(**kwargs); graphs.append(graph); return graph
                history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': f'full-original-{i}'}
                           for i in range(history_count)]
                try:
                    with patch('agent.conversation.create_deep_agent', side_effect=capture):
                        DeepConversation(model, saver, ModelContext()).respond('project', 'run', '继续', [], history, [],
                            lambda _: None, lambda: None, observe=lambda: json.dumps(current))
                except ContextOverflowError:
                    self.fail('Unknown window must try a smaller structured canvas after genuine provider rejection')
                actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
                self.assertEqual(len(actual), 2 if history_count == 1 else 3)
                self.assertGreater(len(json.dumps(data_from(actual[0])).encode()), 70000)
                for seen in actual[1:]:
                    data = data_from(seen)
                    self.assertLess(len(json.dumps(data).encode()), 70000)
                    self.assertTrue(data['coverage']['providerOverflowNarrowed'])
                    self.assertEqual(data['turnReferences'], current['turnReferences'])
                    self.assertEqual(data['contextRefs'], current['contextRefs'])
                    self.assertEqual(data['control']['unknownPaidRunIds'], ['charge-unknown'])
                state = graphs[-1].get_state({'configurable': {'thread_id': 'project:deep-chat'}}).values
                if history_count == 40:
                    archive = state['_summarization_event']['file_path']
                    self.assertTrue('full-original-0' in state['files'][archive]['content'])
                    self.assertTrue(any(m.id == state['messages'][state['_summarization_event']['cutoff_index']].id
                                        for m in actual[-1]))
                self.assertFalse(any('canvas-context/1' in str(m.content) for m in state['messages']))

    def test_omitted_read_hints_preserve_requested_scope_and_fixed_history_watermark(self):
        current, model = large_projection(), InspectModel()
        current['coverage']['requestedNodeIds'] = ['image', 'node-1']
        current['changes']['scope'] = {'afterSequence': 10, 'nodeIds': ['image', 'node-1', 'node-2']}
        class API:
            def canvas_context(self, _task, **kwargs):
                if kwargs['node_ids'] != ['image', 'node-1']:
                    raise AssertionError('lost requested scope')
                return current
        tools = {t.name: t for t in build_canvas_read_tools(API(), 'project', lambda: None)}
        DeepConversation(model, MemorySaver(), ModelContext(32000, 24000, 8000)).respond(
            'project', 'run', '检查所指定范围', [], [], list(tools.values()), lambda _: None, lambda: None,
            observe=lambda: json.dumps(current))
        data = data_from(model._seen[-1])
        for row in data['coverage']['omissions']:
            reader = row['readWith']
            if reader['tool'] == 'read_canvas_context':
                self.assertEqual(reader.get('node_ids'), ['image', 'node-1'])
                result = json.loads(tools[reader['tool']].invoke({key: value for key, value in reader.items() if key != 'tool'}))
                self.assertEqual(result['coverage']['requestedNodeIds'], ['image', 'node-1'])
            else:
                readers = [reader, *row.get('readAlso', [])]
                self.assertEqual({item.get('node_id') for item in readers}, {'image', 'node-1', 'node-2'})
                for item in readers:
                    self.assertEqual(item['through_sequence'], 1000)
                    self.assertEqual(item['after_sequence'], 10)
                    self.assertLessEqual(set(item) - {'tool'}, set(tools[item['tool']].args))

    def test_unknown_window_exhaustion_does_not_repeat_canvas_recovery_indefinitely(self):
        class AlwaysRejects(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                if any(m.type == 'system' for m in messages):
                    raise ContextOverflowError('provider maximum context length exceeded')
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='原生历史摘要'))])
        model, current = AlwaysRejects(), large_projection()
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': f'full-original-{i}'} for i in range(40)]
        with self.assertRaises(ContextOverflowError):
            DeepConversation(model, MemorySaver()).respond('project', 'run', '继续', [], history, [],
                lambda _: None, lambda: None, observe=lambda: json.dumps(current))
        actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
        self.assertEqual(len(actual), 3, 'one package retry plus native history recovery only')
        for seen in actual[1:]:
            data = data_from(seen)
            self.assertTrue(data['coverage']['providerOverflowNarrowed'])
            self.assertEqual(data['control']['unknownPaidRunIds'], ['charge-unknown'])
            self.assertEqual(data['turnReferences'], current['turnReferences'])

    def test_small_native_window_narrows_large_current_package_without_losing_control_or_frozen_refs(self):
        original, model = large_projection(), InspectModel()
        original['control']['runCoverage'] = {'total': 2000, 'allUnresolvedIncluded': False}
        original['userMessages'] = {'items': [{'id': 'latest-user-message', 'runId': 'followup',
            'text': 'Only edit the layout; do not generate'}], 'total': 3, 'hasMore': True, 'watermark': 1000,
            'readWith': {'tool': 'read_task_conversation', 'offset': 0, 'limit': 20}}
        original['workspace'] = {'entries': {'items': [{'id': 'new-shared-fact', 'kind': 'fact',
            'content': 'The selected packaging must stay red', 'refs': ['latest-user-message']}],
            'total': 5, 'hasMore': True, 'watermark': 1000,
            'readWith': {'tool': 'read_workspace_entries', 'offset': 0, 'limit': 20}}}
        class API:
            def canvas_context(self, _task, **_kwargs): return original
        tools = build_canvas_read_tools(API(), 'project', lambda: None)
        try:
            result = DeepConversation(model, MemorySaver(), ModelContext(32000, 24000, 8000)).respond(
                'project', 'run', '只读取所指位置，不生成', [], [], tools, lambda _: None, lambda: None,
                observe=lambda: json.dumps(original))
        except ContextOverflowError as exc:
            self.fail('A bounded current projection must fit this known window: ' + str(exc)[:250])
        self.assertEqual(result, '已核实')
        data = data_from(model._seen[-1])
        self.assertEqual(data['turnReferences'], original['turnReferences'])
        self.assertEqual(data['contextRefs'], original['contextRefs'])
        self.assertEqual(data['control']['goal']['constraints'], ['Do not generate'])
        self.assertEqual(data['userMessages'], original['userMessages'])
        self.assertEqual(data['workspace'], original['workspace'])
        self.assertEqual(data['control']['unknownPaidRunIds'], ['charge-unknown'])
        self.assertFalse(data['control']['runCoverage']['allUnresolvedIncluded'], 'narrowing cannot strengthen API coverage claims')
        self.assertTrue(any(row['id'] == 'charge-unknown' for row in data['control']['runs']))
        self.assertTrue(any(row['id'] == 'stopped-run' and row['targetNodeIds'] == ['stopped-node'] for row in data['control']['runs']))
        self.assertTrue(data['coverage']['partial'])
        omissions = data['coverage']['omissions']
        self.assertTrue(any(row['section'] == 'relationships' and row['total'] == 1200 and row['omitted'] > 0 for row in omissions))
        self.assertTrue(any(row['section'] == 'control.agentTasks' and row['total'] == 400 and row['omitted'] > 0 for row in omissions))
        self.assertEqual(data['changes']['summary']['totalChanges'], 300)
        for row in omissions:
            self.assertIn(row['readWith']['tool'], {t.name for t in tools})
        details = json.loads(tools[0].invoke({'include_details': True}))
        self.assertEqual(details['control']['agentTasks'][-1]['proposal']['details'], 'old evidence ' * 80)
        self.assertEqual(len(original['relationships']), 1200, 'projection narrowing must not mutate authoritative source data')

    def test_irreducible_control_and_references_fail_with_diagnostic_before_dispatch(self):
        current = json.loads(projection(4))
        current['control']['unknownPaidRunIds'] = ['unresolved-paid-submission-' + str(i) for i in range(20000)]
        model = InspectModel()
        with self.assertRaisesRegex(Exception, 'CANVAS_CONTEXT_BUDGET_EXCEEDED'):
            DeepConversation(model, MemorySaver(), ModelContext(32000, 24000, 8000)).respond(
                'project', 'run', '检查未知提交', [], [], [], lambda _: None, lambda: None,
                observe=lambda: json.dumps(current))
        self.assertEqual(model._seen, [], 'no model or summary request may drop unresolved controls to proceed')

    def test_native_overflow_retry_refreshes_changed_canvas_before_actual_resend(self):
        revision = [4]
        class Overflow(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                actual = [seen for seen in self._seen if any(m.type == 'system' for m in seen)]
                if any(m.type == 'system' for m in messages) and len(actual) == 1:
                    revision[0] = 5
                    raise ContextOverflowError('provider context length exceeded')
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='恢复完成'))])
        model = Overflow()
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': f'Old constraint {i}'} for i in range(40)]
        DeepConversation(model, MemorySaver()).respond('project', 'run', '继续', [], history, [],
            lambda _: None, lambda: None, observe=lambda: projection(revision[0]))
        actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
        self.assertEqual(len(actual), 2)
        self.assertEqual(data_from(actual[-1])['nodes'][0]['currentSelection']['assetId'], 'asset-5')

    def test_stop_after_overflow_blocks_native_summary_and_resend(self):
        active = [True]
        class Stopping(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                active[0] = False
                raise ContextOverflowError('provider context length exceeded')
        def observe():
            if not active[0]: raise RunInterrupted('goal stopped')
            return projection(4)
        model = Stopping()
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': f'Old constraint {i}'} for i in range(40)]
        try:
            DeepConversation(model, MemorySaver()).respond('project', 'run', '继续', [], history, [],
                lambda _: None, lambda: None, observe=observe)
        except RunInterrupted as exc:
            self.assertIn('goal stopped', str(exc))
        except Exception as exc:
            self.fail('A stop should fence native summary and retry: ' + type(exc).__name__)
        else:
            self.fail('A stopped goal must interrupt before any further model call')
        self.assertEqual(len(model._seen), 1, 'stop must fence the native summary model call as well as actual resend')

    def test_canvas_change_during_native_summary_is_refreshed_before_actual_call(self):
        revision = [4]
        class SummaryChanges(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                if not any(m.type == 'system' for m in messages): revision[0] = 5
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='原生摘要或继续'))])
        model = SummaryChanges()
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': 'old evidence ' * 1500} for i in range(60)]
        DeepConversation(model, MemorySaver(), ModelContext(max_input_tokens=150000)).respond(
            'project', 'run', '继续', [], history, [], lambda _: None, lambda: None,
            observe=lambda: projection(revision[0]))
        self.assertTrue(any(not any(m.type == 'system' for m in seen) for seen in model._seen))
        actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
        self.assertEqual(data_from(actual[-1])['nodes'][0]['currentSelection']['assetId'], 'asset-5')


if __name__ == '__main__': unittest.main()

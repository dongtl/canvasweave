import json
import unittest
from copy import deepcopy
from unittest.mock import patch

from deepagents import create_deep_agent
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Overwrite

from agent.conversation import DeepConversation
from agent.delivery_review import build_delivery_context
from agent.delivery_review import ImageDeliveryReviewMiddleware
from agent.tool_output_recovery import ModelOutputError
from tests.test_tool_output_recovery import ScriptModel


OUTPUT = {'assetId': 'output', 'version': 2, 'sourceHash': 'output-hash'}
SOURCE = {'assetId': 'source', 'version': 1, 'sourceHash': 'source-hash'}


def call(name, args=None):
    return AIMessage(content='', tool_calls=[{'name': name, 'args': args or {}, 'id': name}])


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.context = {'outputs': [{**OUTPUT, 'sources': [SOURCE]}], 'entries': [], 'pending': False}
        self.events = []
        self.generated = []
        self.completed = []
        @tool(response_format='content_and_artifact')
        def compare_workspace_images(asset_ids: list[str]):
            """Return actual image pixels and trusted file identities."""
            return ([{'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,AA=='}} for _ in range(2)],
                    {'images': [OUTPUT, SOURCE]})
        @tool
        def save_workspace_entry(verdict: str = 'passed', wrong_hash: bool = False):
            """Persist the versioned review."""
            refs = [dict(OUTPUT), dict(SOURCE)]
            if wrong_hash: refs[0]['sourceHash'] = 'wrong'
            self.context['entries'].append({'kind': 'review', 'refs': refs,
                'content': json.dumps({'verdict': verdict, 'findings': ['核对文字和实景标识']})})
            return 'saved'
        @tool
        def list_workspace_files():
            """Return metadata, never pixels."""
            return [OUTPUT, SOURCE]
        @tool
        def run_nodes():
            """Start a paid generation."""
            self.generated.append(True)
            return 'queued'
        @tool
        def update_task_goal(status: str):
            """Update completion status."""
            self.completed.append(status)
            return 'saved'
        self.tools = [compare_workspace_images, save_workspace_entry, list_workspace_files, run_nodes, update_task_goal]

    def respond(self, replies, saver=None, context=None):
        model = ScriptModel(replies=replies)
        result = DeepConversation(model, saver or MemorySaver()).respond(
            'delivery', 'run', '继续', [], [], self.tools, self.events.append, lambda: None,
            delivery_context=context or (lambda force=False: self.context))
        return result, model

    def test_false_terminal_is_corrected_then_fails_without_success_stream(self):
        with self.assertRaisesRegex(ModelOutputError, '未完成'):
            self.respond([AIMessage(content='验收通过，可发布') for _ in range(3)])
        self.assertFalse(any(e['type'] == 'text.delta' for e in self.events))

    def test_authoritative_explicit_review_returns_current_grounded_draft_once(self):
        @tool
        def request_delivery_review():
            """Ask the review runtime to inspect existing images."""
            return {'status': 'not_checked'}

        model = ScriptModel(replies=[call('request_delivery_review'), AIMessage(content='所有产物都验收通过'),
                                     AIMessage(content='目前没有可供审阅的固定图像，已保存的版本先作为草稿。')])
        events = []
        report = {'status': 'not_checked', 'issues': [{'message': '当前没有可供审阅的固定图像。'}], 'items': []}
        answer = DeepConversation(model, MemorySaver()).respond(
            'delivery', 'run', '请重新审阅已有图片', [], [], [request_delivery_review],
            events.append, lambda: None, delivery_report_context=lambda force=False: report if force else None)
        self.assertIn('草稿', answer)
        self.assertIn('没有可供审阅的固定图像', answer)
        self.assertEqual(len(model._seen), 3)
        self.assertEqual([event['text'] for event in events if event['type'] == 'text.delta'], [answer])

    def test_authoritative_explicit_review_blocks_parallel_delegation(self):
        delegated = []

        @tool
        def request_delivery_review():
            """Ask the review runtime to inspect existing images."""
            return {'status': 'not_checked'}

        @tool
        def delegate_task():
            """Queue a specialist that eventually wakes the coordinator."""
            delegated.append(True)
            return {'status': 'queued'}

        parallel = AIMessage(content='', tool_calls=[
            {'name': 'delegate_task', 'args': {}, 'id': 'delegate'},
            {'name': 'request_delivery_review', 'args': {}, 'id': 'review'},
        ])
        model = ScriptModel(replies=[parallel, AIMessage(content='草稿')])
        report = {'status': 'not_checked', 'issues': [], 'items': []}
        DeepConversation(model, MemorySaver()).respond(
            'delivery', 'run', '请重新审阅已有图片', [], [], [request_delivery_review, delegate_task],
            lambda _: None, lambda: None, delivery_report_context=lambda force=False: report)
        self.assertEqual(delegated, [])

    def test_actual_comparison_and_persisted_review_allow_delivery(self):
        answer, model = self.respond([AIMessage(content='先假称完成'), call('compare_workspace_images', {'asset_ids': ['output', 'source']}),
            call('save_workspace_entry'), AIMessage(content='已对照并审阅通过')])
        self.assertEqual(answer, '已对照并审阅通过')
        self.assertEqual([e['text'] for e in self.events if e['type'] == 'text.delta'], [answer])
        self.assertIn('平台交付检查', str(model._seen[1]))

    def test_parallel_pixel_tools_merge_private_checkpoint_evidence(self):
        saver = MemorySaver()
        parallel = AIMessage(content='', tool_calls=[
            {'name': 'compare_workspace_images', 'args': {'asset_ids': ['output', 'source']}, 'id': 'parallel-' + str(i)}
            for i in range(3)])
        answer, model = self.respond([parallel, call('save_workspace_entry'), AIMessage(content='通过')], saver)
        self.assertEqual(answer, '通过')
        state = saver.get_tuple({'configurable': {'thread_id': 'delivery:deep-chat'}}).checkpoint['channel_values']
        self.assertEqual(len(state['delivery_observations']), 3)
        received = [m for m in model._seen[1] if getattr(m, 'tool_call_id', '').startswith('parallel-')]
        self.assertEqual(len(received), 3)
        self.assertTrue(all(m.status == 'success' for m in received))

    def test_metadata_and_claimed_hash_do_not_prove_pixels(self):
        with self.assertRaises(ModelOutputError):
            self.respond([call('list_workspace_files'), call('save_workspace_entry'), *[AIMessage(content='通过') for _ in range(3)]])

    def test_stale_review_hash_rejected(self):
        with self.assertRaises(ModelOutputError):
            self.respond([call('compare_workspace_images', {'asset_ids': ['output', 'source']}),
                call('save_workspace_entry', {'wrong_hash': True}), *[AIMessage(content='通过') for _ in range(3)]])

    def test_failed_or_unchecked_are_explicit_drafts(self):
        for verdict in ('failed', 'not_checked'):
            self.setUp()
            replies = [] if verdict == 'not_checked' else [call('compare_workspace_images', {'asset_ids': ['output', 'source']})]
            answer, _ = self.respond(replies + [call('save_workspace_entry', {'verdict': verdict}), AIMessage(content='成品通过')])
            self.assertIn('草稿', answer)
            self.assertNotIn('成品通过', answer)

    def test_no_additional_generation_during_correction(self):
        answer, _ = self.respond([AIMessage(content='完成'), call('run_nodes'), call('save_workspace_entry', {'verdict': 'not_checked'}), AIMessage(content='完成')])
        self.assertEqual(self.generated, [])
        self.assertIn('草稿', answer)

    def test_goal_completion_cannot_bypass_review(self):
        self.respond([call('update_task_goal', {'status': 'deliverable'}), call('save_workspace_entry', {'verdict': 'not_checked'}), AIMessage(content='草稿')])
        self.assertEqual(self.completed, [])

    def historical_context(self, force=False):
        return self.context if force else {'outputs': [], 'entries': [], 'pending': False}

    def test_chat_completion_attempt_keeps_historical_scope_until_terminal(self):
        with self.assertRaises(ModelOutputError):
            self.respond([call('update_task_goal', {'status': 'deliverable'}),
                          *[AIMessage(content='可交付使用') for _ in range(3)]], context=self.historical_context)
        self.assertEqual(self.completed, [])
        self.assertFalse(any(e['type'] == 'text.delta' for e in self.events))

    def test_chat_unchecked_review_still_finishes_as_draft_after_completion_attempt(self):
        answer, _ = self.respond([call('update_task_goal', {'status': 'completed'}),
            call('save_workspace_entry', {'verdict': 'not_checked'}), AIMessage(content='可交付使用')], context=self.historical_context)
        self.assertIn('草稿', answer)
        self.assertNotIn('可交付使用', answer)

    def test_completion_scope_does_not_leak_into_next_ordinary_chat(self):
        saver = MemorySaver()
        self.respond([call('update_task_goal', {'status': 'deliverable'}),
            call('save_workspace_entry', {'verdict': 'not_checked'}), AIMessage(content='草稿')], saver, self.historical_context)
        answer, _ = self.respond([AIMessage(content='你好')], saver, self.historical_context)
        self.assertEqual(answer, '你好')

    def test_forced_pending_completion_keeps_waiting_scope(self):
        self.context['outputs'] = []
        self.context['pending'] = True
        answer, _ = self.respond([call('update_task_goal', {'status': 'deliverable'}),
                                 AIMessage(content='完成')], context=self.historical_context)
        self.assertIn('排队或执行', answer)

    def test_pending_progress_and_normal_chat(self):
        self.context['pending'] = True
        answer, _ = self.respond([AIMessage(content='完成')])
        self.assertIn('排队或执行', answer)
        self.context['outputs'] = []
        self.context['pending'] = False
        answer, _ = self.respond([AIMessage(content='你好')])
        self.assertEqual(answer, '你好')

    def test_checkpoint_observations_survive_second_turn_and_match_version(self):
        saver = MemorySaver()
        graphs = []
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs)
            graphs.append(graph)
            return graph
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            self.respond([call('compare_workspace_images', {'asset_ids': ['output', 'source']}), call('save_workspace_entry'), AIMessage(content='通过')], saver)
        saved = saver.get_tuple({'configurable': {'thread_id': 'delivery:deep-chat'}})
        self.assertTrue(saved.checkpoint['channel_values']['delivery_observations'])
        # Simulate message compaction: trusted observations must outlive pixel messages.
        graphs[0].update_state({'configurable': {'thread_id': 'delivery:deep-chat'}},
                              {'messages': Overwrite([HumanMessage(content='压缩后的历史')])})
        answer, _ = self.respond([AIMessage(content='再次确认通过')], saver)
        self.assertEqual(answer, '再次确认通过')
        self.context['outputs'][0]['version'] = 3
        with self.assertRaises(ModelOutputError):
            self.respond([AIMessage(content='通过') for _ in range(3)], saver)


class ContextTests(unittest.TestCase):
    def test_feedback_provides_exact_separate_output_and_source_review_refs(self):
        text = ImageDeliveryReviewMiddleware._instructions([{**OUTPUT, 'sources': [SOURCE], 'missing': ['review']}])
        self.assertIn('requiredReviewRefs', text)
        payload = json.loads(text.split('\n', 1)[0].split('：', 1)[1])
        self.assertEqual(payload[0]['requiredReviewRefs'], [OUTPUT, SOURCE])

    def test_only_latest_effective_batch_of_existing_nodes_is_deliverable(self):
        class API:
            def snapshot(self, task_id):
                return {'task': {'graph': {'nodes': [{'id': 'gen'}, {'id': 'layout'}]}},
                    'assets': [{'id': ident, 'kind': 'generated', 'mimeType': 'image/png', 'version': index,
                                'metadata': {'storage': {'sha256': ident}}}
                               for index, ident in enumerate(['failed-old', 'new-1', 'new-2', 'deleted-node', 'stale-output'])],
                    'runs': [{'id': 'old', 'goalId': 'goal'}],
                    'nodeRuns': [{'id': str(index), 'nodeId': node, 'runId': 'old', 'stale': stale,
                                  'outputs': {'images': [{'assetId': ident} for ident in ids]}}
                                 for index, (node, ids, stale) in enumerate([
                                     ('gen', ['failed-old'], False), ('gen', ['new-1', 'new-2'], False),
                                     ('removed', ['deleted-node'], False), ('layout', ['stale-output'], True)])]}
            def workspace(self, task_id): return {'goal': {'id': 'goal'}, 'entries': []}
        context = build_delivery_context(API(), 'task', {'id': 'resume', 'operation': 'resume'})()
        self.assertEqual([row['assetId'] for row in context['outputs']], ['new-1', 'new-2'])

    def test_layout_record_lookup_and_source_created_at_version(self):
        class API:
            def snapshot(self, task_id):
                return {'assets': [{'id': 'layout', 'kind': 'layout', 'mimeType': 'image/png', 'version': 2,
                    'metadata': {'storage': {'sha256': 'out'}}},
                    {'id': 'source', 'kind': 'extracted', 'mimeType': 'image/png', 'createdAt': 'date',
                     'metadata': {'storage': {'sha256': 'source'}}}],
                    'runs': [{'id': 'old', 'goalId': 'goal', 'operation': 'execute', 'status': 'succeeded'}],
                    'nodeRuns': [{'id': 'node', 'runId': 'old', 'inputs': {'image': {'assetId': 'source'}},
                                  'outputs': {'image': {'assetId': 'layout'}}}]}
            def workspace(self, task_id): return {'goal': {'id': 'goal'}, 'entries': []}
        api = API()
        context = build_delivery_context(api, 'task', {'id': 'resume', 'operation': 'resume'})()
        self.assertEqual(context['outputs'][0]['sources'], [{'assetId': 'source', 'version': 'date', 'sourceHash': 'source'}])
        original = api.snapshot
        def declared(task_id):
            snapshot = original(task_id)
            snapshot['assets'][0]['metadata']['referenceAssets'] = [
                {'assetId': 'source', 'version': None, 'sha256': 'source'},
                {'assetId': 'missing', 'version': 1, 'sha256': 'gone'}]
            return snapshot
        api.snapshot = declared
        refs = build_delivery_context(api, 'task', {'id': 'resume', 'operation': 'resume'})()['outputs'][0]['sources']
        self.assertEqual(refs[0]['version'], 'date')
        self.assertEqual(refs[1]['assetId'], 'missing')

    def test_resume_includes_completed_goal_but_normal_chat_ignores_old_outputs(self):
        class API:
            def snapshot(self, task_id):
                return {'assets': [{'id': 'output', 'kind': 'generated', 'mimeType': 'image/png', 'version': 2,
                    'nodeRunId': 'node', 'metadata': {'storage': {'sha256': 'output-hash'}}},
                    {'id': 'source', 'kind': 'extracted', 'mimeType': 'image/png', 'version': 1,
                     'metadata': {'storage': {'sha256': 'source-hash'}}}],
                    'runs': [{'id': 'old', 'goalId': 'goal', 'operation': 'execute', 'status': 'succeeded'}],
                    'nodeRuns': [{'id': 'node', 'runId': 'old', 'inputs': {'image': {'assetId': 'source'}}}]}
            def workspace(self, task_id): return {'goal': {'id': 'goal', 'status': 'deliverable'}, 'entries': []}
        api = API()
        self.assertEqual(build_delivery_context(api, 'task', {'id': 'chat', 'operation': 'chat'})()['outputs'], [])
        context = build_delivery_context(api, 'task', {'id': 'resume', 'operation': 'resume'})()
        self.assertEqual(context['outputs'], [{**OUTPUT, 'sources': [SOURCE]}])


if __name__ == '__main__': unittest.main()

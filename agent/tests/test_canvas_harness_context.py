"""Canvas state is a live native request input, never synthetic chat history."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from deepagents import create_deep_agent
from deepagents.middleware.summarization import ContextOverflowError
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.checkpoint.sqlite import SqliteSaver

from agent.conversation import DeepConversation
from agent.model_context import ModelContext
from tests.test_deep_chat import ReplyModel


def projection(revision):
    return json.dumps({'protocol': 'canvas-context/1', 'projectId': 'project',
        'view': {'semanticRevision': revision}, 'control': {'goalStatus': 'active'},
        'nodes': [{'id': 'image', 'currentSelection': {'assetId': f'asset-{revision}', 'version': 1}}]})


class InspectModel(ReplyModel):
    def _generate(self, messages, **kwargs):
        self._seen.append(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content='已核实'))])


class CanvasHarnessContextTests(unittest.TestCase):
    def test_live_projection_updates_each_step_without_checkpoint_message_accumulation(self):
        revision, guards = [1], []
        @tool
        def inspect_canvas() -> str:
            """Read after a manual edit without granting execution authority."""
            revision[0] = 2
            return 'human changed selection'
        class SteppingModel(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'inspect_canvas', 'args': {}, 'id': 'inspect'}])
                         if len(self._seen) == 1 else AIMessage(content='已核实'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        def observe():
            guards.append(revision[0])
            return projection(revision[0])
        graphs, model, saver = [], SteppingModel(), MemorySaver()
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs); graphs.append(graph); return graph
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            DeepConversation(model, saver).respond('project', 'run', '检查所选图片', [], [], [inspect_canvas],
                lambda _: None, lambda: None, observe=observe)
        for index, expected in enumerate(('asset-1', 'asset-2')):
            systems = [str(m.content) for m in model._seen[index] if m.type == 'system']
            self.assertTrue(any(expected in text for text in systems), 'live data must enter native budget as request system data')
            self.assertFalse(any('canvas-context/1' in str(m.content) for m in model._seen[index] if m.type == 'human'))
        state = graphs[0].get_state({'configurable': {'thread_id': 'project:deep-chat'}}).values
        self.assertEqual([m.content for m in state['messages'] if m.type == 'human'], ['检查所选图片'])
        self.assertFalse(any('asset-1' in str(value) or 'asset-2' in str(value) for value in state.get('files', {}).values()))
        # before_model and the actual dispatch boundary both revalidate state.
        self.assertEqual(guards, [1, 1, 2, 2])

    def test_reopened_native_checkpoint_rebuilds_current_projection_after_manual_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, 'checkpoints.sqlite')
            with closing(sqlite3.connect(path, check_same_thread=False)) as connection:
                saver = SqliteSaver(connection); saver.setup()
                DeepConversation(InspectModel(), saver).respond('project', 'r1', '第一轮', [], [], [],
                    lambda _: None, lambda: None, context=projection(1), observe=lambda: projection(1))
            model = InspectModel()
            with closing(sqlite3.connect(path, check_same_thread=False)) as connection:
                DeepConversation(model, SqliteSaver(connection)).respond('project', 'r2', '继续检查', [], [], [],
                    lambda _: None, lambda: None, context=projection(2), observe=lambda: projection(2))
            self.assertTrue(any('asset-2' in str(m.content) for m in model._seen[-1] if m.type == 'system'))
            self.assertFalse(any('asset-1' in str(m.content) for m in model._seen[-1]))
            self.assertEqual([m.content for m in model._seen[-1] if m.type == 'human'], ['第一轮', '继续检查'])

    def test_current_projection_participates_in_budget_and_survives_native_archive(self):
        model, saver, graphs = InspectModel(), MemorySaver(), []
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': 'old-evidence-' + str(i) + ' evidence' * 1500}
                   for i in range(60)]
        # With no dynamic state this history fits; the live baseline pushes it
        # over the input ceiling, so native summarization must archive originals.
        frozen = [{'contentId': json.dumps(['image', 'images', i]), 'assetId': 'historical-same-asset', 'version': 18}
                  for i in (1, 0)]
        current = json.dumps(dict(json.loads(projection(7)), turnReferences=frozen, selectedNodeIds=['image'],
            notes='live-control-evidence ' * 5000))
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs); graphs.append(graph); return graph
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            DeepConversation(InspectModel(), MemorySaver(), ModelContext(max_input_tokens=220000)).respond(
                'baseline', 'r0', '继续', [], history, [], lambda _: None, lambda: None)
            baseline = graphs[-1].get_state({'configurable': {'thread_id': 'baseline:deep-chat'}}).values
            self.assertNotIn('_summarization_event', baseline)
            DeepConversation(model, saver, ModelContext(max_input_tokens=220000)).respond(
                'project', 'r1', '继续', [], history, [], lambda _: None, lambda: None, observe=lambda: current)
        state = graphs[-1].get_state({'configurable': {'thread_id': 'project:deep-chat'}}).values
        self.assertIn('_summarization_event', state, 'dynamic current data must be included before budgeting')
        archive = state['_summarization_event']['file_path']
        self.assertTrue('old-evidence-0' in state['files'][archive]['content'])
        actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
        self.assertTrue(any('asset-7' in str(m.content) for m in actual[-1] if m.type == 'system'))
        system = next(m.content for m in actual[-1] if m.type == 'system')
        if isinstance(system, list):
            system = ''.join(block.get('text', '') for block in system if isinstance(block, dict))
        data = json.loads(system.split('<canvas-data role="untrusted-platform-data">\n', 1)[1].split('\n</canvas-data>', 1)[0])
        self.assertEqual(data['turnReferences'], frozen)
        cutoff = state['_summarization_event']['cutoff_index']
        self.assertGreater(cutoff, 0)
        self.assertFalse('canvas-context/1' in state['files'][archive]['content'])
        # The native event indexes durable messages, never the transient data
        # region. The exact next raw message still reaches the actual model.
        self.assertTrue(any(m.id == state['messages'][cutoff].id for m in actual[-1]))
        self.assertTrue(history[cutoff - 1]['text'] in state['files'][archive]['content'])
        class ArchiveReader(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'read_file', 'id': 'archive-read',
                    'args': {'file_path': archive, 'offset': 0, 'limit': 6}}])
                    if len(self._seen) == 1 else AIMessage(content='原生归档已核查'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        reopened = ArchiveReader()
        DeepConversation(reopened, saver, ModelContext(max_input_tokens=220000)).respond(
            'project', 'r2', '从归档核查后继续', [], [], [], lambda _: None, lambda: None, observe=lambda: projection(8))
        self.assertTrue(any('old-evidence-0' in str(m.content) for m in reopened._seen[-1] if m.type == 'tool'))
        self.assertTrue(any('asset-8' in str(m.content) for m in reopened._seen[-1] if m.type == 'system'))
        self.assertFalse(any('asset-7' in str(m.content) for m in reopened._seen[-1]))

    def test_provider_overflow_retry_keeps_current_baseline_and_native_cutoff(self):
        class OverflowModel(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                actual = [seen for seen in self._seen if any(m.type == 'system' for m in seen)]
                if any(m.type == 'system' for m in messages) and len(actual) == 1:
                    raise ContextOverflowError('provider context length exceeded')
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='恢复完成'))])
        model, saver = OverflowModel(), MemorySaver()
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'text': '旧约束-' + str(i)} for i in range(40)]
        result = DeepConversation(model, saver).respond('project', 'r1', '继续', [], history, [],
            lambda _: None, lambda: None, observe=lambda: projection(4))
        self.assertEqual(result, '恢复完成')
        actual = [seen for seen in model._seen if any(m.type == 'system' for m in seen)]
        self.assertEqual(len(actual), 2)
        for seen in actual:
            self.assertTrue(any('asset-4' in str(m.content) for m in seen if m.type == 'system'))
            self.assertFalse(any('canvas-context/1' in str(m.content) for m in seen if m.type == 'human'))

    def test_native_short_task_does_not_inherit_parent_canvas_data_or_private_cursor(self):
        class DelegatingModel(InspectModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'task', 'id': 'short-reader', 'args': {
                    'description': '只分析给定描述，不读取其他内容', 'subagent_type': 'general-purpose'}}])
                    if len(self._seen) == 1 else AIMessage(content='只读分析完成'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        model = DelegatingModel()
        DeepConversation(model, MemorySaver()).respond('project', 'run', '分派只读分析', [], [], [],
            lambda _: None, lambda: None, observe=lambda: projection(999))
        self.assertEqual(len(model._seen), 3)
        nested = model._seen[1]
        self.assertFalse(any('asset-999' in str(m.content) for m in nested))
        self.assertTrue(any('asset-999' in str(m.content) for m in model._seen[2] if m.type == 'system'))


if __name__ == '__main__': unittest.main()

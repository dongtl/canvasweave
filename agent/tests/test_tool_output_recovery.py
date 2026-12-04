import unittest
from unittest.mock import patch

from deepagents import create_deep_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver
from pydantic import PrivateAttr

from agent.conversation import DeepConversation
from agent.tool_output_recovery import ModelOutputError


def invalid(ident='bad', valid=None):
    return AIMessage(content='', tool_calls=valid or [], invalid_tool_calls=[{
        'name': 'update_goal', 'args': '{"plan": <private-bad-argument>}', 'id': ident,
        'error': None, 'type': 'invalid_tool_call'}], response_metadata={'finish_reason': 'tool_calls'})


class ScriptModel(BaseChatModel):
    replies: list[AIMessage]
    _seen: list = PrivateAttr(default_factory=list)

    @property
    def _llm_type(self): return 'offline-malformed-tool-replay'

    def bind_tools(self, tools, **kwargs): return self

    def _generate(self, messages, **kwargs):
        self._seen.append(messages)
        return ChatResult(generations=[ChatGeneration(message=self.replies[len(self._seen) - 1].model_copy(deep=True))])


class RecoveryTests(unittest.TestCase):
    def test_invalid_is_corrected_without_execution_or_raw_argument_events(self):
        calls, events = [], []
        @tool
        def update_goal(plan: str) -> str:
            """Save the plan."""
            calls.append(plan)
            return 'saved'
        model = ScriptModel(replies=[invalid(), AIMessage(content='', tool_calls=[
            {'name': 'update_goal', 'args': {'plan': 'fixed'}, 'id': 'fixed'}]), AIMessage(content='已修正并保存')])
        with patch('agent.tool_output_recovery.event') as logged:
            answer = DeepConversation(model, MemorySaver()).respond('task', 'run', '处理目标', [], [], [update_goal], events.append, lambda: None)
        self.assertNotIn('private-bad-argument', str(logged.call_args_list))
        self.assertEqual(answer, '已修正并保存')
        self.assertEqual(calls, ['fixed'])
        feedback = [m for m in model._seen[1] if isinstance(m, ToolMessage) and m.status == 'error']
        self.assertEqual(len(feedback), 1)
        self.assertIn('JSON', feedback[0].content)
        self.assertNotIn('private-bad-argument', str(events))

    def test_mixed_valid_and_invalid_do_not_repeat_valid_side_effect(self):
        calls = []
        @tool
        def update_goal(plan: str) -> str:
            """Save one plan."""
            calls.append(plan)
            return 'saved'
        model = ScriptModel(replies=[invalid(valid=[{'name': 'update_goal', 'args': {'plan': 'first'}, 'id': 'valid-first'}]),
            AIMessage(content='', tool_calls=[{'name': 'update_goal', 'args': {'plan': 'second'}, 'id': 'valid-second'}]),
            AIMessage(content='完成')])
        DeepConversation(model, MemorySaver()).respond('mixed', 'run', '处理', [], [], [update_goal], lambda e: None, lambda: None)
        self.assertEqual(calls, ['first', 'second'])
        self.assertEqual(len([m for m in model._seen[1] if isinstance(m, ToolMessage) and m.tool_call_id == 'valid-first']), 1)

    def test_consecutive_invalid_stops_explicitly_and_checkpoint_is_paired(self):
        model, saver = ScriptModel(replies=[invalid(str(n)) for n in range(3)]), MemorySaver()
        graphs = []
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs)
            graphs.append(graph)
            return graph
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            with self.assertRaisesRegex(ModelOutputError, '连续'):
                DeepConversation(model, saver).respond('bad', 'run', '处理', [], [], [], lambda e: None, lambda: None)
        self.assertEqual(len(model._seen), 3)
        messages = graphs[0].get_state({'configurable': {'thread_id': 'bad:deep-chat'}}).values['messages']
        self.assertFalse(any(getattr(m, 'invalid_tool_calls', None) for m in messages))

    def test_empty_terminal_response_is_not_reported_as_success(self):
        for reason in ('stop', 'tool_calls'):
            with self.subTest(reason=reason), self.assertRaises(ModelOutputError):
                DeepConversation(ScriptModel(replies=[AIMessage(content='', response_metadata={'finish_reason': reason})]), MemorySaver()).respond(
                    'empty-' + reason, 'run', '处理', [], [], [], lambda e: None, lambda: None)

    def test_old_invalid_checkpoint_recovers_on_next_turn_without_losing_users(self):
        saver = MemorySaver()
        create_deep_agent(model=ScriptModel(replies=[invalid()]), checkpointer=saver).invoke(
            {'messages': [HumanMessage(content='旧要求必须保留')]}, {'configurable': {'thread_id': 'resume:deep-chat'}})
        model = ScriptModel(replies=[AIMessage(content='继续处理原要求')])
        answer = DeepConversation(model, saver).respond('resume', 'next', '继续', [], [], [], lambda e: None, lambda: None)
        self.assertEqual(answer, '继续处理原要求')
        messages = model._seen[0]
        self.assertFalse(any(getattr(m, 'invalid_tool_calls', None) for m in messages))
        self.assertTrue(any(isinstance(m, ToolMessage) and m.tool_call_id == 'bad' for m in messages))
        self.assertTrue(any(m.content == '旧要求必须保留' for m in messages))
        self.assertTrue(any(m.content == '继续' for m in messages))


if __name__ == '__main__':
    unittest.main()

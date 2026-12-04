"""Real Deep Agents harness with an offline chat model and checkpointer."""
import unittest
from unittest.mock import patch

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver
from langchain_core.tools import tool
from pydantic import PrivateAttr

from agent.conversation import DeepConversation
from deepagents import create_deep_agent


class ReplyModel(BaseChatModel):
    _seen: list = PrivateAttr(default_factory=list)

    @property
    def _llm_type(self): return 'offline-reply'

    def bind_tools(self, tools, **kwargs): return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        users = [str(item.content) for item in messages if item.type == 'human']
        self._seen.append(users)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content=f'回复{len(self._seen)}'))])


class DeepChatTests(unittest.TestCase):
    def test_multi_step_work_uses_sdk_graph_budget_not_sixty_middleware_steps(self):
        calls = []
        @tool
        def read_next_page(page: int) -> str:
            """Read a requested page without side effects."""
            calls.append(page)
            return f'page {page}'
        class PagedModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                number = len(self._seen)
                answer = (AIMessage(content='', tool_calls=[{'name': 'read_next_page',
                    'args': {'page': number}, 'id': f'page-{number}'}]) if number <= 15
                    else AIMessage(content='全部必要页已读取'))
                return ChatResult(generations=[ChatGeneration(message=answer)])
        model = PagedModel()
        reply = DeepConversation(model, MemorySaver()).respond('long-steps', 'run', '完成多页资料工作', [], [],
            [read_next_page], lambda e: None, lambda: None, observe=lambda: '任务正常')
        self.assertEqual(reply, '全部必要页已读取')
        self.assertEqual(calls, list(range(1, 16)))

    def test_first_import_preserves_full_history_and_long_requirements(self):
        model = ReplyModel()
        history = [{'role': 'user', 'text': '历史' + str(i), 'runId': str(i)} for i in range(16)]
        history[0]['text'] = '重要约束' * 5000 + '最后必须保留红色包装'
        DeepConversation(model, MemorySaver()).respond('long-task', 'new-run', '继续', [], history, [],
            lambda _: None, lambda: None)
        self.assertIn(history[0]['text'], model._seen[0])
        self.assertEqual(len(model._seen[0]), 17)

    def test_skill_discovery_refreshes_and_revoked_alias_is_removed_next_turn(self):
        class InspectModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='收到'))])
        model, checkpoints = InspectModel(), MemorySaver()
        chat = DeepConversation(model, checkpoints)
        files = {'/skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha unique instruction\n---\n# A',
                 '/skills/beta/SKILL.md': '---\nname: beta\ndescription: Beta unique instruction\n---\n# B'}
        chat.respond('task', 'r1', '分析', [], [], [], lambda _: None, lambda: None,
                     resource_files=files, allowed_skills=['alpha'], thread_key='worker', specialist=True)
        graphs = []
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs); graphs.append(graph); return graph
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            chat.respond('task', 'r2', '继续', [], [], [], lambda _: None, lambda: None,
                         resource_files=files, allowed_skills=['beta'], thread_key='worker', specialist=True)
        prompt = str(next(item.content for item in model._seen[-1] if item.type == 'system'))
        self.assertIn('Beta unique instruction', prompt)
        self.assertNotIn('Alpha unique instruction', prompt)
        state = graphs[-1].get_state({'configurable': {'thread_id': 'task:specialist:worker'}}).values
        self.assertNotIn('/active-skills/alpha/SKILL.md', state['files'])

    def test_live_observation_reaches_next_model_step_after_tool(self):
        state = {'revision': 1}
        @tool
        def read_current_revision() -> str:
            """Simulate a human canvas edit during a tool call."""
            state['revision'] = 2
            return '已读取'
        class ObserveModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                answer = (AIMessage(content='', tool_calls=[{'name': 'read_current_revision', 'args': {}, 'id': 'observe-1'}])
                          if len(self._seen) == 1 else AIMessage(content='已按最新画布继续'))
                return ChatResult(generations=[ChatGeneration(message=answer)])
        model = ObserveModel()
        DeepConversation(model, MemorySaver()).respond('task', 'run', '检查画布', [], [], [read_current_revision],
            lambda _: None, lambda: None, observe=lambda: '最新画布版本=' + str(state['revision']))
        self.assertTrue(any('最新画布版本=2' in str(item.content) for item in model._seen[-1]))

    def test_real_harness_injects_delegation_runtime_identity(self):
        from agent.team_tools import build_team_tools
        from tests.test_team_tools import API, Catalog
        class DelegateModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                answer = (AIMessage(content='', tool_calls=[{'name': 'delegate_task', 'id': 'delegate-1',
                    'args': {'role': 'research', 'title': '查资料', 'instructions': '只做分析'}}])
                    if len(self._seen) == 1 else AIMessage(content='已安排，完成后继续'))
                return ChatResult(generations=[ChatGeneration(message=answer)])
        api, model = API(), DelegateModel()
        tools = build_team_tools(api, 'task', 'run', Catalog(), lambda _: None, lambda: None)
        reply = DeepConversation(model, MemorySaver()).respond('task', 'run', '分工分析', [], [], tools,
            lambda _: None, lambda: None)
        self.assertEqual(reply, '已安排，完成后继续')
        self.assertEqual(len(api.requests), 1)
        self.assertEqual(api.requests[0]['parentRunId'], 'run')

    def test_specialist_threads_do_not_import_coordinator_conversation(self):
        model = ReplyModel()
        chat = DeepConversation(model, MemorySaver())
        chat.respond('task', 'r1', '主对话', [], [], [], lambda _: None, lambda: None)
        chat.respond('task', 'r2', '只分析文件甲', [], [{'role': 'user', 'text': '主对话'}], [],
                     lambda _: None, lambda: None, thread_key='worker-1', specialist=True)
        self.assertNotIn('主对话', model._seen[1])
        self.assertIn('只分析文件甲', model._seen[1])

    def test_resource_instructions_and_fresh_context_reach_model(self):
        class InspectModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                return ChatResult(generations=[ChatGeneration(message=AIMessage(content='收到'))])
        model = InspectModel()
        chat = DeepConversation(model, MemorySaver())
        chat.respond('task', 'r1', '你好', [], [], [], lambda _: None, lambda: None,
                     instruction_text='专属规则：请按来源核查事实', context='最新语义版本：5',
                     resource_files={'/profiles/SOUL.md': '中文助手'})
        self.assertTrue(any('专属规则' in str(item.content) for item in model._seen[0] if item.type == 'system'))
        self.assertTrue(any('最新语义版本：5' in str(item.content) for item in model._seen[0]))

    def test_missing_model_never_constructs_sdk_default_provider(self):
        with patch('agent.conversation.create_deep_agent') as factory:
            chat = DeepConversation(None, MemorySaver())
            with self.assertRaisesRegex(ValueError, 'not configured'):
                chat.respond('task', 'r1', '你好', [], [], [], lambda _event: None, lambda: None)
            factory.assert_not_called()

    def test_two_turns_use_real_deep_agent_and_do_not_reinject_history(self):
        model = ReplyModel()
        events = []
        chat = DeepConversation(model, MemorySaver())
        first = chat.respond('task', 'r1', '你好', [], [], [], events.append, lambda: None)
        second = chat.respond('task', 'r2', '继续', [],
                              [{'role': 'user', 'text': '你好', 'runId': 'r1'},
                               {'role': 'assistant', 'text': first, 'runId': 'r1'}],
                              [], events.append, lambda: None)
        self.assertEqual((first, second), ('回复1', '回复2'))
        self.assertEqual(model._seen[1].count('你好'), 1)
        self.assertEqual(model._seen[1].count('继续'), 1)
        self.assertTrue(any(item['type'] == 'text.delta' for item in events))

    def test_initial_import_excludes_later_queued_user_messages(self):
        model = ReplyModel()
        chat = DeepConversation(model, MemorySaver())
        chat.respond('task', 'r2', '现在这条', [], [
            {'role': 'user', 'text': '旧消息', 'runId': 'r1'},
            {'role': 'user', 'text': '现在这条', 'runId': 'r2'},
            {'role': 'user', 'text': '后续排队消息', 'runId': 'r3'}],
            [], lambda _event: None, lambda: None)
        self.assertEqual(model._seen[0], ['旧消息', '现在这条'])

    def test_interrupted_tool_call_is_repaired_on_next_turn(self):
        class FailureModel(ReplyModel):
            def _generate(self, messages, stop=None, run_manager=None, **kwargs):
                self._seen.append([item.type for item in messages])
                if len(self._seen) == 1:
                    answer = AIMessage(content='', tool_calls=[{'name': 'unstable_tool',
                        'args': {}, 'id': 'call-1'}])
                else:
                    answer = AIMessage(content='我可以继续')
                return ChatResult(generations=[ChatGeneration(message=answer)])

        @tool
        def unstable_tool() -> str:
            """Offline failure for checkpoint recovery."""
            raise RuntimeError('simulated tool outage')

        model = FailureModel()
        chat = DeepConversation(model, MemorySaver())
        with self.assertRaisesRegex(RuntimeError, 'simulated tool outage'):
            chat.respond('task', 'r1', '调用工具', [], [], [unstable_tool],
                         lambda _event: None, lambda: None)
        second = chat.respond('task', 'r2', '请继续', [], [], [unstable_tool],
                              lambda _event: None, lambda: None)
        self.assertEqual(second, '我可以继续')
        self.assertIn('tool', model._seen[-1])


if __name__ == '__main__': unittest.main()

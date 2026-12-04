"""Language intent reaches the actual offline model without rewriting source text."""
import copy
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver

from agent.config import Settings
from agent.conversation import DeepConversation
from agent.runtime import AgentRuntime
from tests.test_collaboration_runtime import SharedWorkspace
from tests.test_deep_chat import ReplyModel


class InspectModel(ReplyModel):
    def _generate(self, messages, **kwargs):
        self._seen.append(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content='Offline response'))])


class LanguagePolicyTests(unittest.TestCase):
    def runtime(self):
        runtime = object.__new__(AgentRuntime)
        snapshot = {'task': {'graph': {'schemaVersion': 2, 'nodes': []}, 'messages': []},
                    'assets': [], 'nodeRuns': []}
        runtime.api = SimpleNamespace(snapshot=Mock(return_value=snapshot), actions=Mock(), conversation_event=Mock())
        model = InspectModel()
        runtime.conversation = DeepConversation(model, MemorySaver())
        runtime._tools_v2, runtime._ensure_running = Mock(return_value=[]), Mock()
        return runtime, model

    def test_english_intent_is_system_policy_and_current_user_language_override_stays_exact(self):
        runtime, model = self.runtime()
        message = '请用中文回答，但保留作品文字 “新年快乐” 和 source.txt 原文。'
        runtime.chat('task', message, 'english', run={'id': 'english', 'operation': 'chat', 'locale': 'en'})
        system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
        users = [item.content for item in model._seen[-1] if item.type == 'human']
        self.assertIn('Default response language: English', system)
        self.assertIn('explicit current user', system)
        self.assertIn('user-authored saved language preference', system)
        self.assertIn('Do not translate source materials', system)
        self.assertEqual(users, [message])
        self.assertEqual(runtime.api.actions.call_args[0][2]['text'], 'Offline response')

    def test_locale_refreshes_on_existing_thread_and_legacy_run_adds_no_language_rule(self):
        runtime, model = self.runtime()
        runtime.chat('task', 'first', 'en', run={'id': 'en', 'operation': 'chat', 'locale': 'en'})
        runtime.chat('task', '然后继续', 'zh', run={'id': 'zh', 'operation': 'chat', 'locale': 'zh-CN'})
        system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
        self.assertIn('Default response language: Simplified Chinese', system)
        self.assertNotIn('Default response language: English', system)
        legacy, legacy_model = self.runtime()
        legacy.chat('old-task', 'legacy', 'old', run={'id': 'old', 'operation': 'chat'})
        self.assertNotIn('Default response language:', '\n'.join(str(item.content) for item in legacy_model._seen[-1]))

    def test_english_platform_chat_status_is_readable_without_changing_saved_user_content(self):
        runtime, model = self.runtime()
        runtime.chat('task', '保留用户原文', 'run', run={'id': 'run', 'operation': 'chat', 'locale': 'en'})
        statuses = [call.args[2]['text'] for call in runtime.api.conversation_event.call_args_list
                    if call.args[2]['type'] == 'status']
        self.assertEqual(statuses, ['Working on your request', 'Reply complete'])

    def test_bundled_chinese_is_not_a_user_preference_and_edited_preference_retains_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            api, model = SharedWorkspace(), InspectModel()
            settings = Settings('http://offline', 'token', '', 'text', 'image', 'https://offline', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=api, model=model, image_model=object())
            try:
                run = {'id': 'run', 'operation': 'chat', 'locale': 'en'}
                runtime.chat('task', 'Keep the Chinese label 中文', 'run', run=run)
                system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
                self.assertIn('bundled platform default', system)
                self.assertIn('not user language preferences', system)
                resources = runtime.agent_resources.snapshot()
                preference = copy.deepcopy(next(row for row in resources['instructions'] if row['name'] == 'SOUL.md'))
                preference['content'] = 'My saved language preference: always answer in French.'
                runtime.agent_resources.update({'instructions': [preference]})
                runtime.chat('task', 'Continue', 'run-2', run={**run, 'id': 'run-2'})
                system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
                self.assertIn('user-authored saved resource', system)
                self.assertIn(preference['content'], system)
                self.assertIn('user-authored saved language preference', system)
            finally:
                runtime.close()

    def test_specialist_uses_english_policy_for_user_visible_summary(self):
        with tempfile.TemporaryDirectory() as directory:
            api, model = SharedWorkspace(), InspectModel()
            child = api.delegate('task', {'parentRunId': 'chat', 'role': 'general', 'title': 'Analyze', 'instructions': '分析中文材料'})['run']
            child['locale'] = 'en'
            settings = Settings('http://offline', 'token', '', 'text', 'image', 'https://offline', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=api, model=model, image_model=object())
            try:
                status, result = runtime.try_execute({'run': child, 'task': api.task, 'assets': []})
                self.assertEqual(status, 200)
                self.assertEqual(result['status'], 'succeeded')
                system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
                self.assertIn('Default response language: English', system)
                self.assertIn('specialist summaries', system)
                resume = {'id': 'resume', 'taskId': 'task', 'goalId': 'goal', 'operation': 'resume', 'locale': 'en'}
                api.runs.append(resume)
                self.assertEqual(runtime.try_execute({'run': resume, 'task': api.task, 'assets': []})[1]['status'], 'succeeded')
                system = '\n'.join(str(item.content) for item in model._seen[-1] if item.type == 'system')
                self.assertIn('Default response language: English', system)
            finally:
                runtime.close()

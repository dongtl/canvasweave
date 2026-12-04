import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from deepagents.backends import StateBackend
from langchain_core.messages import HumanMessage, AIMessage

from agent.model_context import ModelContext, ModelContextMiddleware, load_model_context
from tests.test_deep_chat import ReplyModel


class ModelContextTests(unittest.TestCase):
    def test_known_model_keeps_provider_input_and_total_window_separate(self):
        context = load_model_context('doubao-seed-2-0-pro-260215')
        self.assertEqual(context.profile()['max_input_tokens'], 256000)
        self.assertEqual(context.input_budget(), 224000)
        self.assertEqual(context.input_budget(128000), 128000)
        self.assertEqual(context.input_budget(32000), 224000)

    def test_unknown_model_has_no_fabricated_limit(self):
        context = load_model_context('ep-private-model')
        middleware = ModelContextMiddleware(ReplyModel(), StateBackend(), context)
        request = SimpleNamespace(model=ReplyModel(), model_settings={})
        self.assertIsNone(middleware._input_budget(request))
        self.assertFalse(middleware._should_summarize([HumanMessage('hello')], 170001))
        self.assertIsNone(middleware._truncate_args_trigger)
        self.assertIsNone(middleware._lc_helper.trim_tokens_to_summarize)

    def test_different_models_use_their_own_caps_without_extra_percent_cut(self):
        for window, input_cap in [(128000, 120000), (1000000, 900000)]:
            model = ReplyModel(profile={'max_input_tokens': window})
            middleware = ModelContextMiddleware(model, StateBackend(), ModelContext(window, input_cap, 64000))
            request = SimpleNamespace(model=model, model_settings={'max_tokens': 10000})
            expected = min(input_cap, window - 10000)
            self.assertEqual(middleware._input_budget(request), expected)
            self.assertFalse(middleware._over_budget(request, expected))
            self.assertTrue(middleware._over_budget(request, expected + 1))

    def test_old_tool_arguments_are_not_cut_by_sdk_session_message_count(self):
        middleware = ModelContextMiddleware(ReplyModel(), StateBackend())
        original = '完整工具参数' * 3000
        messages = [AIMessage(content='', tool_calls=[{'name': 'write_file', 'args': {'file_path': '/work.txt', 'content': original}, 'id': 'old'}])]
        messages += [HumanMessage('继续') for _ in range(30)]
        result, changed = middleware._truncate_args(messages, 100000)
        self.assertFalse(changed)
        self.assertEqual(result[0].tool_calls[0]['args']['content'], original)

    def test_override_is_exact_model_scoped_and_rejects_invalid_units(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, 'contexts.json')
            path.write_text(json.dumps({'ep-project': {'context_window_tokens': 1000000, 'max_input_tokens': 950000}}))
            self.assertEqual(load_model_context('ep-project', str(path)).input_budget(), 950000)
            self.assertIsNone(load_model_context('ep-other', str(path)).input_budget())
            path.write_text(json.dumps({'ep-project': {'context_window_tokens': '1000k'}}))
            with self.assertRaises(ValueError): load_model_context('ep-project', str(path))

    def test_summary_receives_complete_archived_history_not_last_4000_tokens(self):
        middleware = ModelContextMiddleware(ReplyModel(), StateBackend())
        messages = [HumanMessage('约束甲' * 5000), HumanMessage('约束乙' * 5000)]
        self.assertEqual(middleware._lc_helper._trim_messages_for_summary(messages), messages)

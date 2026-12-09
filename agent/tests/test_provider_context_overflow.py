"""Offline provider errors through the native Deep Agents and HTTP paths."""
import copy
import tempfile
import unittest
from contextlib import closing, contextmanager
from unittest.mock import patch

import httpx
from deepagents import create_deep_agent
from deepagents.backends import StateBackend
from fastapi.testclient import TestClient
from langchain_core.exceptions import ContextOverflowError
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langchain_openai.chat_models.base import OpenAIInvalidRequestError
from langgraph.checkpoint.memory import MemorySaver
from openai import APIStatusError

from agent import main
from agent.config import Settings
from agent.execution_recovery import resume_context
from agent.model_context import ConversationContextError, ModelContext, ModelContextMiddleware
from agent.runtime import AgentRuntime
from agent.runtime_control import RunInterrupted
from tests.test_collaboration_runtime import SharedWorkspace
from tests.test_deep_chat import ReplyModel


PROVIDER_MESSAGE = 'Total tokens of image and text exceed max message tokens.'
PROVIDER_REQUEST_ID = 'synthetic-request-1'
PROVIDER_MESSAGE_WITH_REQUEST_ID = f'{PROVIDER_MESSAGE} Request id: {PROVIDER_REQUEST_ID}'
PRIVATE_PROVIDER_DATA = 'private-provider-diagnostic'
PRIVATE_USER_TEXT = 'private-current-user-text'
ARCHIVED_TEXT = 'historical-source-to-archive'


def provider_error(status=400, code='InvalidParameter', message=PROVIDER_MESSAGE):
    body = {'code': code, 'message': message, 'internalDetails': PRIVATE_PROVIDER_DATA}
    request = httpx.Request('POST', 'https://model.invalid/v1/chat/completions')
    response = httpx.Response(status, request=request, json={'error': body})
    cls = OpenAIInvalidRequestError if status == 400 else APIStatusError
    return cls(f'Error code: {status} - {response.json()}', response=response, body=body)


def wrapped(error):
    wrapper = RuntimeError('upstream adapter failed')
    wrapper.__cause__ = error
    return wrapper


def reply(message):
    return ChatResult(generations=[ChatGeneration(message=message)])


class RecoveryModel(ReplyModel):
    provider_message: str = PROVIDER_MESSAGE
    reject_after_compaction: bool = False
    wrapped_error: bool = False

    def _rejection(self):
        return provider_error(message=self.provider_message)

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self._seen.append(messages)
        if not any(item.type == 'system' for item in messages):
            return reply(AIMessage(content='native history summary'))
        if self.reject_after_compaction or any(ARCHIVED_TEXT in str(item.content) for item in messages):
            error = self._rejection()
            raise wrapped(error) if self.wrapped_error else error
        return reply(AIMessage(content='conversation continued'))


class SummaryRejectingModel(ReplyModel):
    summary_error_message: str = PROVIDER_MESSAGE
    wrapped_error: bool = False

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self._seen.append(messages)
        message = PROVIDER_MESSAGE if any(item.type == 'system' for item in messages) else self.summary_error_message
        error = provider_error(message=message)
        raise wrapped(error) if self.wrapped_error else error


def history():
    return [{'role': 'user' if index % 2 == 0 else 'assistant',
             'content': f'{ARCHIVED_TEXT} {index}' if index < 10 else f'older turn {index}'}
            for index in range(40)]


def native_graph(model):
    backend = StateBackend()
    return create_deep_agent(model=model, system_prompt='Retain the task history.',
                             backend=backend, checkpointer=MemorySaver(),
                             middleware=[ModelContextMiddleware(model, backend)])


def assert_compacted(test, state, model):
    cutoff = state['_summarization_event']
    test.assertGreater(cutoff['cutoff_index'], 0)
    test.assertIn(ARCHIVED_TEXT, state['files'][cutoff['file_path']]['content'])
    test.assertTrue(any(ARCHIVED_TEXT in str(item.content) for item in state['messages']))
    test.assertEqual([m[-1].content for m in model._seen if any(item.type == 'system' for item in m)],
                     [PRIVATE_USER_TEXT, PRIVATE_USER_TEXT])
    test.assertEqual(state['messages'][-1].content, 'conversation continued')


def assert_summary_retries(test, model):
    test.assertEqual([any(item.type == 'system' for item in m) for m in model._seen], [True, False, False, False])


class NativeProviderOverflowTests(unittest.TestCase):
    def test_actual_provider_rejection_uses_native_retry_archive_and_cutoff(self):
        model = RecoveryModel(provider_message=PROVIDER_MESSAGE_WITH_REQUEST_ID)
        graph = native_graph(model)
        config = {'configurable': {'thread_id': 'native-sync'}}
        graph.invoke({'messages': [*history(), {'role': 'user', 'content': PRIVATE_USER_TEXT}]}, config)
        assert_compacted(self, graph.get_state(config).values, model)

    def test_summary_provider_overflow_surfaces_native_exhaustion(self):
        model = SummaryRejectingModel()
        graph = native_graph(model)
        config = {'configurable': {'thread_id': 'summary-sync-exhausted'}}
        with self.assertRaises(ConversationContextError):
            graph.invoke({'messages': history()}, config)
        assert_summary_retries(self, model)
        self.assertIn(ARCHIVED_TEXT, graph.get_state(config).values['messages'][0].content)

    def test_interruption_takes_precedence_over_provider_overflow_cause(self):
        class StoppedModel(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                if len(self._seen) == 1:
                    raise RunInterrupted('Run stopped') from provider_error()
                return reply(AIMessage(content='Unexpected retry'))

        model = StoppedModel()
        with self.assertRaisesRegex(RunInterrupted, 'Run stopped'):
            native_graph(model).invoke({'messages': history()}, {'configurable': {'thread_id': 'stopped'}})
        self.assertEqual(len(model._seen), 1)

    def test_non_context_rejections_and_transport_fail_without_native_retry(self):
        transport = httpx.ConnectTimeout('synthetic timeout')
        transport.__cause__ = provider_error()
        authentication = provider_error(status=401)
        authentication.__cause__ = provider_error()
        unrelated = provider_error(message='Invalid response format')
        unrelated.__context__ = provider_error()
        errors = [unrelated, provider_error(code='InvalidImage'), authentication,
                  provider_error(message=f'{PROVIDER_MESSAGE} Request id: invalid suffix'),
                  provider_error(message=f'Invalid field value: {PROVIDER_MESSAGE_WITH_REQUEST_ID}'),
                  provider_error(status=429), transport]
        for error in errors:
            with self.subTest(error=type(error).__name__, code=getattr(error, 'code', None)):
                class FailedModel(ReplyModel):
                    def _generate(self, messages, **kwargs):
                        self._seen.append(messages)
                        raise wrapped(error)

                model = FailedModel()
                graph = native_graph(model)
                with self.assertRaisesRegex(RuntimeError, 'upstream adapter failed') as failure:
                    graph.invoke({'messages': history()}, {'configurable': {'thread_id': 'no-retry'}})
                self.assertIs(failure.exception.__cause__, error)
                self.assertEqual(len(model._seen), 1)


class AsyncNativeProviderOverflowTests(unittest.IsolatedAsyncioTestCase):
    async def test_wrapped_provider_rejection_uses_native_async_retry_archive_and_cutoff(self):
        class HttpRecoveryModel(RecoveryModel):
            def _rejection(self):
                response = provider_error().response
                return httpx.HTTPStatusError('Upstream rejected the input', request=response.request, response=response)

        model = HttpRecoveryModel(wrapped_error=True)
        graph = native_graph(model)
        config = {'configurable': {'thread_id': 'native-async'}}
        await graph.ainvoke({'messages': [*history(), {'role': 'user', 'content': PRIVATE_USER_TEXT}]}, config)
        assert_compacted(self, (await graph.aget_state(config)).values, model)

    async def test_rejected_async_retry_surfaces_native_exhaustion(self):
        model = RecoveryModel(wrapped_error=True, reject_after_compaction=True)
        graph = native_graph(model)
        config = {'configurable': {'thread_id': 'native-async-exhausted'}}
        with self.assertRaises(ContextOverflowError):
            await graph.ainvoke({'messages': history()}, config)
        self.assertEqual(len(model._seen), 3)
        state = (await graph.aget_state(config)).values
        self.assertEqual([message.content for message in state['messages']], [row['content'] for row in history()])

    async def test_wrapped_async_summary_overflow_surfaces_native_exhaustion(self):
        model = SummaryRejectingModel(wrapped_error=True)
        graph = native_graph(model)
        config = {'configurable': {'thread_id': 'summary-async-exhausted'}}
        with self.assertRaises(ConversationContextError):
            await graph.ainvoke({'messages': history()}, config)
        assert_summary_retries(self, model)
        self.assertIn(ARCHIVED_TEXT, (await graph.aget_state(config)).values['messages'][0].content)


class ProviderOverflowHttpTests(unittest.TestCase):
    @contextmanager
    def client(self, api, model):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://offline', 'fixture-token', '', 'text', 'image', 'https://offline',
                                directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=api, model=model, image_model=object())
            with patch.object(main, '_runtime', runtime):
                try:
                    with closing(TestClient(main.app)) as client:
                        yield client, runtime
                finally:
                    runtime.close()

    def send(self, client, api, locale='en'):
        run = {'id': 'chat', 'taskId': 'task', 'goalId': 'goal', 'operation': 'chat',
               'locale': locale, 'message': PRIVATE_USER_TEXT}
        return client.post('/v1/execute', headers={'X-Internal-Token': 'fixture-token'},
                           json={'run': run, 'task': api.task, 'assets': []})

    def assert_context_failure(self, response, api, locale, category='provider'):
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['failure'], {'schemaVersion': 1, 'code': 'CONVERSATION_CONTEXT_EXCEEDED',
            'category': category, 'phase': 'execution', 'submission': 'local', 'recovery': 'diagnose',
            'message': result['message']})
        self.assertIn('context window' if locale == 'en' else '上下文', result['message'])
        self.assertEqual(api.events[-1]['text'], result['message'])
        for private in (PRIVATE_PROVIDER_DATA, PRIVATE_USER_TEXT, PROVIDER_MESSAGE, PROVIDER_REQUEST_ID,
                        'model.invalid', 'fixture-token'):
            self.assertNotIn(private, response.text)

    def test_exhausted_native_recovery_returns_localized_typed_failure(self):
        for locale in ('en', 'zh-CN'):
            with self.subTest(locale=locale):
                api = SharedWorkspace()
                api.task['messages'] = [{'role': row['role'], 'text': row['content']} for row in history()]
                model = RecoveryModel(wrapped_error=True, reject_after_compaction=True,
                                      provider_message=PROVIDER_MESSAGE_WITH_REQUEST_ID)
                with self.client(api, model) as (client, _):
                    self.assert_context_failure(self.send(client, api, locale), api, locale)
                self.assertEqual(len(model._seen), 3)

    def test_summary_overflow_is_typed_but_unrelated_summary_failure_stays_generic(self):
        for summary_error in (PROVIDER_MESSAGE, 'Invalid response format'):
            with self.subTest(summary_error=summary_error):
                api = SharedWorkspace()
                api.task['messages'] = [{'role': row['role'], 'text': row['content']} for row in history()]
                model = SummaryRejectingModel(summary_error_message=summary_error)
                with self.client(api, model) as (client, _):
                    response = self.send(client, api)
                if summary_error == PROVIDER_MESSAGE:
                    self.assert_context_failure(response, api, 'en')
                else:
                    self.assertEqual(response.status_code, 500)
                    self.assertEqual(response.json(), {'detail': 'Internal Server Error'})
                assert_summary_retries(self, model)

    def test_irreducible_authoritative_canvas_budget_returns_typed_failure_without_dispatch(self):
        class CanvasWorkspace(SharedWorkspace):
            def canvas_context(self, task_id, **kwargs):
                return {'protocol': 'canvas-context/1', 'projectId': task_id, 'goalId': 'goal',
                        'view': {'taskRevision': 1, 'semanticRevision': 1, 'layoutRevision': 1, 'eventSequence': 1},
                        'control': {'goal': self.state['goal']}}

        api, model = CanvasWorkspace(), ReplyModel()
        with self.client(api, model) as (client, runtime):
            runtime.conversation.model_context = ModelContext(max_input_tokens=1)
            self.assert_context_failure(self.send(client, api), api, 'en', category='input')
        self.assertEqual(model._seen, [])

    def test_unrelated_and_transport_fault_keep_generic_http_failure(self):
        for error in (provider_error(message='Invalid response format'), httpx.ReadTimeout('unknown response')):
            with self.subTest(error=type(error).__name__):
                class UnrelatedModel(ReplyModel):
                    def _generate(self, messages, **kwargs):
                        self._seen.append(messages)
                        raise error

                model, api = UnrelatedModel(), SharedWorkspace()
                with self.client(api, model) as (client, _):
                    response = self.send(client, api)
                self.assertEqual(response.status_code, 500)
                self.assertEqual(response.json(), {'detail': 'Internal Server Error'})
                self.assertEqual(len(model._seen), 1)

    def test_context_exhaustion_keeps_existing_unknown_paid_child_authoritative(self):
        api = SharedWorkspace()
        api.runs = [{'id': 'paid-child', 'operation': 'execute', 'status': 'unknown',
                     'goalId': 'goal', 'parentRunId': 'chat', 'nodeId': 'image',
                     'imageNodeIds': ['image'], 'dispatchUnconfirmed': True}]
        before = copy.deepcopy(api.runs)
        calls = []

        @tool
        def inspect_paid_result() -> str:
            """Inspect the already-dispatched paid execution receipt."""
            calls.append(api.runs[0]['id'])
            return 'Submission remains unknown. Verify before replay.'

        class ChildModel(RecoveryModel):
            def _generate(self, messages, **kwargs):
                if not self._seen:
                    self._seen.append(messages)
                    return reply(AIMessage(content='', tool_calls=[{'name': 'inspect_paid_result',
                        'args': {}, 'id': 'receipt-check'}]))
                return super()._generate(messages, **kwargs)

        with self.client(api, ChildModel(reject_after_compaction=True)) as (client, runtime):
            with patch.object(runtime, '_tools_v2', return_value=[inspect_paid_result]):
                self.assert_context_failure(self.send(client, api), api, 'en')
        self.assertEqual(calls, ['paid-child'])
        self.assertEqual(api.runs, before)
        fresh_recovery = resume_context(api.snapshot('task'), api.workspace('task'), {
            'id': 'followup', 'goalId': 'goal', 'operation': 'resume', 'parentRunId': 'paid-child'})
        self.assertEqual(fresh_recovery['mode'], 'verify')
        self.assertIn('image', fresh_recovery['unknownNodeIds'])

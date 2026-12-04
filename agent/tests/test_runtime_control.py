"""Offline isolation checks for chat/execution lanes and safe cancellation."""
import tempfile
import threading
import unittest

from agent.config import Settings
from agent.runtime import AgentRuntime
from agent.tool_output_recovery import ModelOutputError
from langgraph.errors import GraphRecursionError


class RuntimeControlTests(unittest.TestCase):
    def test_graph_budget_exhaustion_is_explicit_failed_result_not_http_500(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image', 'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            events = []
            runtime._emit_conversation_event = lambda task, run, item: events.append(item)
            def fail(_):
                raise GraphRecursionError('Recursion limit reached')
            runtime.execute = fail
            try:
                status, result = runtime.try_execute({'run': {'id': 'run', 'taskId': 'task', 'operation': 'chat'}})
                self.assertEqual(status, 200)
                self.assertEqual(result['status'], 'failed')
                self.assertIn('步骤', result['message'])
                self.assertIn('保留', result['message'])
                self.assertEqual(events[-1]['text'], result['message'])
                self.assertTrue(runtime.accepting_chat())
            finally:
                runtime.close()

    def test_unusable_model_reply_returns_explicit_failed_run_and_releases_lane(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image', 'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            events = []
            runtime._emit_conversation_event = lambda task, run, item: events.append(item)
            def fail(_):
                raise ModelOutputError('模型连续返回无效工具参数，本轮未完成。')
            runtime.execute = fail
            try:
                status, result = runtime.try_execute({'run': {'id': 'run', 'taskId': 'task', 'operation': 'chat'}})
                self.assertEqual(status, 200)
                self.assertEqual(result['status'], 'failed')
                self.assertIn('无效工具参数', result['message'])
                self.assertEqual(events[-1]['text'], result['message'])
                self.assertTrue(runtime.accepting_chat())
            finally:
                runtime.close()

    def test_specialists_have_three_slots_and_do_not_block_chat(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image', 'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            entered = [threading.Event() for _ in range(3)]
            release = threading.Event()
            def execute(payload):
                if payload['run']['operation'] == 'delegate':
                    entered[int(payload['run']['id'])].set()
                    release.wait(3)
                return {'status': 'succeeded'}
            runtime.execute = execute
            workers = [threading.Thread(target=lambda n=n: runtime.try_execute(
                {'run': {'id': str(n), 'operation': 'delegate'}})) for n in range(3)]
            try:
                for worker in workers: worker.start()
                self.assertTrue(all(flag.wait(2) for flag in entered))
                self.assertFalse(runtime.accepting_delegation())
                self.assertEqual(runtime.try_execute({'run': {'id': 'full', 'operation': 'delegate'}})[0], 429)
                self.assertEqual(runtime.try_execute({'run': {'id': 'chat', 'operation': 'resume'}})[0], 200)
            finally:
                release.set()
                for worker in workers: worker.join(3)
                runtime.close()

    def test_saved_cancellation_flag_stops_before_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image',
                                'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            try:
                runtime.execute = lambda _payload: self.fail('cancelled run executed')
                result = runtime.try_execute({'run': {'id': 'r1', 'operation': 'chat',
                                                     'cancelRequestedAt': '2026-09-17T00:00:00Z'}})
                self.assertEqual(result[1]['status'], 'interrupted')
            finally:
                runtime.close()

    def test_chat_and_node_execution_can_run_in_separate_lanes(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image',
                                'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            entered = {name: threading.Event() for name in ('chat', 'execute')}
            release = threading.Event()
            results = {}
            def execute(payload):
                name = payload['run']['operation']
                entered[name].set()
                release.wait(2)
                runtime._ensure_running()
                return {'status': 'succeeded'}
            runtime.execute = execute
            def run(name):
                results[name] = runtime.try_execute({'run': {'id': name, 'operation': name}})
            threads = [threading.Thread(target=run, args=(name,)) for name in ('chat', 'execute')]
            try:
                for thread in threads: thread.start()
                self.assertTrue(entered['chat'].wait(2))
                self.assertTrue(entered['execute'].wait(2))
                self.assertFalse(runtime.accepting_chat())
                self.assertFalse(runtime.accepting_execution())
            finally:
                release.set()
                for thread in threads: thread.join(3)
                runtime.close()
            self.assertEqual([results[name][0] for name in ('chat', 'execute')], [200, 200])

    def test_cancelled_active_run_returns_interrupted_at_safe_point(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Settings('http://business', 'token', '', 'text', 'image',
                                'https://model', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=object(), model=object(), image_model=object())
            entered, proceed = threading.Event(), threading.Event()
            result = {}
            def execute(_payload):
                entered.set()
                proceed.wait(2)
                runtime._ensure_running()
            runtime.execute = execute
            thread = threading.Thread(target=lambda: result.setdefault('response', runtime.try_execute(
                {'run': {'id': 'r1', 'operation': 'execute'}})))
            try:
                thread.start()
                self.assertTrue(entered.wait(2))
                self.assertTrue(runtime.cancel_run('r1'))
                proceed.set()
                thread.join(3)
            finally:
                proceed.set()
                runtime.close()
            self.assertEqual(result['response'], (200, {'status': 'interrupted', 'message': 'Run cancelled'}))


if __name__ == '__main__': unittest.main()

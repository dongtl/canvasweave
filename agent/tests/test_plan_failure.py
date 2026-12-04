"""Offline regression for legacy extraction planning failures."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from agent.runtime import AgentRuntime


def _task():
    return {'id': 'task', 'requirement': 'fixture', 'outputMode': 'series', 'count': 1,
            'graph': {'nodes': [{'id': 'source-node', 'type': 'source',
                                 'data': {'blocks': [{'index': 1, 'text': 'fixture fact'}]}}],
                      'edges': []}}


class PlanFailureTests(unittest.TestCase):
    def _runtime(self):
        runtime = object.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(snapshot=Mock(return_value={
            'task': _task(), 'assets': [{'id': 'source', 'kind': 'source', 'nodeId': 'source-node',
                                        'filename': 'fixture.txt', 'mimeType': 'text/plain'}]}),
            actions=Mock())
        runtime._ensure_running = Mock()
        runtime.settings = SimpleNamespace(text_model='offline')
        runtime.model = object()
        runtime.checkpointer = object()
        runtime.executor = SimpleNamespace(extract=Mock(), execute_graph=Mock())
        return runtime

    def test_planning_agent_cannot_call_recursive_or_mutating_tools(self):
        runtime = self._runtime()
        fake_agent = SimpleNamespace(invoke=Mock(return_value={
            'messages': [SimpleNamespace(content='{}')]}))
        with patch('agent.runtime.create_agent', return_value=fake_agent) as factory, \
                patch('agent.runtime.event'):
            runtime._invoke('task', 'fixture', 'run:plan', planning=True)
        names = {item.name for item in factory.call_args.kwargs['tools']}
        self.assertIn('get_latest_task', names)
        self.assertNotIn('plan_current_task', names)
        self.assertNotIn('execute_nodes', names)

    def test_invalid_card_returns_safe_chinese_error_without_writing_graph(self):
        runtime = self._runtime()
        runtime._invoke = Mock(return_value='{"facts":[{"id":"f1","text":"fact",'
                                       '"sourceId":"source","block":1,"quote":"fixture fact"}],'
                                       '"postText":"copy","cards":[{"title":"title",'
                                       '"caption":"caption","strategy":"generate",'
                                       '"factIds":["f1"]}]}')
        with patch('agent.runtime.event'):
            result = runtime._execute_run({'run': {'id': 'run', 'taskId': 'task',
                                                    'operation': 'extract'},
                                           'task': _task(), 'assets': []})
        self.assertEqual(result['status'], 'failed')
        self.assertIn('卡片', result['message'])
        self.assertNotIn('check server logs', result['message'])
        self.assertEqual(runtime.api.actions.call_count, 1)  # user-visible failure only
        self.assertEqual(runtime.api.actions.call_args.args[2]['text'], result['message'])

    def test_explicit_legacy_generate_extracts_new_upload_and_refreshes_plan(self):
        runtime = self._runtime()
        task = _task()
        task['graph']['nodes'] += [
            {'id': 'plan', 'type': 'plan', 'data': {'facts': [{'id': 'old'}]}},
            {'id': 'export', 'type': 'export', 'data': {}}]
        asset = {'id': 'source', 'kind': 'source', 'nodeId': 'source-node',
                 'filename': 'fixture.txt', 'mimeType': 'text/plain'}
        runtime.api.snapshot = Mock(side_effect=lambda _task_id: {'task': task, 'assets': [asset]})
        runtime.executor.extract = Mock(side_effect=lambda _task_id, _ids:
                                         task['graph']['nodes'][0]['data'].update({'extractionStatus': 'complete'}))
        runtime.plan = Mock()
        with patch('agent.runtime.event'):
            result = runtime._execute_run({'run': {'id': 'run', 'taskId': 'task',
                                                    'operation': 'generate'},
                                           'task': task, 'assets': [asset]})
        self.assertEqual(result['status'], 'succeeded')
        runtime.executor.extract.assert_called_once_with('task', ['source'])
        runtime.plan.assert_called_once_with('task', 'run', refresh=True)
        runtime.executor.execute_graph.assert_called_once()


if __name__ == '__main__': unittest.main()

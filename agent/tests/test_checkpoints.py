import sqlite3
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch
import httpx

from fastapi import HTTPException
from fastapi.testclient import TestClient

from agent.config import Settings
from agent.runtime import AgentRuntime
from agent import main
from agent.business import BusinessAPI


def settings(**changes):
    base = Settings('http://invalid', 'fixture-token', '', 'text', 'image',
                    'https://invalid', ':memory:')
    return replace(base, **changes)


class CheckpointTests(unittest.TestCase):
    def test_creates_local_database_and_is_ready(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'state' / 'checkpoints.sqlite'
            runtime = AgentRuntime(settings(checkpoint_path=str(path)), business=Mock())
            try:
                self.assertTrue(path.is_file())
                self.assertTrue(runtime.ready())
            finally:
                runtime.close()
            self.assertFalse(runtime.ready())

    def test_runtime_initialization_failure_closes_checkpoint_and_owned_business_client(self):
        conn = sqlite3.connect(':memory:')
        api = Mock()
        with (
            patch('agent.runtime.sqlite3.connect', return_value=conn),
            patch('agent.runtime.BusinessAPI', return_value=api),
            patch('agent.runtime.ChatOpenAI', side_effect=ValueError('invalid model configuration')),
        ):
            with self.assertRaisesRegex(ValueError, 'invalid model'):
                AgentRuntime(settings(model_key='fixture'))
        with self.assertRaises(sqlite3.ProgrammingError):
            conn.execute('SELECT 1')
        api.client.close.assert_called_once()


class StartupTests(unittest.TestCase):
    def setUp(self):
        self._log_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self._log_directory.cleanup)
        log_environment = patch.dict('os.environ', {'LOG_DIR': self._log_directory.name})
        log_environment.start()
        self.addCleanup(log_environment.stop)

    def tearDown(self):
        main._runtime = None

    def test_execution_reports_only_its_admitted_result_and_preserves_response_if_callback_is_lost(self):
        requests = []

        def receive(request):
            requests.append(request)
            return httpx.Response(503)

        runtime = Mock()
        runtime.settings = settings()
        runtime.api = BusinessAPI('http://fixture', 'fixture-token', transport=httpx.MockTransport(receive))
        self.addCleanup(runtime.api.client.close)
        main._runtime = runtime
        result = {'status': 'succeeded', 'message': ''}
        runtime.try_execute.return_value = (200, result)
        body = main.ExecuteRequest(run={'id': 'original', 'taskId': 'project', 'operation': 'execute'},
                                   task={'id': 'project'}, assets=[])
        self.assertEqual(main.execute(body, 'fixture-token'), result)
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0].url.path, '/internal/tasks/project/runs/original/completion')
        self.assertEqual(requests[0].headers['X-Internal-Token'], 'fixture-token')
        self.assertEqual(requests[0].read(), b'{"status":"succeeded","message":""}')
        runtime.try_execute.return_value = (429, {'detail': 'busy'})
        with self.assertRaises(HTTPException):
            main.execute(body, 'fixture-token')
        self.assertEqual(len(requests), 1)

    def test_lifespan_initializes_once_and_closes_runtime(self):
        runtime = Mock()
        runtime.settings = settings(log_dir=self._log_directory.name)
        runtime.try_execute.return_value = (200, {'status': 'succeeded', 'message': ''})
        with patch.object(main, 'load_settings', return_value=settings(log_dir=self._log_directory.name)), patch.object(main, 'AgentRuntime', return_value=runtime) as factory:
            with TestClient(main.app) as client:
                factory.assert_called_once()
                self.assertEqual(client.get('/health').status_code, 200)
                for _ in range(2):
                    response = client.post('/v1/execute', json={'run': {}, 'task': {}, 'assets': []},
                                           headers={'X-Internal-Token': 'fixture-token'})
                    self.assertEqual(response.status_code, 200)
                factory.assert_called_once()
            runtime.close.assert_called_once()
        self.assertIsNone(main._runtime)

    def test_failed_startup_never_yields_or_reports_healthy(self):
        with patch.object(main, 'load_settings', return_value=settings(log_dir=self._log_directory.name)), patch.object(main, 'AgentRuntime', side_effect=RuntimeError('checkpoint unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'checkpoint unavailable'):
                with TestClient(main.app):
                    self.fail('Startup failure must prevent serving')
        with self.assertRaises(HTTPException) as exc:
            main.health()
        self.assertEqual(exc.exception.status_code, 503)


if __name__ == '__main__':
    unittest.main()

import json
import logging
import tempfile
import unittest
from pathlib import Path
import httpx
from unittest.mock import patch
import asyncio
import io
from contextlib import redirect_stdout, redirect_stderr
import queue

from agent.diagnostics import configure_logging, close_logging, event, request_context, request_id, safe_error, redact


class DiagnosticsTests(unittest.TestCase):
    def test_tool_recovery_counts_reach_json_log_without_raw_arguments(self):
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()):
            configure_logging('info', tmp)
            with request_context('request-repair', 'task-repair', 'run-repair'):
                event('model.tool_output_invalid', 'Malformed tool arguments returned; not executed',
                      level='warning', attempt=2, invalidCallCount=1, validCallCount=3,
                      args='private-malformed-argument', response='private-provider-body')
            close_logging()
            raw = (Path(tmp) / 'agent.log').read_text(encoding='utf-8')
            row = json.loads(raw.splitlines()[0])
            self.assertEqual((row['attempt'], row['invalidCallCount'], row['validCallCount']), (2, 1, 3))
            self.assertEqual((row['requestId'], row['taskId'], row['runId']), ('request-repair', 'task-repair', 'run-repair'))
            self.assertEqual(row['level'], 'warn')
            self.assertNotIn('private-malformed-argument', raw)
            self.assertNotIn('private-provider-body', raw)
            self.assertNotIn('args', row)
            self.assertNotIn('response', row)

    def tearDown(self):
        close_logging()

    def test_json_file_and_redaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            configure_logging('info', Path(tmp), 1024, 2)
            with request_context('run_123', 'task1', 'run_123'):
                event('test.event', 'ok', error=RuntimeError('password=private-token'))
            close_logging()
            row = json.loads((Path(tmp) / 'agent.log').read_text().splitlines()[0])
            self.assertEqual(row['requestId'], 'run_123')
            self.assertEqual(row['taskId'], 'task1')
            self.assertEqual(row['error']['name'], 'RuntimeError')
            self.assertNotIn('private-token', str(row))
            self.assertEqual(row['service'], 'agent')

    def test_request_id_rejects_bad_input(self):
        self.assertEqual(request_id('Ab_12-'), 'Ab_12-')
        self.assertNotEqual(request_id('bad id'), 'bad id')
        self.assertEqual(len(request_id('x' * 65)), 36)

    def test_error_never_serializes_arbitrary_object(self):
        class Dangerous(Exception):
            def __str__(self):
                return 'postgresql://user:private@host/db?password=second'
        output = safe_error(Dangerous())
        self.assertNotIn('private', str(output))
        self.assertNotIn('second', str(output))

    def test_callback_carries_request_id_without_payload_logging(self):
        from agent.business import BusinessAPI
        seen = []
        transport = httpx.MockTransport(lambda request: (seen.append(request.headers.get('X-Request-ID')),
                                                       httpx.Response(200, json={'task': {}}))[1])
        business = BusinessAPI('http://business', 'token', transport=transport)
        try:
            with request_context('run-123'):
                business.snapshot('task1')
        finally:
            business.client.close()
        self.assertEqual(seen, ['run-123'])

    def test_rotation_caps_active_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            configure_logging('info', tmp, 250, 1)
            for _ in range(20):
                event('test.rotate', 'small fixed metadata')
            close_logging()
            self.assertTrue((Path(tmp) / 'agent.log.1').exists())
            self.assertLessEqual((Path(tmp) / 'agent.log').stat().st_size, 250)

    def test_known_secrets_and_connection_strings_are_redacted(self):
        with tempfile.TemporaryDirectory() as tmp:
            configure_logging('info', tmp, secrets=('standalone-secret',))
            event('test.secret', "standalone-secret password='space secret' https://demo-user:demo-password@host/model?sig=raw")
            close_logging()
            output = (Path(tmp) / 'agent.log').read_text(encoding='utf-8')
            for secret in ('standalone-secret', 'space secret', 'demo-password', 'demo-user', 'sig=raw'):
                self.assertNotIn(secret, output)

    def test_provider_error_body_is_never_rendered(self):
        class APIStatusError(Exception):
            status_code = 429
            request_id = 'provider-request'
            def __str__(self):
                return 'response body with a private prompt'
        result = safe_error(APIStatusError())
        self.assertNotIn('private prompt', str(result))
        self.assertEqual(result['statusCode'], 429)

    def test_provider_cause_never_renders_validation_input(self):
        class APIResponseValidationError(Exception):
            def __str__(self):
                return 'provider response failed'
        try:
            try:
                raise ValueError('input_value=PRIVATE_MODEL_RESPONSE')
            except ValueError as cause:
                raise APIResponseValidationError() from cause
        except APIResponseValidationError as error:
            output = safe_error(error)
        self.assertNotIn('PRIVATE_MODEL_RESPONSE', str(output))

    def test_json_values_boundary_and_relative_query_are_masked(self):
        with tempfile.TemporaryDirectory() as tmp:
            configure_logging('info', tmp, secrets=('FINAL_SECRET',))
            event('test.secret', '{"password":"FAKE"} /callback?signature=FAKE&x=1 ' + 'x'*3995 + 'FINAL_SECRET')
            close_logging()
            output = (Path(tmp) / 'agent.log').read_text(encoding='utf-8')
            self.assertNotIn('FAKE', output)
            self.assertNotIn('FINAL_SECRET', output)
            self.assertNotIn('FINAL', output)

    def test_http_500_keeps_correlation_header(self):
        from agent.main import app
        from fastapi.testclient import TestClient
        from unittest.mock import patch
        @app.get('/_diagnostic_failure')
        def fail():
            raise RuntimeError('private server error')
        with patch('agent.main.event'):
            client = TestClient(app, raise_server_exceptions=False)
            response = client.get('/_diagnostic_failure', headers={'X-Request-ID': 'trace-1'})
            client.close()
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.headers['X-Request-ID'], 'trace-1')
        self.assertNotIn('private server error', response.text)

    def test_invalid_rotation_settings_are_rejected(self):
        from agent.config import load_settings
        for name, value in (('LOG_BACKUP_COUNT', '0'), ('LOG_MAX_BYTES', '1073741825')):
            with tempfile.TemporaryDirectory() as tmp, patch.dict('os.environ', {name: value}):
                with self.assertRaises(ValueError):
                    load_settings(root=Path(tmp))

    def test_config_failure_is_logged_before_startup(self):
        from agent.main import lifespan
        with tempfile.TemporaryDirectory() as tmp, patch.dict('os.environ', {'LOG_DIR': tmp}), \
                patch('agent.main.load_settings', side_effect=ValueError('bad config')):
            async def start():
                async with lifespan(None):
                    pass
            with self.assertRaisesRegex(ValueError, 'bad config'):
                asyncio.run(start())
            output = (Path(tmp) / 'agent.log').read_text(encoding='utf-8')
            self.assertIn('service.start_failed', output)

    def test_runtime_close_failure_still_closes_logger(self):
        from agent.main import lifespan
        from agent.config import Settings
        from agent import diagnostics
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings('http://business', 'token', '', 'text', 'image', 'https://model',
                                str(Path(tmp) / 'checkpoints.sqlite'), log_dir=tmp)
            class Runtime:
                def close(self):
                    raise RuntimeError('close failed')
            with patch('agent.main.load_settings', return_value=settings), \
                    patch('agent.main.AgentRuntime', return_value=Runtime()):
                async def start():
                    async with lifespan(None):
                        pass
                with self.assertRaisesRegex(RuntimeError, 'close failed'):
                    asyncio.run(start())
            self.assertFalse(diagnostics._logger.handlers)
            self.assertIn('service.stop_failed', (Path(tmp) / 'agent.log').read_text(encoding='utf-8'))

    def test_file_failure_reports_stdout_fallback(self):
        output = io.StringIO()
        with patch('agent.diagnostics.RotatingFileHandler', side_effect=OSError('unavailable')), redirect_stdout(output):
            configure_logging('info', 'unavailable')
            close_logging()
        self.assertIn('logger.file_error', output.getvalue())

    def test_queue_overflow_reports_bounded_warning(self):
        from agent.diagnostics import _BoundedQueueHandler
        handler = _BoundedQueueHandler(queue.Queue(maxsize=1))
        record = logging.LogRecord('test', logging.INFO, __file__, 1, 'test', (), None)
        output = io.StringIO()
        with redirect_stderr(output):
            for _ in range(10):
                handler.enqueue(record)
        self.assertEqual(handler.dropped, 9)
        self.assertEqual(output.getvalue().count('logger.queue_overflow'), 1)


if __name__ == '__main__':
    unittest.main()

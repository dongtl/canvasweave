import base64
import io
import json
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import tempfile
from pathlib import Path

import httpx
from PIL import Image

from agent.image_model import ImageModel, ImageRequestRejected, UnknownSubmission, validate_size
from agent.node_definitions import list_definitions
from agent.diagnostics import configure_logging, close_logging


class ImageOptionsTests(unittest.TestCase):
    def invoke(self, handler, prompt='写上春日上新', references=(), **options):
        factory = httpx.Client
        with patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(
                transport=httpx.MockTransport(handler), **kw)):
            return ImageModel('offline-key', 'offline-model', 'https://offline.invalid').generate(
                prompt, list(references), **options)

    @staticmethod
    def response():
        buffer = io.BytesIO()
        Image.new('RGB', (8, 8)).save(buffer, format='PNG')
        return {'data': [{'b64_json': base64.b64encode(buffer.getvalue()).decode()}]}

    def test_generic_size_and_prompt_are_forwarded_without_poster_rules(self):
        bodies = []
        def handle(request):
            bodies.append(json.loads(request.content))
            return httpx.Response(200, json=self.response())
        self.invoke(handle, size='2048x2048', background_only=False)
        self.assertEqual(bodies[0]['size'], '2048x2048')
        self.assertEqual(bodies[0]['prompt'], '写上春日上新')

    def test_legacy_background_call_keeps_old_defaults(self):
        bodies = []
        def handle(request):
            bodies.append(json.loads(request.content))
            return httpx.Response(200, json=self.response())
        self.invoke(handle)
        self.assertEqual(bodies[0]['size'], '1728x2304')
        self.assertIn('No new text', bodies[0]['prompt'])

    def test_reference_edit_prompt_prioritizes_explicit_changes(self):
        prompts = []
        def handle(request):
            prompts.append(json.loads(request.content)['prompt'])
            return httpx.Response(200, json=self.response())
        reference = base64.b64decode(self.response()['data'][0]['b64_json'])
        edit = 'Change the packaging from red to blue, repaint the shop sign and add a blue wall heading.'
        for preserve_reference in (True, False):
            self.invoke(handle, prompt=edit, references=[reference], background_only=False,
                        preserve_reference=preserve_reference)
        self.assertTrue(prompts[0].startswith(edit + '\n'))
        self.assertIn('Follow the requested changes', prompts[0])
        self.assertIn('For details the request leaves unchanged', prompts[0])
        self.assertNotIn('Do not replace, invent or repaint', prompts[0])
        self.assertNotIn('never new lettering', prompts[0])
        self.assertEqual(prompts[1], edit)

    def test_bad_size_is_rejected_before_any_request(self):
        def handle(_request):
            self.fail('invalid input must not reach a paid endpoint')
        with self.assertRaises(ValueError):
            self.invoke(handle, size='-1x0', background_only=False)

    def test_success_response_without_image_is_unknown_not_safe_to_resubmit(self):
        with self.assertRaises(UnknownSubmission) as caught:
            self.invoke(lambda request: httpx.Response(200, json={'data': []}))
        self.assertIn('结果未能保存', str(caught.exception))

    def test_server_error_after_submission_is_unknown(self):
        with self.assertRaises(UnknownSubmission) as caught:
            self.invoke(lambda request: httpx.Response(502, text='upstream connection lost'))
        self.assertIn('服务器错误', str(caught.exception))

    def test_provider_400_keeps_only_safe_code_and_parameter(self):
        def reject(_request):
            return httpx.Response(400, json={'error': {'code': 'InvalidSize', 'param': 'size',
                'message': 'PRIVATE_PROMPT and bearer PRIVATE_KEY must never appear'}})
        with self.assertRaises(ValueError) as caught:
            self.invoke(reject, size='2048x2048', background_only=False)
        error = caught.exception
        self.assertEqual(error.code, 'InvalidSize')
        self.assertEqual(error.param, 'size')
        self.assertNotIn('PRIVATE_PROMPT', str(error))
        self.assertNotIn('PRIVATE_KEY', str(error))

    def test_generic_provider_code_extracts_size_hint_without_raw_body(self):
        def reject(_request):
            return httpx.Response(400, headers={'x-request-id': 'provider-safe-123'},
                json={'error': {'code': 'InvalidParameter',
                    'message': 'The size is unsupported; PRIVATE_PROMPT must not be copied'}})
        with self.assertRaises(ValueError) as caught:
            self.invoke(reject, size='2048x2048', background_only=False)
        error = caught.exception
        self.assertEqual(error.param, 'size')
        self.assertEqual(error.provider_request_id, 'provider-safe-123')
        self.assertIn('图片尺寸', str(error))
        self.assertNotIn('PRIVATE_PROMPT', str(error))

    def test_echoed_prompt_width_does_not_claim_size_rejection(self):
        def reject(_request):
            return httpx.Response(400, json={'error': {'code': 'InvalidParameter',
                'message': 'Prompt echo: make the width dramatic PRIVATE_PROMPT'}})
        with self.assertRaises(ValueError) as caught:
            self.invoke(reject, size='2048x2048', background_only=False)
        self.assertIsNone(caught.exception.param)
        self.assertNotIn('PRIVATE_PROMPT', str(caught.exception))

    def test_provider_dotted_code_and_log_id_remain_bounded(self):
        def reject(_request):
            return httpx.Response(400, headers={'x-tt-logid': 'safe-log-123'},
                json={'error': {'code': 'InvalidParameter.Size', 'message': 'Invalid size PRIVATE_PROMPT'}})
        with self.assertRaises(ValueError) as caught:
            self.invoke(reject, size='2048x2048', background_only=False)
        self.assertEqual(caught.exception.code, 'InvalidParameter.Size')
        self.assertEqual(caught.exception.provider_request_id, 'safe-log-123')
        self.assertNotIn('PRIVATE_PROMPT', str(caught.exception))

    def test_single_image_models_and_custom_endpoints_omit_unsupported_request_fields(self):
        bodies = []
        def handle(request):
            bodies.append(json.loads(request.content))
            return httpx.Response(200, json=self.response())
        factory = httpx.Client
        for model in ('doubao-seedream-5-5-261028', 'doubao-seedream-5-0-flash-260915',
                      'doubao-seedream-5-0-pro-260628', 'doubao-seedream-4-0-20260415', 'ep-custom-model'):
            with self.subTest(model=model), patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(
                    transport=httpx.MockTransport(handle), **kw)):
                ImageModel('offline-key', model, 'https://offline.invalid').generate('fixture', [], size='2K')
                self.assertNotIn('stream', bodies[-1])
                self.assertNotIn('sequential_image_generation', bodies[-1])

    def test_new_models_publish_their_actual_size_and_reference_constraints(self):
        for model, maximum in [('doubao-seedream-5-5-261028', 8294400),
                               ('doubao-seedream-5-0-flash-260915', 4624220)]:
            with self.subTest(model=model):
                catalog = {item['type']: item for item in list_definitions(model)}
                limits = catalog['image.generate']['capabilities']['imageConstraints']
                self.assertEqual(limits['supportedSizes'], ['1K', '1.5K', '2K'])
                self.assertEqual(limits['maxPixels'], maximum)
                self.assertEqual(catalog['image.generate']['inputSchema']['properties']['references']['maxItems'], 10)
                self.assertEqual(catalog['image.edit']['inputSchema']['properties']['references']['maxItems'], 9)
                with self.assertRaises(ValueError): validate_size('4K', model)

    def test_service_catalog_uses_runtime_image_model(self):
        from fastapi.testclient import TestClient
        from agent import main
        runtime = SimpleNamespace(settings=SimpleNamespace(internal_token='offline-token'),
            executor=SimpleNamespace(image_model=SimpleNamespace(model='doubao-seedream-5-0-lite-260128')))
        with patch.object(main, '_runtime', runtime):
            client = TestClient(main.app)
            response = client.get('/v1/node-definitions', headers={'X-Internal-Token': 'offline-token'})
            client.close()
        self.assertEqual(response.status_code, 200)
        catalog = {item['type']: item for item in response.json()['definitions']}
        self.assertEqual(catalog['image.generate']['capabilities']['imageConstraints']['minPixels'], 3686400)

    def test_rejection_log_contains_only_bounded_diagnostic_fields(self):
        def reject(_request):
            return httpx.Response(400, headers={'x-tt-logid': 'safe-log-123'},
                json={'error': {'code': 'InvalidParameter.Size',
                    'message': 'PRIVATE_PROMPT must not be logged because size is invalid'}})
        with tempfile.TemporaryDirectory() as directory:
            configure_logging('info', directory)
            try:
                with self.assertRaises(ValueError):
                    self.invoke(reject, size='2048x2048', background_only=False)
            finally:
                close_logging()
            rows = [json.loads(line) for line in (Path(directory) / 'agent.log').read_text(encoding='utf-8').splitlines()]
        self.assertEqual(rows[0]['promptLength'], len('写上春日上新'))
        self.assertEqual(rows[0]['size'], '2048x2048')
        self.assertEqual(rows[0]['referenceCount'], 0)
        self.assertEqual(rows[-1]['providerRequestId'], 'safe-log-123')
        self.assertEqual(rows[-1]['providerCode'], 'InvalidParameter.Size')
        self.assertEqual(rows[-1]['param'], 'size')
        self.assertNotIn('PRIVATE_PROMPT', str(rows))

    def test_known_provider_rejections_have_specific_safe_guidance(self):
        cases = [
            (401, None, 'size', '授权'),
            (429, None, 'size', '限流'),
            (400, 'AccountOverdue', None, '余额'),
            (400, 'ModelNotOpen', None, '模型'),
            (400, 'InvalidEndpoint.ClosedEndpoint', None, '已关闭或未开通'),
            (400, 'ResponsibleAIViolation', 'prompt', '内容审核'),
            (400, 'ContentFilter', None, '内容审核'),
            (400, 'InputTextSensitiveContentDetected', None, '输入提示词'),
            (400, 'InputTextSensitiveContentDetected.Detail', None, '输入提示词'),
            (400, 'InputImageSensitiveContentDetected', None, '参考图片'),
            (400, 'OutputImageSensitiveContentDetected', None, '生成结果'),
        ]
        for status, code, param, expected in cases:
            with self.subTest(status=status, code=code):
                self.assertIn(expected, str(ImageRequestRejected(status, code, param)))

    def test_catalog_exposes_image_limits_for_canvas_form(self):
        definitions = {item['type']: item for item in list_definitions('doubao-seedream-5-0-lite-260128')}
        generate = definitions['image.generate']
        edit = definitions['image.edit']
        fields = generate['inputSchema']['properties']
        self.assertEqual(fields['count']['minimum'], 1)
        self.assertNotIn('maximum', fields['count'])
        self.assertEqual(fields['references']['maxItems'], 14)
        self.assertEqual(edit['inputSchema']['properties']['references']['maxItems'], 13)
        constraints = generate['capabilities']['imageConstraints']
        self.assertEqual(constraints['supportedSizes'], ['2K', '3K', '4K'])
        self.assertEqual(constraints['minPixels'], 3686400)
        self.assertTrue(constraints['verified'])

    def test_known_model_size_bounds_and_unknown_model_are_distinct(self):
        known = 'doubao-seedream-5-0-lite-260128'
        self.assertEqual(validate_size('1728x2304', known), '1728x2304')
        self.assertEqual(validate_size('1728x2304', 'doubao-seedream-5-0-260128'), '1728x2304')
        with self.assertRaises(ValueError): validate_size('512x512', known)
        with self.assertRaises(ValueError): validate_size('1K', known)
        self.assertEqual(validate_size('1728x2304', 'unrecognized-endpoint'), '1728x2304')


if __name__ == '__main__':
    unittest.main()

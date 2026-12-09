"""Assert the bytes sent to providers, not just model labels."""
import base64
from copy import deepcopy
from email.parser import BytesParser
from email.policy import default
from hashlib import sha256
import io
import json
import unittest

import httpx
from PIL import Image

from agent.image_model import UnknownSubmission, ImageRequestRejected
from agent.model_images import ProviderImageModel
from unittest.mock import patch
from types import SimpleNamespace


def png(color):
    out = io.BytesIO()
    Image.new('RGBA', (18, 12), color).save(out, 'PNG')
    return out.getvalue()


FIRST, SECOND, OUTPUT = png('red'), png('blue'), png('green')


def profile(flavor='openai_images'):
    return {'id': 'image', 'provider': 'gemini' if flavor.startswith('gemini_') else 'openai',
            'mode': 'direct', 'baseUrl': 'https://provider.example/v1', 'model': 'account-enabled-image',
            'apiFlavor': flavor, 'capabilitySource': 'administrator', 'gateway': {},
            'capabilities': {'generate': 'supported', 'edit': 'supported', 'references': 'supported',
                             'maxReferenceImages': 2, 'supportedSizes': ['1024x1024']}}


class ModelImagesTests(unittest.TestCase):
    def test_invalid_reference_after_a_valid_one_is_rejected_before_any_provider_request(self):
        adapter, seen = self.adapter()
        with self.assertRaises(ValueError) as caught:
            adapter.generate('Keep both', [FIRST, b'broken image'], size='1024x1024')
        self.assertEqual(getattr(caught.exception, 'submission', None), 'not_sent')
        self.assertEqual(seen, [])
        self.assertIsNone(adapter.last_receipt)

    def test_legacy_invalid_reference_never_creates_a_provider_client(self):
        from agent.image_model import ImageModel
        with patch('agent.image_model.httpx.Client', side_effect=AssertionError('Unexpected provider request')):
            with self.assertRaises(ValueError) as caught:
                ImageModel('fixture-ark-key', 'ep-enterprise-image', 'https://ark.example/api/v3').generate(
                    'Keep both', [FIRST, b'broken image'], size='2K')
        self.assertEqual(getattr(caught.exception, 'submission', None), 'not_sent')

    def test_mpo_reference_is_prepared_before_openai_request_and_receipt_matches_wire_bytes(self):
        from test_image_inputs import mpo_fixture
        original = mpo_fixture(orientation=6)
        adapter, seen = self.adapter()
        adapter.generate('Preserve the first image', [original, FIRST], size='1024x1024')
        request = seen[0]
        message = BytesParser(policy=default).parsebytes(
            b'Content-Type: ' + request.headers['content-type'].encode() + b'\r\nMIME-Version: 1.0\r\n\r\n' + request.content)
        files = [part.get_payload(decode=True) for part in message.iter_parts() if part.get_filename()]
        self.assertEqual(len(files), 2)
        with Image.open(io.BytesIO(files[0])) as prepared:
            self.assertEqual(prepared.format, 'PNG')
            self.assertEqual(prepared.size, (12, 18))
        self.assertEqual(files[1], FIRST)
        self.assertEqual(adapter.last_receipt['referenceHashes'], [sha256(data).hexdigest() for data in files])
        preparation = adapter.last_reference_preparations[0]
        self.assertEqual(preparation.source_sha256, sha256(original).hexdigest())
        self.assertEqual(preparation.raw, files[0])

    def test_legacy_mpo_reference_is_a_primary_png_with_actual_wire_hash(self):
        from agent.image_model import ImageModel
        from test_image_inputs import mpo_fixture
        original, seen = mpo_fixture(), []
        factory = httpx.Client
        def handle(request):
            seen.append(json.loads(request.content))
            return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(OUTPUT).decode()}]})
        with patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(transport=httpx.MockTransport(handle), **kw)):
            adapter = ImageModel('fixture-ark-key', 'ep-enterprise-image', 'https://ark.example/api/v3')
            adapter.generate('Keep primary', [original], size='2K')
        uri = seen[0]['image'][0]
        self.assertTrue(uri.startswith('data:image/png;base64,'))
        wire = base64.b64decode(uri.split(',', 1)[1])
        self.assertEqual(adapter.last_receipt['referenceHashes'], [sha256(wire).hexdigest()])
        self.assertEqual(adapter.last_reference_preparations[0].source_sha256, sha256(original).hexdigest())

    def test_reference_dimensions_obey_declared_pixel_limit_before_submission(self):
        data=profile();data['capabilities']['maxPixels']=200
        adapter,seen=self.adapter(data)
        with self.assertRaises(ValueError):adapter.generate('Reference this',[FIRST],size='1024x1024')
        self.assertEqual(seen,[])

    def test_legacy_omitted_size_keeps_original_pixel_default(self):
        data=profile('ark_images');data.update(provider='volcengine',model='doubao-seedream-4-5-test',capabilitySource='legacy_configuration')
        data['capabilities']['supportedSizes']=['2K','4K']
        adapter,_=self.adapter(data)
        self.assertEqual(adapter.validate('Keep legacy framing',[],None),'1728x2304')

    def test_ark_delegate_failure_keeps_request_id_and_outer_gateway_boundary(self):
        for fails in (False,True):
            data=profile('ark_images');data.update(provider='openai_compatible',mode='gateway',gateway={'singleSubmission':True})
            adapter,_=self.adapter(data)
            def generate(*a,**k):
                if fails:raise UnknownSubmission('accepted')
                return OUTPUT
            delegate=SimpleNamespace(generate=generate,last_receipt={'requestedProvider':'volcengine','providerRequestId':'known-ark-request','evidenceBoundary':'provider_request','submission':'unknown' if fails else 'sent'})
            with self.subTest(fails=fails),patch('agent.model_images.ImageModel',return_value=delegate):
                if fails:
                    with self.assertRaises(UnknownSubmission):adapter.generate('A shape',[],size='1024x1024')
                else:adapter.generate('A shape',[],size='1024x1024')
                self.assertEqual(adapter.last_receipt['providerRequestId'],'known-ark-request')
                self.assertEqual(adapter.last_receipt['evidenceBoundary'],'gateway_request')
                self.assertEqual(adapter.last_receipt['requestedProvider'],'openai_compatible')

    def test_static_and_resolved_edit_preflight_use_edit_profile_not_ark_generator(self):
        from agent.v2 import V2Executor,validate_executable_graph
        from test_v2 import node
        for size in ('1024x1024','auto'):
            data=profile();data['capabilities']['supportedSizes']=['1024x1024','auto']
            adapter,_=self.adapter(data,operation='edit')
            router=SimpleNamespace(model='doubao-seedream-4-5-test',for_operation=lambda kind:adapter)
            target=node('edit','image.edit',{'image':{'type':'constant','content':{'assetId':'source'}},'prompt':{'type':'constant','content':'Change color'}},{'size':size,'preserveReference':True})
            with self.subTest(size=size):
                validate_executable_graph({'schemaVersion':2,'nodes':[target],'edges':[]},image_model_name=router)
                V2Executor(SimpleNamespace(),image_model=router)._preflight_paid(target,target['data']['config'],{'image':{'assetId':'source'},'prompt':'Change color'}, {'source':{'mimeType':'image/png'}})
    def adapter(self, data=None, response=None, **kwargs):
        seen = []
        def handle(request):
            seen.append(request)
            if callable(response):
                return response(request)
            return httpx.Response(200, json=response or {'data': [{'b64_json': base64.b64encode(OUTPUT).decode()}]},
                                  headers={'x-request-id': 'req-local-image'})
        return ProviderImageModel(data or profile(), 'fixture-provider-key', transport=httpx.MockTransport(handle), **kwargs), seen

    def test_openai_generation_uses_supported_json_without_ark_options(self):
        adapter, seen = self.adapter()
        self.assertEqual(adapter.generate('A plain object', [], size='1024x1024', background_only=False), OUTPUT)
        self.assertEqual(len(seen), 1)
        request = seen[0]
        self.assertEqual(request.url.path, '/v1/images/generations')
        body = json.loads(request.content)
        self.assertEqual(body, {'model': 'account-enabled-image', 'prompt': 'A plain object',
                                'size': '1024x1024', 'n': 1, 'output_format': 'png'})
        self.assertEqual(request.headers['authorization'], 'Bearer fixture-provider-key')
        self.assertEqual(adapter.last_receipt['providerRequestId'], 'req-local-image')

    def test_openai_reference_generation_sends_original_files_in_explicit_order(self):
        adapter, seen = self.adapter()
        adapter.generate('Combine both', [SECOND, FIRST], size='1024x1024', background_only=False)
        request = seen[0]
        self.assertEqual(request.url.path, '/v1/images/edits')
        message = BytesParser(policy=default).parsebytes(
            b'Content-Type: ' + request.headers['content-type'].encode() + b'\r\nMIME-Version: 1.0\r\n\r\n' + request.content)
        files = [part.get_payload(decode=True) for part in message.iter_parts() if part.get_filename()]
        self.assertEqual(files, [SECOND, FIRST])
        receipt = adapter.last_receipt
        self.assertEqual(receipt['referenceHashes'], [sha256(SECOND).hexdigest(), sha256(FIRST).hexdigest()])
        self.assertEqual(receipt['evidenceBoundary'], 'provider_request')
        self.assertIn('Combine both', receipt['effectivePrompt'])
        self.assertNotIn('fixture-provider-key', json.dumps(receipt))

    def test_gemini_parts_preserve_original_inputs_and_do_not_send_bearer_key(self):
        data = profile('gemini_generate_content')
        data['baseUrl'] = 'https://gemini.example/v1beta'
        response = {'modelVersion': 'provider-reported-image', 'candidates': [{'content': {'parts': [
            {'text': 'Generated result'}, {'inlineData': {'mimeType': 'image/png', 'data': base64.b64encode(OUTPUT).decode()}}]}}]}
        adapter, seen = self.adapter(data, response)
        self.assertEqual(adapter.generate('Merge originals', [FIRST, SECOND], size='1024x1024'), OUTPUT)
        request = seen[0]
        self.assertEqual(request.url.path, '/v1beta/models/account-enabled-image:generateContent')
        self.assertEqual(request.headers['x-goog-api-key'], 'fixture-provider-key')
        self.assertNotIn('authorization', request.headers)
        self.assertNotIn('key=', str(request.url))
        parts = json.loads(request.content)['contents'][0]['parts']
        self.assertEqual([base64.b64decode(p['inlineData']['data']) for p in parts if 'inlineData' in p], [FIRST, SECOND])
        self.assertEqual(adapter.last_receipt['reportedModel'], 'provider-reported-image')

    def test_preflight_rejects_size_excess_references_and_undeclared_capability_without_submission(self):
        for modify, refs, size in [
            (lambda p: None, [FIRST] * 3, '1024x1024'),
            (lambda p: None, [], '2K'),
            (lambda p: p['capabilities'].update(references='unknown'), [FIRST], '1024x1024'),
        ]:
            data = profile()
            modify(data)
            adapter, seen = self.adapter(data)
            with self.subTest(size=size, refs=len(refs)), self.assertRaises(ValueError):
                adapter.generate('Required image', refs, size=size)
            self.assertEqual(seen, [])

    def test_gemini_interactions_uses_stateless_current_api_and_inline_reference_bytes(self):
        data = profile('gemini_interactions')
        data['baseUrl'] = 'https://gemini.example/v1beta'
        adapter, seen = self.adapter(data, {'id': 'interaction-local', 'status': 'completed',
            'model': 'reported-native-image', 'output_image': {'type': 'image', 'mime_type': 'image/png',
            'data': base64.b64encode(OUTPUT).decode()}})
        self.assertEqual(adapter.generate('Native edit', [SECOND], size='1024x1024'), OUTPUT)
        request = seen[0]
        self.assertEqual(request.url.path, '/v1beta/interactions')
        self.assertEqual(request.headers['Api-Revision'], '2026-05-20')
        body = json.loads(request.content)
        self.assertIs(body['store'], False)
        self.assertEqual(base64.b64decode(body['input'][1]['data']), SECOND)
        self.assertEqual(body['response_format'], {'type': 'image', 'image_size': '1K', 'aspect_ratio': '1:1'})

    def test_unknown_submissions_never_retry_or_switch_endpoints(self):
        for response in (
            lambda r: httpx.Response(503, json={'error': 'temporary'}),
            lambda r: httpx.Response(200, json={'data': []}),
            lambda r: httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(b'broken').decode()}]}),
            lambda r: (_ for _ in ()).throw(httpx.ReadTimeout('lost after submission')),
        ):
            adapter, seen = self.adapter(response=response)
            with self.subTest(response=response), self.assertRaises(UnknownSubmission):
                adapter.generate('Image', [FIRST], size='1024x1024')
            self.assertEqual(len(seen), 1)
            self.assertEqual(adapter.last_receipt['submission'], 'unknown')

    def test_definite_rejection_is_distinct_from_unknown_and_does_not_echo_provider_secrets(self):
        adapter, seen = self.adapter(response=lambda r: httpx.Response(401, json={'error': {
            'code': 'invalid_api_key', 'message': 'fixture-provider-key secret request details'}}))
        with self.assertRaises(ImageRequestRejected) as caught:
            adapter.generate('Image', [], size='1024x1024')
        self.assertEqual(len(seen), 1)
        self.assertNotIn('fixture-provider-key', str(caught.exception))

    def test_gateway_receipt_stops_at_gateway_boundary_and_requires_single_submission_declaration(self):
        data = profile()
        data.update(mode='gateway', provider='openai_compatible')
        adapter, seen = self.adapter(data)
        with self.assertRaises(ValueError):
            adapter.generate('Image', [], size='1024x1024')
        self.assertEqual(seen, [])
        data['gateway'] = {'type': 'bifrost', 'version': '2.8.0', 'singleSubmission': True}
        adapter, seen = self.adapter(data)
        adapter.generate('Image', [], size='1024x1024')
        self.assertEqual(adapter.last_receipt['evidenceBoundary'], 'gateway_request')
        self.assertIsNone(adapter.last_receipt.get('reportedProvider'))

    def test_single_image_edit_uses_edit_capability_and_requires_a_base_image(self):
        adapter, seen = self.adapter(operation='edit')
        with self.assertRaises(ValueError):
            adapter.generate('Modify it', [], size='1024x1024')
        self.assertEqual(seen, [])
        adapter.generate('Modify it', [FIRST], size='1024x1024')
        self.assertEqual(seen[0].url.path, '/v1/images/edits')

    def test_v2_saved_asset_and_node_record_include_actual_model_receipt(self):
        from agent.v2 import V2Executor
        adapter, seen = self.adapter()
        uploads, records = [], []
        def upload(_task, raw, metadata):
            uploads.append(metadata)
            return {'id': 'generated-output', **metadata}
        api = SimpleNamespace(asset=lambda *args: FIRST, upload=upload,
            save_node_run=lambda *args: records.append(args[-1]))
        executor = V2Executor(api, image_model=adapter)
        record = {'id': 'nr', 'startedAt': '2026-12-04T00:00:00Z'}
        executor._execute_builtin({'id': 'result', 'type': 'image.generate'},
            {'size': '1024x1024', 'count': 1}, {'prompt': 'Use source', 'references': [{'assetId': 'source'}]},
            'task', {'source': {'id': 'source', 'taskId': 'task', 'kind': 'source',
                'mimeType': 'image/png', 'version': 3,
                'metadata': {'storage': {'sha256': sha256(FIRST).hexdigest()}}}},
            record, {'id': 'run', 'taskId': 'task'})
        self.assertEqual(uploads[0]['metadata']['modelReceipt']['requestedModel'], 'account-enabled-image')
        self.assertEqual(records[-1]['modelReceipt']['referenceHashes'], [sha256(FIRST).hexdigest()])

    def test_legacy_adapter_also_records_the_actual_request_and_provider_id(self):
        from agent.image_model import ImageModel
        factory = httpx.Client
        def handle(request):
            return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(OUTPUT).decode()}]},
                                  headers={'x-tt-logid': 'ark-request-local'})
        with patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(transport=httpx.MockTransport(handle), **kw)):
            adapter = ImageModel('fixture-ark-key', 'ep-enterprise-image', 'https://ark.example/api/v3')
            adapter.generate('Use original', [FIRST], size='2K')
        self.assertEqual(adapter.last_receipt['providerRequestId'], 'ark-request-local')
        self.assertEqual(adapter.last_receipt['referenceHashes'], [sha256(FIRST).hexdigest()])

    def test_node_catalog_exposes_selected_profile_limits_instead_of_ark_defaults(self):
        from agent.node_definitions import list_definitions
        definitions = {d['type']: d for d in list_definitions(profile_constraints={
            'image.generate': {'supportedSizes': ['1024x1024'], 'maxReferenceImages': 2, 'verified': False},
            'image.edit': {'supportedSizes': ['2048x2048'], 'maxReferenceImages': 1, 'verified': False}})}
        self.assertEqual(definitions['image.generate']['inputSchema']['properties']['references']['maxItems'], 2)
        self.assertEqual(definitions['image.edit']['inputSchema']['properties']['references']['maxItems'], 0)
        self.assertEqual(definitions['image.edit']['capabilities']['imageConstraints']['supportedSizes'], ['2048x2048'])

    def test_v2_preflight_checks_provider_limits_without_reading_files_or_submitting(self):
        from agent.v2 import V2Executor
        adapter, seen = self.adapter()
        assets = {str(i): {'id': str(i), 'mimeType': 'image/png'} for i in range(3)}
        with self.assertRaises(ValueError):
            V2Executor(SimpleNamespace(), image_model=adapter)._preflight_paid({'type': 'image.generate'},
                {'size': '1024x1024', 'count': 1}, {'prompt': 'Combine',
                'references': [{'assetId': str(i)} for i in range(3)]}, assets)
        self.assertEqual(seen, [])

    def test_provider_metadata_cannot_echo_a_key_into_receipts_or_rejection(self):
        secret = 'fixture-provider-key'
        adapter, _ = self.adapter(response=lambda r: httpx.Response(200,
            headers={'x-request-id': secret}, json={'model': secret,
            'data': [{'b64_json': base64.b64encode(OUTPUT).decode()}]}))
        adapter.generate('Image', [], size='1024x1024')
        self.assertNotIn(secret, json.dumps(adapter.last_receipt))
        adapter, _ = self.adapter(response=lambda r: httpx.Response(401,
            headers={'x-request-id': secret}, json={'error': {'code': secret}}))
        with self.assertRaises(ImageRequestRejected) as caught:
            adapter.generate('Image', [], size='1024x1024')
        self.assertNotIn(secret, str(caught.exception))


if __name__ == '__main__':
    unittest.main()

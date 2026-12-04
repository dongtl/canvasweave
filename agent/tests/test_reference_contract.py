import base64
import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from PIL import Image

from agent.executor import Executor
from agent.image_model import ImageModel
from agent.node_definitions import list_definitions
from agent.v2 import V2Executor


class ReferenceContractTests(unittest.TestCase):
    def test_legacy_edit_passes_all_selected_images_and_base_once_without_unselected_assets(self):
        selected = [f'selected-{i}' for i in [4, 1, 5, 0, 3, 2]]
        asset_ids = ['base', *[f'selected-{i}' for i in range(6)], 'unselected']
        content = {}
        for index, asset_id in enumerate(asset_ids):
            buffer = io.BytesIO()
            Image.new('RGB', (24, 24), (index * 30, 0, 0)).save(buffer, format='PNG')
            content[asset_id] = buffer.getvalue()
        assets = [{'id': key, 'kind': 'source', 'mimeType': 'image/png'} for key in asset_ids]
        reads, requests, uploads = [], [], []
        def asset(_task_id, asset_id):
            reads.append(asset_id)
            return content[asset_id]
        def upload(_task_id, raw, metadata):
            uploads.append((raw, metadata))
            return {**metadata, 'id': f'output-{len(uploads)}'}
        business = SimpleNamespace(asset=asset, upload=upload,
            claim_image_submission=lambda *args: True, update_node=lambda *args: None)
        node = {'id': 'edit', 'type': 'image', 'data': {
            'strategy': 'edit', 'baseAssetId': 'base', 'sourceIds': ['base', *selected],
            'prompt': 'Use the selected references', 'title': 'Title', 'caption': 'Caption'}}
        factory = httpx.Client
        def handle(request):
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(content['base']).decode()}]})
        with patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(transport=httpx.MockTransport(handle), **kw)), \
                patch('agent.executor.layout_card', side_effect=lambda raw, _title, _caption: raw):
            model = ImageModel('offline', 'doubao-seedream-5-0-260128', 'https://offline.invalid')
            Executor(business, model)._image('task', node, {'assets': assets}, None)
        self.assertEqual(len(requests), 1)
        references = [base64.b64decode(value.split(',', 1)[1]) for value in requests[0]['image']]
        self.assertEqual(len(references), 7)
        self.assertEqual(references, [content['base'], *[content[key] for key in selected]])
        self.assertEqual(reads.count('base'), 1)
        self.assertNotIn('unselected', reads)
        self.assertNotIn(content['unselected'], references)
        self.assertEqual([metadata['kind'] for _, metadata in uploads], ['generated', 'layout'])
        self.assertEqual(uploads[0][1]['metadata']['modelReceipt']['referenceCount'], 7)

    def test_preservation_without_source_fails_before_paid_call(self):
        executor = V2Executor(SimpleNamespace(), image_model=SimpleNamespace(model='doubao-seedream-5-0-260128'))
        with self.assertRaisesRegex(ValueError, '参考图'):
            executor._preflight_paid({'type': 'image.generate'},
                {'size': '2K', 'count': 1, 'preserveReference': True}, {'prompt': '客户真实场景'}, {})

    def test_known_model_accepts_more_than_four_selected_refs_without_truncation(self):
        b = io.BytesIO(); Image.new('RGB', (2200, 256), 'red').save(b, format='PNG')
        raw = b.getvalue(); requests = []
        factory = httpx.Client
        def handle(request):
            body = json.loads(request.content); requests.append(body)
            return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(raw).decode()}]})
        with patch('agent.image_model.httpx.Client', side_effect=lambda **kw: factory(transport=httpx.MockTransport(handle), **kw)):
            ImageModel('offline', 'doubao-seedream-5-0-260128', 'https://offline.invalid').generate(
                '按顺序使用已选择的六张图', [raw] * 6, size='2K', background_only=False)
        self.assertEqual(len(requests[0]['image']), 6)
        self.assertEqual(base64.b64decode(requests[0]['image'][0].split(',')[1]), raw)

    def test_catalog_uses_model_limit_not_universal_four(self):
        known = {d['type']: d for d in list_definitions('doubao-seedream-5-0-260128')}
        self.assertEqual(known['image.generate']['inputSchema']['properties']['references']['maxItems'], 14)
        self.assertEqual(known['image.edit']['inputSchema']['properties']['references']['maxItems'], 13)
        unknown = {d['type']: d for d in list_definitions('ep-private')}
        self.assertNotIn('maxItems', unknown['image.generate']['inputSchema']['properties']['references'])

    def test_oversize_diagnostic_does_not_tell_agent_to_drop_all_references(self):
        executor = V2Executor(SimpleNamespace(), image_model=SimpleNamespace(model='doubao-seedream-5-0-260128'))
        assets = {str(i): {'id': str(i), 'mimeType': 'image/png'} for i in range(57)}
        with self.assertRaisesRegex(ValueError, '57.*14.*选'):
            executor._preflight_paid({'type': 'image.generate'}, {'size': '2K', 'preserveReference': True},
                {'prompt': '客户真实场景', 'references': [{'assetId': i} for i in assets]}, assets)

    def test_text_model_does_not_inherit_image_model_reference_limit(self):
        executor = V2Executor(SimpleNamespace(), model=object())
        assets = {str(i): {'id': str(i), 'mimeType': 'image/png'} for i in range(6)}
        executor._preflight_paid({'type': 'llm'}, {'modelId': 'default'},
            {'prompt': '分析选中的图', 'images': [{'assetId': i} for i in assets]}, assets)


if __name__ == '__main__': unittest.main()

import hashlib
import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

from agent.extract import ExtractedImage, Extraction
from agent.v2 import V2Executor
from agent.workspace_tools import build_workspace_tools


DOC_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'


class DocumentImageBindingTests(unittest.TestCase):
    def setUp(self):
        out = io.BytesIO()
        Image.new('RGB', (100, 60), 'red').save(out, 'PNG')
        self.raw = out.getvalue()
        self.document = b'test document bytes'
        self.extraction = Extraction([], [ExtractedImage(self.raw, 7, 'paragraph', 'image1.png')])
        self.assets = [{'id': 'doc', 'taskId': 'task', 'filename': 'source.docx', 'mimeType': DOC_MIME}]
        self.api = SimpleNamespace(snapshot=lambda _: {'assets': self.assets}, asset=lambda *_: self.document)

    def view(self):
        tools = {t.name: t for t in build_workspace_tools(self.api, 'task', 'run', lambda _: None, lambda: None)}
        with patch('agent.workspace_tools.extract_document', return_value=self.extraction):
            return tools['view_workspace_image'].invoke({'type': 'tool_call', 'id': 'view',
                'name': 'view_workspace_image', 'args': {'asset_id': 'doc', 'document_image_index': 0}})

    def test_embedded_preview_does_not_misrepresent_document_as_bindable_image(self):
        record = self.view().artifact
        self.assertEqual(record['imageBinding']['status'], 'needs_extraction')
        self.assertEqual(record['imageBinding']['references'], [])
        self.assertIn('document.extract', record['imageBinding']['nextStep'])
        self.assertEqual(record['imageSha256'], hashlib.sha256(self.raw).hexdigest())

    def test_preview_points_to_matching_extracted_asset_not_parent_document(self):
        self.assets.append({'id': 'image', 'taskId': 'task', 'sourceId': 'doc', 'mimeType': 'image/png',
            'metadata': {'storage': {'sha256': hashlib.sha256(self.raw).hexdigest()}}})
        record = self.view().artifact
        self.assertEqual(record['imageBinding']['status'], 'ready')
        self.assertEqual(record['imageBinding']['references'][0]['assetId'], 'image')

    def test_generation_rejects_document_even_if_tool_labels_it_image_jpeg(self):
        executor = V2Executor(self.api, image_model=SimpleNamespace(model='doubao-seedream-5-0-260128'))
        with self.assertRaisesRegex(ValueError, '文档|不是图片'):
            executor._preflight_paid({'type': 'image.generate'}, {'size': '2K', 'preserveReference': True},
                {'prompt': 'reference the actual scene', 'references': [{'assetId': 'doc', 'mimeType': 'image/jpeg'}]},
                {'doc': self.assets[0]})

    def test_stored_bytes_hash_takes_priority_over_declared_extraction_hash(self):
        self.assets.append({'id': 'wrong-image', 'taskId': 'task', 'sourceId': 'doc', 'mimeType': 'image/png',
            'metadata': {'imageSha256': hashlib.sha256(self.raw).hexdigest(),
                         'storage': {'sha256': hashlib.sha256(b'different image').hexdigest()}}})
        self.assertEqual(self.view().artifact['imageBinding']['status'], 'needs_extraction')

    def test_extraction_records_preview_index_and_original_image_hash(self):
        uploaded = []
        def upload(_, raw, metadata):
            uploaded.append(metadata)
            return {**metadata, 'id': 'saved'}
        self.api.upload = upload
        with patch('agent.v2.extract_document', return_value=self.extraction):
            V2Executor(self.api)._execute_builtin({'type': 'document.extract', 'id': 'extract'}, {},
                {'files': [{'assetId': 'doc'}]}, 'task', {'doc': self.assets[0]}, {}, {})
        metadata = uploaded[0]['metadata']
        self.assertEqual(metadata['documentImageIndex'], 0)
        self.assertEqual(metadata['imageSha256'], hashlib.sha256(self.raw).hexdigest())
        self.assertEqual(metadata['sourceDocumentHash'], hashlib.sha256(self.document).hexdigest())


if __name__ == '__main__': unittest.main()

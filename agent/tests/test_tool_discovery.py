import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import httpx

from agent.canvas_tools import build_canvas_tools, _api_edit_detail
from agent.extract import Extraction
from agent.workspace_tools import build_workspace_tools


class ToolDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.assets = [
            {'id': 'doc', 'taskId': 'task', 'kind': 'source', 'filename': 'source.docx', 'mimeType': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
            {'id': 'original', 'taskId': 'task', 'kind': 'source', 'filename': 'original.png', 'mimeType': 'image/png'},
            {'id': 'pic', 'taskId': 'task', 'kind': 'extracted', 'sourceId': 'doc', 'filename': 'pic.jpg', 'mimeType': 'image/jpeg'},
            {'id': 'layout', 'taskId': 'task', 'kind': 'layout', 'filename': 'poster.png', 'mimeType': 'image/png'},
        ]
        self.api = SimpleNamespace(snapshot=lambda _: {'assets': self.assets}, asset=lambda *_: b'doc')
        self.tools = {t.name: t for t in build_workspace_tools(self.api, 'task', 'run', lambda _: None, lambda: None)}

    def test_image_discovery_includes_uploaded_extracted_and_layout_images(self):
        result = json.loads(self.tools['list_workspace_files'].invoke({'kind': 'image'}))
        self.assertEqual([a['id'] for a in result['items']], ['original', 'pic', 'layout'])
        selected = json.loads(self.tools['list_workspace_files'].invoke({'kind': 'image', 'source_id': 'doc'}))
        self.assertEqual([a['id'] for a in selected['items']], ['pic'])

    def test_search_uses_same_media_filter_and_unknown_kind_is_not_false_empty(self):
        result = json.loads(self.tools['search_workspace'].invoke({'kind': 'image', 'query': 'pic'}))
        self.assertEqual(result['items'][0]['id'], 'pic')
        invalid = self.tools['list_workspace_files'].invoke({'kind': 'imagess'})
        self.assertIn('Invalid', invalid)

    def test_empty_word_paragraphs_do_not_consume_reading_page(self):
        extraction = Extraction([{'index': n, 'text': '' if n < 20 else f'fact {n}'} for n in range(25)])
        with patch('agent.workspace_tools.extract_document', return_value=extraction):
            result = json.loads(self.tools['read_workspace_document'].invoke({'asset_id': 'doc', 'limit': 3}))
        self.assertEqual([b['index'] for b in result['items']], [20, 21, 22])
        self.assertEqual(result['nextOffset'], 3)
        self.assertEqual(result['total'], 5)
        self.assertEqual(result['totalSourceBlocks'], 25)

    def test_node_search_accepts_natural_word_spacing_and_dotted_type(self):
        tools = {t.name: t for t in build_canvas_tools(self.api, 'task', 'run', lambda _: None, lambda: None)}
        for query in ['image generate', ' IMAGE.GENERATE ']:
            result = json.loads(tools['list_node_definitions'].invoke({'query': query}))
            self.assertIn('image.generate', [n['type'] for n in result['definitions']])
        page = json.loads(tools['list_node_definitions'].invoke({'limit': 1}))
        self.assertEqual(page['nextOffset'], 1)
        multiple = json.loads(tools['list_node_definitions'].invoke({'query': 'image generate layout'}))
        self.assertIn('image.generate', [n['type'] for n in multiple['suggestedTypes']])
        self.assertIn('image.layout', [n['type'] for n in multiple['suggestedTypes']])
        self.assertIsNone(json.loads(tools['list_node_definitions'].invoke({'limit': 100}))['nextOffset'])

    def test_removed_dependency_feedback_explains_repair_without_reflecting_payloads(self):
        def detail(message):
            response = httpx.Response(400, json={'error': {'code': 'INVALID_INPUT', 'message': message}}, request=httpx.Request('POST', 'http://api/commands'))
            return _api_edit_detail(httpx.HTTPStatusError('rejected', request=response.request, response=response))
        self.assertIn('set_edges', detail('Input reference must name an upstream ancestor'))
        self.assertIn('保留', detail('Input reference must name an upstream ancestor'))
        self.assertNotIn('secret-payload', detail('secret-payload'))


if __name__ == '__main__': unittest.main()

import json
import unittest
from types import SimpleNamespace

import httpx

from agent.business import BusinessAPI
from agent.prompt_tools import build_prompt_tools
from agent.tool_schemas import Node


class PromptResourceTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.events = []
        self.record = {'key': 'collection-0001', 'name': '产品加光效', 'category': '光影氛围与调色',
                       'tags': ['产品', '光效'], 'contentHash': 'abc', 'sourceOrder': 1,
                       'content': '原文不截断。' * 10000}
        def catalogue(query='', category=''):
            self.calls.append(('list', query, category))
            # A future API regression must not put body text into the model's catalogue.
            return {'items': [dict(self.record)], 'total': 1,
                    'categories': [{'name': self.record['category'], 'count': 1}]}
        def detail(key):
            self.calls.append(('read', key))
            return dict(self.record)
        self.api = SimpleNamespace(prompt_resources=catalogue, prompt_resource=detail)
        self.tools = {t.name: t for t in build_prompt_tools(self.api, self.events.append, lambda: None)}

    def test_function_catalogue_contains_keys_but_never_prompt_bodies(self):
        result = json.loads(self.tools['list_prompt_resources'].invoke({'query': '光效', 'category': '光影氛围与调色'}))
        self.assertEqual(self.calls, [('list', '光效', '光影氛围与调色')])
        self.assertEqual(result['items'][0]['key'], self.record['key'])
        self.assertEqual(result['items'][0]['tags'], ['产品', '光效'])
        self.assertNotIn('content', result['items'][0])
        self.assertNotIn('原文不截断', json.dumps(result, ensure_ascii=False))
        self.assertEqual(self.events, [])

    def test_selected_key_reads_complete_original_only_and_emits_identity(self):
        result = json.loads(self.tools['read_prompt_resource'].invoke({'key': self.record['key']}))
        self.assertEqual(result['content'], self.record['content'])
        self.assertEqual(self.calls, [('read', self.record['key'])])
        self.assertEqual(self.events[0]['toolName'], 'prompt.read')
        self.assertIn(self.record['key'], self.events[0]['text'])
        self.assertNotIn('原文不截断', json.dumps(self.events, ensure_ascii=False))

    def test_empty_key_is_recoverable_and_unknown_resource_does_not_echo_body(self):
        self.assertIn('key', self.tools['read_prompt_resource'].invoke({'key': ''}))
        self.assertEqual(self.calls, [])
        def missing(_):
            request = httpx.Request('GET', 'http://api/api/resources/prompts/missing')
            response = httpx.Response(404, text='PRIVATE BODY', request=request)
            raise httpx.HTTPStatusError('PRIVATE BODY', request=request, response=response)
        self.api.prompt_resource = missing
        message = self.tools['read_prompt_resource'].invoke({'key': 'missing'})
        self.assertIn('目录', message)
        self.assertNotIn('PRIVATE BODY', message)

    def test_client_encodes_queries_and_individual_keys(self):
        requests = []
        def handle(request):
            requests.append(request)
            return httpx.Response(200, json={'items': []})
        api = BusinessAPI('http://api', 'test-token', transport=httpx.MockTransport(handle))
        try:
            api.prompt_resources('光效 & 产品', '产品精修与材质')
            api.prompt_resource('a/b?x=1')
        finally:
            api.client.close()
        self.assertEqual(requests[0].url.params['query'], '光效 & 产品')
        self.assertEqual(requests[0].url.params['category'], '产品精修与材质')
        self.assertEqual(requests[1].url.raw_path, b'/api/resources/prompts/a%2Fb%3Fx%3D1')

    def test_prompt_node_can_retain_selected_resource_identity(self):
        node = Node.model_validate({'id': 'prompt', 'type': 'text.template',
            'position': {'x': 0, 'y': 0}, 'data': {'label': self.record['name'],
            'config': {'template': self.record['content']},
            'promptResource': {k: self.record[k] for k in ['key', 'name', 'contentHash']}}})
        self.assertEqual(node.model_dump()['data']['promptResource']['key'], self.record['key'])


if __name__ == '__main__':
    unittest.main()

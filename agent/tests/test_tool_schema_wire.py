"""Offline coverage for provider-facing acceptance schemas and local validation."""
import json
import unittest
from unittest.mock import Mock

import httpx
from deepagents import create_deep_agent
from langchain_openai import ChatOpenAI

from agent.business import BusinessAPI
from agent.team_tools import build_team_tools


def _goal_update_tool(api=None):
    tools = build_team_tools(api, 'task', 'run', None, lambda _: None, lambda: None)
    return next(tool for tool in tools if tool.name == 'update_task_goal')


def _acceptance(item_description, structural_description, visual_description):
    return {
        'schemaVersion': 1, 'revision': 1, 'sourceMessageIds': ['m1'], 'bindings': [],
        'items': [{
            'id': 'item', 'description': item_description, 'role': 'final', 'mediaType': 'image',
            'expectedCount': 1, 'production': 'independent',
            'checks': [
                {'id': 'count', 'description': structural_description, 'kind': 'structural', 'rule': 'count'},
                {'id': 'color', 'description': visual_description, 'kind': 'visual'},
            ],
        }],
    }


class ToolSchemaWireTests(unittest.TestCase):
    def test_description_fields_are_plain_strings_on_the_model_request(self):
        requests = []

        def chat_completion(request):
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={
                'id': 'synthetic-reply', 'object': 'chat.completion', 'created': 1, 'model': 'gpt-4o-mini',
                'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'Ready.'},
                             'finish_reason': 'stop'}],
                'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2},
            })

        with httpx.Client(transport=httpx.MockTransport(chat_completion), trust_env=False) as client:
            model = ChatOpenAI(model='gpt-4o-mini', api_key='synthetic-key', base_url='https://model.invalid/v1',
                               http_client=client, max_retries=0, use_responses_api=False)
            graph = create_deep_agent(model=model, tools=[_goal_update_tool()])
            graph.invoke({'messages': [{'role': 'user', 'content': 'Reply with Ready.'}]})

        request, = requests
        tool = next(tool['function'] for tool in request['tools']
                    if tool['function']['name'] == 'update_task_goal')
        acceptance = next(option for option in tool['parameters']['properties']['acceptance']['anyOf']
                          if option['type'] == 'object')
        item = acceptance['properties']['items']['items']['properties']
        checks = {check['properties']['kind']['const']: check['properties']
                  for check in item['checks']['items']['oneOf']}
        self.assertEqual(set(checks), {'structural', 'visual'})
        for location, fields in [('item', item), *checks.items()]:
            with self.subTest(location=location):
                description = fields['description']
                self.assertEqual(description['type'], 'string')
                self.assertNotIn('pattern', description)
                self.assertTrue(description.get('description'))
                self.assertEqual(fields['id']['pattern'], '^[A-Za-z0-9][A-Za-z0-9_.:-]*$')
        self.assertEqual(item['mediaType']['pattern'], '^[A-Za-z0-9][A-Za-z0-9_.:-]*$')

    def test_local_validation_rejects_ecmascript_blanks_before_submitting(self):
        api = Mock()
        update = _goal_update_tool(api)
        blanks = ('\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007'
                  '\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
        for value in ('', blanks, *blanks, 42):
            with self.subTest(value=value):
                feedback = json.loads(update.invoke({'acceptance': _acceptance(value, value, value)}))
                problem = feedback['problem']
                self.assertEqual((problem['code'], problem['submission']), ('INVALID_ACCEPTANCE', 'not_sent'))
                self.assertEqual([(issue['path'], issue['code']) for issue in problem['details']['fieldErrors']], [
                    ('acceptance.items[0].description', 'nonempty_text_required'),
                    ('acceptance.items[0].checks[0].description', 'nonempty_text_required'),
                    ('acceptance.items[0].checks[1].description', 'nonempty_text_required'),
                ])
        api.update_goal.assert_not_called()

    def test_unpaired_surrogates_are_rejected_before_encoding_the_api_request(self):
        receive = Mock(return_value=httpx.Response(200, json={}))
        api = BusinessAPI('https://business.invalid', 'synthetic-token', transport=httpx.MockTransport(receive))
        acceptance = _acceptance('\ud800', 'a\udc00', '\ud800a')
        with api.client:
            feedback = json.loads(_goal_update_tool(api).invoke({'acceptance': acceptance}))

        problem = feedback['problem']
        self.assertEqual((problem['code'], problem['submission']), ('INVALID_ACCEPTANCE', 'not_sent'))
        self.assertEqual([(issue['path'], issue['code']) for issue in problem['details']['fieldErrors']], [
            ('acceptance.items[0].description', 'nonempty_text_required'),
            ('acceptance.items[0].checks[0].description', 'nonempty_text_required'),
            ('acceptance.items[0].checks[1].description', 'nonempty_text_required'),
        ])
        receive.assert_not_called()

    def test_valid_unicode_descriptions_reach_the_api_verbatim(self):
        api = Mock()
        api.update_goal.side_effect = lambda task, payload: payload
        acceptance = _acceptance(' 叶子 🌿\ufeff', '\u0085', '\u3000绿\n')
        result = json.loads(_goal_update_tool(api).invoke({'acceptance': acceptance}))
        self.assertEqual(result['acceptance'], acceptance)

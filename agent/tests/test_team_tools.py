"""Offline contracts for durable delegation and execution-result observation."""
import json
import unittest
from unittest.mock import Mock
import httpx
from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException

from agent.team_tools import build_team_tools, observation_context, result_references


class API:
    def __init__(self): self.requests = []
    def workspace(self, task_id):
        return {'goal': {'id': 'goal', 'status': 'active'}, 'agentTasks': [], 'entries': []}
    def delegate(self, task_id, payload):
        self.requests.append(payload)
        return {'agentTask': {'id': 'worker', 'role': payload['role']}, 'run': {'id': 'child'}}


class Catalog:
    def snapshot(self):
        return {'roles': [{'id': 'research', 'name': '资料分析', 'description': 'read sources'}]}
    def role(self, name):
        if name != 'research': raise ValueError('Unknown role')
        return {'id': name}


class TeamToolTests(unittest.TestCase):
    def test_typed_acceptance_preserves_user_text_and_both_check_kinds(self):
        api = Mock()
        api.update_goal.side_effect = lambda task, payload: payload
        tools = {item.name: item for item in build_team_tools(api, 'task', 'chat', Catalog(), lambda _: None, lambda: None)}
        requirement = '  用户原文\n第二行。  '
        acceptance = {'schemaVersion': 1, 'revision': 1, 'sourceMessageIds': ['m1'], 'items': [
            {'id': 'leaf', 'description': '叶子', 'role': 'final', 'mediaType': 'image', 'expectedCount': 1,
             'production': 'independent', 'checks': [
                 {'id': 'count', 'description': '1 张', 'kind': 'structural', 'rule': 'count'},
                 {'id': 'color', 'description': '绿色', 'kind': 'visual', 'scope': 'output'}]}],
            'bindings': [{'itemId': 'leaf', 'nodeId': 'node', 'output': 'images', 'indexes': [0]}]}
        result = json.loads(tools['update_task_goal'].invoke({'requirement': requirement, 'acceptance': acceptance}))
        self.assertEqual(result['requirement'], requirement)
        self.assertEqual(result['acceptance'], acceptance)
        acceptance['items'][0]['checks'][0].pop('rule')
        self.assertIn('参数格式', tools['update_task_goal'].invoke({'acceptance': acceptance}))
        self.assertEqual(api.update_goal.call_count, 1)

    def test_immutable_requirement_rejection_has_fixed_tool_feedback(self):
        api = Mock()
        request = httpx.Request('POST', 'http://business/internal/tasks/task/goal')
        response = httpx.Response(409, request=request, json={'error': {'code': 'GOAL_REQUIREMENT_IMMUTABLE', 'message': 'private payload'}})
        api.update_goal.side_effect = httpx.HTTPStatusError('failure', request=request, response=response)
        tools = {item.name: item for item in build_team_tools(api, 'task', 'chat', Catalog(), lambda _: None, lambda: None)}
        feedback = tools['update_task_goal'].invoke({'requirement': 'rewrite'})
        self.assertIn('GOAL_REQUIREMENT_IMMUTABLE', feedback)
        self.assertIn('原文', feedback)
        self.assertNotIn('private payload', feedback)

    def test_delivery_tools_read_current_or_audit_and_request_only_the_runtime(self):
        api = Mock()
        api.delivery_report.side_effect = lambda task, goal=None: {'goalId': goal or 'current'}
        rereview = Mock(return_value={'status': 'not_checked'})
        tools = {item.name: item for item in build_team_tools(
            api, 'task', 'chat', Catalog(), lambda _: None, lambda: None, request_review=rereview)}
        self.assertEqual(json.loads(tools['read_delivery_status'].invoke({}))['goalId'], 'current')
        self.assertEqual(json.loads(tools['read_delivery_status'].invoke({'goal_id': 'audit'}))['goalId'], 'audit')
        self.assertEqual(json.loads(tools['request_delivery_review'].invoke({}))['status'], 'not_checked')
        rereview.assert_called_once_with()
        self.assertEqual(json.loads(tools['request_delivery_review'].invoke({'mode': 'missing_only'}))['status'], 'not_checked')
        rereview.assert_called_with('missing_only')
        self.assertIn('参数格式', tools['request_delivery_review'].invoke({'mode': 'all_missing_maybe'}))
        self.assertEqual(rereview.call_count, 2)
        self.assertNotIn('record_delivery_observation', tools)

    def test_observations_preserve_full_user_requirements_and_specialist_evidence(self):
        text = '完整依据' * 6000 + '原文结尾'
        messages = [{'role': 'user', 'text': text, 'runId': 'r'} for _ in range(10)]
        snap = {'task': {'id': 't', 'revision': 1, 'graph': {'nodes': []}, 'messages': messages},
                'runs': [{'id': 'r', 'goalId': 'g'}]}
        state = {'goal': {'id': 'g'}, 'agentTasks': [{'id': 'w', 'goalId': 'g', 'summary': text, 'proposal': {'detail': text}}],
                 'entries': [{'id': 'fact', 'content': text}]}
        actual = json.loads(observation_context(snap, state, {'id': 'r', 'goalId': 'g'}))
        self.assertEqual(len(actual['userMessages']), 10)
        self.assertEqual(actual['userMessages'][0]['text'], text)
        self.assertEqual(actual['team'][0]['summary'], text)
        self.assertEqual(actual['team'][0]['proposal']['detail'], text)
        self.assertEqual(actual['entries'][0]['content'], text)

    def test_fresh_observation_contains_only_current_goal_user_corrections(self):
        snap = {'task': {'id': 't', 'revision': 2, 'graph': {'nodes': []}, 'messages': [
            {'role': 'user', 'text': '以前的目标', 'runId': 'old'},
            {'role': 'user', 'text': '保留红色包装，只搭建不生成', 'runId': 'new'}]},
            'runs': [{'id': 'old', 'goalId': 'previous'}, {'id': 'new', 'goalId': 'g'}]}
        context = json.loads(observation_context(snap, {'goal': {'id': 'g'}}, {'id': 'worker', 'goalId': 'g'}))
        self.assertEqual([item['text'] for item in context['userMessages']], ['保留红色包装，只搭建不生成'])

    def test_same_tool_call_uses_same_delegation_identity(self):
        api = API()
        tools = {tool.name: tool for tool in build_team_tools(api, 'task', 'parent', Catalog(), lambda _: None, lambda: None)}
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='call-1', store=None)
        args = {'role': 'research', 'title': '分析资料', 'instructions': '核实事实，标注页码', 'runtime': runtime}
        tools['delegate_task'].func(**args)
        tools['delegate_task'].func(**args)
        self.assertEqual(len(api.requests), 2)
        self.assertEqual(api.requests[0]['requestId'], api.requests[1]['requestId'])
        self.assertEqual(api.requests[0]['parentRunId'], 'parent')

    def test_unknown_role_does_not_queue_work(self):
        api = API()
        tools = {tool.name: tool for tool in build_team_tools(api, 'task', 'parent', Catalog(), lambda _: None, lambda: None)}
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='c', store=None)
        with self.assertRaises(ToolException):
            tools['delegate_task'].func(role='made-up', title='worker', instructions='work', runtime=runtime)
        self.assertEqual(api.requests, [])

    def test_child_execution_artifacts_are_linked_to_parent_goal(self):
        snap = {'runs': [{'id': 'chat', 'goalId': 'g'}, {'id': 'child', 'parentRunId': 'chat', 'goalId': 'g'},
                          {'id': 'other', 'goalId': 'other'}],
                'assets': [{'id': 'a', 'nodeId': 'image', 'version': 2, 'mimeType': 'image/png'}],
                'nodeRuns': [{'runId': 'child', 'status': 'succeeded', 'outputs': {'images': [{'assetId': 'a', 'version': 2}]}},
                             {'runId': 'other', 'status': 'succeeded', 'outputs': {}}]}
        self.assertEqual(result_references(snap, 'chat', 'g'), [{'assetId': 'a', 'nodeId': 'image', 'version': 2}])

    def test_observation_marks_old_proposals_and_unknown_runs(self):
        snap = {'task': {'id': 't', 'revision': 8, 'graph': {'nodes': [], 'edges': []}},
                'runs': [{'id': 'r', 'goalId': 'g', 'status': 'unknown', 'operation': 'execute'}], 'assets': []}
        context = observation_context(snap, {'goal': {'id': 'g', 'status': 'active'},
            'agentTasks': [{'id': 'w', 'title': '分析', 'status': 'succeeded', 'summary': '检查原图'}],
            'entries': [], 'semanticRevision': 3}, {'id': 'resume', 'goalId': 'g', 'operation': 'resume'})
        parsed = json.loads(context)
        self.assertEqual(parsed['task']['revision'], 8)
        self.assertEqual(parsed['runs'][0]['status'], 'unknown')
        self.assertEqual(parsed['team'][0]['summary'], '检查原图')


if __name__ == '__main__': unittest.main()

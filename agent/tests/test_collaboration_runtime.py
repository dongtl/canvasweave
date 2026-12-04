"""Actual Deep Agents loop across coordinator, specialist and resume, all offline."""
import copy
import json
import tempfile
import unittest

from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from agent.config import Settings
from agent.runtime import AgentRuntime
from agent.v2 import build_patch
from tests.test_deep_chat import ReplyModel


class SharedWorkspace:
    def __init__(self):
        self.task = {'id': 'task', 'revision': 0, 'title': '共同编辑', 'requirement': '只搭建，不运行',
                     'graph': {'schemaVersion': 2, 'nodes': [], 'edges': []}, 'messages': []}
        self.state = {'goal': {'id': 'goal', 'status': 'active', 'requirement': '只搭建，不运行'},
                      'agentTasks': [], 'entries': [], 'events': [], 'semanticRevision': 0, 'layoutRevision': 0}
        self.runs, self.events, self.commands = [], [], []
    def snapshot(self, _):
        return copy.deepcopy({'task': self.task, 'assets': [], 'runs': self.runs, 'nodeRuns': []})
    def workspace(self, _): return copy.deepcopy(self.state)
    def conversation_event(self, _task, _run, event): self.events.append(event)
    def actions(self, _task, _build, message=None):
        if message:
            self.task['messages'].append({'role': 'assistant', **message})
            self.task['revision'] += 1
    def delegate(self, _task, payload):
        run = {'id': 'worker-run', 'taskId': 'task', 'goalId': 'goal', 'agentTaskId': 'worker',
               'parentRunId': payload['parentRunId'], 'operation': 'delegate', 'status': 'queued',
               'inputRevision': self.task['revision']}
        member = {'id': 'worker', 'goalId': 'goal', 'runId': run['id'], 'status': 'queued', **payload, 'steering': []}
        self.runs.append(run); self.state['agentTasks'].append(member)
        return {'agentTask': copy.deepcopy(member), 'run': copy.deepcopy(run)}
    def agent_task_result(self, _task, member_id, result):
        member = next(row for row in self.state['agentTasks'] if row['id'] == member_id)
        member.update(result); member['status'] = 'succeeded'
    def command(self, _task, payload):
        self.commands.append(payload)
        if payload['expectedRevision'] != self.task['revision']:
            raise AssertionError('Coordinator did not use latest user edit')
        build_patch(self.task, payload['operations'])
        for operation in payload['operations']:
            node = next(row for row in self.task['graph']['nodes'] if row['id'] == operation['id'])
            node['data'].update(copy.deepcopy(operation.get('data', {})))
        self.task['revision'] += 1
        return {'task': self.task, 'commandId': payload['commandId']}


class TeamModel(ReplyModel):
    def _generate(self, messages, **kwargs):
        self._seen.append(messages)
        step = len(self._seen)
        if step == 1:
            answer = AIMessage(content='', tool_calls=[{'name': 'delegate_task', 'id': 'delegation', 'args': {
                'role': 'workflow', 'title': '建议节点组合', 'instructions': '只提案，不提交或运行'}}])
        elif step == 2:
            answer = AIMessage(content='已安排流程分析，完成后我继续搭建。')
        elif step == 3:
            answer = AIMessage(content=json.dumps({'summary': '保留人工输入节点，只修改标签',
                'artifactRefs': [{'assetId': 'invented'}], 'proposal': {'nodeId': 'human-node'}, 'unresolved': []}))
        elif step == 4:
            answer = AIMessage(content='', tool_calls=[{'name': 'patch_workflow', 'id': 'patch', 'args': {
                'expected_revision': 2, 'operations': [{'type': 'update_node', 'id': 'human-node', 'data': {'label': '已协作调整'}}]}}])
        else:
            answer = AIMessage(content='已保留人工修改并更新标签，没有运行节点。')
        return ChatResult(generations=[ChatGeneration(message=answer)])


class CollaborationRuntimeTests(unittest.TestCase):
    def test_delegate_then_resume_edits_latest_canvas_and_preserves_human_content(self):
        with tempfile.TemporaryDirectory() as directory:
            api, model = SharedWorkspace(), TeamModel()
            settings = Settings('http://offline', 'token', '', 'text', 'image', 'https://offline', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=api, model=model, image_model=object())
            def perform(run):
                return runtime.try_execute({'run': run, 'task': copy.deepcopy(api.task), 'assets': []})
            try:
                chat = {'id': 'chat', 'taskId': 'task', 'goalId': 'goal', 'operation': 'chat', 'message': '分工搭建，不运行'}
                api.runs.append(chat)
                self.assertEqual(perform(chat)[1]['status'], 'succeeded')
                api.task['graph']['nodes'].append({'id': 'human-node', 'type': 'input', 'definitionVersion': 1,
                    'position': {'x': 17, 'y': 23}, 'data': {'label': '用户刚添加', 'config': {},
                    'inputsValues': {'text': {'type': 'constant', 'content': '保留此人工内容'}}}})
                api.task['revision'] = 2
                self.assertEqual(perform(api.runs[-1])[1]['status'], 'succeeded')
                result = api.state['agentTasks'][0]
                self.assertEqual(result['artifactRefs'], [])
                self.assertTrue(result['unresolved'])
                self.assertEqual(result['proposal']['observedRevision'], 2)
                resume = {'id': 'resume', 'taskId': 'task', 'goalId': 'goal', 'operation': 'resume'}
                api.runs.append(resume)
                self.assertEqual(perform(resume)[1]['status'], 'succeeded')
                node = api.task['graph']['nodes'][0]
                self.assertEqual(node['position'], {'x': 17, 'y': 23})
                self.assertEqual(node['data']['inputsValues']['text']['content'], '保留此人工内容')
                self.assertEqual(node['data']['label'], '已协作调整')
                self.assertTrue(any('保留人工输入节点' in str(item.content) for item in model._seen[3]))
                self.assertEqual(api.commands[0]['parentRunId'], 'resume')
                self.assertEqual(result['steeringRevision'], 0)
            finally:
                runtime.close()

    def test_cancelled_worker_is_stopped_before_model_or_result_submission(self):
        with tempfile.TemporaryDirectory() as directory:
            api, model = SharedWorkspace(), TeamModel()
            delegated = api.delegate('task', {'parentRunId': 'chat', 'role': 'general', 'title': '分析', 'instructions': '检查'})
            api.state['agentTasks'][0]['status'] = 'cancelled'
            settings = Settings('http://offline', 'token', '', 'text', 'image', 'https://offline', directory + '/state.sqlite')
            runtime = AgentRuntime(settings, business=api, model=model, image_model=object())
            try:
                status, result = runtime.try_execute({'run': delegated['run'], 'task': api.task, 'assets': []})
                self.assertEqual(status, 200)
                self.assertEqual(result['status'], 'interrupted')
                self.assertEqual(model._seen, [])
            finally:
                runtime.close()

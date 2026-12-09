"""Synthetic native tools + HTTP acceptance flow, with no provider requests."""
import json
from pathlib import Path
import sqlite3
import sys
from types import SimpleNamespace
import uuid

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.sqlite import SqliteSaver
from pydantic import PrivateAttr

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.conversation import DeepConversation
from agent.delivery_review import build_authoritative_completion, build_authoritative_delivery_context
from agent.execution_recovery import resume_context
from agent.team_tools import build_team_tools


def main(mode, url, task_id, run_id, checkpoint_path):
    api = BusinessAPI(url, 'acceptance-loop-offline-token')
    snapshot = api.snapshot(task_id)
    run = next(row for row in snapshot['runs'] if row['id'] == run_id)
    source_id = next(row['id'] for row in snapshot['task']['messages'] if row['role'] == 'user' and row['runId'] == run_id)
    plan = [{'id': 'make-art', 'title': 'Make the referenced artwork', 'nodeIds': ['art'], 'runIds': [], 'status': 'planned', 'required': True}]
    contract = {'schemaVersion': 1, 'revision': 1, 'sourceMessageIds': [source_id],
                'items': [{'id': 'artwork', 'description': 'One image preserving the supplied subject', 'role': 'final',
                           'mediaType': 'image', 'expectedCount': 1, 'production': 'independent',
                           'checks': [{'id': 'count', 'kind': 'structural', 'rule': 'count', 'description': 'One saved image'},
                                      {'id': 'subject', 'kind': 'visual', 'scope': 'sources', 'description': 'Preserve the real original subject'}]}],
                'bindings': [{'itemId': 'artwork', 'nodeId': 'art', 'output': 'images'}]}

    def recovery():
        return resume_context(api.snapshot(task_id), api.workspace(task_id), run, activity_reader=api.goal_activity)

    def emit(value):
        api.conversation_event(task_id, run_id, {'id': str(uuid.uuid4()), **value})

    def call(name, ident, **args):
        return AIMessage(content='', tool_calls=[{'name': name, 'id': ident, 'args': args}])

    class ScriptedModel(BaseChatModel):
        _normal_calls: int = PrivateAttr(default=0)
        _summary_facts: list = PrivateAttr(default_factory=list)
        _diagnostic_path: str = PrivateAttr(default='')

        @property
        def _llm_type(self):
            return 'offline-acceptance-loop-integration'

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, **kwargs):
            prefix = 'Platform task report facts (data):'
            summary = (messages[-1] if isinstance(messages[-1].content, str)
                       and messages[-1].content.startswith(prefix)
                       and all(message.type == 'system' for message in messages[:-1]) else None)
            if summary is not None:
                facts = json.loads(summary.content[len(prefix):])
                self._summary_facts.append(facts)
                text = ('The image request is queued; no image is saved yet.' if mode == 'correct'
                        else 'The workflow plan is invalid. No image request was submitted.' if mode == 'schema-stalled'
                        else 'The acceptance binding remains invalid. No image request was submitted.')
                answer = AIMessage(content=text)
            else:
                self._normal_calls += 1
                step = self._normal_calls
                assert step < 16, 'known rejected writes escaped the active-loop boundary'
                if mode == 'correct':
                    if step == 1:
                        wrong = json.loads(json.dumps(contract))
                        wrong['items'][0]['mediaType'] = 'image/jpeg'
                        answer = call('update_task_goal', 'wrong-media', acceptance=wrong, plan=plan)
                    elif step == 2:
                        reply = next(message for message in reversed(messages) if isinstance(message, ToolMessage) and message.tool_call_id == 'wrong-media')
                        problem = json.loads(reply.text)['problem']
                        assert problem['submission'] == 'not_sent', problem
                        self._diagnostic_path = problem['details']['fieldErrors'][0]['path']
                        assert self._diagnostic_path == 'acceptance.items[0].mediaType', problem
                        answer = call('update_task_goal', 'correct-media', status='active', acceptance=contract, plan=plan)
                    elif step == 3:
                        assert api.workspace(task_id)['goal']['acceptance']['items'][0]['mediaType'] == 'image'
                        answer = call('run_nodes', 'submit-once', expected_revision=api.snapshot(task_id)['task']['revision'], scope='node', node_id='art', step_id='make-art')
                    else:
                        assert step == 4
                        assert recovery()['pending']
                        answer = AIMessage(content='Waiting for the queued image execution.')
                else:
                    if step % 2 == 0:
                        answer = call('get_latest_task', f'diagnostic-read-{step}')
                    elif mode == 'schema-stalled':
                        answer = call('update_task_goal', f'invalid-plan-{step}', plan='invalid instead of array')
                    else:
                        wrong = json.loads(json.dumps(contract))
                        wrong['bindings'][0]['nodeId'] = 'missing-node'
                        answer = call('update_task_goal', f'rejected-binding-{step}', acceptance=wrong, plan=plan)
            return ChatResult(generations=[ChatGeneration(message=answer)])

    connection = sqlite3.connect(checkpoint_path, check_same_thread=False)
    try:
        saver = SqliteSaver(connection)
        saver.setup()
        model = ScriptedModel()
        tools = build_canvas_tools(api, task_id, run_id, emit, lambda: None)
        tools += build_team_tools(api, task_id, run_id, SimpleNamespace(snapshot=lambda: {'roles': []}), emit, lambda: None)
        tools = [tool for tool in tools if tool.name in {'get_latest_task', 'run_nodes', 'update_task_goal'}]
        answer = DeepConversation(model, saver).respond(
            task_id, run_id, 'Continue the original creation task.', [], [], tools, emit, lambda: None,
            observe=lambda: json.dumps(api.canvas_context(task_id, include_details=True)),
            delivery_report_context=build_authoritative_delivery_context(api, task_id, run),
            recovery_context=recovery, activity_context=lambda: api.goal_activity(task_id, run['goalId']),
            delivery_completion=build_authoritative_completion(api, task_id, run_id, lambda: None), locale='en')
        # The summary request has fallback handling. Assert its facts externally.
        assert len(model._summary_facts) == 1, model._summary_facts
        facts = model._summary_facts[0]
        assert not facts['unknownSubmission'] and facts['outputCount'] == 0, facts
        if mode == 'correct':
            assert facts['pending'] and not facts['failures'], facts
        else:
            assert facts['recoveryExhausted'] and facts['failures'], facts
        assert saver.get_tuple({'configurable': {'thread_id': task_id + ':deep-chat'}})
        print(json.dumps({'mode': mode, 'normalCalls': model._normal_calls, 'summaryCalls': len(model._summary_facts),
                          'diagnosticPath': model._diagnostic_path, 'facts': facts, 'answer': answer}))
    finally:
        connection.close()
        api.client.close()


if __name__ == '__main__':
    main(*sys.argv[1:])

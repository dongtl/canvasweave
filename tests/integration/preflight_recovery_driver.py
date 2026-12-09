"""Synthetic native SDK/HTTP integration; each phase runs in a fresh process."""
import json
from pathlib import Path
import sqlite3
import sys
import uuid
from types import SimpleNamespace
from unittest.mock import patch

from deepagents import create_deep_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Overwrite
from pydantic import PrivateAttr

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.conversation import DeepConversation
from agent.delivery_review import build_authoritative_completion, build_authoritative_delivery_context
from agent.execution_recovery import resume_context
from agent.team_tools import build_team_tools
from agent.v2 import V2Executor

TOKEN = 'preflight-recovery-offline-token'
PARSED = {'ok': True, 'items': ['offline', 'recovery']}
THREAD_SUFFIX = ':deep-chat'


def main(mode, url, task_id, run_id, checkpoint_path, payload_path='', origin_run_id=''):
    api = BusinessAPI(url, TOKEN)
    events, graphs = [], []
    run = next(row for row in api.snapshot(task_id)['runs'] if row['id'] == run_id)
    origin_run_id = origin_run_id or run_id
    assert run['status'] == 'running'

    def original_evidence(evidence):
        row = evidence[origin_run_id + ':wrong-version']
        assert row['runId'] == origin_run_id and row['toolCallId'] == 'wrong-version', row
        return row

    def recovery():
        return resume_context(api.snapshot(task_id), api.workspace(task_id), run,
                              activity_reader=api.goal_activity)

    def emit(value):
        events.append(value)
        api.conversation_event(task_id, run_id, {'id': str(uuid.uuid4()), **value})

    def tool_reply(messages, ident):
        return next(message for message in reversed(messages)
                    if isinstance(message, ToolMessage) and message.tool_call_id == ident)

    def call(name, ident, **args):
        return AIMessage(content='', tool_calls=[{'name': name, 'id': ident, 'args': args}])

    def has_feedback(messages):
        return any(isinstance(message, HumanMessage) and str(message.id).startswith('recovery-feedback:')
                   for message in messages)

    def edit(reference):
        return [{'type': 'update_node', 'id': 'source', 'data': {'inputsValues': {
            'text': {'type': 'constant', 'content': json.dumps(PARSED, separators=(',', ':'))},
            'files': {'type': 'constant', 'content': [reference]},
        }}}]

    class ScriptedModel(BaseChatModel):
        _steps: int = PrivateAttr(default=0)
        _summary_calls: int = PrivateAttr(default=0)
        _seen_feedback: bool = PrivateAttr(default=False)
        _seen_output: bool = PrivateAttr(default=False)
        _requests: list = PrivateAttr(default_factory=list)
        _summary_facts: list = PrivateAttr(default_factory=list)

        @property
        def _llm_type(self):
            return 'offline-preflight-recovery-integration'

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, **kwargs):
            prefix = 'Platform task report facts (data):'
            facts_message = next((message for message in reversed(messages)
                                  if isinstance(message.content, str) and message.content.startswith(prefix)), None)
            # BaseChatModel also receives the standalone summary's system policy.
            if (facts_message is not None and messages[-1] is facts_message
                    and all(message.type == 'system' for message in messages[:-1])):
                self._summary_calls += 1
                assert self._summary_calls == 1, 'summary requests must stay bounded'
                facts = json.loads(facts_message.content[len(prefix):])
                self._summary_facts.append(facts)
                assert facts['unknownSubmission'] is False, facts
                if mode == 'reject':
                    assert facts['goalStatus'] == 'active' and facts['outputCount'] == 0, facts
                    assert facts['recoveryExhausted'] is True and facts['failures'], facts
                    text = 'The source binding needs correction. No execution has started.'
                elif mode == 'repair':
                    assert facts['pending'] is True and facts['outputCount'] == 0, facts
                    assert not facts['failures'], facts
                    text = 'The corrected workflow is queued. No parsed output is saved yet.'
                else:
                    assert facts['goalStatus'] == 'completed' and facts['outputCount'] == 1, facts
                    assert not facts['pending'] and not facts['failures'], facts
                    text = 'The JSON has been parsed and saved on the canvas. The source attachment is preserved.'
                answer = AIMessage(content=text)
            else:
                self._steps += 1
                self._requests.append({'step': self._steps, 'messages': len(messages)})
                assert self._steps <= 8, self._requests
                if mode == 'reject':
                    if self._steps == 1:
                        assert recovery()['hasRelatedExecutionWork'] is False
                        answer = call('patch_workflow', 'wrong-version',
                                      expected_revision=api.snapshot(task_id)['task']['revision'],
                                      operations=edit({'assetId': 'offline-source', 'version': 1, 'mimeType': 'image/png'}))
                    else:
                        rejected = json.loads(tool_reply(messages, 'wrong-version').content)
                        assert rejected['problem']['code'] == 'ASSET_REFERENCE_VERSION_UNDECLARED', rejected
                        assert rejected['problem']['submission'] == 'not_sent', rejected
                        assert not api.snapshot(task_id)['nodeRuns']
                        assert not any(row['operation'] == 'execute' for row in api.snapshot(task_id)['runs'])
                        if self._steps > 2:
                            assert has_feedback(messages), 'premature final must re-enter the native model'
                            self._seen_feedback = True
                        answer = AIMessage(content='All done.')
                elif mode == 'repair':
                    if self._steps == 1:
                        assert not any(isinstance(message, ToolMessage) for message in messages), 'history must be compacted'
                        assert recovery()['mode'] == 'repair'
                        if run_id != origin_run_id:
                            assert run['operation'] == 'resume' and run['parentRunId'] == origin_run_id, run
                            assert origin_run_id in recovery()['ancestorRunIds'], recovery()
                            assert any(problem.get('runId') == origin_run_id and problem.get('toolCallId') == 'wrong-version'
                                       for problem in recovery()['failures']), recovery()
                        answer = AIMessage(content='All done after reopening.')
                    elif self._steps == 2:
                        assert has_feedback(messages), 'reopened chat-only failure must prevent finalization'
                        self._seen_feedback = True
                        answer = call('get_latest_task', 'read-canonical', asset_id='offline-source')
                    elif self._steps == 3:
                        latest = json.loads(tool_reply(messages, 'read-canonical').content)
                        assert latest['assetRefs'] == [{'assetId': 'offline-source', 'mimeType': 'image/png'}], latest
                        answer = call('patch_workflow', 'correct-reference', expected_revision=latest['revision'],
                                      operations=edit(latest['assetRefs'][0]))
                    elif self._steps == 4:
                        receipt = tool_reply(messages, 'correct-reference').content
                        assert receipt.startswith('Workflow patch saved\n'), receipt
                        assert json.loads(receipt.partition('\n')[2])['commandId']
                        assert not recovery()['failures'], recovery()
                        answer = call('validate_workflow', 'validate-correction')
                    elif self._steps == 5:
                        validated = json.loads(tool_reply(messages, 'validate-correction').content)
                        assert validated['valid'] and validated['readyForAgentRun'], validated
                        answer = call('run_nodes', 'submit-once', expected_revision=validated['revision'],
                                      scope='all', step_id='parse-json')
                    else:
                        assert self._steps == 6
                        receipt = json.loads(tool_reply(messages, 'submit-once').content)
                        assert receipt['status'] == 'queued'
                        assert recovery()['pending'] and not recovery()['failures']
                        answer = AIMessage(content='The corrected workflow was submitted; waiting for execution.')
                elif mode == 'resume':
                    if self._steps == 1:
                        assert recovery()['mode'] == 'continue' and not recovery()['failures'], recovery()
                        historical = api.goal_activity(task_id, run['goalId'])
                        assert next(issue for issue in historical['issues']
                                    if issue.get('id') == f'tool:{origin_run_id}:wrong-version')['state'] == 'resolved', historical
                        answer = call('get_node', 'read-parsed-output', node_id='parse')
                    elif self._steps == 2:
                        state = json.loads(tool_reply(messages, 'read-parsed-output').content)
                        records = [row for row in state['nodeRuns'] if row['status'] == 'succeeded']
                        assert len(records) == 1 and records[0]['outputs'] == {'data': PARSED}, state
                        self._seen_output = True
                        assert not recovery()['pending'] and not recovery()['failures'], recovery()
                        answer = call('update_task_goal', 'complete-local-goal', status='completed')
                    else:
                        assert self._steps == 3
                        assert api.workspace(task_id)['goal']['status'] == 'completed'
                        answer = AIMessage(content='The JSON was parsed and the source retained.')
                else:
                    raise AssertionError(mode)
            return ChatResult(generations=[ChatGeneration(message=answer)])

    try:
        if mode == 'execute':
            payload = json.loads(Path(payload_path).read_text(encoding='utf-8'))
            assert payload['run']['id'] == run_id and payload['run']['status'] == 'running'
            assert {node['type'] for node in payload['task']['graph']['nodes']} == {'input', 'tool.json.parse'}
            result = V2Executor(api).run(payload)
            assert result['status'] == 'succeeded', result
            api.complete_execution(task_id, run_id, result)
            saved = next(row for row in api.snapshot(task_id)['nodeRuns'] if row['nodeId'] == 'parse')
            assert saved['outputs'] == {'data': PARSED}, saved
        else:
            connection = sqlite3.connect(checkpoint_path, check_same_thread=False)
            try:
                saver = SqliteSaver(connection)
                saver.setup()
                config = {'configurable': {'thread_id': task_id + THREAD_SUFFIX}}
                before = saver.get_tuple(config)
                if mode != 'reject':
                    assert before is not None, 'a fresh process must reopen the saved native checkpoint'
                model = ScriptedModel()
                tools = build_canvas_tools(api, task_id, run_id, emit, lambda: None)
                tools += build_team_tools(api, task_id, run_id, SimpleNamespace(snapshot=lambda: {'roles': []}), emit, lambda: None)
                tools = [tool for tool in tools if tool.name in {
                    'patch_workflow', 'get_latest_task', 'get_node', 'validate_workflow', 'run_nodes', 'update_task_goal'}]

                def capture(**kwargs):
                    graph = create_deep_agent(**kwargs)
                    graphs.append(graph)
                    if mode != 'reject':
                        evidence = graph.get_state(config).values.get('preflight_evidence') or {}
                        rejected = original_evidence(evidence)
                        assert rejected['state'] == ('resolved' if mode == 'resume' else 'open'), rejected
                    return graph

                with patch('agent.conversation.create_deep_agent', side_effect=capture):
                    answer = DeepConversation(model, saver).respond(
                        task_id, run_id, 'Continue the original JSON parsing task.', [], [], tools, emit, lambda: None,
                        observe=lambda: json.dumps(api.canvas_context(task_id, include_details=True)),
                        delivery_report_context=build_authoritative_delivery_context(api, task_id, run),
                        recovery_context=recovery, activity_context=lambda: api.goal_activity(task_id, run['goalId']),
                        delivery_completion=build_authoritative_completion(api, task_id, run_id, lambda: None), locale='en')
                checkpoint = saver.get_tuple(config)
                assert checkpoint is not None
                evidence = graphs[0].get_state(config).values.get('preflight_evidence') or {}
                rejected = original_evidence(evidence)
                if mode == 'reject':
                    assert model._seen_feedback and model._steps == 4, model._requests
                    assert rejected['state'] == 'open', rejected
                    assert 'No execution has started' in answer, answer
                    assert len([event for event in events if event.get('toolCallId') == 'wrong-version' and event['type'] == 'tool.failed']) == 1
                    # Exercise the real native state update/SQLite serializer, preserving private evidence.
                    graphs[0].update_state(config, {'messages': Overwrite([HumanMessage(content='Compacted earlier conversation.')])})
                    compacted = graphs[0].get_state(config).values
                    assert not any(isinstance(message, ToolMessage) for message in compacted['messages'])
                    assert compacted['preflight_evidence'] == evidence
                elif mode == 'repair':
                    assert model._seen_feedback and model._steps == 6, model._requests
                    assert rejected['state'] == 'resolved', rejected
                    assert 'queued' in answer, answer
                    corrected = next(event for event in events if event.get('toolCallId') == 'correct-reference' and event['type'] == 'tool.completed')
                    assert corrected['commandId'], corrected
                    if run_id == origin_run_id:
                        assert corrected['resolvesToolCallIds'] == ['wrong-version'], corrected
                    else:
                        assert corrected['resolvesToolCalls'] == [{'runId': origin_run_id, 'toolCallId': 'wrong-version'}], corrected
                        assert 'wrong-version' not in corrected.get('resolvesToolCallIds', []), corrected
                    assert not any(event['type'] == 'tool.failed' for event in events), events
                else:
                    assert model._seen_output and model._steps <= 3, model._requests
                    assert rejected['state'] == 'resolved', rejected
                    assert api.workspace(task_id)['goal']['status'] == 'completed'
                    assert 'parsed and saved' in answer, answer
                    assert not any(event.get('toolName') == 'recovery.diagnosing' for event in events), events
                    assert not any(event['type'] == 'tool.failed' for event in events), events
                assert model._summary_calls == 1, model._requests
                # Summary middleware deliberately catches model errors. Assert
                # its input outside that boundary so fallback cannot hide a failure.
                assert len(model._summary_facts) == 1
                facts = model._summary_facts[0]
                assert facts['unknownSubmission'] is False, facts
                assert facts['outputCount'] == (1 if mode == 'resume' else 0), facts
                if mode == 'reject':
                    assert facts['goalStatus'] == 'active' and facts['recoveryExhausted'] and facts['failures'], facts
                else:
                    assert not facts['failures'], facts
                    assert facts['pending'] == (mode == 'repair'), facts
                    if mode == 'resume':
                        assert facts['goalStatus'] == 'completed', facts
            finally:
                connection.close()
        print('PREFLIGHT_RECOVERY_' + mode.upper() + '_OK')
    finally:
        api.client.close()


if __name__ == '__main__':
    main(*sys.argv[1:])

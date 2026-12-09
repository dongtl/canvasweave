"""A resume can settle only proven, known-not-sent ancestor corrections."""
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from deepagents import create_deep_agent
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import ToolException, tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command, Overwrite

from agent.activity_evidence import ToolEvidenceTracker
from agent.conversation import DeepConversation
from agent.delivery_review import AuthoritativeDeliveryMiddleware
from agent.execution_recovery import resume_context
from agent.runtime import AgentRuntime
from test_preflight_recovery import fixture
from test_tool_output_recovery import ScriptModel


def edit_args():
    return {'expected_revision': 32, 'operations': [{'type': 'update_node', 'id': 'image',
        'data': {'inputsValues': {'references': {'type': 'constant', 'content': [{'assetId': 'source'}]}}}}]}


def evidence(submission='not_sent', owner='chat', name='patch_workflow', args=None):
    tracker = ToolEvidenceTracker()
    tracker.start({'id': 'rejected', 'name': name, 'args': args or edit_args()})
    progress = tracker.finish('rejected', name, json.dumps({'submitted': False, 'problem': {
        'code': 'INVALID_ASSET', 'message': 'A reference is invalid.', 'submission': submission}}), error=True)
    return {owner + ':rejected': {**progress, 'runId': owner, 'goalId': 'goal', 'state': 'open'}}


class ResumeAncestryTests(unittest.TestCase):
    def test_only_authoritative_parent_issues_recorded_before_resume_are_eligible(self):
        cases = [('2026-12-08T00:00:00Z', True, True), ('2026-12-08T00:01:00Z', True, True),
                 ('2026-12-08T00:02:00Z', True, False), (None, True, False),
                 ('invalid-time', True, False), ('2026-12-08T00:00:00Z', False, False)]
        for created, present, allowed in cases:
            with self.subTest(created=created, present=present):
                snapshot, workspace, run, activity = fixture()
                snapshot['runs'][0]['status'] = 'succeeded'
                resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
                activity['issues'][0].update(createdAt=created, toolName='patch_workflow')
                if not present:
                    activity['issues'] = []
                read = lambda: resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity)
                current = read()
                self.assertEqual(current.get('eligibleAncestorToolCalls', []),
                    [{'runId': 'chat', 'toolCallId': 'rejected'}] if allowed else [])
                self.assertEqual(current['mode'], 'repair' if allowed else 'continue')
                state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': evidence()}
                middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=read)
                middleware.before_agent(state, None)
                fixed = middleware.wrap_tool_call(SimpleNamespace(state=state,
                    tool_call={'name': 'patch_workflow', 'id': 'fixed', 'args': edit_args()}),
                    lambda _: ToolMessage(content='Workflow patch saved\n{"commandId":"current-command"}', tool_call_id='fixed'))
                if allowed:
                    self.assertIsInstance(fixed, Command)
                    self.assertEqual(fixed.update['preflight_evidence']['chat:rejected']['state'], 'resolved')
                else:
                    self.assertIsInstance(fixed, ToolMessage)
                    self.assertNotIn('resolvesToolCalls', middleware.tool_progress['fixed'])
                    self.assertEqual(state['preflight_evidence']['chat:rejected']['state'], 'open')
                    self.assertIsNone(middleware.after_model(dict(state, messages=[AIMessage(content='Saved')]), None))

    def test_parent_time_gate_does_not_filter_current_owner_api_or_private_errors(self):
        for submission, wanted in [('not_sent', 'repair'), ('unknown', 'verify')]:
            with self.subTest(submission=submission):
                snapshot, workspace, run, activity = fixture()
                snapshot['runs'][0]['status'] = 'succeeded'
                resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
                activity['issues'][0].update(id='tool:resume:rejected', runId='resume', toolName='patch_workflow',
                    submission=submission, createdAt='2026-12-08T00:02:00Z')
                current = resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity)
                self.assertEqual(current['mode'], wanted)
                activity['issues'] = []
                middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=lambda:
                    resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity))
                middleware.preflight_evidence = evidence(submission, owner='resume')
                self.assertEqual(middleware._recovery()['mode'], wanted)

    def test_missing_resume_timestamp_never_guesses_parent_correction_eligibility(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
        resumed.pop('createdAt')
        current = resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity)
        self.assertEqual(current.get('eligibleAncestorToolCalls'), [])
        self.assertEqual(current['failures'], [])
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=lambda: current)
        state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': evidence()}
        middleware.before_agent(state, None)
        fixed = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'patch_workflow', 'id': 'fixed', 'args': edit_args()}),
            lambda _: ToolMessage(content='Workflow patch saved\n{"commandId":"command"}', tool_call_id='fixed'))
        self.assertIsInstance(fixed, ToolMessage)
        self.assertNotIn('resolvesToolCalls', middleware.tool_progress['fixed'])

    def test_only_resume_gets_proven_same_task_same_goal_parent_chain(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        snapshot['runs'].append({'id': 'execute', 'operation': 'execute', 'goalId': 'goal',
                                 'taskId': 'task', 'parentRunId': 'chat', 'status': 'succeeded'})
        resumed = dict(run, id='resume', operation='resume', parentRunId='execute')
        context = resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity)
        self.assertEqual(set(context.get('ancestorRunIds', [])), {'chat', 'execute'})
        self.assertEqual(context['failures'][0]['runId'], 'chat')
        for replacement in ({'operation': 'chat'}, {'parentRunId': 'missing'}):
            with self.subTest(replacement=replacement):
                current = resume_context(snapshot, workspace, dict(resumed, **replacement), activity_reader=lambda *_: activity)
                self.assertEqual(current.get('ancestorRunIds', []), [])
        for replacement in ({'goalId': 'foreign'}, {'taskId': 'foreign'}):
            with self.subTest(replacement=replacement):
                snapshot['runs'][1].update(replacement)
                self.assertEqual(resume_context(snapshot, workspace, resumed).get('ancestorRunIds', []), [])
                snapshot['runs'][1].update(goalId='goal', taskId='task')

    def test_same_scoped_parent_graph_failure_is_settled_with_qualified_identity(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
        current = lambda: resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity)
        state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': evidence()}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=current)
        middleware.before_agent(state, None)
        result = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'patch_workflow', 'id': 'corrected', 'args': edit_args()}),
            lambda _: ToolMessage(content='Workflow patch saved\n{"commandId":"current-command"}', tool_call_id='corrected'))
        self.assertIsInstance(result, Command, 'Confirmed ancestor correction must update durable origin evidence')
        self.assertEqual(result.update['preflight_evidence']['chat:rejected']['state'], 'resolved')
        progress = middleware.tool_progress['corrected']
        self.assertEqual(progress.get('resolvesToolCalls'), [{'runId': 'chat', 'toolCallId': 'rejected'}])
        self.assertNotIn('resolvesToolCallIds', progress)
        fixed = dict(state, messages=[AIMessage(content='Corrected')], preflight_evidence={
            **state['preflight_evidence'], **result.update['preflight_evidence']})
        self.assertIsNone(middleware.after_model(fixed, None))

    def test_unknown_ancestor_and_sibling_are_not_settled_by_successful_graph_edit(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
        for submission, owner in [('unknown', 'chat'), ('not_sent', 'sibling')]:
            with self.subTest(submission=submission, owner=owner):
                rows = evidence(submission, owner)
                activity['issues'][0].update(submission=submission, toolName='patch_workflow')
                middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=lambda:
                    resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity))
                state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': rows}
                middleware.before_agent(state, None)
                result = middleware.wrap_tool_call(SimpleNamespace(state=state,
                    tool_call={'name': 'patch_workflow', 'id': 'corrected', 'args': edit_args()}),
                    lambda _: ToolMessage(content='Workflow patch saved\n{"commandId":"command"}', tool_call_id='corrected'))
                self.assertIsInstance(result, ToolMessage)
                self.assertNotIn('resolvesToolCalls', middleware.tool_progress['corrected'])
                if submission == 'unknown':
                    middleware.preflight_evidence = rows
                    self.assertEqual(middleware._recovery()['mode'], 'verify')

    def test_actual_resume_admission_settles_only_same_scoped_known_parent_rejection(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
        rows = evidence(name='run_nodes', args={'scope': 'node', 'node_id': 'image'})
        state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': rows}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=lambda:
            resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity))
        middleware.before_agent(state, None)
        other = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'run_nodes', 'id': 'other', 'args': {'scope': 'node', 'node_id': 'another'}}),
            lambda _: ToolMessage(content='{"runId":"other-run","status":"queued"}', tool_call_id='other'))
        self.assertIsInstance(other, ToolMessage)
        fixed = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'run_nodes', 'id': 'accepted', 'args': {'scope': 'node', 'node_id': 'image'}}),
            lambda _: ToolMessage(content='{"runId":"current-child","status":"queued"}', tool_call_id='accepted'))
        self.assertIsInstance(fixed, Command)
        self.assertEqual(fixed.update['preflight_evidence']['chat:rejected']['state'], 'resolved')
        progress = middleware.tool_progress['accepted']
        self.assertEqual(progress.get('relatedRunId'), 'current-child')
        self.assertEqual(progress.get('resolvesToolCalls'), [{'runId': 'chat', 'toolCallId': 'rejected'}])

    def test_goal_correction_of_authorized_parent_is_private_and_field_scoped(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        resumed = dict(run, id='resume', operation='resume', parentRunId='chat')
        rows = evidence(name='update_task_goal', args={'acceptance': {'revision': 1}})
        state = {'messages': [HumanMessage(content='Continue')], 'preflight_evidence': rows}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='resume', recovery_context=lambda:
            resume_context(snapshot, workspace, resumed, activity_reader=lambda *_: activity))
        middleware.before_agent(state, None)
        other = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'update_task_goal', 'id': 'status', 'args': {'status': 'active'}}),
            lambda _: ToolMessage(content='{"id":"goal","status":"active"}', tool_call_id='status'))
        self.assertIsInstance(other, ToolMessage)
        fixed = middleware.wrap_tool_call(SimpleNamespace(state=state,
            tool_call={'name': 'update_task_goal', 'id': 'acceptance', 'args': {'acceptance': {'revision': 2}}}),
            lambda _: ToolMessage(content='{"id":"goal","status":"active"}', tool_call_id='acceptance'))
        self.assertIsInstance(fixed, Command)
        self.assertEqual(fixed.update['preflight_evidence']['chat:rejected']['state'], 'resolved')
        self.assertNotIn('resolvesToolCalls', middleware.tool_progress['acceptance'])

    def test_runtime_forwards_qualified_resolution_refs(self):
        captured = []
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(conversation_event=lambda *args: captured.append(args[-1]))
        refs = [{'runId': 'chat', 'toolCallId': 'rejected'}]
        runtime._emit_conversation_event('task', 'resume', {'type': 'tool.completed', 'toolName': 'patch_workflow',
            'commandId': 'command', 'resolutionScope': 'a' * 64, 'resolvesToolCalls': refs})
        self.assertEqual(captured[0].get('resolvesToolCalls'), refs)

    def test_compacted_checkpoint_parent_correction_persists_resolution_and_qualified_event(self):
        snapshot, workspace, run, activity = fixture()
        activity['issues'] = []
        current_run = dict(run)
        @tool
        def patch_workflow(expected_revision: int, operations: list[dict]) -> str:
            """Save a corrected reference binding."""
            value = operations[0]['data']['inputsValues']['references']['content'][0]
            if value.get('version'):
                raise ToolException(json.dumps({'submitted': False, 'problem': {
                    'code': 'INVALID_ASSET', 'message': 'Version is not declared.', 'submission': 'not_sent'}}))
            return 'Workflow patch saved\n{"commandId":"resume-command"}'
        patch_workflow.handle_tool_error = True
        def call(ident, version=False):
            args = edit_args()
            if version:
                args['operations'][0]['data']['inputsValues']['references']['content'][0]['version'] = 1
            return AIMessage(content='', tool_calls=[{'name': 'patch_workflow', 'id': ident, 'args': args}])
        saver, graphs, events = MemorySaver(), [], []
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs)
            graphs.append(graph)
            return graph
        kwargs = {'delivery_report_context': lambda _: None, 'locale': 'en',
            'recovery_context': lambda: resume_context(snapshot, workspace, current_run, activity_reader=lambda *_: activity)}
        initial = ScriptModel(replies=[call('rejected', True), AIMessage(content='Done'), AIMessage(content='Done'),
                                      AIMessage(content='Done'), AIMessage(content='Still blocked')])
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            DeepConversation(initial, saver).respond('ancestor-checkpoint', 'chat', 'Original task', [], [],
                [patch_workflow], events.append, lambda: None, **kwargs)
        graphs[0].update_state({'configurable': {'thread_id': 'ancestor-checkpoint:deep-chat'}},
                              {'messages': Overwrite([HumanMessage(content='Compacted original task')])})
        snapshot['runs'][0]['status'] = 'succeeded'
        current_run.update(id='resume', operation='resume', parentRunId='chat')
        activity['issues'] = [{'id': 'tool:chat:rejected', 'runId': 'chat', 'toolCallId': 'rejected',
            'code': 'INVALID_ASSET', 'toolName': 'patch_workflow', 'message': 'Version is not declared.',
            'submission': 'not_sent', 'state': 'open', 'createdAt': '2026-12-08T00:00:00Z'}]
        model = ScriptModel(replies=[call('corrected'), AIMessage(content='Reference corrected')])
        answer = DeepConversation(model, saver).respond('ancestor-checkpoint', 'resume', 'Continue original task', [], [],
            [patch_workflow], events.append, lambda: None, **kwargs)
        self.assertEqual(answer, 'Reference corrected')
        self.assertTrue(any(row.get('resolvesToolCalls') == [{'runId': 'chat', 'toolCallId': 'rejected'}] for row in events))
        state = saver.get_tuple({'configurable': {'thread_id': 'ancestor-checkpoint:deep-chat'}}).checkpoint['channel_values']
        self.assertEqual(state['preflight_evidence']['chat:rejected']['state'], 'resolved')


if __name__ == '__main__':
    unittest.main()

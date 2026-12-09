"""Pre-submission diagnostics must re-enter the existing native coordinator."""
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import ToolException, tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command, Overwrite

from agent.conversation import DeepConversation
from agent.activity_evidence import ToolEvidenceTracker, graph_edit_scope
from agent.delivery_review import AuthoritativeDeliveryMiddleware
from agent.execution_recovery import resume_context
from agent.team_tools import build_team_tools
from agent.runtime_control import RunInterrupted
from test_tool_output_recovery import ScriptModel


def fixture():
    run = {'id': 'chat', 'taskId': 'task', 'goalId': 'goal', 'operation': 'chat',
           'createdAt': '2026-12-08T00:01:00Z'}
    snapshot = {'task': {'id': 'task', 'revision': 32, 'messages': [],
                         'graph': {'schemaVersion': 2, 'nodes': [], 'edges': []}},
                'runs': [dict(run, status='running')], 'nodeRuns': [], 'assets': []}
    workspace = {'goal': {'id': 'goal', 'status': 'active'}, 'events': []}
    issue = {'id': 'tool:chat:rejected', 'runId': 'chat', 'toolCallId': 'rejected',
             'code': 'PRESERVE_WITHOUT_REFERENCE', 'message': 'A required reference is missing.',
             'phase': 'preflight', 'submission': 'not_sent', 'state': 'open',
             'createdAt': '2026-12-08T00:00:00Z', 'needsUserAction': False}
    return snapshot, workspace, run, {'goalId': 'goal', 'issues': [issue]}


class PreflightContextTests(unittest.TestCase):
    def current(self, snapshot, workspace, run, activity):
        return resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity)

    def test_read_errors_and_unnamed_legacy_generic_errors_do_not_imply_unknown_writes(self):
        cases = [(name, 'TOOL_FAILED', 'unknown', 'continue') for name in (
            'get_latest_task', 'list_workspace_assets', 'read_workspace_document', 'view_workspace_image',
            'compare_workspace_images', 'search_workspace', 'query_task', 'find_asset', 'validate_workflow', None)]
        cases.extend([('patch_workflow', 'TOOL_FAILED', 'unknown', 'verify'),
                      ('patch_workflow', 'INVALID_ASSET', 'not_sent', 'repair')])
        for name, code, submission, wanted in cases:
            with self.subTest(name=name, code=code, submission=submission):
                snapshot, workspace, run, activity = fixture()
                issue = activity['issues'][0]
                issue.update(code=code, submission=submission, state='unconfirmed' if code == 'TOOL_FAILED' else 'open')
                if name:
                    issue['toolName'] = name
                context = self.current(snapshot, workspace, run, activity)
                self.assertEqual(context['mode'], wanted)
                middleware = AuthoritativeDeliveryMiddleware(lambda _: None, locale='en',
                    recovery_context=lambda: context)
                result = middleware.after_model({'messages': [AIMessage(content='The read did not complete.')]}, None)
                if wanted == 'continue':
                    self.assertEqual(context['failures'], [])
                    self.assertIsNone(result)
                else:
                    self.assertEqual(result['jump_to'], 'model')


    def test_chat_only_rejections_enter_repair_before_any_execution_exists(self):
        snapshot, workspace, run, activity = fixture()
        activity['issues'] *= 20
        context = self.current(snapshot, workspace, run, activity)
        self.assertEqual(context['mode'], 'repair')
        self.assertFalse(context['hasRelatedExecutionWork'])
        self.assertFalse(context['hasExecutionWork'])
        self.assertEqual(context['failures'][0]['code'], 'PRESERVE_WITHOUT_REFERENCE')
        self.assertEqual(context['failures'][0]['submission'], 'not_sent')
        self.assertEqual(context['failures'][0]['recovery'], 'repair')
        self.assertEqual(context['unknownNodeIds'], [])

    def test_foreign_goal_or_historical_chat_diagnostics_do_not_hijack_new_intent(self):
        snapshot, workspace, run, activity = fixture()
        for change in ({'goalId': 'old-goal'}, {'issues': [dict(activity['issues'][0], runId='old-chat')]},
                       {'issues': [dict(activity['issues'][0], runId=None)]}):
            with self.subTest(change=change):
                context = self.current(snapshot, workspace, run, dict(activity, **change))
                self.assertEqual(context['mode'], 'continue')
                self.assertEqual(context['failures'], [])

    def test_resume_reads_trigger_chat_diagnostics_but_not_sibling_chat(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'][0]['status'] = 'succeeded'
        run = dict(run, id='resume', operation='resume', parentRunId='chat')
        activity['issues'].append(dict(activity['issues'][0], id='tool:sibling:x', runId='sibling'))
        context = self.current(snapshot, workspace, run, activity)
        self.assertEqual([p['runId'] for p in context['failures']], ['chat'])

    def test_only_explicit_resolution_clears_known_rejection_and_never_unknown(self):
        for submission, wanted in [('not_sent', 'continue'), ('unknown', 'verify')]:
            snapshot, workspace, run, activity = fixture()
            activity['issues'][0].update(state='resolved', submission=submission)
            context = self.current(snapshot, workspace, run, activity)
            self.assertEqual(context['mode'], wanted)
            self.assertEqual(context['recoveredAttempts'], int(submission == 'not_sent'))

    def test_reading_or_unrelated_success_does_not_clear_rejected_call(self):
        snapshot, workspace, run, activity = fixture()
        snapshot['runs'].append({'id': 'other', 'parentRunId': 'chat', 'goalId': 'goal',
                                 'operation': 'execute', 'status': 'succeeded'})
        self.assertEqual(self.current(snapshot, workspace, run, activity)['mode'], 'repair')
        activity['issues'][0]['state'] = 'resolved'
        self.assertEqual(self.current(snapshot, workspace, run, activity)['mode'], 'continue')

    def test_safe_durable_diagnosis_does_not_copy_credentials_or_data_uris(self):
        snapshot, workspace, run, activity = fixture()
        activity['issues'][0]['message'] = 'Invalid ref Bearer private-token data:image/png;base64,AAAA api_key=private-key'
        context = self.current(snapshot, workspace, run, activity)
        self.assertEqual(context['mode'], 'repair')
        self.assertNotIn('private-token', str(context))
        self.assertNotIn('private-key', str(context))
        self.assertNotIn('base64,AAAA', str(context))


class PreflightNativeTests(unittest.TestCase):
    def test_current_admission_fence_is_not_revived_after_a_confirmed_new_submission(self):
        recovery = {'goalId': 'goal', 'goalStatus': 'active', 'hasRelatedExecutionWork': False,
                    'triggerRunIds': ['chat'], 'failures': []}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='chat', recovery_context=lambda: recovery,
            activity_context=lambda: {'goalId': 'goal', 'unresolvedSubmission': False, 'issues': [
                {'runId': 'chat', 'toolCallId': 'fence'}]})
        evidence = {'chat:fence': {'runId': 'chat', 'goalId': 'goal', 'toolCallId': 'fence',
            'toolName': 'run_nodes', 'state': 'open', 'admissionFence': True,
            'problem': {'code': 'EXECUTION_UNCONFIRMED', 'submission': 'unknown', 'message': 'Verify prior work', 'scope': 'a' * 64}}}
        middleware.preflight_evidence = evidence
        middleware._recovery()
        request = SimpleNamespace(state={'messages': [], 'preflight_evidence': evidence},
            tool_call={'name': 'run_nodes', 'id': 'accepted', 'args': {}})
        result = middleware.wrap_tool_call(request,
            lambda _: ToolMessage(content='{"runId":"new-run","status":"queued"}', tool_call_id='accepted'))
        self.assertIsInstance(result, Command)
        self.assertEqual(result.update['preflight_evidence']['chat:fence']['state'], 'resolved')
        self.assertIsNone(middleware.fenced_call)

    def test_ready_scope_rejection_keeps_dedicated_status_only_completion(self):
        import httpx
        from test_authoritative_completion import DeliveryService
        service = DeliveryService(self)
        service.workspace['goal']['plan'] = [{'id': 'original', 'title': 'Keep the saved plan'}]
        service.activity['issues'] = [{'id': 'tool:resume:bad-close', 'runId': 'resume', 'toolCallId': 'bad-close',
            'code': 'DELIVERY_SCOPE_CHANGED', 'message': 'The checked scope cannot be rewritten.',
            'submission': 'not_sent', 'state': 'open', 'phase': 'preflight'}]
        def reject_plan():
            if 'plan' in service.goal_updates[-1]:
                return httpx.Response(409, json={'error': {'code': 'DELIVERY_SCOPE_CHANGED',
                    'message': 'Keep the saved plan and retry status only.'}})
        service.before_update = reject_plan
        tools = build_team_tools(service.api, 'task', 'resume', None, lambda _: None, lambda: None)
        model = ScriptModel(replies=[AIMessage(content='', tool_calls=[{'name': 'update_task_goal', 'id': 'bad-close',
            'args': {'status': 'completed', 'plan': [{'id': 'rewrite'}]}}]),
            AIMessage(content='Plan kept'), AIMessage(content='The verified outputs are ready')])
        answer, _ = service.respond('Finish', tools=tools, model=model)
        self.assertEqual(answer, 'The verified outputs are ready')
        self.assertEqual(service.goal_updates[-1], {'parentRunId': 'resume', 'status': 'completed'})
        self.assertEqual(service.workspace['goal']['plan'], [{'id': 'original', 'title': 'Keep the saved plan'}])

    def test_native_goal_validation_error_requires_accepted_same_field_correction(self):
        import httpx
        snapshot, workspace, run, activity = fixture()
        activity['issues'] = []
        goals, events = [], []
        class API:
            def update_goal(self, task_id, payload):
                self_payload = dict(payload)
                goals.append(self_payload)
                if any(b['nodeId'] == 'missing' for b in payload.get('acceptance', {}).get('bindings', [])):
                    request = httpx.Request('POST', 'https://local.test/goal')
                    raise httpx.HTTPStatusError('not saved', request=request, response=httpx.Response(400,
                        request=request, json={'error': {'code': 'INVALID_ACCEPTANCE', 'message': 'Rejected'}}))
                return {'id': 'goal', 'status': payload['status']}
        tools = build_team_tools(API(), 'task', 'chat', None, lambda _: None, lambda: None)
        binding = {'itemId': 'output', 'nodeId': 'missing', 'output': 'images'}
        acceptance = {'schemaVersion': 1, 'revision': 1, 'sourceMessageIds': ['source'], 'bindings': [binding],
            'items': [{'id': 'output', 'description': 'Output', 'role': 'final', 'mediaType': 'image',
                       'expectedCount': 1, 'production': 'independent', 'checks': []}]}
        fixed = dict(acceptance, bindings=[dict(binding, nodeId='saved-node')])
        model = ScriptModel(replies=[AIMessage(content='', tool_calls=[{'name': 'update_task_goal',
            'id': 'bad-goal', 'args': {'acceptance': acceptance}}]), AIMessage(content='Done'),
            AIMessage(content='', tool_calls=[{'name': 'update_task_goal', 'id': 'unrelated-status', 'args': {'status': 'active'}}]),
            AIMessage(content='Done'), AIMessage(content='', tool_calls=[{'name': 'update_task_goal',
                'id': 'fixed-goal', 'args': {'acceptance': fixed}}]), AIMessage(content='Acceptance saved')])
        answer = DeepConversation(model, MemorySaver()).respond('goal-preflight', 'chat', 'Save the acceptance plan', [], [],
            tools, events.append, lambda: None, delivery_report_context=lambda _: None,
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity), locale='en')
        self.assertEqual(answer, 'Acceptance saved')
        self.assertEqual(len(goals), 3)
        for index in (2, 4):
            self.assertTrue(any(isinstance(m, HumanMessage) and str(m.id).startswith('recovery-feedback:')
                                for m in model._seen[index]))
        self.assertTrue(any(row.get('type') == 'tool.failed' and row.get('problem', {}).get('code') == 'INVALID_ACCEPTANCE'
                            for row in events))

    def test_authoritative_unknown_cannot_be_hidden_by_local_resolved_not_sent_evidence(self):
        local = {'runId': 'chat', 'goalId': 'goal', 'toolCallId': 'rejected', 'toolName': 'patch_workflow',
                 'state': 'resolved', 'problem': {'code': 'INVALID_ASSET', 'message': 'Invalid asset',
                 'scope': 'a' * 64, 'submission': 'not_sent'}}
        remote = {'goalId': 'goal', 'goalStatus': 'active', 'hasRelatedExecutionWork': False,
                  'mode': 'verify', 'failures': [{'code': 'TOOL_FAILED', 'submission': 'unknown',
                  'recovery': 'verify', 'runId': 'chat', 'toolCallId': 'rejected'}]}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, recovery_context=lambda: remote, run_id='chat')
        middleware.preflight_evidence = {'chat:rejected': local}
        self.assertEqual(middleware._recovery()['failures'][0]['submission'], 'unknown')

    def test_authoritative_resolved_issue_supersedes_stale_checkpoint_rejection(self):
        snapshot, workspace, run, activity = fixture()
        activity['issues'][0]['state'] = 'resolved'
        local = {'runId': 'chat', 'goalId': 'goal', 'toolCallId': 'rejected', 'toolName': 'patch_workflow',
                 'state': 'open', 'problem': {'code': 'INVALID_ASSET', 'message': 'Invalid asset',
                 'scope': 'a' * 64, 'submission': 'not_sent'}}
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='chat',
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity))
        result = middleware.after_model({'messages': [AIMessage(content='Corrected')],
                                         'preflight_evidence': {'chat:rejected': local}}, None)
        self.assertIsNone(result)

    def test_native_private_evidence_survives_stale_api_compaction_and_current_run_reopen(self):
        from deepagents import create_deep_agent
        snapshot, workspace, run, activity = fixture()
        activity['issues'] = []  # No emitted event or activity refresh is needed for feedback.
        commands, progress, graphs = [], [], []
        @tool
        def patch_workflow(expected_revision: int, operations: list[dict]) -> str:
            """Save only references whose declared version is correct."""
            value = operations[0]['data']['inputsValues']['references']['content'][0]
            if 'version' in value:
                raise ToolException(json.dumps({'submitted': False, 'problem': {
                    'code': 'INVALID_ASSET', 'message': 'Asset has no declared version.', 'submission': 'not_sent'}}))
            commands.append('saved')
            return 'Workflow patch saved\n{"commandId":"corrected-command","runSubmitted":false}'
        patch_workflow.handle_tool_error = True
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs)
            graphs.append(graph)
            return graph
        def call(ident, value):
            return AIMessage(content='', tool_calls=[{'name': 'patch_workflow', 'id': ident,
                'args': {'expected_revision': 32, 'operations': [{'type': 'update_node', 'id': 'image',
                    'data': {'inputsValues': {'references': {'type': 'constant', 'content': [value]}}}}]}}])
        kwargs = {'delivery_report_context': lambda _: None,
                  'recovery_context': lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity),
                  'locale': 'en'}
        saver = MemorySaver()
        model = ScriptModel(replies=[call('bad-edit', {'assetId': 'source', 'version': 1}),
            AIMessage(content='Done'), AIMessage(content='Done'), AIMessage(content='Done'),
            AIMessage(content='Still needs correction')])
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            DeepConversation(model, saver).respond('private-preflight', 'chat', 'Use my references', [], [],
                [patch_workflow], progress.append, lambda: None, **kwargs)
        self.assertTrue(any(isinstance(m, HumanMessage) and str(m.id).startswith('recovery-feedback:')
                            for m in model._seen[2]))
        checkpoint = saver.get_tuple({'configurable': {'thread_id': 'private-preflight:deep-chat'}})
        self.assertEqual(checkpoint.checkpoint['channel_values']['preflight_evidence']['chat:bad-edit']['state'], 'open')
        graphs[0].update_state({'configurable': {'thread_id': 'private-preflight:deep-chat'}},
            {'messages': Overwrite([HumanMessage(content='Compacted history; original task retained')])})
        reopened = ScriptModel(replies=[call('corrected-edit', {'assetId': 'source'}), AIMessage(content='References corrected')])
        answer = DeepConversation(reopened, saver).respond('private-preflight', 'chat', 'Continue', [], [],
            [patch_workflow], progress.append, lambda: None, **kwargs)
        self.assertEqual(answer, 'References corrected')
        self.assertEqual(commands, ['saved'])
        self.assertTrue(any(row.get('resolvesToolCallIds') == ['bad-edit'] and row.get('commandId') == 'corrected-command'
                            for row in progress))
        checkpoint = saver.get_tuple({'configurable': {'thread_id': 'private-preflight:deep-chat'}})
        self.assertEqual(checkpoint.checkpoint['channel_values']['preflight_evidence']['chat:bad-edit']['state'], 'resolved')

    def test_private_old_run_and_foreign_goal_do_not_force_ordinary_chat(self):
        for owner, goal in [('old-chat', 'goal'), ('chat', 'old-goal')]:
            recovery = {'goalId': 'goal', 'goalStatus': 'active', 'hasRelatedExecutionWork': False,
                        'triggerRunIds': ['chat'], 'failures': []}
            middleware = AuthoritativeDeliveryMiddleware(lambda _: None, run_id='chat', recovery_context=lambda: recovery)
            evidence = {'runId': owner, 'goalId': goal, 'state': 'open', 'toolCallId': 'bad',
                'problem': {'code': 'INVALID_ASSET', 'message': 'Invalid ref', 'submission': 'not_sent', 'scope': 'a' * 64}}
            self.assertIsNone(middleware.after_model({'messages': [AIMessage(content='Hello')],
                                                      'preflight_evidence': {'old': evidence}}, None))

    def test_same_rejection_with_new_call_ids_is_still_bounded_no_progress(self):
        snapshot, workspace, run, activity = fixture()
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, locale='en',
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity))
        for attempt in range(3):
            activity['issues'].append(dict(activity['issues'][0], id=f'tool:chat:again-{attempt}',
                                          toolCallId=f'again-{attempt}'))
            result = middleware.after_model({'messages': [AIMessage(content='Done')]}, None)
        self.assertNotIn('jump_to', result)

    def test_chat_only_unresolved_failures_jump_to_native_recovery_without_a_delivery_session(self):
        snapshot, workspace, run, activity = fixture()
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, locale='en',
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity))
        result = middleware.after_model({'messages': [AIMessage(content='All done')]}, None)
        self.assertIsNotNone(result, 'Current not-sent failure must prevent ordinary chat termination')
        self.assertEqual(result['jump_to'], 'model')
        self.assertIsInstance(result['messages'][0], HumanMessage)
        self.assertTrue(result['messages'][0].id.startswith('recovery-feedback:'))
        self.assertIn('PRESERVE_WITHOUT_REFERENCE', result['messages'][0].content)
        self.assertFalse(middleware.review_only)

    def test_waiting_review_stopped_and_ordinary_chat_keep_their_guards(self):
        snapshot, workspace, run, activity = fixture()
        for waiting in ({'waitingUser': True}, {'pending': True}):
            recovery = {'hasRelatedExecutionWork': False, 'failures': [{'submission': 'not_sent'}], **waiting}
            middleware = AuthoritativeDeliveryMiddleware(lambda _: None, recovery_context=lambda: recovery)
            self.assertNotIn('jump_to', middleware.after_model({'messages': [AIMessage(content='Wait')]}, None) or {})
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, review_only=True,
            recovery_context=lambda: {'hasRelatedExecutionWork': False, 'failures': [{'submission': 'not_sent'}]})
        self.assertNotIn('jump_to', middleware.after_model({'messages': [AIMessage(content='Reviewed')]}, None))
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None,
            recovery_context=lambda: {'hasRelatedExecutionWork': False, 'failures': [], 'goalStatus': 'active'})
        self.assertIsNone(middleware.after_model({'messages': [AIMessage(content='Hello')]}, None))
        workspace['goal']['status'] = 'stopped'
        with self.assertRaises(RunInterrupted):
            resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity)

    def test_unchanged_preflight_evidence_stops_after_existing_bounded_feedback(self):
        snapshot, workspace, run, activity = fixture()
        middleware = AuthoritativeDeliveryMiddleware(lambda _: None, locale='en',
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity))
        for attempt in range(3):
            result = middleware.after_model({'messages': [AIMessage(content='Done')]}, None)
            self.assertIsNotNone(result, 'Unresolved preflight evidence needs bounded feedback')
            if attempt < 2:
                self.assertEqual(result['jump_to'], 'model')
        self.assertNotIn('jump_to', result)
        self.assertIn('Automatic recovery', result['messages'][0].content)

    def test_real_sdk_feedback_corrects_current_not_sent_failure_then_submits_once(self):
        snapshot, workspace, run, activity = fixture()
        submissions = []
        @tool
        def run_nodes(valid: bool = False) -> str:
            """Submit the corrected local workflow."""
            if not valid:
                raise ToolException(json.dumps({'submitted': False, 'problem': {
                    'code': 'PRESERVE_WITHOUT_REFERENCE', 'message': 'A required reference is missing.',
                    'submission': 'not_sent'}}))
            submissions.append('accepted')
            activity['issues'][0]['state'] = 'resolved'
            return '{"runId":"accepted","status":"queued"}'
        run_nodes.handle_tool_error = True
        activity['issues'] = []
        def emit(progress):
            if progress.get('type') == 'tool.failed':
                _, _, _, persisted = fixture()
                activity['issues'] = persisted['issues']
        model = ScriptModel(replies=[AIMessage(content='', tool_calls=[{
            'name': 'run_nodes', 'args': {}, 'id': 'rejected'}]), AIMessage(content='All done'),
            AIMessage(content='', tool_calls=[{'name': 'run_nodes', 'args': {'valid': True}, 'id': 'corrected'}]),
            AIMessage(content='Corrected workflow submitted')])
        answer = DeepConversation(model, MemorySaver()).respond('preflight-native', 'chat', 'Continue my task', [], [],
            [run_nodes], emit, lambda: None, delivery_report_context=lambda _: None,
            recovery_context=lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity), locale='en')
        self.assertEqual(submissions, ['accepted'])
        self.assertEqual(answer, 'Corrected workflow submitted')
        self.assertEqual(len(model._seen), 4)
        self.assertTrue(any(isinstance(m, HumanMessage) and str(m.id).startswith('recovery-feedback:')
                            for m in model._seen[2]))

    def test_compacted_checkpoint_reopen_reads_persisted_current_call_diagnosis(self):
        from deepagents import create_deep_agent
        snapshot, workspace, run, activity = fixture()
        saver, graphs = MemorySaver(), []
        def capture(**kwargs):
            graph = create_deep_agent(**kwargs)
            graphs.append(graph)
            return graph
        kwargs = {'delivery_report_context': lambda _: None,
                  'recovery_context': lambda: resume_context(snapshot, workspace, run, activity_reader=lambda *_: activity),
                  'locale': 'en'}
        activity['issues'][0]['state'] = 'resolved'
        with patch('agent.conversation.create_deep_agent', side_effect=capture):
            DeepConversation(ScriptModel(replies=[AIMessage(content='Earlier response')]), saver).respond(
                'preflight-reopen', 'chat', 'Original task', [], [], [], lambda _: None, lambda: None, **kwargs)
        graphs[0].update_state({'configurable': {'thread_id': 'preflight-reopen:deep-chat'}},
                              {'messages': Overwrite([HumanMessage(content='Compacted history')])})
        activity['issues'][0]['state'] = 'open'
        model = ScriptModel(replies=[AIMessage(content='Done'), AIMessage(content='Done'),
                                    AIMessage(content='Done'), AIMessage(content='Work remains blocked')])
        DeepConversation(model, saver).respond('preflight-reopen', 'chat', 'Reopen checkpoint', [], [], [],
                                               lambda _: None, lambda: None, **kwargs)
        self.assertGreater(len(model._seen), 1, 'Persisted failure must survive compacted checkpoint reopen')
        self.assertTrue(any(isinstance(m, HumanMessage) and str(m.id).startswith('recovery-feedback:')
                            for m in model._seen[1]))


class GraphEditEvidenceTests(unittest.TestCase):
    def test_graph_scope_shared_contract_matches_fixed_api_vectors(self):
        cases = [
            ('patch_workflow', {'operations': [{'type': 'add_node', 'node': {
                'id': 'new-node', 'type': 'image.generate'}}]},
                '424b7214c66b210f0e1e92ed0d840702f68702b5d62dbadea621bef5b9a56b43'),
            ('connect_ports', {'source_id': 'condition', 'target_id': 'image', 'source_port_id': 'true'},
                '55ddb611a008081465d9e8ceb1beb4b9454a425e13ae1d51c10edfc7a8843131'),
            ('patch_workflow', {'operations': [{'type': 'set_edges', 'edges': [
                {'sourceNodeID': 'condition', 'targetNodeID': 'image', 'sourcePortID': 'true'}]}]},
                'd4406c2f679b988deb912f3c5936735e051afd3a4f6cba3f6b0e837aecf3e76b'),
        ]
        for name, args, expected in cases:
            with self.subTest(name=name, args=args):
                self.assertEqual(graph_edit_scope(name, args), expected)

    def test_new_node_correction_keeps_node_type_and_definition_version_identity(self):
        tracker = ToolEvidenceTracker()
        original = {'id': 'bad-add', 'name': 'patch_workflow', 'args': {'operations': [{
            'type': 'add_node', 'node': {'id': 'new-node', 'type': 'image.generate', 'definitionVersion': 1,
                'data': {'inputsValues': {}}}}]}}
        self.reject(tracker, original)
        for ident, kind, version in [('other-type', 'text.template', 1), ('other-version', 'image.generate', 2)]:
            corrected = {'id': ident, 'name': 'patch_workflow', 'args': {'operations': [{
                'type': 'add_node', 'node': {'id': 'new-node', 'type': kind, 'definitionVersion': version}}]}}
            tracker.start(corrected)
            result = tracker.finish(ident, 'patch_workflow', 'Workflow patch saved\n{"commandId":"other-command"}')
            self.assertNotIn('resolvesToolCallIds', result)
        fixed = {'id': 'fixed-add', 'name': 'patch_workflow', 'args': {'operations': [{
            'type': 'add_node', 'node': {'id': 'new-node', 'type': 'image.generate',
                'data': {'inputsValues': {'prompt': {'type': 'constant', 'content': 'Valid prompt'}},
                         'config': {'preserveReference': False}}}}]}}
        tracker.start(fixed)
        result = tracker.finish('fixed-add', 'patch_workflow', 'Workflow patch saved\n{"commandId":"fixed-command"}')
        self.assertEqual(result.get('resolvesToolCallIds'), ['bad-add'])

    def test_corrected_condition_port_keeps_same_connection_identity(self):
        tracker = ToolEvidenceTracker()
        original = {'id': 'missing-port', 'name': 'connect_ports',
                    'args': {'source_id': 'condition', 'target_id': 'image'}}
        self.reject(tracker, original)
        corrected = {'id': 'fixed-port', 'name': 'connect_ports',
                     'args': {'source_id': 'condition', 'target_id': 'image', 'source_port_id': 'true'}}
        tracker.start(corrected)
        result = tracker.finish('fixed-port', 'connect_ports', 'Workflow patch saved\n{"commandId":"fixed-command"}')
        self.assertEqual(result.get('resolvesToolCallIds'), ['missing-port'])

    def test_patch_edge_port_correction_keeps_endpoints_but_other_target_cannot_clear(self):
        tracker = ToolEvidenceTracker()
        original = {'id': 'bad-edges', 'name': 'patch_workflow', 'args': {'operations': [{
            'type': 'set_edges', 'edges': [{'sourceNodeID': 'condition', 'targetNodeID': 'image'}]}]}}
        self.reject(tracker, original)
        other = {'id': 'other-edge', 'name': 'patch_workflow', 'args': {'operations': [{
            'type': 'set_edges', 'edges': [{'sourceNodeID': 'condition', 'targetNodeID': 'other', 'sourcePortID': 'true'}]}]}}
        tracker.start(other)
        self.assertNotIn('resolvesToolCallIds', tracker.finish('other-edge', 'patch_workflow',
            'Workflow patch saved\n{"commandId":"other-command"}'))
        corrected = {'id': 'fixed-edges', 'name': 'patch_workflow', 'args': {'operations': [{
            'type': 'set_edges', 'edges': [{'sourceNodeID': 'condition', 'targetNodeID': 'image', 'sourcePortID': 'true'}]}]}}
        tracker.start(corrected)
        self.assertEqual(tracker.finish('fixed-edges', 'patch_workflow',
            'Workflow patch saved\n{"commandId":"fixed-command"}').get('resolvesToolCallIds'), ['bad-edges'])

    def call(self, ident, field='references', node='image', value=None, name='patch_workflow'):
        return {'id': ident, 'name': name, 'args': {'expected_revision': 1, 'operations': [{
            'type': 'update_node', 'id': node, 'data': {'inputsValues': {field: {
                'type': 'constant', 'content': value}}}}]}}

    def reject(self, tracker, call):
        tracker.start(call)
        return tracker.finish(call['id'], call['name'], json.dumps({'submitted': False,
            'problem': {'code': 'INVALID_ASSET', 'message': 'The asset reference is not valid.',
                        'submission': 'not_sent'}}), error=True)

    def test_command_backed_corrected_graph_edit_resolves_only_same_tool_target_and_fields(self):
        tracker = ToolEvidenceTracker()
        rejected = self.reject(tracker, self.call('invalid', value=[{'assetId': 'source', 'version': 1}]))
        self.assertEqual(rejected['problem']['submission'], 'not_sent')
        for call in (self.call('other-node', node='other'), self.call('other-field', field='prompt'),
                     self.call('other-tool', name='bind_input')):
            tracker.start(call)
            result = tracker.finish(call['id'], call['name'], 'Workflow patch saved\n{"commandId":"command"}')
            self.assertNotIn('resolvesToolCallIds', result)
        corrected = self.call('corrected', value=[{'assetId': 'source'}])
        corrected['args']['expected_revision'] = 3
        tracker.start(corrected)
        result = tracker.finish('corrected', 'patch_workflow', 'Workflow patch saved\n{"commandId":"valid-command","runSubmitted":false}')
        self.assertEqual(result['commandId'], 'valid-command')
        self.assertEqual(result['resolvesToolCallIds'], ['invalid'])
        self.assertEqual(result['resolutionScope'], rejected['problem']['scope'])
        self.assertNotIn('relatedRunId', result)

    def test_unknown_graph_write_and_unconfirmed_success_never_resolve(self):
        tracker = ToolEvidenceTracker()
        self.reject(tracker, self.call('invalid'))
        tracker.start(self.call('no-receipt'))
        result = tracker.finish('no-receipt', 'patch_workflow', 'Workflow patch saved')
        self.assertNotIn('resolvesToolCallIds', result)
        tracker.start(self.call('unknown'))
        result = tracker.finish('unknown', 'patch_workflow', 'Unexpected HTTP failure', error=True)
        self.assertEqual(result['problem']['submission'], 'unknown')
        tracker.start(self.call('corrected'))
        result = tracker.finish('corrected', 'patch_workflow', 'Workflow patch saved\n{"commandId":"command"}')
        self.assertEqual(result['resolvesToolCallIds'], ['invalid'])

    def test_structured_graph_rejection_is_failure_even_without_error_flag(self):
        tracker = ToolEvidenceTracker()
        tracker.start(self.call('invalid'))
        result = tracker.finish('invalid', 'patch_workflow', json.dumps({'submitted': False, 'problem': {
            'code': 'INVALID_TOOL_SCHEMA', 'message': 'The graph edit fields are invalid.', 'submission': 'not_sent'}}))
        self.assertEqual(result['type'], 'tool.failed')
        self.assertEqual(result['problem']['submission'], 'not_sent')


if __name__ == '__main__':
    unittest.main()

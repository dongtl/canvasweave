import copy
import json
import unittest
from types import SimpleNamespace

import httpx
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.conversation import DeepConversation
from agent.runtime import AgentRuntime
from agent.runtime_control import RunInterrupted
from agent.team_tools import build_team_tools
from test_execution_preflight import MODEL, constant
from test_execution_recovery import state
from test_tool_output_recovery import ScriptModel
from test_v2 import node


class DeliveryService:
    def __init__(self, case):
        self.case = case
        self.snapshot, self.workspace, self.run = state(status='succeeded')
        self.snapshot['task']['messages'] = []
        self.workspace['goal']['status'] = 'working'
        self.delivery = {'goalId': 'goal', 'status': 'ready', 'issues': [], 'items': [],
                         'scopeHash': 'a' * 64, 'acceptanceRevision': 1}
        self.goal_updates = []
        self.delivery_reads = 0
        self.before_delivery_read = lambda: None
        self.before_update = lambda: None
        self.api = BusinessAPI('http://offline.test', 'fixture', transport=httpx.MockTransport(self.handle))
        case.addCleanup(self.api.client.close)
        self.api.actions = lambda *args: None

    def handle(self, request):
        path = request.url.path.removeprefix('/internal/tasks/task')
        if request.method == 'GET':
            if path == '':
                return httpx.Response(200, json=self.snapshot)
            if path == '/workspace':
                return httpx.Response(200, json={**self.workspace, 'delivery': self.delivery})
            if path == '/delivery':
                self.delivery_reads += 1
                self.before_delivery_read()
                return httpx.Response(200, json=self.delivery)
        if request.method == 'POST' and path == '/goal':
            payload = json.loads(request.content)
            self.goal_updates.append(payload)
            response = self.before_update()
            if response is not None:
                return response
            self.workspace['goal']['status'] = payload['status']
            return httpx.Response(200, json=self.workspace['goal'])
        self.case.fail(f'Unexpected offline request: {request.method} {path}')

    def respond(self, text, locale='en'):
        model = ScriptModel(replies=[AIMessage(content=text) for _ in range(6)])
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = self.api
        runtime._agent_inputs = lambda *_: ({}, None)
        runtime._tools_v2 = lambda *_, **__: []
        self.events = []
        runtime._emit_conversation_event = lambda task_id, run_id, event: self.events.append(event)
        runtime._ensure_running = lambda *_: None
        runtime._delivery_reviewer = lambda *_: SimpleNamespace(review=lambda *_, **__: self.delivery)
        runtime.conversation = DeepConversation(model, MemorySaver())
        answer = runtime.chat('task', 'Resume delivery', self.run['id'], run={**self.run, 'locale': locale})
        return answer, len(model._seen)


class AuthoritativeCompletionTests(unittest.TestCase):
    def test_ready_resume_saves_status_once_and_preserves_model_details(self):
        for locale, explanation, open_status, label, checked in (
                ('en', 'The review covers the saved blue variant.', 'The goal is still open.', 'Before completion', 'marked complete'),
                ('zh', '本次审阅涵盖了已保存的蓝色版本。', '目标仍未结束。', '完成前', '目标已标记为完成')):
            with self.subTest(locale=locale):
                api = DeliveryService(self)
                answer, model_calls = api.respond(explanation + ' ' + open_status, locale)
                self.assertEqual(api.goal_updates, [{'parentRunId': 'resume', 'status': 'completed'}])
                self.assertEqual(api.workspace['goal']['status'], 'completed')
                self.assertEqual(model_calls, 1)
                self.assertNotIn(open_status, answer)
                self.assertIn(checked, answer)
                notes = [e['text'] for e in api.events if e['type']=='status' and label in e.get('text','')]
                self.assertEqual(len(notes), 1)
                self.assertIn(explanation, notes[0])
                self.assertIn(open_status, notes[0])
                self.assertEqual(''.join(e['text'] for e in api.events if e['type']=='text.delta'), answer)

    def test_unrelated_chat_does_not_inherit_previous_execution_bookkeeping(self):
        api = DeliveryService(self)
        api.run = {'id': 'new-chat', 'operation': 'chat', 'goalId': 'goal'}
        explanation = 'The palette uses cobalt and cream.'
        answer, model_calls = api.respond(explanation)
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 1)
        self.assertEqual(answer, explanation)

    def test_pre_completion_trace_retains_long_text_in_bounded_redacted_events(self):
        api = DeliveryService(self)
        original = 'The goal was open. ' + 'Details on the saved version. ' * 200 + 'Bearer private-key END'
        answer, calls = api.respond(original)
        notes = [event['text'] for event in api.events if event.get('toolName') == 'delivery.pre_completion_note']
        self.assertEqual(calls, 1)
        self.assertTrue(all(len(note) <= 4200 for note in notes))
        self.assertEqual(''.join(note.split('\n', 1)[1] for note in notes), original.replace('Bearer private-key', '[REDACTED]'))
        self.assertNotIn('The goal was open.', answer)

    def test_failed_close_reports_checks_passed_and_the_goal_still_open(self):
        for locale, claim, checked, open_status in (
                ('en', 'The task is complete.', 'delivery checks have passed', 'goal remains open'),
                ('zh', '本次任务全部完成。', '验收已通过', '目标仍未结束')):
            with self.subTest(locale=locale):
                api = DeliveryService(self)
                api.before_update = lambda: httpx.Response(503, text='private upstream response')
                answer, model_calls = api.respond(claim, locale)
                self.assertEqual(api.goal_updates, [{'parentRunId': 'resume', 'status': 'completed'}])
                self.assertEqual(api.workspace['goal']['status'], 'working')
                self.assertEqual(model_calls, 1)
                self.assertIn(checked, answer)
                self.assertIn(open_status, answer)
                self.assertNotIn(claim, answer)
                self.assertNotIn('private upstream response', answer)

    def test_latest_manual_edit_invalidates_ready_evidence_before_closure(self):
        api = DeliveryService(self)

        def manually_edit():
            if api.delivery_reads == 2:
                api.delivery.update(status='not_checked', scopeHash='b' * 64,
                                    issues=[{'code': 'CURRENT_INPUTS', 'message': 'The saved image has outdated inputs.'}])

        api.before_delivery_read = manually_edit
        answer, model_calls = api.respond('All outputs are ready.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 1)
        self.assertIn('outdated inputs', answer)
        self.assertNotIn('checks have passed', answer)

    def test_concurrent_execution_rejection_uses_the_fresh_pending_state(self):
        api = DeliveryService(self)

        def queue_execution():
            api.snapshot['runs'].append({'id': 'new', 'operation': 'execute', 'status': 'queued', 'goalId': 'goal'})
            api.delivery.update(status='waiting_run', scopeHash='b' * 64)
            return httpx.Response(409, json={'error': {'code': 'GOAL_NOT_READY', 'message': 'Execution is queued.'}})

        api.before_update = queue_execution
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(len(api.goal_updates), 1)
        self.assertEqual(model_calls, 1)
        self.assertIn('queued', answer)
        self.assertNotIn('Everything is complete.', answer)
        self.assertNotIn('checks have passed', answer)

    def test_stop_during_close_interrupts_and_preserves_existing_outputs(self):
        api = DeliveryService(self)

        def stop():
            api.workspace['goal']['status'] = 'stopped'
            return httpx.Response(409, json={'error': {'code': 'GOAL_STOPPED', 'message': 'Stopped.'}})

        api.before_update = stop
        with self.assertRaises(RunInterrupted):
            api.respond('Everything is complete.')
        self.assertEqual(len(api.goal_updates), 1)
        self.assertEqual(api.snapshot['nodeRuns'][0]['status'], 'succeeded')

    def test_a_ready_report_does_not_close_a_review_only_turn(self):
        api = DeliveryService(self)
        api.run['deliveryReview'] = {'mode': 'full'}
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 1)
        self.assertIn('delivery checks have passed', answer)
        self.assertNotIn('Everything is complete.', answer)

    def test_unknown_submission_blocks_close_even_if_the_report_is_ready(self):
        api = DeliveryService(self)
        api.snapshot['nodeRuns'][0]['modelReceipt'] = {'submission': 'unknown'}
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 1)
        self.assertIn('submission outcome needs verification', answer)
        self.assertNotIn('Everything is complete.', answer)

    def test_open_question_blocks_close_and_preserves_the_persisted_question(self):
        api = DeliveryService(self)
        api.workspace['goal']['questions'] = [{'id': 'question', 'status': 'open', 'text': 'What font should I use?'}]
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 1)
        self.assertIn('What font should I use?', answer)
        self.assertNotIn('Everything is complete.', answer)


class ToolDiagnosticsTests(unittest.TestCase):
    def test_scope_diagnostics_survive_real_tool_event_and_restored_checkpoint(self):
        details = {'submission': 'not_sent', 'currentStatus': 'ready', 'requestedStatus': 'not_checked',
                   'currentScopeHash': 'a' * 64, 'requestedScopeHash': 'b' * 64, 'changedFields': ['plan'],
                   'nextAction': 'retry_status_only_or_review_changed_scope'}
        message = 'The requested plan changes the previously verified scope.'
        requests = []

        def reject(request):
            requests.append(json.loads(request.content))
            return httpx.Response(409, json={'error': {'code': 'DELIVERY_SCOPE_CHANGED', 'message': message,
                'details': {**details, 'providerRequest': 'private payload'}}})

        api = BusinessAPI('http://offline.test', 'fixture', transport=httpx.MockTransport(reject))
        self.addCleanup(api.client.close)
        tools = build_team_tools(api, 'task', 'run', None, lambda _: None, lambda: None)
        model = ScriptModel(replies=[AIMessage(content='', tool_calls=[{'id': 'scope', 'name': 'update_task_goal',
            'args': {'status': 'completed', 'plan': [{'id': 'rewrite'}]}}]), AIMessage(content='Plan was kept.')])
        events, saver = [], MemorySaver()
        DeepConversation(model, saver).respond('task', 'run', 'Continue', [], [], tools, events.append, lambda: None)
        problem = next(event['problem'] for event in events if event['type'] == 'tool.failed')
        self.assertEqual(problem['code'], 'DELIVERY_SCOPE_CHANGED')
        self.assertEqual(problem['message'], message)
        self.assertEqual(problem['submission'], 'not_sent')
        self.assertEqual(problem['details'], details)
        restored = ScriptModel(replies=[AIMessage(content='Previous outputs remain available.')])
        DeepConversation(restored, saver).respond('task', 'followup', 'Check prior attempt', [], [], [],
                                                   lambda _: None, lambda: None)
        feedback = next(item for item in restored._seen[0] if isinstance(item, ToolMessage))
        self.assertIn('retry_status_only_or_review_changed_scope', feedback.content)
        self.assertNotIn('private payload', feedback.content)
        self.assertEqual(len(requests), 1)

    def test_known_admission_validator_rejection_has_its_api_code_and_unsent_evidence(self):
        graph = {'schemaVersion': 2, 'edges': [], 'nodes': [node('image', 'image.generate',
                 {'prompt': constant('Blue square')}, {'size': '1024x1024', 'preserveReference': False})]}
        snapshot = {'task': {'id': 'task', 'revision': 1, 'graph': graph}, 'assets': []}

        def reject(request):
            if request.method == 'GET':
                return httpx.Response(200, json=copy.deepcopy(snapshot))
            self.assertTrue(request.url.path.endswith('/runs'))
            return httpx.Response(400, json={'error': {'code': 'PLAN_STEP_NOT_FOUND',
                                  'message': 'The associated plan step no longer exists.'}})

        api = BusinessAPI('http://offline.test', 'fixture', transport=httpx.MockTransport(reject))
        self.addCleanup(api.client.close)
        tools = build_canvas_tools(api, 'task', 'run', lambda _: None, lambda: None, image_model_id=MODEL)
        model = ScriptModel(replies=[AIMessage(content='', tool_calls=[{'id': 'rejected', 'name': 'run_nodes',
            'args': {'expected_revision': 1, 'step_id': 'old'}}]), AIMessage(content='I will check the current plan.')])
        events = []
        DeepConversation(model, MemorySaver()).respond('task', 'run', 'Continue', [], [], tools, events.append, lambda: None)
        problem = next(event['problem'] for event in events if event['type'] == 'tool.failed')
        self.assertEqual(problem['code'], 'PLAN_STEP_NOT_FOUND')
        self.assertEqual(problem['submission'], 'not_sent')
        self.assertEqual(problem['message'], 'The associated plan step no longer exists.')


if __name__ == '__main__':
    unittest.main()

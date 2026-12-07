import copy
import json
import unittest
from types import SimpleNamespace

import httpx
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from langchain_core.tools import tool
from pydantic import PrivateAttr

from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools
from agent.conversation import DeepConversation
from agent.model_context import ModelContext
from unittest.mock import patch
from agent.runtime import AgentRuntime
from agent.runtime_control import RunInterrupted
from agent.team_tools import build_team_tools
from test_execution_preflight import MODEL, constant
from test_execution_recovery import state
from test_tool_output_recovery import ScriptModel
from test_v2 import node


def restored_messages(saver):
    model = ScriptModel(replies=[AIMessage(content='Thanks')])
    DeepConversation(model, saver).respond('task', 'next', 'Continue the conversation', [], [], [], lambda _: None, lambda: None)
    return model._seen[0]


class DeliveryService:
    def __init__(self, case):
        self.case = case
        self.snapshot, self.workspace, self.run = state(status='succeeded')
        self.snapshot['task']['messages'] = []
        self.workspace['goal']['status'] = 'working'
        self.delivery = {'goalId': 'goal', 'status': 'ready', 'issues': [], 'items': [],
                         'scopeHash': 'a' * 64, 'acceptanceRevision': 1}
        self.goal_updates = []
        self.activity = {'goalId':'goal','issues':[], 'unresolvedSubmission':False,
                         'resolvedIssueCount':0, 'reportSignature':'3'*64}
        self.delivery_reads = 0
        self.before_delivery_read = lambda: None
        self.before_update = lambda: None
        self.api = BusinessAPI('http://offline.test', 'fixture', transport=httpx.MockTransport(self.handle))
        case.addCleanup(self.api.client.close)
        self.api.actions = lambda *args, **kwargs: None

    def handle(self, request):
        path = request.url.path.removeprefix('/internal/tasks/task')
        if path == '/api/tasks/task/activities/goal:goal':
            return httpx.Response(200, json=self.activity)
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
        if request.method == 'POST' and path == '/actions':
            return self.save_message(json.loads(request.content))
        self.case.fail(f'Unexpected offline request: {request.method} {path}')

    def respond(self, text, locale='en', *, summary=None, tools=(), model=None, saver=None, capabilities=None):
        model = model or ScriptModel(replies=[AIMessage(content=text), summary or AIMessage(content='')])
        self.model = model
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = self.api
        runtime._agent_inputs = lambda *_: ({}, None)
        runtime._tools_v2 = lambda *_, **__: list(tools)
        self.events = []
        runtime._emit_conversation_event = lambda task_id, run_id, event: self.events.append(event)
        runtime._ensure_running = lambda *_: None
        runtime._delivery_reviewer = lambda *_: SimpleNamespace(review=lambda *_, **__: self.delivery)
        runtime.conversation = DeepConversation(model, saver or MemorySaver(), capabilities)
        answer = runtime.chat('task', 'Resume delivery', self.run['id'], run={**self.run, 'locale': locale})
        return answer, len(model._seen)


class AuthoritativeCompletionTests(unittest.TestCase):
    def test_english_fallback_translates_only_the_platform_reference_finding(self):
        api = DeliveryService(self)
        finding = '至少一张交付图没有可核对的实际参考图'
        author_note = '用户标注：保持这段原文。'
        api.delivery.update(status='not_checked', items=[{'description':'Cover art','outputs':[], 'checks':[
            {'id':'look','kind':'visual','scope':'sources','description':'Reference match','verdict':'not_checked',
             'findings':[author_note, finding, finding], 'systemFindingCode':'ACTUAL_REFERENCE_MISSING'}]}])
        api.workspace['goal']['questions'] = [{'status':'open','text':'Which cover should I use?'}]
        answer,_ = api.respond('Checking.')
        self.assertIn(author_note, answer)
        self.assertEqual(answer.count(finding), 1)  # The identically worded authored observation remains.
        self.assertIn('reference image', answer)

    def test_signed_write_retries_without_publishing_a_stale_reply_or_replaying_work(self):
        api, saver = DeliveryService(self), MemorySaver()
        del api.api.actions  # Exercise the production HTTP client and its optimistic retry.
        attempts, saved = [], []
        def write(payload):
            attempts.append(payload)
            if len(attempts) == 1:
                api.activity.update(reportSignature='4'*64, unresolvedSubmission=True)
            evidence = payload.get('expectedSummaryEvidence')
            if evidence and evidence['signature'] != api.activity['reportSignature']:
                return httpx.Response(409, json={'error':{'code':'TASK_SUMMARY_STALE'}})
            saved.append(payload['message']['text'])
            return httpx.Response(200, json={'task':api.snapshot['task']})
        api.save_message = write
        answer, model_calls = api.respond('Checking', saver=saver,
                                           summary=AIMessage(content='The edition is ready for release.'))
        self.assertEqual(len(attempts), 2)
        self.assertEqual([p['expectedSummaryEvidence'] for p in attempts],
                         [{'goalId':'goal','signature':c*64} for c in ('3','4')])
        self.assertTrue(all(p['operations'] == [] for p in attempts))
        self.assertEqual(saved, [answer])
        self.assertNotIn('ready for release', answer)
        self.assertIn('needs verification', answer)
        self.assertEqual(model_calls, 2)
        self.assertEqual(len(api.goal_updates), 1)
        self.assertEqual([e['text'] for e in api.events if e['type']=='text.delta'], saved)
        history = restored_messages(saver)
        self.assertEqual(next(m.text for m in reversed(history) if isinstance(m, AIMessage)), answer)
        marker = next(e for e in api.events if e.get('toolName') == 'delivery.task_summary')
        self.assertEqual(marker['summaryEvidence'], attempts[-1]['expectedSummaryEvidence'])

    def test_signed_facts_change_before_save_replaces_the_model_text_and_marker_together(self):
        api = DeliveryService(self)
        def commit(task, build, message, **kwargs):
            api.activity.update(reportSignature='4'*64, unresolvedSubmission=True)
            build(api.snapshot)
        api.api.actions = commit
        answer, calls = api.respond('Checking', summary=AIMessage(content='The files are ready for release.'))
        self.assertEqual(calls, 2)
        facts = json.loads(api.model._seen[-1][-1].text.split('\n',1)[1])
        self.assertEqual(facts['reportSignature'], '3'*64)
        self.assertNotIn('ready for release', answer)
        self.assertIn('needs verification', answer)
        marker = next(e for e in api.events if e.get('toolName') == 'delivery.task_summary')
        self.assertEqual(marker['summaryEvidence'], {'goalId':'goal','signature':'4'*64})

    def test_generic_outputs_count_real_files_and_document_text_once(self):
        api = DeliveryService(self)
        api.snapshot['runs'][0]['imageNodeIds'] = []
        rows = [('input', {'text':'','files':[],'data':{}}),
                ('condition', {'value':True}),
                ('document.extract', {'text':'The technical brief', 'files':[],
                    'data':{'blocks':[{'text':'The technical brief'}], 'warnings':[]}}),
                ('tool.export', {'file':{'assetId':'zip','version':1}}),
                ('output', {'value':{'assetId':'zip','version':1}})]
        api.snapshot['task']['graph']['nodes'] = [{'id':str(i),'type':kind,'data':{'label':kind}}
                                                 for i,(kind,_) in enumerate(rows)]
        api.snapshot['nodeRuns'] = [{'id':str(i),'nodeId':str(i),'nodeType':kind,'runId':'child',
            'status':'succeeded','outputs':outputs} for i,(kind,outputs) in enumerate(rows)]
        api.snapshot['assets'] = [{'id':'zip','kind':'export','filename':'Release.zip','mimeType':'application/zip','version':1}]
        api.workspace['goal'].update(status='waiting_user',questions=[{'status':'open','text':'Is this the release edition?'}])
        _, calls = api.respond('Working', summary=AIMessage(content='The brief and release archive are saved.'))
        facts = json.loads(api.model._seen[-1][-1].text.split('\n',1)[1])
        self.assertEqual(calls, 2)
        self.assertEqual(facts['outputCount'], 2)
        self.assertEqual({row['kind'] for row in facts['locations']}, {'text/plain','application/zip'})

    def test_unchecked_structural_check_and_user_authored_question_read_naturally_in_english(self):
        api = DeliveryService(self)
        api.delivery.update(status='needs_plan',issues=[{'code':'BINDING_MISSING','message':'交付项缺少绑定'}],
            items=[{'description':'PDF','outputs':[],'checks':[{'kind':'structural','rule':'count',
                'description':'产物数量符合验收清单','verdict':'not_checked','findings':[]}]}])
        api.workspace['goal']['questions'] = [{'status':'open','text':'Should I keep MY_REPORT.pdf?'}]
        answer,_ = api.respond('Ready.')
        self.assertNotIn('产物数量符合验收清单',answer)
        self.assertIn('count',answer.lower())
        self.assertIn('not been checked',answer)
        self.assertIn('Should I keep MY_REPORT.pdf?', answer)

    def test_authoritative_recovered_delegate_does_not_reenter_repair_or_block_closure(self):
        api = DeliveryService(self)
        for ident, status in [('failed-delegate','failed'),('retried-delegate','succeeded')]:
            api.snapshot['runs'].append({'id':ident,'goalId':'goal','parentRunId':'resume',
                'operation':'delegate','agentTaskId':'edition','status':status})
        api.activity = {'goalId':'goal','unresolvedSubmission':False,'resolvedIssueCount':1, 'issues':[
            {'id':'failed-delegate','runId':'failed-delegate','state':'resolved','submission':'local'}]}
        answer, calls = api.respond('The specialist finished the edition.', summary=AIMessage(content='The edition is ready.'))
        self.assertEqual(api.goal_updates, [{'parentRunId':'resume','status':'completed'}])
        self.assertEqual(calls, 2)
        self.assertEqual(answer, 'The edition is ready.')
        facts = json.loads(api.model._seen[-1][-1].text.split('\n',1)[1])
        self.assertEqual(facts['recoveredAttempts'], 1)
        self.assertEqual(facts['failures'], [])

    def test_project_dispatch_fence_uses_current_activity_until_original_run_is_settled(self):
        for unsettled in (True, False):
            with self.subTest(unsettled=unsettled):
                api = DeliveryService(self)
                api.run = {'id':'chat', 'operation':'chat','goalId':'goal'}
                api.snapshot['runs'] = [{'id':'prior', 'goalId':'other','operation':'execute','status':'unknown'}]
                api.snapshot['nodeRuns'] = []
                api.activity = {'goalId':'goal','unresolvedSubmission':unsettled,'resolvedIssueCount':0,
                    'issues':[{'runId':'chat','toolCallId':'fence','code':'EXECUTION_UNCONFIRMED','needsUserAction':unsettled}]}
                @tool
                def run_nodes() -> str:
                    """Read a refused admission receipt for an existing submission."""
                    return json.dumps({'submitted':False,'problem':{'code':'EXECUTION_UNCONFIRMED','submission':'unknown'}})
                model = ScriptModel(replies=[AIMessage(content='',tool_calls=[{'name':'run_nodes','args':{},'id':'fence'}]),
                    AIMessage(content='No work remains.'),AIMessage(content='')])
                answer, calls = api.respond('Continue', tools=[run_nodes], model=model)
                self.assertEqual(calls, 3)
                facts = json.loads(model._seen[-1][-1].text.split('\n',1)[1])
                self.assertEqual(facts['unknownSubmission'], unsettled)
                self.assertEqual(facts['admissionStatus'], 'not_submitted')
                self.assertEqual(facts['snapshotOf'], {'runId':'chat','goalId':'goal'})
                self.assertIn('new run', answer)
                self.assertNotIn('No work remains', answer)
                self.assertEqual(api.goal_updates, [])

    def test_summary_adapts_to_native_input_budget_with_a_count_of_omitted_checks(self):
        api = DeliveryService(self)
        api.delivery['items'] = [{'description':'Print edition', 'checks':[
            {'description':'Color coverage ' * 18, 'verdict':'passed', 'findings':['Compared on the proof sheet. ' * 8]}
            for _ in range(100)], 'outputs':[]}]
        from agent.model_context import ModelContextMiddleware
        with patch.object(ModelContextMiddleware, '_input_budget',
                          lambda _, request: 1050 if not request.tools else 100000):
            _, calls = api.respond('Checking', summary=AIMessage(content='The proof is ready.'))
        self.assertEqual(calls, 2)
        facts = json.loads(api.model._seen[-1][-1].text.split('\n',1)[1])
        self.assertEqual(facts['checkCounts'], {'passed':100})
        self.assertLess(len(facts['checks']), 8)

    def test_explicitly_saved_completion_also_locks_the_very_next_model_request(self):
        recovery = {'goalStatus':'working','hasRelatedExecutionWork':True}
        writes = []
        @tool
        def update_task_goal(status: str) -> str:
            """Persist the current goal status."""
            recovery['goalStatus'] = status
            return status
        @tool
        def mutate_after_completion() -> str:
            """A mutation which was never requested."""
            writes.append(True)
            return 'mutated'
        model = ScriptModel(replies=[
            AIMessage(content='', tool_calls=[{'id':'save','name':'update_task_goal','args':{'status':'completed'}}]),
            AIMessage(content='', tool_calls=[{'id':'wrong','name':'mutate_after_completion','args':{}}]),
            AIMessage(content='Another turn')])
        answer = DeepConversation(model, MemorySaver()).respond('finish','run','Finish',[],[],
            [update_task_goal, mutate_after_completion], lambda _:None, lambda:None, locale='en',
            recovery_context=lambda:recovery)
        self.assertEqual(writes, [])
        self.assertIn('complete', answer)
        self.assertEqual(len(model._seen), 2)

    def test_summary_of_large_prior_note_fits_without_compacting_or_dropping_checkpoint(self):
        api, saver = DeliveryService(self), MemorySaver()
        long_note = 'Detailed notes on the working files. ' * 9000
        answer, calls = api.respond(long_note, summary=AIMessage(content='The files are ready on the canvas.'),
                                    capabilities=ModelContext(60000, 30000), saver=saver)
        self.assertEqual(calls, 2)
        self.assertEqual(answer, 'The files are ready on the canvas.')
        messages = restored_messages(saver)
        self.assertTrue(any(m.text == long_note for m in messages))

    def test_summary_is_one_tool_free_call_and_restored_turn_can_use_tools(self):
        seen = []
        @tool
        def submit_job() -> str:
            """Start a test job."""
            seen.append(True)
            return 'Started'
        call = AIMessage(content='', tool_calls=[{'name':'submit_job','args':{},'id':'forbidden'}])
        malformed = AIMessage(content='', invalid_tool_calls=[{'name':'submit_job','args':'{','id':'invalid'}])
        raw_block = AIMessage(content=[{'type':'text','text':'I am calling the tool.'},
            {'type':'tool_use','id':'block','name':'submit_job','input':{}}])
        for reply in (call, malformed, raw_block):
            with self.subTest(reply=reply):
                class BoundModel(ScriptModel):
                    _toolsets: list = PrivateAttr(default_factory=list)
                    def bind_tools(self, tools, **kwargs):
                        return self.bind(bound_names=[item.name for item in tools])
                    def _generate(self, messages, **kwargs):
                        self._toolsets.append(kwargs.get('bound_names', []))
                        return super()._generate(messages, **kwargs)
                model = BoundModel(replies=[AIMessage(content='First pass'), reply])
                api, saver = DeliveryService(self), MemorySaver()
                answer, calls = api.respond('First pass', tools=[submit_job], model=model, saver=saver)
                self.assertEqual(calls, 2)
                self.assertIn('submit_job', model._toolsets[0])
                self.assertEqual(model._toolsets[1], [])
                self.assertIn('complete', answer)
                self.assertNotIn('First pass', answer)
                self.assertEqual(seen, [])
                next_model = ScriptModel(replies=[call, AIMessage(content='Job started')])
                next_reply = DeepConversation(next_model, saver).respond(
                    'task', 'new', 'Now start a job', [], [], [submit_job], lambda _:None, lambda:None)
                self.assertEqual(next_reply, 'Job started')
                self.assertEqual(seen, [True])
                self.assertFalse(any(m.tool_calls or m.invalid_tool_calls for m in next_model._seen[0]
                                     if isinstance(m, AIMessage)))
                seen.clear()

    def test_edit_while_summarizing_discards_the_superseded_summary(self):
        api = DeliveryService(self)
        class EditDuringSummary(ScriptModel):
            def _generate(self, messages, **kwargs):
                if self._seen:
                    api.delivery.update(status='not_checked', scopeHash='edited',
                        issues=[{'code':'REFERENCE_COVERAGE_SOURCES_REQUIRED',
                                 'message':'internal inputItemIds missing'}])
                return super()._generate(messages, **kwargs)
        model = EditDuringSummary(replies=[AIMessage(content='First pass'), AIMessage(content='The file is ready.')])
        answer, calls = api.respond('First pass', model=model)
        self.assertEqual(calls, 2)
        self.assertNotIn('The file is ready.', answer)
        self.assertNotIn('inputItemIds', answer)
        self.assertIn('source', answer.lower())

    def test_summary_provider_error_uses_verified_facts_and_saved_question(self):
        api = DeliveryService(self)
        api.workspace['goal']['questions'] = [{'status':'open','text':'Which aspect ratio do you prefer?'}]
        class Outage(ScriptModel):
            def _generate(self, messages, **kwargs):
                if self._seen:
                    self._seen.append(messages)
                    raise RuntimeError('private connection credentials')
                return super()._generate(messages, **kwargs)
        model = Outage(replies=[AIMessage(content='Everything is done.')])
        answer, calls = api.respond('First pass', model=model)
        self.assertEqual(calls, 2)
        self.assertEqual(api.goal_updates, [])
        self.assertIn('Which aspect ratio do you prefer?', answer)
        self.assertNotIn('private', answer)
        self.assertNotIn('Everything is done.', answer)

    def test_non_image_tasks_explain_saved_results_and_real_pending_decision(self):
        for node_type, name, mime in [('compose', 'Spring layout.png', 'image/png'),
                                      ('document.extract', 'Source notes.txt', 'text/plain'),
                                      ('export', 'Edition.zip', 'application/zip')]:
            with self.subTest(node_type=node_type):
                api = DeliveryService(self)
                api.snapshot['runs'][0]['imageNodeIds'] = []
                api.snapshot['task']['graph']['nodes'] = [{'id':'saved', 'data':{'label':'Editorial result'}}]
                api.snapshot['assets'] = [{'id':'file','kind':'export','filename':name,'mimeType':mime,'version':2}]
                api.snapshot['nodeRuns'][0].update(nodeId='saved', nodeType=node_type,
                                                   outputs={'result':{'assetId':'file'}})
                api.workspace['goal'].update(status='waiting_user',questions=[{'status':'open','text':'Which edition should I deliver?'}])
                author_summary = f'I saved {name} at Editorial result. Which edition should I deliver?'
                answer, calls = api.respond('Working', summary=AIMessage(content=author_summary))
                facts = json.loads(api.model._seen[-1][-1].text.split('\n', 1)[1])
                self.assertEqual(facts['locations'][0]['name'], name)
                self.assertEqual(facts['locations'][0]['location'], 'Editorial result')
                self.assertEqual(facts['questions'], ['Which edition should I deliver?'])
                self.assertEqual(answer, author_summary)
                self.assertEqual(calls, 2)
                self.assertEqual(api.goal_updates, [])

    def test_plain_followup_does_not_inherit_an_old_open_question_or_pending_run(self):
        api = DeliveryService(self)
        api.run = {'id':'ordinary','operation':'chat','goalId':'goal'}
        api.workspace['goal']['questions'] = [{'status':'open','text':'Pick a format?'}]
        answer, calls = api.respond('Cobalt is a deep blue.')
        self.assertEqual(answer, 'Cobalt is a deep blue.')
        self.assertEqual(calls, 1)
        self.assertFalse(any(e.get('toolName') == 'delivery.task_summary' for e in api.events))

    def test_ready_resume_saves_status_once_and_preserves_model_details(self):
        for locale, explanation, open_status, label, checked in (
                ('en', 'The review covers the saved blue variant.', 'The goal is still open.', 'Before completion', 'marked complete'),
                ('zh', '本次审阅涵盖了已保存的蓝色版本。', '目标仍未结束。', '完成前', '目标已标记为完成')):
            with self.subTest(locale=locale):
                api = DeliveryService(self)
                api.delivery['items'] = [{'id': 'v', 'description': 'Cobalt edition',
                    'outputs': [{'nodeId': 'paint', 'assetId': 'asset', 'output': 'image',
                                 'mimeType': 'image/png', 'version': 1}], 'checks': []}]
                answer, model_calls = api.respond(explanation + ' ' + open_status, locale,
                                                    summary=AIMessage(content=explanation))
                self.assertEqual(api.goal_updates, [{'parentRunId': 'resume', 'status': 'completed'}])
                self.assertEqual(api.workspace['goal']['status'], 'completed')
                self.assertEqual(model_calls, 2)
                self.assertEqual(answer, explanation)
                facts = json.loads(api.model._seen[-1][-1].text.split('\n', 1)[1])
                self.assertEqual(facts['goalStatus'], 'completed')
                self.assertEqual(facts['deliveryStatus'], 'ready')
                self.assertIn('Cobalt edition', str(facts['outputs']))
                self.assertIn(explanation, str(api.model._seen[-1]))
                self.assertTrue(any(e.get('toolName') == 'delivery.task_summary' for e in api.events))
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
        self.assertFalse(any(e.get('toolName') == 'delivery.task_summary' for e in api.events))

    def test_edit_between_model_and_message_commit_refreshes_saved_text_and_checkpoint(self):
        api, saver, saved = DeliveryService(self), MemorySaver(), []
        def commit(task, build, message, **kwargs):
            api.delivery.update(status='not_checked', scopeHash='changed')
            build(api.snapshot)
            self.assertFalse(any(e.get('toolName') == 'delivery.task_summary' for e in api.events))
            saved.append(message['text'])
        api.api.actions = commit
        answer, calls = api.respond('First pass', summary=AIMessage(content='The approved file is ready.'), saver=saver)
        self.assertEqual(calls, 2)
        self.assertEqual(saved, [answer])
        self.assertNotIn('The approved file is ready.', answer)
        self.assertIn('incomplete', answer)
        history = restored_messages(saver)
        self.assertEqual(next(m.text for m in reversed(history) if isinstance(m, AIMessage)), answer)

    def test_pre_completion_trace_retains_long_text_in_bounded_redacted_events(self):
        api = DeliveryService(self)
        original = 'The goal was open. ' + 'Details on the saved version. ' * 200 + 'Bearer private-key END'
        answer, calls = api.respond(original)
        notes = [event['text'] for event in api.events if event.get('toolName') == 'delivery.pre_completion_note']
        self.assertEqual(calls, 2)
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
                self.assertEqual(model_calls, 2)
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
        self.assertEqual(model_calls, 2)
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
        self.assertEqual(model_calls, 2)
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
        self.assertEqual(model_calls, 2)
        self.assertIn('delivery checks have passed', answer)
        self.assertNotIn('Everything is complete.', answer)

    def test_unknown_submission_blocks_close_even_if_the_report_is_ready(self):
        api = DeliveryService(self)
        api.snapshot['nodeRuns'][0]['modelReceipt'] = {'submission': 'unknown'}
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 2)
        self.assertIn('submission outcome needs verification', answer)
        self.assertNotIn('Everything is complete.', answer)

    def test_open_question_blocks_close_and_preserves_the_persisted_question(self):
        api = DeliveryService(self)
        api.workspace['goal']['questions'] = [{'id': 'question', 'status': 'open', 'text': 'What font should I use?'}]
        answer, model_calls = api.respond('Everything is complete.')
        self.assertEqual(api.goal_updates, [])
        self.assertEqual(model_calls, 2)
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

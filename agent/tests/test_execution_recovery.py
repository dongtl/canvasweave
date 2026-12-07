import copy
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver

from agent.execution_recovery import resume_context
from agent.runtime_control import RunInterrupted
from agent.delivery_review import AuthoritativeDeliveryMiddleware
from agent.conversation import DeepConversation
from test_tool_output_recovery import ScriptModel


def state(status='failed', failure=None, kind='image.generate'):
    child={'id':'child','operation':'execute','status':status,'goalId':'goal','parentRunId':'chat','imageNodeIds':['image']}
    record={'id':'record','runId':'child','nodeId':'image','nodeType':kind,'status':status}
    if failure:child['failure']=failure;record['failure']=failure
    snap={'task':{'id':'task','revision':1,'graph':{'schemaVersion':2,'nodes':[],'edges':[]}},'runs':[child],'nodeRuns':[record]}
    workspace={'goal':{'id':'goal','status':'active'},'events':[{'id':'event','runId':'child','type':'run.'+status}]}
    run={'id':'resume','operation':'resume','goalId':'goal','parentRunId':'child','resumeEventIds':['event']}
    return snap,workspace,run


def failure(category='input', recovery='repair', submission='not_sent'):
    return {'schemaVersion':1,'code':'INPUT_VALIDATION_FAILED','category':category,'phase':'validation',
            'submission':submission,'recovery':recovery,'nodeId':'image','message':'Invalid input'}


class ResumeContextTests(unittest.TestCase):
    def test_unknown_run_cannot_be_cleared_by_resolving_its_failed_node(self):
        snapshot, workspace, run = state(status='failed', kind='tool.json.parse', failure=failure())
        snapshot['runs'][0]['status'] = 'unknown'
        current = resume_context(snapshot, workspace, run, activity_reader=lambda *_: {
            'goalId':'goal','issues':[{'id':'record','runId':'child','state':'resolved'}]})
        self.assertEqual(current['mode'], 'verify')
        self.assertEqual(current['recoveredAttempts'], 1)

    def test_unknown_receipt_is_not_hidden_by_an_optimistic_success_status(self):
        snap,workspace,run=state(status='succeeded')
        snap['nodeRuns'][0].update(modelReceipt={'submission':'unknown'},outputs={'images':[{'assetId':'result'}]})
        self.assertEqual(resume_context(snap,workspace,run)['mode'],'verify')

    def test_known_preflight_failure_is_repair_and_keeps_successful_partial_work(self):
        snap,workspace,run=state(failure=failure())
        snap['nodeRuns'].append({'id':'ok','runId':'child','nodeId':'kept','nodeType':'text.template','status':'succeeded','outputs':{'text':'keep'}})
        result=resume_context(snap,workspace,run)
        self.assertEqual(result['mode'],'repair')
        self.assertIn('kept',result['successfulNodeIds'])
        self.assertEqual(result['failures'][0]['recovery'],'repair')

    def test_local_errors_do_not_become_read_only_because_later_plan_contains_images(self):
        result=resume_context(*state(kind='tool.json.parse'))
        self.assertEqual(result['mode'],'repair')
        self.assertEqual(result['unknownNodeIds'],[])

    def test_uncertain_paid_outcome_is_verify_even_with_an_optimistic_failure(self):
        snap,workspace,run=state(status='unknown',failure=failure())
        snap['nodeRuns'][0]['outputs']={'images':[{'assetId':'partial'}]}
        result=resume_context(snap,workspace,run)
        self.assertEqual(result['mode'],'verify')
        self.assertIn('image',result['unknownNodeIds'])

    def test_explicit_review_and_pending_human_or_child_are_distinct(self):
        snap,workspace,run=state(status='succeeded')
        run['deliveryReview']={'mode':'full'}
        self.assertEqual(resume_context(snap,workspace,run)['mode'],'review')
        run.pop('deliveryReview');workspace['goal']['questions']=[{'id':'q','status':'open','text':'Choose required text'}]
        self.assertTrue(resume_context(snap,workspace,run)['waitingUser'])
        workspace['goal']['questions']=[]
        snap['runs'].append({'id':'pending','operation':'delegate','goalId':'goal','status':'running'})
        self.assertTrue(resume_context(snap,workspace,run)['pending'])

    def test_unrelated_old_failures_do_not_hijack_a_successful_resume(self):
        snap,workspace,run=state(status='succeeded')
        snap['runs'].append({'id':'old','operation':'execute','goalId':'old-goal','status':'unknown'})
        snap['nodeRuns'].append({'id':'old-record','runId':'old','nodeId':'old','nodeType':'image.generate','status':'unknown'})
        self.assertEqual(resume_context(snap,workspace,run)['mode'],'continue')

    def test_new_success_supersedes_a_known_failed_attempt_but_never_erases_unknown(self):
        for previous in ('failed','unknown'):
            snap,workspace,run=state(status=previous,failure=failure())
            run.update(id='chat',operation='chat');run.pop('parentRunId')
            snap['runs'].append({'id':'repaired','parentRunId':'chat','operation':'execute','goalId':'goal','status':'succeeded'})
            snap['nodeRuns'].append({'id':'fixed','runId':'repaired','nodeId':'image','nodeType':'image.generate','status':'succeeded','outputs':{'images':[{'assetId':'new'}]}})
            current = resume_context(snap,workspace,run,activity_reader=lambda *_:{
                'goalId':'goal','issues':[{'id':'record','runId':'child','state':'resolved'}]})
            self.assertEqual(current['mode'],'continue' if previous=='failed' else 'verify')

    def test_stopped_or_replaced_goals_interrupt_instead_of_recovering(self):
        for change in ({'status':'stopped'},{'id':'replacement'}):
            snap,workspace,run=state();workspace['goal'].update(change)
            with self.assertRaises(RunInterrupted):resume_context(snap,workspace,run)


class NativeRecoveryTests(unittest.TestCase):
    def test_english_report_translates_platform_issues_and_keeps_authored_explanation(self):
        from agent.delivery_review import delivery_report_text
        text=delivery_report_text({'status':'waiting_run','issues':[{'code':'EXECUTION_PENDING','message':'有执行正在运行或排队'},{'code':'OUTPUT_UNAVAILABLE','message':'交付输出尚不可用'}],'items':[]},'en')
        self.assertNotRegex(text,r'[\u4e00-\u9fff]')
        self.assertIn('output',text.lower())

    def test_no_progress_warning_precedes_an_unverified_model_claim(self):
        report={'status':'not_checked','acceptanceRevision':1,'issues':[],'items':[]}
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:report,locale='en')
        for _ in range(3):result=middleware.after_model({'messages':[AIMessage(content='All done')]},None)
        self.assertTrue(result['messages'][0].content.startswith('Automatic recovery'))

    def test_normal_creation_can_request_idempotent_verification_without_entering_review_only_mode(self):
        from agent.team_tools import build_team_tools
        checked=[]
        api=SimpleNamespace(delivery_report=lambda *a:{'status':'not_checked'})
        tools={t.name:t for t in build_team_tools(api,'task','run',Mock(),lambda _:None,lambda:None,
                    verify_results=lambda:checked.append(True) or {'status':'needs_adjustment'})}
        result=tools['verify_current_results'].invoke({})
        self.assertIn('needs_adjustment',result);self.assertEqual(checked,[True])
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:None)
        req=SimpleNamespace(state={'messages':[]},tool_call={'name':'verify_current_results','id':'verify','args':{}})
        middleware.wrap_tool_call(req,lambda _:ToolMessage(content=result,tool_call_id='verify'))
        self.assertFalse(middleware.review_only)

    def test_unfinished_verification_uses_the_actual_sdk_jump_then_tools_then_verified_answer(self):
        report={'status':'needs_adjustment','acceptanceRevision':1,'issues':[],'items':[]}
        calls=[]
        @tool
        def correct_local_output() -> str:
            """Correct and check a local output."""
            calls.append('corrected');report['status']='ready';return 'Output verified'
        model=ScriptModel(replies=[AIMessage(content='All done'),AIMessage(content='',tool_calls=[{'name':'correct_local_output','args':{},'id':'correct'}]),AIMessage(content='Corrected local output')])
        answer=DeepConversation(model,MemorySaver()).respond('verification','run','Complete and verify',[],[],[correct_local_output],lambda _:None,lambda:None,delivery_report_context=lambda force=False:report,locale='en')
        self.assertEqual(calls,['corrected'])
        self.assertIn('Corrected local output',answer)
        self.assertEqual(len(model._seen),3)
        self.assertTrue(any(isinstance(m,HumanMessage) and 'not verified complete' in str(m.content) for m in model._seen[1]))

    def test_automatic_resume_report_keeps_tools_and_explicit_review_stays_read_only(self):
        from agent.runtime import AgentRuntime
        for explicit in (False,True):
            with self.subTest(explicit=explicit):
                runtime=AgentRuntime.__new__(AgentRuntime)
                runtime.api=SimpleNamespace(snapshot=lambda _: {'task':{'graph':{'schemaVersion':2},'messages':[]}},delivery_report=lambda *a:{},actions=lambda *a:None)
                runtime._agent_inputs=lambda *a:({},{});runtime._emit_conversation_event=lambda *a:None
                runtime._ensure_running=lambda *a:None
                runtime._tools_v2=lambda *a,**kw:[SimpleNamespace(name=name) for name in ['run_nodes','delegate_task','patch_workflow','read_delivery_status','ask_user']]
                report={'status':'not_checked','items':[]}
                runtime._delivery_reviewer=lambda *a:SimpleNamespace(review=lambda *a,**kw:report)
                captured=[];runtime.conversation=SimpleNamespace(respond=lambda *a,**kw:captured.append((a,kw)) or 'Diagnosis retained')
                run={'id':'run','operation':'resume',**({'deliveryReview':{'mode':'full'}} if explicit else {})}
                with patch('agent.runtime.build_authoritative_delivery_context',return_value=lambda *a:report),patch('agent.runtime.result_references',return_value=[]):
                    runtime.chat('task','Continue','run',run=run,delivery_report=report)
                tools=[t.name for t in captured[0][0][5]]
                self.assertEqual(captured[0][1]['delivery_review_only'],explicit)
                self.assertEqual('run_nodes' in tools,not explicit)
                self.assertEqual('delegate_task' in tools,not explicit)

    def test_known_tool_input_error_returns_to_the_real_sdk_loop_and_is_corrected(self):
        calls=[]
        @tool
        def save_setting(value: int) -> str:
            """Save a valid positive setting."""
            if value<1:raise ValueError('Value must be positive')
            calls.append(value);return 'saved'
        model=ScriptModel(replies=[AIMessage(content='',tool_calls=[{'name':'save_setting','args':{'value':0},'id':'bad'}]),
            AIMessage(content='',tool_calls=[{'name':'save_setting','args':{'value':2},'id':'good'}]),AIMessage(content='Corrected and verified')])
        result=DeepConversation(model,MemorySaver()).respond('recover-tool','run','Save a positive value',[],[],[save_setting],lambda _:None,lambda:None)
        self.assertEqual(calls,[2]);self.assertEqual(result,'Corrected and verified')
        self.assertTrue(any(isinstance(m,ToolMessage) and m.status=='error' for m in model._seen[1]))

    def test_cancellation_and_unknown_side_effect_errors_are_not_swallowed(self):
        @tool
        def interrupted() -> str:
            """Observe cancellation."""
            raise RunInterrupted('stopped')
        model=ScriptModel(replies=[AIMessage(content='',tool_calls=[{'name':'interrupted','args':{},'id':'stop'}])])
        with self.assertRaises(RunInterrupted):DeepConversation(model,MemorySaver()).respond('stop','run','Continue',[],[],[interrupted],lambda _:None,lambda:None)
        from agent.image_model import UnknownSubmission
        @tool
        def uncertain() -> str:
            """Observe an uncertain external result."""
            raise UnknownSubmission('Check the receipt')
        model=ScriptModel(replies=[AIMessage(content='',tool_calls=[{'name':'uncertain','args':{},'id':'unknown'}])])
        with self.assertRaises(UnknownSubmission):DeepConversation(model,MemorySaver()).respond('uncertain','run','Continue',[],[],[uncertain],lambda _:None,lambda:None)

    def test_unfinished_delivery_goes_back_to_model_without_disabling_repair(self):
        report={'status':'needs_adjustment','acceptanceRevision':1,'issues':[{'code':'MISSING_OUTPUT','message':'Missing output'}],'items':[]}
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:report)
        result=middleware.after_model({'messages':[AIMessage(content='Done')]},None)
        self.assertEqual(result['jump_to'],'model')
        self.assertTrue(any(isinstance(m,HumanMessage) for m in result['messages']))
        for name in ('run_nodes','delegate_task','patch_workflow'):
            request=SimpleNamespace(state={'messages':[]},tool_call={'name':name,'id':name,'args':{}})
            self.assertEqual(middleware.wrap_tool_call(request,lambda _:ToolMessage(content='allowed',tool_call_id=name)).content,'allowed')

    def test_question_and_diagnosis_are_not_replaced_by_generic_delivery_copy(self):
        report={'status':'needs_adjustment','acceptanceRevision':1,'issues':[{'code':'MISSING_OUTPUT','message':'Missing output'}],'items':[]}
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:report,review_only=True,recovery_context=lambda:{
            'waitingUser':True,'failures':[{'message':'The font file is missing.'}],
            'questions':[{'text':'Which of the uploaded fonts should I use?'}]})
        answer='The font file is missing. Which of the uploaded fonts should I use?'
        result=middleware.after_model({'messages':[AIMessage(content=answer)]},None)
        self.assertIn('The font file is missing.',result['messages'][0].content)
        self.assertIn('Which of the uploaded fonts should I use?',result['messages'][0].content)

    def test_same_unresolved_report_stops_with_truthful_explanation_instead_of_looping(self):
        report={'status':'not_checked','acceptanceRevision':1,'issues':[],'items':[]}
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:report)
        messages=[AIMessage(content='No progress')]
        for _ in range(3):
            result=middleware.after_model({'messages':messages},None)
            messages.extend(result['messages']);messages.append(AIMessage(content='No progress'))
        self.assertNotIn('jump_to',result)
        self.assertIn('任务尚未完成',result['messages'][0].content)
        self.assertNotIn('No progress',result['messages'][0].content)


class GoalClosureTests(unittest.TestCase):
    def test_ready_images_cannot_hide_pending_followup_or_keep_a_false_terminal_claim(self):
        middleware=AuthoritativeDeliveryMiddleware(lambda _: {'status':'ready','items':[],'issues':[]},
            recovery_context=lambda:{'pending':True,'hasExecutionWork':True,'goalStatus':'active'},locale='en')
        answer=middleware.after_model({'messages':[AIMessage(content='All work is done')]},None)['messages'][0].content
        self.assertNotIn('All work is done',answer)
        self.assertIn('queued',answer)

    def test_queued_coordinator_turns_defer_closure_and_followup_chat_keeps_goal_work(self):
        snapshot,workspace,run=state(status='succeeded',kind='tool.json.parse')
        snapshot['runs'].append({'id':'next','operation':'resume','goalId':'goal','status':'queued'})
        self.assertTrue(resume_context(snapshot,workspace,run)['pending'])
        snapshot['runs'][-1]['status']='succeeded'
        followup=resume_context(snapshot,workspace,{'id':'followup','operation':'chat','goalId':'goal'})
        self.assertTrue(followup['hasExecutionWork'])
        self.assertFalse(followup['hasRelatedExecutionWork'])
        self.assertFalse(followup['pending'])

    def test_recovery_context_exposes_goal_closure_for_all_execution_kinds(self):
        snapshot,workspace,run=state(status='succeeded',kind='tool.json.parse')
        context=resume_context(snapshot,workspace,run)
        self.assertTrue(context['hasExecutionWork'])
        self.assertTrue(context['hasRelatedExecutionWork'])
        self.assertEqual(context['goalStatus'],'active')
        snapshot['runs']=[];snapshot['nodeRuns']=[]
        self.assertFalse(resume_context(snapshot,workspace,{'id':'chat','operation':'chat','goalId':'goal'})['hasExecutionWork'])

    def test_actual_sdk_returns_to_goal_bookkeeping_after_successful_local_execution(self):
        recovery={'hasExecutionWork':True,'goalStatus':'working','failures':[],
                  'successfulNodeIds':['parse'],'pending':False,'waitingUser':False}
        @tool
        def update_task_goal(status: str) -> str:
            """Save the verified goal status."""
            self.assertEqual(status,'completed');recovery['goalStatus']=status;return 'Goal completed'
        model=ScriptModel(replies=[AIMessage(content='Local result verified'),AIMessage(content='',tool_calls=[
            {'name':'update_task_goal','args':{'status':'completed'},'id':'close'}]),AIMessage(content='Result verified and goal completed')])
        answer=DeepConversation(model,MemorySaver()).respond('closure','run','Repair and verify',[],[],[update_task_goal],
            lambda _:None,lambda:None,recovery_context=lambda:recovery,locale='en')
        self.assertEqual(recovery['goalStatus'],'completed')
        self.assertEqual(answer,'Result verified and goal completed')
        self.assertEqual(len(model._seen),3)

    def test_pending_or_question_does_not_force_goal_completion_and_chat_stays_direct(self):
        for waiting in ({'pending':True},{'waitingUser':True}):
            middleware=AuthoritativeDeliveryMiddleware(lambda _:None,recovery_context=lambda:{
                'hasExecutionWork':True,'goalStatus':'active',**waiting})
            self.assertNotIn('jump_to',middleware.after_model({'messages':[AIMessage(content='Wait')]},None))
        middleware=AuthoritativeDeliveryMiddleware(lambda _:None,recovery_context=lambda:{'hasExecutionWork':False,'goalStatus':'active'})
        self.assertIsNone(middleware.after_model({'messages':[AIMessage(content='Hello')]},None))


if __name__=='__main__':unittest.main()

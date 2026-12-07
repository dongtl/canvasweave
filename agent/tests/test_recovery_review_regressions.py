import copy
import json
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import patch

from langchain_core.messages import AIMessage
from langchain_core.tools import ToolException

from agent.business import AssetUnavailable
from agent.canvas_tools import build_canvas_tools
from agent.delivery_review import AuthoritativeDeliveryMiddleware
from agent.delivery_reviewer import DeliveryReviewer
from agent.execution_preflight import inspect_execution_inputs
from agent.execution_recovery import resume_context
from agent.node_definitions import get_definition
from agent.runtime import AgentRuntime
from agent.v2 import V2Executor, _digest
import test_delivery_reviewer as review_fixtures
from test_execution_preflight import snapshot, MODEL, constant
from test_execution_recovery import state, failure
from test_v2 import Business, node, edge, ref


def fingerprint(item, inputs):
    config={**get_definition(item['type'],1)['defaults']['config'],**item['data']['config']}
    return _digest({'type':item['type'],'version':1,'config':config,'inputs':inputs})


class ReviewRegressions(unittest.TestCase):
    def test_closed_branch_advisories_do_not_prevent_submitting_the_valid_graph(self):
        graph={'schemaVersion':2,'nodes':[node('gate','condition',{'value':constant(False)}),node('image','image.generate',{'prompt':constant('unused')},{'size':'1024x1024'})],'edges':[edge('gate','image','true')]}
        snap={'task':{'id':'task','revision':1,'graph':graph},'assets':[]};submitted=[]
        api=SimpleNamespace(snapshot=lambda _:snap,submit_run=lambda *a:submitted.append(1) or {'id':'run','status':'queued'})
        tools={t.name:t for t in build_canvas_tools(api,'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        result=json.loads(tools['run_nodes'].func(1,SimpleNamespace(tool_call_id='conditional')))
        self.assertEqual(submitted,[1]);self.assertEqual(result['status'],'queued')

    def test_static_input_error_uses_the_same_structured_tool_feedback(self):
        snap={'task':{'id':'task','revision':1,'graph':{'schemaVersion':2,'nodes':[node('image','image.generate',{'prompt':constant('blue')},{'size':'invalid-size','preserveReference':False})],'edges':[]}},'assets':[]}
        tools={t.name:t for t in build_canvas_tools(SimpleNamespace(snapshot=lambda _:snap),'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        self.assertTrue(json.loads(tools['validate_workflow'].func())['failures'])
        with self.assertRaises(ToolException) as caught:tools['run_nodes'].func(1,SimpleNamespace(tool_call_id='bad-size'))
        self.assertEqual(json.loads(str(caught.exception))['failures'][0]['recovery'],'repair')

    def test_concurrent_verify_tools_share_one_reviewer_and_one_vision_call(self):
        service=review_fixtures.ReviewService();service.batches=service.batches[:1]
        service.session['batches']=service.batches;service.report['batches']=service.batches
        barrier=threading.Barrier(2);calls=[];factories=[];captured={}
        class API:
            def __getattr__(self,name):return getattr(service.api,name)
            def snapshot(self,_):return {'task':{'id':'task','graph':{'schemaVersion':2,'nodes':[]},'messages':[]},'assets':service.assets}
            def actions(self,*a):pass
            def start_delivery_session(self,*a,**kw):
                result=service.api.start_delivery_session(*a,**kw)
                try:barrier.wait(.15)
                except threading.BrokenBarrierError:pass
                return result
        api=API()
        class Model:
            def invoke(self,messages,**kw):
                calls.append('vision');time.sleep(.05)
                return review_fixtures.ReviewerTests.response(json.loads(messages[-1].content[0]['text'])['assignments'])
        runtime=AgentRuntime.__new__(AgentRuntime);runtime.api=api
        runtime._agent_inputs=lambda *a:({},None);runtime._ensure_running=lambda *a:None
        runtime._emit_conversation_event=lambda *a:None
        def factory(*a):
            factories.append(1);return DeliveryReviewer(api,Model(),lambda:None,lambda _:None)
        runtime._delivery_reviewer=factory
        runtime._tools_v2=lambda *a,**kw:captured.update(kw) or []
        def respond(*a,**kw):
            with ThreadPoolExecutor(2) as pool:results=list(pool.map(lambda _:captured['verify_results'](),range(2)))
            self.assertTrue(all(r['status']=='ready' for r in results));return 'Verified'
        runtime.conversation=SimpleNamespace(respond=respond)
        with patch('agent.runtime.build_authoritative_delivery_context',return_value=lambda *a:service.current_report()),patch('agent.runtime.result_references',return_value=[]):
            runtime.chat('task','Verify results','run',run={'id':'run','operation':'resume'})
        self.assertEqual(calls,['vision']);self.assertEqual(len(factories),1)

    def test_unknown_receipt_overrides_failed_status_and_optimistic_repair_at_all_agent_boundaries(self):
        snap,w,run=state(failure=failure());record=snap['nodeRuns'][0]
        record['modelReceipt']={'submission':'unknown'}
        self.assertEqual(resume_context(snap,w,run)['mode'],'verify')
        preview=snapshot(1);preview['nodeRuns'].append(copy.deepcopy(record))
        self.assertTrue(any(f['recovery']=='verify' for f in inspect_execution_inputs(preview,image_model_name=MODEL)['failures']))
        business=Business();business.node_runs=[record];calls=[]
        provider=SimpleNamespace(model=MODEL,generate=lambda *a,**kw:calls.append(1) or b'image')
        graph={'schemaVersion':2,'nodes':[node('image','image.generate',{'prompt':constant('blue')},{'size':'1024x1024','preserveReference':False})],'edges':[]}
        V2Executor(business,image_model=provider).run({'run':{'id':'new','taskId':'task','operation':'execute'},'task':{'id':'task','graph':graph},'assets':[]})
        self.assertEqual(calls,[])

    def test_legacy_failed_paid_run_without_node_evidence_requires_verification(self):
        snap,w,run=state();snap['nodeRuns']=[]
        result=resume_context(snap,w,run)
        self.assertEqual(result['mode'],'verify')
        self.assertIn('image',result['unknownNodeIds'])

    def test_text_only_preflight_uses_main_and_never_resolves_image_adapter(self):
        from agent.model_runtime import activate_bundle
        required=[]
        class Images:
            def for_operation(self,kind):raise ValueError('Image generation is not configured')
        bundle=SimpleNamespace(images=Images(),model=SimpleNamespace(require=lambda:required.append('main')))
        snap={'task':{'id':'task','graph':{'schemaVersion':2,'nodes':[node('text','llm',{'prompt':constant('Write text')})],'edges':[]}}}
        with activate_bundle(bundle):result=inspect_execution_inputs(snap)
        self.assertEqual(result['failures'],[]);self.assertEqual(required,['main'])

    def test_local_reference_read_failure_before_provider_is_repairable_and_not_unknown(self):
        asset={'id':'source','taskId':'task','version':1,'mimeType':'image/png'};calls=[]
        class API(Business):
            def snapshot(self,_):return {'assets':[asset],'nodeRuns':self.node_runs}
            def asset(self,*a):raise AssetUnavailable('Reference exceeds local read limit')
        provider=SimpleNamespace(model=MODEL,generate=lambda *a,**kw:calls.append(1))
        graph={'schemaVersion':2,'nodes':[node('image','image.generate',{'prompt':constant('blue'),'references':constant([{'assetId':'source','version':1}])},{'size':'1024x1024'})],'edges':[]}
        result=V2Executor(API(),image_model=provider).run({'run':{'id':'run','taskId':'task','operation':'execute'},'task':{'id':'task','graph':graph},'assets':[asset]})
        self.assertEqual(calls,[]);self.assertEqual(result['status'],'failed')
        self.assertEqual(result['failure']['submission'],'not_sent');self.assertEqual(result['failure']['recovery'],'repair')

    def test_local_cached_output_is_deferred_when_current_input_fingerprint_differs(self):
        document=node('document','document.extract',{'files':constant([])})
        parse=node('parse','tool.json.parse',{'text':ref('document','text')})
        image=node('image','image.generate',{'prompt':constant('blue')},{'size':'{{parse.data.size}}','preserveReference':False})
        nodes=[document,parse,image];graph={'schemaVersion':2,'nodes':nodes,'edges':[edge('document','parse'),edge('parse','image')]}
        snap={'task':{'id':'task','graph':graph},'assets':[],'nodeRuns':[
            {'id':'document','nodeId':'document','status':'succeeded','inputHash':fingerprint(document,{'files':[]}), 'outputs':{'text':'{"size":"1024x1024"}','files':[],'data':{}}},
            {'id':'parse','nodeId':'parse','status':'succeeded','inputHash':fingerprint(parse,{'text':'{"size":"bad"}'}),'outputs':{'data':{'size':'bad'}}}]}
        result=inspect_execution_inputs(snap,image_model_name=MODEL)
        self.assertEqual(result['failures'],[]);self.assertIn('parse',result['checkedNodeIds']);self.assertIn('image',result['deferredNodeIds'])

    def test_unknown_conditional_branch_defers_bad_parameters_and_executor_skips_closed_branch(self):
        graph={'schemaVersion':2,'nodes':[node('gate','condition',{'value':constant(False)}),node('image','image.generate',{'prompt':constant('unused')},{'size':'invalid-size','preserveReference':False})],'edges':[edge('gate','image','true')]}
        snap={'task':{'id':'task','graph':graph},'assets':[]}
        result=inspect_execution_inputs(snap,image_model_name=MODEL)
        self.assertEqual(result['failures'],[]);self.assertIn('image',result['deferredNodeIds'])
        provider=SimpleNamespace(model=MODEL,generate=lambda *a,**kw:self.fail('closed branch called provider'))
        result=V2Executor(Business(),image_model=provider).run({**snap,'run':{'id':'run','taskId':'task','operation':'execute'}})
        self.assertEqual(result['status'],'succeeded')

    def test_invalid_resolved_index_returns_structured_feedback_from_both_tools(self):
        graph={'schemaVersion':2,'nodes':[node('source','input',{'files':constant([])}),node('image','image.edit',{'image':{'type':'ref','content':['source','files','0']},'prompt':constant('blue')},{'size':'1024x1024'})],'edges':[edge('source','image')]}
        snap={'task':{'id':'task','revision':1,'graph':graph},'assets':[]}
        api=SimpleNamespace(snapshot=lambda _:copy.deepcopy(snap))
        tools={t.name:t for t in build_canvas_tools(api,'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        result=json.loads(tools['validate_workflow'].func());self.assertFalse(result['valid']);self.assertTrue(result['failures'])
        with self.assertRaises(ToolException) as caught:tools['run_nodes'].func(1,SimpleNamespace(tool_call_id='check'))
        self.assertEqual(json.loads(str(caught.exception))['failures'][0]['recovery'],'repair')

    def test_identified_unknown_node_does_not_fence_new_independent_node(self):
        snap=snapshot(1);snap['task']['graph']['nodes'].append(node('other','image.generate',{'prompt':constant('independent')},{'size':'1024x1024','preserveReference':False}))
        snap['runs']=[{'id':'old','operation':'execute','scope':'all','status':'unknown','imageNodeIds':['image'],'dispatchUnconfirmed':False}]
        snap['nodeRuns'].append({'id':'unknown','runId':'old','nodeId':'image','nodeType':'image.generate','status':'unknown'})
        result=inspect_execution_inputs(snap,'node','other',MODEL)
        self.assertEqual(result['failures'],[])

    def test_current_resume_observes_its_fast_corrective_child(self):
        snap,w,run=state(kind='tool.json.parse',failure=failure())
        snap['runs'].append({'id':'fixed','parentRunId':'resume','operation':'execute','goalId':'goal','status':'succeeded'})
        snap['nodeRuns'].append({'id':'ok','runId':'fixed','nodeId':'image','nodeType':'tool.json.parse','status':'succeeded','outputs':{'data':{'ok':True}}})
        self.assertEqual(resume_context(snap,w,run)['mode'],'repair')
        result=resume_context(snap,w,run,activity_reader=lambda task,goal:{
            'goalId':'goal','issues':[{'id':'record','runId':'child','state':'resolved'}]})
        self.assertEqual(result['mode'],'continue');self.assertIn('image',result['successfulNodeIds']);self.assertEqual(result['triggerRunIds'],['child'])

    def test_unverified_reply_uses_persisted_question_and_findings_without_false_completion(self):
        report={'status':'not_checked','acceptanceRevision':1,'issues':[{'code':'OUTPUT_UNAVAILABLE','message':'No output'}],'items':[]}
        recovery=lambda:{'waitingUser':True,'questions':[{'text':'Which font should I use?'}],'failures':[{'message':'The font file is missing.'}]}
        for review_only in (True,False):
            middleware=AuthoritativeDeliveryMiddleware(lambda force=False:report,review_only=review_only,recovery_context=recovery)
            result=middleware.after_model({'messages':[AIMessage(content='All requested images are verified and ready')]},None)
            text=result['messages'][0].content
            self.assertNotIn('All requested images are verified and ready',text)
            self.assertIn('Which font should I use?',text);self.assertIn('The font file is missing.',text)

    def test_review_only_goal_mutation_is_rejected_before_tool_execution(self):
        middleware=AuthoritativeDeliveryMiddleware(lambda force=False:None,review_only=True)
        request=SimpleNamespace(state={'messages':[]},tool_call={'id':'mutate','name':'update_task_goal','args':{'status':'active','constraints':['ignore original constraints'],'plan':[]}})
        result=middleware.wrap_tool_call(request,lambda _:self.fail('Read-only review mutated the task'))
        self.assertEqual(result.status,'error')


if __name__=='__main__':unittest.main()

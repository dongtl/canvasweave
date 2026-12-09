import copy
import json
import unittest
import httpx
import io
from PIL import Image
from types import SimpleNamespace

from langchain_core.tools import ToolException

from agent.activity_evidence import ToolEvidenceTracker
from agent.execution_preflight import inspect_execution_inputs
from agent.canvas_tools import build_canvas_tools
from test_v2 import node, edge, ref
from agent.v2 import execution_fingerprint, resolve_node_inputs

MODEL='doubao-seedream-4-0-250828'
constant=lambda value:{'type':'constant','content':value}


class ReadableImages:
    def asset(self, _task_id, _asset_id):
        out = io.BytesIO()
        Image.new('RGB',(8,8),'red').save(out,'PNG')
        return out.getvalue()


def snapshot(count=20):
    refs=[{'assetId':f'image-{i}','mimeType':'image/png','version':1} for i in range(count)]
    assets=[{'id':item['assetId'],'taskId':'task','mimeType':'image/png','version':1} for item in refs]
    graph={'schemaVersion':2,'nodes':[node('sources','input',{'files':constant(refs)}),node('extract','document.extract',{'files':ref('sources','files')}),node('image','image.generate',{'prompt':constant('Use relevant original material'),'references':ref('extract','files')},{'size':'1024x1024','preserveReference':True})],'edges':[edge('sources','extract'),edge('extract','image')]}
    config,inputs=resolve_node_inputs(graph['nodes'][1],{'sources':{'files':refs}},{a['id']:a for a in assets},'task')
    return {'task':{'id':'task','revision':3,'graph':graph},'assets':assets,'runs':[],
            'nodeRuns':[{'id':'extract-record','nodeId':'extract','nodeType':'document.extract','status':'succeeded',
                         'inputHash':execution_fingerprint(graph['nodes'][1],config,inputs),'outputs':{'files':refs,'text':'source text','data':{}},'stale':False}]}


class ExecutionPreflightTests(unittest.TestCase):
    def test_typed_model_snapshot_rejection_is_not_an_uncertain_submission(self):
        snap=snapshot(1)
        class API(ReadableImages):
            def snapshot(self,_):return copy.deepcopy(snap)
            def submit_run(self,*args,**kwargs):
                request=httpx.Request('POST','http://synthetic/runs')
                response=httpx.Response(409,request=request,json={'error':{'code':'MODEL_SNAPSHOT_REQUIRED',
                    'message':'private upstream body'}})
                response.raise_for_status()
        tools={t.name:t for t in build_canvas_tools(API(),'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        with self.assertRaises(ToolException) as caught:
            tools['run_nodes'].func(3,SimpleNamespace(tool_call_id='no-snapshot'))
        receipt=json.loads(str(caught.exception))
        self.assertFalse(receipt['submitted'])
        self.assertEqual(receipt['problem']['submission'],'not_sent')
        self.assertNotIn('private upstream body',str(caught.exception))
        self.assertFalse(any(f['recovery']=='verify' for f in receipt.get('failures',[])))
        tracker=ToolEvidenceTracker()
        tracker.start({'id':'no-snapshot','name':'run_nodes'})
        problem=tracker.finish('no-snapshot','run_nodes',str(caught.exception),error=True)['problem']
        self.assertEqual((problem['code'],problem['submission']),('MODEL_SNAPSHOT_REQUIRED','not_sent'))

    def test_admission_race_with_unknown_dispatch_returns_feedback_instead_of_aborting_sdk(self):
        snap=snapshot(1)
        class API(ReadableImages):
            def snapshot(self,_):return copy.deepcopy(snap)
            def submit_run(self,*args,**kwargs):
                req=httpx.Request('POST','http://synthetic/runs')
                response=httpx.Response(409,request=req,json={'error':{'code':'EXECUTION_UNCONFIRMED'}})
                raise httpx.HTTPStatusError('Rejected',request=req,response=response)
        tools={t.name:t for t in build_canvas_tools(API(),'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        with self.assertRaises(ToolException) as caught:tools['run_nodes'].func(3,SimpleNamespace(tool_call_id='racing'))
        data=json.loads(str(caught.exception))
        self.assertFalse(data['submitted'])
        self.assertEqual(data['failures'][0]['recovery'],'verify')
        tracker = ToolEvidenceTracker()
        tracker.start({'id': 'racing', 'name': 'run_nodes'})
        evidence = tracker.finish('racing', 'run_nodes', str(caught.exception), error=True)
        self.assertEqual(evidence['problem']['code'], 'EXECUTION_UNCONFIRMED')
        self.assertEqual(evidence['problem']['submission'], 'unknown')

    def test_resolved_upstream_cardinality_is_reported_without_a_model_call(self):
        result=inspect_execution_inputs(snapshot(),image_model_name=MODEL)
        self.assertEqual(result['failures'][0]['nodeId'],'image')
        self.assertEqual(result['failures'][0]['recovery'],'repair')
        self.assertEqual(result['failures'][0]['submission'],'not_sent')
        self.assertIn('20',result['failures'][0]['message'])

    def test_bad_size_missing_material_and_stale_file_version_are_general_input_failures(self):
        for kind in ('size','missing','version'):
            with self.subTest(kind=kind):
                snap=snapshot(1);image=snap['task']['graph']['nodes'][-1]
                if kind=='size':image['data']['config']['size']='wrong-size'
                else:image['data']['inputsValues']['references']=constant([{'assetId':'absent' if kind=='missing' else 'image-0','version':9 if kind=='version' else 1}])
                result=inspect_execution_inputs(snap,image_model_name=MODEL)
                self.assertTrue(result['failures'])
                self.assertEqual(result['failures'][0]['recovery'],'repair')

    def test_absent_or_stale_upstream_outputs_are_deferred_not_invented(self):
        for stale in (False,True):
            snap=snapshot()
            if stale:snap['nodeRuns'][0]['stale']=True
            else:snap['nodeRuns']=[]
            result=inspect_execution_inputs(snap,image_model_name=MODEL)
            self.assertEqual(result['failures'],[])
            self.assertIn('image',result['deferredNodeIds'])

    def test_preview_never_evaluates_an_uncertain_conditional_branch(self):
        snap=snapshot()
        condition=node('gate','condition',{'value':constant(False)})
        snap['task']['graph']['nodes'].insert(2,condition)
        snap['task']['graph']['edges']=[edge('sources','extract'),edge('extract','gate'),edge('gate','image','true')]
        result=inspect_execution_inputs(snap,image_model_name=MODEL)
        self.assertEqual(result['failures'],[])
        self.assertIn('image',result['deferredNodeIds'])

    def test_uncertain_paid_history_blocks_submission_even_when_inputs_are_now_valid(self):
        snap=snapshot(1)
        snap['nodeRuns'].append({'id':'uncertain','nodeId':'image','nodeType':'image.generate','status':'unknown'})
        result=inspect_execution_inputs(snap,image_model_name=MODEL)
        self.assertEqual(result['failures'][-1]['recovery'],'verify')

    def test_lost_dispatch_acknowledgement_is_a_fence_even_without_node_records(self):
        snap=snapshot(1)
        snap['runs']=[{'id':'lost','operation':'execute','status':'unknown','scope':'all','imageNodeIds':['image']}]
        result=inspect_execution_inputs(snap,image_model_name=MODEL)
        self.assertTrue(result['failures'])
        self.assertEqual(result['failures'][0]['recovery'],'verify')

    def test_run_tool_returns_a_native_tool_error_instead_of_admitting_invalid_work(self):
        snap=snapshot()
        class API(ReadableImages):
            def snapshot(self,_):return copy.deepcopy(snap)
            def submit_run(self,*args,**kwargs):self.fail('invalid workflow was admitted')
        api=API();api.fail=self.fail
        tools={tool.name:tool for tool in build_canvas_tools(api,'task','parent',lambda _:None,lambda:None,image_model_id=MODEL)}
        validation=json.loads(tools['validate_workflow'].func())
        self.assertFalse(validation['readyForAgentRun'])
        self.assertTrue(validation['failures'])
        with self.assertRaises(ToolException) as caught:
            tools['run_nodes'].func(3,SimpleNamespace(tool_call_id='call'))
        data=json.loads(str(caught.exception))
        self.assertFalse(data['submitted'])
        self.assertEqual(data['failures'][0]['recovery'],'repair')


if __name__=='__main__':unittest.main()

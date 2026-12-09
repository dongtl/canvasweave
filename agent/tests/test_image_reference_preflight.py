"""Real reference bytes must be checked before a paid image submission."""
import base64
from copy import deepcopy
from hashlib import sha256
import io
import json
from types import SimpleNamespace
import unittest

import httpx
from PIL import Image
from langchain_core.tools import ToolException

from agent.canvas_tools import build_canvas_tools
from agent.execution_preflight import inspect_execution_inputs
from agent.model_images import ProviderImageModel
from agent.v2 import V2Executor
from test_model_images import profile
from test_v2 import node


def image_bytes(fmt='PNG'):
    out = io.BytesIO()
    image = Image.new('RGB', (18, 12), 'red')
    if fmt == 'MPO':
        image.save(out, 'MPO', save_all=True, append_images=[Image.new('RGB', (18, 12), 'blue')])
    else:
        image.save(out, fmt)
    return out.getvalue()


class API:
    def __init__(self, raw, *, kind='image.generate', repeated=False):
        self.raw = raw
        self.reads, self.uploads, self.records = [], [], []
        self.reject_upload = False
        asset = {'id':'original', 'taskId':'task', 'kind':'source', 'filename':'photo.jpg',
                 'mimeType':'image/jpeg', 'metadata':{'storage':{'sha256':sha256(raw).hexdigest()}}}
        refs = [{'assetId':'original','mimeType':'image/jpeg'}] * (2 if repeated else 1)
        values = {'prompt':{'type':'constant','content':'Use the selected original'}}
        if kind == 'image.edit':
            values['image'] = {'type':'constant','content':refs[0]}
            values['references'] = {'type':'constant','content':refs[1:]}
        else:
            values['references'] = {'type':'constant','content':refs}
        self.snap = {'task':{'id':'task','revision':3,'graph':{'schemaVersion':2,
            'nodes':[node('image',kind,values,{'size':'1024x1024','preserveReference':True})], 'edges':[]}},
            'assets':[asset], 'runs':[], 'nodeRuns':[]}

    def snapshot(self, task_id):
        assert task_id == 'task'
        return deepcopy({**self.snap, 'nodeRuns':self.records})

    def asset(self, task_id, asset_id):
        assert task_id == 'task' and asset_id == 'original'
        self.reads.append(asset_id)
        return self.raw

    def upload(self, task_id, raw, metadata):
        assert task_id == 'task'
        if self.reject_upload:
            raise OSError('Local derived image could not be saved')
        saved = {**metadata,'id':'saved-'+str(len(self.uploads)),
                 'metadata':{**metadata.get('metadata',{}),'storage':{'sha256':sha256(raw).hexdigest()}}}
        self.uploads.append((raw, saved))
        self.snap['assets'].append(saved)
        return saved

    def save_node_run(self, task_id, run_id, record):
        self.records = [r for r in self.records if r['id'] != record['id']] + [deepcopy(record)]

    def submit_run(self, *_args, **_kwargs):
        raise AssertionError('An invalid reference was admitted')


class ImageReferencePreflightTests(unittest.TestCase):
    def adapter(self, *, max_pixels=None):
        config = profile()
        if max_pixels is not None:
            config['capabilities']['maxPixels'] = max_pixels
        self.requests = []
        def response(request):
            self.requests.append(request)
            return httpx.Response(200, json={'data':[{'b64_json':base64.b64encode(image_bytes()).decode()}]},
                                  headers={'x-request-id':'fixture-reference-request'})
        return ProviderImageModel(config,'fixture-key',transport=httpx.MockTransport(response))

    def tools(self, api, adapter):
        return {t.name:t for t in build_canvas_tools(api,'task','parent',lambda _:None,lambda:None,
                                                   image_model_id=adapter)}

    def execute(self, api, adapter):
        return V2Executor(api,image_model=adapter).run({'task':api.snap['task'], 'assets':api.snap['assets'],
            'run':{'id':'execute','taskId':'task','operation':'execute','scope':'all','inputRevision':3}})

    def test_corrupt_reference_is_reported_by_preview_and_cannot_be_queued(self):
        api = API(b'not a decodable image')
        tools = self.tools(api,self.adapter())
        result = json.loads(tools['validate_workflow'].func())
        self.assertFalse(result['valid'])
        problem = result['failures'][0]
        self.assertEqual((problem['nodeId'],problem['submission']),('image','not_sent'))
        self.assertIn('original',problem['message'])
        with self.assertRaises(ToolException):
            tools['run_nodes'].func(3,SimpleNamespace(tool_call_id='bad-reference'))
        self.assertEqual(self.requests,[])

    def test_selected_profile_pixel_limit_is_identical_in_preview_and_execution(self):
        for kind in ('image.generate','image.edit'):
            with self.subTest(kind=kind):
                api = API(image_bytes(),kind=kind)
                adapter = self.adapter(max_pixels=200)
                preview = json.loads(self.tools(api,adapter)['validate_workflow'].func())
                outcome = self.execute(api,adapter)
                self.assertFalse(preview['valid'])
                self.assertEqual(outcome['status'],'failed')
                self.assertEqual(preview['failures'][0]['submission'],'not_sent')
                self.assertEqual(outcome['failure']['submission'],'not_sent')
                self.assertEqual(outcome['failure']['phase'],'validation')
                self.assertEqual(self.requests,[])

    def test_no_byte_reader_is_explicitly_deferred_rather_than_checked(self):
        api = API(image_bytes())
        result = inspect_execution_inputs(api.snap,image_model_name=self.adapter())
        self.assertNotIn('image',result['checkedNodeIds'])
        self.assertIn('image',result['deferredNodeIds'])

    def test_duplicate_reference_positions_survive_a_single_preview_download(self):
        api = API(image_bytes(),repeated=True)
        adapter = self.adapter()
        preview = json.loads(self.tools(api,adapter)['validate_workflow'].func())
        self.assertTrue(preview['valid'])
        self.assertIn('image',preview['checkedNodeIds'])
        self.assertEqual(api.reads,['original'])
        self.assertEqual(api.uploads,[])

    def test_corrupt_input_is_not_an_unknown_paid_attempt_in_executor(self):
        api = API(b'broken')
        result = self.execute(api,self.adapter())
        self.assertEqual(result['status'],'failed')
        self.assertEqual(result['failure']['submission'],'not_sent')
        self.assertEqual(result['failure']['phase'],'validation')
        self.assertEqual(self.requests,[])

    def test_mpo_derivative_is_saved_and_original_to_wire_hashes_remain_distinct(self):
        original = image_bytes('MPO')
        api = API(original,repeated=True)
        result = self.execute(api,self.adapter())
        self.assertEqual(result['status'],'succeeded')
        prepared = [item for item in api.uploads if item[1]['kind']=='extracted']
        generated = [item for item in api.uploads if item[1]['kind']=='generated']
        self.assertEqual(len(prepared),1)
        self.assertEqual(len(generated),1)
        raw, derived = prepared[0]
        self.assertNotEqual(raw,original)
        with Image.open(io.BytesIO(raw)) as image:
            self.assertEqual(image.format,'PNG')
            self.assertEqual(image.size,(18,12))
        self.assertEqual(derived['metadata']['preparedFrom']['assetId'],'original')
        self.assertEqual(derived['metadata']['preparedFrom']['sourceHash'],sha256(original).hexdigest())
        metadata = generated[0][1]['metadata']
        self.assertEqual([r['sha256'] for r in metadata['referenceAssets']], [sha256(original).hexdigest()]*2)
        self.assertEqual(metadata['modelReceipt']['referenceHashes'],[sha256(raw).hexdigest()]*2)
        self.assertEqual([r['submittedAssetId'] for r in metadata['referencePreparations']],[derived['id']]*2)
        self.assertEqual(metadata['executionEvidence']['referencePreparations'],metadata['referencePreparations'])
        self.assertEqual(api.raw,original)
        self.assertEqual(len(self.requests),1)

    def test_local_derivative_upload_failure_never_reaches_provider(self):
        api = API(image_bytes('MPO'))
        api.reject_upload = True
        result = self.execute(api,self.adapter())
        self.assertEqual(result['status'],'failed')
        self.assertEqual(result['failure']['submission'],'not_sent')
        self.assertEqual(self.requests,[])

    def test_references_changed_after_preview_are_rechecked_at_execution(self):
        api = API(image_bytes())
        adapter = self.adapter()
        self.assertTrue(json.loads(self.tools(api,adapter)['validate_workflow'].func())['valid'])
        api.raw = b'broken after preview'
        outcome = self.execute(api,adapter)
        self.assertEqual(outcome['status'],'failed')
        self.assertEqual(outcome['failure']['submission'],'not_sent')
        self.assertEqual(self.requests,[])

    def test_mpo_from_generated_or_extracted_image_has_valid_source_mapping(self):
        for kind in ('generated','extracted'):
            with self.subTest(kind=kind):
                api = API(image_bytes('MPO'))
                api.snap['assets'][0]['kind'] = kind
                result = self.execute(api,self.adapter())
                self.assertEqual(result['status'],'succeeded')
                derivative = next(asset for _raw,asset in api.uploads if asset['kind']=='extracted')
                self.assertNotIn('sourceId',derivative)
                self.assertEqual(derivative['metadata']['preparedFrom']['assetId'],'original')

    def test_runtime_tool_builder_retains_actual_model_profile_for_preflight(self):
        from agent.runtime import AgentRuntime
        api = API(image_bytes())
        adapter = self.adapter(max_pixels=200)
        runtime = SimpleNamespace(api=api, executor=SimpleNamespace(image_model=adapter),
            _emit_conversation_event=lambda *_:None, _ensure_running=lambda *_:None)
        tools = {tool.name:tool for tool in AgentRuntime._tools_v2(runtime,'task','parent')}
        self.assertFalse(json.loads(tools['validate_workflow'].func())['valid'])

    def test_missing_reference_file_is_a_local_node_and_asset_diagnostic(self):
        api = API(image_bytes())
        def missing(*_):
            raise FileNotFoundError('private local filesystem path')
        api.asset = missing
        adapter = self.adapter()
        preview = json.loads(self.tools(api,adapter)['validate_workflow'].func())
        outcome = self.execute(api,adapter)
        self.assertFalse(preview['valid'])
        self.assertEqual(outcome['failure']['submission'],'not_sent')
        self.assertIn('original',preview['failures'][0]['message'])
        self.assertNotIn('private local',preview['failures'][0]['message'])
        self.assertEqual(self.requests,[])

    def test_tools_cannot_report_ready_or_queue_when_reference_byte_reader_is_absent(self):
        api = API(image_bytes())
        api.asset = None
        tools = self.tools(api,self.adapter())
        preview = json.loads(tools['validate_workflow'].func())
        self.assertFalse(preview['readyForAgentRun'])
        self.assertIn('image',preview['deferredReferenceNodeIds'])
        with self.assertRaises(ToolException):
            tools['run_nodes'].func(3,SimpleNamespace(tool_call_id='no-image-reader'))
        self.assertEqual(self.requests,[])

    def test_kept_source_still_works_when_its_original_canvas_node_was_deleted(self):
        api = API(image_bytes('MPO'))
        api.snap['assets'][0]['nodeId'] = 'deleted-input-node'
        save = api.upload
        def validate_upload(task_id, raw, metadata):
            if metadata.get('nodeId') and not any(n['id']==metadata['nodeId'] for n in api.snap['task']['graph']['nodes']):
                raise ValueError('Asset producer node no longer exists')
            return save(task_id,raw,metadata)
        api.upload = validate_upload
        outcome = self.execute(api,self.adapter())
        self.assertEqual(outcome['status'],'succeeded')
        derivative = next(asset for _raw,asset in api.uploads if asset['kind']=='extracted')
        self.assertNotIn('nodeId',derivative)
        self.assertEqual(derivative['metadata']['preparedFrom']['assetId'],'original')


if __name__ == '__main__':
    unittest.main()

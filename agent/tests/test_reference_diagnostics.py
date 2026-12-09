"""Offline native tool receipts for known graph-edit rejections."""
import copy
import json
import unittest
import httpx
from agent.business import BusinessAPI
from agent.canvas_tools import build_canvas_tools


class ReferenceDiagnosticsTests(unittest.TestCase):
    def tools(self, handler):
        self.api = BusinessAPI('http://offline.test', 'synthetic', transport=httpx.MockTransport(handler))
        self.addCleanup(self.api.client.close)
        return {tool.name: tool for tool in build_canvas_tools(self.api, 'task', 'parent', lambda _: None, lambda: None)}

    def test_api_reference_rejection_is_native_error_with_safe_known_not_sent_evidence(self):
        for status, code in [(400, 'ASSET_REFERENCE_VERSION_UNDECLARED'), (422, 'ASSET_REFERENCE_MIME_MISMATCH')]:
            with self.subTest(status=status):
                tools = self.tools(lambda request: httpx.Response(status, json={'error': {'code': code,
                    'message': 'private prompt api_key=do-not-echo', 'details': {'raw': 'private body'}}}))
                message = tools['bind_input'].invoke({'type': 'tool_call', 'id': 'rejected', 'name': 'bind_input', 'args': {
                    'expected_revision': 0, 'node_id': 'image', 'input_name': 'references',
                    'value': {'type': 'constant', 'content': [{'assetId': 'upload', 'version': 1}]}}})
                self.assertEqual(message.status, 'error')
                receipt = json.loads(message.content)
                self.assertFalse(receipt['submitted'])
                self.assertEqual((receipt['problem']['code'], receipt['problem']['submission']), (code, 'not_sent'))
                self.assertIn('get_latest_task', receipt['problem']['message'])
                for private in ('private prompt', 'do-not-echo', 'private body'):
                    self.assertNotIn(private, message.content)

    def test_schema_rejection_preserves_registered_field_path_without_payload_or_write(self):
        tools = self.tools(lambda _: self.fail('Rejected tool schema must never reach the API'))
        message = tools['patch_workflow'].invoke({'type':'tool_call','id':'schema','name':'patch_workflow','args':{
            'expected_revision':0,'operations':[{'type':'add_node','node':{'id':'image','type':'image.generate',
                'position':{'x':0,'y':0},'data':{'label':'image','inputsValues':{
                    'references':{'type':'template','content':['private prompt']},'private-key':'secret value'}}}}]}})
        self.assertEqual(message.status,'error')
        receipt=json.loads(message.content)
        self.assertEqual((receipt['problem']['code'],receipt['problem']['submission']),('INVALID_TOOL_SCHEMA','not_sent'))
        self.assertTrue(any(row['path']=='operations[0].node.data.inputsValues.references.content' and 'string' in row['reason'] for row in receipt['fieldErrors']))
        for private in ('private prompt','private-key','secret value'):
            self.assertNotIn(private,message.content)

    def test_current_reference_lookup_copies_only_declared_asset_version_and_mime(self):
        snapshot={'task':{'id':'task','revision':4,'graph':{'schemaVersion':2,'nodes':[],'edges':[]}},'assets':[
            {'id':'upload','taskId':'task','mimeType':'image/png','createdAt':'2026-12-08T00:00:00Z'},
            {'id':'versioned','taskId':'task','version':3,'mimeType':'image/jpeg'},
            {'id':'foreign','taskId':'other','version':1,'mimeType':'image/png'}]}
        before=copy.deepcopy(snapshot)
        tools=self.tools(lambda _:httpx.Response(200,json=snapshot))
        receipt=json.loads(tools['get_latest_task'].invoke({'asset_id':'upload'}))
        self.assertEqual(receipt['assetRefs'],[{'assetId':'upload','mimeType':'image/png'}])
        self.assertEqual(receipt['assets'],[snapshot['assets'][0]])
        receipt=json.loads(tools['get_latest_task'].invoke({'asset_id':'versioned'}))
        self.assertEqual(receipt['assetRefs'],[{'assetId':'versioned','version':3,'mimeType':'image/jpeg'}])
        self.assertEqual(json.loads(tools['get_latest_task'].invoke({'asset_id':'foreign'}))['assetRefs'],[])
        self.assertEqual(snapshot,before)

    def test_local_unknown_input_is_known_not_sent_with_redacted_field_diagnostic(self):
        class LocalAPI:
            def snapshot(self,_task):
                return {'task':{'id':'task','revision':0,'graph':{'schemaVersion':2,'nodes':[],'edges':[]}},'assets':[]}
            def actions(self,task,build):
                build(self.snapshot(task))
                raise AssertionError('Invalid graph must not be saved')
        tools={tool.name:tool for tool in build_canvas_tools(LocalAPI(),'task','parent',lambda _:None,lambda:None)}
        message=tools['patch_workflow'].invoke({'type':'tool_call','id':'local','name':'patch_workflow','args':{
            'expected_revision':0,'operations':[{'type':'add_node','node':{'id':'private-node','type':'image.generate',
                'position':{'x':0,'y':0},'data':{'label':'image','inputsValues':{
                    'private-field':{'type':'constant','content':'private prompt'}}}}}]}})
        self.assertEqual(message.status,'error')
        receipt=json.loads(message.content)
        self.assertEqual(receipt['problem']['submission'],'not_sent')
        self.assertEqual(receipt['fieldErrors'],[{'path':'data.inputsValues.<field>','reason':'unsupported input field for this node type'}])
        for private in ('private-node','private-field','private prompt'):
            self.assertNotIn(private,message.content)

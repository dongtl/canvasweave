import copy
import json
import unittest
from langchain.tools import ToolRuntime
from agent.canvas_tools import build_canvas_tools
from agent.workflow_advisories import image_workflow_advisories
from agent.v2 import validate_executable_graph


class WorkflowAdvisoryTests(unittest.TestCase):
    def setUp(self):
        self.graph = {'schemaVersion': 2, 'nodes': [
            {'id': 'document', 'type': 'document.extract', 'data': {'inputsValues': {
                'files': {'type': 'constant', 'content': []}}}},
            {'id': 'image', 'type': 'image.generate', 'data': {'config': {'size': '1728x2304'},
                'inputsValues': {'prompt': {'type': 'ref', 'content': ['document', 'text']}}}},
        ], 'edges': [{'sourceNodeID': 'document', 'targetNodeID': 'image'}]}

    def test_direct_document_prompt_is_warning_not_invalid_or_mutation(self):
        before = copy.deepcopy(self.graph)
        class API:
            def snapshot(_self, _id):
                return {'task': {'id':'task','revision': 7, 'graph': self.graph}}
        tools = {tool.name: tool for tool in build_canvas_tools(API(), 'task', 'run', lambda _: None, lambda: None)}
        result = json.loads(tools['validate_workflow'].invoke({}))
        self.assertTrue(result['valid'])
        self.assertFalse(result['readyForAgentRun'])
        self.assertEqual(result['warnings'][0]['code'], 'DOCUMENT_TEXT_AS_IMAGE_PROMPT')
        self.assertEqual(result['warnings'][1]['code'], 'PRESERVE_WITHOUT_REFERENCE')
        self.assertEqual(before, self.graph)

    def test_agent_run_refuses_raw_document_prompt_without_submitting(self):
        _, manual_order, _ = validate_executable_graph(self.graph, 'all', None)
        self.assertEqual(manual_order, ['document', 'image'])
        class API:
            def snapshot(_self, _id):
                return {'task': {'id':'task','revision': 7, 'graph': self.graph}}
            def submit_run(_self, *_args):
                self.fail('Agent must not submit the raw document as an image prompt')
        tools = {item.name: item for item in build_canvas_tools(API(), 'task', 'run', lambda _: None, lambda: None)}
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='call-raw-document', store=None)
        result = tools['run_nodes'].invoke({'expected_revision': 7, 'runtime': runtime})
        self.assertIn('DOCUMENT_TEXT_AS_IMAGE_PROMPT', result)
        self.assertIn('未提交', result)

    def test_agent_run_accepts_organized_prompt(self):
        self.graph['nodes'][1]['data']['config']['preserveReference'] = False
        self.graph['nodes'][1]['data']['inputsValues']['prompt'] = {
            'type': 'constant', 'content': '桌面上的红色水杯，柔和侧光，纯色背景'}
        class API:
            def snapshot(_self, _id):
                return {'task': {'id':'task','revision': 7, 'graph': self.graph}}
            def submit_run(_self, _task_id, payload):
                return {'run': {'id': 'queued-image-run', 'status': 'queued'}}
        tools = {item.name: item for item in build_canvas_tools(API(), 'task', 'run', lambda _: None, lambda: None)}
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='call-organized', store=None)
        self.assertTrue(json.loads(tools['validate_workflow'].invoke({}))['readyForAgentRun'])
        result = tools['run_nodes'].invoke({'expected_revision': 7, 'runtime': runtime})
        self.assertIn('queued-image-run', result)

    def test_guidance_is_scoped_and_does_not_demand_llm_for_explicit_prompt(self):
        self.assertEqual(image_workflow_advisories(self.graph, ['document']), [])
        inputs = self.graph['nodes'][1]['data']['inputsValues']
        inputs['prompt'] = {'type': 'constant', 'content': '桌面上的红色水杯'}
        inputs['references'] = {'type': 'constant', 'content': [{'assetId': 'original'}]}
        self.assertEqual(image_workflow_advisories(self.graph, ['image']), [])

    def test_model_catalog_validation_and_run_submission_use_same_limits(self):
        self.graph['nodes'][1]['data']['config']['size'] = '1K'
        class API:
            def snapshot(_self, _id):
                return {'task': {'revision': 7, 'graph': self.graph}}
            def submit_run(_self, *_args):
                self.fail('Invalid model size must be rejected before queueing')
        tools = {tool.name: tool for tool in build_canvas_tools(API(), 'task', 'run', lambda _: None,
                    lambda: None, image_model_id='doubao-seedream-5-0-260128')}
        definition = json.loads(tools['list_node_definitions'].invoke({'query': 'image.generate'}))['definitions'][0]
        self.assertNotIn('1K', definition['capabilities']['imageConstraints']['supportedSizes'])
        self.assertFalse(json.loads(tools['validate_workflow'].invoke({}))['valid'])
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None,
                              tool_call_id='call-1', store=None)
        result = tools['run_nodes'].invoke({'expected_revision': 7, 'runtime': runtime})
        self.assertFalse(json.loads(result)['submitted'])
        self.assertEqual(json.loads(result)['failures'][0]['recovery'],'repair')


if __name__ == '__main__':
    unittest.main()

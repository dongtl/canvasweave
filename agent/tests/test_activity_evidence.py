import unittest
from unittest.mock import patch
from types import SimpleNamespace
from agent.activity_evidence import ToolEvidenceTracker
from agent.runtime import AgentRuntime


class ActivityEvidenceTests(unittest.TestCase):
    def test_legacy_unsent_receipts_keep_deterministic_admission_codes(self):
        tracker = ToolEvidenceTracker()
        for code in ('MODEL_SNAPSHOT_REQUIRED', 'TASK_NOT_FOUND', 'INVALID_REVISION'):
            with self.subTest(code=code):
                receipt = {'submitted':False, 'code':code}
                problem = tracker.failed('call', 'run_nodes', '', receipt)
                self.assertEqual((problem['code'], problem['submission']), (code, 'not_sent'))

    def test_structured_input_diagnosis_has_known_submission_and_resolves_when_run_is_admitted(self):
        import json
        tracker=ToolEvidenceTracker();tracker.start({'id':'invalid','name':'run_nodes','args':{'scope':'all'}})
        feedback={'submitted':False,'failures':[{'schemaVersion':1,'code':'INPUT_VALIDATION_FAILED','category':'input','phase':'validation','submission':'not_sent','recovery':'repair','message':'private input text'}]}
        progress=tracker.finish('invalid','run_nodes',json.dumps(feedback),error=True)
        self.assertEqual(progress['problem']['code'],'INPUT_VALIDATION_FAILED')
        self.assertEqual(progress['problem']['submission'],'not_sent')
        self.assertNotIn('private input text',str(progress))
        tracker.start({'id':'corrected','name':'run_nodes','args':{'scope':'all'}})
        self.assertEqual(tracker.finish('corrected','run_nodes','{"runId":"child","status":"queued"}')['resolvesToolCallIds'],['invalid'])

    def test_explicit_review_admission_runs_pinned_review_and_blocks_execution_in_summary(self):
        calls, responses = [], []
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(snapshot=lambda _: {'task':{'graph':{'schemaVersion':2},'messages':[]}},delivery_report=lambda *args: {},actions=lambda *args: None)
        runtime._agent_inputs = lambda *args: ({}, {})
        runtime._tools_v2 = lambda *args, **kwargs: []
        runtime._emit_conversation_event = lambda *args: None
        runtime._ensure_running = lambda *args: None
        runtime._delivery_reviewer = lambda *args: SimpleNamespace(review=lambda *args, **kwargs: (calls.append((args, kwargs)) or {'status':'not_checked','items':[]}))
        runtime.conversation = SimpleNamespace(respond=lambda *args, **kwargs: (responses.append(kwargs) or '检查记录已保存'))
        with patch('agent.runtime.build_authoritative_delivery_context', return_value=lambda *args: {'items':[]}), patch('agent.runtime.delivery_report_text', return_value='已有检查报告'), patch('agent.runtime.result_references', return_value=[]):
            runtime.chat('p','只补查已有成果','r',run={'id':'r','operation':'chat','deliveryReview':{'mode':'missing_only','scopeHash':'scope','sourceGoalId':'g'}})
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0][1]['review_mode'],'missing_only')
        self.assertTrue(responses[0]['delivery_review_only'])

    def test_normal_preflight_return_is_failed_not_completed(self):
        tracker = ToolEvidenceTracker()
        tracker.start({'id': 'local', 'name': 'run_nodes', 'args': {'scope': 'all'}})
        progress = tracker.finish('local', 'run_nodes', '{"submitted":false,"code":"DOCUMENT_TEXT_AS_IMAGE_PROMPT","message":"private content"}')
        self.assertEqual(progress['type'], 'tool.failed')
        self.assertEqual(progress['problem']['submission'], 'not_sent')
        self.assertNotIn('private content', str(progress))
        progress = tracker.finish('local', 'run_nodes', 'Workflow is not executable: private content')
        self.assertEqual(progress['problem']['code'], 'WORKFLOW_NOT_EXECUTABLE')

    def test_read_receipts_keep_only_owned_identity_fields_and_runtime_forwards(self):
        tracker = ToolEvidenceTracker()
        receipt = {'assetId': 'image', 'version': 2, 'sourceHash': 'a' * 64, 'pixels': 'private pixel data'}
        progress = tracker.finish('view', 'compare_workspace_images', '', {'images': [receipt]})
        self.assertEqual(progress['readAssets'], [{'assetId':'image','version':2,'sha256':'a'*64,'kind':'image'}])
        self.assertNotIn('private pixel', str(progress))
        sent = []
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(conversation_event=lambda *args: sent.append(args[-1]))
        runtime._emit_conversation_event('p', 'r', progress)
        self.assertEqual(sent[-1]['readAssets'], progress['readAssets'])

    def test_runtime_preserves_problem_and_resolution_facts_at_api_boundary(self):
        sent = []
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(conversation_event=lambda *args: sent.append(args[-1]))
        problem = {'code': 'REVISION_CONFLICT', 'message': '版本变化', 'submission': 'not_sent', 'scope': 'a' * 64}
        runtime._emit_conversation_event('p', 'r', {'type': 'tool.failed', 'toolName': 'run_nodes', 'problem': problem})
        self.assertEqual(sent[-1]['problem'], problem)
        runtime._emit_conversation_event('p', 'r', {'type': 'tool.completed', 'toolName': 'run_nodes', 'resolvesToolCallIds': ['call'], 'resolutionScope': 'a' * 64})
        self.assertEqual(sent[-1]['resolvesToolCallIds'], ['call'])

    def test_preflight_rejections_resolve_only_for_same_submitted_scope(self):
        tracker = ToolEvidenceTracker()
        for call_id in ['a', 'b', 'c']:
            tracker.start({'id': call_id, 'name': 'run_nodes', 'args': {'scope': 'node', 'node_id': 'image'}})
            problem = tracker.failed(call_id, 'run_nodes', '未提交 · ACCEPTANCE_REQUIRED · secret input')
            self.assertEqual(problem['submission'], 'not_sent')
            self.assertNotIn('secret input', problem['message'])
        tracker.start({'id': 'other', 'name': 'run_nodes', 'args': {'scope': 'node', 'node_id': 'another'}})
        self.assertEqual(tracker.completed('other', 'run_nodes', {'runId': 'other-run'}), {})
        tracker.start({'id': 'ok', 'name': 'run_nodes', 'args': {'scope': 'node', 'node_id': 'image', 'expected_revision': 9}})
        resolution = tracker.completed('ok', 'run_nodes', {'runId': 'accepted'})
        self.assertEqual(resolution['resolvesToolCallIds'], ['a', 'b', 'c'])
        self.assertEqual(resolution['resolutionScope'], problem['scope'])
        self.assertEqual(tracker.completed('ok', 'run_nodes', {'runId': 'accepted'}), {})

    def test_revision_conflict_is_pre_submission_but_unknown_error_is_not(self):
        tracker = ToolEvidenceTracker()
        tracker.start({'id': 'a', 'name': 'run_nodes', 'args': {}})
        problem = tracker.failed('a', 'run_nodes', 'Workflow revision changed. Call get_latest_task, inspect the graph, then retry with its revision.')
        self.assertEqual(problem['code'], 'REVISION_CONFLICT')
        self.assertEqual(problem['submission'], 'not_sent')
        unknown = tracker.failed('a', 'run_nodes', 'Bearer secret data:image/png;base64,AAAA')
        self.assertEqual(unknown['submission'], 'unknown')
        self.assertNotIn('secret', unknown['message'])

    def test_read_tools_and_non_receipts_cannot_resolve_failed_execution(self):
        tracker = ToolEvidenceTracker()
        tracker.start({'id': 'a', 'name': 'run_nodes', 'args': {}})
        tracker.failed('a', 'run_nodes', '未提交 · ACCEPTANCE_REQUIRED · more')
        tracker.start({'id': 'read', 'name': 'read_delivery_status', 'args': {}})
        self.assertEqual(tracker.completed('read', 'read_delivery_status', {'runId': 'fake'}), {})
        self.assertEqual(tracker.completed('a', 'run_nodes', {'message': 'looks good'}), {})

import unittest
from unittest.mock import Mock
from types import SimpleNamespace

from langchain_core.messages import AIMessage, ToolMessage

from agent.delivery_review import ImageDeliveryReviewMiddleware, build_delivery_context


class DeliveryRegressionTests(unittest.TestCase):
    def test_review_turn_rejects_delegation_before_it_can_create_a_resume(self):
        from agent.delivery_review import AuthoritativeDeliveryMiddleware
        middleware = AuthoritativeDeliveryMiddleware(lambda force=False: None, review_only=True)
        for tool_name in ('delegate_task', 'steer_agent_task', 'cancel_agent_task'):
            with self.subTest(tool=tool_name):
                request = SimpleNamespace(state={'messages': []},
                                          tool_call={'name': tool_name, 'id': 'delegate', 'args': {}})
                result = middleware.wrap_tool_call(request, lambda _: self.fail('team action can queue a coordinator turn'))
                self.assertEqual(result.status, 'error')

    def test_authoritative_draft_returns_findings_once_and_blocks_paid_retry(self):
        from agent.delivery_review import AuthoritativeDeliveryMiddleware
        report = {'status': 'needs_adjustment', 'issues': [{'code': 'REQUIREMENT_UNCOVERED', 'message': '缺少百合。'}],
                  'items': [{'id': 'leaf', 'description': '叶子', 'checks': [{'verdict': 'failed', 'findings': ['出现文字。']}]}]}
        middleware = AuthoritativeDeliveryMiddleware(lambda force=False: report, review_only=True)
        request = SimpleNamespace(state={'messages': []}, tool_call={'name': 'run_nodes', 'id': 'retry', 'args': {}})
        self.assertEqual(middleware.wrap_tool_call(request, lambda _: self.fail('paid retry allowed')).status, 'error')
        result = middleware.after_model({'messages': [AIMessage(content='全部通过')]}, None)
        self.assertNotIn('jump_to', result)
        self.assertIn('缺少百合', result['messages'][0].content)
        self.assertIn('出现文字', result['messages'][0].content)

    def test_report_scope_ignores_old_outputs_but_uses_current_chat_review(self):
        from agent.delivery_review import build_authoritative_delivery_context
        report = {'goalId': 'goal', 'acceptanceRevision': 1, 'status': 'not_checked', 'issues': [], 'items': []}
        api = Mock()
        api.snapshot.return_value = {'runs': [{'id': 'old', 'operation': 'execute', 'goalId': 'goal',
                                              'imageNodeIds': ['image']}]}
        api.workspace.return_value = {'goal': {'id': 'goal', 'acceptance': {}}, 'delivery': report}
        api.delivery_report.return_value = report
        context = build_authoritative_delivery_context(api, 'task', {'id': 'chat', 'operation': 'chat', 'goalId': 'goal'})
        self.assertIsNone(context())
        api.delivery_report.assert_not_called()
        report['session'] = {'ownerRunId': 'chat'}
        self.assertIs(context(), report)

    def test_image_execution_resume_reviews_before_coordinator_and_keeps_successful_draft(self):
        from agent.runtime import AgentRuntime
        runtime = AgentRuntime.__new__(AgentRuntime)
        runtime._ensure_running = lambda *_: None
        runtime._emit_conversation_event = lambda *_: None
        runtime.api = Mock()
        report = {'goalId': 'goal', 'acceptanceRevision': 1, 'status': 'reviewing',
                  'batches': [{'id': 'batch'}], 'issues': [], 'items': []}
        runtime.api.workspace.return_value = {'goal': {'id': 'goal'}, 'delivery': report,
            'events': [{'id': 'event', 'type': 'run.succeeded', 'runId': 'gen'}]}
        runtime.api.snapshot.return_value = {'runs': [{'id': 'gen', 'operation': 'execute', 'goalId': 'goal',
                                                       'imageNodeIds': ['node']}], 'nodeRuns': []}
        runtime.api.delivery_report.return_value = report
        outcomes = []
        runtime._delivery_reviewer = lambda *args: SimpleNamespace(review=lambda *args: outcomes.append('review') or
            {**report, 'status': 'not_checked'})
        runtime.chat = lambda *args, **kwargs: outcomes.append(('chat', kwargs['delivery_report']['status']))
        result = runtime.execute({'task': {'id': 'task', 'graph': {'schemaVersion': 2}},
            'run': {'id': 'resume', 'operation': 'resume', 'parentRunId': 'gen', 'goalId': 'goal', 'resumeEventIds': ['event']}})
        self.assertEqual(outcomes, ['review', ('chat', 'not_checked')])
        self.assertEqual(result['status'], 'succeeded')

    def test_failed_or_unknown_upstream_routes_to_diagnosis_instead_of_forced_delivery_review(self):
        from agent.runtime import AgentRuntime
        for status in ('failed', 'unknown'):
            with self.subTest(status=status):
                runtime = AgentRuntime.__new__(AgentRuntime)
                runtime._ensure_running = lambda *_: None
                runtime.api = Mock()
                report = {'goalId': 'goal', 'acceptanceRevision': 1, 'status': 'needs_adjustment', 'batches': [],
                          'issues': [{'code': 'EXECUTION_UNKNOWN'}] if status == 'unknown' else [], 'items': []}
                runtime.api.workspace.return_value = {'goal': {'id': 'goal'}, 'delivery': report,
                    'events': [{'id': 'event', 'type': f'run.{status}', 'runId': 'gen'}]}
                runtime.api.snapshot.return_value = {
                    'task': {'graph': {'nodes': []}},
                    'runs': [{'id': 'gen', 'operation': 'execute', 'status': status, 'goalId': 'goal',
                              'imageNodeIds': ['removed-image']}],
                    'nodeRuns': [{'id': 'upstream', 'runId': 'gen', 'nodeId':'text','nodeType': 'llm', 'status': status,
                                  **({'failure':{'schemaVersion':1,'code':'INPUT_VALIDATION_FAILED','category':'input','phase':'validation','submission':'not_sent','recovery':'repair','message':'Invalid text input'}} if status=='failed' else {})}],
                }
                runtime.api.delivery_report.return_value = report
                runtime._delivery_reviewer = Mock()
                runtime.chat = Mock()
                runtime.execute({'task': {'id': 'task', 'graph': {'schemaVersion': 2}},
                                 'run': {'id': 'resume', 'operation': 'resume', 'parentRunId': 'gen', 'goalId': 'goal',
                                         'resumeEventIds': ['event']}})
                runtime._delivery_reviewer.assert_not_called()
                self.assertNotIn('delivery_report',runtime.chat.call_args.kwargs)
                self.assertIn('恢复观察',runtime.chat.call_args.args[1])
                self.assertIn('"mode": "verify"' if status=='unknown' else '"mode": "repair"',runtime.chat.call_args.args[1])

    def test_normal_chat_ignores_outputs_finishing_in_an_unrelated_run(self):
        class API:
            finished = False

            def snapshot(self, task_id):
                return {
                    'task': {'graph': {'nodes': [{'id': 'image'}]}},
                    'assets': [{'id': 'output', 'kind': 'generated', 'mimeType': 'image/png',
                                'version': 1, 'metadata': {'storage': {'sha256': 'hash'}}}]
                              if self.finished else [],
                    'runs': [{'id': 'previous-run', 'operation': 'execute', 'status': 'succeeded'}],
                    'nodeRuns': [{'id': 'record', 'nodeId': 'image', 'runId': 'previous-run',
                                  'outputs': {'images': [{'assetId': 'output'}]}}]
                                if self.finished else [],
                }

            def workspace(self, task_id):
                return {'entries': []}

        api = API()
        context = build_delivery_context(api, 'task', {'id': 'chat', 'operation': 'chat'})
        api.finished = True
        self.assertEqual(context()['outputs'], [])

    def test_rejected_goal_completion_blocks_followup_paid_run(self):
        middleware = ImageDeliveryReviewMiddleware(lambda force=False: {
            'outputs': [{'assetId': 'output', 'version': 1, 'sourceHash': 'hash', 'sources': []}],
            'entries': [], 'pending': False,
        })
        executed = []

        def handler(request):
            executed.append(request.tool_call['name'])
            return ToolMessage(content='submitted', tool_call_id=request.tool_call['id'])

        completion = SimpleNamespace(state={'messages': []}, tool_call={
            'name': 'update_task_goal', 'id': 'goal', 'args': {'status': 'deliverable'}})
        rejected = middleware.wrap_tool_call(completion, handler)
        self.assertEqual(rejected.status, 'error')
        generation = SimpleNamespace(state={'messages': []}, tool_call={
            'name': 'run_nodes', 'id': 'run', 'args': {}})
        middleware.wrap_tool_call(generation, handler)
        self.assertEqual(executed, [])

    def test_pending_first_output_cannot_be_marked_deliverable(self):
        middleware = ImageDeliveryReviewMiddleware(lambda force=False: {
            'outputs': [], 'entries': [], 'pending': True,
        })
        executed = []
        request = SimpleNamespace(state={'messages': []}, tool_call={
            'name': 'update_task_goal', 'id': 'goal', 'args': {'status': 'deliverable'}})
        result = middleware.wrap_tool_call(request, lambda _: executed.append(True))
        self.assertEqual(executed, [])
        self.assertEqual(result.status, 'error')

    def test_pending_first_output_does_not_return_a_completed_claim(self):
        middleware = ImageDeliveryReviewMiddleware(lambda force=False: {
            'outputs': [], 'entries': [], 'pending': True,
        })
        result = middleware.after_model({'messages': [AIMessage(content='全部完成，可发布')]}, None)
        self.assertIsNotNone(result)
        self.assertIn('排队或执行', result['messages'][0].content)


if __name__ == '__main__':
    unittest.main()

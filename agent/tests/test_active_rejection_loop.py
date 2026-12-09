"""Native writes must get a repair opportunity before a stalled loop is reported."""
import json
import unittest
from unittest.mock import patch

import httpx
from deepagents import create_deep_agent
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import ToolException, tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Overwrite

from agent.conversation import DeepConversation
from agent.runtime_control import RunInterrupted
from agent.team_tools import build_team_tools
from test_authoritative_completion import DeliveryService
from test_tool_output_recovery import ScriptModel


def call(name, ident, **args):
    return {'name': name, 'id': ident, 'args': args}


def batch(*calls):
    return AIMessage(content='', tool_calls=list(calls))


def write(ident, value='invalid'):
    return call('update_task_goal', ident, acceptance=value)


class ActiveLoopTests(unittest.TestCase):
    def setUp(self):
        self.saver = MemorySaver()
        self.events = []
        self.saved = []
        self.recovery = {'goalId': 'goal', 'goalStatus': 'active',
                         'hasRelatedExecutionWork': False, 'failures': []}
        problem = {'code': 'INVALID_ACCEPTANCE', 'message': 'The acceptance field is invalid.',
                   'submission': 'not_sent'}

        @tool
        def update_task_goal(acceptance: str = '', status: str = '') -> str:
            """Save validated goal fields to the current task."""
            if acceptance.startswith('invalid'):
                rejected = dict(problem)
                if ':' in acceptance:
                    field = acceptance.split(':')[1]
                    code = 'invalid_media_type' if field.endswith('mediaType') else 'unknown_node'
                    rejected['details'] = {'fieldErrors': [{'path': field, 'code': code}]}
                raise ToolException(json.dumps({'problem': rejected}))
            self.saved.append(acceptance or status)
            return json.dumps({'id': self.recovery['goalId'], 'status': 'active'})

        update_task_goal.handle_tool_error = True
        update_task_goal.handle_validation_error = json.dumps({'problem': dict(problem, code='INVALID_TOOL_SCHEMA')})

        @tool
        def read_task() -> str:
            """Read the current task for diagnosis."""
            return 'The goal is active.'

        self.tools = [update_task_goal, read_task]

    def respond(self, replies, *, run_id='owner', review_only=False):
        model = ScriptModel(replies=replies)
        answer = DeepConversation(model, self.saver).respond('loop-test', run_id, 'Continue', [], [],
            self.tools, self.events.append, lambda: None, delivery_report_context=lambda _: None,
            recovery_context=lambda: self.recovery, delivery_review_only=review_only, locale='en')
        return answer, model._seen

    def loop(self, prefix='', value='invalid'):
        # Even the text-only summary is offered another call: it must use its
        # saved-facts fallback and never execute that call.
        replies = []
        for index in range(7):
            replies.extend([batch(write(f'{prefix}bad-{index}', value)), batch(call('read_task', f'{prefix}read-{index}'))])
        return replies + [AIMessage(content='Done')] * 4

    def test_loop_with_interleaved_reads_and_new_ids_reports_before_any_pure_final(self):
        for value in ('invalid', {'malformed': True}):
            with self.subTest(value=value):
                self.setUp()
                graphs = []
                def capture(**kwargs):
                    graph = create_deep_agent(**kwargs)
                    graphs.append(graph)
                    return graph
                with patch('agent.conversation.create_deep_agent', side_effect=capture):
                    answer, seen = self.respond(self.loop(value=value))
                self.assertIn('Automatic recovery made no further progress', answer)
                self.assertEqual(len(seen), 6)
                self.assertTrue(any(isinstance(m, HumanMessage) and str(m.id).startswith('recovery-feedback:')
                                    for m in seen[3]))
                self.assertEqual(len([row for row in self.events if row['type'] == 'tool.failed']), 3)
                self.assertIn('Platform task report facts', seen[-1][-1].text)
                self.assertEqual(self.saved, [])
                messages = graphs[0].get_state({'configurable': {'thread_id': 'loop-test:deep-chat'}}).values['messages']
                requested = [c['id'] for m in messages if isinstance(m, AIMessage) for c in m.tool_calls]
                received = [m.tool_call_id for m in messages if isinstance(m, ToolMessage)]
                self.assertCountEqual(requested, received)

    def test_parallel_calls_are_one_repair_opportunity_and_saved_correction_allows_long_work(self):
        parallel = batch(*(write(f'parallel-{i}') for i in range(4)))
        replies = [parallel, batch(write('bad-again')), batch(write('repair', 'fixed'))]
        replies.extend(batch(write(f'save-{i}', f'accepted-{i}')) for i in range(15))
        answer, seen = self.respond([*replies, AIMessage(content='All fields saved')])
        self.assertEqual(answer, 'All fields saved')
        self.assertEqual(len(self.saved), 16)
        self.assertFalse(any(str(m.id).startswith('recovery-feedback:') for m in seen[1]))
        self.assertTrue(any(str(m.id).startswith('recovery-feedback:') for m in seen[2]))
        updates = [r for r in self.events if r.get('toolName') == 'update_task_goal']
        self.assertFalse(any('resolvesToolCallIds' in r or 'resolvesToolCalls' in r for r in updates))

    def test_compacted_reopen_retains_current_batch_count_but_not_foreign_scope(self):
        for owner, goal, expected in [('owner', 'goal', 1), ('other-owner', 'goal', 3), ('owner', 'other-goal', 3)]:
            with self.subTest(owner=owner, goal=goal):
                self.setUp()
                graphs = []
                def capture(**kwargs):
                    graph = create_deep_agent(**kwargs)
                    graphs.append(graph)
                    return graph
                with patch('agent.conversation.create_deep_agent', side_effect=capture):
                    self.respond([batch(write('previous-1')), batch(write('previous-2')),
                                  *[AIMessage(content='Incomplete') for _ in range(4)]])
                graphs[0].update_state({'configurable': {'thread_id': 'loop-test:deep-chat'}},
                    {'messages': Overwrite([HumanMessage(content='Compacted previous messages')])})
                self.events.clear()
                self.recovery['goalId'] = goal
                answer, _ = self.respond(self.loop('reopened-'), run_id=owner)
                self.assertIn('Automatic recovery made no further progress', answer)
                self.assertEqual(len([r for r in self.events if r['type'] == 'tool.failed']), expected)

    def test_unrelated_saved_fields_do_not_clear_acceptance_stall(self):
        replies = [batch(write('bad-1')), batch(call('update_task_goal', 'unrelated-1', status='active')),
                   batch(write('bad-2')), batch(call('update_task_goal', 'unrelated-2', status='active')),
                   batch(write('bad-3')), *self.loop('extra-')]
        answer, _ = self.respond(replies)
        self.assertIn('Automatic recovery made no further progress', answer)
        self.assertEqual(self.saved, ['active', 'active'])
        self.assertEqual(len([r for r in self.events if r['type'] == 'tool.failed']), 3)

    def test_active_status_receipts_do_not_settle_refused_completion(self):
        for code in ('GOAL_NOT_READY', 'DELIVERY_NOT_READY'):
            with self.subTest(code=code):
                self.setUp()
                service = DeliveryService(self)
                self.tools = build_team_tools(service.api, 'task', 'owner', None, lambda _: None, lambda: None)
                service.before_update = lambda: (httpx.Response(409, json={'error': {'code': code}})
                    if service.goal_updates[-1]['status'] == 'completed' else None)
                replies = []
                for i in range(5):
                    replies.extend(batch(call('update_task_goal', f'{status}-{i}', status=status))
                                   for status in ('completed', 'active'))
                answer, seen = self.respond([*replies, AIMessage(content='Finished')])
                self.assertEqual([row['status'] for row in service.goal_updates],
                                 ['completed', 'active', 'completed', 'active', 'completed'])
                self.assertEqual(len(seen), 6)
                self.assertIn('Automatic recovery made no further progress', answer)

    def test_verified_completion_receipt_settles_earlier_completion_refusal(self):
        service = DeliveryService(self)
        self.tools = build_team_tools(service.api, 'task', 'resume', None, lambda _: None, lambda: None)
        service.before_update = lambda: (httpx.Response(409, json={'error': {'code': 'GOAL_NOT_READY'}})
                                         if len(service.goal_updates) < 3 else None)
        replies = [batch(call('update_task_goal', f'attempt-{i}', status='completed')) for i in range(3)]
        answer, calls = service.respond('Complete the goal', tools=self.tools,
            model=ScriptModel(replies=[*replies, AIMessage(content='')]))
        self.assertEqual(calls, 4)
        self.assertEqual(len(service.goal_updates), 3)
        self.assertIn('marked complete', answer)

    def test_fresh_review_only_refusals_end_in_protected_report(self):
        for unknown in (False, True):
            with self.subTest(unknown=unknown):
                self.setUp()
                if unknown:
                    self.recovery.update(mode='verify', unknownNodeIds=['image'], failures=[{
                        'submission': 'unknown', 'recovery': 'verify', 'message': 'Image request needs verification.'}])
                _, seen = self.respond(self.loop(), review_only=True)
                refused = [row for row in self.events if row['type'] == 'tool.failed']
                self.assertEqual(len(refused), 3)
                self.assertTrue(all((r['problem']['code'], r['problem']['submission']) ==
                                    ('DELIVERY_REVIEW_ONLY', 'not_sent') for r in refused))
                self.assertEqual(self.saved, [])
                self.assertEqual(len(seen), 6)
                facts = json.loads(seen[-1][-1].text.split('\n', 1)[1])
                self.assertFalse(facts['recoveryExhausted'])
                self.assertEqual(facts['unknownSubmission'], unknown)
                self.assertEqual(facts['goalStatus'], 'active')

    def test_changing_unknown_argument_keys_cannot_split_the_same_schema_refusal(self):
        service = DeliveryService(self)
        self.tools = build_team_tools(service.api, 'task', 'owner', None, lambda _: None, lambda: None)
        attempts = [batch(call('update_task_goal', f'bad-{i}', **{f'synthetic-private-{i}': i}))
                    for i in range(5)]
        answer, seen = self.respond([*attempts, *[AIMessage(content='Finished') for _ in range(4)]])
        self.assertEqual(len(seen), 4)
        self.assertEqual(service.goal_updates, [])
        self.assertIn('Automatic recovery made no further progress', answer)

    def test_corrected_local_goal_fields_allow_further_writes(self):
        for bad, fixed in [({'constraints': 'not an array'}, {'constraints': [], 'status': 'active'}),
                           ({'plan': [], 'unknown-extra': 1}, {'plan': []}),
                           ({'plan': [], 'unknown-extra': 1}, {'plan': [], 'status': 'active'}),
                           ({'plan': [], 'status': 'active', 'unknown-extra': 1}, {'plan': []})]:
            with self.subTest(bad=list(bad), fixed=list(fixed)):
                self.setUp()
                service = DeliveryService(self)
                self.tools = build_team_tools(service.api, 'task', 'owner', None, lambda _: None, lambda: None)
                replies = [batch(call('update_task_goal', f'change-{i}', **args))
                           for i, args in enumerate([bad, bad, fixed, bad, fixed])]
                answer, _ = self.respond([*replies, *[AIMessage(content='Saved') for _ in range(4)]])
                self.assertEqual(len(service.goal_updates), 2)
                self.assertEqual(answer, 'Saved')

        self.setUp()
        service = DeliveryService(self)
        self.tools = build_team_tools(service.api, 'task', 'owner', None, lambda _: None, lambda: None)
        bad = {'plan': [], 'unknown-extra': 1}
        status_only = {'status': 'active'}
        replies = [batch(call('update_task_goal', f'scope-{i}', **args))
                   for i, args in enumerate([bad, status_only, bad, status_only, bad, status_only])]
        answer, _ = self.respond([*replies, *[AIMessage(content='Finished') for _ in range(4)]])
        self.assertEqual(service.goal_updates, [{'parentRunId': 'owner', 'status': 'active'}] * 2)
        self.assertIn('Automatic recovery made no further progress', answer)

    def test_malformed_goal_arguments_are_known_local_refusals_in_native_loop(self):
        secret = 'synthetic-private-field-or-value'
        for args, code in [({'plan': secret}, 'INVALID_PLAN'), ({'status': [secret]}, 'INVALID_GOAL'),
                           ({secret: secret}, 'INVALID_GOAL')]:
            with self.subTest(code=code, field=next(iter(args))):
                self.setUp()
                service = DeliveryService(self)
                self.tools = build_team_tools(service.api, 'task', 'owner', None, lambda _: None, lambda: None)
                replies = [batch(call('update_task_goal', f'attempt-{i}', **args)) for i in range(5)]
                answer, seen = self.respond([*replies, *[AIMessage(content='Finished') for _ in range(4)]])
                failures = [r['problem'] for r in self.events if r['type'] == 'tool.failed']
                self.assertEqual([(p['code'], p['submission']) for p in failures], [(code, 'not_sent')] * 3)
                self.assertEqual(service.goal_updates, [])
                self.assertEqual(len(seen), 4)
                self.assertNotIn(secret, seen[-1][-1].text)
                self.assertIn('Automatic recovery made no further progress', answer)

    def test_accepted_field_with_explicit_default_status_resets_its_rejections(self):
        replies = [batch(write('old-1')), batch(write('old-2')),
                   batch(call('update_task_goal', 'accepted', acceptance='fixed', status='active')),
                   batch(write('new-rejection')), batch(write('last-save', 'valid')),
                   AIMessage(content='Both changes saved')]
        answer, _ = self.respond(replies)
        self.assertEqual(self.saved, ['fixed', 'valid'])
        self.assertEqual(answer, 'Both changes saved')

    def test_optional_args_do_not_split_the_same_rejected_field(self):
        replies = [batch(write('implicit')), batch(call('update_task_goal', 'explicit', acceptance='invalid', status='active')),
                   batch(write('implicit-again')), *self.loop('extra-')]
        answer, seen = self.respond(replies)
        self.assertIn('Automatic recovery made no further progress', answer)
        self.assertEqual(len(seen), 4)

    def run_reviewed_scope_loop(self, *, unconfirmed=False):
        service = DeliveryService(self)
        service.activity['unresolvedSubmission'] = unconfirmed
        service.workspace['goal']['plan'] = [{'id': 'original', 'title': 'Keep the verified plan'}]
        def reject_rewrite():
            if 'plan' in service.goal_updates[-1]:
                return httpx.Response(409, json={'error': {'code': 'DELIVERY_SCOPE_CHANGED',
                    'message': 'Keep the checked scope and save the status only.'}})
        service.before_update = reject_rewrite
        tools = build_team_tools(service.api, 'task', 'resume', None, lambda _: None, lambda: None)
        rewrites = [batch(call('update_task_goal', f'rewrite-{i}', status='completed', plan=[{'id': 'bad'}]))
                    for i in range(7)]
        model = ScriptModel(replies=[*rewrites, AIMessage(content='Finished'), AIMessage(content='Confirmed')])
        answer, calls = service.respond('Finish the saved goal', tools=tools, model=model)
        return service, answer, calls

    def test_ready_scope_tool_only_rejections_reach_verified_status_only_closure(self):
        service, answer, calls = self.run_reviewed_scope_loop()
        self.assertEqual(calls, 4)
        self.assertEqual(len(service.goal_updates), 4)
        self.assertEqual(service.goal_updates[-1], {'parentRunId': 'resume', 'status': 'completed'})
        self.assertEqual(service.workspace['goal']['plan'][0]['id'], 'original')
        self.assertIn('marked complete', answer)

    def test_scope_rejections_cannot_close_ready_goal_with_unknown_submission(self):
        service, answer, calls = self.run_reviewed_scope_loop(unconfirmed=True)
        self.assertEqual(calls, 4)
        self.assertEqual(len(service.goal_updates), 3)
        self.assertNotEqual(service.workspace['goal']['status'], 'completed')
        self.assertIn('needs verification', answer)

    def test_new_validation_field_gets_its_own_correction_opportunity(self):
        replies = [batch(write('first', 'invalid:acceptance.items[0].mediaType')),
                   batch(write('second', 'invalid:acceptance.items[0].mediaType')),
                   batch(write('new-field', 'invalid:acceptance.bindings[0].nodeId')),
                   batch(write('save', 'corrected')), AIMessage(content='Saved')]
        answer, _ = self.respond(replies)
        self.assertEqual(answer, 'Saved')
        self.assertEqual(self.saved, ['corrected'])
        self.assertEqual(len([r for r in self.events if r.get('toolName') == 'recovery.diagnosing']), 1)

    def test_authoritative_resolution_drops_stale_checkpoint_attempt_from_count(self):
        self.recovery['resolvedToolCalls'] = [{'runId': 'owner', 'toolCallId': 'old'}]
        replies = [batch(write('old')), batch(write('second')), batch(write('third')),
                   batch(write('saved', 'fixed')), AIMessage(content='Saved')]
        answer, _ = self.respond(replies)
        self.assertEqual(answer, 'Saved')
        self.assertEqual(self.saved, ['fixed'])

    def test_unknown_paid_receipt_is_preserved_in_terminal_facts(self):
        self.recovery.update(mode='verify', unknownNodeIds=['image'], failures=[{
            'submission': 'unknown', 'recovery': 'verify', 'message': 'The earlier outcome needs verification.'}])
        answer, seen = self.respond(self.loop())
        facts = json.loads(seen[-1][-1].text.split('\n', 1)[1])
        self.assertTrue(facts['unknownSubmission'])
        self.assertFalse(facts['recoveryExhausted'])
        self.assertIn('An earlier submission outcome needs verification', answer)
        self.assertLess(len(seen), 7)

    def test_reopened_waiting_review_and_stopped_states_keep_their_authority(self):
        self.respond(self.loop())
        would_write_again = [batch(write('should-not-run'))]
        for recovery, review_only, field in [
            ({'goalStatus': 'waiting_user', 'waitingUser': True}, False, 'waitingUser'),
            ({'goalStatus': 'active', 'waitingUser': False, 'pending': True}, False, 'pending'),
            ({'goalStatus': 'active', 'pending': False}, True, None),
        ]:
            self.recovery.update(recovery)
            self.events.clear()
            _, seen = self.respond(would_write_again, review_only=review_only)
            facts = json.loads(seen[0][-1].text.split('\n', 1)[1])
            self.assertFalse(facts['recoveryExhausted'])
            if field:
                self.assertTrue(facts[field])
            self.assertFalse(any(row['type'] == 'tool.started' for row in self.events))
        self.recovery['goalStatus'] = 'stopped'
        with self.assertRaises(RunInterrupted):
            self.respond(would_write_again)

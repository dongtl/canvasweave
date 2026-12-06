"""Exercise real API rejection, native SDK recovery and reopened checkpoints offline."""
import json
import sqlite3
import sys
import uuid
from types import SimpleNamespace

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.sqlite import SqliteSaver
from pydantic import PrivateAttr

from agent.business import BusinessAPI
from agent.conversation import DeepConversation
from agent.delivery_review import build_authoritative_completion, build_authoritative_delivery_context
from agent.execution_recovery import resume_context
from agent.team_tools import build_team_tools


def main(url, task_id, run_id, checkpoint_path):
    api = BusinessAPI(url, 'completion-test-token')
    run = next(row for row in api.snapshot(task_id)['runs'] if row['id'] == run_id)
    original_plan = api.workspace(task_id)['goal']['plan']
    changed_plan = [{**step, 'nodeIds': ['image'], 'status': 'planned'} for step in original_plan]
    assert original_plan[0]['nodeIds'] != changed_plan[0]['nodeIds']
    events = []

    def emit(value):
        events.append(value)
        api.conversation_event(task_id, run_id, {'id': str(uuid.uuid4()), **value})

    def recovery():
        return resume_context(api.snapshot(task_id), api.workspace(task_id), run)

    class CompletionModel(BaseChatModel):
        restored: bool = False
        _calls: int = PrivateAttr(default=0)

        @property
        def _llm_type(self):
            return 'offline-completion-integration'

        def bind_tools(self, tools, **kwargs):
            return self

        def _generate(self, messages, **kwargs):
            self._calls += 1
            if not self.restored and self._calls == 1:
                answer = AIMessage(content='', tool_calls=[{
                    'name': 'update_task_goal', 'id': 'overbroad-close',
                    'args': {'status': 'completed', 'plan': changed_plan},
                }])
            else:
                if not self.restored:
                    failed = next(message for message in reversed(messages) if isinstance(message, ToolMessage) and message.tool_call_id == 'overbroad-close')
                    assert 'DELIVERY_SCOPE_CHANGED' in str(failed.content), failed.content
                    assert 'not_sent' in str(failed.content), failed.content
                answer = AIMessage(content='The existing image is preserved. ' + (
                    'The goal is complete.' if self.restored else 'The goal remains open.'))
            assert self._calls <= (1 if self.restored else 2), 'completion must not loop back to the model'
            return ChatResult(generations=[ChatGeneration(message=answer)])

    tools = [tool for tool in build_team_tools(api, task_id, run_id, SimpleNamespace(snapshot=lambda: {'roles': []}), emit, lambda: None)
             if tool.name in {'update_task_goal', 'read_delivery_status'}]
    for restored in [False, True]:
        connection = sqlite3.connect(checkpoint_path, check_same_thread=False)
        try:
            saver = SqliteSaver(connection)
            saver.setup()
            model = CompletionModel(restored=restored)
            answer = DeepConversation(model, saver).respond(
                task_id, run_id, 'Read the saved result without generating another image.', [], [], tools, emit, lambda: None,
                observe=lambda: json.dumps(api.canvas_context(task_id, include_details=True)),
                delivery_report_context=build_authoritative_delivery_context(api, task_id, run),
                recovery_context=recovery,
                delivery_completion=build_authoritative_completion(api, task_id, run_id, lambda: None), locale='en',
            )
            assert 'checks have passed' in answer
            assert 'remains incomplete' not in answer
            assert 'no further progress' not in answer
            assert 'The goal remains open.' not in answer
            assert api.workspace(task_id)['goal']['status'] == 'completed'
            checkpoint = saver.get_tuple({'configurable': {'thread_id': task_id+':deep-chat'}})
            assert checkpoint is not None
            note = next(event for event in events if event.get('toolName') == 'delivery.pre_completion_note')
            assert note['type'] == 'status'
            assert note['text'].startswith('Before completion')
            assert 'The existing image is preserved. The goal remains open.' in note['text']
            failures = [event for event in events if event.get('type') == 'tool.failed']
            assert len(failures) == 1
            problem = failures[0]['problem']
            assert problem['code'] == 'DELIVERY_SCOPE_CHANGED'
            assert problem['submission'] == 'not_sent'
            assert problem['details']['changedFields'] == ['plan']
            state = api.canvas_context(task_id, include_details=True)
            assert state['control']['goal']['plan'][0]['status'] == 'succeeded'
        finally:
            connection.close()
    latest = api.workspace(task_id)
    assert latest['goal']['plan'][0]['nodeIds'] == original_plan[0]['nodeIds']
    assert not any(event.get('toolName') == 'recovery.diagnosing' for event in events)
    api.client.close()
    print('COMPLETION_HARNESS_INTEGRATION_OK')


if __name__ == '__main__':
    main(*sys.argv[1:])

"""Control-loop contracts use scripted models and temporary in-memory checkpoints only."""
import json
import unittest
from pydantic import PrivateAttr
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver
from langchain.tools import ToolRuntime
from agent.conversation import DeepConversation
from agent.team_tools import build_team_tools
from tests.test_deep_chat import ReplyModel


class ConversationLoopTests(unittest.TestCase):
    def test_exact_image_reference_and_imported_historical_references_reach_the_model(self):
        model = ReplyModel()
        old = {'assetId': 'historical-photo', 'version': 1, 'mimeType': 'image/png'}
        selected = {'assetId': 'selected-original', 'version': 2, 'mimeType': 'image/png'}
        DeepConversation(model, MemorySaver()).respond('task', 'new', '仅修改所选版本', ['image'], [
            {'role': 'user', 'runId': 'old', 'text': '上一次原图', 'contextRefs': [old]},
            {'role': 'assistant', 'runId': 'old', 'text': '保留原图'},
        ], [], lambda _: None, lambda: None, context_refs=[selected])
        observed = '\n'.join(model._seen[0])
        self.assertIn('historical-photo', observed)
        self.assertIn('selected-original', observed)
        self.assertIn('"version": 2', observed)
        self.assertIn('不替换为同节点的其他版本', observed)

    def test_parallel_tools_emit_their_own_call_and_execution_identifiers(self):
        @tool
        def run_nodes(node_id: str) -> str:
            """Queue an offline fake node."""
            return json.dumps({'runId': 'execution-' + node_id, 'status': 'queued'})

        class ToolModel(ReplyModel):
            _calls: int = PrivateAttr(default=0)
            def _generate(self, messages, **kwargs):
                self._calls += 1
                answer = AIMessage(content='', tool_calls=[
                    {'name': 'run_nodes', 'args': {'node_id': 'a'}, 'id': 'call-a'},
                    {'name': 'run_nodes', 'args': {'node_id': 'b'}, 'id': 'call-b'},
                ]) if self._calls == 1 else AIMessage(content='任务已排队')
                return ChatResult(generations=[ChatGeneration(message=answer)])
        events = []
        DeepConversation(ToolModel(), MemorySaver()).respond('task', 'run', '执行', [], [], [run_nodes], events.append, lambda: None)
        started = {e['toolCallId'] for e in events if e['type'] == 'tool.started'}
        completed = {e['toolCallId']: e['relatedRunId'] for e in events if e['type'] == 'tool.completed'}
        self.assertEqual(started, {'call-a', 'call-b'})
        self.assertEqual(completed, {'call-a': 'execution-a', 'call-b': 'execution-b'})

    def test_question_identity_is_stable_for_a_replayed_tool_call(self):
        class API:
            def __init__(self): self.requests = []
            def ask_question(self, task_id, payload):
                self.requests.append(payload)
                return {'id': payload['id'], 'status': 'open'}
        api = API()
        tools = {item.name: item for item in build_team_tools(api, 'task', 'run', None, lambda _: None, lambda: None)}
        runtime = ToolRuntime(state={}, context=None, config={}, stream_writer=lambda _: None, tool_call_id='question-call', store=None)
        for _ in range(2):
            tools['ask_user'].func(question='哪种比例？', options=['横版', '方形'], node_ids=['image'], runtime=runtime)
        self.assertEqual(api.requests[0], api.requests[1])
        self.assertEqual(api.requests[0]['parentRunId'], 'run')
        self.assertEqual(api.requests[0]['nodeIds'], ['image'])


if __name__ == '__main__':
    unittest.main()

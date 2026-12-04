import json
import unittest
from types import SimpleNamespace
from unittest.mock import Mock
from langgraph.checkpoint.memory import MemorySaver
from agent.conversation import DeepConversation
from agent.runtime import AgentRuntime
from tests.test_deep_chat import ReplyModel


class CanvasChatContextTests(unittest.TestCase):
    def test_platform_context_distinguishes_positions_in_current_and_past_turns(self):
        file = {'assetId': 'same-file', 'version': 18}
        positions = [{'contentId': json.dumps(['node', 'images', i]), **file} for i in range(2)]
        for index in range(2):
            model = ReplyModel()
            history = [{'role': 'user', 'runId': 'old', 'text': '以前的说明',
                        'canvasContext': [positions[1-index]], 'contextRefs': [file]}]
            runtime = object.__new__(AgentRuntime)
            snapshot = {'task': {'graph': {'schemaVersion': 2, 'nodes': []}, 'messages': history},
                        'assets': [], 'nodeRuns': []}
            runtime.api = SimpleNamespace(snapshot=Mock(return_value=snapshot), actions=Mock(), conversation_event=Mock())
            runtime.conversation = DeepConversation(model, MemorySaver())
            runtime._tools_v2 = Mock(return_value=[])
            runtime._ensure_running = Mock()
            runtime.chat('project', '只修改所选位置', 'run', ['node'],
                         {'id': 'run', 'operation': 'chat', 'contextRefs': [file], 'canvasContext': [positions[index]]})
            seen = model._seen[0]
            self.assertIn('只修改所选位置', seen)
            self.assertIn('以前的说明', seen)
            self.assertTrue(any('本轮画布位置' in text and json.dumps(positions[index], ensure_ascii=False) in text for text in seen))
            self.assertTrue(any('历史画布位置' in text and json.dumps(positions[1-index], ensure_ascii=False) in text for text in seen))
            self.assertFalse(any('只修改所选位置' in text and 'contentId' in text for text in seen))

import unittest
from unittest.mock import patch
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver
from agent.conversation import DeepConversation
from tests.test_deep_chat import ReplyModel


class SkillAuditTests(unittest.TestCase):
    def test_real_harness_records_successful_skill_reads_not_just_discovery(self):
        class Reader(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'read_file', 'id': 'read-1',
                    'args': {'file_path': '/active-skills/example/SKILL.md', 'offset': 0, 'limit': 3}}])
                    if len(self._seen) == 1 else AIMessage(content='已读取片段'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        files = {'/skills/example/SKILL.md': '---\nname: example\ndescription: 测试\n---\n完整正文'}
        records = []
        DeepConversation(Reader(), MemorySaver()).respond('t', 'r', '读取方法', [], [], [], lambda _: None,
            lambda: None, resource_files=files, skill_versions={'example': 'v1'}, on_skill_read=records.append)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['skillId'], 'example')
        self.assertEqual(records[0]['version'], 'v1')
        self.assertEqual(records[0]['length'], 3)
        self.assertEqual(records[0]['compliance'], 'not_evaluated')

    def test_availability_alone_is_not_logged_as_skill_use(self):
        records = []
        DeepConversation(ReplyModel(), MemorySaver()).respond('t', 'r', '你好', [], [], [], lambda _: None,
            lambda: None, resource_files={'/skills/unused/SKILL.md': '---\nname: unused\ndescription: 无关\n---\n'},
            on_skill_read=records.append)
        self.assertEqual(records, [])

    def test_successful_normalized_skill_path_is_audited(self):
        class Reader(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'read_file', 'id': 'read-normalized',
                    'args': {'file_path': '/active-skills/example/./SKILL.md', 'offset': 0, 'limit': 10}}])
                    if len(self._seen) == 1 else AIMessage(content='已读取正文'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        model = Reader()
        records = []
        DeepConversation(model, MemorySaver()).respond('normalized', 'r', '读取方法', [], [], [], lambda _: None,
            lambda: None, resource_files={'/skills/example/SKILL.md': '---\nname: example\ndescription: 测试\n---\n正文'},
            skill_versions={'example': 'v1'}, on_skill_read=records.append)
        reads = [item for item in model._seen[-1] if isinstance(item, ToolMessage) and item.name == 'read_file']
        self.assertEqual(len(reads), 1)
        self.assertEqual(reads[0].status, 'success')
        self.assertIn('正文', reads[0].content)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['path'], '/skills/example/SKILL.md')
        self.assertEqual(records[0]['version'], 'v1')

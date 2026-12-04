import copy
import json
import unittest
from types import SimpleNamespace

import yaml
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from agent.conversation import DeepConversation
from agent.resource_tools import build_resource_tools
from agent.skill_audit import SkillReadAuditMiddleware
from tests.test_deep_chat import ReplyModel


def skill(identifier, body, required=(), *, enabled=True, files=()):
    header = {'name': identifier, 'description': identifier}
    if required:
        header['metadata'] = {'required_files': list(required)}
    return {'id': identifier, 'name': identifier, 'description': identifier, 'version': identifier + '-v1',
            'enabled': enabled, 'content': '---\n' + yaml.safe_dump(header) + '---\n' + body,
            'files': [{'path': path, 'content': content} for path, content in files]}


def mounted(skills):
    result = {}
    for item in skills:
        if item['enabled']:
            result['/skills/' + item['id'] + '/SKILL.md'] = item['content']
            result.update({f'/skills/{item["id"]}/{f["path"]}': f['content'] for f in item['files']})
    return result


class SkillDependencyTests(unittest.TestCase):
    def resources(self, entries, observed):
        snapshot = {'instructions': [], 'roles': [], 'skills': entries}
        live = copy.deepcopy(snapshot)
        catalog = SimpleNamespace(snapshot=lambda: live)
        tools = {t.name: t for t in build_resource_tools(catalog, lambda: None,
                 on_read=observed.append, pinned_snapshot=snapshot)}
        return tools, live

    def test_resource_read_returns_required_contents_and_separate_pinned_evidence(self):
        main = skill('adapted', 'Current user quantity takes priority',
                     ['/skills/original/SKILL.md', '/skills/original/references/spec.md'])
        original = skill('original', 'Original required body', files=[('references/spec.md', 'Measured required facts'),
                         ('references/optional.md', 'Optional facts'), ('scripts/build.py', 'Never auto-read code')])
        observed = []
        tools, live = self.resources([main, original], observed)
        live['skills'][1]['content'] = 'Changed after the pinned snapshot'
        result = json.loads(tools['read_skill_resource'].invoke({'skill_id': 'adapted'}))
        self.assertEqual(result['dependencyStatus'], 'complete')
        required = {f['path']: f['content'] for f in result['requiredFiles']}
        self.assertIn('Original required body', required['/skills/original/SKILL.md'])
        self.assertEqual(required['/skills/original/references/spec.md'], 'Measured required facts')
        self.assertEqual(len(required), 2)
        self.assertEqual({r['path'] for r in observed}, {'/skills/adapted/SKILL.md', *required})
        self.assertTrue(all(r['version'] == 'original-v1' and r['complete'] for r in observed[1:]))
        self.assertTrue(all(r['requiredBy'] == '/skills/adapted/SKILL.md' for r in observed[1:]))

    def test_sdk_read_returns_transitive_dependencies_once_even_without_audit_callback(self):
        main = skill('adapted', 'Adapted body', ['/skills/original/SKILL.md', '/skills/original/spec.md'])
        original = skill('original', 'Original required body',
                         ['/skills/adapted/SKILL.md', 'spec.md'], files=[('spec.md', 'Required measurements')])
        class Reader(ReplyModel):
            def _generate(self, messages, **kwargs):
                self._seen.append(messages)
                reply = (AIMessage(content='', tool_calls=[{'name': 'read_file', 'id': 'dependencies',
                    'args': {'file_path': '/active-skills/adapted/./SKILL.md', 'offset': 0, 'limit': 100}}])
                    if len(self._seen) == 1 else AIMessage(content='Read'))
                return ChatResult(generations=[ChatGeneration(message=reply)])
        records = []
        for callback in (None, records.append):
            model = Reader()
            DeepConversation(model, MemorySaver()).respond('dependencies', 'r', 'Read the Skill', [], [], [],
                lambda _: None, lambda: None, resource_files=mounted([main, original]),
                skill_versions={'adapted': 'adapted-v1', 'original': 'original-v1'}, on_skill_read=callback)
            message = next(m for m in model._seen[-1] if isinstance(m, ToolMessage) and m.name == 'read_file')
            self.assertIn('Original required body', message.content)
            self.assertEqual(message.content.count('Required measurements'), 1)
        self.assertEqual(len(records), 3)
        self.assertEqual({r['path'] for r in records}, {'/skills/adapted/SKILL.md',
                         '/skills/original/SKILL.md', '/skills/original/spec.md'})
        self.assertTrue(all(r['compliance'] == 'not_evaluated' for r in records))

    def test_missing_disabled_script_and_unsafe_dependencies_remain_incomplete_without_reads(self):
        invalid = ['/skills/disabled/SKILL.md', '/skills/missing/SKILL.md', 'scripts/run.py',
                   'scripts/notes.md', 'C:/private/SKILL.md', 'https://example.org/SKILL.md',
                   '../other/SKILL.md', '/etc/passwd']
        for path in invalid:
            with self.subTest(path=path):
                main = skill('adapted', 'Body remains readable', [path], files=[('scripts/run.py', 'Private script')])
                observed = []
                tools, _ = self.resources([main, skill('disabled', 'Disabled secret', enabled=False)], observed)
                result = json.loads(tools['read_skill_resource'].invoke({'skill_id': 'adapted'}))
                self.assertIn('Body remains readable', result['content'])
                self.assertEqual(result['dependencyStatus'], 'incomplete')
                self.assertTrue(result['dependencyErrors'])
                self.assertEqual(result['requiredFiles'], [])
                self.assertEqual([r['skillId'] for r in observed], ['adapted'])

    def test_sdk_failed_read_does_not_load_or_record_dependencies(self):
        main = skill('adapted', 'Body', ['required.md'], files=[('required.md', 'Required details')])
        observed = []
        middleware = SkillReadAuditMiddleware(mounted([main]), {'adapted': 'adapted-v1'}, observed.append)
        request = SimpleNamespace(tool_call={'name': 'read_file', 'args': {'file_path': '/skills/adapted/SKILL.md'}})
        failed = ToolMessage(content='File read failed', tool_call_id='failed', status='error')
        result = middleware.wrap_tool_call(request, lambda _: failed)
        self.assertEqual(result.content, 'File read failed')
        self.assertEqual(observed, [])

    def test_sdk_command_result_keeps_other_updates_and_attaches_dependency_contents(self):
        main = skill('adapted', 'Body', ['required.md'], files=[('required.md', 'Required details')])
        observed = []
        middleware = SkillReadAuditMiddleware(mounted([main]), {'adapted': 'adapted-v1'}, observed.append)
        request = SimpleNamespace(tool_call={'name': 'read_file', 'args': {'file_path': '/skills/adapted/SKILL.md'}})
        command = Command(update={'messages': [ToolMessage(content='Body', tool_call_id='read')], 'other': 7})
        result = middleware.wrap_tool_call(request, lambda _: command)
        self.assertEqual(result.update['other'], 7)
        self.assertIn('Required details', result.update['messages'][0].content)
        self.assertEqual(result.update['messages'][0].tool_call_id, 'read')
        self.assertEqual([r['path'] for r in observed], ['/skills/adapted/SKILL.md', '/skills/adapted/required.md'])

    def test_latest_preview_does_not_load_dependencies_outside_the_fixed_snapshot(self):
        main = skill('adapted', 'Pinned body')
        observed = []
        tools, live = self.resources([main], observed)
        live['skills'][0] = skill('adapted', 'Latest body', ['/skills/new/SKILL.md'])
        live['skills'][0]['version'] = 'adapted-v2'
        live['skills'].append(skill('new', 'Must not mount live dependencies'))
        result = json.loads(tools['read_skill_resource'].invoke({'skill_id': 'adapted', 'latest': True}))
        self.assertIn('Latest body', result['content'])
        self.assertEqual(result['dependencyStatus'], 'incomplete')
        self.assertEqual(result['dependencyErrors'][0]['code'], 'preview_not_active')
        self.assertEqual(result['requiredFiles'], [])
        self.assertEqual(len(observed), 1)

    def test_ordinary_attachment_does_not_auto_load_declared_skill_dependencies(self):
        main = skill('adapted', 'Body', ['required.md'],
                     files=[('required.md', 'Required details'), ('notes.md', 'Requested notes')])
        observed = []
        tools, _ = self.resources([main], observed)
        result = json.loads(tools['read_skill_resource'].invoke({'skill_id': 'adapted', 'path': 'notes.md'}))
        self.assertEqual(result['content'], 'Requested notes')
        self.assertEqual(result['requiredFiles'], [])
        self.assertEqual(len(observed), 1)


if __name__ == '__main__':
    unittest.main()

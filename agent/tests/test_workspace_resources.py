import base64
import io
import tempfile
import unittest
import json
from pathlib import Path
from unittest.mock import patch

from PIL import Image
import httpx

from agent.agent_resources import ResourceCatalog, ResourceConflict
from agent.resource_tools import build_resource_tools
from agent.workspace_tools import build_workspace_tools


class ResourceTests(unittest.TestCase):
    def test_skill_tools_create_read_conflict_and_preserve_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            active = cat.snapshot()
            tools = {t.name: t for t in build_resource_tools(cat, lambda: None)}
            self.assertEqual(set(tools), {'list_skill_resources', 'read_skill_resource', 'save_reusable_skill', 'delete_reusable_skill'})
            created = json.loads(tools['save_reusable_skill'].invoke({
                'skill_id': 'accepted-layout', 'name': 'Accepted layout', 'description': 'User accepted arrangement',
                'content': '# Reusable layout\nUse the current user requirements.',
                'files': [{'path': 'references/checks.md', 'content': 'Check original packaging.'}]}))
            self.assertEqual(created['path'], '/skills/accepted-layout/SKILL.md')
            self.assertFalse(created['activeSnapshotChanged'])
            self.assertNotIn(created['path'], cat.files(active))
            read = json.loads(tools['read_skill_resource'].invoke({'skill_id': 'accepted-layout', 'path': 'references/checks.md'}))
            self.assertEqual(read['content'], 'Check original packaging.')
            found = json.loads(tools['list_skill_resources'].invoke({'query': 'accepted'}))
            self.assertEqual(found['total'], 1)
            self.assertNotIn('content', found['items'][0])
            self.assertIn('version', tools['save_reusable_skill'].invoke({
                'skill_id': 'accepted-layout', 'name': 'Accepted', 'description': 'Updated', 'content': 'new'}))
            updated = json.loads(tools['save_reusable_skill'].invoke({
                'skill_id': 'accepted-layout', 'name': 'Accepted', 'description': 'Updated', 'content': 'new',
                'version': created['version']}))
            self.assertNotEqual(updated['version'], created['version'])
            self.assertIn('version', tools['save_reusable_skill'].invoke({
                'skill_id': 'accepted-layout', 'name': 'Accepted', 'description': 'Updated', 'content': 'stale',
                'version': created['version']}))
            self.assertEqual(json.loads(tools['read_skill_resource'].invoke({
                'skill_id': 'accepted-layout', 'path': 'references/checks.md'}))['content'], read['content'])
            original = next(v for v in cat.snapshot()['skills'] if v['id'] == 'workflow-canvas')
            original_path = cat.bundled / 'skills' / original['id'] / 'SKILL.md'
            original_bytes = original_path.read_bytes()
            rejected = tools['save_reusable_skill'].invoke({'skill_id': original['id'], 'name': original['name'],
                'description': original['description'], 'content': 'bad', 'version': original['version'],
                'files': [{'path': '../SOUL.md', 'content': 'escape'}]})
            self.assertIn('path', rejected)
            self.assertEqual(original_path.read_bytes(), original_bytes)
            self.assertEqual(next(v for v in cat.snapshot()['skills'] if v['id'] == original['id']), original)

    def test_overlay_tracks_only_user_changes_and_migrates_legacy_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundled = root / 'bundled'
            (bundled / 'profiles').mkdir(parents=True)
            soul = bundled / 'profiles' / 'SOUL.md'
            soul.write_text('first default', encoding='utf-8')
            cat = ResourceCatalog(root / 'runtime', bundled)
            cat.update({'roles': [{'id': 'custom', 'instructions': 'Research', 'tools': [], 'skills': []}]})
            stored = json.loads(cat.state_path.read_text(encoding='utf-8'))
            self.assertEqual(stored['instructions'], [])
            # Simulate the previous full-snapshot persistence format.
            cat.state_path.write_text(json.dumps(cat.snapshot()), encoding='utf-8')
            soul.write_text('second default', encoding='utf-8')
            self.assertEqual(cat.snapshot()['instructions'][0]['content'], 'second default')
            self.assertIsNotNone(cat.role('custom'))
            instruction = cat.snapshot()['instructions'][0]
            cat.update({'instructions': [{**instruction, 'content': 'explicit user rule'}]})
            soul.write_text('third default', encoding='utf-8')
            self.assertEqual(ResourceCatalog(root / 'runtime', bundled).snapshot()['instructions'][0]['content'], 'explicit user rule')
            self.assertTrue(all(v.get('source') == 'runtime' for entries in json.loads(cat.state_path.read_text(encoding='utf-8')).values() for v in entries))

    def test_update_is_atomic_and_roles_can_be_registered(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            snap = cat.snapshot()
            with self.assertRaises(ValueError):
                cat.update({'instructions': [{**snap['instructions'][0], 'content': 'should not save'}],
                            'skills': [{'id': '..', 'content': 'x'}]})
            self.assertEqual(cat.snapshot(), snap)
            cat.update({'roles': [{'id': 'custom', 'name': 'Custom', 'description': 'Analysis',
                                   'instructions': 'Study assigned evidence', 'tools': [], 'skills': []}]})
            self.assertEqual(cat.role('custom')['tools'], [])

    def test_version_conflict_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            item = cat.snapshot()['instructions'][0]
            cat.update({'instructions': [{**item, 'content': 'changed'}]})
            self.assertEqual(ResourceCatalog(tmp).snapshot()['instructions'][0]['content'], 'changed')
            with self.assertRaises(ResourceConflict):
                cat.update({'instructions': [{**item, 'content': 'stale'}]})

    def test_files_can_use_same_pinned_snapshot_as_instructions(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            snap = cat.snapshot()
            instruction = snap['instructions'][0]
            path = '/profiles/' + instruction['name']
            cat.update({'instructions': [{**instruction, 'content': 'next turn'}]})
            self.assertEqual(cat.files(snap)[path], instruction['content'])
            self.assertEqual(cat.files()[path], 'next turn')

    def test_bundle_and_path_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            files = cat.files()
            self.assertIn('/skills/workflow-canvas/SKILL.md', files)
            skill = next(s for s in cat.snapshot()['skills'] if s['id'] == 'workflow-canvas')
            with self.assertRaises(ValueError):
                cat.update({'skills': [{**skill, 'files': [{'path': '../escape', 'content': 'x'}]}]})
            self.assertTrue(cat.role('visual')['tools'])


class FakeAPI:
    def __init__(self):
        out = io.BytesIO()
        Image.new('RGB', (2000, 1000), 'red').save(out, 'PNG')
        self.raw = out.getvalue()
        self.downloaded = []

    def snapshot(self, task_id):
        return {'assets': [{'id': 'pic', 'taskId': task_id, 'filename': 'pic.png', 'mimeType': 'image/png', 'kind': 'source'}], 'task': {'graph': {'nodes': []}}}

    def asset(self, task_id, asset_id):
        if asset_id != 'pic':
            raise ValueError('Asset does not belong to current task')
        self.downloaded.append(asset_id)
        return self.raw


class WorkspaceTests(unittest.TestCase):
    def test_corrupt_document_returns_tool_error_and_other_tools_continue(self):
        api = FakeAPI()
        snap = api.snapshot
        api.snapshot = lambda tid: {**snap(tid), 'assets': snap(tid)['assets'] + [
            {'id': 'broken', 'taskId': tid, 'filename': 'broken.docx', 'mimeType': 'application/octet-stream'}]}
        download = api.asset
        api.asset = lambda tid, aid: b'not a zip' if aid == 'broken' else download(tid, aid)
        tools = {t.name: t for t in build_workspace_tools(api, 'task', 'run', lambda e: None, lambda: None)}
        result = tools['read_workspace_document'].invoke({'type': 'tool_call', 'id': 'bad',
                    'name': 'read_workspace_document', 'args': {'asset_id': 'broken'}})
        self.assertEqual(result.status, 'error')
        self.assertIn('Cannot parse source document', result.content)
        self.assertEqual(json.loads(tools['list_workspace_files'].invoke({}))['total'], 2)
        result = tools['view_workspace_image'].invoke({'type': 'tool_call', 'id': 'good',
                    'name': 'view_workspace_image', 'args': {'asset_id': 'pic'}})
        self.assertEqual(result.status, 'success')

    def test_document_system_failures_are_not_converted_to_tool_errors(self):
        from agent.runtime_control import RunInterrupted
        api = FakeAPI()
        tools = {t.name: t for t in build_workspace_tools(api, 'task', 'run', lambda e: None, lambda: None)}
        request = httpx.Request('GET', 'http://local/file')
        server_error = httpx.HTTPStatusError('server failure', request=request, response=httpx.Response(500, request=request))
        for error in [MemoryError(), RunInterrupted('stopped'), server_error]:
            with self.subTest(error=type(error).__name__), patch('agent.workspace_tools.extract_document', side_effect=error):
                with self.assertRaises(type(error)):
                    tools['read_workspace_document'].invoke({'asset_id': 'pic'})

    def test_persistent_entries_and_source_validation(self):
        api = FakeAPI()
        saved = []
        def handler(request):
            if request.method == 'POST':
                saved.append(json.loads(request.content))
                return httpx.Response(200, json={**saved[-1], 'id': 'entry'})
            return httpx.Response(200, json={'entries': saved})
        api.client = httpx.Client(base_url='http://local', transport=httpx.MockTransport(handler))
        tools = {t.name: t for t in build_workspace_tools(api, 'task', 'run', lambda e: None, lambda: None)}
        response = tools['save_workspace_entry'].invoke({'kind': 'fact', 'title': 'Product', 'content': 'Red',
                                                        'refs': [{'assetId': 'pic', 'taskId': 'task'}]})
        self.assertEqual(json.loads(response)['id'], 'entry')
        self.assertEqual(json.loads(tools['read_workspace_entries'].invoke({}))['total'], 1)
        rejected = tools['save_workspace_entry'].invoke({'kind': 'memory', 'title': 'X', 'content': 'Y',
                                                        'refs': [{'taskId': 'other'}]})
        self.assertIn('Cross-task', rejected)
        self.assertEqual(len(saved), 1)

    def test_paginated_document_and_comparison(self):
        api = FakeAPI()
        tools = {t.name: t for t in build_workspace_tools(api, 'task', 'run', lambda e: None, lambda: None)}
        data = json.loads(tools['read_workspace_document'].invoke({'asset_id': 'pic'}))
        self.assertEqual(data['status'], 'needs_visual_review')
        self.assertEqual(len(data['images']), 1)
        result = tools['compare_workspace_images'].invoke({'type': 'tool_call', 'id': 'compare',
                 'name': 'compare_workspace_images', 'args': {'asset_ids': ['pic', 'pic']}})
        self.assertEqual(len([b for b in result.content if b['type'] == 'image_url']), 2)
        self.assertEqual(len(result.artifact['images']), 2)
        self.assertEqual(api.downloaded, ['pic'])

    def test_image_is_model_content_and_original_unchanged(self):
        api = FakeAPI()
        original = api.raw
        tools = {t.name: t for t in build_workspace_tools(api, 'task', 'run', lambda e: None, lambda: None)}
        result = tools['view_workspace_image'].invoke({'type': 'tool_call', 'id': 'call', 'name': 'view_workspace_image', 'args': {'asset_id': 'pic'}})
        image = next(b for b in result.content if b['type'] == 'image_url')
        with Image.open(io.BytesIO(base64.b64decode(image['image_url']['url'].split(',')[1]))) as im:
            self.assertLessEqual(max(im.size), 1600)
        self.assertEqual(api.raw, original)
        self.assertEqual(result.artifact['assetId'], 'pic')
        self.assertIn('does not belong', tools['view_workspace_image'].invoke({'asset_id': 'foreign'}))
        tools['view_workspace_image'].invoke({'asset_id': 'pic'})
        self.assertEqual(api.downloaded, ['pic'])


if __name__ == '__main__':
    unittest.main()

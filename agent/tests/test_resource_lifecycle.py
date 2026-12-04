import hashlib
import json
import tempfile
import unittest

import yaml

from agent.agent_resources import ResourceCatalog, ResourceConflict, ResourceDependencyError
from agent.resource_tools import build_resource_tools


def add(cat, ident, content='A method', **kwargs):
    cat.update({'skills': [dict(id=ident, name='Display title', description='Reusable method', content=content, **kwargs)]})
    return next(s for s in cat.snapshot()['skills'] if s['id'] == ident)


class ResourceLifecycleTests(unittest.TestCase):
    def test_required_file_metadata_roundtrips_and_invalid_paths_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            text = '---\nmetadata:\n  required_files:\n    - references/check.md\n    - /skills/workflow-canvas/SKILL.md\n---\nRead the declared references.'
            item = add(cat, 'with-dependencies', content=text, files=[{'path': 'references/check.md', 'content': 'Checks'}])
            metadata = yaml.safe_load(item['content'].split('---', 2)[1])['metadata']
            self.assertEqual(metadata['required_files'], ['references/check.md', '/skills/workflow-canvas/SKILL.md'])
            for path in ['C:/private/file.md', '../../outside.md', 'https://example.com/a.md', 'scripts/run.py']:
                invalid = '---\nmetadata:\n  required_files:\n    - ' + path + '\n---\nbody'
                with self.subTest(path=path), self.assertRaises(ValueError):
                    cat.update({'skills': [{**item, 'content': invalid}]})
            self.assertEqual(next(s for s in cat.snapshot()['skills'] if s['id'] == item['id'])['version'], item['version'])

    def test_files_only_mount_enabled_skills_from_selected_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            item = add(cat, 'toggle-method', files=[{'path': 'ref.md', 'content': 'reference'}])
            enabled_snapshot = cat.snapshot()
            cat.update({'skills': [{**item, 'enabled': False}]})
            disabled_snapshot = cat.snapshot()
            main_path = '/skills/toggle-method/SKILL.md'
            ref_path = '/skills/toggle-method/ref.md'
            self.assertNotIn(main_path, cat.files())
            self.assertNotIn(ref_path, cat.files())
            self.assertIn(main_path, cat.files(enabled_snapshot))
            self.assertIn(ref_path, cat.files(enabled_snapshot))
            disabled = next(s for s in disabled_snapshot['skills'] if s['id'] == item['id'])
            cat.update({'skills': [{**disabled, 'enabled': True}]})
            self.assertIn(main_path, cat.files())
            self.assertNotIn(main_path, cat.files(disabled_snapshot))
            self.assertIn('/profiles/SOUL.md', cat.files(disabled_snapshot))

    def test_defaults_frontmatter_metadata_and_atomic_rejection(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            item = add(cat, 'my-method')
            self.assertTrue(item['enabled'])
            self.assertEqual(item['files'], [])
            header = yaml.safe_load(item['content'].split('---', 2)[1])
            self.assertEqual(header, {'name': 'my-method', 'description': 'Reusable method'})
            old = cat.snapshot()
            for changes in [dict(name=None), dict(description=''), dict(enabled='false'), dict(files={}),
                            dict(content='---\nname: [broken\n---\nbody'),
                            dict(content='---\nname: one\nname: two\n---\nbody'),
                            dict(content='---\nname: 7\n---\nbody')]:
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    cat.update({'skills': [{**item, **changes}]})
                self.assertEqual(cat.snapshot(), old)

    def test_delete_has_tombstone_cleans_roles_and_checks_versions(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            original = next(s for s in cat.snapshot()['skills'] if s['id'] == 'workflow-canvas')
            role = cat.role('general')
            cat.update({'roles': [{**role, 'skills': ['workflow-canvas']}]})
            old_role = cat.role('general')
            with self.assertRaises(ResourceConflict):
                cat.update({'deleteSkills': [{'id': original['id'], 'expectedVersion': 'stale'}]})
            cat.update({'deleteSkills': [{'id': original['id'], 'expectedVersion': original['version']}]})
            newcat = ResourceCatalog(tmp)
            self.assertFalse(any(s['id'] == original['id'] for s in newcat.snapshot()['skills']))
            self.assertNotIn('deletedSkills', newcat.snapshot())
            self.assertNotIn('workflow-canvas', newcat.role('general')['skills'])
            self.assertNotEqual(old_role['version'], newcat.role('general')['version'])
            self.assertTrue((cat.bundled / 'skills' / 'workflow-canvas' / 'SKILL.md').exists())

    def test_dependencies_and_batch_delete_are_atomic(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            target = add(cat, 'delete-target')
            dependent = add(cat, 'dependent', files=[{'path': 'ref.md', 'content': 'Use /active-skills/delete-target/SKILL.md'}])
            old = cat.snapshot()
            with self.assertRaises(ResourceDependencyError) as exc:
                cat.update({'deleteSkills': [{'id': target['id'], 'expectedVersion': target['version']}]})
            self.assertEqual(exc.exception.dependencies, ['dependent'])
            self.assertEqual(cat.snapshot(), old)
            cat.update({'deleteSkills': [{'id': s['id'], 'expectedVersion': s['version']} for s in [target, dependent]]})
            self.assertFalse(any(s['id'] in {'delete-target', 'dependent'} for s in cat.snapshot()['skills']))
            revived = add(cat, 'delete-target', content='revived')
            self.assertIn('revived', revived['content'])

    def test_pinned_reads_disable_latest_audit_and_delete_tool(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = ResourceCatalog(tmp)
            item = add(cat, 'pin-method', files=[{'path': 'ref.md', 'content': 'abcdefgh'}])
            pinned = cat.snapshot()
            observed = []
            tools = {t.name: t for t in build_resource_tools(cat, lambda: None, on_read=observed.append, pinned_snapshot=pinned)}
            cat.update({'skills': [{**item, 'content': 'new body'}]})
            response = json.loads(tools['read_skill_resource'].invoke({'skill_id': item['id'], 'path': 'ref.md', 'offset': 2, 'limit': 3}))
            self.assertEqual(response['content'], 'cde')
            self.assertEqual(observed[-1]['version'], item['version'])
            self.assertEqual(observed[-1]['pinnedVersion'], item['version'])
            self.assertEqual(observed[-1]['contentHash'], hashlib.sha256(b'abcdefgh').hexdigest())
            self.assertEqual(observed[-1]['length'], 3)
            self.assertFalse(observed[-1]['complete'])
            latest = json.loads(tools['read_skill_resource'].invoke({'skill_id': item['id'], 'latest': True}))
            self.assertNotEqual(latest['version'], item['version'])
            self.assertTrue(observed[-1]['complete'])
            current = next(s for s in cat.snapshot()['skills'] if s['id'] == item['id'])
            cat.update({'skills': [{**current, 'enabled': False}]})
            live = {t.name: t for t in build_resource_tools(cat, lambda: None)}
            self.assertEqual(json.loads(live['list_skill_resources'].invoke({'query': item['id']}))['total'], 0)
            self.assertIn('disabled', live['read_skill_resource'].invoke({'skill_id': item['id']}))
            count = len(observed)
            self.assertIn('disabled', tools['read_skill_resource'].invoke({'skill_id': item['id'], 'latest': True}))
            self.assertEqual(len(observed), count)
            self.assertEqual(json.loads(tools['list_skill_resources'].invoke({'query': item['id']}))['total'], 1)
            current = next(s for s in cat.snapshot()['skills'] if s['id'] == item['id'])
            self.assertIn('version', live['delete_reusable_skill'].invoke({'skill_id': item['id'], 'version': ''}))
            deleted = json.loads(live['delete_reusable_skill'].invoke({'skill_id': item['id'], 'version': current['version']}))
            self.assertTrue(deleted['deleted'])
            self.assertFalse(deleted['activeSnapshotChanged'])


if __name__ == '__main__':
    unittest.main()

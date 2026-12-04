import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from agent.runtime import AgentRuntime
from agent.team_tools import result_references


class ChatReferencesTests(unittest.TestCase):
    def test_current_batch_larger_than_twenty_keeps_all_attachments(self):
        images = [{'assetId': 'asset-' + str(i), 'version': i + 1} for i in range(25)]
        snapshot = {'assets': [{'id': r['assetId'], 'version': r['version'], 'nodeId': 'image', 'mimeType': 'image/png'} for r in images],
                    'nodeRuns': [{'nodeId': 'image', 'runId': 'run', 'status': 'succeeded', 'outputs': {'images': images}}]}
        self.assertEqual(len(result_references(snapshot, 'run')), 25)

    def test_latest_batch_replaces_old_versions_without_losing_siblings_or_explicit_history(self):
        assets = [{'id': ident, 'nodeId': 'image', 'version': version, 'mimeType': 'image/png'}
                  for ident, version in [('old', 1), ('new-a', 2), ('new-b', 3)]]
        snap = {'task': {'graph': {'nodes': [{'id': 'image'}, {'id': 'history-output'}]}},
                'assets': assets, 'nodeRuns': [
                    {'nodeId': 'image', 'runId': 'run', 'status': 'succeeded', 'outputs': {'images': [{'assetId': 'old', 'version': 1}]}},
                    {'nodeId': 'image', 'runId': 'run', 'status': 'succeeded', 'outputs': {'images': [{'assetId': 'new-a', 'version': 2}, {'assetId': 'new-b', 'version': 3}]}},
                    {'nodeId': 'deleted', 'runId': 'run', 'status': 'succeeded', 'outputs': {'image': {'assetId': 'old', 'version': 1}}}]}
        self.assertEqual({r['assetId'] for r in result_references(snap, 'run')}, {'new-a', 'new-b'})
        snap['nodeRuns'].append({'nodeId': 'image', 'runId': 'run', 'status': 'succeeded', 'stale': True,
                                'outputs': {'images': [{'assetId': 'old', 'version': 1}]}})
        self.assertEqual({r['assetId'] for r in result_references(snap, 'run')}, {'new-a', 'new-b'})
        # A current output node can deliberately forward a historical asset.
        snap['nodeRuns'].append({'nodeId': 'history-output', 'runId': 'run', 'status': 'succeeded',
                                'outputs': {'value': {'assetId': 'old', 'version': 1}}})
        self.assertEqual({r['assetId'] for r in result_references(snap, 'run')}, {'old', 'new-a', 'new-b'})

    def test_forwarded_image_keeps_original_owner_and_deduplicates(self):
        image = {'assetId': 'asset', 'version': 2}
        snapshot = {'task': {'graph': {'schemaVersion': 2}, 'messages': []},
                    'assets': [{'id': 'asset', 'nodeId': 'image-node', 'version': 2, 'mimeType': 'image/png'}],
                    'nodeRuns': [
                        {'runId': 'run', 'nodeId': 'image-node', 'status': 'succeeded', 'outputs': {'images': [image]}},
                        {'runId': 'run', 'nodeId': 'output-node', 'status': 'succeeded', 'outputs': {'value': [image]}},
                    ]}
        runtime = object.__new__(AgentRuntime)
        runtime.api = SimpleNamespace(snapshot=Mock(return_value=snapshot), actions=Mock(),
                                      conversation_event=Mock())
        runtime.conversation = SimpleNamespace(respond=Mock(return_value='已完成'))
        runtime._tools_v2 = Mock(return_value=[])
        runtime._ensure_running = Mock()
        runtime.chat('task', '运行', 'run')
        message = runtime.api.actions.call_args.args[2]
        self.assertEqual(message['refs'], [{'assetId': 'asset', 'nodeId': 'image-node', 'version': 2}])


if __name__ == '__main__':
    unittest.main()

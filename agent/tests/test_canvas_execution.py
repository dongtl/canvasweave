"""Canvas runs use the admitted image versions, not a live producer rerun."""
import copy
import io
import json
import unittest
import zipfile

from PIL import Image

from agent.main import ExecuteRequest
from agent.v2 import V2Executor


def png(color):
    out = io.BytesIO()
    Image.new('RGB', (24, 24), color).save(out, 'PNG')
    return out.getvalue()


def node(identifier, kind, values=None, config=None):
    return {'id': identifier, 'type': kind, 'position': {'x': 0, 'y': 0},
            'data': {'label': identifier, 'inputsValues': values or {}, 'config': config or {}}}


def constant(value):
    return {'type': 'constant', 'content': value}


def ref(identifier, output='images', *path):
    return {'type': 'ref', 'content': [identifier, output, *path]}


def edge(source, target, branch=None):
    return {'sourceNodeID': source, 'targetNodeID': target,
            **({'sourcePortID': branch} if branch else {})}


class Files:
    def __init__(self):
        self.raw = {'upload': png('blue'), 'original': png('red')}
        self.assets = {
            'upload': {'id': 'upload', 'taskId': 'task', 'kind': 'source',
                       'filename': 'upload.png', 'mimeType': 'image/png'},
            'original': {'id': 'original', 'taskId': 'task', 'nodeId': 'source',
                         'kind': 'generated', 'version': 1,
                         'filename': 'original.png', 'mimeType': 'image/png'},
        }
        self.node_runs = []
        self.live_selection = 'original'
        self.fail_export_upload = False

    def snapshot(self, _):
        return {'assets': copy.deepcopy(list(self.assets.values())),
                'nodeRuns': copy.deepcopy(self.node_runs),
                'task': {'imageSelections': {'source': self.live_selection}}}

    def asset(self, task_id, asset_id):
        assert task_id == 'task'
        return self.raw[asset_id]

    def save_node_run(self, task_id, run_id, record):
        assert task_id == 'task' and run_id == record['runId']
        self.node_runs = [row for row in self.node_runs if row['id'] != record['id']]
        self.node_runs.append(copy.deepcopy(record))

    def upload(self, task_id, raw, metadata):
        if self.fail_export_upload and metadata['kind'] == 'export':
            raise OSError('export storage unavailable')
        identifier = 'result-' + str(len(self.assets))
        asset = {'id': identifier, **copy.deepcopy(metadata)}
        self.assets[identifier] = asset
        self.raw[identifier] = raw
        return asset


class Provider:
    model = 'doubao-seedream-5-5-261028'

    def __init__(self):
        self.calls = []

    def generate(self, prompt, references, **settings):
        self.calls.append({'prompt': prompt, 'references': list(references), 'settings': settings})
        return png('green')


class CanvasExecutionTests(unittest.TestCase):
    def setUp(self):
        self.files, self.provider = Files(), Provider()
        self.source_key = json.dumps(['source', 'images', 0], separators=(',', ':'))
        self.upload_ref = {'assetId': 'upload', 'mimeType': 'image/png'}

    def payload(self, target='edit'):
        # The source cannot be regenerated: it has no prompt. Its selected
        # uploaded image is an existing output read, not a generation result.
        graph = {'schemaVersion': 2, 'nodes': [
            node('source', 'image.generate'),
            node('edit', 'image.edit', {'image': ref('source', 'images', '0'),
                                      'prompt': constant('warm room')}),
            node('package', 'tool.export', {'files': ref('source')}),
            node('unrelated', 'image.generate', {'prompt': constant('must not run')},
                 {'preserveReference': False}),
        ], 'edges': [edge('source', 'edit'), edge('source', 'package')]}
        return {'task': {'id': 'task', 'revision': 4, 'graph': graph},
                'assets': copy.deepcopy(list(self.files.assets.values())),
                'run': {'id': 'canvas-run', 'taskId': 'task', 'operation': 'execute',
                        'scope': 'all', 'targetNodeIds': [target],
                        'canvasAction': {'kind': 'edit' if target == 'edit' else 'update',
                                         'contentId': self.source_key, 'baseAssetId': 'upload',
                                         'sourceSelections': {self.source_key: self.upload_ref}}},
                'reuseOutputs': {'source': {'images': [self.upload_ref]}}}

    def execute(self, payload):
        return V2Executor(self.files, image_model=self.provider).run(payload)

    def join_payload(self, hidden, *, gate_value=False):
        payload = self.payload()
        graph = payload['task']['graph']
        graph['nodes'].extend([node('gate', 'condition', {'value': constant(gate_value)}), hidden])
        graph['edges'].extend([edge('gate', hidden['id'], 'true'), edge('gate', 'source', 'false'),
                              edge(hidden['id'], 'edit')])
        payload['reuseOutputs']['gate'] = {'value': gate_value}
        payload['run']['canvasAction'] = {'kind': 'operation'}
        return payload

    def test_http_request_retains_admitted_reuse_outputs(self):
        payload = self.payload()
        self.assertEqual(ExecuteRequest.model_validate(payload).model_dump(exclude_none=True).get('reuseOutputs'),
                         payload['reuseOutputs'])

    def test_selected_source_is_read_without_fabricated_source_run_or_extra_generation(self):
        result = self.execute(self.payload())
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual(self.provider.calls[0]['references'], [self.files.raw['upload']])
        self.assertEqual({r['nodeId'] for r in self.files.node_runs}, {'edit'})
        self.assertEqual(self.files.node_runs[-1]['imageInputs'], {self.source_key: self.upload_ref})
        self.assertEqual(self.files.live_selection, 'original', 'A candidate must not become current')

    def test_live_selection_does_not_replace_the_admitted_source_version(self):
        payload = self.payload()
        self.files.live_selection = 'original'
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls[0]['references'], [png('blue')])
        self.assertNotEqual(self.provider.calls[0]['references'], [png('red')])

    def test_consumed_second_slot_has_registered_version_even_for_legacy_ref(self):
        payload = self.payload()
        key = json.dumps(['source', 'images', 1], separators=(',', ':'))
        legacy = {'assetId': 'original', 'mimeType': 'image/png'}
        actual = {**legacy, 'version': 1}
        payload['reuseOutputs']['source']['images'] = [self.upload_ref, legacy]
        payload['task']['graph']['nodes'][1]['data']['inputsValues']['image'] = ref('source', 'images', '1')
        payload['run']['canvasAction'].update({'contentId': key, 'baseAssetId': 'original',
                                               'sourceSelections': {key: actual}})
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls[0]['references'], [self.files.raw['original']])
        self.assertEqual(self.files.node_runs[-1]['imageInputs'], {key: actual})

    def test_package_retry_reuses_the_image_saved_before_export_failed(self):
        payload = self.payload('package')
        graph = payload['task']['graph']
        graph['nodes'][0] = node('source', 'image.generate', {'prompt': constant('produce once')},
                                 {'preserveReference': False})
        graph['nodes'].append(node('gate', 'condition', {'value': constant(True)}))
        graph['edges'] = [edge('source', 'gate'), edge('gate', 'package', 'true'),
                          edge('source', 'edit')]
        payload['run']['targetNodeIds'] = ['source', 'gate', 'package']
        payload['reuseOutputs'] = {}

        self.files.fail_export_upload = True
        first = self.execute(payload)
        self.assertEqual(first['status'], 'failed', first)
        self.assertIn('export storage unavailable', first['message'])
        records = {r['nodeId']: r for r in copy.deepcopy(self.files.node_runs)}
        self.assertEqual(records['source']['status'], 'succeeded')
        self.assertEqual(records['package']['status'], 'failed')
        saved_image = self.files.raw[records['source']['outputs']['images'][0]['assetId']]
        self.assertEqual(saved_image, png('green'))
        self.assertEqual(len(self.provider.calls), 1)

        self.files.fail_export_upload = False
        retry = copy.deepcopy(payload)
        retry['run'].update({'id': 'retry-run', 'targetNodeIds': ['package']})
        retry['run']['canvasAction']['retryOf'] = payload['run']['id']
        retry['assets'] = copy.deepcopy(list(self.files.assets.values()))
        retry['reuseOutputs'] = {key: records[key]['outputs'] for key in ('source', 'gate')}
        result = self.execute(retry)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual([r for r in self.files.node_runs if r['runId'] == payload['run']['id']],
                         list(records.values()))
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs if r['runId'] == 'retry-run'],
                         [('package', 'succeeded')])
        package = next(a for a in self.files.assets.values() if a.get('kind') == 'export')
        with zipfile.ZipFile(io.BytesIO(self.files.raw[package['id']])) as archive:
            self.assertEqual(archive.read('01-001-source-1.png'), saved_image)

    def test_unknown_source_request_can_be_read_but_is_not_retried(self):
        self.files.node_runs.append({'id': 'unknown-source', 'nodeId': 'source', 'status': 'unknown'})
        result = self.execute(self.payload())
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(len(self.provider.calls), 1)
        self.assertEqual([r['id'] for r in self.files.node_runs if r['nodeId'] == 'source'], ['unknown-source'])

    def test_unknown_target_request_is_not_resubmitted(self):
        self.files.node_runs.append({'id': 'unknown-edit', 'nodeId': 'edit', 'status': 'unknown'})
        result = self.execute(self.payload())
        self.assertEqual(result['status'], 'unknown', result)
        self.assertEqual(self.provider.calls, [])

    def test_invalid_reused_asset_and_version_are_rejected_before_any_model_call(self):
        for reference in [{'assetId': 'missing'}, {'assetId': 'original', 'version': 999}]:
            with self.subTest(reference=reference):
                payload = self.payload()
                payload['task']['graph']['nodes'][0]['data'] = {
                    'label': 'source', 'inputsValues': {'prompt': constant('must not regenerate')},
                    'config': {'preserveReference': False}}
                payload['reuseOutputs']['source']['images'] = [reference]
                result = self.execute(payload)
                self.assertEqual(result['status'], 'failed', result)
                self.assertEqual(self.provider.calls, [])

    def test_forced_target_cannot_be_replaced_by_a_reuse_receipt(self):
        payload = self.payload()
        payload['task']['graph']['nodes'][0]['data'] = {
            'label': 'source', 'inputsValues': {'prompt': constant('must not regenerate')},
            'config': {'preserveReference': False}}
        payload['reuseOutputs']['edit'] = {'images': [self.upload_ref]}
        result = self.execute(payload)
        self.assertEqual(result['status'], 'failed', result)
        self.assertEqual(self.provider.calls, [])

    def test_reused_source_does_not_bypass_an_inactive_condition_branch(self):
        payload = self.payload()
        payload['task']['graph']['nodes'].append(node('gate', 'condition', {'value': constant(False)}))
        payload['task']['graph']['edges'] = [edge('source', 'gate'), edge('gate', 'edit', 'true'),
                                            edge('source', 'package')]
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls, [])
        self.assertEqual(next(r for r in self.files.node_runs if r['nodeId'] == 'edit')['status'], 'skipped')

    def test_saved_condition_above_fixed_image_keeps_its_inactive_branch_closed(self):
        payload = self.payload()
        graph = payload['task']['graph']
        graph['nodes'].extend([
            node('gate', 'condition', {'value': constant(True)}),
            node('intermediate', 'llm'),
        ])
        graph['edges'] = [edge('gate', 'intermediate', 'true'), edge('intermediate', 'source'),
                          edge('source', 'edit'), edge('source', 'package')]
        payload['reuseOutputs']['gate'] = {'value': False}
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls, [])
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs], [('edit', 'skipped')])

    def test_condition_above_fixed_source_without_admitted_value_cannot_open_branch(self):
        payload = self.payload()
        graph = payload['task']['graph']
        graph['nodes'].append(node('gate', 'condition', {'value': constant(True)}))
        graph['edges'] = [edge('gate', 'source', 'true'), edge('source', 'edit'), edge('source', 'package')]
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls, [])
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs], [('edit', 'skipped')])

    def test_fixed_outputs_behind_an_inactive_path_cannot_supply_data_to_an_active_join(self):
        payload = self.payload()
        graph = payload['task']['graph']
        graph['nodes'].extend([node('gate', 'condition'), node('other', 'llm')])
        graph['edges'] = [edge('gate', 'source', 'true'), edge('source', 'edit'),
                          edge('gate', 'other', 'false'), edge('other', 'edit'), edge('source', 'package')]
        payload['reuseOutputs'].update({'gate': {'value': False}, 'other': {'text': 'active'}})
        result = self.execute(payload)
        self.assertEqual(result['status'], 'failed', result)
        self.assertIn('Inactive or unavailable reference', result['message'])
        self.assertEqual(self.provider.calls, [])
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs], [('edit', 'failed')])

    def test_active_join_executes_only_the_target_when_control_only_parents_are_proven_inactive(self):
        for hidden in [
            node('hidden', 'image.generate', {'prompt': constant('should not run')},
                 {'preserveReference': False}),
            node('hidden', 'output'),
            node('hidden', 'output', {'value': constant('unused')}),
        ]:
            with self.subTest(kind=hidden['type'], inputs=hidden['data']['inputsValues']):
                files, provider = Files(), Provider()
                payload = self.join_payload(hidden)
                result = V2Executor(files, image_model=provider).run(payload)
                self.assertEqual(result['status'], 'succeeded', result)
                self.assertEqual([(r['nodeId'], r['status']) for r in files.node_runs], [('edit', 'succeeded')])
                self.assertEqual([call['references'] for call in provider.calls], [[png('blue')]])

    def test_active_join_fails_if_it_consumes_omitted_data_from_an_inactive_parent(self):
        payload = self.join_payload(node('hidden', 'image.generate'))
        edit = payload['task']['graph']['nodes'][1]
        edit['data']['inputsValues']['image'] = ref('hidden', 'images', '0')
        result = self.execute(payload)
        self.assertEqual(result['status'], 'failed', result)
        self.assertIn('Inactive or unavailable reference', result['message'])
        self.assertEqual(self.provider.calls, [])
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs], [('edit', 'failed')])

    def test_missing_active_paid_ancestor_remains_rejected(self):
        hidden = node('hidden', 'image.generate', {'prompt': constant('should not run')},
                      {'preserveReference': False})
        payload = self.join_payload(hidden, gate_value=True)
        result = self.execute(payload)
        self.assertEqual(result['status'], 'failed', result)
        self.assertIn('缺少已固定的上游结果', result['message'])
        self.assertEqual(self.provider.calls, [])
        self.assertEqual(self.files.node_runs, [])

    def test_unpinned_non_target_condition_does_not_authorize_canvas_execution(self):
        payload = self.payload()
        graph = payload['task']['graph']
        graph['nodes'].append(node('gate', 'condition', {'value': constant(True)}))
        graph['edges'] = [edge('source', 'gate'), edge('gate', 'edit', 'true'), edge('source', 'package')]
        result = self.execute(payload)
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(self.provider.calls, [])
        self.assertEqual([(r['nodeId'], r['status']) for r in self.files.node_runs], [('edit', 'skipped')])

    def test_inactive_ancestor_collection_assets_still_require_valid_task_materials(self):
        hidden = node('hidden', 'image.grid', {
            'images': {'type': 'collection', 'content': [constant({'assetId': 'not-in-task'})]},
        })
        result = self.execute(self.join_payload(hidden))
        self.assertEqual(result['status'], 'failed', result)
        self.assertIn('Collection asset does not belong to this task', result['message'])
        self.assertEqual(self.provider.calls, [])

    def test_targets_resolve_admitted_data_behind_a_fixed_intermediate(self):
        for binding_kind in ['ref', 'collection', 'template', 'config template']:
            with self.subTest(binding=binding_kind):
                files, provider = Files(), Provider()
                payload = self.payload()
                graph = payload['task']['graph']
                graph['nodes'].extend([node('gate', 'condition'), node('details', 'llm')])
                graph['edges'] = [edge('source', 'gate'), edge('details', 'gate'), edge('gate', 'edit', 'true'),
                                  edge('source', 'package')]
                payload['reuseOutputs'].update({'gate': {'value': True}, 'details': {'text': '2048x2048'}})
                target = graph['nodes'][1]['data']
                expected_refs = [png('blue')]
                if binding_kind != 'ref':
                    target['inputsValues']['image'] = constant(self.upload_ref)
                if binding_kind == 'collection':
                    target['inputsValues']['references'] = {'type': 'collection',
                                                           'content': [ref('source', 'images', '1')]}
                    payload['reuseOutputs']['source']['images'].append({'assetId': 'original', 'version': 1})
                    expected_refs.append(png('red'))
                elif binding_kind == 'template':
                    target['inputsValues']['prompt'] = {'type': 'template', 'content': 'Canvas {{details.text}}'}
                elif binding_kind == 'config template':
                    target['config']['size'] = '{{details.text}}'

                result = V2Executor(files, image_model=provider).run(payload)
                self.assertEqual(result['status'], 'succeeded', result)
                self.assertEqual(len(provider.calls), 1)
                self.assertEqual(provider.calls[0]['references'], expected_refs)
                if binding_kind == 'template':
                    self.assertEqual(provider.calls[0]['prompt'], 'Canvas 2048x2048')
                if binding_kind == 'config template':
                    self.assertEqual(provider.calls[0]['settings']['size'], '2048x2048')
                self.assertEqual([(r['nodeId'], r['status']) for r in files.node_runs], [('edit', 'succeeded')])


if __name__ == '__main__':
    unittest.main()

import copy
import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from agent.v2 import V2Executor, selected_order, validate_executable_graph, validate_graph
from agent.canvas_tools import build_canvas_tools
from agent.runtime_control import RunInterrupted
from agent.image_model import ImageRequestRejected
from PIL import Image


def node(identifier, kind, inputs=None, config=None):
    return {'id': identifier, 'type': kind, 'definitionVersion': 1, 'position': {'x': 0, 'y': 0},
            'data': {'label': identifier, 'config': config or {}, 'inputsValues': inputs or {}}}


def edge(source, target, port=None):
    result = {'sourceNodeID': source, 'targetNodeID': target}
    if port: result['sourcePortID'] = port
    return result


def ref(source, output):
    return {'type': 'ref', 'content': [source, output]}


class Business:
    def __init__(self): self.node_runs = []
    def snapshot(self, task_id): return {'assets': [], 'nodeRuns': copy.deepcopy(self.node_runs)}
    def save_node_run(self, task_id, run_id, record):
        self.node_runs = [r for r in self.node_runs if r['id'] != record['id']]
        self.node_runs.append(copy.deepcopy(record))


class V2Tests(unittest.TestCase):
    def test_impossible_references_are_rejected_without_upstream_model_calls(self):
        class Provider:
            def __init__(self):
                self.calls = 0

            def invoke(self, _messages):
                self.calls += 1
                return SimpleNamespace(content='provider output')

            def generate(self, _prompt, _references, **_options):
                self.calls += 1
                buffer = io.BytesIO()
                Image.new('RGB', (8, 8), 'blue').save(buffer, 'PNG')
                return buffer.getvalue()

        def fixed(value):
            return {'type': 'constant', 'content': value}

        def selector(*path):
            return {'type': 'ref', 'content': list(path)}

        for source, target, field in [
            (node('source', 'llm', {'prompt': fixed('Write a title')}),
             node('target', 'image.layout', {'image': ref('source', 'text')}), 'image'),
            (node('source', 'image.generate', {'prompt': fixed('Generate a logo')}, {'preserveReference': False}),
             node('target', 'image.layout', {'image': selector('source', 'images', '0', 'assetId')}), 'image'),
            (node('source', 'llm', {'prompt': fixed('Write a title')}),
             node('target', 'image.layout', {'image': selector('source', 'text', 'assetId')}), 'image'),
            (node('source', 'image.generate', {'prompt': fixed('Generate a logo')}, {'preserveReference': False}),
             node('target', 'image.layout', {'image': selector('source', 'images', 'first')}), 'image'),
            (node('source', 'llm', {'prompt': fixed('Write a title')}),
             node('target', 'image.grid', {'images': {'type': 'collection',
                 'content': [ref('source', 'text')]}}), 'images'),
        ]:
            with self.subTest(binding=target['data']['inputsValues'][field]):
                graph = {'schemaVersion': 2, 'nodes': [source, target],
                         'edges': [edge('source', 'target')]}
                task = {'id': 't', 'revision': 1, 'graph': graph}

                class CanvasBusiness(Business):
                    def snapshot(self, task_id):
                        return {**super().snapshot(task_id), 'task': task}

                    def upload(self, _task_id, _raw, metadata):
                        return {'id': 'source-image', **metadata}

                business = CanvasBusiness()
                model, image_model = Provider(), Provider()
                tools = {tool.name: tool for tool in build_canvas_tools(
                    business, 't', 'parent', lambda _: None, lambda: None)}
                validation = json.loads(tools['validate_workflow'].invoke({}))
                result = V2Executor(business, model=model, image_model=image_model).run(
                    {'run': {'id': 'r', 'taskId': 't'}, 'task': task})
                self.assertEqual((validation['valid'], validation['readyForAgentRun'],
                                  result['status'], model.calls, image_model.calls, len(business.node_runs)),
                                 (False, False, 'failed', 0, 0, 0))
                self.assertIn(f'target.{field}', validation['issue'])

    def test_reference_preflight_accepts_open_schemas_and_nested_valid_types(self):
        constant = lambda value: {'type': 'constant', 'content': value}
        selector = lambda *path: {'type': 'ref', 'content': list(path)}
        graph = {'schemaVersion': 2, 'nodes': [
            node('one', 'input', {'files': constant([{'assetId': 'first', 'version': 1}]),
                                  'data': constant({'arbitrary': ['Open object']})}),
            node('parse', 'tool.json.parse', {'text': constant('{"deep": ["Open value"]}')}),
            node('join', 'text.template', config={'template':
                 '{{one.files.0}} {{one.data.arbitrary.0}}'}),
            node('last', 'tool.export', {'files': ref('one', 'files'),
                                        'text': selector('parse', 'data', 'deep', '0')}),
            node('layout', 'image.layout', {'image': selector('one', 'files', '0'),
                                            'title': selector('one', 'files', '0', 'assetId')}),
            node('pick', 'tool.array.pick', {'items': constant(['first', 'second']),
                                             'index': selector('one', 'files', '0', 'version')}),
        ], 'edges': [edge('one', 'join'), edge('one', 'last'), edge('parse', 'last'),
                     edge('one', 'layout'), edge('one', 'pick')]}
        _, order, _ = validate_executable_graph(graph)
        self.assertEqual(set(order), {'one', 'parse', 'join', 'last', 'layout', 'pick'})

    def test_collection_resolves_five_image_sources_with_order_bytes_and_versions(self):
        def png(color):
            buffer = io.BytesIO()
            Image.new('RGB', (24, 24), color).save(buffer, 'PNG')
            return buffer.getvalue()

        class ImageBusiness(Business):
            def __init__(self):
                super().__init__()
                self.saved = {}

            def snapshot(self, task_id):
                return {'assets': [asset for asset, _ in self.saved.values()],
                        'nodeRuns': copy.deepcopy(self.node_runs)}

            def upload(self, task_id, raw, metadata):
                asset = {'id': f'image-{len(self.saved) + 1}', **metadata}
                self.saved[asset['id']] = (asset, raw)
                return asset

            def asset(self, task_id, asset_id):
                return self.saved[asset_id][1]

        class FakeImageModel:
            def __init__(self):
                self.inputs = {}

            def generate(self, prompt, references, **kwargs):
                self.inputs[prompt] = references
                return png('white' if prompt == 'bouquet' else prompt)

        colors = ['red', 'white', 'yellow', 'purple', 'orange']
        graph = {'schemaVersion': 2, 'nodes': [
            *[node(color, 'image.generate', {'prompt': {'type': 'constant', 'content': color}}) for color in colors],
            node('bouquet', 'image.generate', {
                'prompt': {'type': 'constant', 'content': 'bouquet'},
                'references': {'type': 'collection', 'content': [
                    {'type': 'ref', 'content': ['orange', 'images', '0']},
                    ref('red', 'images'), ref('purple', 'images'), ref('white', 'images'), ref('yellow', 'images'),
                ]},
            }, {'preserveReference': True})],
            'edges': [edge(color, 'bouquet') for color in colors]}
        business, model = ImageBusiness(), FakeImageModel()
        result = V2Executor(business, image_model=model).run(
            {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(model.inputs['bouquet'], [png(color) for color in ['orange', 'red', 'purple', 'white', 'yellow']])
        saved = next(item for item in business.node_runs if item['nodeId'] == 'bouquet')
        self.assertEqual([(item['assetId'], item['version']) for item in saved['inputs']['references']],
                         [('image-5', 1), ('image-1', 1), ('image-4', 1), ('image-2', 1), ('image-3', 1)])
        generated = business.saved[saved['outputs']['images'][0]['assetId']][0]
        evidence = generated['metadata']['executionEvidence']
        self.assertEqual(evidence['submission'], 'sent')
        self.assertEqual(evidence['nodeRunId'], saved['id'])
        self.assertEqual(len(evidence['referenceAssets']), 5)
        self.assertEqual([ref['assetId'] for ref in evidence['referenceAssets']],
                         ['image-5', 'image-1', 'image-4', 'image-2', 'image-3'])

    def test_collection_flattens_one_level_and_preserves_literal_object_keys(self):
        graph = {'schemaVersion': 2, 'nodes': [
            node('input', 'input', {'data': {'type': 'constant', 'content': {'a.b with space': ['repeat', ['inner']]}}}),
            node('select', 'tool.array.pick', {
                'index': {'type': 'constant', 'content': 3},
                'items': {'type': 'collection', 'content': [
                    {'type': 'constant', 'content': ['first', 'repeat']},
                    {'type': 'ref', 'content': ['input', 'data', 'a.b with space']},
                ]},
            })], 'edges': [edge('input', 'select')]}
        business = Business()
        result = V2Executor(business).run({'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(business.node_runs[-1]['inputs']['items'], ['first', 'repeat', 'repeat', ['inner']])
        self.assertEqual(business.node_runs[-1]['outputs']['value'], ['inner'])

    def test_invalid_array_template_and_collection_selectors_stop_before_image_calls(self):
        class Model:
            def generate(self, *_args, **_kwargs):
                self.fail('provider must not be called for an invalid graph')

        graph = {'schemaVersion': 2, 'nodes': [
            node('gen', 'image.generate', {'prompt': {'type': 'constant', 'content': 'source'}}),
            node('target', 'image.generate', {'prompt': {'type': 'constant', 'content': 'result'}}),
        ], 'edges': [edge('gen', 'target')]}
        model = Model()
        model.fail = self.fail
        for value, message in [
            ({'type': 'template', 'content': ['{{gen.images}}']}, 'template'),
            ({'type': 'template', 'content': '{{gen.images}}'}, 'array'),
            ({'type': 'collection', 'content': [ref('gen', 'images.0')]}, 'selector'),
            ({'type': 'collection', 'content': [{'type': 'ref', 'content': ['gen', 'images', '0.assetId']}]}, 'array index'),
            ({'type': 'collection', 'content': [ref('gen', 'missing')]}, 'Unknown upstream output'),
            ({'type': 'collection', 'content': [{'type': 'template', 'content': '{{gen.images}}'}]}, 'constant or ref'),
        ]:
            with self.subTest(value=value):
                business = Business()
                graph['nodes'][1]['data']['inputsValues']['references'] = value
                result = V2Executor(business, image_model=model).run(
                    {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
                self.assertEqual(result['status'], 'failed', result)
                self.assertRegex(result['message'], message)
                self.assertEqual(business.node_runs, [])
        graph['nodes'][1]['data']['inputsValues'] = {'prompt': {'type': 'collection', 'content': []}}
        with self.assertRaisesRegex(ValueError, 'array'):
            validate_executable_graph(graph)

    def test_collection_checks_resolved_item_schema_version_and_reference_limit(self):
        class ImageBusiness(Business):
            def snapshot(self, task_id):
                data = super().snapshot(task_id)
                data['assets'] = [{'id': 'ours', 'taskId': task_id, 'version': 2, 'mimeType': 'image/png'}]
                return data

        class Model:
            model = 'doubao-seedream-5-5-260228'

            def generate(self, *_args, **_kwargs):
                self.fail('provider must not be called for invalid references')

        model = Model()
        model.fail = self.fail
        for content, error in [
            ({'assetId': 'ours', 'version': 1}, 'version'),
            ({'assetId': 'foreign'}, 'asset'),
            ('not an asset object', 'items'),
            ([{'assetId': 'ours'}] * 11, '10'),
        ]:
            with self.subTest(content=content):
                graph = {'schemaVersion': 2, 'nodes': [node('target', 'image.generate', {
                    'prompt': {'type': 'constant', 'content': 'result'},
                    'references': {'type': 'collection', 'content': [{'type': 'constant', 'content': content}]},
                }, {'size': '2048x2048'})], 'edges': []}
                result = V2Executor(ImageBusiness(), image_model=model).run(
                    {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
                self.assertEqual(result['status'], 'failed', result)
                self.assertRegex(result['message'], error)

    def test_exact_node_scope_and_reference_validation(self):
        graph = {'schemaVersion': 2, 'nodes': [node('a', 'input', {'text': {'type': 'constant', 'content': 'Hi'}}),
            node('b', 'text.template', config={'template': '{{a.text}}'}),
            node('sibling', 'tool.json.parse', {'text': {'type': 'constant', 'content': '{}'}}),
            node('end', 'output', {'value': ref('b', 'text')})],
            'edges': [edge('a', 'b'), edge('b', 'end'), edge('a', 'sibling')]}
        _, order, _ = selected_order(graph, 'node', 'b')
        self.assertEqual(order, ['a', 'b'])
        graph['edges'] = [edge('a', 'sibling'), edge('b', 'end')]
        with self.assertRaisesRegex(ValueError, 'upstream'):
            validate_graph(graph)

    def test_condition_skips_inactive_branch(self):
        graph = {'schemaVersion': 2, 'nodes': [node('start', 'input'),
            node('branch', 'condition', {'value': {'type': 'constant', 'content': True}}),
            node('yes', 'output', {'value': {'type': 'constant', 'content': 'Y'}}),
            node('no', 'output', {'value': {'type': 'constant', 'content': 'N'}})],
            'edges': [edge('start', 'branch'), edge('branch', 'yes', 'true'), edge('branch', 'no', 'false')]}
        business = Business()
        result = V2Executor(business).run({'run': {'id': 'r', 'taskId': 't'},
                                          'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual({r['nodeId']: r['status'] for r in business.node_runs}['no'], 'skipped')

    def test_paid_running_record_blocks_resubmission(self):
        class Model:
            def __init__(self): self.calls = 0
            def invoke(self, prompt): self.calls += 1; raise RuntimeError('provider failed')
        graph = {'schemaVersion': 2, 'nodes': [node('llm', 'llm', {'prompt': {'type': 'constant', 'content': 'hi'}})],
                 'edges': []}
        business = Business(); model = Model()
        business.node_runs.append({'id': 'old', 'nodeId': 'llm', 'status': 'running'})
        result = V2Executor(business, model).run({'run': {'id': 'r', 'taskId': 't'},
                                                  'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'unknown')
        self.assertEqual(model.calls, 0)

    def test_cancel_after_running_record_stops_before_text_model_call(self):
        class CancellingBusiness(Business):
            def __init__(self): super().__init__(); self.cancelled = False
            def save_node_run(self, task_id, run_id, record):
                super().save_node_run(task_id, run_id, record)
                if record['status'] == 'running':
                    self.cancelled = True
        class Model:
            def __init__(self): self.calls = 0
            def invoke(self, _prompt):
                self.calls += 1
                return SimpleNamespace(content='Should not be requested')
        business, model = CancellingBusiness(), Model()
        def ensure_running():
            if business.cancelled:
                raise RunInterrupted('Run cancelled')
        graph = {'schemaVersion': 2, 'nodes': [node('llm', 'llm',
                 {'prompt': {'type': 'constant', 'content': 'hello'}})], 'edges': []}
        with self.assertRaisesRegex(RunInterrupted, 'Run cancelled'):
            V2Executor(business, model, ensure_running=ensure_running).run(
                {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(model.calls, 0)
        self.assertEqual(business.node_runs[-1]['status'], 'skipped')
        self.assertNotIn('outputs', business.node_runs[-1])

    def test_completed_text_survives_failed_final_save_and_blocks_resubmission(self):
        class FailingOnceBusiness(Business):
            def __init__(self): super().__init__(); self.fail_success_once = True
            def save_node_run(self, task_id, run_id, record):
                if record['status'] == 'succeeded' and self.fail_success_once:
                    self.fail_success_once = False
                    raise OSError('Temporary ledger write failure')
                super().save_node_run(task_id, run_id, record)
        class Model:
            def __init__(self): self.calls = 0
            def invoke(self, _prompt):
                self.calls += 1
                return SimpleNamespace(content='Already paid and completed')
        graph = {'schemaVersion': 2, 'nodes': [node('llm', 'llm',
                 {'prompt': {'type': 'constant', 'content': 'hello'}})], 'edges': []}
        business, model = FailingOnceBusiness(), Model()
        executor = V2Executor(business, model)
        first = executor.run({'run': {'id': 'first', 'taskId': 't'},
                              'task': {'id': 't', 'graph': graph}})
        self.assertEqual(first['status'], 'unknown')
        self.assertEqual(len(business.node_runs), 1)
        saved = copy.deepcopy(business.node_runs[0])
        self.assertEqual(saved['status'], 'unknown')
        self.assertEqual(saved['outputs'], {'text': 'Already paid and completed'})
        second = executor.run({'run': {'id': 'second', 'taskId': 't', 'scope': 'node', 'nodeId': 'llm'},
                               'task': {'id': 't', 'graph': graph}})
        self.assertEqual(second['status'], 'unknown')
        self.assertEqual(model.calls, 1)
        self.assertEqual(next(row for row in business.node_runs if row['id'] == saved['id']), saved)

    def test_upload_extract_runs_only_input_and_extractor(self):
        class UploadBusiness(Business):
            def snapshot(self, task_id):
                data = super().snapshot(task_id)
                data['assets'] = [{'id': 'asset-1', 'taskId': 't', 'filename': 'brief.docx',
                                   'kind': 'source', 'mimeType': 'application/docx'}]
                return data
            def asset(self, task_id, asset_id): return b'document'
        graph = {'schemaVersion': 2, 'nodes': [
            node('input-1', 'input', {'files': {'type': 'constant', 'content': [{'assetId': 'asset-1'}]}}),
            node('extract-1', 'document.extract', {'files': ref('input-1', 'files')}),
            node('other', 'tool.json.parse', {'text': {'type': 'constant', 'content': '{}'}})],
            'edges': [edge('input-1', 'extract-1')]}
        business = UploadBusiness()
        with patch('agent.v2.extract_document', return_value=SimpleNamespace(
                blocks=[{'text': 'source facts'}], images=[])) as extract:
            result = V2Executor(business).run({'run': {'id': 'r', 'taskId': 't', 'scope': 'node',
                                                       'nodeId': 'extract-1', 'operation': 'extract'},
                                               'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual({r['nodeId'] for r in business.node_runs}, {'input-1', 'extract-1'})
        self.assertEqual(extract.call_count, 1)
        extracted = next(r for r in business.node_runs if r['nodeId'] == 'extract-1')
        self.assertIn('source facts', extracted['outputs']['text'])
        self.assertIn('brief.docx', extracted['outputs']['text'])

    def test_selected_image_rerun_creates_new_version_and_reuses_parent(self):
        class ImageBusiness(Business):
            def __init__(self): super().__init__(); self.assets = []
            def snapshot(self, task_id):
                return {'assets': copy.deepcopy(self.assets), 'nodeRuns': copy.deepcopy(self.node_runs)}
            def upload(self, task_id, raw, metadata):
                asset = {'id': f'image-{len(self.assets)+1}', **metadata}
                self.assets.append(asset)
                return asset
        class ImageModel:
            def __init__(self): self.calls = 0
            def generate(self, prompt, references, **kwargs):
                self.calls += 1
                buffer = io.BytesIO(); Image.new('RGB', (64, 64), 'blue').save(buffer, 'PNG')
                return buffer.getvalue()
        graph = {'schemaVersion': 2, 'nodes': [node('input', 'input'),
            node('image', 'image.generate', {'prompt': {'type': 'constant', 'content': 'blue'}}, {'preserveReference': False})],
            'edges': [edge('input', 'image')]}
        business, model = ImageBusiness(), ImageModel()
        executor = V2Executor(business, image_model=model)
        for run_id in ('r1', 'r2'):
            result = executor.run({'run': {'id': run_id, 'taskId': 't', 'scope': 'node', 'nodeId': 'image'},
                                   'task': {'id': 't', 'graph': graph}})
            self.assertEqual(result['status'], 'succeeded', result)
        self.assertEqual(model.calls, 2)
        self.assertEqual([a['version'] for a in business.assets], [1, 2])
        self.assertEqual(len([r for r in business.node_runs if r['nodeId'] == 'input']), 2)

    def test_missing_paid_model_fails_before_running_record(self):
        graph = {'schemaVersion': 2, 'nodes': [node('llm', 'llm',
                 {'prompt': {'type': 'constant', 'content': 'hello'}})], 'edges': []}
        business = Business()
        result = V2Executor(business).run({'run': {'id': 'r', 'taskId': 't'},
                                            'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'failed')
        self.assertFalse(any(record['status'] == 'running' for record in business.node_runs))

    def test_invalid_image_count_fails_before_expensive_upstream_execution(self):
        graph = {'schemaVersion': 2, 'nodes': [node('input', 'input'),
            node('image', 'image.generate', {'prompt': {'type': 'constant', 'content': 'fixture'}},
                 {'count': 0})], 'edges': [edge('input', 'image')]}
        business = Business()
        result = V2Executor(business, image_model=object()).run(
            {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'failed')
        self.assertEqual([(record['nodeId'], record['status']) for record in business.node_runs],
                         [('image', 'failed')])
        self.assertNotIn('inputHash', business.node_runs[0])
        self.assertIn('image', result['message'])
        self.assertIn('count', result['message'])

    def test_dynamic_image_size_template_is_deferred_but_malformed_size_is_not(self):
        graph = {'schemaVersion': 2, 'nodes': [
            node('input', 'input', {'text': {'type': 'constant', 'content': '2K'}}),
            node('image', 'image.generate', {'prompt': {'type': 'constant', 'content': 'fixture'}},
                 {'size': '{{input.text}}'})], 'edges': [edge('input', 'image')]}
        from agent.v2 import validate_executable_graph
        self.assertEqual(validate_executable_graph(graph, 'all')[1], ['input', 'image'])
        graph['nodes'][1]['data']['config']['size'] = '{{input.data.width}}x{{input.data.height}}'
        self.assertEqual(validate_executable_graph(graph, 'all')[1], ['input', 'image'])
        graph['nodes'][1]['data']['config']['size'] = '{{input.text'
        with self.assertRaisesRegex(ValueError, 'image.*size'):
            validate_executable_graph(graph, 'all')

    def test_composed_size_is_model_checked_after_binding_without_paid_call(self):
        class ImageModel:
            model = 'doubao-seedream-5-0-260128'
            def __init__(self): self.calls = 0
            def generate(self, *_args, **_kwargs): self.calls += 1; raise AssertionError('paid request')
        graph = {'schemaVersion': 2, 'nodes': [
            node('input', 'input', {'data': {'type': 'constant', 'content': {'width': 100, 'height': 100}}}),
            node('image', 'image.generate', {'prompt': {'type': 'constant', 'content': 'fixture'}},
                 {'size': '{{input.data.width}}x{{input.data.height}}'})],
            'edges': [edge('input', 'image')]}
        business, model = Business(), ImageModel()
        result = V2Executor(business, image_model=model).run(
            {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(model.calls, 0)
        self.assertEqual([(record['nodeId'], record['status']) for record in business.node_runs],
                         [('input', 'succeeded'), ('image', 'failed')])

    def test_definite_provider_400_keeps_safe_diagnostic_and_allows_corrected_retry(self):
        class ImageModel:
            model = 'doubao-seedream-5-0-260128'
            def generate(self, *_args, **_kwargs):
                raise ImageRequestRejected(400, 'InvalidParameter.Size', 'size', 'safe-log-123')
        graph = {'schemaVersion': 2, 'nodes': [node('image', 'image.generate',
            {'prompt': {'type': 'constant', 'content': 'fixture'}}, {'size': '1728x2304', 'preserveReference': False})],
            'edges': []}
        business = Business()
        result = V2Executor(business, image_model=ImageModel()).run(
            {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'failed')
        self.assertIn('图片尺寸', result['message'])
        self.assertIn('InvalidParameter.Size', result['message'])
        self.assertEqual(business.node_runs[-1]['status'], 'failed')

    def test_cancel_between_paid_images_preserves_first_asset(self):
        class ImageBusiness(Business):
            def __init__(self): super().__init__(); self.assets = []
            def snapshot(self, task_id):
                return {'assets': copy.deepcopy(self.assets), 'nodeRuns': copy.deepcopy(self.node_runs)}
            def upload(self, task_id, raw, metadata):
                asset = {'id': 'first-image', **metadata}
                self.assets.append(asset)
                return asset
        class ImageModel:
            def __init__(self): self.calls = 0
            def generate(self, *_args, **_kwargs):
                self.calls += 1
                buffer = io.BytesIO(); Image.new('RGB', (32, 32), 'blue').save(buffer, 'PNG')
                return buffer.getvalue()
        checks = []
        def ensure_running():
            checks.append(True)
            if len(checks) == 3: raise RunInterrupted('Run cancelled')
        graph = {'schemaVersion': 2, 'nodes': [node('image', 'image.generate',
                 {'prompt': {'type': 'constant', 'content': 'blue'}}, {'count': 2, 'preserveReference': False})], 'edges': []}
        business, model = ImageBusiness(), ImageModel()
        with self.assertRaises(RunInterrupted):
            V2Executor(business, image_model=model, ensure_running=ensure_running).run(
                {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(model.calls, 1)
        self.assertEqual(len(business.assets), 1)
        self.assertEqual(business.node_runs[-1]['status'], 'unknown')
        self.assertEqual(business.node_runs[-1]['outputs']['images'][0]['assetId'], 'first-image')

    def test_required_input_rejected_before_any_node_runs(self):
        graph = {'schemaVersion': 2, 'nodes': [node('start', 'input'), node('model', 'llm')],
                 'edges': [edge('start', 'model')]}
        business = Business()
        result = V2Executor(business).run({'run': {'id': 'r', 'taskId': 't'},
                                            'task': {'id': 't', 'graph': graph}})
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(business.node_runs, [])

    def test_stop_check_runs_before_each_node(self):
        graph = {'schemaVersion': 2, 'nodes': [node('first', 'input'), node('second', 'input')],
                 'edges': [edge('first', 'second')]}
        checks = []
        def ensure_running():
            checks.append(True)
            if len(checks) == 2: raise RuntimeError('stopping')
        business = Business()
        with self.assertRaisesRegex(RuntimeError, 'stopping'):
            V2Executor(business, ensure_running=ensure_running).run(
                {'run': {'id': 'r', 'taskId': 't'}, 'task': {'id': 't', 'graph': graph}})
        self.assertEqual(len(checks), 2)
        self.assertEqual([record['nodeId'] for record in business.node_runs], ['first'])


if __name__ == '__main__': unittest.main()

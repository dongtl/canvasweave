"""Regression coverage for local composition admission and localized ZIP reuse."""
from copy import deepcopy
import io
import json
import unittest
import zipfile

from docx import Document
from PIL import Image

from agent.execution_preflight import inspect_execution_inputs
from agent.v2 import V2Executor, validate_executable_graph
from test_v2 import Business, edge, node, ref


def constant(value):
    return {'type': 'constant', 'content': value}


def png():
    buffer = io.BytesIO()
    Image.new('RGB', (64, 64), 'red').save(buffer, 'PNG')
    return buffer.getvalue()


class ImageBusiness(Business):
    def __init__(self):
        super().__init__()
        self.assets, self.files = [], {}

    def snapshot(self, task_id):
        return {**super().snapshot(task_id), 'assets': deepcopy(self.assets)}

    def upload(self, task_id, raw, metadata):
        asset = {'id': f'asset-{len(self.assets) + 1}', **metadata}
        self.assets.append(deepcopy(asset))
        self.files[asset['id']] = raw
        return asset

    def asset(self, task_id, asset_id):
        return self.files[asset_id]


class ImageModel:
    def __init__(self):
        self.calls = 0

    def generate(self, *_args, **_kwargs):
        self.calls += 1
        return png()


def execute(executor, graph, identifier, locale=None):
    return executor.run({'run': {'id': identifier, 'taskId': 'task', 'locale': locale},
                         'task': {'id': 'task', 'graph': graph}})


class ExportReuseTests(unittest.TestCase):
    def test_language_change_rebuilds_zip_but_reuses_expensive_images_and_authored_content(self):
        graph = {'schemaVersion': 2, 'nodes': [
            node('image', 'image.generate', {'prompt': constant('Synthetic source')}),
            node('package', 'tool.export', {'files': ref('image', 'images'),
                 'text': constant('保留原文 / Keep authored text')})],
            'edges': [edge('image', 'package')]}
        business, model = ImageBusiness(), ImageModel()
        executor = V2Executor(business, image_model=model)
        saved = []
        for identifier, locale in [('zh', 'zh-CN'), ('en', 'en'), ('en-again', 'en')]:
            result = execute(executor, graph, identifier, locale)
            self.assertEqual(result['status'], 'succeeded', result)
            saved.append(business.node_runs[-1]['outputs']['file']['assetId'])
        self.assertEqual(model.calls, 1)
        self.assertNotEqual(saved[0], saved[1])
        self.assertEqual(saved[1], saved[2])
        manifests = []
        for asset_id, document_name, manifest_name, heading in [
            (saved[0], '配套文案.docx', '来源与版本.json', '配套文案'),
            (saved[1], 'accompanying-text.docx', 'sources-and-versions.json', 'Accompanying text'),
        ]:
            with zipfile.ZipFile(io.BytesIO(business.files[asset_id])) as archive:
                self.assertEqual(set(archive.namelist()),
                                 {'01-001-image-1.png', document_name, manifest_name})
                self.assertEqual(archive.read('01-001-image-1.png'), png())
                document = Document(io.BytesIO(archive.read(document_name)))
                self.assertEqual([p.text for p in document.paragraphs],
                                 [heading, '保留原文 / Keep authored text'])
                manifests.append(json.loads(archive.read(manifest_name)))
        self.assertEqual(manifests[0], manifests[1])
        self.assertEqual(manifests[1], [{'assetId': 'asset-1', 'version': 1, 'mimeType': 'image/png'}])
        exports = [a for a in business.assets if a['kind'] == 'export']
        self.assertEqual([a['version'] for a in exports], [1, 2])


class LocalGeometryPreflightTests(unittest.TestCase):
    def test_resolved_grid_references_report_aggregate_geometry_before_execution(self):
        business, model = ImageBusiness(), ImageModel()
        source = business.upload('task', png(), {'taskId': 'task', 'kind': 'source',
            'filename': 'source.png', 'mimeType': 'image/png'})
        graph = {'schemaVersion': 2, 'nodes': [
            node('source', 'input', {'files': constant([{'assetId': source['id']}] * 36)}),
            node('grid', 'image.grid', {'images': ref('source', 'files')},
                 {'columns': 6, 'cellWidth': 1080, 'cellHeight': 1080})],
            'edges': [edge('source', 'grid')]}
        preview = inspect_execution_inputs({'task': {'id': 'task', 'graph': graph},
            **business.snapshot('task')}, image_model_name=model)
        self.assertTrue(preview['failures'], preview)
        self.assertEqual(preview['failures'][0]['nodeId'], 'grid')
        outcome = execute(V2Executor(business, image_model=model), graph, 'resolved-grid')
        self.assertEqual(outcome['status'], 'failed', outcome)
        self.assertEqual(model.calls, 0)
        self.assertEqual(len(business.assets), 1)

    def test_known_grid_cardinality_is_checked_before_unrelated_upstream_generation(self):
        for count in (0, 65, 36):
            with self.subTest(count=count):
                business, model = ImageBusiness(), ImageModel()
                source = business.upload('task', png(), {'taskId': 'task', 'kind': 'source',
                    'filename': 'source.png', 'mimeType': 'image/png'})
                graph = {'schemaVersion': 2, 'nodes': [
                    node('image', 'image.generate', {'prompt': constant('Synthetic source')}),
                    node('grid', 'image.grid', {'images': constant([{'assetId': source['id']}] * count)},
                         {'columns': 6, 'cellWidth': 1080, 'cellHeight': 1080})],
                    'edges': [edge('image', 'grid')]}
                preview = inspect_execution_inputs({'task': {'id': 'task', 'graph': graph},
                    **business.snapshot('task')}, image_model_name=model)
                self.assertTrue(preview['failures'], preview)
                self.assertEqual(preview['failures'][0]['nodeId'], 'grid')
                outcome = execute(V2Executor(business, image_model=model), graph, 'constant-grid')
                self.assertEqual(outcome['status'], 'failed', outcome)
                self.assertEqual(model.calls, 0)
                self.assertEqual(len(business.assets), 1)

    def test_inactive_local_geometry_stays_deferred_until_its_condition_is_known(self):
        graph = {'schemaVersion': 2, 'nodes': [
            node('gate', 'condition', {'value': constant(False)}),
            node('image', 'image.generate', {'prompt': constant('Synthetic source')}),
            node('local', 'image.layout', {'image': {'type': 'ref', 'content': ['image', 'images', '0']}},
                 {'width': 32, 'height': 1080})],
            'edges': [edge('gate', 'image', 'true'), edge('image', 'local')]}
        business, model = ImageBusiness(), ImageModel()
        preview = inspect_execution_inputs({'task': {'id': 'task', 'graph': graph},
            **business.snapshot('task')}, image_model_name=model)
        self.assertFalse(preview['failures'], preview)
        self.assertIn('local', preview['deferredNodeIds'])
        outcome = execute(V2Executor(business, image_model=model), graph, 'inactive')
        self.assertEqual(outcome['status'], 'succeeded', outcome)
        self.assertEqual(model.calls, 0)
        self.assertEqual(business.node_runs[-1]['status'], 'skipped')

    def test_invalid_constant_geometry_fails_before_upstream_model_call(self):
        cases = [
            ('image.layout', {'width': 0, 'height': 1080}),
            ('image.layout', {'width': 32, 'height': 1080}),
            ('image.layout', {'width': 4097, 'height': 1080}),
            ('image.layout', {'width': True, 'height': 1080}),
            ('image.grid', {'columns': 0, 'cellWidth': 64, 'cellHeight': 64}),
            ('image.grid', {'columns': 65, 'cellWidth': 64, 'cellHeight': 64}),
            ('image.grid', {'columns': 1, 'cellWidth': 0, 'cellHeight': 64}),
            ('image.grid', {'columns': 1, 'cellWidth': 63, 'cellHeight': 64}),
            ('image.grid', {'columns': 1, 'cellWidth': 4097, 'cellHeight': 64}),
            ('image.grid', {'columns': True, 'cellWidth': 64, 'cellHeight': 64}),
            ('image.grid', {'columns': 64, 'cellWidth': 4096, 'cellHeight': 64}),
        ]
        for kind, config in cases:
            with self.subTest(kind=kind, config=config):
                binding = {'image': {'type': 'ref', 'content': ['image', 'images', '0']}} if kind == 'image.layout' else {'images': ref('image', 'images')}
                graph = {'schemaVersion': 2, 'nodes': [
                    node('image', 'image.generate', {'prompt': constant('Synthetic source')}),
                    node('local', kind, binding, config)], 'edges': [edge('image', 'local')]}
                business, model = ImageBusiness(), ImageModel()
                preview = inspect_execution_inputs({'task': {'id': 'task', 'graph': graph},
                    **business.snapshot('task')}, image_model_name=model)
                self.assertTrue(preview['failures'], preview)
                self.assertIn('local', preview['failures'][0]['message'])
                outcome = execute(V2Executor(business, image_model=model), graph, 'invalid')
                self.assertEqual(outcome['status'], 'failed', outcome)
                self.assertEqual(model.calls, 0)
                self.assertEqual(business.assets, [])

    def test_valid_geometry_boundaries_allow_unknown_image_references_and_execute(self):
        for kind, config, expected_size in [
            ('image.layout', {'width': 64, 'height': 64}, (64, 64)),
            ('image.layout', {'width': 4096, 'height': 64}, (4096, 64)),
            ('image.grid', {'columns': 1, 'cellWidth': 64, 'cellHeight': 64}, (64, 64)),
            ('image.grid', {'columns': 64, 'cellWidth': 64, 'cellHeight': 64}, (4096, 64)),
        ]:
            with self.subTest(kind=kind, config=config):
                binding = {'image': {'type': 'ref', 'content': ['image', 'images', '0']}} if kind == 'image.layout' else {'images': ref('image', 'images')}
                graph = {'schemaVersion': 2, 'nodes': [
                    node('image', 'image.generate', {'prompt': constant('Synthetic source')}),
                    node('local', kind, binding, config)], 'edges': [edge('image', 'local')]}
                business, model = ImageBusiness(), ImageModel()
                preview = inspect_execution_inputs({'task': {'id': 'task', 'graph': graph},
                    **business.snapshot('task')}, image_model_name=model)
                self.assertFalse(preview['failures'], preview)
                self.assertIn('local', preview['deferredNodeIds'])
                outcome = execute(V2Executor(business, image_model=model), graph, 'valid')
                self.assertEqual(outcome['status'], 'succeeded', outcome)
                self.assertEqual(model.calls, 1)
                output = business.node_runs[-1]['outputs']['images'][0]['assetId']
                self.assertEqual(Image.open(io.BytesIO(business.files[output])).size, expected_size)

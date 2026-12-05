"""Registration is additive, repeatable and free of external requests."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import httpx

from agent.config import load_settings
from agent import main
from agent.models import ModelConfigurationError, ModelRegistry


KEY = 'synthetic-registration-key-269'


def connection(**changes):
    return {'requestId': 'register-1', 'label': 'My connection', 'provider': 'openai', 'mode': 'direct',
            'baseUrl': 'https://provider.invalid/v1', 'apiKey': KEY, 'chatModel': 'team-chat',
            'imageModel': 'team-image', **changes}


def registry(tmp_path):
    env = tmp_path / '.env'
    env.write_text('VOLCENGINE_API_KEY=legacy-synthetic-key\n', encoding='utf-8')
    with patch.dict(os.environ, {}, clear=True):
        settings = load_settings(tmp_path)
    return ModelRegistry(settings), settings, env


INVALID_CONNECTIONS = [
    {'baseUrl': 'file:///etc/config'}, {'baseUrl': 'https://@provider.invalid/v1'},
    {'baseUrl': 'https://user:secret@provider.invalid/v1'}, {'baseUrl': 'https://provider.invalid/?'},
    {'baseUrl': 'https://provider.invalid#fragment'}, {'baseUrl': 'https://provider.invalid:0'},
    {'baseUrl': 'https://provider.invalid\\unexpected'}, {'baseUrl': 'https://provider.invalid/' + KEY},
    {'label': f'Label {KEY}'}, {'chatModel': KEY}, {'requestId': KEY},
    {'label': 'An embedded pk7 value', 'apiKey': 'pk7'},
    {'label': 'legacy-synthetic-key'}, {'unknown': 'secret'}, {'provider': []},
    {'chatApiFlavor': 'ark_images'}, {'provider': 'openai', 'imageApiFlavor': 'gemini_interactions'},
    {'imageEdit': True}, {'imageReferences': True, 'maxReferenceImages': False},
    {'maxReferenceImages': 4}, {'mode': 'gateway', 'gateway': {'singleSubmission': False}},
    {'gateway': {'singleSubmission': True}}, {'imageModel': '', 'chatModel': ''},
]


class ModelConnectionTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.registry = registry(Path(temp.name))

    def test_registration_is_private_additive_and_keeps_old_snapshot(self):
        models, settings, env = self.registry
        initial = models.catalog()
        old = models.resolve(required=['main', 'imageGenerate'])
        with patch('httpx.Client.request', side_effect=AssertionError('registration must not request a model')):
            result = models.register_connection(connection())
        assert result['catalog']['defaults'] == initial['defaults']
        assert result['catalog']['profiles'][:len(initial['profiles'])] == initial['profiles']
        assert result['catalog']['revision'] != initial['revision']
        assert set(result['profiles']) == {'main', 'imageGenerate'}
        assert KEY not in json.dumps(result)
        assert KEY not in models.redact(f'Provider error for {KEY}')
        assert env.read_text(encoding='utf-8') == 'VOLCENGINE_API_KEY=legacy-synthetic-key\n'
        assert Path(settings.checkpoint_path).with_name('model-connections.local.json').is_file()

        restarted = ModelRegistry(settings)
        assert restarted.catalog() == result['catalog']
        assert restarted.validate_snapshot(old) == old
        assert restarted.credential('legacy-ark', old['profiles']['main']['connectionRevision']) == 'legacy-synthetic-key'
        new = restarted.resolve({'main': result['profiles']['main']}, ['main'])
        profile = new['profiles']['main']
        assert restarted.credential(profile['connectionId'], profile['connectionRevision']) == KEY
        assert KEY not in json.dumps(new)


    def test_registration_repeats_after_restart_and_conflicts_on_any_change(self):
        models, settings, _ = self.registry
        first = models.register_connection(connection())
        restarted = ModelRegistry(settings)
        assert restarted.register_connection(connection()) == first
        for changes in ({'chatModel': 'different'}, {'apiKey': 'different-synthetic-key'}):
            with self.assertRaises(ModelConfigurationError) as conflict:
                restarted.register_connection(connection(**changes))
            assert conflict.exception.code == 'MODEL_CONNECTION_CONFLICT'
            assert KEY not in str(conflict.exception)
        assert restarted.catalog() == first['catalog']

    def test_failed_atomic_replace_keeps_previous_store_and_allows_retry(self):
        models, settings, _ = self.registry
        original = models.register_connection(connection())['catalog']
        later = connection(requestId='register-2', apiKey='synthetic-second-registration-key')
        with patch('agent.model_connections.os.replace', side_effect=OSError(KEY)):
            with self.assertRaises(ModelConfigurationError) as caught:
                models.register_connection(later)
        assert caught.exception.code == 'MODEL_CONNECTION_STORE_UNAVAILABLE'
        assert KEY not in str(caught.exception)
        assert models.catalog() == original
        assert ModelRegistry(settings).catalog() == original
        assert not list(Path(settings.checkpoint_path).parent.glob('.model-connections.local.*.tmp'))
        assert models.register_connection(later)['catalog']['revision'] != original['revision']


    def test_invalid_connection_never_reaches_catalog_or_disk(self):
        models, settings, _ = self.registry
        before = models.catalog()
        for changes in INVALID_CONNECTIONS:
            with self.subTest(changes=changes):
                with self.assertRaises(ModelConfigurationError) as caught:
                    models.register_connection(connection(**changes))
                assert KEY not in str(caught.exception)
                assert models.catalog() == before
                assert not Path(settings.checkpoint_path).with_name('model-connections.local.json').exists()


    def test_image_presets_keep_known_limits_and_unknown_capabilities_conservative(self):
        models, _, _ = self.registry
        result = models.register_connection(connection())
        unknown = next(p for p in result['catalog']['profiles'] if p['id'] == result['profiles']['imageGenerate'])
        assert unknown['capabilities']['generate'] == 'supported'
        assert unknown['capabilities'].get('edit') != 'supported'
        assert unknown['capabilities'].get('references') != 'supported'

        seedream = connection(requestId='seedream', provider='volcengine', imageModel='doubao-seedream-4-5-251128')
        with self.assertRaises(ModelConfigurationError):
            models.register_connection({**seedream, 'imageReferences': True, 'maxReferenceImages': 15})
        result = models.register_connection(seedream)
        known = next(p for p in result['catalog']['profiles'] if p['id'] == result['profiles']['imageGenerate'])
        assert known['capabilities']['maxReferenceImages'] == 14
        assert known['capabilities']['supportedSizes'] == ['2K', '4K']
        assert known['capabilities']['references'] == 'supported'


    def test_concurrent_submissions_keep_both_connections_and_one_id_per_request(self):
        models, settings, _ = self.registry
        with ThreadPoolExecutor(max_workers=3) as threads:
            first, second, repeat = list(threads.map(models.register_connection, [
                connection(), connection(requestId='register-2'), connection(),
            ]))
        assert first['profiles'] == repeat['profiles']
        assert first['profiles'] != second['profiles']
        restored_ids = {p['id'] for p in ModelRegistry(settings).catalog()['profiles']}
        assert restored_ids >= set(first['profiles'].values()) | set(second['profiles'].values())


    def test_internal_connection_route_authenticates_before_parsing_and_sanitizes_invalid_json(self):
        models, settings, _ = self.registry

        async def exercise_registration():
            transport = httpx.ASGITransport(app=main.app)
            async with httpx.AsyncClient(transport=transport, base_url='http://agent') as client:
                url = '/v1/models/connections'
                malformed = {'content': f'{{"apiKey":"{KEY}"', 'headers': {'content-type': 'application/json'}}
                assert (await client.post(url, **malformed)).status_code == 401
                authenticated = {'x-internal-token': settings.internal_token}
                response = await client.post(url, content=malformed['content'], headers={**malformed['headers'], **authenticated})
                assert response.status_code == 400
                assert KEY not in response.text
                response = await client.post(url, json=connection(), headers=authenticated)
                assert response.status_code == 200
                assert KEY not in response.text

        with patch.object(main, '_runtime', SimpleNamespace(settings=settings, models=models)):
            asyncio.run(exercise_registration())

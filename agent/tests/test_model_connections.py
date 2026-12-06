"""Registration is additive, repeatable and free of external requests."""
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import UUID

import httpx
from PIL import Image

from agent.config import load_settings
from agent import main
from agent.model_checks import run_model_check
from agent.models import ModelConfigurationError, ModelRegistry, fingerprint
from agent.visual_inspection import VisualInspectionService, VisualInspectionUnavailable
from agent import model_connections


class ConnectionGuidanceTests(unittest.TestCase):
    def test_guidance_uses_existing_local_model_rules_without_credentials_or_provider_requests(self):
        body = {'provider': 'volcengine', 'mode': 'direct', 'imageModel': 'doubao-seedream-4-5-251128'}
        guidance = getattr(model_connections, 'connection_guidance', None)
        self.assertTrue(callable(guidance))
        self.assertEqual(guidance(body), {'maxReferenceImages': 14})
        self.assertEqual(guidance({**body, 'mode': 'gateway'}), {'maxReferenceImages': None})
        self.assertEqual(guidance({**body, 'imageModel': 'enterprise-endpoint'}), {'maxReferenceImages': None})
        with self.assertRaises(ValueError):
            guidance({**body, 'apiKey': 'never accepted'})

    def test_guidance_route_is_authenticated_bounded_and_does_not_change_registry(self):
        with TemporaryDirectory() as directory:
            models, settings, _ = registry(Path(directory))
            before = models.catalog()

            async def exercise():
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://agent') as client:
                    url = '/v1/models/connections/guidance'
                    self.assertEqual((await client.post(url, content=b'{bad')).status_code, 401)
                    headers = {'x-internal-token': settings.internal_token}
                    body = {'provider': 'volcengine', 'mode': 'direct', 'imageModel': 'doubao-seedream-4-5-251128'}
                    response = await client.post(url, json=body, headers=headers)
                    self.assertEqual(response.json(), {'maxReferenceImages': 14})
                    response = await client.post(url, json={**body, 'apiKey': KEY}, headers=headers)
                    self.assertEqual(response.status_code, 400)
                    self.assertNotIn(KEY, response.text)
                    self.assertEqual((await client.post(url, content=b' ' * (16 * 1024 + 1), headers=headers)).status_code, 400)

            with patch.object(main, '_runtime', SimpleNamespace(settings=settings, models=models)):
                asyncio.run(exercise())
            self.assertEqual(models.catalog(), before)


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

    def test_vision_registration_persists_the_limit_used_by_visual_inspection(self):
        models, settings, _ = self.registry
        result = models.register_connection(connection(vision=True, maxInputImages=2))
        snapshot = ModelRegistry(settings).resolve({'main': result['profiles']['main']}, ['vision'])
        profile = snapshot['profiles']['vision']
        assert profile['capabilities']['maxInputImages'] == 2
        check = run_model_check(ModelRegistry(settings), {'snapshot': snapshot, 'capability': 'vision', 'live': False, 'maxCalls': 0})
        assert check == {'status': 'succeeded', 'calls': 0, 'evidence': 'local_configuration'}
        inspection = VisualInspectionService(None, profile, snapshot['id'], persist=None, ensure_running=None)
        image = io.BytesIO()
        Image.new('RGB', (1, 1), 'white').save(image, 'PNG')
        block = {'type': 'image', 'base64': base64.b64encode(image.getvalue()).decode()}
        assert inspection.validate_inputs([block, block]) == [image.getvalue(), image.getvalue()]
        with self.assertRaises(VisualInspectionUnavailable):
            inspection.validate_inputs([block, block, block])

    def test_new_vision_registration_requires_a_valid_image_limit(self):
        models, _, _ = self.registry
        for fields in ({'vision': True}, {'vision': True, 'maxInputImages': 0}, {'vision': True, 'maxInputImages': 21},
                       {'vision': True, 'maxInputImages': True}, {'vision': True, 'maxInputImages': 1.5},
                       {'vision': False, 'maxInputImages': 2}, {'maxInputImages': 2}):
            with self.subTest(fields=fields), self.assertRaises(ModelConfigurationError):
                models.register_connection(connection(**fields))

    def test_saved_vision_profile_without_a_limit_stays_readable_and_fail_closed(self):
        _, settings, _ = self.registry
        storage = Path(settings.checkpoint_path).with_name('model-connections.local.json')
        storage.parent.mkdir()
        request = connection(vision=True, chatApiFlavor='chat_completions', gateway={})
        del request['imageModel']
        connection_id = 'local-' + '1' * 32
        storage.write_text(json.dumps({'schemaVersion': 1, 'registrations': [
            {'id': connection_id, 'request': request, 'imageCapabilities': None},
        ]}), encoding='utf-8')
        restarted = ModelRegistry(settings)
        snapshot = restarted.resolve({'main': connection_id + '-chat'}, ['vision'])
        assert 'maxInputImages' not in snapshot['profiles']['vision']['capabilities']
        inspection = VisualInspectionService(None, snapshot['profiles']['vision'], snapshot['id'], persist=None, ensure_running=None)
        with self.assertRaises(VisualInspectionUnavailable):
            inspection.validate_inputs([{'type': 'image', 'base64': 'Zm9v'}])
        assert restarted.validate_snapshot(snapshot) == snapshot

    def test_previous_short_credentials_cannot_enter_new_public_fields_before_or_after_restart(self):
        models, settings, _ = self.registry
        short_key = 'pK7'
        initial = models.register_connection(connection(apiKey=short_key))['catalog']
        for registry in (models, ModelRegistry(settings)):
            for index, fields in enumerate(({'label': 'Team pK7 label'}, {'chatModel': 'chat-pK7-endpoint'},
                    {'baseUrl': 'https://provider.invalid/%70%4B%37/model'},
                    {'mode': 'gateway', 'gateway': {'type': 'Route pK7', 'singleSubmission': True}})):
                with self.subTest(fields=fields):
                    with self.assertRaises(ModelConfigurationError) as caught:
                        registry.register_connection(connection(requestId=f'follow-up-{index}', **fields))
                    assert short_key not in str(caught.exception)
                    assert registry.catalog() == initial

    def test_new_short_credential_cannot_already_be_present_in_a_public_profile(self):
        models, _, _ = self.registry
        original = models.register_connection(connection(label='Earlier pK7 model'))['catalog']
        with self.assertRaises(ModelConfigurationError) as caught:
            models.register_connection(connection(requestId='register-2', apiKey='pK7'))
        assert 'pK7' not in str(caught.exception)
        assert models.catalog() == original

    def test_admin_profile_and_connection_ids_are_checked_for_new_short_credentials(self):
        _, settings, _ = self.registry
        admin_path = Path(settings.checkpoint_path).parent.parent / 'profiles.json'
        settings = replace(settings, model_profiles_path=str(admin_path), model_credentials={'ADMIN_MODEL_KEY': 'synthetic-admin-key'})
        short_key = 'pK7'
        for profile_id, connection_id in (('team-pK7-profile', 'primary'), ('editor', 'team-pK7-east')):
            with self.subTest(profile_id=profile_id, connection_id=connection_id):
                admin_path.write_text(json.dumps({'schemaVersion': 1, 'connections': [{
                    'id': connection_id, 'mode': 'direct', 'provider': 'openai',
                    'baseUrl': 'https://admin-provider.invalid/v1', 'credentialEnv': 'ADMIN_MODEL_KEY',
                }], 'profiles': [{
                    'id': profile_id, 'label': 'Editorial assistant', 'connectionId': connection_id,
                    'model': 'admin-chat', 'apiFlavor': 'chat_completions', 'capabilities': {'tools': True},
                }], 'defaults': {'main': profile_id}}), encoding='utf-8')
                models = ModelRegistry(settings)
                initial = models.catalog()
                with self.assertRaises(ModelConfigurationError) as caught:
                    models.register_connection(connection(apiKey=short_key))
                assert caught.exception.code == 'MODEL_CONNECTION_INVALID'
                assert short_key not in str(caught.exception)
                assert models.catalog() == initial
                assert not Path(settings.checkpoint_path).with_name('model-connections.local.json').exists()

    def test_generated_ids_can_coincidentally_contain_a_short_credential_substring(self):
        models, settings, _ = self.registry
        with patch('agent.models.uuid4', side_effect=[UUID('abc81111-1111-1111-1111-111111111111'),
                                                     UUID('22222222-2222-2222-2222-222222222222')]):
            first = models.register_connection(connection())
            second = models.register_connection(connection(requestId='second-register', apiKey='bc8'))
        assert 'bc8' in first['profiles']['main']
        assert second['profiles']['main'] != first['profiles']['main']
        assert ModelRegistry(settings).catalog() == second['catalog']

    def test_saved_compatible_endpoint_keeps_exact_revisions_and_snapshot(self):
        _, settings, _ = self.registry
        storage = Path(settings.checkpoint_path).with_name('model-connections.local.json')
        storage.parent.mkdir()
        records = []
        for index, url in enumerate(('http://127.1:8080/v1', 'http://0x7f000001:8080/v1', 'http://0177.1:8080/v1',
                                     'http://%31%32%37.1:8080/v1', 'https://e+xample.invalid/v1',
                                     'https://api.xn--158h.ws/v1', 'https://api.\N{ROCKET}.ws/v1'), start=1):
            request = connection(requestId=f'old-register-{index}', baseUrl=url, chatApiFlavor='chat_completions', gateway={})
            del request['imageModel']
            records.append({'id': 'local-' + f'{index:032x}', 'request': request, 'imageCapabilities': None})
        original = json.dumps({'schemaVersion': 1, 'registrations': records})
        storage.write_text(original, encoding='utf-8')

        restarted = ModelRegistry(settings)
        for record in records:
            connection_id = record['id']
            url = record['request']['baseUrl']
            expected = {'id': connection_id + '-chat', 'label': 'My connection', 'connectionId': connection_id,
                'connectionRevision': fingerprint({'id': connection_id, 'mode': 'direct', 'provider': 'openai', 'baseUrl': url, 'gateway': {}}),
                'provider': 'openai', 'mode': 'direct', 'baseUrl': url, 'gateway': {}, 'model': 'team-chat',
                'apiFlavor': 'chat_completions', 'capabilities': {'tools': 'supported', 'vision': 'unknown'},
                'capabilitySource': 'local_registration'}
            expected['revision'] = fingerprint(expected)
            bindings = {'main': expected['id'], 'vision': None, 'imageGenerate': None, 'imageEdit': None}
            old_snapshot = {'schemaVersion': 1, 'catalogRevision': 'f' * 64, 'bindingVersion': 2, 'bindings': bindings,
                'profiles': {'main': expected, 'vision': None, 'imageGenerate': None, 'imageEdit': None}, 'localOnly': False}
            old_snapshot['id'] = fingerprint(old_snapshot)
            assert restarted.validate_snapshot(old_snapshot) == old_snapshot
            assert restarted.resolve(bindings, ['main'])['profiles']['main'] == expected
            assert restarted.credential(connection_id, expected['connectionRevision']) == KEY
        assert storage.read_text(encoding='utf-8') == original

    def test_restore_does_not_open_invalid_numeric_scoped_or_punycode_hosts(self):
        _, settings, _ = self.registry
        storage = Path(settings.checkpoint_path).with_name('model-connections.local.json')
        storage.parent.mkdir()
        for url in ('https://300.0.0.1/v1', 'http://256.1/v1', 'http://foo..1/v1', 'http://[fe80::1%25eth0]/v1',
                    'https://xn--invalid-/v1', 'https://xn--a/v1', 'https://xn--/v1'):
            with self.subTest(url=url):
                request = connection(baseUrl=url, chatApiFlavor='chat_completions', gateway={})
                del request['imageModel']
                storage.write_text(json.dumps({'schemaVersion': 1, 'registrations': [
                    {'id': 'local-' + '1' * 32, 'request': request, 'imageCapabilities': None},
                ]}), encoding='utf-8')
                with self.assertRaises(ModelConfigurationError) as caught:
                    ModelRegistry(settings)
                assert KEY not in str(caught.exception)

    def test_endpoints_unreadable_by_the_public_api_never_enter_the_store(self):
        models, settings, _ = self.registry
        original = models.catalog()
        for index, url in enumerate(('https://300.0.0.1/v1', 'http://127.1:8080/v1', 'http://[fe80::1%25eth0]:8080/v1', 'https://provider.123/v1',
                                     'https://[::1]extra/v1', 'https://xn--invalid-/v1',
                                     'https://api.xn--158h.ws/v1', 'https://api.\N{ROCKET}.ws/v1')):
            with self.subTest(url=url):
                with self.assertRaises(ModelConfigurationError) as caught:
                    models.register_connection(connection(requestId=f'bad-endpoint-{index}', baseUrl=url))
                assert caught.exception.code == 'MODEL_CONNECTION_INVALID'
                assert models.catalog() == original
        assert ModelRegistry(settings).catalog() == original
        assert not Path(settings.checkpoint_path).with_name('model-connections.local.json').exists()

    def test_endpoint_and_unicode_boundaries_preserve_legal_registrations(self):
        models, settings, _ = self.registry
        labels = ('🧩' * 200, '🔌' * 100)
        result = models.register_connection(connection(label=labels[0], baseUrl='http://[::1]:8080/openai',
            mode='gateway', gateway={'type': labels[1], 'singleSubmission': True}))
        profile = next(p for p in result['catalog']['profiles'] if p['id'] == result['profiles']['main'])
        assert profile['label'] == labels[0]
        assert profile['gateway']['type'] == labels[1]
        assert profile['baseUrl'] == 'http://[::1]:8080/openai'
        assert ModelRegistry(settings).catalog() == result['catalog']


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

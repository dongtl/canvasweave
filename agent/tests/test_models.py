"""Model choices must not expose keys or drift after admission."""
import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agent.config import load_settings
from agent.models import ModelRegistry, ModelConfigurationError


def manifest():
    return {'schemaVersion': 1, 'connections': [
        {'id': 'primary', 'mode': 'direct', 'provider': 'openai', 'baseUrl': 'https://api.openai.com/v1', 'credentialEnv': 'TEST_MAIN_KEY'},
        {'id': 'pictures', 'mode': 'direct', 'provider': 'gemini', 'baseUrl': 'https://generativelanguage.googleapis.com', 'credentialEnv': 'TEST_IMAGE_KEY'},
    ], 'profiles': [
        {'id': 'chat', 'connectionId': 'primary', 'model': 'account-chat', 'apiFlavor': 'chat_completions',
         'capabilities': {'tools': True, 'vision': False}},
        {'id': 'vision', 'connectionId': 'pictures', 'model': 'account-vision', 'apiFlavor': 'gemini_generate_content',
         'capabilities': {'vision': True, 'maxInputImages': 4}},
        {'id': 'image', 'connectionId': 'pictures', 'model': 'account-image', 'apiFlavor': 'gemini_generate_content',
         'capabilities': {'generate': True, 'edit': True, 'references': True, 'maxReferenceImages': 4,
                          'supportedSizes': ['1024x1024']}},
    ], 'defaults': {'main': 'chat', 'vision': 'vision', 'imageGenerate': 'image', 'imageEdit': 'follow_image_generate'}}


class ModelsTests(unittest.TestCase):
    def registry(self, data=None, env=None):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / 'profiles.json').write_text(json.dumps(data or manifest()), encoding='utf-8')
        (root / '.env').write_text('MODEL_PROFILES_FILE=profiles.json\nTEST_MAIN_KEY=file-main\nTEST_IMAGE_KEY=file-images\n', encoding='utf-8')
        with patch.dict(os.environ, env or {}, clear=True):
            settings = load_settings(root)
        return ModelRegistry(settings), settings, root

    def test_resolved_purposes_keep_separate_keys_out_of_catalog_and_snapshot(self):
        registry, settings, _ = self.registry()
        snapshot = registry.resolve(required=['main', 'vision', 'imageGenerate'])
        self.assertEqual(snapshot['profiles']['main']['model'], 'account-chat')
        self.assertEqual(snapshot['profiles']['imageEdit']['id'], 'image')
        self.assertEqual(registry.credential('primary', snapshot['profiles']['main']['connectionRevision']), 'file-main')
        self.assertEqual(registry.credential('pictures', snapshot['profiles']['vision']['connectionRevision']), 'file-images')
        public = json.dumps([registry.catalog(), snapshot]) + repr(settings)
        for key in ('file-main', 'file-images', 'TEST_MAIN_KEY', 'TEST_IMAGE_KEY'):
            self.assertNotIn(key, public)
        self.assertIn('file-main', settings.log_secrets)

    def test_all_public_projection_fields_reject_loaded_model_and_internal_secrets(self):
        for field in ('manager', 'connection', 'gateway', 'internal'):
            data = manifest()
            env = {}
            if field == 'manager': env['MODEL_MANAGER_URL'] = 'https://manager.invalid/file-main'
            if field == 'internal':
                env.update(INTERNAL_TOKEN='synthetic-internal-secret', MODEL_MANAGER_URL='https://manager.invalid/synthetic-internal-secret')
            if field == 'connection':
                data['connections'][0]['id'] = 'file-main'
                data['profiles'][0]['connectionId'] = 'file-main'
            if field == 'gateway':
                data['connections'][0].update(mode='gateway', gateway={'type':'file-main','version':'test','singleSubmission':False})
            with self.subTest(field=field), self.assertRaises(ModelConfigurationError) as caught:
                self.registry(data, env)
            self.assertNotIn('file-main', str(caught.exception))
            self.assertNotIn('synthetic-internal-secret', str(caught.exception))

    def test_model_env_fields_are_whitelisted_and_process_values_win(self):
        registry, settings, root = self.registry()
        (root / 'models.env').write_text('TEST_MAIN_KEY=models-main\nINTERNAL_TOKEN=forbidden\nBUSINESS_API_URL=https://wrong.example\n', encoding='utf-8')
        with patch.dict(os.environ, {'MODELS_ENV_FILE': str(root / 'models.env'), 'TEST_MAIN_KEY': 'process-main'}, clear=True):
            settings = load_settings(root)
        registry = ModelRegistry(settings)
        p = registry.resolve(required=['main'])['profiles']['main']
        self.assertEqual(registry.credential('primary', p['connectionRevision']), 'process-main')
        self.assertEqual(settings.internal_token, 'media-workflow-local')
        self.assertEqual(settings.business_url, 'http://127.0.0.1:8000')

    def test_missing_optional_credentials_do_not_block_main_or_local_work(self):
        registry, _, _ = self.registry(env={'TEST_IMAGE_KEY': ''})
        self.assertIsNotNone(registry.resolve(required=['main'])['profiles']['main'])
        with self.assertRaises(ModelConfigurationError):
            registry.resolve(required=['imageGenerate'])
        self.assertTrue(registry.resolve(required=[])['schemaVersion'] == 1)

    def test_cannot_follow_a_text_only_main_for_visual_inspection(self):
        registry, _, _ = self.registry()
        with self.assertRaises(ModelConfigurationError):
            registry.resolve({'main': 'chat', 'vision': 'follow_main'}, ['vision'])

    def test_changed_connection_or_forged_snapshot_is_rejected(self):
        registry, _, _ = self.registry()
        snapshot = registry.resolve(required=['main'])
        data = manifest()
        data['connections'][0]['baseUrl'] = 'https://other.example/v1'
        changed, _, _ = self.registry(data)
        self.assertNotEqual(registry.catalog()['revision'], changed.catalog()['revision'])
        with self.assertRaises(ModelConfigurationError):
            changed.validate_snapshot(snapshot)
        forged = copy.deepcopy(snapshot)
        forged['profiles']['main']['baseUrl'] = 'https://attacker.example/v1'
        with self.assertRaises(ModelConfigurationError):
            registry.validate_snapshot(forged)

    def test_browser_binding_cannot_supply_address_key_or_secret_reference(self):
        registry, _, _ = self.registry()
        for invalid in ({'main': {'credentialEnv': 'INTERNAL_TOKEN'}}, {'main': 'missing'}, {'apiKey': 'unsafe'}):
            with self.subTest(invalid=invalid), self.assertRaises(ModelConfigurationError):
                registry.resolve(invalid, ['main'])

    def test_legacy_unknown_enterprise_endpoint_uses_unchanged_ark_path(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'VOLCENGINE_API_KEY': 'legacy-fixture',
                    'DEMO_TEXT_MODEL': 'ep-company-chat', 'IMAGE_MODEL': 'ep-company-image'}, clear=True):
            registry = ModelRegistry(load_settings(Path(tmp)))
        snapshot = registry.resolve(required=['main', 'imageEdit'])
        self.assertEqual(snapshot['profiles']['imageEdit']['apiFlavor'], 'ark_images')
        self.assertEqual(snapshot['profiles']['imageEdit']['model'], 'ep-company-image')
        self.assertEqual(snapshot['profiles']['main']['capabilitySource'], 'legacy_configuration')
        self.assertNotIn('maxReferenceImages', snapshot['profiles']['imageEdit']['capabilities'])

    def test_unknown_or_unsupported_capability_is_not_inferred_from_model_brand(self):
        data = manifest()
        data['profiles'][0]['capabilities'] = {}
        registry, _, _ = self.registry(data)
        with self.assertRaises(ModelConfigurationError):
            registry.resolve(required=['main'])

    def test_model_routes_require_internal_token_and_never_return_keys(self):
        from fastapi.testclient import TestClient
        from types import SimpleNamespace
        from agent import main
        registry, settings, _ = self.registry()
        with patch.object(main, '_runtime', SimpleNamespace(settings=settings, models=registry)):
            client = TestClient(main.app)
            self.assertEqual(client.get('/v1/models').status_code, 401)
            response = client.get('/v1/models', headers={'X-Internal-Token': settings.internal_token})
            self.assertEqual(response.status_code, 200)
            self.assertNotIn('file-main', response.text)
            response = client.post('/v1/models/resolve', headers={'X-Internal-Token': settings.internal_token},
                                   json={'required': ['main']})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['profiles']['main']['model'], 'account-chat')

    def test_required_purpose_checks_api_form_even_if_admin_declares_wrong_capability(self):
        data = manifest()
        data['profiles'][0]['apiFlavor'] = 'openai_images'
        registry, _, _ = self.registry(data)
        with self.assertRaises(ModelConfigurationError):
            registry.resolve(required=['main'])

    def test_accidentally_pasted_credential_cannot_become_a_public_model_name(self):
        data = manifest()
        data['profiles'][0]['model'] = 'file-main'
        with self.assertRaises(ModelConfigurationError) as caught:
            self.registry(data)
        self.assertNotIn('file-main', str(caught.exception))


if __name__ == '__main__':
    unittest.main()

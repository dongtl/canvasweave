import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from agent.config import load_settings


class ConfigTests(unittest.TestCase):
    def test_defaults_skip_legacy_environment_files(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            (root / '.env.local').write_text('VOLCENGINE_API_KEY=previous-key\n', encoding='utf-8')
            settings = load_settings(root)
            self.assertEqual(Path(settings.checkpoint_path), root / 'data' / 'checkpoints.sqlite')
            self.assertEqual(settings.internal_token, 'media-workflow-local')
            self.assertEqual(settings.model_key, '')

    def test_reads_current_model_settings_with_process_overrides(self):
        env = {'APP_ENV': 'test', 'VOLCENGINE_API_KEY': 'override', 'INTERNAL_TOKEN': 'test-token'}
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, env, clear=True):
            root = Path(tmp)
            (root / '.env').write_text('VOLCENGINE_API_KEY=file-key\nIMAGE_MODEL=test-image\n', encoding='utf-8')
            settings = load_settings(root)
            self.assertEqual(settings.model_key, 'override')
            self.assertEqual(settings.image_model, 'test-image')
            self.assertEqual(settings.internal_token, 'test-token')
            self.assertNotIn('override', repr(settings))

    def test_external_config_resolves_data_against_service_root(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            file = Path(tmp) / 'config.env'
            file.write_text('AGENT_CHECKPOINT_PATH=records/checkpoints.sqlite\n', encoding='utf-8')
            os.environ['PLATFORM_ENV_FILE'] = str(file)
            agent_root = Path(__file__).resolve().parents[1]
            self.assertEqual(load_settings().checkpoint_path, str(agent_root / 'records' / 'checkpoints.sqlite'))

    def test_model_env_file_cannot_override_internal_settings(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            file = root / 'models.env'
            file.write_text('VOLCENGINE_API_KEY=fixture-key\nINTERNAL_TOKEN=ignored\n', encoding='utf-8')
            os.environ['MODELS_ENV_FILE'] = str(file)
            settings = load_settings(root)
            self.assertEqual(settings.model_key, 'fixture-key')
            self.assertEqual(settings.internal_token, 'media-workflow-local')


if __name__ == '__main__':
    unittest.main()

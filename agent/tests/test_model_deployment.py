"""Static deployment invariants; does not claim Docker runtime validation."""
import json
from pathlib import Path
import unittest
import yaml

ROOT=Path(__file__).resolve().parents[2]
class ModelDeploymentTests(unittest.TestCase):
    def test_legacy_compose_values_are_optional_passthroughs_not_empty_overrides(self):
        values=yaml.safe_load((ROOT/'api/deploy/compose.yaml').read_text(encoding='utf-8'))['services']['agent']['environment']
        for key in ('VOLCENGINE_API_KEY','ARK_API_KEY','DEMO_TEXT_MODEL','IMAGE_MODEL','ARK_BASE_URL'):
            with self.subTest(key=key):
                self.assertIn(key,values)
                self.assertIsNone(values[key])
        self.assertEqual(values['MODELS_ENV_FILE'],'/app/models.env')

    def test_gateway_upstream_timeout_covers_the_image_adapter_deadline(self):
        config=json.loads((ROOT/'api/deploy/bifrost.example.json').read_text(encoding='utf-8'))
        self.assertGreaterEqual(config['providers']['openai']['network_config']['default_request_timeout_in_seconds'],480)

if __name__=='__main__':unittest.main()

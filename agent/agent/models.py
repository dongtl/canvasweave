"""Trusted model configuration; public choices never contain credentials."""
from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import re

from .config import _http_url
from .image_model import image_constraints

PURPOSES = ('main', 'vision', 'imageGenerate', 'imageEdit')
REQUIRED_CAPABILITY = {'main': 'tools', 'vision': 'vision', 'imageGenerate': 'generate', 'imageEdit': 'edit'}
PURPOSE_FLAVORS = {'main': {'chat_completions', 'responses', 'gemini_generate_content'},
                  'vision': {'chat_completions', 'responses', 'gemini_generate_content'},
                  'imageGenerate': {'ark_images', 'openai_images', 'gemini_generate_content', 'gemini_interactions'},
                  'imageEdit': {'ark_images', 'openai_images', 'gemini_generate_content', 'gemini_interactions'}}
FLAGS = {'tools', 'vision', 'generate', 'edit', 'references', 'mask', 'structuredOutput'}
LIMITS = {'maxReferenceImages', 'maxInputImages', 'maxImageBytes', 'maxPixels',
          'contextWindowTokens', 'maxInputTokens', 'maxOutputTokens'}
FLAVORS = {'chat_completions', 'responses', 'ark_images', 'openai_images', 'gemini_generate_content', 'gemini_interactions'}


class ModelConfigurationError(ValueError):
    def __init__(self, message='Model configuration is invalid', *, code='MODEL_CONFIG_INVALID', purpose=None):
        self.code, self.purpose, self.submission = code, purpose, 'not_sent'
        super().__init__(message)


def fingerprint(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def _identifier(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value) is not None


def _capabilities(value):
    if not isinstance(value, dict) or set(value) - FLAGS - LIMITS - {'supportedSizes'}:
        raise ModelConfigurationError('Model capability declaration is invalid')
    result = {}
    for key, item in value.items():
        if key in FLAGS:
            if type(item) is bool:
                item = 'supported' if item else 'unsupported'
            if not isinstance(item, str) or item not in ('supported', 'unsupported', 'unknown'):
                raise ModelConfigurationError('Model capability state is invalid')
        elif key in LIMITS:
            if type(item) is not int or not 1 <= item <= 1_000_000_000:
                raise ModelConfigurationError('Model capability limit must be a positive integer')
        elif (not isinstance(item, list) or not item or len(item) > 100
              or any(not isinstance(size, str) or not re.fullmatch(r'(?:[1-9]\d{0,4}x[1-9]\d{0,4}|1K|1\.5K|2K|3K|4K|auto)', size) for size in item)):
            raise ModelConfigurationError('Model image sizes are invalid')
        result[key] = deepcopy(item)
    return result


class ModelRegistry:
    def __init__(self, settings):
        self._connections, self._profiles, self._credentials = {}, {}, {}
        self.manager_url = settings.model_manager_url
        self.context_profiles_path = settings.model_context_profiles_path
        self.legacy = not settings.model_profiles_path
        try:
            if self.legacy:
                data = self._legacy(settings)
            else:
                file = Path(settings.model_profiles_path)
                if file.stat().st_size > 1024 * 1024:
                    raise ModelConfigurationError()
                data = json.loads(file.read_text(encoding='utf-8-sig'))
            self._load(data, settings)
        except ModelConfigurationError:
            raise
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            raise ModelConfigurationError('Model profiles file is missing or invalid') from None
        self.revision = fingerprint({'connections': self._connections, 'profiles': self._profiles, 'defaults': self.defaults})
        self._secrets = tuple(set(value for value in (*self._credentials.values(),
            *getattr(settings, 'log_secrets', ()), getattr(settings, 'internal_token', '')) if value))
        def strings(value):
            if isinstance(value, str): yield value
            elif isinstance(value, dict):
                for key, item in value.items():
                    yield str(key)
                    yield from strings(item)
            elif isinstance(value, (list, tuple)):
                for item in value: yield from strings(item)
        public_strings = list(strings(self.catalog()))
        if any(secret and any(secret == value or len(secret) >= 8 and secret in value for value in public_strings)
               for secret in self._secrets):
            raise ModelConfigurationError('A credential was entered in a public model field; correct the local configuration')

    @staticmethod
    def _legacy(settings):
        limits = image_constraints(settings.image_model) or {}
        caps = {key: limits[key] for key in ('maxReferenceImages', 'supportedSizes') if key in limits}
        return {'schemaVersion': 1, 'connections': [{'id': 'legacy-ark', 'mode': 'direct', 'provider': 'volcengine',
                'baseUrl': settings.ark_base_url, 'credentialEnv': 'VOLCENGINE_API_KEY'}], 'profiles': [
            {'id': 'legacy-main', 'connectionId': 'legacy-ark', 'model': settings.text_model,
             'apiFlavor': 'chat_completions', 'capabilities': {'tools': True, 'vision': True}},
            {'id': 'legacy-image', 'connectionId': 'legacy-ark', 'model': settings.image_model,
             'apiFlavor': 'ark_images', 'capabilities': {'generate': True, 'edit': True, 'references': True, **caps}}],
            'defaults': {'main': 'legacy-main', 'vision': 'follow_main', 'imageGenerate': 'legacy-image',
                         'imageEdit': 'follow_image_generate'}}

    def _load(self, data, settings):
        if (not isinstance(data, dict) or data.get('schemaVersion') != 1
                or set(data) - {'schemaVersion', 'connections', 'profiles', 'defaults'}
                or not isinstance(data.get('connections'), list) or not isinstance(data.get('profiles'), list)
                or len(data['connections']) > 100 or len(data['profiles']) > 300):
            raise ModelConfigurationError()
        for item in data['connections']:
            if (not isinstance(item, dict) or set(item) - {'id', 'mode', 'provider', 'baseUrl', 'credentialEnv', 'gateway'}
                    or not _identifier(item.get('id')) or item['id'] in self._connections
                    or item.get('mode') not in {'direct', 'gateway'}
                    or item.get('provider') not in {'volcengine', 'openai', 'gemini', 'openai_compatible'}):
                raise ModelConfigurationError('Model connection declaration is invalid')
            try:
                base = _http_url(item['baseUrl'], 'Model connection URL')
            except (ValueError, KeyError):
                raise ModelConfigurationError('Model connection URL must not contain credentials or query parameters') from None
            env_name = item.get('credentialEnv')
            if not isinstance(env_name, str) or not re.fullmatch(r'[A-Z][A-Z0-9_]{0,127}', env_name):
                raise ModelConfigurationError('Credential reference is invalid')
            connection = {key: item[key] for key in ('id', 'mode', 'provider')}
            connection['baseUrl'] = base
            gateway = item.get('gateway', {})
            if (not isinstance(gateway, dict) or set(gateway) - {'type', 'version', 'singleSubmission'}
                    or any(not isinstance(gateway.get(k, ''), str) or len(gateway.get(k, '')) > 100 for k in ('type', 'version'))
                    or ('singleSubmission' in gateway and type(gateway['singleSubmission']) is not bool)):
                raise ModelConfigurationError('Gateway declaration is invalid')
            connection['gateway'] = gateway
            connection['revision'] = fingerprint({**connection, 'credentialEnv': env_name})
            self._connections[item['id']] = connection
            self._credentials[item['id']] = settings.model_key if self.legacy else settings.model_credentials.get(env_name, '')
        for item in data['profiles']:
            if (not isinstance(item, dict) or set(item) - {'id', 'connectionId', 'model', 'apiFlavor', 'capabilities', 'label'}
                    or not _identifier(item.get('id')) or item['id'] in self._profiles
                    or item.get('connectionId') not in self._connections
                    or not isinstance(item.get('model'), str) or not 1 <= len(item['model']) <= 200
                    or any(char.isspace() or ord(char) < 32 for char in item['model'])
                    or item.get('apiFlavor') not in FLAVORS
                    or not isinstance(item.get('label', ''), str) or len(item.get('label', '')) > 200):
                raise ModelConfigurationError('Model profile declaration is invalid')
            connection = self._connections[item['connectionId']]
            profile = {'id': item['id'], 'label': item.get('label') or item['id'], 'connectionId': item['connectionId'],
                       'connectionRevision': connection['revision'], 'provider': connection['provider'], 'mode': connection['mode'],
                       'baseUrl': connection['baseUrl'], 'gateway': deepcopy(connection['gateway']), 'model': item['model'],
                       'apiFlavor': item['apiFlavor'], 'capabilities': _capabilities(item.get('capabilities', {})),
                       'capabilitySource': 'legacy_configuration' if self.legacy else 'administrator'}
            profile['revision'] = fingerprint(profile)
            self._profiles[item['id']] = profile
        self.defaults = self._bindings(data.get('defaults', {}), {})

    def _bindings(self, selected, defaults=None):
        if not isinstance(selected, dict) or set(selected) - set(PURPOSES):
            raise ModelConfigurationError('Only registered model purpose selections are accepted')
        merged = {**(self.defaults if defaults is None else defaults), **selected}
        for purpose in PURPOSES:
            value = merged.get(purpose)
            if value is not None and (not isinstance(value, str) or
                    (value not in self._profiles and not (purpose == 'vision' and value == 'follow_main')
                     and not (purpose == 'imageEdit' and value == 'follow_image_generate'))):
                raise ModelConfigurationError('The selected model profile is no longer registered', code='MODEL_SELECTION_INVALID', purpose=purpose)
            merged[purpose] = value
        return merged

    def catalog(self):
        profiles = [{**deepcopy(p), 'available': bool(self._credentials[p['connectionId']])} for p in self._profiles.values()]
        return {'schemaVersion': 1, 'revision': self.revision, 'profiles': profiles, 'defaults': deepcopy(self.defaults),
                'managerUrl': self.manager_url or None, 'legacy': self.legacy}

    def resolve(self, bindings=None, required=None, expected_revision=None, binding_version=0):
        if type(binding_version) is not int or binding_version < 0:
            raise ModelConfigurationError('Invalid model selection version')
        if expected_revision is not None and expected_revision != self.revision:
            raise ModelConfigurationError('Model catalogue changed; reload the selection', code='MODEL_CATALOG_CHANGED')
        required = required or []
        if not isinstance(required, list) or any(p not in PURPOSES for p in required):
            raise ModelConfigurationError('Invalid required model purpose')
        selected = self._bindings(bindings or {})
        ids = dict(selected)
        if ids['vision'] == 'follow_main':
            ids['vision'] = ids['main']
        if ids['imageEdit'] == 'follow_image_generate':
            ids['imageEdit'] = ids['imageGenerate']
        profiles = {purpose: deepcopy(self._profiles.get(ids[purpose])) for purpose in PURPOSES}
        for purpose in required:
            profile = profiles[purpose]
            if not profile or not self._credentials[profile['connectionId']]:
                raise ModelConfigurationError('Configure credentials for the required model purpose', code='MODEL_UNAVAILABLE', purpose=purpose)
            if profile['capabilities'].get(REQUIRED_CAPABILITY[purpose]) != 'supported' or profile['apiFlavor'] not in PURPOSE_FLAVORS[purpose]:
                raise ModelConfigurationError('The selected profile does not declare the required capability', code='MODEL_CAPABILITY_UNAVAILABLE', purpose=purpose)
            if purpose.startswith('image') and profile['mode'] == 'gateway' and profile['gateway'].get('singleSubmission') is not True:
                raise ModelConfigurationError('Image gateway must use a verified single-submission route', code='MODEL_GATEWAY_UNVERIFIED', purpose=purpose)
        snapshot = {'schemaVersion': 1, 'catalogRevision': self.revision, 'bindingVersion': binding_version, 'bindings': selected, 'profiles': profiles, 'localOnly': False}
        snapshot['id'] = fingerprint(snapshot)
        return snapshot

    def validate_snapshot(self, snapshot):
        if (not isinstance(snapshot, dict) or snapshot.get('schemaVersion') != 1
                or snapshot.get('id') != fingerprint({k: v for k, v in snapshot.items() if k != 'id'})):
            raise ModelConfigurationError('Captured model selection is invalid', code='MODEL_SNAPSHOT_INVALID')
        if snapshot.get('localOnly'):
            return deepcopy(snapshot)
        profiles = snapshot.get('profiles')
        if not isinstance(profiles, dict) or set(profiles) != set(PURPOSES):
            raise ModelConfigurationError('Captured model purposes are invalid', code='MODEL_SNAPSHOT_INVALID')
        for purpose, profile in profiles.items():
            if profile is not None and (not isinstance(profile, dict) or self._profiles.get(profile.get('id')) != profile):
                raise ModelConfigurationError('The original model connection changed; submit a new task explicitly', code='MODEL_CONNECTION_CHANGED', purpose=purpose)
        return deepcopy(snapshot)

    def credential(self, connection_id, revision):
        connection = self._connections.get(connection_id)
        if not connection or connection['revision'] != revision:
            raise ModelConfigurationError('The original model connection changed', code='MODEL_CONNECTION_CHANGED')
        value = self._credentials[connection_id]
        if not value:
            raise ModelConfigurationError('Model credentials are not configured', code='MODEL_UNAVAILABLE')
        return value

    def redact(self, text):
        for secret in self._secrets:
            if secret:
                text = text.replace(secret, '[REDACTED]')
        return text

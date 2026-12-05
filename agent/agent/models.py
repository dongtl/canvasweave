"""Trusted model configuration; public choices never contain credentials."""
from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import re
from threading import RLock
from uuid import uuid4

from .config import _http_url
from .image_model import image_constraints
from .model_connections import (CHAT_FLAVORS, IMAGE_FLAVORS, MAX_LOCAL_CONNECTIONS, PROVIDER_FLAVORS,
                                LocalModelConnectionStore, contains_credential, normalize_connection_request,
                                public_model_fields, registered_image_capabilities)

PURPOSES = ('main', 'vision', 'imageGenerate', 'imageEdit')
REQUIRED_CAPABILITY = {'main': 'tools', 'vision': 'vision', 'imageGenerate': 'generate', 'imageEdit': 'edit'}
PURPOSE_FLAVORS = {'main': CHAT_FLAVORS, 'vision': CHAT_FLAVORS, 'imageGenerate': IMAGE_FLAVORS, 'imageEdit': IMAGE_FLAVORS}
FLAGS = {'tools', 'vision', 'generate', 'edit', 'references', 'mask', 'structuredOutput'}
LIMITS = {'maxReferenceImages', 'maxInputImages', 'maxImageBytes', 'maxPixels',
          'contextWindowTokens', 'maxInputTokens', 'maxOutputTokens'}
FLAVORS = CHAT_FLAVORS | IMAGE_FLAVORS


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
        self._lock = RLock()
        self._registrations = {}
        self._registration_store = LocalModelConnectionStore(settings.checkpoint_path)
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
        self._secrets = self._secret_values((*self._credentials.values(), *getattr(settings, 'log_secrets', ()),
                                             getattr(settings, 'internal_token', '')))
        self._refresh_revision()
        self._assert_public_credentials(self.catalog(), self._secrets, code='MODEL_CONFIG_INVALID')
        try:
            for entry in self._registration_store.read():
                request = normalize_connection_request(entry['request'], restoring=True)
                if request != entry['request'] or request['requestId'] in self._registrations:
                    raise ValueError('Invalid saved registration')
                connection, profiles, _ = self._local_registration(entry)
                secrets = self._secret_values((*self._secrets, request['apiKey']))
                self._check_new_public_fields(request, connection, profiles, secrets)
                self._install_registration(entry, connection, profiles, secrets)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
            raise ModelConfigurationError('Local model connection storage is missing or invalid') from None

    @staticmethod
    def _secret_values(values):
        return tuple(sorted({value for value in values if value}, key=lambda value: (-len(value), value)))

    @staticmethod
    def _assert_public_credentials(value, secrets, *, code='MODEL_CONNECTION_INVALID', strict=False):
        if contains_credential(value, secrets, strict=strict):
            raise ModelConfigurationError('A credential was entered in a public model field; correct the local configuration',
                                          code=code)

    def _refresh_revision(self):
        self.revision = fingerprint({'connections': self._connections, 'profiles': self._profiles, 'defaults': self.defaults})

    def _check_new_public_fields(self, request, connection, profiles, secrets):
        self._assert_public_credentials(public_model_fields(request), secrets, strict=True)
        self._assert_public_credentials([connection, profiles], secrets)
        catalog = self.catalog()
        added_secret = (request['apiKey'],)
        self._assert_public_credentials([catalog['managerUrl'], *map(public_model_fields, catalog['profiles'])],
                                        added_secret, strict=True)
        self._assert_public_credentials(catalog, added_secret)

    @staticmethod
    def _local_profile_ids(entry):
        return {purpose: entry['id'] + suffix for purpose, model, suffix in (
            ('main', 'chatModel', '-chat'), ('imageGenerate', 'imageModel', '-image'),
        ) if model in entry['request']}

    def _local_registration(self, entry):
        connection_id, request = entry['id'], entry['request']
        if (not isinstance(entry, dict) or set(entry) != {'id', 'request', 'imageCapabilities'}
                or not isinstance(connection_id, str) or not re.fullmatch(r'local-[a-f0-9]{32}', connection_id)
                or connection_id in self._connections):
            raise ValueError('Invalid saved connection')
        conn = {'id': connection_id, **{key: request[key] for key in ('mode', 'provider', 'baseUrl', 'gateway')}}
        conn['revision'] = fingerprint(conn)
        profiles, picked = {}, self._local_profile_ids(entry)
        chat_capabilities = {'tools': True, 'vision': request.get('vision', 'unknown')}
        if 'maxInputImages' in request:
            chat_capabilities['maxInputImages'] = request['maxInputImages']
        for purpose, model, flavor, capabilities in (
            ('main', 'chatModel', 'chatApiFlavor', chat_capabilities),
            ('imageGenerate', 'imageModel', 'imageApiFlavor', entry['imageCapabilities']),
        ):
            if purpose not in picked:
                continue
            profile_id = picked[purpose]
            if profile_id in self._profiles:
                raise ValueError('Invalid saved profile')
            profiles[profile_id] = self._profile({'id': profile_id, 'label': request['label'], 'model': request[model],
                'apiFlavor': request[flavor], 'capabilities': capabilities}, conn, 'local_registration')
        if len(self._profiles) + len(profiles) > 300:
            raise ValueError('Model catalogue is full')
        return conn, profiles, picked

    def _install_registration(self, entry, connection, profiles, secrets):
        request = entry['request']
        self._secrets = secrets
        self._credentials[connection['id']] = request['apiKey']
        self._connections[connection['id']] = connection
        self._profiles.update(profiles)
        self._registrations[request['requestId']] = entry
        self._refresh_revision()

    def register_connection(self, body):
        try:
            request = normalize_connection_request(body)
        except (ValueError, TypeError, UnicodeError):
            raise ModelConfigurationError('Model connection details are invalid', code='MODEL_CONNECTION_INVALID') from None
        with self._lock:
            previous = self._registrations.get(request['requestId'])
            if previous:
                if request != previous['request']:
                    raise ModelConfigurationError('This registration ID was used for different details',
                                                  code='MODEL_CONNECTION_CONFLICT')
                return {'catalog': self.catalog(), 'profiles': self._local_profile_ids(previous)}
            if len(self._registrations) >= MAX_LOCAL_CONNECTIONS:
                raise ModelConfigurationError('The local connection limit has been reached', code='MODEL_CONNECTION_INVALID')
            if request.get('vision') is True and 'maxInputImages' not in request:
                raise ModelConfigurationError('Declare the visual input limit for this connection', code='MODEL_CONNECTION_INVALID')
            if 'imageModel' in request and request['mode'] == 'gateway' and request['gateway'].get('singleSubmission') is not True:
                raise ModelConfigurationError('Image gateway must use a verified single-submission route',
                                              code='MODEL_GATEWAY_UNVERIFIED')
            try:
                caps = registered_image_capabilities(request) if 'imageModel' in request else None
                entry = {'id': 'local-' + uuid4().hex, 'request': request, 'imageCapabilities': caps}
                conn, profiles, picked = self._local_registration(entry)
            except ValueError:
                raise ModelConfigurationError('Model connection details are invalid', code='MODEL_CONNECTION_INVALID') from None
            secrets = self._secret_values((*self._secrets, request['apiKey']))
            self._check_new_public_fields(request, conn, profiles, secrets)
            try:
                self._registration_store.write([*self._registrations.values(), entry])
            except (OSError, ValueError):
                raise ModelConfigurationError('Local model connection could not be saved',
                                              code='MODEL_CONNECTION_STORE_UNAVAILABLE') from None
            self._install_registration(entry, conn, profiles, secrets)
            return {'catalog': self.catalog(), 'profiles': picked}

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
                    or item.get('provider') not in PROVIDER_FLAVORS):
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
            self._profiles[item['id']] = self._profile(item, connection, 'legacy_configuration' if self.legacy else 'administrator')
        self.defaults = self._bindings(data.get('defaults', {}), {})

    @staticmethod
    def _profile(item, connection, source):
        profile = {'id': item['id'], 'label': item.get('label') or item['id'], 'connectionId': connection['id'],
                   'connectionRevision': connection['revision'], 'provider': connection['provider'], 'mode': connection['mode'],
                   'baseUrl': connection['baseUrl'], 'gateway': deepcopy(connection['gateway']), 'model': item['model'],
                   'apiFlavor': item['apiFlavor'], 'capabilities': _capabilities(item.get('capabilities', {})),
                   'capabilitySource': source}
        profile['revision'] = fingerprint(profile)
        return profile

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
        with self._lock:
            profiles = [{**deepcopy(p), 'available': bool(self._credentials[p['connectionId']])} for p in self._profiles.values()]
            return {'schemaVersion': 1, 'revision': self.revision, 'profiles': profiles, 'defaults': deepcopy(self.defaults),
                    'managerUrl': self.manager_url or None, 'legacy': self.legacy}

    def resolve(self, bindings=None, required=None, expected_revision=None, binding_version=0):
        with self._lock:
            return self._resolve(bindings, required, expected_revision, binding_version)

    def _resolve(self, bindings, required, expected_revision, binding_version):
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

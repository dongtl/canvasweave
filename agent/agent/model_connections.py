"""Validation and private, atomic persistence for locally registered models."""
from __future__ import annotations

from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from urllib.parse import unquote, urlsplit

import idna

from .config import _http_url
from .image_model import image_constraints


CHAT_FLAVORS = {'chat_completions', 'responses', 'gemini_generate_content'}
IMAGE_FLAVORS = {'ark_images', 'openai_images', 'gemini_generate_content', 'gemini_interactions'}
PROVIDER_FLAVORS = {
    'volcengine': (('chat_completions',), ('ark_images',)),
    'openai': (('chat_completions', 'responses'), ('openai_images',)),
    'openai_compatible': (('chat_completions', 'responses'), ('openai_images',)),
    'gemini': (('gemini_generate_content',), ('gemini_generate_content', 'gemini_interactions')),
}
REQUEST_FIELDS = {'requestId', 'label', 'provider', 'mode', 'baseUrl', 'apiKey', 'chatModel', 'imageModel',
                  'chatApiFlavor', 'imageApiFlavor', 'vision', 'imageReferences', 'imageEdit',
                  'maxInputImages', 'maxReferenceImages', 'gateway'}
GATEWAY_FIELDS = {'type', 'version', 'singleSubmission'}
MAX_LOCAL_CONNECTIONS = 100


def connection_guidance(value):
    """Read local registration limits; never require credentials or call a provider."""
    if not isinstance(value, dict) or set(value) - {'provider', 'mode', 'imageModel', 'imageApiFlavor'}:
        raise ValueError('Invalid guidance fields')
    provider, mode = value.get('provider'), value.get('mode')
    if not isinstance(provider, str) or not isinstance(mode, str) or provider not in PROVIDER_FLAVORS or mode not in {'direct', 'gateway'}:
        raise ValueError('Invalid connection type')
    model = _text(value.get('imageModel'), 200, no_space=True)
    formats = PROVIDER_FLAVORS[provider][1]
    flavor = value.get('imageApiFlavor', formats[0])
    if not isinstance(flavor, str) or flavor not in (formats if mode == 'direct' else IMAGE_FLAVORS):
        raise ValueError('Invalid image API format')
    limits = image_constraints(model) if mode == 'direct' and flavor == 'ark_images' else None
    return {'maxReferenceImages': limits['maxReferenceImages'] if limits else None}
MAX_STORE_BYTES = 1024 * 1024
FORBIDDEN_HOST_CHAR = re.compile(r'[\x00-\x20\x7f#%/:<>?@\[\\\]\^|]')


def _text(value, maximum, *, no_space=False):
    if (not isinstance(value, str) or not 1 <= len(value) <= maximum or value != value.strip()
            or any(ord(char) < 32 or ord(char) in (127, 0xfeff) or 0xd800 <= ord(char) <= 0xdfff
                   or no_space and char.isspace() for char in value)):
        raise ValueError('Invalid registration field')
    return value


def _saved_ipv4_is_public(labels):
    if len(labels) > 4 or not all(labels):
        return False
    numbers = []
    for label in labels:
        if label.lower().startswith('0x'):
            digits, radix, pattern = label[2:] or '0', 16, r'[0-9a-fA-F]+'
        elif len(label) > 1 and label.startswith('0'):
            digits, radix, pattern = label[1:], 8, r'[0-7]+'
        else:
            digits, radix, pattern = label, 10, r'[0-9]+'
        if not re.fullmatch(pattern, digits):
            return False
        numbers.append(int(digits, radix))
    # Browsers let the last component fill the remaining bytes (127.1 is 127.0.0.1).
    return all(number <= 255 for number in numbers[:-1]) and numbers[-1] < 256 ** (5 - len(numbers))


def _saved_domain_ascii(host):
    # Browser URL processing uses non-STD3 UTS #46 mapping. Strict IDNA2008
    # label validation also rejects browser-readable names such as emoji domains.
    host = idna.uts46_remap(host, std3_rules=False, transitional=False)
    labels = []
    for label in host.split('.'):
        encoded = label.startswith('xn--')
        if encoded:
            suffix = label[4:]
            if not re.fullmatch(r'[a-z0-9-]+', suffix):
                raise ValueError('Invalid connection URL')
            name = suffix.encode('ascii').decode('punycode')
            if (name.isascii() or '.' in name or name != idna.uts46_remap(name, std3_rules=False, transitional=False)
                    or name.encode('punycode').decode('ascii') != suffix):
                raise ValueError('Invalid connection URL')
        else:
            name = label
        if FORBIDDEN_HOST_CHAR.search(name):
            raise ValueError('Invalid connection URL')
        if not name.isascii():
            idna.check_initial_combiner(name)
            idna.check_bidi(name)
            if any(char in '\u200c\u200d' and not idna.valid_contextj(name, index) for index, char in enumerate(name)):
                raise ValueError('Invalid connection URL')
            label = 'xn--' + name.encode('punycode').decode('ascii')
        labels.append(label)
    return '.'.join(labels)


def _registration_url(value, *, restoring):
    base = _http_url(_text(value, 2048, no_space=True), 'Model connection URL')
    parsed = urlsplit(base)
    if (any(delimiter in base for delimiter in ('?', '#', '\\')) or parsed.username is not None
            or parsed.password is not None or parsed.port == 0):
        raise ValueError('Invalid connection URL')
    authority = parsed.netloc
    if authority.startswith('['):
        if not re.fullmatch(r'\[[0-9a-fA-F:.]+\](?::[0-9]*)?', authority):
            raise ValueError('Invalid connection URL')
    else:
        if not re.fullmatch(r'[^:\[\]]+(?::[0-9]*)?', authority):
            raise ValueError('Invalid connection URL')
        host = parsed.hostname
        if restoring:
            # Older saved URLs may contain safe host spellings we do not allow for new registrations.
            ascii_host = _saved_domain_ascii(unquote(host, errors='strict'))
            if not ascii_host:
                raise ValueError('Invalid connection URL')
        else:
            ascii_host = host if host.isascii() else idna.encode(host, uts46=True).decode('ascii')
            if not re.fullmatch(r'[a-zA-Z0-9_.-]+', ascii_host) or not ascii_host.strip('.'):
                raise ValueError('Invalid connection URL')
            for label in ascii_host.split('.'):
                if label.lower().startswith('xn--'):
                    idna.decode(label)
        labels = ascii_host.removesuffix('.').split('.')
        # WHATWG treats a numeric final label as IPv4. New addresses need a dotted quad.
        if re.fullmatch(r'(?:[0-9]+|0x[0-9a-f]*)', labels[-1], flags=re.IGNORECASE):
            if restoring:
                if not _saved_ipv4_is_public(labels):
                    raise ValueError('Invalid connection URL')
            else:
                IPv4Address(ascii_host.removesuffix('.'))
                if not host.isascii():
                    raise ValueError('Invalid connection URL')
    return base


def public_model_fields(value):
    fields = ('requestId', 'label', 'baseUrl', 'chatModel', 'imageModel', 'model')
    if value.get('capabilitySource') == 'administrator':
        fields += ('id', 'connectionId')
    return [*(value.get(key) for key in fields), *value.get('gateway', {}).values()]


def normalize_connection_request(value, *, restoring=False):
    if not isinstance(value, dict) or set(value) - REQUEST_FIELDS:
        raise ValueError('Invalid registration fields')
    request_id = _text(value.get('requestId'), 128, no_space=True)
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', request_id):
        raise ValueError('Invalid registration identifier')
    provider = _text(value.get('provider'), 32)
    mode = _text(value.get('mode'), 8)
    if provider not in PROVIDER_FLAVORS or mode not in {'direct', 'gateway'}:
        raise ValueError('Invalid connection type')
    normalized = {'requestId': request_id, 'label': _text(value.get('label'), 200), 'provider': provider,
                  'mode': mode, 'baseUrl': _registration_url(value.get('baseUrl'), restoring=restoring),
                  'apiKey': _text(value.get('apiKey'), 4096, no_space=True)}

    gateway = value.get('gateway', {})
    if not isinstance(gateway, dict) or set(gateway) - GATEWAY_FIELDS or mode == 'direct' and gateway:
        raise ValueError('Invalid gateway declaration')
    normalized['gateway'] = {key: _text(gateway[key], 100) for key in ('type', 'version') if key in gateway}
    if 'singleSubmission' in gateway:
        if type(gateway['singleSubmission']) is not bool:
            raise ValueError('Invalid gateway capability')
        normalized['gateway']['singleSubmission'] = gateway['singleSubmission']

    chat_flavors, image_flavors = PROVIDER_FLAVORS[provider]
    for model_key, flavor_key, capability_keys, presets, adapted in (
        ('chatModel', 'chatApiFlavor', {'vision', 'maxInputImages'}, chat_flavors, CHAT_FLAVORS),
        ('imageModel', 'imageApiFlavor', {'imageReferences', 'imageEdit', 'maxReferenceImages'}, image_flavors, IMAGE_FLAVORS),
    ):
        if model_key not in value:
            if flavor_key in value or capability_keys & value.keys():
                raise ValueError('Model capability requires a model')
            continue
        normalized[model_key] = _text(value[model_key], 200, no_space=True)
        flavor = _text(value.get(flavor_key, presets[0]), 32)
        if flavor not in (presets if mode == 'direct' else adapted):
            raise ValueError('Invalid provider API flavor')
        normalized[flavor_key] = flavor
    if not {'chatModel', 'imageModel'} & normalized.keys():
        raise ValueError('A model is required')

    for key in ('vision', 'imageReferences', 'imageEdit'):
        if key in value:
            if type(value[key]) is not bool:
                raise ValueError('Invalid model capability')
            normalized[key] = value[key]
    if 'maxInputImages' in value:
        maximum = value['maxInputImages']
        if normalized.get('vision') is not True or type(maximum) is not int or not 1 <= maximum <= 20:
            raise ValueError('Invalid visual input limit')
        normalized['maxInputImages'] = maximum
    if 'maxReferenceImages' in value:
        maximum = value['maxReferenceImages']
        if type(maximum) is not int or not 1 <= maximum <= 100:
            raise ValueError('Invalid reference-image limit')
        normalized['maxReferenceImages'] = maximum
    return normalized


def registered_image_capabilities(request):
    flavor = request['imageApiFlavor']
    preset = image_constraints(request['imageModel']) if flavor == 'ark_images' and request['mode'] == 'direct' else None
    references = request.get('imageReferences', True if preset else 'unknown')
    edit = request.get('imageEdit', True if preset else 'unknown')
    maximum = request.get('maxReferenceImages')
    caps = {'generate': True, 'edit': edit, 'references': references}
    if references is True or edit is True:
        if maximum is None and preset:
            maximum = preset['maxReferenceImages']
        if (maximum is None or preset and maximum > preset['maxReferenceImages']
                or references is not True and maximum != 1 and 'maxReferenceImages' in request):
            raise ValueError('Invalid reference-image limit')
        caps['maxReferenceImages'] = maximum if references is True else 1
    elif maximum is not None:
        raise ValueError('A reference-image limit requires edit or references')
    if preset:
        caps['supportedSizes'] = preset['supportedSizes']
    elif flavor == 'ark_images':
        caps['supportedSizes'] = ['1728x2304']
    elif flavor == 'openai_images':
        caps['supportedSizes'] = ['1024x1024']
    else:
        caps['supportedSizes'] = ['1K']
    return caps


def contains_credential(value, secrets, *, strict=False):
    if isinstance(value, str):
        decoded = unquote(value)
        return any(secret == value or secret == decoded or (strict or len(secret) >= 8) and
                   (secret in value or secret in decoded) for secret in secrets)
    if isinstance(value, dict):
        return any(contains_credential(key, secrets, strict=strict) or contains_credential(item, secrets, strict=strict)
                   for key, item in value.items())
    if isinstance(value, (list, tuple)):
        return any(contains_credential(item, secrets, strict=strict) for item in value)
    return False


class LocalModelConnectionStore:
    def __init__(self, checkpoint_path):
        self.path = Path(checkpoint_path).with_name('model-connections.local.json')

    def read(self):
        if self.path.is_symlink():
            raise ValueError('Invalid local connection store')
        try:
            with self.path.open('rb') as source:
                contents = source.read(MAX_STORE_BYTES + 1)
        except FileNotFoundError:
            return []
        if len(contents) > MAX_STORE_BYTES:
            raise ValueError('Invalid local connection store')
        data = json.loads(contents)
        if (not isinstance(data, dict) or set(data) != {'schemaVersion', 'registrations'}
                or type(data['schemaVersion']) is not int or data['schemaVersion'] != 1
                or not isinstance(data['registrations'], list) or len(data['registrations']) > MAX_LOCAL_CONNECTIONS):
            raise ValueError('Invalid local connection store')
        return data['registrations']

    def write(self, records):
        data = json.dumps({'schemaVersion': 1, 'registrations': records}, ensure_ascii=False).encode()
        if len(data) > MAX_STORE_BYTES or self.path.is_symlink():
            raise ValueError('Invalid local connection store')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        pending = None
        try:
            with NamedTemporaryFile(dir=self.path.parent, prefix='.model-connections.local.',
                                    suffix='.tmp', delete=False) as output:
                pending = Path(output.name)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(pending, self.path)
        finally:
            if pending is not None:
                pending.unlink(missing_ok=True)

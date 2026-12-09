"""One-shot image protocols with explicit, traceable reference preparation."""
from __future__ import annotations

import base64
from copy import deepcopy
from hashlib import sha256
import io
from math import gcd
import re
from urllib.parse import quote

import httpx
from PIL import Image

from .image_model import (ImageModel, ImageRequestRejected, UnknownSubmission, _rejection, build_image_prompt,
                          decode_image_response, validate_size)
from .models import ModelConfigurationError
from .image_inputs import prepare_reference_image


def _safe_id(value, secret=''):
    return value if isinstance(value, str) and not (secret and secret in value) and re.fullmatch(r'[A-Za-z0-9_.:/-]{1,200}', value) else None


def _image(raw):
    if not isinstance(raw, bytes) or len(raw) > 25 * 1024 * 1024:
        raise ValueError('Image exceeds the supported input size')
    with Image.open(io.BytesIO(raw)) as image:
        if image.width * image.height > 30_000_000 or image.format not in {'PNG', 'JPEG', 'WEBP'}:
            raise ValueError('Image type or dimensions are unsupported')
        image.load()
        return Image.MIME[image.format]


class ProviderImageModel:
    def __init__(self, profile, credential, *, transport=None, operation='generate'):
        self.profile = deepcopy(profile)
        self.model = profile['model']
        self._credential, self._transport, self.operation = credential, transport, operation
        self.last_receipt = None
        self.last_reference_preparations = []

    def constraints(self):
        return {**deepcopy(self.profile.get('capabilities', {})), 'verified': False,
                'allowCustomSize': False, 'adapterOutputsPerRequest': 1,
                'source': self.profile.get('capabilitySource', 'administrator')}

    def prepare_references(self, references):
        caps = self.profile.get('capabilities', {})
        return [prepare_reference_image(raw,
            max_bytes=caps.get('maxImageBytes', 25 * 1024 * 1024),
            max_pixels=caps.get('maxPixels', 30_000_000)) for raw in references]

    def validate(self, prompt, references, size):
        caps = self.profile.get('capabilities', {})
        count = references if type(references) is int else len(references)
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError('Image prompt is required')
        if not self._credential:
            raise ModelConfigurationError('Image model credentials are not configured', code='MODEL_UNAVAILABLE')
        if caps.get('edit' if self.operation == 'edit' else 'generate') != 'supported':
            raise ModelConfigurationError('The selected model does not support this image operation', code='MODEL_CAPABILITY_UNAVAILABLE')
        if self.operation == 'edit' and not count:
            raise ValueError('Image editing requires the selected original image')
        if self.profile.get('mode') == 'gateway' and self.profile.get('gateway', {}).get('singleSubmission') is not True:
            raise ModelConfigurationError('Verify a single-submission image gateway route first', code='MODEL_GATEWAY_UNVERIFIED')
        legacy = self.profile.get('capabilitySource') == 'legacy_configuration'
        if count:
            if (self.operation != 'edit' or count > 1) and caps.get('references') != 'supported':
                raise ModelConfigurationError('Reference images are not supported by this profile', code='MODEL_CAPABILITY_UNAVAILABLE')
            limit = caps.get('maxReferenceImages')
            if limit is None and not legacy:
                raise ModelConfigurationError('Declare the reference-image limit for this profile', code='MODEL_CAPABILITY_UNAVAILABLE')
            if limit is not None and count > limit:
                raise ValueError(f'This request contains {count} references; this profile permits {limit}')
        sizes = caps.get('supportedSizes')
        if size is None:
            size = '1728x2304' if legacy else sizes[0] if sizes else None
        if not legacy and (not sizes or size not in sizes):
            raise ValueError('Choose a size explicitly supported by the selected image profile')
        if size != 'auto':
            validate_size(size, self.model if self.profile['apiFlavor'] == 'ark_images' else None)
        if self.profile['apiFlavor'] == 'openai_images' and size not in ('auto', None) and 'x' not in size:
            raise ValueError('OpenAI image size must be a supported width x height, not an Ark size tier')
        if type(references) is not int:
            self.prepare_references(references)
        return size

    @staticmethod
    def _gemini_size(size):
        if size in ('1K', '2K', '4K'):
            return {'imageSize': size}
        if not size or size == 'auto':
            return {}
        width, height = map(int, size.split('x'))
        divisor = gcd(width, height)
        # Only square pixel sizes have an exact native mapping. Other ratios
        # are explicit tiers; do not approximate a requested pixel size.
        if width != height or width not in (1024, 2048, 4096):
            raise ValueError('Use an explicit supported Gemini resolution tier or square pixel size')
        return {'imageSize': {1024: '1K', 2048: '2K', 4096: '4K'}[width],
                'aspectRatio': f'{width // divisor}:{height // divisor}'}

    def generate(self, prompt, references, *, size=None, preserve_reference=True, background_only=True):
        self.last_receipt = None
        self.last_reference_preparations = []
        size = self.validate(prompt, len(references), size)
        self.last_reference_preparations = self.prepare_references(references)
        references = [item.raw for item in self.last_reference_preparations]
        flavor = self.profile['apiFlavor']
        if flavor not in {'ark_images', 'openai_images', 'gemini_generate_content', 'gemini_interactions'}:
            raise ModelConfigurationError('This image API form has not been adapted', code='MODEL_CAPABILITY_UNAVAILABLE')
        effective = build_image_prompt(prompt, bool(references), preserve_reference=preserve_reference, background_only=background_only)
        self.last_receipt = {'requestedProvider': self.profile['provider'], 'requestedModel': self.model,
            'profileId': self.profile['id'], 'profileRevision': self.profile.get('revision'),
            'reportedProvider': None, 'reportedModel': None, 'providerRequestId': None,
            'evidenceBoundary': 'gateway_request' if self.profile.get('mode') == 'gateway' else 'provider_request',
            'referenceHashes': [sha256(raw).hexdigest() for raw in references], 'referenceCount': len(references),
            'userPrompt': prompt, 'effectivePrompt': effective, 'size': size, 'operation': self.operation,
            'submission': 'not_sent'}
        if flavor == 'ark_images':
            delegate = ImageModel(self._credential, self.model, self.profile['baseUrl'])
            try:
                self.last_receipt['submission'] = 'sent'
                result = delegate.generate(prompt, references, size=size, preserve_reference=preserve_reference, background_only=background_only)
                return result
            except UnknownSubmission:
                self.last_receipt['submission'] = 'unknown'
                raise
            finally:
                outer_boundary = 'gateway_request' if self.profile.get('mode') == 'gateway' else 'provider_request'
                self.last_receipt.update(getattr(delegate, 'last_receipt', {}) or {})
                self.last_receipt.update(evidenceBoundary=outer_boundary,requestedProvider=self.profile['provider'],
                    requestedModel=self.model,profileId=self.profile['id'],profileRevision=self.profile.get('revision'))
        base = self.profile['baseUrl'].rstrip('/')
        headers = {'Authorization': 'Bearer ' + self._credential}
        body = {'model': self.model, 'prompt': effective, 'size': size, 'n': 1, 'output_format': 'png'}
        files = None
        if flavor.startswith('gemini_'):
            headers = {'x-goog-api-key': self._credential}
            if not base.endswith(('/v1', '/v1beta', '/v1alpha')):
                base += '/v1beta'
            image_size = self._gemini_size(size)
            if flavor == 'gemini_interactions':
                url = base + '/interactions'
                headers['Api-Revision'] = '2026-05-20'
                parts = [{'type': 'text', 'text': effective}] + [
                    {'type': 'image', 'mime_type': _image(raw), 'data': base64.b64encode(raw).decode()} for raw in references]
                response_format = {'type': 'image', **({'image_size': image_size['imageSize']} if 'imageSize' in image_size else {}),
                                   **({'aspect_ratio': image_size['aspectRatio']} if 'aspectRatio' in image_size else {})}
                body = {'model': self.model, 'input': parts, 'store': False, 'response_format': response_format}
            else:
                url = base + '/models/' + quote(self.model.removeprefix('models/'), safe='') + ':generateContent'
                parts = [{'text': effective}] + [
                    {'inlineData': {'mimeType': _image(raw), 'data': base64.b64encode(raw).decode()}} for raw in references]
                body = {'contents': [{'role': 'user', 'parts': parts}],
                        'generationConfig': {'responseModalities': ['TEXT', 'IMAGE'], 'imageConfig': image_size}}
        elif references:
            url = base + '/images/edits'
            files = [('image[]', (f'reference-{index + 1}.png', raw, _image(raw))) for index, raw in enumerate(references)]
        else:
            url = base + '/images/generations'
        try:
            with httpx.Client(timeout=480, transport=self._transport, follow_redirects=False, trust_env=False) as client:
                self.last_receipt['submission'] = 'sent'
                response = (client.post(url, headers=headers, data={k: str(v) for k, v in body.items() if v is not None}, files=files)
                            if files else client.post(url, headers=headers, json=body))
                self.last_receipt['providerRequestId'] = _safe_id(response.headers.get('x-request-id') or response.headers.get('x-goog-request-id'), self._credential)
                if response.status_code >= 500 or 300 <= response.status_code < 400:
                    raise UnknownSubmission('The image service returned an uncertain response; do not resubmit automatically')
                if 400 <= response.status_code < 500:
                    raise _rejection(response, self._credential)
                response.raise_for_status()
                payload = response.json()
                self.last_receipt['reportedModel'] = _safe_id(payload.get('modelVersion') or payload.get('model'), self._credential)
                if flavor.startswith('gemini_'):
                    if flavor == 'gemini_interactions':
                        image = payload.get('output_image')
                        if payload.get('status') != 'completed' or not isinstance(image, dict) or not image.get('data'):
                            raise ValueError('Native image response is not a completed inline image')
                        raw = base64.b64decode(image['data'], validate=True)
                        self.last_receipt['providerRequestId'] = self.last_receipt['providerRequestId'] or _safe_id(payload.get('id'), self._credential)
                    else:
                        images = [part.get('inlineData') or part.get('inline_data') for candidate in payload.get('candidates', [])
                                  for part in candidate.get('content', {}).get('parts', [])
                                  if (part.get('inlineData') or part.get('inline_data') or {}).get('data')]
                        if not images:
                            raise ValueError('The image service returned no image')
                        raw = base64.b64decode(images[0]['data'], validate=True)
                else:
                    raw = decode_image_response(payload, lambda url: ImageModel._download(client, url))
                mime = _image(raw)
                if mime != 'image/png':
                    with Image.open(io.BytesIO(raw)) as image:
                        out = io.BytesIO()
                        image.convert('RGBA' if 'A' in image.getbands() else 'RGB').save(out, 'PNG')
                        raw = out.getvalue()
                return raw
        except ImageRequestRejected:
            raise
        except Exception as exc:
            self.last_receipt['submission'] = 'unknown'
            if isinstance(exc, UnknownSubmission):
                raise
            raise UnknownSubmission('The image request may have been accepted; inspect the original request before resubmitting') from None

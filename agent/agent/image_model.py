"""Volcengine image endpoint adapter; uncertain submissions are never retried."""
from __future__ import annotations

import base64
import io
import re
from hashlib import sha256
from time import perf_counter
from .diagnostics import event
from .image_inputs import prepare_reference_image

import httpx
from PIL import Image


class UnknownSubmission(Exception):
    """Submission may have reached a paid external service."""


_IMAGE_PROFILES = {
    '5-5': (['1K', '1.5K', '2K'], 921_600, 8_294_400, 1 / 16, 16),
    '5-0-flash': (['1K', '1.5K', '2K'], 921_600, 4_624_220, 1 / 16, 16),
    '5-0-lite': (['2K', '3K', '4K'], 3_686_400, 16_777_216, 1 / 16, 16),
    '5-0-pro': (['1K', '1.5K', '2K'], 921_600, 4_624_220, 1 / 16, 16),
    '4-5': (['2K', '4K'], 3_686_400, 16_777_216, 1 / 16, 16),
    '4-0': (['1K', '2K', '4K'], 921_600, 16_777_216, 1 / 16, 16),
}


def image_constraints(model: str | None) -> dict | None:
    """Return official model limits only for recognized public model IDs."""
    if not isinstance(model, str):
        return None
    normalized = model.lower()
    if normalized == 'doubao-seedream-5-0-260128':
        normalized = 'doubao-seedream-5-0-lite-260128'
    for family, (sizes, minimum, maximum, min_ratio, max_ratio) in _IMAGE_PROFILES.items():
        if normalized.startswith('doubao-seedream-' + family + '-'):
            return {'verified': True, 'supportedSizes': list(sizes), 'minPixels': minimum,
                    'maxPixels': maximum, 'minAspectRatio': min_ratio,
                    'maxAspectRatio': max_ratio, 'minCount': 1,
                    'adapterOutputsPerRequest': 1,
                    'maxReferenceImages': 10 if family in {'5-5', '5-0-flash', '5-0-pro'} else 14,
                    'referenceLimitSource': 'https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh',
                    'referenceLimitVerifiedAt': '2026-12-02',
                    'allowCustomSize': True}
    return None


class ImageRequestRejected(ValueError):
    """A definite 4xx rejection with bounded, non-payload provider metadata."""

    def __init__(self, status_code: int, code: str | None = None, param: str | None = None,
                 provider_request_id: str | None = None):
        self.status_code, self.code, self.param = status_code, code, param
        self.provider_request_id = provider_request_id
        normalized_code = (code or '').lower()
        def code_is(prefix: str) -> bool:
            return normalized_code == prefix or normalized_code.startswith(prefix + '.')
        if code_is('inputtextsensitivecontentdetected'):
            guidance = ('输入提示词未通过内容审核；本次错误未提供具体触发句。'
                        '请检查实际提交的提示词，修改前不要按相同输入重新提交。')
        elif code_is('inputimagesensitivecontentdetected'):
            guidance = '参考图片未通过内容审核；请检查实际提交的图片，修改前不要按相同输入重新提交。'
        elif code_is('outputimagesensitivecontentdetected') or code_is('outputtextsensitivecontentdetected'):
            guidance = '生成结果未通过内容审核；服务没有返回可用成品，请检查需求后决定是否修改。'
        elif normalized_code in {'responsibleaiviolation', 'contentfilter'} or 'sensitive' in normalized_code:
            guidance = '请求未通过内容审核，请按平台规则检查提示词和参考图。'
        elif normalized_code == 'accountoverdue':
            guidance = '图片服务账户余额或额度不足，请检查账户状态。'
        elif code_is('invalidendpoint.closedendpoint'):
            guidance = '所选图片模型服务已关闭或未开通，请换用已开通的模型 ID 或 Endpoint ID。'
        elif normalized_code in {'modelnotopen', 'modelnotfound'}:
            guidance = '当前图片模型未开通或不可用，请检查模型权限。'
        elif status_code in {401, 403}:
            guidance = '图片服务授权失败，请检查模型访问权限。'
        elif status_code == 429:
            guidance = '图片服务限流，请稍后由用户决定是否重试。'
        else:
            guidance = {
                'size': '当前模型不接受该图片尺寸，请调整尺寸后重试。',
                'image': '当前模型不接受参考图片，请检查图片格式或数量后重试。',
                'model': '当前图片模型不可用，请检查授权模型配置。',
                'prompt': '当前模型不接受图片提示词，请修改提示词后重试。',
            }.get(param, '图片服务明确拒绝了请求，请核对错误码与请求ID后检查参数。')
        super().__init__(guidance + (f' 错误码：{code}。' if code else '') +
                         (f' 请求ID：{provider_request_id}。' if provider_request_id else ''))


def _rejection(response: httpx.Response, api_key: str = '') -> ImageRequestRejected:
    code = param = None
    request_id = response.headers.get('x-tt-logid') or response.headers.get('x-request-id')
    if not isinstance(request_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', request_id):
        request_id = None
    if len(response.content) <= 4096:
        try:
            body = response.json()
        except ValueError:
            body = None
        detail = body.get('error') if isinstance(body, dict) else None
        if isinstance(detail, dict):
            candidate = detail.get('code')
            if isinstance(candidate, str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', candidate):
                code = candidate
            candidate = detail.get('param')
            if isinstance(candidate, str) and candidate in {'size', 'image', 'model', 'prompt'}:
                param = candidate
            if param is None and code:
                suffix = code.rsplit('.', 1)[-1].lower()
                if suffix in {'size', 'image', 'model', 'prompt'}:
                    param = suffix
            # A response may echo the prompt. Infer only an explicit field
            # error pattern, never a stray word such as "width" in that echo.
            message = detail.get('message')
            if param is None and isinstance(message, str) and len(message) <= 4096:
                if re.search(r'\b(?:parameter|field)\s+["\']?size\b|\bsize\b.{0,48}\b(?:invalid|unsupported|out of range)\b', message, re.I):
                    param = 'size'
            if request_id is None:
                candidate = detail.get('request_id')
                if isinstance(candidate, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', candidate):
                    request_id = candidate
    if api_key:
        code = None if code and api_key in code else code
        request_id = None if request_id and api_key in request_id else request_id
    return ImageRequestRejected(response.status_code, code, param, request_id)


def build_image_prompt(prompt: str, has_references: bool, *, background_only: bool = True,
                       preserve_reference: bool = True) -> str:
    rules = []
    if background_only:
        rules.append("No new text or marks." if has_references else
                     "No new text, letters or marks in the generated background.")
    if has_references and preserve_reference:
        rules.append("Follow the requested changes, including changes to any of the reference details listed here. "
                     "For details the request leaves unchanged, preserve existing product logos, packaging text, "
                     "colors and shape, as well as real-world signage, inscriptions, building geometry, facilities, "
                     "map labels/layout and the rest of the reference appearance. If a requested promotional "
                     "heading has no specified placement, use a separate graphic overlay to keep existing markings intact.")
    return prompt + ("\n" + " ".join(rules) if rules else "")


def validate_size(size: str | None, model: str | None = None) -> str:
    """Validate local bounds; available sizes still depend on the configured model."""
    if size is None:
        size = "1728x2304"  # v1 background adapter compatibility
    profile = image_constraints(model)
    if size in ("1K", "1.5K", "2K", "3K", "4K"):
        if profile and size not in profile['supportedSizes']:
            raise ValueError('当前图片模型不支持该尺寸档位，请选择目录中的可用档位')
        return size
    if not isinstance(size, str) or not re.fullmatch(r"[1-9]\d{0,4}x[1-9]\d{0,4}", size):
        raise ValueError("图片尺寸应为 宽x高（如 2048x2048）或模型支持的尺寸档位")
    width, height = map(int, size.split("x"))
    if width * height > 30_000_000:
        raise ValueError("图片尺寸超过本服务处理上限")
    if profile and (not profile['minPixels'] <= width * height <= profile['maxPixels']
                    or not profile['minAspectRatio'] <= width / height <= profile['maxAspectRatio']):
        raise ValueError('图片尺寸超出当前模型支持的像素或宽高比范围')
    return size


def decode_image_response(value: dict, download) -> bytes:
    items = value.get("data") or []
    if not items or not isinstance(items[0], dict):
        raise ValueError("Image response has no data")
    item = items[0]
    if item.get("b64_json"):
        raw = base64.b64decode(item["b64_json"], validate=True)
    elif item.get("url"):
        url = item["url"]
        if not isinstance(url, str) or not url.startswith("https://"):
            raise ValueError("Image response URL must be HTTPS")
        raw = download(url)
    else:
        raise ValueError("Image response contains no image")
    if len(raw) > 25 * 1024 * 1024:
        raise ValueError("Generated image too large")
    with Image.open(io.BytesIO(raw)) as im:
        if im.width * im.height > 30_000_000:
            raise ValueError("Generated image dimensions exceed limit")
        im.load()
    return raw


def validate_reference_count(count: int, model: str | None):
    """Official per-request ceiling, never an instruction to select all/first N images.

    Verified against the public Images API on 2026-09-18 (updated 2026-09-09).
    This adapter requests one output per call. Unknown endpoint IDs have no
    invented ceiling; provider validation remains authoritative.
    """
    profile = image_constraints(model)
    limit = profile.get('maxReferenceImages') if profile else None
    if limit is not None and count > limit:
        raise ValueError(f'本次传入 {count} 张参考图，当前型号单次最多支持 {limit} 张。'
                         '请先实际看图，按这张作品的主题选择对应素材或分步处理；'
                         '不要把整个素材库直连生图、自动取前几张，或删除全部参考图来绕过错误。')


def reference_image_uri(raw: bytes) -> str:
    """Keep supported bytes or use the explicit lossless MPO primary frame."""
    prepared = prepare_reference_image(raw)
    return f'data:{prepared.mime_type};base64,' + base64.b64encode(prepared.raw).decode('ascii')


def image_uri(raw: bytes) -> str:
    with Image.open(io.BytesIO(raw)) as source:
        image = source.convert("RGB")
        image.thumbnail((2048, 2048))
        out = io.BytesIO()
        image.save(out, format="JPEG", quality=88)
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")


class ImageModel:
    def __init__(self, api_key: str, model: str, base_url: str):
        if not api_key:
            raise ValueError("Image model API key is not configured")
        self.api_key, self.model, self.base_url = api_key, model, base_url.rstrip("/")
        self.last_receipt = None
        self.last_reference_preparations = []

    def generate(self, prompt: str, references: list[bytes], *, size: str | None = None,
                 preserve_reference: bool = True, background_only: bool = True) -> bytes:
        self.last_receipt = None
        self.last_reference_preparations = []
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("生图提示词不能为空")
        size = validate_size(size, self.model)
        validate_reference_count(len(references), self.model)
        self.last_reference_preparations = [prepare_reference_image(raw) for raw in references]
        references = [item.raw for item in self.last_reference_preparations]
        started = perf_counter()
        event('image.start', 'Image generation started', model=self.model,
              promptLength=len(prompt), size=size, referenceCount=len(references))
        body = {"model": self.model, "prompt": build_image_prompt(prompt, bool(references),
                    preserve_reference=preserve_reference, background_only=background_only),
                "size": size, "response_format": "url", "watermark": False}
        # Default API behavior is one non-streaming image. Do not send group or
        # stream controls: single-image models reject them, including Endpoint IDs
        # whose public model family cannot be inferred from the configured name.
        if references:
            body["image"] = [reference_image_uri(raw) for raw in references]
        self.last_receipt = {'requestedProvider': 'volcengine', 'requestedModel': self.model,
            'reportedProvider': None, 'reportedModel': None, 'providerRequestId': None,
            'evidenceBoundary': 'provider_request', 'referenceCount': len(references),
            'referenceHashes': [sha256(raw).hexdigest() for raw in references],
            'userPrompt': prompt, 'effectivePrompt': body['prompt'], 'size': size, 'submission': 'not_sent'}
        try:
            with httpx.Client(timeout=480) as client:
                self.last_receipt['submission'] = 'sent'
                response = client.post(self.base_url + "/images/generations", json=body,
                                       headers={"Authorization": "Bearer " + self.api_key})
                request_id = response.headers.get('x-tt-logid') or response.headers.get('x-request-id')
                if isinstance(request_id, str) and self.api_key not in request_id and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', request_id):
                    self.last_receipt['providerRequestId'] = request_id
                if response.status_code >= 500:
                    raise UnknownSubmission("图片服务返回服务器错误，提交结果待核实，请勿自动重发")
                if 400 <= response.status_code < 500:
                    raise _rejection(response, self.api_key)
                response.raise_for_status()
                try:
                    payload = response.json()
                    result = decode_image_response(payload, lambda url: self._download(client, url))
                except Exception as exc:
                    # A successful submission can be charged even if its result
                    # cannot be decoded/downloaded. Re-generating is unsafe.
                    raise UnknownSubmission("图片请求已返回，但结果未能保存；请核实服务商记录后再决定是否重试") from exc
                event('image.finished', 'Image generation finished', model=self.model,
                      duration_ms=round((perf_counter()-started)*1000))
                return result
        except UnknownSubmission as exc:
            self.last_receipt['submission'] = 'unknown'
            event('image.unknown', 'Image submission outcome unknown', level='error', error=exc,
                  model=self.model, duration_ms=round((perf_counter()-started)*1000))
            raise
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            self.last_receipt['submission'] = 'unknown'
            event('image.unknown', 'Image submission outcome unknown', level='error', error=exc,
                  model=self.model, duration_ms=round((perf_counter()-started)*1000))
            raise UnknownSubmission('图片请求连接中断或超时，提交结果待核实，请勿自动重发') from None
        except Exception as exc:
            event('image.failed', 'Image generation failed', level='error', error=exc,
                  status=exc.status_code if isinstance(exc, ImageRequestRejected) else None,
                  operation=exc.code if isinstance(exc, ImageRequestRejected) else None,
                  providerRequestId=exc.provider_request_id if isinstance(exc, ImageRequestRejected) else None,
                  providerCode=exc.code if isinstance(exc, ImageRequestRejected) else None,
                  param=exc.param if isinstance(exc, ImageRequestRejected) else None,
                  promptLength=len(prompt), size=size, referenceCount=len(references),
                  model=self.model, duration_ms=round((perf_counter()-started)*1000))
            raise

    @staticmethod
    def _download(client, url):
        response = client.get(url, follow_redirects=False, timeout=180)
        response.raise_for_status()
        if len(response.content) > 25 * 1024 * 1024:
            raise ValueError("Generated image too large")
        return response.content

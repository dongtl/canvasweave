"""Task-scoped source reading and image observations, using the business API only."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import struct
import zipfile
import zlib
from xml.etree.ElementTree import ParseError
from functools import wraps
from typing import Callable, Literal

import httpx
from langchain_core.tools import tool, ToolException
from PIL import Image, ImageOps
from pypdf.errors import PyPdfError
from pypdfium2 import PdfiumError

from .business import AssetUnavailable, api_error_code
from .extract import extract_document, MAX_PIXELS

AssetFilter = Literal['', 'source', 'extracted', 'generated', 'layout', 'export', 'image', 'document']


def _matches_asset_kind(asset, kind):
    if kind == 'image':
        return asset.get('mimeType', '').startswith('image/')
    if kind == 'document':
        return asset.get('mimeType', '').startswith('text/') or asset.get('filename', '').lower().endswith(('.pdf', '.docx', '.pptx'))
    return not kind or asset.get('kind') == kind


def owned_workspace_asset(assets, task_id, asset_id):
    record = next((row for row in assets if row['id'] == asset_id and row.get('taskId') == task_id), None)
    if record is None:
        raise AssetUnavailable('Asset does not belong to current task')
    return record


def workspace_asset_version(record):
    version = record.get('version')
    return version if version is not None else record.get('createdAt')


def workspace_image_preview(raw, crop=None):
    """Decode image bytes, preserving the existing bounded workspace preview."""
    try:
        with Image.open(io.BytesIO(raw)) as source:
            if source.width * source.height > MAX_PIXELS:
                raise AssetUnavailable('Image dimensions exceed limit')
            source.load()
            im = ImageOps.exif_transpose(source).convert('RGB')
    except (OSError, Image.DecompressionBombError) as exc:
        raise AssetUnavailable('Image format or pixels cannot be read') from exc
    original_size = list(im.size)
    if crop is not None:
        if len(crop) != 4 or not all(isinstance(v, (float, int)) for v in crop) or not (0 <= crop[0] < crop[2] <= 1 and 0 <= crop[1] < crop[3] <= 1):
            raise ValueError('crop must be normalized [left,top,right,bottom]')
        im = im.crop(tuple(round(v * (im.width if n % 2 == 0 else im.height)) for n, v in enumerate(crop)))
    im.thumbnail((1600, 1600))
    out = io.BytesIO()
    im.save(out, 'JPEG', quality=88)
    return ({'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,' + base64.b64encode(out.getvalue()).decode()}},
            original_size, list(im.size))


def read_pinned_workspace_image(api, task_id, assets, identity):
    """Read an owned image and verify its exact version and original storage hash."""
    asset_id = identity['assetId']
    record = owned_workspace_asset(assets, task_id, asset_id)
    if not record.get('mimeType', '').startswith('image/') or workspace_asset_version(record) != identity['version']:
        raise AssetUnavailable('Pinned image version unavailable')
    try:
        raw = api.asset(task_id, asset_id)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 404 and api_error_code(exc) == 'ASSET_NOT_FOUND':
            raise AssetUnavailable('Pinned image file unavailable') from exc
        raise
    if hashlib.sha256(raw).hexdigest() != identity['sourceHash']:
        raise RuntimeError('Pinned image bytes do not match the expected storage hash')
    pixels, _, _ = workspace_image_preview(raw)
    return pixels


def build_workspace_tools(api, task_id: str, run_id: str, emit: Callable, ensure_running: Callable):
    raw_cache = {}
    extraction_cache = {}

    def download(record):
        key = json.dumps(record, sort_keys=True, ensure_ascii=False)
        if key not in raw_cache:
            raw = api.asset(task_id, record['id'])
            if len(raw) > 25 * 1024 * 1024:
                raise ValueError('Source download exceeds limit')
            if sum(len(v) for v in raw_cache.values()) + len(raw) > 50 * 1024 * 1024:
                raw_cache.clear()
            raw_cache[key] = raw
        return raw_cache[key]

    def extract(record, raw):
        key = (record['filename'], hashlib.sha256(raw).hexdigest())
        if key not in extraction_cache:
            try:
                result = extract_document(record['filename'], raw)
            except (zipfile.BadZipFile, ParseError, KeyError, EOFError,
                    zlib.error, struct.error, PyPdfError, PdfiumError,
                    Image.DecompressionBombError) as exc:
                # Normalize malformed source formats only, at the parsing boundary.
                # Network errors, cancellation and system failures must still escape.
                raise ValueError('Cannot parse source document; the file is damaged, incomplete, encrypted or exceeds supported limits.') from exc
            # Keep at most one expanded document; do not retain large image collections.
            extraction_cache.clear()
            if sum(len(pic.data) for pic in result.images) <= 50 * 1024 * 1024:
                extraction_cache[key] = result
            return result
        return extraction_cache[key]

    def assets():
        ensure_running()
        return [a for a in api.snapshot(task_id)['assets'] if a.get('taskId') == task_id]

    def owned(asset_id):
        return owned_workspace_asset(assets(), task_id, asset_id)

    def page(items, offset, limit):
        if offset < 0 or not 1 <= limit <= 100:
            raise ValueError('offset must be nonnegative; limit must be 1..100')
        return dict(items=items[offset:offset + limit], total=len(items), offset=offset,
                    nextOffset=offset + limit if offset + limit < len(items) else None)

    def document(asset_id):
        record = owned(asset_id)
        raw = download(record)
        if record.get('mimeType', '').startswith('text/') or record['filename'].lower().endswith(('.txt', '.md')):
            from .extract import Extraction
            result = Extraction([{'index': n, 'text': text} for n, text in enumerate(raw.decode('utf-8-sig').splitlines(), 1)])
        else:
            result = extract(record, raw)
        return record, raw, result

    def image_content(asset_id, crop=None, document_image_index=None):
        record = owned(asset_id)
        raw = download(record)
        source_hash = hashlib.sha256(raw).hexdigest()
        location = None
        if document_image_index is not None:
            extracted = extract(record, raw)
            if not 0 <= document_image_index < len(extracted.images):
                raise ValueError('Document image index out of range; read document image index first')
            pic = extracted.images[document_image_index]
            raw = pic.data
            location = {'index': document_image_index, 'page': pic.page, 'locationType': pic.location_type}
        image_hash = hashlib.sha256(raw).hexdigest()
        pixels, original_size, displayed_size = workspace_image_preview(raw, crop)
        ref = dict(assetId=asset_id, sourceHash=source_hash, filename=record['filename'],
                   version=workspace_asset_version(record), originalSize=original_size,
                   displayedSize=displayed_size, crop=crop, documentImage=location, imageSha256=image_hash)
        if location is None:
            references = [{'assetId': asset_id}]
        else:
            # A document preview is an observation, not an uploaded image asset.
            # Match exact image bytes so old extractions without an index also work.
            references = [{'assetId': item['id']} for item in assets()
                          if item.get('sourceId') == asset_id and item.get('mimeType', '').startswith('image/')
                          and image_hash == (((item.get('metadata') or {}).get('storage') or {}).get('sha256')
                                             or (item.get('metadata') or {}).get('imageSha256'))]
        ref['imageBinding'] = {'status': 'ready' if references else 'needs_extraction',
                               'references': references,
                               'nextStep': ('仅将 references 中选中的图片引用绑定至图片节点；assetId 是观察来源，文档 ID 不能作为图片输入。'
                                            if location is not None and references else
                                            '先执行 document.extract 提取该文档，再按 sourceId、metadata.documentImageIndex 或 imageSha256 找到已看的图片并绑定；不要修改文档 mimeType 冒充图片。'
                                            if location is not None else
                                            '可将该图片引用绑定至图片节点；裁切预览不会改变原始素材。')}
        content = [{'type': 'text', 'text': json.dumps(ref, ensure_ascii=False)}, pixels]
        ensure_running()
        emit({'type': 'status', 'text': f'已读取图片内容：{record["filename"]}（{source_hash[:12]}）'})
        return content, ref

    @tool
    def list_workspace_files(kind: AssetFilter = '', source_id: str = '', page_number: int | None = None, offset: int = 0, limit: int = 30) -> str:
        """List task assets with citations and extraction metadata. kind=image finds actual images across source/extracted/generated/layout; document finds readable documents. Other kinds filter asset origin. Follow nextOffset for remaining results."""
        result = [a for a in assets() if _matches_asset_kind(a, kind)
                  and (not source_id or a.get('sourceId') == source_id)
                  and (page_number is None or a.get('page') == page_number)]
        result = [{k: a.get(k) for k in ['id', 'filename', 'kind', 'mimeType', 'sourceId', 'page', 'version', 'metadata']} for a in result]
        return json.dumps(page(result, offset, limit), ensure_ascii=False)

    @tool
    def read_workspace_document(asset_id: str, offset: int = 0, limit: int = 10, query: str = '', text_offset: int = 0, text_limit: int = 4000) -> str:
        """Read nonempty document blocks with citations, or search text then expand. Follow nextOffset for remaining text. Lists embedded images separately, including image-only paragraphs. Original DOCX index is paragraph, not page."""
        if text_offset < 0 or not 1 <= text_limit <= 10000:
            raise ValueError('Invalid text slice')
        record, raw, result = document(asset_id)
        blocks = [b for b in result.blocks if b['text'].strip() and (not query or query.casefold() in b['text'].casefold())]
        selected = page(blocks, offset, limit)
        selected['items'] = [{**b, 'text': b['text'][text_offset:text_offset + text_limit],
                              'textLength': len(b['text']), 'textOffset': text_offset,
                              'sourceId': asset_id, 'filename': record['filename']} for b in selected['items']]
        selected.update(assetId=asset_id,version=workspace_asset_version(record),status=result.status, limitations=result.limitations, totalSourceBlocks=len(result.blocks),
                        sourceHash=hashlib.sha256(raw).hexdigest(),
                        images=[dict(index=n, page=p.page, locationType=p.location_type, filename=p.filename)
                                for n, p in enumerate(result.images)])
        return json.dumps(selected, ensure_ascii=False)

    @tool
    def search_workspace(query: str, kind: AssetFilter = '', offset: int = 0, limit: int = 30) -> str:
        """Search filenames and metadata. kind=image/document filters media; source/extracted/generated/layout/export filters origin. Use read_workspace_document(query=...) for source text."""
        matches = [a for a in assets() if _matches_asset_kind(a, kind)
                   and query.casefold() in json.dumps({k: a.get(k) for k in ['filename', 'metadata', 'sourceId', 'kind']}, ensure_ascii=False).casefold()]
        return json.dumps(page([{k: a.get(k) for k in ['id', 'filename', 'kind', 'sourceId', 'page', 'metadata']} for a in matches], offset, limit), ensure_ascii=False)

    @tool(response_format='content_and_artifact')
    def view_workspace_image(asset_id: str, crop: list[float] | None = None, document_image_index: int | None = None) -> tuple:
        """Actually view an owned image or embedded document image by zero-based index. Returns pixels, source hash/version and imageBinding: use its image asset references, never the parent document ID. needs_extraction means run document.extract first. Crop only changes the preview."""
        return image_content(asset_id, crop, document_image_index)

    @tool(response_format='content_and_artifact')
    def compare_workspace_images(asset_ids: list[str]) -> tuple:
        """Actually view 2–4 image versions together. Inspect colors, logo, packaging, text and crop; bind conclusions to returned source hashes. This tool supplies pixels, not an automatic visual verdict."""
        if not 2 <= len(asset_ids) <= 4:
            raise ValueError('Compare 2..4 images')
        contents, refs = [], []
        for asset_id in asset_ids:
            content, ref = image_content(asset_id)
            contents.extend(content)
            refs.append(ref)
        return contents, {'images': refs}

    @tool
    def read_workspace_entries(kind: str = '', query: str = '', offset: int = 0, limit: int = 30) -> str:
        """Read persisted task facts, notes, reviews and reusable-experience candidates with sources/status. Never transfer customer facts across tasks."""
        ensure_running()
        response = api.client.get(f'/internal/tasks/{task_id}/workspace')
        response.raise_for_status()
        entries = [e for e in response.json().get('entries', []) if (not kind or e['kind'] == kind)
                   and query.casefold() in json.dumps(e, ensure_ascii=False).casefold()]
        return json.dumps(page(entries, offset, limit), ensure_ascii=False)

    @tool
    def save_workspace_entry(kind: str, title: str, content: str, refs: list[dict] | None = None, status: str = 'candidate', entry_id: str | None = None) -> str:
        """Persist sourced fact/note/review/memory via task API. Save memory as candidate until user confirms; allow correction or disabling using the entry id."""
        ensure_running()
        if kind not in {'fact', 'note', 'review', 'memory'} or not title.strip() or len(content) > 50000:
            raise ValueError('Invalid workspace entry')
        refs = refs or []
        if kind in {'fact', 'review', 'memory'} and not refs:
            raise ValueError('Facts, reviews and memories require source references')
        for ref in refs:
            if ref.get('taskId', task_id) != task_id:
                raise ValueError('Cross-task source reference rejected')
            if ref.get('assetId'):
                owned(ref['assetId'])
        payload = dict(kind=kind, title=title, content=content, refs=refs, status=status)
        if entry_id:
            payload['id'] = entry_id
        response = api.client.post(f'/internal/tasks/{task_id}/workspace/entries', json=payload)
        response.raise_for_status()
        return json.dumps(response.json(), ensure_ascii=False)

    result = [list_workspace_files, read_workspace_document, search_workspace, view_workspace_image,
              compare_workspace_images, read_workspace_entries, save_workspace_entry]
    def guard(function):
        @wraps(function)
        def guarded(*args, **kwargs):
            try:
                return function(*args, **kwargs)
            except (ValueError, OSError) as exc:
                raise ToolException(str(exc)) from None
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in {400, 404, 409, 422}:
                    raise ToolException('Workspace reference or version changed; reload and correct the input.') from None
                raise
        return guarded
    for item in result:
        item.func = guard(item.func)
        item.handle_tool_error = True
        item.handle_validation_error = 'Invalid workspace tool arguments; correct the schema and retry.'
    return result

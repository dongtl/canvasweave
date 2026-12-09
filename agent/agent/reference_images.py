"""Task-owned reference preparation and durable original-to-wire provenance."""
from __future__ import annotations

from hashlib import sha256

import httpx

from .image_inputs import prepare_reference_image


class ReferenceImagePreparationError(ValueError):
    submission = 'not_sent'


def prepare_image_references(refs, assets, task_id, read_asset, *, capabilities=None):
    """Read selected originals once, without writes or any model request."""
    capabilities = capabilities or {}
    prepared, cache = [], {}
    for ref in refs:
        ident = ref['assetId']
        asset = assets[ident]
        if asset.get('taskId') != task_id:
            raise ReferenceImagePreparationError(f'Reference image {ident}: asset does not belong to this task')
        if ident not in cache:
            try:
                raw = read_asset(ident)
            except (OSError, KeyError, ValueError, httpx.HTTPError):
                raise ReferenceImagePreparationError(f'Reference image {ident}: local source bytes are unavailable; no image request was sent') from None
            try:
                value = prepare_reference_image(raw,
                    max_bytes=capabilities.get('maxImageBytes',25*1024*1024),
                    max_pixels=capabilities.get('maxPixels',30_000_000))
                expected = ((asset.get('metadata') or {}).get('storage') or {}).get('sha256')
                if expected is not None and expected != value.source_sha256:
                    raise ValueError('Source image hash does not match the captured asset')
            except ValueError as exc:
                raise ReferenceImagePreparationError(f'Reference image {ident}: {exc}') from None
            cache[ident] = value
        prepared.append(cache[ident])
    return prepared


def persist_reference_preparations(api, task_id, refs, prepared, assets, *, run_id):
    """Save required standard-image copies; never change a selected source binding."""
    mappings, saved_by_source = [], {}
    for ref, value in zip(refs, prepared):
        ident = ref['assetId']
        source = assets[ident]
        submitted_id = ident
        if value.normalization:
            if ident not in saved_by_source:
                prepared_from = {'assetId':ident, 'sourceHash':value.source_sha256,
                    'sourceFormat':value.source_format, 'method':value.normalization, 'frameIndex':0,
                    **({'version':source['version']} if source.get('version') is not None else {})}
                existing = next((asset for asset in assets.values()
                    if asset.get('taskId') == task_id and asset.get('kind') == 'extracted'
                    and (asset.get('metadata') or {}).get('preparedFrom') == prepared_from
                    and ((asset.get('metadata') or {}).get('storage') or {}).get('sha256') == value.sha256), None)
                # The mapping must point to a readable persisted file, not just metadata.
                if existing is not None:
                    try:
                        if sha256(api.asset(task_id,existing['id'])).hexdigest() != value.sha256:
                            existing = None
                    except (OSError, KeyError, ValueError, httpx.HTTPError):
                        existing = None
                if existing is None:
                    metadata = {'taskId':task_id, 'kind':'extracted',
                        'filename':f'reference-{sha256(ident.encode()).hexdigest()[:12]}-{value.sha256[:12]}.png',
                        'mimeType':value.mime_type,
                        **({'sourceId':ident} if source.get('kind') == 'source' else {}),
                        'metadata':{'purpose':'model_reference', 'preparedFrom':prepared_from,
                            'preparationRunId':run_id,
                            'image':{'width':value.width,'height':value.height,'mimeType':value.mime_type}}}
                    existing = api.upload(task_id,value.raw,metadata)
                    assets[existing['id']] = existing
                saved_by_source[ident] = existing['id']
            submitted_id = saved_by_source[ident]
        mappings.append({'assetId':ident, 'sourceHash':value.source_sha256,
            **({'version':source['version']} if source.get('version') is not None else {}),
            'submittedAssetId':submitted_id, 'submittedSha256':value.sha256,
            'mimeType':value.mime_type, 'width':value.width, 'height':value.height,
            'normalization':value.normalization})
    return mappings

"""Deterministic, bounded image preparation shared by preview and execution."""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import io
import struct

from PIL import Image, ImageOps


MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_IMAGE_PIXELS = 30_000_000


class ReferenceImageError(ValueError):
    """The local image is unusable; no provider request has been submitted."""

    submission = 'not_sent'


@dataclass(frozen=True)
class PreparedImage:
    raw: bytes
    mime_type: str
    width: int
    height: int
    source_sha256: str
    sha256: str
    source_format: str
    normalization: str | None


def prepare_reference_image(raw: bytes, *, max_bytes=MAX_IMAGE_BYTES,
                            max_pixels=MAX_IMAGE_PIXELS) -> PreparedImage:
    """Keep supported bytes; make an explicit lossless MPO primary-frame PNG.

    Original files are never edited, resized or dropped. Limits apply to both
    source and prepared bytes so conversion cannot evade the input policy.
    """
    byte_limit = min(max_bytes, MAX_IMAGE_BYTES)
    pixel_limit = min(max_pixels, MAX_IMAGE_PIXELS)
    if not isinstance(raw, bytes) or not raw or len(raw) > byte_limit:
        raise ReferenceImageError('Reference image exceeds the supported input byte limit')
    source_hash = sha256(raw).hexdigest()
    prepared = raw
    normalization = None
    try:
        with Image.open(io.BytesIO(raw)) as source:
            source_format = source.format
            if source_format not in {'PNG', 'JPEG', 'WEBP', 'MPO'}:
                raise ReferenceImageError('Reference image format is unsupported')
            if source.width * source.height > pixel_limit:
                raise ReferenceImageError('Reference image exceeds the supported pixel limit')
            source.seek(0)
            source.load()
            width, height = source.size
            if source_format == 'MPO':
                primary = ImageOps.exif_transpose(source).convert('RGB')
                width, height = primary.size
                output = io.BytesIO()
                primary.save(output, format='PNG')
                prepared = output.getvalue()
                mime_type = 'image/png'
                normalization = 'mpo-primary-frame-png/v1'
            else:
                mime_type = Image.MIME[source_format]
    except ReferenceImageError:
        raise
    except (OSError, SyntaxError, ValueError, EOFError, struct.error, Image.DecompressionBombError):
        raise ReferenceImageError('Reference image could not be decoded') from None
    if len(prepared) > byte_limit:
        raise ReferenceImageError('Prepared reference image exceeds the supported input byte limit')
    return PreparedImage(prepared, mime_type, width, height, source_hash,
                         sha256(prepared).hexdigest(), source_format, normalization)

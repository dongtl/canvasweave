"""Deterministic image tools with explicit dimensions and no business count preset."""
from __future__ import annotations

import io
import json
import math
from pathlib import PurePosixPath
import zipfile

from docx import Document
from PIL import Image, ImageDraw, ImageOps

from .art import _font, _png


def _geometry(width: int, height: int):
    if any(isinstance(x, bool) or not isinstance(x, int) or not 64 <= x <= 16384
           for x in (width, height)) or width * height > 30_000_000:
        raise ValueError('图像尺寸无效或超过处理上限')


def _photo(raw: bytes, size: tuple[int, int], fit: str):
    if fit not in {'contain', 'cover'}:
        raise ValueError('图片填充方式应为 contain 或 cover')
    with Image.open(io.BytesIO(raw)) as source:
        if source.width * source.height > 30_000_000:
            raise ValueError('源图片超过处理上限')
        source = ImageOps.exif_transpose(source).convert('RGBA')
        if fit == 'cover':
            return ImageOps.fit(source, size, method=Image.Resampling.LANCZOS)
        return ImageOps.contain(source, size, method=Image.Resampling.LANCZOS)


def _text(draw, text: str, box: tuple[int, int, int, int], max_size: int, color):
    if not text:
        return
    x, y, width, height = box
    for size in range(max(10, max_size), 9, -2):
        font = _font(size)
        lines = ['']
        for char in text:
            if char == '\n':
                lines.append('')
            elif lines[-1] and draw.textlength(lines[-1] + char, font=font) > width:
                lines.append(char)
            else:
                lines[-1] += char
        line_height = math.ceil(size * 1.3)
        if len(lines) * line_height <= height and all(draw.textlength(line, font=font) <= width for line in lines):
            for index, line in enumerate(lines):
                draw.text((x, y + index * line_height), line, font=font, fill=color)
            return
    raise ValueError('文字无法在当前版面中清晰放置，请缩短文字或增大尺寸')


def layout_image(raw: bytes, title: str = '', caption: str = '', *, width: int = 1080,
                 height: int = 1080, fit: str = 'contain', background: str = '#f6f6f2',
                 color: str = '#1e2530') -> bytes:
    """Compose at the requested size. Never stretch a finished square poster."""
    _geometry(width, height)
    margin = max(4, round(min(width, height) * .035))
    title_height = round(height * .15) if title else 0
    caption_height = round(height * .14) if caption else 0
    area = (width - 2 * margin, height - 2 * margin - title_height - caption_height)
    if min(area) < 1:
        raise ValueError('文字区域挤占了图片区域')
    photo = _photo(raw, area, fit)
    canvas = Image.new('RGB', (width, height), background)
    canvas.paste(photo, ((width - photo.width) // 2,
                        margin + title_height + (area[1] - photo.height) // 2), photo.getchannel('A'))
    draw = ImageDraw.Draw(canvas)
    _text(draw, title, (margin, margin, area[0], title_height), round(min(width, height) * .064), color)
    _text(draw, caption, (margin, height - margin - caption_height, area[0], caption_height),
          round(min(width, height) * .039), color)
    return _png(canvas)


def grid_images(images: list[bytes], *, columns: int = 3, cell_width: int = 1080,
                cell_height: int = 1080, fit: str = 'contain', background: str = '#ffffff') -> bytes:
    if not images or len(images) > 64 or isinstance(columns, bool) or not isinstance(columns, int) or not 1 <= columns <= 64:
        raise ValueError('拼图需要 1 至 64 张图片，列数为 1 至 64')
    _geometry(cell_width, cell_height)
    rows = math.ceil(len(images) / columns)
    _geometry(columns * cell_width, rows * cell_height)
    canvas = Image.new('RGB', (columns * cell_width, rows * cell_height), background)
    for index, raw in enumerate(images):
        photo = _photo(raw, (cell_width, cell_height), fit)
        canvas.paste(photo, ((index % columns) * cell_width + (cell_width - photo.width) // 2,
                            (index // columns) * cell_height + (cell_height - photo.height) // 2),
                     photo.getchannel('A'))
    return _png(canvas)


def export_assets(files: list[tuple[str, bytes]], text: str = '', manifest: list[dict] | None = None, *, locale: str | None = None) -> bytes:
    """Package the caller's explicit files only; never scan the whole task graph."""
    if len(files) > 64 or sum(len(raw) for _, raw in files) > 100 * 1024 * 1024:
        raise ValueError('导出文件数量或总大小超过限制')
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as archive:
        for index, (filename, raw) in enumerate(files, 1):
            name = PurePosixPath(filename.replace('\\', '/')).name
            name = ''.join(char if char not in '<>:"/\\|?*' and ord(char) >= 32 else '_' for char in name)
            archive.writestr(f'{index:02}-{name[:150] or "asset"}', raw)
        if text:
            document = Document()
            document.add_heading('Accompanying text' if locale == 'en' else '配套文案', 0)
            document.add_paragraph(text)
            body = io.BytesIO()
            document.save(body)
            archive.writestr('accompanying-text.docx' if locale == 'en' else '配套文案.docx', body.getvalue())
        archive.writestr('sources-and-versions.json' if locale == 'en' else '来源与版本.json', json.dumps(manifest or [], ensure_ascii=False, indent=2))
    return out.getvalue()

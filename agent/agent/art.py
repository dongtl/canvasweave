"""Deterministic compositing, pixel-scoped repairs and deliverables."""
from __future__ import annotations

import io
import json
import os
import zipfile
from PIL import Image, ImageDraw, ImageFont, ImageOps
from docx import Document


def _png(image: Image.Image) -> bytes:
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def paste_repair(base: Image.Image, edited: Image.Image, region: dict) -> Image.Image:
    vals = [region.get(k) for k in ("x", "y", "width", "height")]
    if any(not isinstance(v, (float, int)) or not 0 <= v <= 1 for v in vals) or vals[2] <= 0 or vals[3] <= 0 or vals[0]+vals[2] > 1 or vals[1]+vals[3] > 1:
        raise ValueError("Invalid repair region")
    x0, y0 = round(vals[0]*base.width), round(vals[1]*base.height)
    x1, y1 = round((vals[0]+vals[2])*base.width), round((vals[1]+vals[3])*base.height)
    out = base.copy()
    patch = edited.resize((x1 - x0, y1 - y0))
    out.paste(patch, (x0, y0))
    return out


def _font(size: int):
    path = os.getenv("AGENT_FONT_PATH")
    automatic = not path
    if not path:
        for candidate in ("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", "C:/Windows/Fonts/NotoSansSC-VF.ttf", "C:/Windows/Fonts/arial.ttf"):
            if os.path.isfile(candidate):
                path = candidate
                break
    if not path:
        raise ValueError("Configure AGENT_FONT_PATH to a licensed Noto font")
    font = ImageFont.truetype(path, size)
    if automatic:
        # Noto Sans SC's variable file defaults to Thin, unlike its regular static font.
        try:
            if b'Regular' in font.get_variation_names():
                font.set_variation_by_name('Regular')
        except OSError:
            pass  # Static fonts do not expose variation names.
    return font


def _fit(draw, value: str, max_width: int, max_size: int, min_size: int):
    for size in range(max_size, min_size - 1, -2):
        font = _font(size)
        if draw.textlength(value, font=font) <= max_width:
            return font
    raise ValueError("Text exceeds layout minimum font size")


def layout_card(image: bytes, title: str, caption: str) -> bytes:
    with Image.open(io.BytesIO(image)) as source:
        if source.width * source.height > 30_000_000:
            raise ValueError("Image dimensions exceed limit")
        photo = ImageOps.contain(ImageOps.exif_transpose(source).convert("RGB"), (1000, 770))
    canvas = Image.new("RGB", (1080, 1080), (246, 246, 242))
    draw = ImageDraw.Draw(canvas)
    draw.text((40, 55), title, font=_fit(draw, title, 1000, 72, 34), fill=(30, 37, 48))
    canvas.paste(photo, ((1080-photo.width)//2, 185+(770-photo.height)//2))
    draw = ImageDraw.Draw(canvas)
    draw.text((40, 985), caption, font=_fit(draw, caption, 1000, 42, 22), fill=(30, 37, 48))
    return _png(canvas)


def make_grid(cards: list[bytes]) -> bytes:
    if len(cards) != 9:
        raise ValueError("Grid requires nine cards")
    grid = Image.new("RGB", (3240, 3240), "white")
    for i, raw in enumerate(cards):
        with Image.open(io.BytesIO(raw)) as image:
            grid.paste(image.convert("RGB").resize((1080, 1080)), ((i % 3)*1080, (i // 3)*1080))
    return _png(grid)


def export_bundle(mode: str, cards: list[bytes], post_text: str, manifest: list[dict]) -> bytes:
    if mode not in ("grid", "series") or (mode == "grid" and len(cards) != 9) or (mode == "series" and len(cards) not in (3, 6, 9)):
        raise ValueError("Invalid deliverable mode or count")
    doc = Document()
    doc.add_heading("配套文案", 0)
    doc.add_paragraph(post_text)
    body = io.BytesIO()
    doc.save(body)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        if mode == "grid":
            z.writestr("九宫格合图.png", make_grid(cards))
        else:
            for i, card in enumerate(cards, 1):
                z.writestr(f"A{i:02}.png", card)
        z.writestr("配套文案.docx", body.getvalue())
        z.writestr("来源与版本.json", json.dumps({"mode": mode, "images": manifest}, ensure_ascii=False, indent=2))
    return out.getvalue()

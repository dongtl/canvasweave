"""Bounded source extraction with stable block and embedded bitmap locations."""
from __future__ import annotations

import io
import posixpath
import zipfile
from dataclasses import dataclass, field
from xml.etree import ElementTree as ET

from PIL import Image

MAX_DOWNLOAD = 25 * 1024 * 1024
MAX_EXPANDED = 250 * 1024 * 1024
MAX_PAGES = 200
MAX_PIXELS = 30_000_000
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


@dataclass
class ExtractedImage:
    data: bytes
    page: int
    location_type: str
    filename: str


@dataclass
class Extraction:
    blocks: list[dict]
    images: list[ExtractedImage] = field(default_factory=list)
    limitations: list[str] = field(default_factory=list)
    status: str = "complete"


def _archive(raw: bytes) -> zipfile.ZipFile:
    z = zipfile.ZipFile(io.BytesIO(raw))
    infos = z.infolist()
    if len(infos) > 5000 or sum(i.file_size for i in infos) > MAX_EXPANDED:
        raise ValueError("Office archive exceeds limits")
    for i in infos:
        if i.filename.startswith("/") or "\\" in i.filename or ".." in i.filename.split("/") or i.file_size > MAX_EXPANDED:
            raise ValueError("Unsafe archive path")
        if i.compress_size and i.file_size / i.compress_size > 200:
            raise ValueError("Office archive compression ratio exceeds limit")
    return z


def _relations(z: zipfile.ZipFile, entry: str) -> dict[str, str]:
    parent, name = posixpath.split(entry)
    relpath = posixpath.join(parent, "_rels", name + ".rels")
    if relpath not in z.namelist():
        return {}
    result = {}
    for r in ET.fromstring(z.read(relpath)):
        if r.attrib.get("TargetMode") == "External":
            continue
        target = r.attrib.get("Target", "")
        if target.startswith("/"):
            path = target.lstrip("/")
        else:
            path = posixpath.normpath(posixpath.join(parent, target))
        if path in z.namelist():
            result[r.attrib["Id"]] = path
    return result


def _image(raw: bytes, page: int, location: str, filename: str) -> ExtractedImage:
    with Image.open(io.BytesIO(raw)) as im:
        if im.width * im.height > MAX_PIXELS:
            raise ValueError("Image dimensions exceed limit")
        im.load()
        if im.format not in ("PNG", "JPEG", "WEBP"):
            out = io.BytesIO()
            im.convert("RGBA").save(out, format="PNG")
            raw = out.getvalue()
            filename = posixpath.splitext(filename)[0] + ".png"
    return ExtractedImage(raw, page, location, filename)


def image_media_type(raw: bytes) -> str:
    with Image.open(io.BytesIO(raw)) as image:
        if image.format not in ('PNG', 'JPEG', 'WEBP'):
            raise ValueError('Extracted bitmap is not in a supported format')
        return Image.MIME[image.format]


def _pdf_image_bytes(picture) -> bytes:
    # pypdf's exported JPEG is recompressed. Keep the embedded DCT bytes when
    # there is no PDF-specific mask, decode or colour transform to apply.
    reference = picture.indirect_reference
    if reference is not None:
        obj = reference.get_object()
        filters = obj.get('/Filter') or []
        if isinstance(filters, str): filters = [filters]
        if ('/DCTDecode' in filters and obj.get('/ColorSpace') in ('/DeviceRGB', '/DeviceGray')
                and not any(key in obj for key in ('/SMask', '/Mask', '/Decode', '/DecodeParms'))):
            raw = obj.get_data()
            with Image.open(io.BytesIO(raw)) as image:
                if image.format == 'JPEG' and image.mode in ('RGB', 'L'):
                    return raw
    return picture.data


def _pptx(raw: bytes) -> Extraction:
    with _archive(raw) as z:
        rels = _relations(z, "ppt/presentation.xml")
        root = ET.fromstring(z.read("ppt/presentation.xml"))
        rid = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
        embed = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed"
        slide_tag = "{http://schemas.openxmlformats.org/presentationml/2006/main}sldId"
        text_tag = "{http://schemas.openxmlformats.org/drawingml/2006/main}t"
        blip_tag = "{http://schemas.openxmlformats.org/drawingml/2006/main}blip"
        order = [rels[e.attrib[rid]] for e in root.iter(slide_tag) if e.attrib.get(rid) in rels]
        if len(order) > MAX_PAGES:
            raise ValueError("Too many slides")
        blocks, images = [], []
        for page, path in enumerate(order, 1):
            slide = ET.fromstring(z.read(path))
            blocks.append({"index": page, "page": page, "text": "\n".join((e.text or "") for e in slide.iter(text_tag))})
            local = _relations(z, path)
            for n, blip in enumerate(slide.iter(blip_tag), 1):
                target = local.get(blip.attrib.get(embed))
                if target:
                    try:
                        images.append(_image(z.read(target), page, "slide", posixpath.basename(target)))
                    except (OSError, ValueError):
                        continue
        return Extraction(blocks, images, ["PPTX vector art, cropping and layout are not rendered."])


_WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_MC = "{http://schemas.openxmlformats.org/markup-compatibility/2006}"
_ALTERNATE_CONTENT = _MC + "AlternateContent"
_DOCX_EXTRACTION_NAMESPACES = frozenset({
    _WORD[1:-1],
    "http://schemas.openxmlformats.org/drawingml/2006/main",
    "http://schemas.openxmlformats.org/drawingml/2006/picture",
    "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
    "urn:schemas-microsoft-com:vml",
})
_DOCX_IMAGE_REFERENCES = {
    "{http://schemas.openxmlformats.org/drawingml/2006/main}blip": _REL + "embed",
    "{urn:schemas-microsoft-com:vml}imagedata": _REL + "id",
}


def _docx_xml(raw):
    """Resolve alternate markup before indexing paragraphs and image placements."""
    xml = ET.iterparse(io.BytesIO(raw), events=("start-ns", "start", "end"))
    scopes = [{}]
    declarations = {}
    compatible_choices = set()
    unresolved_wrappers = set()
    for event, element in xml:
        if event == "start-ns":
            prefix, uri = element
            declarations[prefix] = uri
        elif event == "start":
            scope = scopes[-1] | declarations if declarations else scopes[-1]
            declarations.clear()
            scopes.append(scope)
            if element.tag == _MC + "Choice":
                requires = element.get("Requires", "").split()
                if requires and all(scope.get(prefix) in _DOCX_EXTRACTION_NAMESPACES for prefix in requires):
                    compatible_choices.add(element)
        else:
            scopes.pop()
            if element.tag == _ALTERNATE_CONTENT:
                choice = next((child for child in element if child in compatible_choices), None)
                if choice is None:
                    choice = element.find(_MC + "Fallback")
                compatible_choices.difference_update(element)
                if choice is None:
                    unresolved_wrappers.add(element)
                    element[:] = []
                else:
                    element[:] = list(choice)
            elif any(child.tag == _ALTERNATE_CONTENT for child in element):
                # Flatten resolved branches. Empty unresolved wrappers mark omissions
                # only if their enclosing branch survives selection.
                element[:] = [item for child in element for item in (
                    list(child) if child.tag == _ALTERNATE_CONTENT and child not in unresolved_wrappers else (child,)
                )]
    return xml.root


def _docx_parts(z, body, relations, omissions):
    yield "word/document.xml", "paragraph", body, relations
    reference_tags = {
        _WORD + "headerReference": ("header", _WORD + "hdr"),
        _WORD + "footerReference": ("footer", _WORD + "ftr"),
    }
    sections = [section for para in body.iter(_WORD + "p")
                for section in para.findall(f"{_WORD}pPr/{_WORD}sectPr")]
    sections.extend(body.findall(_WORD + "sectPr"))
    seen = set()
    for section_index, section in enumerate(sections, 1):
        for reference in section:
            if reference.tag not in reference_tags:
                continue
            location, root_tag = reference_tags[reference.tag]
            part = relations.get(reference.get(_REL + "id"))
            if part is None:
                omissions.append(f"DOCX section {section_index} references an unavailable {location} part.")
                continue
            part_key = (location, part)
            if part_key in seen:
                continue
            seen.add(part_key)
            try:
                root = _docx_xml(z.read(part))
                if root.tag != root_tag:
                    raise ValueError("Unexpected DOCX part")
                local_relations = _relations(z, part)
            except (ET.ParseError, KeyError, ValueError):
                omissions.append(f"DOCX {location} part {part} could not be read.")
                continue
            yield part, location, root, local_relations


def _docx_paragraph_content(paragraph):
    """Visit this paragraph's content; nested text-box paragraphs own their content."""
    pending = list(reversed(paragraph))
    while pending:
        element = pending.pop()
        if element.tag == _WORD + "p":
            continue
        yield element
        pending.extend(reversed(element))


def _docx(raw: bytes) -> Extraction:
    with _archive(raw) as z:
        entry = "word/document.xml"
        body = _docx_xml(z.read(entry)).find(_WORD + "body")
        if body is None:
            raise ValueError("DOCX body missing")
        blocks, images, omissions = [], [], []
        for part, location, root, rels in _docx_parts(z, body, _relations(z, entry), omissions):
            if next(root.iter(_ALTERNATE_CONTENT), None) is not None:
                omissions.append(f"DOCX compatibility content in {part} was omitted because "
                                 "no supported branch or fallback was available.")
            for para in root.iter(_WORD + "p"):
                index = len(blocks) + 1
                if index > 5000:
                    raise ValueError("Too many document paragraphs")
                text = []
                for element in _docx_paragraph_content(para):
                    if element.tag == _WORD + "t":
                        text.append(element.text or "")
                    elif element.tag == _WORD + "tab":
                        text.append("\t")
                    elif element.tag in (_WORD + "br", _WORD + "cr"):
                        text.append("\n")
                block = {"index": index, "text": "".join(text)}
                if location != "paragraph":
                    block.update(locationType=location, sourcePart=part)
                blocks.append(block)
                for element in _docx_paragraph_content(para):
                    relation_attribute = _DOCX_IMAGE_REFERENCES.get(element.tag)
                    if relation_attribute is None:
                        continue
                    target = rels.get(element.get(relation_attribute))
                    if target is not None:
                        try:
                            images.append(_image(z.read(target), index, location, posixpath.basename(target)))
                            continue
                        except (OSError, ValueError):
                            pass
                    omissions.append(f"DOCX image at block {index} in {part} was unavailable or unsupported.")
        limitations = ["DOCX block index identifies a source paragraph, including table cells, headers and "
                       "footers. It does not identify a physical page.", *omissions]
        return Extraction(blocks, images, limitations, "needs_visual_review" if omissions else "complete")


def _pdf(raw: bytes) -> Extraction:
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(raw), strict=False)
    if len(reader.pages) > MAX_PAGES:
        raise ValueError("Too many PDF pages")
    blocks, images, limitations = [], [], []
    for index, page in enumerate(reader.pages, 1):
        text = page.extract_text() or ""
        blocks.append({"index": index, "page": index, "text": text})
        for pic in page.images:
            try:
                images.append(_image(_pdf_image_bytes(pic), index, "pdf_page_image", pic.name))
            except (OSError, ValueError):
                continue
        if not text.strip():
            if float(page.mediabox.width) * float(page.mediabox.height) * 2.25 > MAX_PIXELS:
                raise ValueError("PDF page render dimensions exceed limit")
            import pypdfium2 as pdfium
            doc = pdfium.PdfDocument(raw)
            bitmap = doc[index - 1].render(scale=1.5).to_pil()
            out = io.BytesIO()
            bitmap.save(out, format="PNG")
            images.append(_image(out.getvalue(), index, "scanned_page", f"page-{index}.png"))
            limitations.append(f"Page {index} has no extractable text; visual review is required.")
    status = "needs_visual_review" if limitations and all(not b["text"].strip() for b in blocks) else "complete"
    return Extraction(blocks, images, limitations, status)


def extract_document(filename: str, raw: bytes) -> Extraction:
    if len(raw) > MAX_DOWNLOAD:
        raise ValueError("Source download exceeds limit")
    name = filename.lower()
    if name.endswith(".pptx"):
        return _pptx(raw)
    if name.endswith(".docx"):
        return _docx(raw)
    if name.endswith(".pdf"):
        return _pdf(raw)
    if name.endswith((".png", ".jpg", ".jpeg", ".webp")):
        return Extraction([], [_image(raw, 1, "source_image", filename)], ["Image has no text extraction; visual review is required."], "needs_visual_review")
    raise ValueError("Unsupported source type")

"""Synthetic Office, PDF and bitmap inputs for the public upload contract."""
from __future__ import annotations
import hashlib
import io
import json
from pathlib import Path
import sys
import zipfile

from docx import Document
from docx.shared import Inches
from PIL import Image, ImageDraw
from pypdf import PdfWriter
from pypdf.generic import (DecodedStreamObject, DictionaryObject,
                          EncodedStreamObject, NameObject, NumberObject)

out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
sha = lambda raw: hashlib.sha256(raw).hexdigest()


def picture(color, shape, fmt):
    image = Image.new('RGB', (640, 480), 'white')
    draw = ImageDraw.Draw(image)
    if shape == 'circle': draw.ellipse((190, 110, 450, 370), fill=color)
    else: draw.rectangle((190, 110, 450, 370), fill=color)
    raw = io.BytesIO()
    image.save(raw, fmt, **({'lossless': True} if fmt == 'WEBP' else {}))
    return raw.getvalue()


blue = picture('#2468ca', 'circle', 'PNG')
orange = picture('#e98026', 'square', 'PNG')
blue_jpg = picture('#2468ca', 'circle', 'JPEG')
orange_jpg = picture('#e98026', 'square', 'JPEG')
(out / 'blue.png').write_bytes(blue)
(out / 'blue.jpg').write_bytes(blue_jpg)
webp = picture('#2468ca', 'circle', 'WEBP')
(out / 'blue.webp').write_bytes(webp)

document = Document()
for label, raw in [('PAGE_ONE_ORANGE_DO_NOT_USE', orange), ('PAGE_TWO_BLUE_REFERENCE', blue)]:
    document.add_paragraph(label)
    document.add_picture(io.BytesIO(raw), width=Inches(4))
document.save(out / 'two-pictures.docx')

# Standard Open XML relationships deliberately use slide names in reverse numeric
# order: the presentation's slide list, rather than ZIP/file ordering, is authoritative.
with zipfile.ZipFile(out / 'two-slides.pptx', 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', '''<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide9.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>''')
    archive.writestr('_rels/.rels', '''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>''')
    archive.writestr('ppt/presentation.xml', '''<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>''')
    archive.writestr('ppt/_rels/presentation.xml.rels', '''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide9.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>''')
    for number, label, raw in [(9, 'PAGE_ONE_ORANGE_DO_NOT_USE', orange), (2, 'PAGE_TWO_BLUE_REFERENCE', blue)]:
        archive.writestr(f'ppt/slides/slide{number}.xml', f'''<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{label}</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:nvPicPr><p:cNvPr id="3" name="reference"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="pic"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="1000000" y="1500000"/><a:ext cx="6400000" cy="4800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>''')
        archive.writestr(f'ppt/slides/_rels/slide{number}.xml.rels', f'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="pic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image{number}.png"/></Relationships>''')
        archive.writestr(f'ppt/media/image{number}.png', raw)

writer = PdfWriter()
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
font_ref = writer._add_object(font)
for label, raw in [('PAGE_ONE_ORANGE_DO_NOT_USE', orange_jpg), ('PAGE_TWO_BLUE_REFERENCE', blue_jpg)]:
    page = writer.add_blank_page(width=640, height=560)
    image = EncodedStreamObject()
    image._data = raw
    image.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Image'),
                  NameObject('/Width'): NumberObject(640), NameObject('/Height'): NumberObject(480),
                  NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8),
                  NameObject('/Filter'): NameObject('/DCTDecode')})
    image_ref = writer._add_object(image)
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font_ref}),
        NameObject('/XObject'): DictionaryObject({NameObject('/Im1'): image_ref})})
    stream = DecodedStreamObject()
    stream.set_data(f'BT /F1 18 Tf 20 525 Td ({label}) Tj ET\nq 640 0 0 480 0 0 cm /Im1 Do Q'.encode('ascii'))
    page[NameObject('/Contents')] = writer._add_object(stream)
writer.write(out / 'two-pages.pdf')
with Image.open(io.BytesIO(blue)) as image:
    image.save(out / 'scan.pdf', 'PDF')

cases = [
    {'file': 'two-pictures.docx', 'mime': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'imageHashes': [sha(orange), sha(blue)], 'text': 'PAGE_TWO_BLUE_REFERENCE'},
    {'file': 'two-slides.pptx', 'mime': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'imageHashes': [sha(orange), sha(blue)], 'text': 'PAGE_TWO_BLUE_REFERENCE', 'pages': [1, 2]},
    {'file': 'two-pages.pdf', 'mime': 'application/pdf', 'imageHashes': [sha(orange_jpg), sha(blue_jpg)], 'text': 'PAGE_TWO_BLUE_REFERENCE', 'pages': [1, 2]},
    {'file': 'scan.pdf', 'mime': 'application/pdf', 'needsVisualReview': True, 'location': 'scanned_page'},
    {'file': 'blue.png', 'mime': 'image/png', 'imageHashes': [sha(blue)], 'needsVisualReview': True},
    {'file': 'blue.jpg', 'mime': 'image/jpeg', 'imageHashes': [sha(blue_jpg)], 'needsVisualReview': True},
    {'file': 'blue.webp', 'mime': 'image/webp', 'imageHashes': [sha(webp)], 'needsVisualReview': True},
]
for case in cases: case['sha256'] = sha((out / case['file']).read_bytes())
(out / 'manifest.json').write_text(json.dumps({'cases': cases}, indent=2), encoding='utf-8')
print('Synthetic upload matrix ready.')

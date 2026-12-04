import io
import json
import unittest
import zipfile
from copy import deepcopy
from unittest.mock import Mock

from docx import Document
from docx.oxml import parse_xml
from docx.oxml.ns import qn
from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject, EncodedStreamObject, NumberObject

from agent.extract import extract_document
from agent.planning import validate_plan
from agent.art import paste_repair, make_grid, export_bundle
from agent.workflow import execution_order


def png(color=(220, 20, 20), size=(32, 32)):
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="PNG")
    return out.getvalue()


class CoreTests(unittest.TestCase):
    def test_pdf_retains_rgb_jpeg_bytes_but_applies_transparency_masks(self):
        buffer=io.BytesIO();Image.new('RGB',(32,32),'blue').save(buffer,'JPEG');jpeg=buffer.getvalue()
        for masked in (False,True):
            with self.subTest(masked=masked):
                writer=PdfWriter();page=writer.add_blank_page(width=32,height=32)
                image=EncodedStreamObject();image._data=jpeg
                image.update({NameObject('/Type'):NameObject('/XObject'),NameObject('/Subtype'):NameObject('/Image'),
                    NameObject('/Width'):NumberObject(32),NameObject('/Height'):NumberObject(32),
                    NameObject('/ColorSpace'):NameObject('/DeviceRGB'),NameObject('/BitsPerComponent'):NumberObject(8),
                    NameObject('/Filter'):NameObject('/DCTDecode')})
                if masked:
                    mask=DecodedStreamObject();mask.set_data((b'\x00'*16+b'\xff'*16)*32)
                    mask.update({NameObject('/Type'):NameObject('/XObject'),NameObject('/Subtype'):NameObject('/Image'),
                        NameObject('/Width'):NumberObject(32),NameObject('/Height'):NumberObject(32),
                        NameObject('/ColorSpace'):NameObject('/DeviceGray'),NameObject('/BitsPerComponent'):NumberObject(8)})
                    image[NameObject('/SMask')]=writer._add_object(mask)
                page[NameObject('/Resources')]=DictionaryObject({NameObject('/XObject'):DictionaryObject({NameObject('/Im1'):writer._add_object(image)})})
                content=DecodedStreamObject();content.set_data(b'q 32 0 0 32 0 0 cm /Im1 Do Q')
                page[NameObject('/Contents')]=writer._add_object(content)
                pdf=io.BytesIO();writer.write(pdf)
                result=extract_document('image.pdf',pdf.getvalue())
                actual=next(image.data for image in result.images if image.location_type=='pdf_page_image')
                if not masked:self.assertEqual(actual,jpeg)
                else:
                    with Image.open(io.BytesIO(actual)) as decoded:
                        self.assertEqual(decoded.mode,'RGBA')
                        self.assertEqual(decoded.getchannel('A').getextrema(),(0,255))

    def test_pdf_extracts_page_text_with_citable_index(self):
        writer = PdfWriter()
        page = writer.add_blank_page(width=200, height=200)
        font = writer._add_object(DictionaryObject({NameObject("/Type"):NameObject("/Font"),
            NameObject("/Subtype"):NameObject("/Type1"),NameObject("/BaseFont"):NameObject("/Helvetica")}))
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"):DictionaryObject({NameObject("/F1"):font})})
        stream = DecodedStreamObject(); stream.set_data(b"BT /F1 12 Tf 20 100 Td (Source evidence) Tj ET")
        page[NameObject("/Contents")] = writer._add_object(stream)
        out = io.BytesIO(); writer.write(out)
        result = extract_document("source.pdf", out.getvalue())
        self.assertEqual(result.blocks, [{"index":1,"page":1,"text":"Source evidence"}])

    def test_pptx_extracts_slide_text_and_original_image_with_page(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as z:
            z.writestr("ppt/presentation.xml", '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>')
            z.writestr("ppt/_rels/presentation.xml.rels", '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>')
            z.writestr("ppt/slides/slide1.xml", '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><a:t>自有工厂</a:t><a:blip r:embed="rId2"/></p:sld>')
            z.writestr("ppt/slides/_rels/slide1.xml.rels", '<Relationships><Relationship Id="rId2" Target="../media/image1.png"/></Relationships>')
            z.writestr("ppt/media/image1.png", png())
        result = extract_document("brief.pptx", out.getvalue())
        self.assertEqual(result.blocks, [{"index": 1, "page": 1, "text": "自有工厂"}])
        self.assertEqual(result.images[0].page, 1)
        self.assertEqual(result.images[0].data, png())

    def test_docx_extracts_table_text_and_image_block(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as z:
            z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>产能一百</w:t></w:r><a:blip r:embed="rId3"/></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
            z.writestr("word/_rels/document.xml.rels", '<Relationships><Relationship Id="rId3" Target="media/image1.png"/></Relationships>')
            z.writestr("word/media/image1.png", png())
        result = extract_document("brief.docx", out.getvalue())
        self.assertEqual(result.blocks[0], {"index": 1, "text": "产能一百"})
        self.assertEqual(result.images[0].page, 1)

    def test_docx_keeps_body_order_then_shared_header_and_footer_evidence(self):
        document = Document()
        body = document.add_paragraph('Body text')
        body.add_run().add_picture(io.BytesIO(png()))
        section = document.sections[0]
        header = section.header.paragraphs[0]
        header.text = 'Header company identity'
        header.add_run().add_picture(io.BytesIO(png((30, 60, 100))))
        footer = section.footer.paragraphs[0]
        footer.text = 'Footer contact number'
        footer.add_run().add_picture(io.BytesIO(png((90, 40, 60))))
        next_section = document.add_section()
        for tag in ('w:headerReference', 'w:footerReference'):
            next_section._sectPr.insert(0, deepcopy(document.sections[0]._sectPr.find(qn(tag))))
        document.add_paragraph('Second section')
        out = io.BytesIO()
        document.save(out)
        result = extract_document('brand.docx', out.getvalue())

        self.assertEqual(result.status, 'complete')
        self.assertEqual([b for b in result.blocks if b['text']], [
            {'index': 1, 'text': 'Body text'},
            {'index': 3, 'text': 'Second section'},
            {'index': 4, 'text': 'Header company identity',
             'locationType': 'header', 'sourcePart': 'word/header1.xml'},
            {'index': 5, 'text': 'Footer contact number',
             'locationType': 'footer', 'sourcePart': 'word/footer1.xml'},
        ])
        self.assertEqual([(image.page, image.location_type, image.data) for image in result.images], [
            (1, 'paragraph', png()),
            (4, 'header', png((30, 60, 100))),
            (5, 'footer', png((90, 40, 60))),
        ])

    def test_docx_selects_one_compatibility_branch_per_image_placement(self):
        drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
        namespaces = (
            'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
            f'xmlns:a="{drawing}" xmlns:v="urn:schemas-microsoft-com:vml" '
            'xmlns:feature="urn:unsupported-feature"'
        )
        modern = '<w:r><w:drawing><a:blip r:embed="rIdLogo"/></w:drawing></w:r>'
        legacy = '<w:r><w:pict><v:imagedata r:id="rIdLogo"/></w:pict></w:r>'
        unavailable = '<w:r><w:drawing><a:blip r:embed="rIdMissing"/></w:drawing></w:r>'
        discarded = ('<mc:AlternateContent><mc:Choice Requires="feature">'
                     f'{unavailable}</mc:Choice></mc:AlternateContent>')
        footer_fallback = f'<w:p>{legacy}<w:r><w:t>Footer fallback</w:t></w:r></w:p>'
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as archive:
            archive.writestr('word/document.xml', f'''
                <w:document {namespaces}><w:body>
                  <w:p><mc:AlternateContent>
                    <mc:Choice Requires="a">{modern}</mc:Choice>
                    <mc:Fallback>{legacy}{discarded}</mc:Fallback>
                  </mc:AlternateContent></w:p>
                  <w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/>
                    <w:footerReference w:type="default" r:id="rIdFooter"/></w:sectPr>
                </w:body></w:document>''')
            archive.writestr('word/header1.xml', f'''
                <w:hdr {namespaces}><w:p>
                  <mc:AlternateContent>
                    <mc:Choice Requires="a feature">{unavailable}</mc:Choice>
                    <mc:Choice xmlns:feature="{drawing}" Requires="feature">
                      {modern}<w:r><w:t>Header choice</w:t></w:r>
                    </mc:Choice>
                    <mc:Choice Requires="a">{unavailable}</mc:Choice>
                    <mc:Fallback>{legacy}</mc:Fallback>
                  </mc:AlternateContent>
                  {modern}
                </w:p></w:hdr>''')
            archive.writestr('word/footer1.xml', f'''
                <w:ftr {namespaces}>
                  <mc:AlternateContent>
                    <mc:Choice Requires="a feature">
                      <w:p>{unavailable}<w:r><w:t>Unsupported choice</w:t></w:r></w:p>
                    </mc:Choice>
                    <mc:Fallback>{footer_fallback}</mc:Fallback>
                  </mc:AlternateContent>
                </w:ftr>''')
            archive.writestr('word/_rels/document.xml.rels', '''
                <Relationships>
                  <Relationship Id="rIdHeader" Target="header1.xml"/>
                  <Relationship Id="rIdFooter" Target="footer1.xml"/>
                  <Relationship Id="rIdLogo" Target="media/document.png"/>
                </Relationships>''')
            for part, color in [('document', 'red'), ('header1', 'blue'), ('footer1', 'green')]:
                if part != 'document':
                    archive.writestr(f'word/_rels/{part}.xml.rels', f'''
                        <Relationships>
                          <Relationship Id="rIdLogo" Target="media/{part}.png"/>
                        </Relationships>''')
                archive.writestr(f'word/media/{part}.png', png(color))

        result = extract_document('compatibility.docx', out.getvalue())
        self.assertEqual([(image.page, image.location_type, image.data) for image in result.images], [
            (1, 'paragraph', png('red')),
            (2, 'header', png('blue')),
            (2, 'header', png('blue')),
            (3, 'footer', png('green')),
        ])
        self.assertEqual([block['text'] for block in result.blocks], ['', 'Header choice', 'Footer fallback'])
        self.assertEqual(result.status, 'complete')

    def test_docx_reports_unresolved_compatibility_content_in_each_active_part(self):
        compatibility = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
        unsupported = 'http://schemas.microsoft.com/office/drawing/2010/main'
        drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
        for part in ('word/document.xml', 'word/header1.xml', 'word/footer1.xml'):
            with self.subTest(part=part):
                document = Document()
                document.add_paragraph('Visible body text')
                section = document.sections[0]
                if part == 'word/header1.xml':
                    paragraph = section.header.paragraphs[0]
                elif part == 'word/footer1.xml':
                    paragraph = section.footer.paragraphs[0]
                else:
                    paragraph = document.add_paragraph()
                paragraph.text = 'Compatibility text'
                paragraph.add_run().add_picture(io.BytesIO(png()))

                markup = f'''
                    <mc:AlternateContent xmlns:mc="{compatibility}" xmlns:a14="{unsupported}">
                      <mc:Choice Requires="a14" />
                    </mc:AlternateContent>'''
                if part != 'word/header1.xml':
                    # The unsupported content is nested inside a selected outer branch.
                    markup = f'''
                        <mc:AlternateContent xmlns:mc="{compatibility}" xmlns:a="{drawing}">
                          <mc:Choice Requires="a">{markup}</mc:Choice>
                        </mc:AlternateContent>'''
                wrapper = parse_xml(markup)
                paragraph._p.addprevious(wrapper)
                wrapper.findall(f'.//{{{compatibility}}}Choice')[-1].append(paragraph._p)
                out = io.BytesIO()
                document.save(out)

                result = extract_document('unsupported.docx', out.getvalue())
                self.assertEqual([block['text'] for block in result.blocks], ['Visible body text'])
                self.assertEqual(result.images, [])
                self.assertEqual(result.status, 'needs_visual_review')
                self.assertTrue(any(part in note and 'no supported branch or fallback' in note
                                    for note in result.limitations), result.limitations)

    def test_plan_rejects_quote_absent_from_source(self):
        plan = {"facts": [{"id":"f1","text":"自有工厂","sourceId":"s1","block":1,"quote":"虚构资质"}], "postText":"简介", "cards":[{"title":"工厂","caption":"自有工厂","prompt":"factory","sourceIds":["s1"],"strategy":"preserve","factIds":["f1"]}]}
        with self.assertRaisesRegex(ValueError, "quote"):
            validate_plan(plan, 1, {"s1": [{"index": 1, "text": "自有工厂"}]}, {"s1"})

    def test_plan_rejects_copy_too_long_before_image_generation(self):
        plan = {"facts":[{"id":"f1","text":"自有工厂","sourceId":"s1","block":1,"quote":"自有工厂"}],
                "postText":"正文","cards":[{"title":"过长标题"*5,"caption":"自有工厂","prompt":"photo","sourceIds":[],
                    "strategy":"generate","factIds":["f1"]}]}
        with self.assertRaisesRegex(ValueError, "title"):
            validate_plan(plan, 1, {"s1":[{"index":1,"text":"自有工厂"}]}, set())

    def test_repair_keeps_every_pixel_outside_region(self):
        base = Image.new("RGB", (20, 20), (10, 20, 30))
        edit = Image.new("RGB", (20, 20), (200, 100, 50))
        repaired = paste_repair(base, edit, {"x":.25,"y":.25,"width":.5,"height":.5})
        self.assertEqual(repaired.getpixel((0, 0)), (10, 20, 30))
        self.assertEqual(repaired.getpixel((19, 19)), (10, 20, 30))
        self.assertEqual(repaired.getpixel((10, 10)), (200, 100, 50))

    def test_grid_and_series_bundles_have_distinct_final_images(self):
        cards = [png((i * 15, 0, 0), (1080, 1080)) for i in range(9)]
        grid = make_grid(cards)
        self.assertEqual(Image.open(io.BytesIO(grid)).size, (3240, 3240))
        for mode, expected in (("grid", 1), ("series", 9)):
            data = export_bundle(mode, cards, "正文", [])
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                self.assertEqual(len([n for n in z.namelist() if n.endswith('.png')]), expected)
                self.assertTrue(any(n.endswith('.docx') for n in z.namelist()))

    def test_check_node_precedes_image_and_failure_blocks_downstream(self):
        graph = {"nodes": [{"id": n, "type": t, "data": {"label": n}} for n,t in [("s","source"),("r","review"),("i","image")]], "edges": [{"sourceNodeID":"s","targetNodeID":"r"},{"sourceNodeID":"r","targetNodeID":"i"}]}
        self.assertEqual(execution_order(graph, ["i"]), ["s", "r", "i"])

    def test_running_from_review_includes_downstream_export(self):
        graph = {"nodes": [{"id":n,"type":t} for n,t in [("p","plan"),("r","review"),("e","export")]],
                 "edges":[{"sourceNodeID":"p","targetNodeID":"r"},{"sourceNodeID":"r","targetNodeID":"e"}]}
        self.assertEqual(execution_order(graph, ["r"]), ["p","r","e"])


if __name__ == "__main__": unittest.main()

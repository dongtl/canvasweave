import io
import unittest

from docx import Document
from docx.oxml import OxmlElement, parse_xml
from PIL import Image

from agent.extract import extract_document


def bitmap():
    out = io.BytesIO()
    Image.new('RGB', (16, 16), 'blue').save(out, 'PNG')
    return out.getvalue()


def extract(document):
    out = io.BytesIO()
    document.save(out)
    return extract_document('paragraphs.docx', out.getvalue())


def textbox(paragraph):
    run = parse_xml('''
        <w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
             xmlns:v="urn:schemas-microsoft-com:vml">
          <w:pict><v:shape id="TextBox1" style="width:150pt;height:75pt">
            <v:textbox><w:txbxContent/></v:textbox>
          </v:shape></w:pict>
        </w:r>''')
    paragraph._p.append(run)
    return run.find('.//{http://schemas.openxmlformats.org/wordprocessingml/2006/main}txbxContent')


class DocxParagraphTests(unittest.TestCase):
    def test_explicit_tabs_and_line_breaks_keep_adjacent_source_values_separate(self):
        document = Document()
        paragraph = document.add_paragraph('Brand\tContact\nAlpha\t555-0100')
        run = paragraph.add_run()
        run._r.append(OxmlElement('w:cr'))
        run.add_text('Next record')

        self.assertEqual(extract(document).blocks, [
            {'index': 1, 'text': 'Brand\tContact\nAlpha\t555-0100\nNext record'},
        ])

    def test_nested_textbox_content_belongs_only_to_its_own_paragraph_in_each_part(self):
        raw = bitmap()
        for location in ('paragraph', 'header', 'footer'):
            with self.subTest(location=location):
                document = Document()
                if location == 'paragraph':
                    container = document
                    outer = container.add_paragraph()
                else:
                    container = getattr(document.sections[0], location)
                    outer = container.paragraphs[0]
                outer.text = 'Before. '
                box = textbox(outer)
                inner = container.add_paragraph('Text box brand fact')
                inner.add_run().add_picture(io.BytesIO(raw))
                box.append(inner._p)
                outer.add_run(' After.')

                result = extract(document)
                expected = [
                    {'index': 1, 'text': 'Before.  After.'},
                    {'index': 2, 'text': 'Text box brand fact'},
                ]
                if location != 'paragraph':
                    for block in expected:
                        block.update(locationType=location, sourcePart=f'word/{location}1.xml')
                self.assertEqual(result.blocks, expected)
                self.assertEqual([(image.page, image.location_type, image.data) for image in result.images], [
                    (2, location, raw),
                ])
                self.assertEqual(result.status, 'complete')

    def test_same_bitmap_in_distinct_body_and_textbox_placements_is_preserved(self):
        raw = bitmap()
        document = Document()
        first = document.add_paragraph('First placement')
        first.add_run().add_picture(io.BytesIO(raw))
        second = document.add_paragraph('Second placement')
        second.add_run().add_picture(io.BytesIO(raw))
        box = textbox(second)
        inner = document.add_paragraph('Third placement')
        inner.add_run().add_picture(io.BytesIO(raw))
        box.append(inner._p)

        result = extract(document)

        self.assertEqual([block['text'] for block in result.blocks], [
            'First placement', 'Second placement', 'Third placement',
        ])
        self.assertEqual([(image.page, image.data) for image in result.images], [
            (1, raw), (2, raw), (3, raw),
        ])


if __name__ == '__main__':
    unittest.main()

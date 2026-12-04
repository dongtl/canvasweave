import io
import json
import unittest
import zipfile
from docx import Document
from agent.image_ops_v2 import export_assets


class ExportLanguageTests(unittest.TestCase):
    def test_english_platform_filenames_preserve_authored_text_and_asset_names(self):
        manifest=[{'assetId':'chosen','version':2}]
        text='保留原始文案 / Keep original'
        raw=export_assets([('原图.png',b'pixels')],text,manifest,locale='en')
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            self.assertIn('01-原图.png',archive.namelist())
            self.assertEqual(archive.read('01-原图.png'),b'pixels')
            self.assertEqual(json.loads(archive.read('sources-and-versions.json')),manifest)
            doc=Document(io.BytesIO(archive.read('accompanying-text.docx')))
            self.assertEqual(doc.paragraphs[0].text,'Accompanying text')
            self.assertEqual(doc.paragraphs[1].text,text)

    def test_unset_locale_keeps_the_existing_export_contract(self):
        with zipfile.ZipFile(io.BytesIO(export_assets([], '原文'))) as archive:
            self.assertIn('配套文案.docx',archive.namelist())
            self.assertIn('来源与版本.json',archive.namelist())

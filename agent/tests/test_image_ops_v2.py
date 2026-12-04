import io
import os
from pathlib import Path
import unittest
import zipfile
from unittest.mock import patch

from PIL import Image, ImageFont

from agent.art import _font
from agent.image_ops_v2 import grid_images, layout_image, export_assets


def red():
    buffer = io.BytesIO()
    Image.new('RGB', (100, 50), 'red').save(buffer, format='PNG')
    return buffer.getvalue()


class ImageToolsTests(unittest.TestCase):
    def test_five_images_have_configured_geometry_without_stretch(self):
        image = Image.open(io.BytesIO(grid_images([red()] * 5, columns=2, cell_width=100, cell_height=100)))
        self.assertEqual(image.size, (200, 300))
        self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
        self.assertEqual(image.getpixel((0, 30)), (255, 0, 0))

    def test_layout_uses_requested_dimensions(self):
        image = Image.open(io.BytesIO(layout_image(red(), width=300, height=150)))
        self.assertEqual(image.size, (300, 150))

    def test_grid_blends_transparency_and_keeps_geometry_in_both_fit_modes(self):
        source = Image.new('RGBA', (100, 80), (0, 0, 0, 0))
        source.paste((255, 0, 0, 128), (25, 20, 75, 60))
        source.paste((255, 0, 0, 255), (45, 35, 55, 45))
        buffer = io.BytesIO()
        source.save(buffer, format='PNG')

        for fit in ('contain', 'cover'):
            with self.subTest(fit=fit):
                image = Image.open(io.BytesIO(grid_images([buffer.getvalue(), red()],
                    columns=2, cell_width=100, cell_height=100, fit=fit, background='#144678')))
                self.assertEqual(image.size, (200, 100))
                self.assertEqual([image.getpixel(point) for point in ((10, 20), (35, 50), (50, 50), (150, 50))],
                                 [(20, 70, 120), (138, 35, 60), (255, 0, 0), (255, 0, 0)])

    def test_layout_composites_transparent_reference_on_canvas_background(self):
        source = Image.new('RGBA', (100, 100), (0, 0, 0, 0))
        source.paste((255, 0, 0, 255), (25, 25, 75, 75))
        buffer = io.BytesIO()
        source.save(buffer, format='PNG')
        image = Image.open(io.BytesIO(layout_image(buffer.getvalue(), width=200, height=200,
                                                   background='#ffffff')))
        self.assertEqual(image.getpixel((20, 20)), (255, 255, 255))
        self.assertEqual(image.getpixel((100, 100)), (255, 0, 0))

    @unittest.skipUnless(Path('C:/Windows/Fonts/NotoSansSC-VF.ttf').is_file(),
                         'Requires the installed Windows variable Noto font')
    def test_automatic_variable_font_uses_regular_instead_of_thin_weight(self):
        expected = ImageFont.truetype('C:/Windows/Fonts/NotoSansSC-VF.ttf', 64)
        expected.set_variation_by_name('Regular')
        with patch.dict(os.environ):
            os.environ.pop('AGENT_FONT_PATH', None)
            actual = _font(64)
        text = '\u4f01\u4e1a\u5b9e\u529b'
        self.assertEqual(bytes(actual.getmask(text)), bytes(expected.getmask(text)))

    def test_export_uses_explicit_file_list_and_safe_zip_names(self):
        with zipfile.ZipFile(io.BytesIO(export_assets([('../red.png', red())] * 5))) as archive:
            names = archive.namelist()
            self.assertEqual(len([name for name in names if name.endswith('.png')]), 5)
            self.assertFalse(any('/' in name or '\\' in name for name in names))


if __name__ == '__main__':
    unittest.main()

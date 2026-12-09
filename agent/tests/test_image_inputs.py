"""Image references are safe wire inputs without losing their original identity."""
from hashlib import sha256
import io
import random
import unittest

from PIL import Image, ImageOps


def mpo_fixture(*, orientation=1, size=(18, 12)):
    output = io.BytesIO()
    primary = Image.new('RGB', size, 'red')
    primary.paste('blue', (0, 0, size[0] // 2, size[1] // 2))
    exif = Image.Exif()
    exif[274] = orientation
    primary.save(output, format='MPO', save_all=True,
                 append_images=[Image.new('RGB', size, 'green')], exif=exif)
    return output.getvalue()


class ImageInputTests(unittest.TestCase):
    def test_mpo_uses_lossless_primary_frame_and_records_both_hashes(self):
        from agent.image_inputs import prepare_reference_image
        raw = mpo_fixture()
        prepared = prepare_reference_image(raw)
        self.assertEqual(prepared.source_format, 'MPO')
        self.assertEqual(prepared.mime_type, 'image/png')
        self.assertEqual(prepared.normalization, 'mpo-primary-frame-png/v1')
        self.assertEqual(prepared.source_sha256, sha256(raw).hexdigest())
        self.assertEqual(prepared.sha256, sha256(prepared.raw).hexdigest())
        self.assertNotEqual(prepared.sha256, prepared.source_sha256)
        with Image.open(io.BytesIO(raw)) as source, Image.open(io.BytesIO(prepared.raw)) as result:
            source.seek(0)
            self.assertEqual(result.format, 'PNG')
            self.assertEqual(result.size, (18, 12))
            self.assertEqual(result.tobytes(), source.convert('RGB').tobytes())

    def test_mpo_applies_primary_exif_orientation_without_resizing(self):
        from agent.image_inputs import prepare_reference_image
        raw = mpo_fixture(orientation=6)
        prepared = prepare_reference_image(raw)
        self.assertEqual((prepared.width, prepared.height), (12, 18))
        with Image.open(io.BytesIO(raw)) as source, Image.open(io.BytesIO(prepared.raw)) as result:
            self.assertEqual(result.tobytes(), ImageOps.exif_transpose(source).convert('RGB').tobytes())
            self.assertNotIn(274, result.getexif())

    def test_already_supported_images_keep_their_bytes_and_transparency(self):
        from agent.image_inputs import prepare_reference_image
        for format, mode, color, mime in [('PNG', 'RGBA', (12, 25, 36, 0), 'image/png'),
                                         ('JPEG', 'RGB', (12, 25, 36), 'image/jpeg'),
                                         ('WEBP', 'RGBA', (12, 25, 36, 128), 'image/webp')]:
            with self.subTest(format=format):
                output = io.BytesIO()
                Image.new(mode, (18, 12), color).save(output, format=format)
                raw = output.getvalue()
                prepared = prepare_reference_image(raw)
                self.assertIs(prepared.raw, raw)
                self.assertIsNone(prepared.normalization)
                self.assertEqual(prepared.mime_type, mime)
                self.assertEqual(prepared.sha256, prepared.source_sha256)

    def test_corrupt_unsupported_and_profile_limits_are_not_sent_failures(self):
        from agent.image_inputs import prepare_reference_image
        gif = io.BytesIO()
        Image.new('RGB', (18, 12), 'red').save(gif, format='GIF')
        for raw, options in [(b'not an image', {}), (gif.getvalue(), {}),
                             (mpo_fixture(), {'max_pixels': 200}),
                             (mpo_fixture(), {'max_bytes': 50})]:
            with self.subTest(options=options), self.assertRaises(ValueError) as caught:
                prepare_reference_image(raw, **options)
            self.assertEqual(getattr(caught.exception, 'submission', None), 'not_sent')

    def test_prepared_bytes_are_checked_when_png_is_larger_than_its_source(self):
        from agent.image_inputs import prepare_reference_image
        rng = random.Random(37)
        source = Image.frombytes('RGB', (128, 128), bytes(rng.randrange(256) for _ in range(128 * 128 * 3)))
        out = io.BytesIO()
        source.save(out, 'MPO', save_all=True, append_images=[Image.new('RGB', (128, 128))], quality=20)
        raw = out.getvalue()
        limit = len(raw) + 100
        with self.assertRaises(ValueError) as caught:
            prepare_reference_image(raw, max_bytes=limit)
        self.assertEqual(getattr(caught.exception, 'submission', None), 'not_sent')

    def test_declared_limits_cannot_raise_the_hard_byte_limit(self):
        from agent.image_inputs import prepare_reference_image
        with self.assertRaises(ValueError) as caught:
            prepare_reference_image(b'x' * (25 * 1024 * 1024 + 1), max_bytes=50 * 1024 * 1024)
        self.assertEqual(getattr(caught.exception, 'submission', None), 'not_sent')


if __name__ == '__main__':
    unittest.main()

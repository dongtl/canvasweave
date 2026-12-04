import base64
import io
import json
import unittest

import httpx
from PIL import Image

from agent.image_model import decode_image_response, build_image_prompt
from agent.workflow import run_order


def tiny_png():
    out = io.BytesIO(); Image.new("RGB", (4, 4), "red").save(out, "PNG"); return out.getvalue()


class ServiceTests(unittest.TestCase):
    def test_edit_prompt_preserves_existing_packaging_marks(self):
        text = build_image_prompt("Improve lighting", has_references=True)
        self.assertIn("preserve existing product logos", text.lower())
        self.assertIn("No new text", text)

    def test_preservation_covers_real_scene_signs_and_keeps_captions_separate(self):
        prompt = 'Add a promotional heading'
        guarded = build_image_prompt(prompt, True, background_only=False)
        for phrase in ('signage', 'inscriptions', 'building geometry', 'separate graphic overlay'):
            self.assertIn(phrase, guarded)
        self.assertEqual(build_image_prompt(prompt, True, background_only=False, preserve_reference=False), prompt)
        self.assertEqual(build_image_prompt(prompt, False, background_only=False), prompt)

    def test_image_response_accepts_base64_and_https_url(self):
        data = tiny_png()
        self.assertEqual(decode_image_response({"data":[{"b64_json":base64.b64encode(data).decode()}]}, None), data)
        calls = []
        def download(url): calls.append(url); return data
        self.assertEqual(decode_image_response({"data":[{"url":"https://images.example/test.png"}]}, download), data)
        self.assertEqual(calls, ["https://images.example/test.png"])

    def test_image_response_rejects_invalid_or_missing_url(self):
        with self.assertRaises(ValueError):
            decode_image_response({"data":[{"url":"http://invalid"}]}, lambda _: tiny_png())
        with self.assertRaises(ValueError):
            decode_image_response({"data":[]}, lambda _: tiny_png())

    def test_failed_review_stops_image_handler(self):
        graph = {"nodes":[{"id":"review","type":"review","data":{"label":"Check"}}, {"id":"image","type":"image","data":{"label":"Card"}}], "edges":[{"sourceNodeID":"review","targetNodeID":"image"}]}
        called = []
        def handler(node):
            called.append(node["id"])
            if node["type"] == "review": raise ValueError("Review failed")
        with self.assertRaisesRegex(ValueError, "Review failed"):
            run_order(graph, ["image"], handler)
        self.assertEqual(called, ["review"])


if __name__ == "__main__": unittest.main()

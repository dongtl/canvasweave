import copy
import io
import json
import os
import tempfile
import unittest
import zipfile
from unittest.mock import patch

from PIL import Image, ImageFont
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from agent.config import Settings
from agent.runtime import AgentRuntime
from agent.executor import Executor
from agent.business import BusinessAPI


def png():
    out = io.BytesIO(); Image.new("RGB", (100, 100), "blue").save(out, "PNG"); return out.getvalue()


class PlanModel(BaseChatModel):
    @property
    def _llm_type(self): return "controlled-plan"
    def bind_tools(self, tools, **kwargs): return self
    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        plan = {"facts":[{"id":"f1","text":"Own factory","sourceId":"source-1","block":1,"quote":"Own factory"}],
                "postText":"Own factory provides products.",
                "cards":[{"title":f"Card {i}","caption":"Own factory","prompt":"factory photo","sourceIds":[],
                          "strategy":"generate","factIds":["f1"]} for i in range(1,4)]}
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content=json.dumps(plan)))])


class FakeImageModel:
    def __init__(self): self.calls = 0
    def generate(self, prompt, references): self.calls += 1; return png()


class LegacyCoordinatorExecutionTests(unittest.TestCase):
    def test_legacy_coordinator_refuses_paid_ancestor_but_can_export_current_manual_output(self):
        for tool_name, args in [('execute_nodes', {'node_ids': ['export']}), ('export_results', {})]:
            with self.subTest(tool=tool_name):
                business = MemoryBusiness(b'')
                business.task['graph'] = {
                    'nodes': [
                        {'id': 'plan', 'type': 'plan', 'position': {},
                         'data': {'facts': ['Reference'], 'postText': 'Card copy'}},
                        *[{'id': f'image-{index}', 'type': 'image', 'position': {},
                           'data': {'title': f'Card {index}', 'caption': 'Caption', 'prompt': 'Generate a card'}}
                          for index in range(3)],
                        {'id': 'export', 'type': 'export', 'position': {}, 'data': {}},
                    ],
                    'edges': [{'sourceNodeID': 'plan', 'targetNodeID': f'image-{index}'} for index in range(3)] +
                             [{'sourceNodeID': f'image-{index}', 'targetNodeID': 'export'} for index in range(3)],
                }
                model = FakeImageModel()
                runtime = AgentRuntime.__new__(AgentRuntime)
                runtime.api = business
                runtime.executor = Executor(business, model)
                tools = {item.name: item for item in runtime._tools('task-1')}
                result = tools[tool_name].invoke({'name': tool_name, 'args': args, 'id': 'call', 'type': 'tool_call'})
                self.assertEqual(model.calls, 0)
                self.assertEqual(result.status, 'error')
                self.assertIn('手动', result.content)
                self.assertFalse(any(asset['kind'] == 'export' for asset in business.assets))

                # Public V1 execution uses the standard unrestricted executor.
                runtime.executor.execute_graph('task-1', ['export'])
                self.assertEqual(model.calls, 3)
                export_count = sum(asset['kind'] == 'export' for asset in business.assets)
                result = tools[tool_name].invoke({'name': tool_name, 'args': args, 'id': 'cached', 'type': 'tool_call'})
                self.assertEqual(result.status, 'success')
                self.assertEqual(model.calls, 3)
                self.assertEqual(sum(asset['kind'] == 'export' for asset in business.assets), export_count + 1)

                # Changing an old image's inputs makes it ineligible for automatic reuse.
                business.update_node('task-1', 'image-0', {'prompt': 'A different card'})
                result = tools[tool_name].invoke({'name': tool_name, 'args': args, 'id': 'stale', 'type': 'tool_call'})
                self.assertEqual(result.status, 'error')
                self.assertEqual(model.calls, 3)


class MemoryBusiness:
    claim_image_submission = BusinessAPI.claim_image_submission

    def __init__(self, document):
        self.task = {"id":"task-1","title":"Task","requirement":"Create three product images", "outputMode":"series","count":3,"revision":1,
            "graph":{"nodes":[{"id":"source-1","type":"source","position":{"x":0,"y":0},"data":{"label":"brief.docx","assetId":"source-1"}}],"edges":[]},"messages":[]}
        self.assets = [{"id":"source-1","taskId":"task-1","kind":"source","filename":"brief.docx",
                        "mimeType":"application/vnd.openxmlformats-officedocument.wordprocessingml.document","url":"/api/assets/source-1/file",
                        "nodeId":"source-1","metadata":{}}]
        self.content = {"source-1":document}
        self.serial = 0

    def snapshot(self, task_id):
        assert task_id == self.task["id"]
        return copy.deepcopy({"task":self.task,"assets":self.assets,"runs":[]})

    def asset(self, task_id, asset_id):
        assert any(a["id"] == asset_id and a["taskId"] == task_id for a in self.assets)
        return self.content[asset_id]

    def upload(self, task_id, raw, metadata):
        assert metadata["taskId"] == task_id
        assert any(n["id"] == metadata["nodeId"] for n in self.task["graph"]["nodes"])
        if metadata.get("version") is not None and any(
            a.get("nodeId") == metadata["nodeId"] and a["kind"] == metadata["kind"]
            and a.get("version") == metadata["version"] for a in self.assets
        ):
            raise ValueError("VERSION_CONFLICT")
        self.serial += 1
        asset = {**metadata,"id":f"result-{self.serial}","url":f"/api/assets/result-{self.serial}/file"}
        self.assets.append(asset); self.content[asset["id"]] = raw
        return copy.deepcopy(asset)

    def actions(self, task_id, build, message=None, retries=3):
        ops = build(self.snapshot(task_id))
        for op in ops:
            if op["type"] == "add_node": self.task["graph"]["nodes"].append(op["node"])
            elif op["type"] == "update_node":
                node = next(n for n in self.task["graph"]["nodes"] if n["id"] == op["id"])
                node["data"].update(op["data"])
            elif op["type"] == "remove_node":
                self.task["graph"]["nodes"] = [n for n in self.task["graph"]["nodes"] if n["id"] != op["id"]]
                self.task["graph"]["edges"] = [e for e in self.task["graph"]["edges"] if op["id"] not in e.values()]
            elif op["type"] == "set_edges": self.task["graph"]["edges"] = op["edges"]
        if message:
            for ref in message.get("refs", []):
                assert any(a["id"] == ref["assetId"] and a.get("nodeId") == ref["nodeId"] and a.get("version") == ref["version"] for a in self.assets)
            self.task["messages"].append(message)
        self.task["revision"] += 1
        return copy.deepcopy(self.task)

    def update_node(self, task_id, node_id, data, expected_input=None):
        def build(snap):
            node = next(n for n in snap["task"]["graph"]["nodes"] if n["id"] == node_id)
            if expected_input:
                assert all(node["data"].get(k) == v for k,v in expected_input.items())
            return [{"type":"update_node","id":node_id,"data":data}]
        return self.actions(task_id, build)


class PipelineTests(unittest.TestCase):
    def test_old_background_save_cannot_clear_new_unknown_submission(self):
        self._check_phase_write_keeps_newer_operation("background_saved")

    def test_old_layout_completion_cannot_clear_new_unknown_submission(self):
        self._check_phase_write_keeps_newer_operation("completed")

    def test_cached_layout_restore_cannot_clear_new_unknown_submission(self):
        self._check_phase_write_keeps_newer_operation("completed", cached=True)

    def _check_phase_write_keeps_newer_operation(self, phase, cached=False):
        class InterleavedBusiness(MemoryBusiness):
            hook_phase = None
            before_phase = None

            def update_node(self, task_id, node_id, data, expected_input=None):
                if self.hook_phase == data.get("phase") and self.before_phase:
                    callback, self.before_phase = self.before_phase, None
                    callback()
                return BusinessAPI.update_node(self, task_id, node_id, data, expected_input)

        class ImageModel:
            def __init__(self): self.prompts = []
            def generate(self, prompt, references):
                self.prompts.append(prompt.strip())
                if prompt.strip() == "B":
                    raise TimeoutError("Unknown B outcome")
                return png()

        business = InterleavedBusiness(b"unused")
        node = {"id":"image", "type":"image", "data":{
            "title":"Title", "caption":"Caption", "prompt":"A", "strategy":"generate", "sourceIds":[]}}
        business.task["graph"] = {"nodes":[node], "edges":[]}
        model = ImageModel()
        new_operation = []
        def submit_b_then_restore_a_inputs():
            business.update_node("task-1", "image", {"prompt":"B"})
            with self.assertRaises(TimeoutError):
                Executor(business, model).execute_graph("task-1")
            new_operation.append(node["data"]["operationId"])
            business.update_node("task-1", "image", {"prompt":"A"})

        stale_write_error = None
        with patch("agent.art._font", side_effect=lambda size: ImageFont.load_default(size=size)):
            if cached:
                Executor(business, model).execute_graph("task-1")
                business.update_node("task-1", "image", {"assetId":None})
            business.hook_phase = phase
            business.before_phase = submit_b_then_restore_a_inputs
            try:
                Executor(business, model).execute_graph("task-1")
            except ValueError as error:
                stale_write_error = error
            business.update_node("task-1", "image", {"prompt":"B"})
            retry_error = None
            try:
                Executor(business, model).execute_graph("task-1")
            except (ValueError, TimeoutError) as error:
                retry_error = error
        self.assertEqual(model.prompts, ["A", "B"])
        self.assertIsInstance(stale_write_error, ValueError)
        self.assertIsInstance(retry_error, ValueError)
        self.assertIn("outcome check", str(retry_error))
        self.assertEqual(node["data"]["phase"], "submitted")
        self.assertEqual(node["data"]["operationId"], new_operation[0])

    def test_copy_edits_create_new_layout_versions_without_paying_again(self):
        business = MemoryBusiness(b"unused")
        node = {"id":"image-1", "type":"image", "position":{"x":0,"y":0},
            "data":{"title":"First", "caption":"Caption", "prompt":"photo", "strategy":"generate", "sourceIds":[]}}
        business.task["graph"]["nodes"] = [node]
        model = FakeImageModel()
        with patch("agent.art._font", side_effect=lambda size: ImageFont.load_default(size=size)):
            Executor(business, model).execute_graph("task-1")
            business.update_node("task-1", "image-1", {"title":"Second"})
            Executor(business, model).execute_graph("task-1")
            business.update_node("task-1", "image-1", {"caption":"Revised"})
            Executor(business, model).execute_graph("task-1")
        self.assertEqual(model.calls, 1)
        self.assertEqual([a["version"] for a in business.assets if a["kind"] == "generated"], [1])
        self.assertEqual([a["version"] for a in business.assets if a["kind"] == "layout"], [1, 2, 3])
        self.assertEqual(node["data"]["version"], 3)
        business.update_node("task-1", "image-1", {"prompt":"new photo"})
        with patch("agent.art._font", side_effect=lambda size: ImageFont.load_default(size=size)):
            Executor(business, model).execute_graph("task-1")
        self.assertEqual(model.calls, 2)
        self.assertEqual([a["version"] for a in business.assets if a["kind"] == "generated"], [1, 2])
        self.assertEqual([a["version"] for a in business.assets if a["kind"] == "layout"], [1, 2, 3, 4])

    def test_plan_review_allows_first_generation_of_downstream_image(self):
        business = MemoryBusiness(b"unused")
        business.task["graph"] = {"nodes":[
            {"id":"plan", "type":"plan", "data":{"facts":[{"text":"Evidence"}]}},
            {"id":"review", "type":"review", "data":{}},
            {"id":"image", "type":"image", "data":{"title":"Title", "caption":"Caption", "prompt":"photo", "strategy":"generate", "sourceIds":[]}}],
            "edges":[{"sourceNodeID":"plan", "targetNodeID":"review"}, {"sourceNodeID":"review", "targetNodeID":"image"}]}
        model = FakeImageModel()
        with patch("agent.art._font", side_effect=lambda size: ImageFont.load_default(size=size)):
            Executor(business, model).execute_graph("task-1", ["review"])
        self.assertEqual(model.calls, 1)
        self.assertTrue(business.task["graph"]["nodes"][2]["data"]["assetId"])

    def test_review_uses_only_ancestor_plan_and_images(self):
        business = MemoryBusiness(b"unused")
        review = {"id":"review", "type":"review", "data":{"requiredText":"Relevant"}}
        business.task["graph"] = {"nodes":[
            {"id":"other-plan", "type":"plan", "data":{"facts":[]}},
            {"id":"other-image", "type":"image", "data":{}},
            {"id":"plan", "type":"plan", "data":{"facts":[{"text":"Relevant"}]}},
            {"id":"image", "type":"image", "data":{"assetId":"done"}}, review],
            "edges":[{"sourceNodeID":"plan", "targetNodeID":"image"}, {"sourceNodeID":"image", "targetNodeID":"review"}]}
        self.assertTrue(Executor(business)._node("task-1", "review"))
        business.task["graph"]["nodes"][3]["data"].pop("assetId")
        with self.assertRaisesRegex(ValueError, "incomplete images"):
            Executor(business)._node("task-1", "review")
        review["data"]["requireImages"] = False
        self.assertTrue(Executor(business)._node("task-1", "review"))

    def test_whole_image_edit_sends_base_asset_to_model(self):
        self._check_edit_references(region=None, expected_size=(80, 60))

    def test_region_edit_sends_only_base_crop_to_model(self):
        self._check_edit_references(region={"x":.25,"y":.25,"width":.5,"height":.5}, expected_size=(40, 30))

    def _check_edit_references(self, region, expected_size):
        business = MemoryBusiness(b"unused")
        data = {"title":"Title", "caption":"Caption", "prompt":"edit", "strategy":"edit", "sourceIds":[], "baseAssetId":"base"}
        if region:
            data["repairRegion"] = region
        business.task["graph"]["nodes"] = [{"id":"image", "type":"image", "data":data}]
        base = io.BytesIO()
        Image.new("RGB", (80, 60), "red").save(base, "PNG")
        business.assets.append({"id":"base", "taskId":"task-1", "kind":"layout", "filename":"base.png", "mimeType":"image/png", "nodeId":"image", "version":1, "metadata":{}})
        business.content["base"] = base.getvalue()
        case = self
        class EditingModel:
            def generate(self, prompt, references):
                case.assertEqual(len(references), 1)
                with Image.open(io.BytesIO(references[0])) as reference:
                    case.assertEqual(reference.size, expected_size)
                    case.assertEqual(reference.getpixel((0, 0)), (255, 0, 0))
                return png()
        with patch("agent.art._font", side_effect=lambda size: ImageFont.load_default(size=size)):
            Executor(business, EditingModel()).execute_graph("task-1")
        self.assertTrue(data["assetId"])

    def test_loaded_template_then_upload_rebinds_and_completes(self):
        doc = io.BytesIO()
        with zipfile.ZipFile(doc, "w") as z:
            z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Own factory</w:t></w:r></w:p></w:body></w:document>')
        business = MemoryBusiness(doc.getvalue())
        actual = business.task["graph"]["nodes"][0]
        placeholder = {"id":"template-source","type":"source","position":{"x":0,"y":0},
                       "data":{"label":"Old source","needsRebind":True}}
        plan = {"id":"plan","type":"plan","position":{"x":100,"y":0},"data":{"label":"Plan","needsRebind":True}}
        images = [{"id":f"image-{i}","type":"image","position":{"x":200,"y":i*420},
                   "data":{"label":f"Image {i}","needsRebind":True}} for i in range(3)]
        compose = {"id":"compose","type":"compose","position":{"x":600,"y":0},"data":{"label":"Compose"}}
        review = {"id":"review","type":"review","position":{"x":800,"y":0},"data":{"label":"Review"}}
        export = {"id":"export","type":"export","position":{"x":1000,"y":0},"data":{"label":"Export"}}
        business.task["graph"] = {"nodes":[placeholder, plan, *images, compose, review, export, actual],
            "edges":[{"sourceNodeID":"template-source","targetNodeID":"plan"},
              *[{"sourceNodeID":"plan","targetNodeID":n["id"]} for n in images],
              *[{"sourceNodeID":n["id"],"targetNodeID":"compose"} for n in images],
              {"sourceNodeID":"compose","targetNodeID":"review"},{"sourceNodeID":"review","targetNodeID":"export"}]}
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("AGENT_FONT_PATH"); os.environ["AGENT_FONT_PATH"] = "C:/Windows/Fonts/arial.ttf"
            try:
                settings = Settings("http://business","token","","text","image","https://ark",tmp+"/checkpoints.sqlite")
                runtime = AgentRuntime(settings, business, PlanModel(), FakeImageModel())
                result = runtime.execute({"run":{"id":"run-1","taskId":"task-1","operation":"extract","inputAssets":["source-1"]},
                                          "task":business.task,"assets":business.assets})
                runtime.close()
            finally:
                if old is None: os.environ.pop("AGENT_FONT_PATH", None)
                else: os.environ["AGENT_FONT_PATH"] = old
        self.assertEqual(result["status"], "succeeded")
        self.assertFalse(any(n["id"] == "template-source" for n in business.task["graph"]["nodes"]))
        self.assertEqual(len(business.task["messages"][-1]["refs"]), 3)

    def test_captured_review_decision_is_not_replaced_mid_run(self):
        business = MemoryBusiness(b"unused")
        business.task["graph"] = {"nodes":[{"id":"plan","type":"plan","position":{"x":0,"y":0},
            "data":{"label":"Plan","facts":[{"id":"f","quote":"Source"}]}},
            {"id":"review","type":"review","position":{"x":1,"y":0},"data":{"label":"Review","approved":False}}],
            "edges":[{"sourceNodeID":"plan","targetNodeID":"review"}]}
        captured = copy.deepcopy(business.task["graph"])
        business.task["graph"]["nodes"][1]["data"]["approved"] = True
        with self.assertRaisesRegex(ValueError, "manually rejected"):
            Executor(business).execute_graph("task-1", ["review"], graph=captured)

    def test_captured_graph_does_not_substitute_new_prompt_mid_run(self):
        business = MemoryBusiness(b"unused")
        business.task["graph"]["nodes"] = [{"id":"image-1","type":"image","position":{"x":0,"y":0},
            "data":{"label":"Image","title":"Title","caption":"Caption","prompt":"old brief","strategy":"generate","sourceIds":[]}}]
        captured = copy.deepcopy(business.task["graph"])
        business.task["graph"]["nodes"][0]["data"]["prompt"] = "new human brief"
        model = FakeImageModel()
        with self.assertRaises((AssertionError, ValueError)):
            Executor(business, model).execute_graph("task-1", ["image-1"], graph=captured)
        self.assertEqual(model.calls, 0)

    def test_layout_retry_reuses_saved_paid_background(self):
        business = MemoryBusiness(b"unused")
        business.task["graph"]["nodes"] = [{"id":"image-1","type":"image","position":{"x":0,"y":0},
            "data":{"label":"Image","title":"A"*500,"caption":"Caption","prompt":"photo","strategy":"generate","sourceIds":[]}}]
        model = FakeImageModel()
        old = os.environ.get("AGENT_FONT_PATH")
        os.environ["AGENT_FONT_PATH"] = "C:/Windows/Fonts/arial.ttf"
        try:
            with self.assertRaisesRegex(ValueError, "minimum font size"):
                Executor(business, model).execute_graph("task-1", ["image-1"])
            business.update_node("task-1", "image-1", {"title":"Short"})
            Executor(business, model).execute_graph("task-1", ["image-1"])
        finally:
            if old is None: os.environ.pop("AGENT_FONT_PATH", None)
            else: os.environ["AGENT_FONT_PATH"] = old
        self.assertEqual(model.calls, 1)
        self.assertEqual(len([a for a in business.assets if a["kind"] == "generated"]), 1)
        self.assertEqual(len([a for a in business.assets if a["kind"] == "layout"]), 1)

    def test_repair_final_layout_preserves_pixels_outside_region(self):
        business = MemoryBusiness(b"unused")
        business.task["graph"]["nodes"] = [{"id":"image-1","type":"image","position":{"x":0,"y":0},
            "data":{"label":"Repair","title":"Title","caption":"Caption","prompt":"repair","strategy":"edit",
                    "sourceIds":[],"baseAssetId":"base","repairRegion":{"x":.25,"y":.25,"width":.5,"height":.5}}}]
        base = io.BytesIO(); Image.new("RGB", (1080,1080), (220, 10, 10)).save(base, "PNG")
        business.assets.append({"id":"base","taskId":"task-1","kind":"layout","filename":"base.png", "mimeType":"image/png",
                                "nodeId":"image-1","version":1,"metadata":{}})
        business.content["base"] = base.getvalue()
        model = FakeImageModel()
        Executor(business, model).execute_graph("task-1", ["image-1"])
        final_id = business.task["graph"]["nodes"][0]["data"]["assetId"]
        with Image.open(io.BytesIO(business.content[final_id])) as final:
            self.assertEqual(final.getpixel((0,0)), (220,10,10))
            self.assertEqual(final.getpixel((1079,1079)), (220,10,10))
            self.assertEqual(final.getpixel((540,540)), (0,0,255))

    def test_submitted_phase_never_treats_old_asset_as_current_success(self):
        business = MemoryBusiness(b"unused")
        data = {"label":"Image","title":"Title","caption":"Caption","prompt":"new","strategy":"generate",
                "sourceIds":[],"assetId":"old","phase":"submitted"}
        import hashlib
        fields = {k:data.get(k) for k in ("prompt","sourceIds","strategy","title","caption","feedback","repairRegion","baseAssetId")}
        data["inputHash"] = hashlib.sha256(json.dumps(fields, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        business.task["graph"]["nodes"] = [{"id":"image-1","type":"image","position":{"x":0,"y":0},"data":data}]
        model = FakeImageModel()
        with self.assertRaisesRegex(ValueError, "outcome check"):
            Executor(business, model).execute_graph("task-1", ["image-1"])
        self.assertEqual(model.calls, 0)

    def test_first_upload_completes_series_with_final_refs(self):
        doc = io.BytesIO()
        with zipfile.ZipFile(doc, "w") as z:
            z.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Own factory</w:t></w:r></w:p></w:body></w:document>')
        business = MemoryBusiness(doc.getvalue())
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("AGENT_FONT_PATH")
            os.environ["AGENT_FONT_PATH"] = "C:/Windows/Fonts/arial.ttf"
            try:
                settings = Settings("http://business","token","","text","image","https://ark",tmp+"/checkpoints.sqlite")
                runtime = AgentRuntime(settings, business, PlanModel(), FakeImageModel())
                result = runtime.execute({"run":{"id":"run-1","taskId":"task-1","operation":"extract","inputAssets":["source-1"]},
                                          "task":business.task,"assets":business.assets})
                runtime.close()
            finally:
                if old is None: os.environ.pop("AGENT_FONT_PATH", None)
                else: os.environ["AGENT_FONT_PATH"] = old
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len([a for a in business.assets if a["kind"] == "layout"]), 3)
        self.assertEqual(len(business.task["messages"][-1]["refs"]), 3)
        self.assertTrue(any(a["kind"] == "export" for a in business.assets))


if __name__ == "__main__": unittest.main()

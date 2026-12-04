"""Execute persisted business nodes against latest snapshots and versioned assets."""
from __future__ import annotations

import hashlib
import io
import json
import uuid
from PIL import Image

from .art import export_bundle, layout_card, make_grid, paste_repair, _png
from .business import has_unresolved_image_submission
from .extract import extract_document, image_media_type
from .image_model import ImageModel
from .workflow import run_order


class LegacyImageNeedsManualRun(ValueError):
    def __init__(self):
        super().__init__('旧版工作流需要当前有效的图片。请在画布中手动运行相应图片节点，然后再执行或导出。')


def _image_inputs(node):
    return {key: node["data"].get(key) for key in
            ("prompt", "sourceIds", "strategy", "title", "caption", "feedback", "repairRegion", "baseAssetId")}


def _input_hash(inputs):
    return hashlib.sha256(json.dumps(inputs, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def _require_existing_image(node, frozen, assets):
    data = node["data"]
    captured_inputs = _image_inputs(frozen)
    if (node["type"] != "image" or _image_inputs(node) != captured_inputs
            or data.get("inputHash") != _input_hash(captured_inputs)
            or has_unresolved_image_submission(node, assets)
            or not any(asset["id"] == data.get("assetId") and asset["kind"] == "layout"
                       and asset.get("nodeId") == node["id"] and asset.get("version") == data.get("version")
                       for asset in assets)):
        raise LegacyImageNeedsManualRun()


class Executor:
    def __init__(self, business, image_model: ImageModel | None = None, ensure_running=None):
        self.api, self.image_model = business, image_model
        self.ensure_running = ensure_running or (lambda: None)

    def extract(self, task_id: str, asset_ids: list[str]):
        snap = self.api.snapshot(task_id)
        sources = {a["id"]: a for a in snap["assets"] if a["kind"] == "source"}
        for aid in asset_ids:
            self.ensure_running()
            if aid not in sources:
                raise ValueError("Source asset does not belong to task")
            source = sources[aid]
            result = extract_document(source["filename"], self.api.asset(task_id, aid))
            extracted_ids = []
            for i, image in enumerate(result.images, 1):
                mime = image_media_type(image.data)
                extension = {"image/png":"png", "image/jpeg":"jpg", "image/webp":"webp"}[mime]
                asset = self.api.upload(task_id, image.data,
                    {"taskId": task_id, "kind": "extracted", "filename": f"{aid[:8]}-{i}.{extension}",
                     "mimeType": mime, "nodeId": source["nodeId"], "sourceId": aid, "page": image.page,
                     "metadata": {"locationType": image.location_type, "originalFilename": image.filename}})
                extracted_ids.append(asset["id"])
            self.api.update_node(task_id, source["nodeId"],
                {"blocks": result.blocks, "extractedIds": extracted_ids, "extractionStatus": result.status,
                 "limitations": result.limitations})

    def execute_graph(self, task_id: str, targets: list[str] | None = None, graph: dict | None = None,
                      *, existing_images_only=False):
        captured = graph if graph is not None else self.api.snapshot(task_id)["task"]["graph"]
        def execute_node(node):
            self.ensure_running()
            return self._node(task_id, node["id"], node, captured, existing_images_only=existing_images_only)
        return run_order(captured, targets, execute_node)

    def _node(self, task_id: str, node_id: str, input_node: dict | None = None, input_graph: dict | None = None,
              *, existing_images_only=False):
        snap = self.api.snapshot(task_id)
        node = next((n for n in snap["task"]["graph"]["nodes"] if n["id"] == node_id), None)
        if not node:
            raise ValueError("Workflow node removed during execution")
        kind = node["type"]
        if existing_images_only:
            if input_node["type"] == "image":
                _require_existing_image(node, input_node, snap["assets"])
                return
            if kind == "image":
                raise LegacyImageNeedsManualRun()
            if kind in ("compose", "export"):
                # These nodes consume all captured images, even those without a graph edge.
                current = {item["id"]: item for item in snap["task"]["graph"]["nodes"]}
                for frozen in input_graph["nodes"]:
                    if frozen["type"] == "image":
                        if frozen["id"] not in current:
                            raise LegacyImageNeedsManualRun()
                        _require_existing_image(current[frozen["id"]], frozen, snap["assets"])
        if kind == "source":
            if node["data"].get("extractionStatus") not in ("complete", "needs_visual_review"):
                raise ValueError("Source extraction is incomplete")
        elif kind == "plan":
            if not (input_node or node)["data"].get("facts"):
                raise ValueError("Plan has no cited facts")
        elif kind == "image":
            frozen = input_node or node
            digest = _input_hash(_image_inputs(frozen))
            if has_unresolved_image_submission(node, snap["assets"]):
                raise ValueError("Prior image submission needs manual outcome check before retry")
            if not node["data"].get("assetId") or node["data"].get("inputHash") != digest:
                return self._image(task_id, frozen, snap, node["data"].get("operationId"))
        elif kind == "compose":
            planned_ids = [n["id"] for n in (input_graph or snap["task"]["graph"])["nodes"] if n["type"] == "image"]
            images = [n for n in snap["task"]["graph"]["nodes"] if n["id"] in planned_ids and n["type"] == "image"]
            current_ids = [n["data"].get("assetId") for n in images]
            if snap["task"]["outputMode"] == "grid":
                if not node["data"].get("assetId") or node["data"].get("imageAssetIds") != current_ids:
                    return self._compose(task_id, node, snap, input_graph)
            else:
                if len(images) != snap["task"]["count"] or any(not aid for aid in current_ids):
                    raise ValueError("Series composition requires completed image count")
                if node["data"].get("imageAssetIds") != current_ids:
                    return self.api.update_node(task_id, node_id, {"imageAssetIds":current_ids})
        elif kind == "review":
            return self._review(input_node or node, snap, input_graph)
        elif kind == "export":
            return self._export(task_id, node, snap, input_graph)
        else:
            raise ValueError("Unsupported workflow node")

    def _image(self, task_id, node, snap, operation_id):
        data = node["data"]
        inputs = _image_inputs(node)
        digest = _input_hash(inputs)
        assets = snap["assets"]
        strategy = data.get("strategy", "generate")
        required_model = (self.image_model.profile_revision_for('image.edit' if strategy == 'edit' else 'image.generate')
                          if strategy != 'preserve' and hasattr(self.image_model, 'profile_revision_for') else None)
        def matching_model(asset):
            return not required_model or asset.get('metadata', {}).get('modelReceipt', {}).get('profileRevision') == required_model
        background_inputs = {k: inputs[k] for k in ("prompt", "sourceIds", "strategy", "feedback", "repairRegion", "baseAssetId")}
        background_hash = _input_hash(background_inputs)
        saved_background = next((a for a in sorted(assets, key=lambda x: x.get("version", 0), reverse=True)
            if a["kind"] == "generated" and a.get("nodeId") == node["id"] and a.get("metadata",{}).get("backgroundHash") == background_hash and matching_model(a)), None)
        saved_layout = next((a for a in sorted(assets, key=lambda x: x.get("version", 0), reverse=True)
            if a["kind"] == "layout" and a.get("nodeId") == node["id"] and a.get("metadata",{}).get("inputHash") == digest and matching_model(a)), None)
        version = max((a.get("version", 0) for a in assets if a.get("nodeId") == node["id"] and a["kind"] == "layout"), default=0) + 1
        background_version = max((a.get("version", 0) for a in assets if a.get("nodeId") == node["id"] and a["kind"] == "generated"), default=0) + 1
        refs = data.get("sourceIds") or []
        image_assets = {a["id"]: a for a in assets if a["kind"] in ("extracted", "source") and a["mimeType"].startswith("image/")}
        images = [image_assets[aid] for aid in dict.fromkeys(refs) if aid in image_assets]
        base = self.api.asset(task_id, data["baseAssetId"]) if data.get("baseAssetId") else None
        if strategy in ("preserve", "edit") and not images and not base:
            raise ValueError("Image strategy needs an existing task image")
        raw = base or (self.api.asset(task_id, images[0]["id"]) if images else None)
        if saved_layout:
            self.api.update_node(task_id, node["id"], {"assetId":saved_layout["id"],"version":saved_layout["version"],"phase":"completed","inputHash":digest}, {**inputs, "operationId":operation_id})
            return saved_layout
        if strategy != "preserve" and not saved_background:
            if not self.image_model:
                raise ValueError("Image model is not configured")
            if strategy == "edit" and base:
                extra_images = [a for a in images if a["id"] != data["baseAssetId"]]
                reference_bytes = [base, *[self.api.asset(task_id, a["id"]) for a in extra_images]]
            else:
                reference_bytes = [self.api.asset(task_id, a["id"]) for a in images]
            if data.get("repairRegion"):
                if not raw:
                    raise ValueError("Repair needs an existing base image")
                with Image.open(io.BytesIO(raw)) as old:
                    box = data["repairRegion"]
                    crop = old.crop((round(box["x"]*old.width), round(box["y"]*old.height),
                                     round((box["x"]+box["width"])*old.width), round((box["y"]+box["height"])*old.height)))
                    reference_bytes = [_png(crop)]
            operation_id = str(uuid.uuid4())
            if not self.api.claim_image_submission(task_id, node["id"], operation_id, background_hash, inputs):
                return self._node(task_id, node["id"], node)
            selected_model = self.image_model.for_operation('image.edit' if strategy == 'edit' else 'image.generate') if hasattr(self.image_model, 'for_operation') else self.image_model
            generated = selected_model.generate((data.get("prompt") or "") + "\n" + (data.get("feedback") or ""), reference_bytes)
            if data.get("repairRegion"):
                with Image.open(io.BytesIO(raw)) as old, Image.open(io.BytesIO(generated)) as edited:
                    generated = _png(paste_repair(old.convert("RGB"), edited.convert("RGB"), data["repairRegion"]))
            else:
                with Image.open(io.BytesIO(generated)) as generated_image:
                    generated = _png(generated_image.convert("RGB"))
            background = generated
            generated_asset = self.api.upload(task_id, generated,
                {"taskId":task_id,"kind":"generated","filename":f"{node['id']}-v{background_version}-base.png", "mimeType":"image/png",
                 "nodeId":node["id"],"version":background_version,"metadata":{"backgroundHash":background_hash,"operationId":operation_id,"phase":"completed","baseAssetId":data.get("baseAssetId"),"feedback":data.get("feedback"),
                    **({'modelReceipt': selected_model.last_receipt} if getattr(selected_model, 'last_receipt', None) else {})}})
            self.api.update_node(task_id, node["id"], {"generatedAssetId":generated_asset["id"],"phase":"background_saved"}, {**background_inputs, "operationId":operation_id})
        elif strategy != "preserve":
            generated_asset = saved_background
            background = self.api.asset(task_id, saved_background["id"])
        else:
            background = raw
            generated_asset = None
        if background is None:
            raise ValueError("Image background missing")
        layout = background if data.get("repairRegion") else layout_card(background, data["title"], data["caption"])
        final = self.api.upload(task_id, layout,
            {"taskId":task_id,"kind":"layout","filename":f"{node['id']}-v{version}.png", "mimeType":"image/png",
             "nodeId":node["id"],"version":version,"metadata":{"inputHash":digest,"strategy":strategy,
                  "generatedAssetId":generated_asset["id"] if generated_asset else None,"baseAssetId":data.get("baseAssetId"),"feedback":data.get("feedback"),
                  **({'modelReceipt': generated_asset['metadata']['modelReceipt']} if generated_asset and generated_asset.get('metadata', {}).get('modelReceipt') else {})}})
        self.api.update_node(task_id, node["id"], {"assetId":final["id"],"version":version,"phase":"completed","inputHash":digest}, {**inputs, "operationId":operation_id})
        return final

    def _compose(self, task_id, node, snap, input_graph=None):
        current = {n["id"]:n for n in snap["task"]["graph"]["nodes"]}
        images = [current[n["id"]] for n in (input_graph or snap["task"]["graph"])["nodes"] if n["type"] == "image" and n["id"] in current]
        if len(images) != 9 or any(not n["data"].get("assetId") for n in images):
            raise ValueError("Grid needs nine completed image nodes")
        raw = make_grid([self.api.asset(task_id, n["data"]["assetId"]) for n in images])
        version = max((a.get("version", 0) for a in snap["assets"] if a.get("nodeId") == node["id"] and a["kind"] == "layout"), default=0)+1
        asset = self.api.upload(task_id, raw, {"taskId":task_id,"kind":"layout","filename":f"grid-v{version}.png",
          "mimeType":"image/png","nodeId":node["id"],"version":version,"metadata":{"imageAssetIds":[n["data"]["assetId"] for n in images]}})
        self.api.update_node(task_id, node["id"], {"assetId":asset["id"],"version":version,
                                               "imageAssetIds":[n["data"]["assetId"] for n in images]})
        return asset

    def _review(self, node, snap, input_graph=None):
        frozen = input_graph or snap["task"]["graph"]
        parents = {}
        for edge in frozen["edges"]:
            parents.setdefault(edge["targetNodeID"], []).append(edge["sourceNodeID"])
        ancestors, pending = set(), list(parents.get(node["id"], []))
        while pending:
            parent = pending.pop()
            if parent not in ancestors:
                ancestors.add(parent)
                pending.extend(parents.get(parent, []))
        plans = [n for n in frozen["nodes"] if n["id"] in ancestors and n["type"] == "plan"]
        planned_ids = {n["id"] for n in frozen["nodes"] if n["id"] in ancestors and n["type"] == "image"}
        images = [n for n in snap["task"]["graph"]["nodes"] if n["type"] == "image" and n["id"] in planned_ids]
        if not plans or any(not plan["data"].get("facts") for plan in plans):
            raise ValueError("Review failed: no evidenced facts")
        if node["data"].get("requireImages", True) and (len(images) != len(planned_ids) or any(not n["data"].get("assetId") for n in images)):
            raise ValueError("Review failed: incomplete images")
        required = node["data"].get("requiredText")
        if required and required not in json.dumps([plan["data"] for plan in plans], ensure_ascii=False):
            raise ValueError("Review failed: required text absent")
        if node["data"].get("approved") is False:
            raise ValueError("Review failed: manually rejected")
        return True

    def _export(self, task_id, node, snap, input_graph=None):
        task = snap["task"]
        frozen = input_graph or task["graph"]
        current = {n["id"]:n for n in task["graph"]["nodes"]}
        planned_images = [n for n in frozen["nodes"] if n["type"] == "image"]
        planned_images.sort(key=lambda n: n["position"].get("y", 0))
        images = [current[n["id"]] for n in planned_images if n["id"] in current]
        if len(images) != (9 if task["outputMode"] == "grid" else task["count"]):
            raise ValueError("Delivery image count mismatch")
        if any(not n["data"].get("assetId") for n in images):
            raise ValueError("Cannot export incomplete images")
        cards = [self.api.asset(task_id, n["data"]["assetId"]) for n in images]
        plans = [n for n in frozen["nodes"] if n["type"] == "plan"]
        if not plans:
            raise ValueError("Plan missing")
        manifest = [{"nodeId":n["id"],"assetId":n["data"]["assetId"],"version":n["data"].get("version"),
                     "sourceIds":old["data"].get("sourceIds", []),"evidence":old["data"].get("evidence", [])} for old,n in zip(planned_images, images)]
        raw = export_bundle(task["outputMode"], cards, plans[0]["data"]["postText"], manifest)
        asset = self.api.upload(task_id, raw, {"taskId":task_id,"kind":"export","filename":"deliverables.zip", "mimeType":"application/zip",
             "nodeId":node["id"],"metadata":{"mode":task["outputMode"],"manifest":manifest}})
        self.api.update_node(task_id, node["id"], {"assetId":asset["id"]})
        final_nodes = ([n for n in task["graph"]["nodes"] if n["type"] == "compose"] if task["outputMode"] == "grid" else images)
        current = self.api.snapshot(task_id)
        finals = [next(n for n in current["task"]["graph"]["nodes"] if n["id"] == old["id"]) for old in final_nodes]
        refs = [{"assetId":n["data"]["assetId"],"nodeId":n["id"],"version":n["data"]["version"]} for n in finals]
        self.api.actions(task_id, lambda _: [], {"text":"初步成品已生成，请核对文案、图片和来源。ZIP 已导出。","refs":refs})
        return asset

import tempfile
import unittest

import httpx
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import PrivateAttr

from agent.runtime import AgentRuntime, build_plan_operations, bind_plan_operations, build_review_operations, build_graph_edit
from agent.business import BusinessAPI
from agent.config import Settings


class ToolModel(BaseChatModel):
    _count: int = PrivateAttr(default=0)

    @property
    def _llm_type(self): return "controlled-tool-model"

    def bind_tools(self, tools, **kwargs): return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self._count += 1
        if self._count == 1:
            message = AIMessage(content="", tool_calls=[{"name":"update_image_node","args":{"node_id":"image-1","title":"新版标题"},"id":"call-1"}])
        else:
            message = AIMessage(content="已按最新任务修改标题")
        return ChatResult(generations=[ChatGeneration(message=message)])


class CaptureModel(BaseChatModel):
    _seen: list = PrivateAttr(default_factory=list)
    @property
    def _llm_type(self): return "capture-model"
    def bind_tools(self, tools, **kwargs): return self
    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self._seen.append(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content="Acknowledged"))])


class RuntimeTests(unittest.TestCase):
    def test_template_source_placeholder_is_replaced_by_uploaded_source(self):
        task = {"graph":{"nodes":[{"id":"old","type":"source","data":{"label":"Old","needsRebind":True}},
            {"id":"new","type":"source","data":{"label":"Upload","assetId":"new"}},
            {"id":"p","type":"plan","data":{"label":"Plan","needsRebind":True}},
            {"id":"i","type":"image","data":{"label":"Image","needsRebind":True}}],
            "edges":[{"sourceNodeID":"old","targetNodeID":"p"},{"sourceNodeID":"p","targetNodeID":"i"}]}}
        plan = {"facts":[{"id":"f","text":"Fact","sourceId":"new","block":1,"quote":"Fact"}],"postText":"Text",
                "cards":[{"title":"Title","caption":"Caption","prompt":"photo","sourceIds":[],"strategy":"generate","factIds":["f"]}]}
        ops = bind_plan_operations(task, plan)
        self.assertTrue(any(o == {"type":"remove_node","id":"old"} for o in ops))
        edges = next(o["edges"] for o in ops if o["type"] == "set_edges")
        self.assertIn({"sourceNodeID":"new","targetNodeID":"p"}, edges)
        self.assertFalse(any("old" in e.values() for e in edges))

    def test_chat_includes_selected_nodes_and_task_history(self):
        class Business:
            def __init__(self):
                self.task = {"id":"t1","revision":2,"graph":{"nodes":[],"edges":[]},
                             "messages":[{"role":"user","text":"Earlier note"}]}
            def snapshot(self, task_id): return {"task":self.task,"assets":[],"runs":[]}
            def actions(self, task_id, build, message=None):
                self.task["messages"].append({"role":"assistant","text":message["text"]})
                return self.task
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings("http://business","token","","text","image","https://ark",tmp+"/state.sqlite")
            model = CaptureModel(); runtime = AgentRuntime(settings, Business(), model=model)
            runtime.chat("t1", "Edit this", "r1", ["image-1"])
            runtime.close()
        prompt = str(model._seen[0][-1].content)
        self.assertIn("image-1", prompt)
        self.assertIn("Earlier note", prompt)
        self.assertIn("Edit this", prompt)

    def test_connect_edit_merges_latest_edges(self):
        graph = {"nodes":[{"id":"a","type":"source"},{"id":"b","type":"plan"},{"id":"c","type":"review"}],
                 "edges":[{"sourceNodeID":"a","targetNodeID":"b"}]}
        ops = build_graph_edit({"graph":graph}, "connect", "b", "c", {})
        self.assertEqual(ops[0]["edges"], [{"sourceNodeID":"a","targetNodeID":"b"},
                                            {"sourceNodeID":"b","targetNodeID":"c"}])

    def test_review_insert_keeps_other_edges_and_splits_downstream(self):
        task = {"graph":{"nodes":[{"id":"s","type":"source","position":{"x":0,"y":0},"data":{"label":"s"}},
            {"id":"p","type":"plan","position":{"x":100,"y":0},"data":{"label":"p"}},
            {"id":"i","type":"image","position":{"x":200,"y":0},"data":{"label":"i"}}],
            "edges":[{"sourceNodeID":"s","targetNodeID":"p"},{"sourceNodeID":"p","targetNodeID":"i"}]}}
        ops = build_review_operations(task, "p", "Check claim", "factory", "review-1")
        self.assertEqual(ops[0]["node"]["type"], "review")
        self.assertEqual(ops[1]["edges"], [{"sourceNodeID":"s","targetNodeID":"p"},
            {"sourceNodeID":"p","targetNodeID":"review-1"},{"sourceNodeID":"review-1","targetNodeID":"i"}])
    def test_template_rebind_preserves_nodes_and_edges(self):
        task = {"graph":{"nodes":[{"id":"s","type":"source","data":{"label":"new source"}},
            {"id":"p","type":"plan","data":{"label":"plan","needsRebind":True}},
            {"id":"i","type":"image","data":{"label":"image","needsRebind":True,"prompt":"custom"}}],
            "edges":[{"sourceNodeID":"p","targetNodeID":"i"}]}}
        plan = {"facts":[{"id":"f","text":"A","sourceId":"s","block":1,"quote":"A"}],"postText":"Text",
                "cards":[{"title":"Title","caption":"Caption","prompt":"New prompt","sourceIds":[],"strategy":"generate","factIds":["f"]}]}
        ops = bind_plan_operations(task, plan)
        self.assertFalse(any(o["type"] == "add_node" for o in ops))
        self.assertTrue(any(o["type"] == "set_edges" and {"sourceNodeID":"p","targetNodeID":"i"} in o["edges"] for o in ops))
        image = next(o for o in ops if o["type"] == "update_node" and o["id"] == "i")
        self.assertEqual(image["data"]["prompt"], "custom")
    def test_real_create_agent_tool_updates_latest_graph_over_http(self):
        state = {"revision": 8, "title": "旧标题", "expected": []}
        def handler(req):
            if req.method == "GET" and req.url.path == "/internal/tasks/t1":
                task = {"id":"t1","revision":state["revision"],"graph":{"nodes":[{"id":"image-1","type":"image","data":{"label":"图","title":state["title"]}}],"edges":[]}}
                return httpx.Response(200, json={"task":task,"assets":[],"runs":[]})
            if req.method == "POST" and req.url.path == "/internal/tasks/t1/actions":
                body = __import__("json").loads(req.content)
                state["expected"].append(body["expectedRevision"])
                if body["expectedRevision"] != state["revision"]: return httpx.Response(409, json={"error":{"code":"REVISION_CONFLICT"}})
                state["title"] = body["operations"][0]["data"]["title"]
                state["revision"] += 1
                return httpx.Response(200, json={"revision":state["revision"]})
            return httpx.Response(404)
        with tempfile.TemporaryDirectory() as tmp:
            settings = Settings("http://business", "token", "", "text", "image", "https://ark", tmp+"/state.sqlite")
            runtime = AgentRuntime(settings, BusinessAPI(settings.business_url, settings.internal_token, httpx.MockTransport(handler)), model=ToolModel())
            self.assertIn("已按最新任务", runtime._invoke("t1", "修改标题", "run-1"))
            runtime.close()
        self.assertEqual(state["title"], "新版标题")
        self.assertEqual(state["expected"], [8])
    def test_plan_operations_add_dag_without_removing_existing_edge(self):
        task = {"id":"t1","outputMode":"series","count":3,"graph":{"nodes":[{"id":"s","type":"source","position":{"x":0,"y":0},"data":{"label":"source"}}],"edges":[]}}
        plan = {"facts":[{"id":"f","text":"自有工厂","sourceId":"s","block":1,"quote":"自有工厂"}],"postText":"正文","cards":[{"title":"题","caption":"副","prompt":"图","sourceIds":[],"strategy":"generate","factIds":["f"]}]*3}
        ops = build_plan_operations(task, plan, lambda: "new" + str(len(task["graph"]["nodes"])))
        self.assertEqual([o["node"]["type"] for o in ops if o["type"] == "add_node"], ["plan","image","image","image","compose","review","export"])
        edges = ops[-1]["edges"]
        self.assertTrue(any(e["sourceNodeID"] == "s" and e["targetNodeID"].startswith("new") for e in edges))


if __name__ == "__main__": unittest.main()

"""LangChain tool agent and first-upload workflow planning."""
from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from time import perf_counter
from contextlib import ExitStack
from pathlib import Path

from langchain.agents import create_agent
from langchain_core.tools import ToolException, tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.errors import GraphRecursionError
import httpx

from .business import BusinessAPI
from .config import Settings
from .executor import Executor, LegacyImageNeedsManualRun
from .image_model import ImageModel, image_uri
from .models import ModelRegistry, ModelConfigurationError
from .model_runtime import active_bundle, activate_bundle, build_model_bundle, scoped_client
from .planning import parse_json, planning_prompt, validate_plan
from .v2 import V2Executor
from .canvas_tools import build_canvas_tools
from .conversation import DeepConversation
from .canvas_context import canvas_scope
from .delivery_review import (build_authoritative_completion, build_authoritative_delivery_context,
                              build_delivery_context, delivery_report_text, is_image_execution_resume)
from .execution_recovery import resume_context
from .delivery_reviewer import DeliveryReviewer, delivery_execution_blocked
from .tool_output_recovery import ModelOutputError
from .runtime_control import RunInterrupted, current_run_id
from .diagnostics import event, request_context, current_request_id
from .agent_resources import ResourceCatalog
from .language import response_language_policy
from .resource_tools import build_resource_tools
from .prompt_tools import build_prompt_tools
from .model_context import CanvasContextBudgetError, ConversationContextError, load_model_context
from .workspace_tools import build_workspace_tools
from .team_tools import build_team_tools, observation_context, result_references


SKILL_PATH = Path(__file__).parent / "skills" / "poster" / "SKILL.md"


class PlanningOutputError(ValueError):
    """A provider plan failed local validation; the message is safe for users."""


def _material_sources(graph: dict):
    sources = [n for n in graph["nodes"] if n["type"] == "source"]
    placeholders = [n for n in sources if n["data"].get("needsRebind") and not n["data"].get("assetId")]
    active = [n for n in sources if n not in placeholders]
    if not active:
        raise ValueError("No uploaded source is bound to the task")
    removed = {n["id"] for n in placeholders}
    edges = []
    for edge in graph["edges"]:
        if edge["sourceNodeID"] in removed:
            if edge["targetNodeID"] not in removed:
                edges += [{"sourceNodeID":n["id"],"targetNodeID":edge["targetNodeID"]} for n in active]
        elif edge["targetNodeID"] not in removed:
            edges.append(edge)
    unique = []
    for edge in edges:
        if edge not in unique: unique.append(edge)
    return active, placeholders, unique


def build_plan_operations(task: dict, plan: dict, id_factory=None) -> list[dict]:
    new_id = id_factory or (lambda: str(uuid.uuid4()))
    current = task["graph"]
    sources, placeholders, edges = _material_sources(current)
    if any(n["type"] in ("plan", "image") for n in current["nodes"]):
        raise ValueError("Task has existing plan or image nodes; manual edits are preserved")
    facts = {f["id"]: f for f in plan["facts"]}
    plan_id = new_id()
    nodes = [{"id":plan_id,"type":"plan","position":{"x":350,"y":100},
              "data":{"label":"素材与事实策划","facts":plan["facts"],"postText":plan["postText"]}}]
    image_ids = []
    for i, card in enumerate(plan["cards"]):
        aid = new_id(); image_ids.append(aid)
        nodes.append({"id":aid,"type":"image","position":{"x":650,"y":i*420},
            "data":{"label":f"图片 {i+1}: {card['title']}","title":card["title"],"caption":card["caption"],
              "prompt":card["prompt"],"sourceIds":card.get("sourceIds",[]),"strategy":card["strategy"],
              "factIds":card["factIds"],"evidence":[facts[fid] for fid in card["factIds"]],
              "postText":plan["postText"]}})
    compose_id, review_id, export_id = new_id(), new_id(), new_id()
    nodes += [{"id":compose_id,"type":"compose","position":{"x":1000,"y":100},"data":{"label":"合成交付图"}},
              {"id":review_id,"type":"review","position":{"x":1250,"y":100},"data":{"label":"证据与结果检查"}},
              {"id":export_id,"type":"export","position":{"x":1500,"y":100},"data":{"label":"导出交付包"}}]
    edges += [{"sourceNodeID":n["id"],"targetNodeID":plan_id} for n in sources]
    edges += [{"sourceNodeID":plan_id,"targetNodeID":aid} for aid in image_ids]
    edges += [{"sourceNodeID":aid,"targetNodeID":compose_id} for aid in image_ids]
    edges += [{"sourceNodeID":compose_id,"targetNodeID":review_id},
              {"sourceNodeID":review_id,"targetNodeID":export_id}]
    return ([{"type":"remove_node","id":n["id"]} for n in placeholders]
            + [{"type":"add_node","node":n} for n in nodes] + [{"type":"set_edges","edges":edges}])


def bind_plan_operations(task: dict, plan: dict, replace: bool = False) -> list[dict]:
    graph = task["graph"]
    sources, placeholders, edges = _material_sources(graph)
    plans = [n for n in graph["nodes"] if n["type"] == "plan"]
    images = [n for n in graph["nodes"] if n["type"] == "image"]
    if len(plans) != 1 or len(images) != len(plan["cards"]):
        raise ValueError("Template plan/image count does not match this task")
    if plans[0]["data"].get("facts") and not plans[0]["data"].get("needsRebind") and not replace:
        raise ValueError("Existing completed plan must not be overwritten")
    facts = {f["id"]:f for f in plan["facts"]}
    ops = [{"type":"remove_node","id":n["id"]} for n in placeholders]
    ops += [{"type":"update_node","id":plans[0]["id"],
            "data":{"facts":plan["facts"],"postText":plan["postText"],"needsRebind":False}}]
    for node, card in zip(images, plan["cards"]):
        prior = node["data"]
        ops.append({"type":"update_node","id":node["id"],"data":{
            "title":card["title"],"caption":card["caption"],"prompt":prior.get("prompt") or card["prompt"],
            "sourceIds":card.get("sourceIds",[]),"strategy":prior.get("strategy") or card["strategy"],
            "factIds":card["factIds"],"evidence":[facts[fid] for fid in card["factIds"]],
            "postText":plan["postText"],"needsRebind":False}})
    for source in sources:
        edge = {"sourceNodeID":source["id"],"targetNodeID":plans[0]["id"]}
        if edge not in edges: edges.append(edge)
    if edges != graph["edges"]:
        ops.append({"type":"set_edges","edges":edges})
    return ops


def build_review_operations(task: dict, after_id: str, label: str, required_text: str, review_id: str | None = None) -> list[dict]:
    nodes = task["graph"]["nodes"]
    anchor = next((n for n in nodes if n["id"] == after_id), None)
    if anchor is None:
        raise ValueError("Anchor node missing")
    review_id = review_id or str(uuid.uuid4())
    node = {"id":review_id,"type":"review","position":{"x":anchor["position"]["x"]+420,"y":anchor["position"]["y"]},
            "data":{"label":label or "检查", **({"requiredText":required_text} if required_text else {})}}
    edges = []
    children = []
    for edge in task["graph"]["edges"]:
        if edge["sourceNodeID"] == after_id:
            children.append(edge["targetNodeID"])
        else:
            edges.append(edge)
    edges.append({"sourceNodeID":after_id,"targetNodeID":review_id})
    edges += [{"sourceNodeID":review_id,"targetNodeID":child} for child in children]
    return [{"type":"add_node","node":node},{"type":"set_edges","edges":edges}]


def build_graph_edit(task: dict, action: str, node_id: str, target_id: str, data: dict, node_type: str = "review") -> list[dict]:
    graph = task["graph"]
    nodes = {n["id"]:n for n in graph["nodes"]}
    if action == "add_node":
        if node_type not in ("source", "plan", "image", "compose", "review", "export") or node_id not in nodes:
            raise ValueError("Invalid node type or anchor")
        anchor = nodes[node_id]
        return [{"type":"add_node","node":{"id":str(uuid.uuid4()),"type":node_type,
            "position":{"x":anchor["position"]["x"]+420,"y":anchor["position"]["y"]},
            "data":{"label":data.get("label") or node_type, **data}}}]
    if node_id not in nodes:
        raise ValueError("Node missing")
    if action == "update_node":
        if not data:
            raise ValueError("Update data missing")
        return [{"type":"update_node","id":node_id,"data":data}]
    if action == "remove_node":
        return [{"type":"remove_node","id":node_id}]
    if action in ("connect", "disconnect"):
        if target_id not in nodes:
            raise ValueError("Target node missing")
        edge = {"sourceNodeID":node_id,"targetNodeID":target_id}
        edges = list(graph["edges"])
        if action == "connect" and edge not in edges: edges.append(edge)
        if action == "disconnect": edges = [item for item in edges if item != edge]
        return [{"type":"set_edges","edges":edges}]
    raise ValueError("Unsupported graph edit")


class AgentRuntime:
    model = scoped_client('model')
    executor = scoped_client('executor')
    v2_executor = scoped_client('v2_executor')
    conversation = scoped_client('conversation')
    model_context = scoped_client('model_context')

    def __init__(self, settings: Settings, business: BusinessAPI | None = None, model=None, image_model=None, *, model_factory=None):
        self.settings = settings
        self._model_factory = model_factory
        self._resources = ExitStack()
        self._execution_lock = threading.Lock()
        self._chat_lock = threading.Lock()
        self._delegate_slots = threading.BoundedSemaphore(3)
        self._delegate_count = 0
        self._active_lock = threading.Lock()
        self._active_runs = {}
        self._state_lock = threading.Lock()
        self._readiness_lock = threading.Lock()
        self._closing = False
        self._closed = False
        try:
            self.models = ModelRegistry(settings)
            path = Path(settings.checkpoint_path)
            path.parent.mkdir(parents=True, exist_ok=True)
            self.checkpoint_connection = sqlite3.connect(path, check_same_thread=False)
            self._resources.callback(self.checkpoint_connection.close)
            self.checkpointer = SqliteSaver(self.checkpoint_connection)
            self.checkpointer.setup()
            self.api = business or BusinessAPI(settings.business_url, settings.internal_token)
            if business is None:
                self._resources.callback(self.api.client.close)
            self.model_context = load_model_context(settings.text_model, settings.model_context_profiles_path)
            if model is None and settings.model_key and self.models.legacy:
                model_http = httpx.Client()
                self._resources.callback(model_http.close)
                self.model = ChatOpenAI(model=settings.text_model, api_key=settings.model_key,
                                        base_url=settings.ark_base_url, temperature=0.2,
                                        timeout=180, max_retries=0, use_responses_api=False,
                                        http_client=model_http, profile=self.model_context.profile() or None)
            else:
                self.model = model
            self.executor = Executor(self.api, image_model or (ImageModel(settings.model_key, settings.image_model, settings.ark_base_url) if settings.model_key and self.models.legacy else None),
                                     ensure_running=self._ensure_running)
            self.v2_executor = V2Executor(self.api, self.model, self.executor.image_model,
                                          ensure_running=self._ensure_running)
            self.conversation = DeepConversation(self.model, self.checkpointer, self.model_context)
            event('model.context_config', 'Loaded per-model context capabilities', model=settings.text_model,
                  contextWindowTokens=self.model_context.context_window_tokens,
                  maxInputTokens=self.model_context.max_input_tokens,
                  maxOutputTokens=self.model_context.max_output_tokens,
                  operation=self.model_context.source)
            self.agent_resources = ResourceCatalog(Path(settings.checkpoint_path).parent / 'agent-resources')
        except BaseException:
            self.close()
            raise

    def close(self):
        with self._state_lock:
            self._closing = True
            if self._execution_lock.locked() or self._chat_lock.locked() or self._delegate_count or self._readiness_lock.locked() or self._closed:
                return
            self._closed = True
        self._resources.close()

    def _close_when_idle(self):
        with self._state_lock:
            should_close = (self._closing and not self._closed and
                            not self._execution_lock.locked() and not self._chat_lock.locked() and
                            not self._delegate_count and
                            not self._readiness_lock.locked())
            if should_close:
                self._closed = True
        if should_close:
            self._resources.close()

    def _ensure_running(self, run_id: str | None = None):
        if self._closing:
            raise RunInterrupted("Agent is stopping")
        run_id = run_id or current_run_id.get()
        if run_id:
            with self._active_lock:
                cancelled = self._active_runs.get(run_id)
            if cancelled is not None and cancelled.is_set():
                raise RunInterrupted('Run cancelled')

    def cancel_run(self, run_id: str) -> bool:
        with self._active_lock:
            cancellation = self._active_runs.get(run_id)
            if cancellation is None:
                return False
            cancellation.set()
            return True

    def accepting_chat(self) -> bool:
        with self._state_lock:
            return not self._closing and not self._closed and not self._chat_lock.locked()

    def accepting_execution(self) -> bool:
        with self._state_lock:
            return not self._closing and not self._closed and not self._execution_lock.locked()

    def accepting_delegation(self) -> bool:
        with self._state_lock:
            return not self._closing and not self._closed and self._delegate_count < 3

    def ready(self) -> bool:
        if not self._readiness_lock.acquire(blocking=False):
            return False
        try:
            with self._state_lock:
                if self._closing or self._closed:
                    return False
            self.checkpoint_connection.execute('SELECT 1')
            with self._state_lock:
                return not self._closing and not self._closed
        except Exception as exc:
            event('service.not_ready', 'Checkpoint readiness failed', level='error', error=exc)
            return False
        finally:
            self._readiness_lock.release()
            self._close_when_idle()

    def try_execute(self, payload: dict):
        run = payload['run']
        if run.get('cancelRequestedAt'):
            return 200, {'status': 'interrupted', 'message': 'Run cancelled'}
        delegated = run.get('operation') == 'delegate'
        lane = self._delegate_slots if delegated else (self._chat_lock if run.get('operation') in {'chat', 'resume'} else self._execution_lock)
        with self._state_lock:
            if self._closing or self._closed:
                return 503, {"detail": "Agent is stopping"}
            if not lane.acquire(blocking=False):
                return 429, {"detail": "Agent is busy"}
            if delegated: self._delegate_count += 1
        cancellation = threading.Event()
        with self._active_lock:
            self._active_runs[run['id']] = cancellation
        context_token = current_run_id.set(run['id'])
        try:
            try:
                return 200, self.execute(payload)
            except RunInterrupted as exc:
                return 200, {'status': 'interrupted', 'message': str(exc)}
            except (CanvasContextBudgetError, ConversationContextError) as exc:
                message = ('The conversation exceeded the model’s context window. This turn did not finish and saved work is preserved.'
                           if run.get('locale') == 'en' else '对话超出模型上下文窗口，本轮未完成。已保存的进度和结果仍然保留。')
                task_id = run.get('taskId') or payload.get('task', {}).get('id')
                with request_context(current_request_id() or run['id'], task_id, run['id']):
                    event('run.context_exhausted', 'Conversation context recovery exhausted', level='warning',
                          operation=run.get('operation', ''))
                if task_id:
                    self._emit_conversation_event(task_id, run['id'], {'type': 'status', 'text': message})
                # This is the local conversation outcome. Child execution results
                # and any unresolved submissions remain authoritative in the API.
                failure = {'schemaVersion': 1, 'code': 'CONVERSATION_CONTEXT_EXCEEDED',
                           'category': 'input' if isinstance(exc, CanvasContextBudgetError) else 'provider',
                           'phase': 'execution', 'submission': 'local',
                           'recovery': 'diagnose', 'message': message}
                return 200, {'status': 'failed', 'message': message, 'failure': failure}
            except (ModelOutputError, GraphRecursionError) as exc:
                message = ('本轮达到工作流步骤保护上限，尚未完成；已有修改和工具结果已保留，请检查当前进度后继续。'
                           if isinstance(exc, GraphRecursionError) else str(exc))
                task_id = run.get('taskId') or payload.get('task', {}).get('id')
                with request_context(current_request_id() or run['id'], task_id, run['id']):
                    event('run.failed', 'Agent could not finish; saved progress retained', level='error',
                          error=exc, operation=run.get('operation', ''))
                if task_id:
                    self._emit_conversation_event(task_id, run['id'], {'type': 'status', 'text': message})
                return 200, {'status': 'failed', 'message': message}
            except Exception as exc:
                with request_context(current_request_id() or run['id'],
                                     run.get('taskId') or payload.get('task', {}).get('id'), run['id']):
                    event('run.failed', 'Agent run failed', level='error', error=exc, operation=run.get('operation', ''))
                raise
        finally:
            with self._active_lock:
                self._active_runs.pop(run['id'], None)
            current_run_id.reset(context_token)
            lane.release()
            if delegated:
                with self._state_lock: self._delegate_count -= 1
            self._close_when_idle()

    def _tools(self, task_id: str, selected_node_ids: list[str] | None = None):
        api, executor = self.api, self.executor

        @tool
        def get_latest_task() -> str:
            """Read the latest graph, revision, asset IDs, runs and messages for this task."""
            snap = api.snapshot(task_id)
            return json.dumps(snap, ensure_ascii=False, default=str)

        @tool
        def read_poster_skill() -> str:
            """Read the verified poster production skill for facts, images and typography."""
            return SKILL_PATH.read_text(encoding="utf-8")

        @tool
        def query_available_skills() -> str:
            """Query the business API's approved skill resource catalog."""
            return json.dumps(api.skills(), ensure_ascii=False)

        @tool
        def find_nodes(query: str = "") -> str:
            """Find current workflow nodes by ID, label or type and return their current data."""
            nodes = api.snapshot(task_id)["task"]["graph"]["nodes"]
            result = [n for n in nodes if query.lower() in (n["id"]+n["type"]+str(n["data"].get("label", ""))).lower()]
            return json.dumps(result[:30], ensure_ascii=False)

        @tool
        def edit_workflow(action: str, node_id: str, target_id: str = "", data_json: str = "{}", node_type: str = "review") -> str:
            """Locally add/update/remove a node or connect/disconnect two nodes in the latest graph. For update, data_json can set prompt, strategy, sourceIds, repairRegion, feedback and other node data. Uses revision-safe API operations."""
            data = json.loads(data_json)
            if not isinstance(data, dict): raise ValueError("Node data must be an object")
            api.actions(task_id, lambda snap: build_graph_edit(snap["task"], action, node_id, target_id, data, node_type))
            return "Workflow updated"

        @tool
        def add_review_after(after_node_id: str, label: str = "检查", required_text: str = "") -> str:
            """Insert a real review node after an existing node, splitting its outgoing edges while preserving unrelated edges."""
            review_id = str(uuid.uuid4())
            api.actions(task_id, lambda snap: build_review_operations(snap["task"], after_node_id, label, required_text, review_id))
            return "Added review node " + review_id

        @tool
        def plan_current_task(refresh_existing: bool = False) -> str:
            """Use the model and source evidence to create or explicitly refresh this task's structured plan and image cards."""
            self.plan(task_id, "tool-plan-" + str(uuid.uuid4()), refresh=refresh_existing)
            return "Task plan updated from cited current sources"

        @tool
        def update_image_node(node_id: str, title: str = "", caption: str = "", prompt: str = "", feedback: str = "") -> str:
            """Modify one existing image node in the latest task; empty fields are left untouched."""
            snap = api.snapshot(task_id)
            node = next((n for n in snap["task"]["graph"]["nodes"] if n["id"] == node_id and n["type"] == "image"), None)
            if node is None: raise ValueError("Image node missing")
            data = {k:v for k,v in {"title":title,"caption":caption,"prompt":prompt,"feedback":feedback}.items() if v}
            if not data: raise ValueError("No modification requested")
            api.update_node(task_id, node_id, data)
            return "Updated node " + node_id

        def execute_with_saved_images(node_ids, graph=None):
            try:
                executor.execute_graph(task_id, node_ids, graph, existing_images_only=True)
            except LegacyImageNeedsManualRun as exc:
                raise ToolException(str(exc)) from exc

        @tool
        def execute_nodes(node_ids: list[str] | None = None) -> str:
            """Execute selected legacy workflow nodes using current saved images. Run missing or outdated image nodes manually."""
            chosen = node_ids or selected_node_ids
            if not chosen: raise ValueError("Choose nodes to execute")
            execute_with_saved_images(chosen)
            return "Executed selected nodes"

        @tool
        def export_results() -> str:
            """Create the ZIP from saved outputs. Missing or outdated images must be run manually before exporting."""
            snap = api.snapshot(task_id)
            graph = snap["task"]["graph"]
            ids = [n["id"] for n in graph["nodes"] if n["type"] == "export"]
            if not ids: raise ValueError("Export node missing")
            execute_with_saved_images(ids, graph)
            return "ZIP export completed"

        execute_nodes.handle_tool_error = True
        export_results.handle_tool_error = True
        return [get_latest_task, read_poster_skill, query_available_skills, find_nodes, edit_workflow,
                add_review_after, plan_current_task, update_image_node, execute_nodes, export_results]

    def _delivery_reviewer(self, task_id, run_id):
        bundle = active_bundle.get()
        if bundle is not None and bundle.owner is self:
            try:
                review_model = bundle.vision
            except ModelConfigurationError:
                review_model = None
        else:
            review_model = self.model
        return DeliveryReviewer(self.api, review_model,
            lambda: self._ensure_running(run_id), lambda item: self._emit_conversation_event(task_id, run_id, item))

    def _tools_v2(self, task_id: str, run_id: str, resources=None, on_skill_read=None, *, request_review=None, verify_results=None):
        tools = build_canvas_tools(
            self.api, task_id, run_id,
            lambda item: self._emit_conversation_event(task_id, run_id, item),
            lambda: self._ensure_running(run_id),
            image_model_id=getattr(getattr(self, 'executor', None), 'image_model', None),
        )
        tools += build_prompt_tools(self.api,
            lambda item: self._emit_conversation_event(task_id, run_id, item),
            lambda: self._ensure_running(run_id))
        if hasattr(self, 'agent_resources'):
            emit = lambda item: self._emit_conversation_event(task_id, run_id, item)
            ensure = lambda: self._ensure_running(run_id)
            tools += build_workspace_tools(self.api, task_id, run_id, emit, ensure)
            tools += build_team_tools(self.api, task_id, run_id, self.agent_resources, emit, ensure,
                                      request_review=request_review, verify_results=verify_results)
            tools = [item for item in tools if item.name != 'query_available_skills']
            tools += build_resource_tools(self.agent_resources, ensure, on_read=on_skill_read, pinned_snapshot=resources)
        return tools

    def _agent_inputs(self, task_id: str, run: dict, role: dict | None = None, resources: dict | None = None):
        """Load one version of editable rules/resources, with fresh canonical task facts."""
        catalog = getattr(self, 'agent_resources', None)
        if catalog is None or not hasattr(self.api, 'workspace'):
            return {}, None
        resources = resources if resources is not None else catalog.snapshot()
        instructions = '\n\n'.join('## ' + row['name'] +
                                   ((' [user-authored saved resource]' if row.get('source') == 'runtime'
                                     else ' [bundled platform default]') if run.get('locale') else '') + '\n' + row['content']
                                   for row in resources['instructions'])
        versions = {group: {row.get('id', row.get('name')): row['version'] for row in rows}
                    for group, rows in resources.items()}
        files = catalog.files(resources)
        files['/profiles/RESOURCE_VERSIONS.json'] = json.dumps(versions, ensure_ascii=False)
        if role:
            instructions += '\n\n## 本次专业分工\n' + role['instructions']
            instructions += ('\n只完成被委派的工作，提供可核对证据和具体提案。最后输出JSON对象：'
                '{"summary":"结论", "artifactRefs":[], "proposal":null, "unresolved":[]}。'
                '不要输出完整中间对话；尚未查看的图片不能声称检查通过。')
        observation = self._observer(task_id, run)
        initial = observation()
        def record_read(row):
            ident = row.get('skillId', row.get('id', ''))
            version = row.get('version', '')
            unit = row.get('unit', 'characters')
            event('skill.read', 'Skill file read; compliance not yet verified',
                  skillId=ident, resourceVersion=version, contentHash=row.get('contentHash'),
                  path=row.get('path'), offset=row.get('offset', 0), length=row.get('length', 0),
                  unit=unit, operation=row.get('toolName', 'read_skill_resource'))
            text = (f"已读取 Skill：{ident} · 版本 {version[:12]}\n文件：{row.get('path')} · "
                    f"读取请求范围：{row.get('offset', 0)} 起，{row.get('length', 0)} {'行' if unit == 'lines' else '字符'}。"
                    '这是读取记录，是否按要求执行仍需核对结果。')
            if row.get('pinnedVersion') and row['pinnedVersion'] != version:
                text += f" 本次显式查看了新版本；本轮活动版本仍为 {row['pinnedVersion'][:12]}。"
            self._emit_conversation_event(task_id, run['id'], {'type': 'status', 'toolName': 'skill.read', 'text': text})
        return {'instruction_text': instructions, 'resource_files': files,
                'context': initial or '', 'observe': observation,
                'skill_versions': versions['skills'], 'on_skill_read': record_read,
                **({'allowed_skills': role.get('skills', [])} if role else {})}, resources

    def _observer(self, task_id: str, run: dict):
        previous = None
        def observe():
            nonlocal previous
            self._ensure_running(run['id'])
            snapshot = self.api.snapshot(task_id)
            workspace = self.api.workspace(task_id)
            goal = workspace.get('goal') or {}
            if run.get('goalId') and (goal.get('id') != run['goalId'] or goal.get('status') == 'stopped'):
                raise RunInterrupted('当前目标已停止或被替换，保留已经产生的结果。')
            member = None
            if run.get('agentTaskId'):
                member = next((row for row in workspace.get('agentTasks', []) if row['id'] == run['agentTaskId']), None)
                if not member or member.get('status') == 'cancelled' or member.get('runId') != run['id']:
                    raise RunInterrupted('此专家工作已停止或被新的分工取代。')
                observe.steering_revision = len(member.get('steering') or [])
            if callable(getattr(self.api, 'canvas_context', None)):
                # A fresh baseline on every step avoids cursor inheritance through
                # checkpoint files/native short tasks. API failures propagate;
                # production never substitutes stale snapshot/history facts.
                current = self.api.canvas_context(task_id,
                    node_ids=canvas_scope(snapshot, run, member), node_limit=25)
                if current.get('protocol') != 'canvas-context/1' or current.get('projectId') != task_id:
                    raise ValueError('无法核对当前画布状态协议或项目，已停止本轮处理。')
                if run.get('goalId') and current.get('goalId') != run['goalId']:
                    raise RunInterrupted('读取期间目标已变化，保留已经产生的结果。')
                view = current.get('view') or {}
                if any(type(view.get(key)) is not int for key in
                       ('taskRevision', 'semanticRevision', 'layoutRevision', 'eventSequence')):
                    raise ValueError('当前画布读取缺少一致版本水位，已停止本轮处理。')
                observe.task_revision = view['taskRevision']
                observe.semantic_revision = view['semanticRevision']
                current = dict(current, turnReferences=run.get('canvasContext') or run.get('contextRefs') or [],
                    contextRefs=run.get('contextRefs') or [],
                    selectedNodeIds=run.get('selectedNodeIds') or run.get('nodeIds') or [],
                    trigger={key: run[key] for key in ('id', 'operation', 'goalId', 'agentTaskId', 'resumeEventIds') if key in run})
                return json.dumps(current, ensure_ascii=False, default=str)
            # Compatibility with older in-process API test doubles only. The
            # real BusinessAPI always defines canvas_context and cannot enter.
            observe.task_revision = snapshot['task']['revision']
            observe.semantic_revision = workspace.get('semanticRevision')
            text = observation_context(snapshot, workspace, run)
            if text == previous: return None
            previous = text
            return text
        return observe

    def _delegate(self, task_id: str, run: dict):
        workspace = self.api.workspace(task_id)
        member = next((row for row in workspace.get('agentTasks', []) if row['id'] == run.get('agentTaskId')), None)
        if not member or member.get('runId') != run['id']:
            raise RunInterrupted('专家分工已变化。')
        resources = self.agent_resources.snapshot()
        role = next((row for row in resources['roles'] if row['id'] == member['role']), None)
        if role is None:
            raise ValueError('专家角色已不存在，请选择可用角色重新委派。')
        self._emit_conversation_event(task_id, run['id'], {'type': 'status', 'text': role['name'] + '正在处理：' + member['title']})
        inputs, resources = self._agent_inputs(task_id, run, role, resources)
        tools = [item for item in self._tools_v2(task_id, run['id'], resources, inputs.get('on_skill_read')) if item.name in role.get('tools', [])
                 and item.name not in {'run_nodes', 'delegate_task', 'update_task_goal', 'cancel_agent_task', 'steer_agent_task', 'ask_user'}]
        brief = json.dumps({key: member.get(key) for key in ('title', 'instructions', 'context', 'inputRefs', 'dependsOn', 'steering')}, ensure_ascii=False)
        response = self.conversation.respond(task_id, run['id'], brief, [], [], tools,
            lambda item: self._emit_conversation_event(task_id, run['id'], item), lambda: self._ensure_running(run['id']),
            thread_key=member['id'], specialist=True, locale=run.get('locale'), **inputs)
        try:
            result = parse_json(response)
            if not isinstance(result, dict) or not isinstance(result.get('summary'), str) or not result['summary'].strip(): raise ValueError()
        except (ValueError, TypeError):
            result = {'summary': response, 'unresolved': ['专家返回文字结论，请主协调者按来源核对后采用。']}
        result = {key: result[key] for key in ('summary', 'artifactRefs', 'proposal', 'unresolved') if key in result}
        observer = inputs.get('observe')
        # This is the last state actually shown to a model step, not an unobserved
        # reread at finish time. Later steering is detected by the API and continued.
        result['steeringRevision'] = getattr(observer, 'steering_revision', len(member.get('steering') or []))
        if result.get('proposal') is not None:
            result['proposal'] = {'content': result['proposal'],
                'observedRevision': getattr(observer, 'task_revision', run.get('inputRevision')),
                'observedSemanticRevision': getattr(observer, 'semantic_revision', None),
                'resourceVersions': {group: {row.get('id', row.get('name')): row['version'] for row in rows}
                                     for group, rows in (resources or {}).items()}}
        assets = {asset['id']: asset for asset in self.api.snapshot(task_id).get('assets', [])}
        declared = result.get('artifactRefs', [])
        valid = [ref for ref in declared if isinstance(ref, dict) and isinstance(ref.get('assetId'), str) and ref['assetId'] in assets
                 and ('version' not in ref or ref['version'] == assets[ref['assetId']].get('version'))] if isinstance(declared, list) else []
        result['artifactRefs'] = valid
        if not isinstance(result.get('unresolved', []), list):
            result['unresolved'] = [str(result['unresolved'])]
        if declared != valid:
            result.setdefault('unresolved', []).append('部分产物引用无法在当前任务核对，已排除；请按来源重新检查。')
        result['runId'] = run['id']
        self._ensure_running(run['id'])
        self.api.agent_task_result(task_id, member['id'], result)
        self._emit_conversation_event(task_id, run['id'], {'type': 'status', 'text': role['name'] + '已提交结论'})
        return {'status': 'succeeded', 'message': ''}

    def _emit_conversation_event(self, task_id: str, run_id: str, item: dict):
        payload = {'id': str(uuid.uuid4()), 'type': item['type']}
        for field in ('text', 'toolName', 'toolCallId', 'relatedRunId', 'commandId', 'nodeIds', 'problem', 'resolvesToolCallIds', 'resolvesToolCalls', 'resolutionScope', 'readAssets', 'summaryEvidence'):
            if field in item:
                payload[field] = item[field]
        try:
            self.api.conversation_event(task_id, run_id, payload)
        except httpx.HTTPError as exc:
            # Progress is advisory; a failed event delivery must not discard
            # the final chat reply or repeat a tool side effect.
            event('conversation.event_failed', 'Conversation progress event failed',
                  level='warning', error=exc, status=payload['type'])

    def _invoke(self, task_id: str, content, run_id: str, selected_node_ids: list[str] | None = None, thread_key: str | None = None, v2: bool = False, planning: bool = False, locale: str | None = None):
        self._ensure_running()
        if self.model is None:
            raise ValueError("Text model is not configured")
        started = perf_counter()
        bundle = active_bundle.get()
        scoped = bundle if bundle is not None and bundle.owner is self else None
        model_name = (scoped.snapshot['profiles'].get('main') or {}).get('model') if scoped else self.settings.text_model
        event('model.start', 'Text model invocation started', model=model_name)
        system_prompt = ("You edit the current versioned workflow graph. Read its latest state, revision and node definitions first. "
                         "Use atomic patch, binding and port tools for edits. Validate references and never rerun unknown paid submissions. "
                         "Use only registered node types. On a revision conflict, reread before deciding any edit. "
                         "Never invent company facts. Preserve product logos, packaging and colors unless the user explicitly requests a change. "
                         "Explain changes and use run_nodes when requested."
                         if v2 else
                         "You work only on the current task. Read current evidence and graph before edits. Use tools for all graph changes and execution. Never fabricate company facts. Preserve existing product logos and packaging. A paid image submission with unknown outcome must not be resent. Respect selected nodes when provided.")
        system_prompt += response_language_policy(locale)
        available_tools = self._tools_v2(task_id, run_id) if v2 else self._tools(task_id, selected_node_ids)
        if planning:
            # The planner may inspect evidence, but must never call
            # plan_current_task recursively or mutate/execute the graph.
            available_tools = [item for item in available_tools if item.name in
                               {'get_latest_task', 'read_poster_skill', 'query_available_skills', 'find_nodes'}]
        agent = create_agent(model=self.model,
            tools=available_tools,
            checkpointer=self.checkpointer, system_prompt=system_prompt)
        try:
            result = agent.invoke({"messages":[{"role":"user","content":content}]},
                                  config={"configurable":{"thread_id":task_id + ":" + (thread_key or run_id) +
                                      (':' + scoped.session_key if scoped else '')},"recursion_limit":20})
        except Exception as exc:
            event('model.failed', 'Text model invocation failed', level='error', error=exc,
                  model=model_name, duration_ms=round((perf_counter()-started)*1000))
            raise
        event('model.finished', 'Text model invocation finished', model=model_name,
              duration_ms=round((perf_counter()-started)*1000))
        text = result["messages"][-1].content
        return text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)

    def plan(self, task_id: str, run_id: str, refresh: bool = False):
        snap = self.api.snapshot(task_id)
        task = snap["task"]
        if task["outputMode"] == "grid" and task["count"] != 9:
            raise ValueError("Grid task count must be 9")
        sources = [a for a in snap["assets"] if a["kind"] == "source"]
        blocks = {}
        source_index = []
        visual_assets = set()
        for source in sources:
            node = next((n for n in task["graph"]["nodes"] if n["id"] == source.get("nodeId")), None)
            if not node: continue
            blocks[source["id"]] = node["data"].get("blocks", [])
            source_index.append({"sourceId":source["id"],"filename":source["filename"],"blocks":blocks[source["id"]]})
        for asset in snap["assets"]:
            if asset["mimeType"].startswith("image/"):
                visual_assets.add(asset["id"])
                source_index.append({"imageAssetId":asset["id"],"sourceId":asset.get("sourceId",asset["id"]),"page":asset.get("page"),"location":asset.get("metadata",{})})
        if not any(b.get("text", "").strip() for arr in blocks.values() for b in arr):
            raise ValueError("No extractable source text for verifiable facts; provide text material or manual review")
        count = 9 if task["outputMode"] == "grid" else task["count"]
        prompt = planning_prompt(task["requirement"], count, source_index, SKILL_PATH.read_text(encoding="utf-8"))
        content = [{"type":"text","text":prompt}]
        for asset in snap["assets"]:
            if asset["id"] in visual_assets and len(content) <= 24:
                content += [{"type":"text","text":"图片资产ID " + asset["id"]},
                            {"type":"image_url","image_url":{"url":image_uri(self.api.asset(task_id,asset["id"]))}}]
        raw = self._invoke(task_id, content, run_id + ":plan", planning=True)
        invalid_reason = None
        try:
            plan = validate_plan(parse_json(raw), count, blocks, visual_assets)
        except (ValueError, TypeError, KeyError) as exc:
            invalid_reason = 'card_text_missing' if str(exc) == 'Card text missing' else 'invalid_structure'
        if invalid_reason:
            event('plan.output_invalid', 'Planning output failed validation', level='warning',
                  status=invalid_reason)
            if invalid_reason == 'card_text_missing':
                raise PlanningOutputError('策划结果缺少卡片标题、说明或画面提示。资料已解析，请重新发起策划。')
            raise PlanningOutputError('策划结果未通过结构或资料引用校验。资料已解析，请重新发起策划。')
        self.api.actions(task_id, lambda latest: (bind_plan_operations(latest["task"], plan, replace=refresh) if any(n["type"] == "plan" for n in latest["task"]["graph"]["nodes"]) else build_plan_operations(latest["task"], plan)),
                         {"text":"已生成带来源引用的初步策划，正在制作图片。","refs":[]})
        return plan

    def chat(self, task_id: str, message: str, run_id: str, selected_node_ids: list[str] | None = None,
             run: dict | None = None, *, delivery_report: dict | None = None):
        summary_marker = None
        revalidate_summary = None
        def remember_summary(check):
            nonlocal revalidate_summary
            revalidate_summary = check
        def emit(item):
            nonlocal summary_marker
            if item.get('toolName') == 'delivery.task_summary':
                summary_marker = item
            elif not (summary_marker and item.get('type') == 'text.delta'):
                self._emit_conversation_event(task_id, run_id, item)
        latest = self.api.snapshot(task_id)["task"]
        v2 = latest.get('graph', {}).get('schemaVersion') == 2
        if v2:
            run = run or {'id': run_id, 'operation': 'chat'}
            run = dict(run, selectedNodeIds=(selected_node_ids if selected_node_ids is not None else
                run.get('selectedNodeIds') or run.get('nodeIds') or []))
            inputs, resources = self._agent_inputs(task_id, run)
            request_review = None
            authoritative = callable(getattr(self.api, 'delivery_report', None))
            reviewer = self._delivery_reviewer(task_id,run_id) if authoritative else None
            if run.get('deliveryReview'):
                if not authoritative:
                    raise ValueError('已有成果检查需要权威交付接口，本轮未提交执行')
                delivery_report = reviewer.review(
                    task_id, run_id, 'user_review', review_mode=run['deliveryReview']['mode'])
            if authoritative:
                inputs['on_summary_ready'] = remember_summary
                if run.get('goalId') and callable(getattr(self.api, 'goal_activity', None)):
                    inputs['activity_context'] = lambda: self.api.goal_activity(task_id, run['goalId'])
                inputs['delivery_report_context'] = build_authoritative_delivery_context(self.api, task_id, run)
                inputs['delivery_review_only'] = bool(run.get('deliveryReview'))
                inputs['recovery_context'] = lambda: resume_context(self.api.snapshot(task_id),self.api.workspace(task_id),run,
                    activity_reader=getattr(self.api, 'goal_activity', None))
                if run.get('operation') in {'chat', 'resume'} and not run.get('deliveryReview') and callable(getattr(self.api, 'update_goal', None)):
                    inputs['delivery_completion'] = build_authoritative_completion(self.api, task_id, run_id,
                        lambda: self._ensure_running(run_id))
                if delivery_report is not None:
                    message += '\n\n平台当前交付报告：\n' + delivery_report_text(delivery_report,run.get('locale'))
                elif run.get('operation') == 'chat':
                    request_review = lambda mode=None: reviewer.review(task_id, run_id, 'user_review', review_mode=mode)
            elif callable(getattr(self.api, 'workspace', None)):
                inputs['delivery_context'] = build_delivery_context(self.api, task_id, run)
            self._emit_conversation_event(task_id, run_id, {'type': 'status', 'text': 'Working on your request' if run.get('locale') == 'en' else '正在处理'})
            verify_results = (lambda: reviewer.review(task_id,run_id)) if authoritative and not run.get('deliveryReview') else None
            tools = self._tools_v2(task_id, run_id, resources, inputs.get('on_skill_read'), request_review=request_review, verify_results=verify_results)
            if run.get('deliveryReview'):
                tools = [tool for tool in tools if tool.name.startswith(('read_', 'list_', 'get_', 'find_', 'query_', 'search_', 'view_', 'compare_')) or tool.name in {'update_task_goal', 'ask_user'}]
            response = self.conversation.respond(
                task_id, run_id, message, selected_node_ids or [], latest.get('messages', []),
                tools,
                emit,
                lambda: self._ensure_running(run_id),
                context_refs=run.get('contextRefs'),
                locale=run.get('locale'),
                **({'canvas_context': run['canvasContext']} if run.get('canvasContext') else {}),
                **inputs,
            )
        else:
            history = [{"role":m["role"],"text":m["text"]} for m in latest.get("messages", [])]
            content = ("近期任务聊天：" + json.dumps(history, ensure_ascii=False) + "\n选中节点ID：" + json.dumps(selected_node_ids or [], ensure_ascii=False)
                       + "\n当前用户消息：" + message + "\n请先读取最新任务和技能；需要修改图、策划、执行节点或导出时调用相应工具。")
            response = self._invoke(task_id, content, run_id, selected_node_ids, thread_key="chat", locale=(run or {}).get('locale'))
        refs = []
        if v2:
            result_snapshot = self.api.snapshot(task_id)
            if authoritative:
                current = inputs['delivery_report_context'](delivery_report is not None)
                refs = result_references(result_snapshot, run_id)
                if current:
                    refs = [{key: output[key] for key in ('assetId', 'nodeId', 'version')}
                            for item in current['items'] for output in item['outputs']
                            if output.get('mimeType', '').startswith('image/') and output.get('assetId')
                            and isinstance(output.get('version'), int)] or refs
            else:
                refs = result_references(result_snapshot, run_id, (run or {}).get('goalId'))
        reply = {"text":response,"refs":refs, "runId": run_id}
        def prepare_reply(snapshot):
            if revalidate_summary:
                checked = revalidate_summary(reply['text'])
                if checked != reply['text']:
                    reply.update(text=checked, refs=result_references(snapshot, run_id))
            return []
        if summary_marker and revalidate_summary and inputs.get('activity_context'):
            self.api.actions(task_id, prepare_reply, reply,
                             expected_summary_evidence=lambda: summary_marker.get('summaryEvidence'))
        else:
            self.api.actions(task_id, prepare_reply, reply)
        response = reply['text']
        if v2:
            if summary_marker:
                self._emit_conversation_event(task_id, run_id, {'type':'text.delta','text':response})
                if summary_marker.get('summaryEvidence'):
                    self._emit_conversation_event(task_id, run_id, summary_marker)
            self._emit_conversation_event(task_id, run_id, {'type': 'status', 'text': 'Reply complete' if run.get('locale') == 'en' else '本轮回复完成'})
        return response

    def execute(self, payload: dict):
        snapshot = payload['run'].get('modelSnapshot')
        if snapshot is not None:
            if getattr(self, 'models', None) is None:
                raise ModelConfigurationError('The model registry is unavailable', code='MODEL_UNAVAILABLE')
            with build_model_bundle(self.models, snapshot, checkpointer=self.checkpointer, api=self.api,
                    ensure_running=self._ensure_running, emit=lambda item: self._emit_conversation_event(
                        payload['task']['id'], payload['run']['id'], item), task_id=payload['task']['id'],
                    run_id=payload['run']['id'], owner=self, client_factory=self._model_factory) as bundle:
                with activate_bundle(bundle):
                    return self._execute_payload(payload)
        if getattr(self, 'models', None) is not None and not self.models.legacy and (payload['run'].get('operation') in {'chat', 'resume', 'delegate', 'generate'}
                or any(n['type'] in {'llm', 'image.generate', 'image.edit', 'image'} for n in payload['task']['graph']['nodes'])):
            raise ModelConfigurationError('Capture a model selection before starting this operation', code='MODEL_SNAPSHOT_REQUIRED')
        return self._execute_payload(payload)

    def _execute_payload(self, payload: dict):
        run, task = payload["run"], payload["task"]
        task_id = task["id"]
        with request_context(current_request_id() or run["id"], task_id, run["id"]):
            if task.get('graph', {}).get('schemaVersion') == 2:
                self._ensure_running()
                started = perf_counter()
                event('run.start', 'Versioned run started', operation=run.get('operation', ''))
                if run.get('operation') == 'delegate':
                    result = self._delegate(task_id, run)
                    event('run.finished', 'Specialist completed', operation='delegate',
                          duration_ms=round((perf_counter()-started)*1000))
                    return result
                if run.get('operation') in {'chat', 'resume'}:
                    message = run.get('message') or ''
                    delivery = {}
                    if run.get('operation') == 'resume':
                        message = ('这是已授权任务的结果接续通知。读取最新任务观察及专家结果，判断下一步；'
                            '诊断具体失败，在原目标和约束内修正后校验并续跑，保留成功结果；完成后验证实际交付。若依赖仍未完成则等待，'
                            '若外部提交结果未知则核实，不自动重发；不得把排队当成目标完成。')
                        snapshot, workspace = self.api.snapshot(task_id), self.api.workspace(task_id)
                        recovery = resume_context(snapshot,workspace,run,activity_reader=getattr(self.api, 'goal_activity', None))
                        message += '\n恢复观察（平台数据）：'+json.dumps(recovery,ensure_ascii=False,default=str)
                        if callable(getattr(self.api, 'delivery_report', None)):
                            if recovery['mode']=='continue' and not recovery['pending'] and is_image_execution_resume(snapshot, workspace, run):
                                report = build_authoritative_delivery_context(self.api, task_id, run)(True)
                                if report is not None:
                                    issue_codes = {issue['code'] for issue in report['issues']}
                                    if (report['batches'] and not report.get('session') and not delivery_execution_blocked(report)
                                            and 'DELIVERY_REQUIREMENTS_CHANGED' not in issue_codes):
                                        report = self._delivery_reviewer(task_id, run['id']).review(task_id, run['id'])
                                    delivery['delivery_report'] = report
                    self.chat(task_id, message, run['id'], payload.get('nodeIds'), run=run, **delivery)
                    event('run.finished', 'Versioned chat completed', operation='chat',
                          duration_ms=round((perf_counter()-started)*1000))
                    return {'status': 'succeeded', 'message': ''}
                result = self.v2_executor.run(payload)
                event('run.finished' if result['status'] == 'succeeded' else 'run.failed',
                      'Versioned run completed', level='info' if result['status'] == 'succeeded' else 'error',
                      operation=run.get('operation', ''), duration_ms=round((perf_counter()-started)*1000))
                return result
            return self._execute_run(payload)

    def _execute_run(self, payload: dict):
        run, task = payload["run"], payload["task"]
        task_id = task["id"]
        if run["taskId"] != task_id:
            raise ValueError("Run/task mismatch")
        started = perf_counter()
        event('run.start', 'Run started', operation=run.get('operation', ''))
        try:
            operation = run["operation"]
            if operation == "extract":
                self.executor.extract(task_id, run.get("inputAssets") or [a["id"] for a in payload["assets"] if a["kind"] == "source"])
                current = self.api.snapshot(task_id)["task"]
                if (not any(n["type"] == "plan" for n in current["graph"]["nodes"]) or
                    any(n["type"] == "plan" and n["data"].get("needsRebind") for n in current["graph"]["nodes"])):
                    self.plan(task_id, run["id"])
                    exports = [n["id"] for n in self.api.snapshot(task_id)["task"]["graph"]["nodes"] if n["type"] == "export"]
                    self.executor.execute_graph(task_id, exports)
            elif operation == "chat":
                self.chat(task_id, run.get("message") or "", run["id"], payload.get("nodeIds"), run=run)
            elif operation == "generate":
                current_snapshot = self.api.snapshot(task_id)
                current = current_snapshot["task"]
                source_nodes = {node['id']: node for node in current['graph']['nodes']
                                if node['type'] == 'source'}
                pending_sources = [asset['id'] for asset in current_snapshot['assets']
                                   if asset['kind'] == 'source'
                                   and asset.get('nodeId') in source_nodes
                                   and source_nodes[asset['nodeId']]['data'].get('extractionStatus')
                                   not in ('complete', 'needs_visual_review')]
                if pending_sources:
                    self.executor.extract(task_id, pending_sources)
                    current = self.api.snapshot(task_id)['task']
                ids = payload.get("nodeIds") or ([run["nodeId"]] if run.get("nodeId") else [n["id"] for n in current["graph"]["nodes"] if n["type"] == "export"])
                captured_graph = task["graph"]
                has_plan = any(n['type'] == 'plan' for n in current['graph']['nodes'])
                if pending_sources or any(n["type"] == "plan" and (n["data"].get("needsRebind") or not n["data"].get("facts")) for n in current["graph"]["nodes"]) or not has_plan:
                    self.plan(task_id, run["id"], refresh=bool(pending_sources and has_plan))
                    captured_graph = self.api.snapshot(task_id)["task"]["graph"]
                    if not ids:
                        ids = [n["id"] for n in self.api.snapshot(task_id)["task"]["graph"]["nodes"] if n["type"] == "export"]
                self.executor.execute_graph(task_id, ids, graph=captured_graph)
            elif operation == "export":
                current = self.api.snapshot(task_id)["task"]
                self.executor.execute_graph(task_id, [n["id"] for n in current["graph"]["nodes"] if n["type"] == "export"], graph=task["graph"])
            else:
                raise ValueError("Unsupported run operation")
            event('run.finished', 'Run succeeded', operation=operation,
                  duration_ms=round((perf_counter()-started)*1000))
            return {"status":"succeeded","message":""}
        except Exception as exc:
            from .image_model import UnknownSubmission
            if isinstance(exc, UnknownSubmission):
                status = "unknown"; message = "Image submission outcome is unknown; check provider before retry"
            elif isinstance(exc, PlanningOutputError):
                status = "failed"; message = str(exc)
            else:
                status = "failed"; message = "Agent execution failed; check server logs"
            event('run.failed', 'Run failed', level='error', error=exc, operation=run.get('operation', ''),
                  duration_ms=round((perf_counter()-started)*1000))
            safe = message[:500]
            try:
                self.api.actions(task_id, lambda _: [], {"text":safe,"refs":[]})
            except Exception:
                pass
            return {"status":status,"message":safe}

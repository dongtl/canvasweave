"""Small, scoped language tools for current images, history and edit candidates."""
from __future__ import annotations

import json
import uuid

import httpx
from langchain.tools import ToolRuntime
from langchain_core.tools import ToolException, tool

from .business import api_error_code


_REFRESH_SELECTION = ('画布版本或当前图片已变化。调用 read_canvas_images 核对图片和真实素材 ID，'
                      '用 get_latest_task 读取最新 revision，再按用户要求决定是否提交。')
_ACCESS_DENIED = '当前运行无权访问画布图片操作。停止本次操作。'
_REJECTIONS = {
    'REVISION_CONFLICT': _REFRESH_SELECTION,
    'CANVAS_SELECTION_CHANGED': _REFRESH_SELECTION,
    'PARENT_RUN_REQUIRED': '缺少上级运行上下文。停止本次操作。',
    'RUN_NOT_FOUND': '上级运行不存在或不属于当前项目。停止本次操作。',
    'RUN_FINISHED': '上级运行已结束或未处于活动状态。停止本次操作。',
    'GOAL_STOPPED': '目标已停止或正在等待用户。停止本次操作。',
    'RUN_CANCELLED': '运行已取消或已被替换。停止本次操作。',
    'REVIEW_ONLY': '复查运行只能读取现有图片。停止选用或修改。',
    'IDEMPOTENCY_CONFLICT': '此请求标识已用于其他操作。先核对原请求及已保存的结果，不要重新提交或改用新标识。',
    'CANVAS_IMAGE_NOT_FOUND': '未找到该图片位置。调用 read_canvas_images 核对位置。',
    'INVALID_CANVAS_IMAGE': '请选择当前项目中真实存在的图片素材。',
    'INVALID_EDIT_BASE': '底图必须来自该位置的版本。调用 read_canvas_image_versions 核对。',
    'INVALID_EDIT': '请核对用户的修改说明和所选尺寸。',
}


def build_canvas_content_tools(api, task_id, parent_run_id, ensure_running):
    def validate_page(offset, limit):
        if offset < 0 or not 1 <= limit <= 50:
            raise ToolException('分页范围不合法：offset 至少为 0，limit 为 1–50。')

    def page(values, offset, limit):
        return values[offset:offset + limit], (offset + limit if offset + limit < len(values) else None)

    def call(action):
        ensure_running()
        try:
            return action()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if status in (401, 403):
                raise ToolException(_ACCESS_DENIED) from None
            if 400 <= status < 500:
                raise ToolException(_REJECTIONS.get(api_error_code(exc),
                    '画布服务拒绝了请求。请核对用户要求和操作参数，不要自动重试。')) from None
            raise ToolException('请求回执尚未确认。先调用 read_canvas_images 核对当前图片和已保存结果，'
                                '不要自动重新提交生成。') from None
        except (httpx.TimeoutException, httpx.TransportError):
            raise ToolException('与画布服务连接中断，回执尚未确认。先调用 read_canvas_images 核对，'
                                '不要自动重新提交生成。') from None

    def identity(runtime, operation):
        if not runtime.tool_call_id:
            raise ToolException('工具调用缺少稳定身份，本次未提交。')
        return str(uuid.uuid5(uuid.NAMESPACE_URL,
                             f'{parent_run_id}:{operation}:{runtime.tool_call_id}'))

    @tool
    def read_canvas_images(offset: int = 0, limit: int = 20) -> str:
        """Read current canvas image positions, true asset IDs, display versions and pending updates. Read-only; no generation or selection. Use get_latest_task for the revision and read_canvas_image_versions for paged history."""
        validate_page(offset, limit)
        result = call(lambda: api.canvas_images(task_id, parent_run_id))
        images, next_offset = page(result.get('images', []), offset, limit)
        summaries = [{key: image[key] for key in ('id', 'nodeId', 'output', 'index', 'label',
                      'current', 'candidateCount', 'pendingNodeIds') if key in image} |
                     {'versionCount': len(image.get('versions', []))} for image in images]
        return json.dumps({'images': summaries, 'nextOffset': next_offset,
                           **({'revision': result['revision']} if 'revision' in result else {})}, ensure_ascii=False)

    @tool
    def read_canvas_image_versions(content_id: str, offset: int = 0, limit: int = 20) -> str:
        """Read one image position's saved versions and candidates. Display version is not AssetRef.version. Viewing history never changes the currently used image."""
        validate_page(offset, limit)
        result = call(lambda: api.canvas_images(task_id, parent_run_id))
        image = next((item for item in result.get('images', []) if item.get('id') == content_id), None)
        if image is None:
            raise ToolException('该图片内容位置不存在。调用 read_canvas_images 选择实际存在的内容 ID。')
        versions, next_offset = page(image.get('versions', []), offset, limit)
        return json.dumps({'contentId': content_id, 'current': image.get('current'),
                           'versions': versions, 'nextOffset': next_offset}, ensure_ascii=False)

    @tool
    def select_canvas_image(content_id: str, asset_id: str, expected_current_asset_id: str,
                            expected_revision: int, runtime: ToolRuntime) -> str:
        """Use an existing task image at one canvas position, including a user-uploaded replacement or a saved candidate. Does not generate, edit, overwrite files or update downstream results. Read current IDs and revision first. Use this for replacing an image with an uploaded file; never call edit merely to copy that file."""
        request_id = identity(runtime, 'select_canvas_image')
        result = call(lambda: api.select_canvas_image(task_id, content_id, {
            'parentRunId': parent_run_id, 'requestId': request_id,
            'expectedRevision': expected_revision, 'expectedCurrentAssetId': expected_current_asset_id,
            'assetId': asset_id}))
        image = next((item for item in result.get('images', []) if item.get('id') == content_id), None)
        if image is None:
            raise ToolException('已收到回执，但未找到对应图片。调用 read_canvas_images 核对已保存选择。')
        return json.dumps({'contentId': content_id, 'current': image['current'],
                           'pendingNodeIds': image.get('pendingNodeIds', []),
                           'revision': result['task']['revision'], 'requestId': request_id,
                           'runSubmitted': False,
                           'nextStep': '图片选择已保存，后续结果尚未更新。按用户本次要求决定是否继续。'},
                          ensure_ascii=False)

    @tool
    def edit_canvas_image(content_id: str, base_asset_id: str, prompt: str,
                          expected_revision: int, runtime: ToolRuntime, size: str = '') -> str:
        """Only when the user explicitly requests AI changes, queue an edit candidate based on the specified existing image version. Current image remains unchanged until the user selects a result. Returns an admission receipt, never a claim that generation or visual acceptance finished."""
        if not prompt.strip():
            raise ToolException('请先补充希望修改的内容，本次未提交生成。')
        request_id = identity(runtime, 'edit_canvas_image')
        result = call(lambda: api.edit_canvas_image(task_id, content_id, {
            'parentRunId': parent_run_id, 'requestId': request_id,
            'expectedRevision': expected_revision, 'baseAssetId': base_asset_id,
            'prompt': prompt, **({'size': size} if size else {})}))
        run = result.get('run') or {}
        if not run.get('id'):
            raise ToolException('未取得完整的生成回执。先核对运行记录，不要自动重新提交。')
        return json.dumps({'runId': run['id'], 'status': run.get('status'),
                           'nodeId': result.get('nodeId'), 'revision': result['task']['revision'],
                           'runSubmitted': True, 'currentImageChanged': False,
                           'nextStep': '等待实际生成结果。修改版先保留为候选，选用后再决定后续更新。'},
                          ensure_ascii=False)

    tools = [read_canvas_images, read_canvas_image_versions, select_canvas_image, edit_canvas_image]
    for item in tools:
        item.handle_tool_error = True
        item.handle_validation_error = '参数不完整或类型不正确。本次未提交，请读取画布图片及工具参数后修正。'
    return tools

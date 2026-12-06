"""Scoped current reads and bounded historical evidence, with no read cursor state."""
import json

import httpx
from langchain_core.tools import ToolException, tool


def build_canvas_read_tools(api, task_id, ensure_running):
    def read(action):
        try:
            return json.dumps(action(), ensure_ascii=False, default=str)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in {400, 404, 409, 422}:
                raise ToolException('当前画布读取未成功。核对项目、节点、序号和读取范围；未返回不表示内容不存在。') from None
            raise

    @tool
    def read_canvas_context(node_ids: list[str] | None = None, after_sequence: int | None = None,
                            node_limit: int = 25, include_details: bool = False) -> str:
        """Read consistent scoped canvas configuration, selection, execution, review and control facts.

        Scope is relevance, not permission. Preserve coverage/total/hasMore and view watermark.
        Use include_details=true for full goal/control descriptions; large node values
        are previews with exact get_node reads. Changes are a bounded summary;
        use read_canvas_changes for exact semantic/control history, including deleted nodes and stopped goals.
        """
        ensure_running()
        if not 1 <= node_limit <= 50 or (after_sequence is not None and after_sequence < 0):
            raise ToolException('node_limit 必须为 1..50，after_sequence 必须非负。')
        if node_ids is not None and any(not item.strip() for item in node_ids):
            raise ToolException('node_ids 必须使用非空稳定节点 ID。')
        return read(lambda: api.canvas_context(task_id, node_ids=node_ids,
            after_sequence=after_sequence, node_limit=node_limit, include_details=include_details))

    @tool
    def read_canvas_changes(after_sequence: int = 0, through_sequence: int | None = None,
                            node_id: str = '', limit: int = 20) -> str:
        """Read exact canvas semantic/control history with before/after values, deleted identities and goal stops.

        Continue with nextSequence as after_sequence; pin through_sequence to the first
        page's watermark for a consistent history interval. hasMore=false is complete
        only for that interval and node filter, never all project history.
        """
        ensure_running()
        if after_sequence < 0 or not 1 <= limit <= 100 or (
                through_sequence is not None and through_sequence < after_sequence):
            raise ToolException('序号必须非负，through_sequence 不小于 after_sequence，limit 为 1..100。')
        return read(lambda: api.canvas_changes(task_id, after_sequence=after_sequence,
            through_sequence=through_sequence, node_id=node_id or None, limit=limit))

    return [read_canvas_context, read_canvas_changes]

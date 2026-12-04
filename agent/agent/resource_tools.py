"""Discover and deliberately save reusable Skill packages, never base instructions."""
from __future__ import annotations

import json
import copy
import hashlib
from functools import wraps

from langchain_core.tools import ToolException, tool

from .agent_resources import _path
from .skill_dependencies import SkillDependencyResolver, dependency_evidence


def build_resource_tools(catalog, ensure_running, on_read=None, pinned_snapshot=None):
    """Read pinned turn resources unless latest=True explicitly inspects live state."""
    pinned = copy.deepcopy(pinned_snapshot) if pinned_snapshot is not None else None

    def snapshot(latest=False):
        return catalog.snapshot() if latest or pinned is None else pinned

    def skill(skill_id, latest=False, resources=None):
        found = next((s for s in (resources if resources is not None else snapshot(latest))['skills'] if s['id'] == skill_id), None)
        if found is None:
            raise ValueError('未找到该技能，请先查询资源目录')
        if not found.get('enabled', True):
            raise ValueError('该技能已停用（disabled），请先在设置中启用')
        return found

    @tool
    def list_skill_resources(query: str = '', offset: int = 0, limit: int = 20) -> str:
        """List/search reusable Skill metadata without loading full instructions or references. Read a selected Skill explicitly with read_skill_resource."""
        ensure_running()
        if offset < 0 or not 1 <= limit <= 100:
            raise ValueError('offset不能为负数，limit须为1至100')
        fields = ['id', 'name', 'description', 'version', 'source', 'status', 'scriptExecution', 'enabled']
        matched = [{key: item.get(key) for key in fields} for item in snapshot()['skills']
                   if item.get('enabled', True) and query.casefold() in ' '.join(str(item.get(k, '')) for k in ['id', 'name', 'description']).casefold()]
        return json.dumps({'items': matched[offset:offset + limit], 'total': len(matched),
                           'nextOffset': offset + limit if offset + limit < len(matched) else None}, ensure_ascii=False)

    @tool
    def read_skill_resource(skill_id: str, path: str = 'SKILL.md', offset: int = 0, limit: int = 12000, latest: bool = False) -> str:
        """Read this turn's pinned Skill or reference/script in character pages. SKILL.md also returns its declared required documents and dependencyStatus; incomplete means required instructions are missing. Set latest=True only to inspect live content without replacing active instructions. Disabled Skills cannot be read. Scripts require an explicit read and are never auto-loaded or executed."""
        ensure_running()
        _path(path)
        if offset < 0 or not 1 <= limit <= 50000:
            raise ValueError('offset不能为负数，limit须为1至50000')
        read_snapshot = snapshot(latest)
        record = skill(skill_id, latest, read_snapshot)
        files = {'SKILL.md': record['content'], **{f['path']: f['content'] for f in record.get('files', [])}}
        if path not in files:
            raise ValueError('未找到技能附件，请核对文件列表中的路径')
        content = files[path]
        selected = content[offset:offset + limit]
        pinned_record = next((s for s in pinned['skills'] if s['id'] == skill_id), None) if pinned is not None else None
        evidence = {'id': skill_id, 'skillId': skill_id, 'path': f'/skills/{skill_id}/{path}',
                    'version': record['version'], 'pinnedVersion': pinned_record['version'] if pinned_record else None,
                    'offset': offset, 'length': len(selected), 'totalCharacters': len(content),
                    'contentHash': hashlib.sha256(content.encode('utf-8')).hexdigest(),
                    'complete': offset == 0 and len(selected) == len(content),
                    'unit': 'characters', 'toolName': 'read_skill_resource', 'compliance': 'not_evaluated'}
        dependencies = SkillDependencyResolver.from_snapshot(pinned if pinned is not None else read_snapshot).load_required(evidence['path'])
        if latest and pinned is not None and path == 'SKILL.md' and (
                pinned_record is None or pinned_record['version'] != record['version']):
            dependencies = {'requiredFiles': [], 'dependencyStatus': 'incomplete', 'dependencyErrors': [{
                'code': 'preview_not_active', 'requiredBy': evidence['path'],
                'message': '这是本轮固定快照之外的最新版本预览，未加载其依赖；新版本下轮生效。'}]}
        result = json.dumps({**evidence, 'content': selected,
                             'nextOffset': offset + limit if offset + limit < len(content) else None,
                             'files': list(files), **dependencies}, ensure_ascii=False)
        ensure_running()
        if on_read is not None:
            on_read(dict(evidence))
            for item in dependencies['requiredFiles']:
                on_read(dependency_evidence(item, 'read_skill_resource'))
        return result

    @tool
    def save_reusable_skill(skill_id: str, name: str, description: str, content: str,
                            version: str | None = None, files: list[dict] | None = None) -> str:
        """Save reusable instructions ONLY when the user explicitly asks to save/reuse a method or Skill. Do not automatically collect customer facts or promote unconfirmed memory. Provide SKILL.md content and optional auxiliary text files [{path,content}]. To update, first read and supply the current version; a new id needs no version. Omitting files preserves existing attachments. This tool cannot edit SOUL, AGENTS or roles. Saved instructions become discoverable next turn; the active snapshot is unchanged, but explicit read_skill_resource can inspect them now. Script attachments are never executed."""
        ensure_running()
        if not name.strip() or len(name) > 200 or not description.strip() or len(description) > 4000 or not content.strip():
            raise ValueError('请提供非空且未超过长度限制的技能名称、说明与正文')
        if files is not None:
            if len(files) > 100:
                raise ValueError('技能附件不能超过100个文件')
            for entry in files:
                if not isinstance(entry.get('path'), str) or not isinstance(entry.get('content'), str):
                    raise ValueError('每个技能附件须有文本格式的路径与内容')
        payload = {'id': skill_id, 'name': name, 'description': description, 'content': content,
                   'expectedVersion': version, 'scriptExecution': 'disabled; registered tools only',
                   'status': 'candidate'}
        if files is not None:
            payload['files'] = files
        # Catalog rechecks the version under its write lock, including create races.
        saved = catalog.update({'skills': [payload]})
        record = next(s for s in saved['skills'] if s['id'] == skill_id)
        return json.dumps({'id': skill_id, 'path': f'/skills/{skill_id}/SKILL.md', 'version': record['version'],
                           'files': ['SKILL.md'] + [f['path'] for f in record.get('files', [])],
                           'activeSnapshotChanged': False,
                           'message': '已保存复用候选，下轮可加载。本轮固定指令不变；可用 read_skill_resource(latest=True) 显式查看新版本。'}, ensure_ascii=False)

    @tool
    def delete_reusable_skill(skill_id: str, version: str) -> str:
        """Delete a Skill ONLY when the user explicitly asks to remove it. Supply its exact live version (read latest=True). Other Skill references block deletion; role references are cleaned atomically. This does not change the active turn's pinned resources."""
        ensure_running()
        if not version:
            raise ValueError('删除必须提供当前版本（version）')
        catalog.update({'deleteSkills': [{'id': skill_id, 'expectedVersion': version}]})
        return json.dumps({'id': skill_id, 'version': version, 'deleted': True,
                           'activeSnapshotChanged': False, 'message': '已删除，下轮生效；本轮固定资源快照保持不变。'}, ensure_ascii=False)

    def guard(function):
        @wraps(function)
        def guarded(*args, **kwargs):
            try:
                return function(*args, **kwargs)
            except ValueError as exc:
                raise ToolException(str(exc)) from None
        return guarded

    result = [list_skill_resources, read_skill_resource, save_reusable_skill, delete_reusable_skill]
    for item in result:
        item.func = guard(item.func)
        item.handle_tool_error = True
        item.handle_validation_error = '技能工具参数无效，请按参数说明修正后重试。'
    return result

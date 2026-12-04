"""Versioned resource overlays; bundled defaults are never modified at runtime."""
from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import threading
from datetime import datetime, timezone
import yaml

from .roles import default_roles


class ResourceConflict(ValueError):
    pass


class ResourceDependencyError(ValueError):
    def __init__(self, dependencies):
        self.dependencies = sorted(set(dependencies))
        super().__init__('无法删除：仍被以下技能引用，请先修改引用或一并删除：' + ', '.join(self.dependencies))


class _UniqueKeyLoader(yaml.SafeLoader):
    pass


def _unique_mapping(loader, node, deep=False):
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if not isinstance(key, str) or key in mapping:
            raise ValueError('技能头部包含无效或重复字段')
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


_UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _unique_mapping)


def _normalize_skill(value, is_new):
    if is_new and (len(value['id']) > 64 or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', value['id'])):
        raise ValueError('新技能标识须为1至64位小写字母、数字和单个连字符')
    for key, bound in [('name', 200), ('description', 4000)]:
        text = value.get(key)
        if not isinstance(text, str) or not text.strip() or len(text) > bound:
            raise ValueError('技能字段无效或超出长度限制：' + key)
    value.setdefault('enabled', True)
    if not isinstance(value['enabled'], bool):
        raise ValueError('技能启用状态 enabled 必须为布尔值')
    value.setdefault('files', [])
    if not isinstance(value['files'], list) or len(value['files']) > 100:
        raise ValueError('技能附件必须是数组，且不超过100个文件')
    paths = set()
    for entry in value['files']:
        if not isinstance(entry, dict):
            raise ValueError('技能附件格式无效')
        path = _path(entry.get('path'))
        if path == 'SKILL.md' or path in paths or not isinstance(entry.get('content'), str) or len(entry['content']) > 500_000:
            raise ValueError('技能附件路径重复、占用主文件名或内容无效')
        paths.add(path)
    content = value['content'].lstrip('\ufeff')
    if not content.strip():
        raise ValueError('技能正文不能为空')
    header = {}
    body = content
    if content.splitlines()[0].strip() == '---':
        lines = content.splitlines(keepends=True)
        closing = next((n for n, line in enumerate(lines[1:], 1) if line.strip() == '---'), None)
        if closing is None:
            raise ValueError('技能头部缺少结束分隔符 ---')
        text = ''.join(lines[1:closing])
        if len(text) > 32000:
            raise ValueError('技能头部超过长度限制')
        try:
            header = yaml.load(text, Loader=_UniqueKeyLoader)
        except yaml.YAMLError as exc:
            raise ValueError('技能头部 YAML 格式无效') from exc
        if not isinstance(header, dict) or any(not isinstance(v, (str, bool, int, float, type(None)))
                                               for k, v in header.items() if k != 'metadata'):
            raise ValueError('技能头部除 metadata 外必须是简单字段组成的映射')
        if 'metadata' in header:
            from .skill_dependencies import validate_required_files
            metadata = header['metadata']
            validate_required_files(metadata)
            if metadata is not None and any(not isinstance(v, (str, bool, int, float, type(None)))
                                            for k, v in metadata.items() if k != 'required_files'):
                raise ValueError('技能 metadata 除 required_files 外必须使用简单字段')
        for key in ('name', 'description'):
            if key in header and (not isinstance(header[key], str) or not header[key].strip()):
                raise ValueError('技能头部字段必须是非空文本：' + key)
        body = ''.join(lines[closing + 1:])
    header.update(name=value['id'], description=value['description'])
    value['content'] = '---\n' + yaml.safe_dump(header, allow_unicode=True, sort_keys=False).strip() + '\n---\n' + body
    if len(value['content']) > 500_000:
        raise ValueError('技能正文超过长度限制')


def _version(item):
    value = {k: v for k, v in item.items() if k not in {'version', 'expectedVersion'}}
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _path(value):
    if not isinstance(value, str) or not value or '\\' in value or ':' in value or '\x00' in value:
        raise ValueError('资源路径（path）无效，不能使用绝对路径或越界路径')
    path = PurePosixPath(value)
    if path.is_absolute() or any(p in {'', '.', '..'} for p in value.split('/')):
        raise ValueError('资源路径（path）无效，不能使用绝对路径或越界路径')
    return value


class ResourceCatalog:
    _lock = threading.RLock()

    def __init__(self, runtime_dir, bundled_dir=None):
        self.bundled = Path(bundled_dir or Path(__file__).parent).resolve()
        self.runtime = Path(runtime_dir).resolve()
        if self.runtime == self.bundled or self.bundled in self.runtime.parents:
            raise ValueError('运行资源目录必须位于随代码发布的资源目录之外')
        self.runtime.mkdir(parents=True, exist_ok=True)
        self.state_path = self.runtime / 'catalog.json'
        if self.state_path.is_symlink():
            raise ValueError('资源存储文件不能是符号链接')

    def _defaults(self):
        instructions = [dict(name=p.name, content=p.read_text(encoding='utf-8'), source='bundled', scope='platform')
                        for p in sorted((self.bundled / 'profiles').glob('*.md'))]
        skills = []
        for entry in sorted((self.bundled / 'skills').glob('*/SKILL.md')):
            content = entry.read_text(encoding='utf-8')
            files = []
            for p in sorted(entry.parent.rglob('*')):
                if p.is_file() and not p.is_symlink() and p.suffix in {'.md', '.py', '.json', '.txt'} and p != entry:
                    files.append(dict(path=p.relative_to(entry.parent).as_posix(), content=p.read_text(encoding='utf-8')))
            desc = re.search(r'^description:\s*(.+)$', content, re.M)
            skills.append(dict(id=entry.parent.name, name=entry.parent.name,
                               description=desc[1] if desc else entry.parent.name, content=content,
                               files=files, enabled=True, source='bundled', status='available',
                               scriptExecution='disabled; registered tools only'))
        result = dict(instructions=instructions, roles=default_roles(), skills=skills)
        for items in result.values():
            for item in items:
                item.setdefault('source', 'bundled')
                item['version'] = _version(item)
        return result

    def snapshot(self):
        with self._lock:
            if self.state_path.is_symlink():
                raise ValueError('资源存储文件不能是符号链接')
            state = self._defaults()
            deleted = set()
            if self.state_path.exists():
                overrides = json.loads(self.state_path.read_text(encoding='utf-8'))
                deleted = set(overrides.get('deletedSkills', []))
                for group, items in state.items():
                    key = 'name' if group == 'instructions' else 'id'
                    mapped = {v[key]: v for v in items}
                    # Older catalogs persisted a complete snapshot. Only explicit
                    # edits were marked runtime (including newly registered roles);
                    # ignore bundled/missing-source copies so deployments can update defaults.
                    mapped.update({v[key]: v for v in overrides.get(group, [])
                                   if v.get('source') == 'runtime'})
                    state[group] = list(mapped.values())
            state['skills'] = [s for s in state['skills'] if s['id'] not in deleted]
            for item in state['skills']:
                # Legacy runtime entries remain readable without rewriting their version.
                item.setdefault('enabled', True)
                item.setdefault('files', [])
            for role in state['roles']:
                kept = [s for s in role.get('skills', []) if s not in deleted]
                if kept != role.get('skills', []):
                    role['skills'] = kept
                    role['version'] = _version(role)
            return copy.deepcopy(state)

    def update(self, payload):
        with self._lock:
            if not isinstance(payload, dict) or set(payload) - {'instructions', 'roles', 'skills', 'deleteSkills'}:
                raise ValueError('请求包含未知资源类型')
            current = self.snapshot()
            previous = copy.deepcopy(current)
            deleted = set(json.loads(self.state_path.read_text(encoding='utf-8')).get('deletedSkills', [])) if self.state_path.exists() else set()
            deleting = payload.get('deleteSkills', [])
            if not isinstance(deleting, list) or len(deleting) > 100:
                raise ValueError('技能删除列表无效或超过100项')
            delete_ids = set()
            originals = {s['id']: s for s in current['skills']}
            for entry in deleting:
                if not isinstance(entry, dict) or not isinstance(entry.get('id'), str) or entry['id'] in delete_ids:
                    raise ValueError('技能删除项无效或重复')
                original = originals.get(entry['id'])
                if original is None or not entry.get('expectedVersion') or entry['expectedVersion'] != original['version']:
                    raise ResourceConflict('技能版本（version）已变化或缺失，请重新读取后删除')
                delete_ids.add(entry['id'])
            for group, changes in payload.items():
                if group == 'deleteSkills':
                    continue
                if not isinstance(changes, list) or len(changes) > 100:
                    raise ValueError('资源列表无效或超过100项')
                key = 'name' if group == 'instructions' else 'id'
                mapped = {v[key]: v for v in current[group]}
                seen = set()
                for change in changes:
                    if not isinstance(change, dict):
                        raise ValueError('资源条目格式无效')
                    ident = change.get(key, '')
                    if not isinstance(ident, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,99}', ident) or ident in seen or '..' in ident:
                        raise ValueError('资源标识无效或重复')
                    seen.add(ident)
                    if group == 'skills' and ident in delete_ids:
                        raise ValueError('不能在同一次请求中更新并删除同一技能')
                    old = mapped.get(ident)
                    expected = change.get('expectedVersion', change.get('version'))
                    if (old and expected != old['version']) or (not old and expected not in {None, ''}):
                        raise ResourceConflict('资源版本（version）已变化或缺失，请重新读取后保存')
                    value = {**(old or {}), **change}
                    value.pop('expectedVersion', None)
                    for field in (['instructions'] if group == 'roles' else ['content']):
                        if not isinstance(value.get(field), str) or len(value[field]) > 500_000:
                            raise ValueError('资源正文无效或超过长度限制')
                    if group == 'instructions' and ident not in {'SOUL.md', 'AGENTS.md', 'TOOLS.md', 'MEMORY.md'}:
                        raise ValueError('不支持修改该指令文件')
                    if group == 'roles':
                        for field in ['tools', 'skills']:
                            if not isinstance(value.get(field), list) or not all(isinstance(v, str) for v in value[field]):
                                raise ValueError('角色的工具或技能列表无效')
                    if group == 'skills':
                        _normalize_skill(value, old is None)
                        deleted.discard(ident)
                    value['source'] = 'runtime'
                    value['version'] = _version(value)
                    mapped[ident] = value
                current[group] = list(mapped.values())
            dependencies = set()
            for candidate in current['skills']:
                if candidate['id'] in delete_ids:
                    continue
                texts = [candidate['content']] + [f['content'] for f in candidate.get('files', [])]
                for ident in delete_ids:
                    reference = re.compile(r'/(?:active-skills|skills)/' + re.escape(ident) + r'(?=/|$|[\s\]\)\}\"\'<>`?#])')
                    if any(reference.search(text) for text in texts):
                        dependencies.add(candidate['id'])
            if dependencies:
                raise ResourceDependencyError(dependencies)
            current['skills'] = [s for s in current['skills'] if s['id'] not in delete_ids]
            for role in current['roles']:
                kept = [s for s in role.get('skills', []) if s not in delete_ids]
                if kept != role.get('skills', []):
                    role.update(skills=kept, source='runtime')
                    role['version'] = _version(role)
            deleted.update(delete_ids)
            overrides = {group: [v for v in items if v.get('source') == 'runtime']
                         for group, items in current.items()}
            if deleted:
                overrides['deletedSkills'] = sorted(deleted)
            raw = json.dumps(overrides, ensure_ascii=False, indent=2)
            if len(raw.encode()) > 8 * 1024 * 1024:
                raise ValueError('资源目录超过8MB存储限制')
            history = self.runtime / 'history'
            history.mkdir(exist_ok=True)
            if history.is_symlink():
                raise ValueError('历史记录目录不能是符号链接')
            stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
            (history / (stamp + '.json')).write_text(json.dumps(previous, ensure_ascii=False), encoding='utf-8')
            temp = self.runtime / ('catalog-' + stamp + '.tmp')
            temp.write_text(raw, encoding='utf-8')
            os.replace(temp, self.state_path)
            return self.snapshot()

    def files(self, snapshot=None):
        snap = self.snapshot() if snapshot is None else snapshot
        files = {'/profiles/' + v['name']: v['content'] for v in snap['instructions']}
        for skill in snap['skills']:
            if not skill.get('enabled', True):
                continue
            prefix = '/skills/' + skill['id'] + '/'
            files[prefix + 'SKILL.md'] = skill['content']
            files.update({prefix + _path(f['path']): f['content'] for f in skill.get('files', [])})
        return files

    def role(self, role_id):
        return next((r for r in self.snapshot()['roles'] if r['id'] == role_id), None)

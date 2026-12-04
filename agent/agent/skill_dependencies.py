"""Load explicitly required Skill documents from one mounted resource snapshot.

``metadata.required_files`` is a platform extension. It never grants filesystem,
network, or script access, and a successful read is not evidence of compliance.
"""
from __future__ import annotations

import hashlib
from pathlib import PurePosixPath

import yaml
from deepagents.backends.utils import validate_path


def _dependency_path(value: str, owner: str) -> str:
    if not isinstance(value, str) or not value or any(char in value for char in ('\\', ':', '\x00')):
        raise ValueError('required_files 仅支持当前技能包内路径或 /skills/ 下的虚拟文档路径')
    if value.startswith('/') and not value.startswith(('/skills/', '/active-skills/')):
        raise ValueError('required_files 不能读取主机绝对路径或外部资源')
    try:
        path = validate_path(value if value.startswith('/') else str(PurePosixPath(owner).parent / value),
                             allowed_prefixes=['/skills/', '/active-skills/'])
    except (TypeError, ValueError):
        raise ValueError('required_files 路径无效，不能越出已挂载的技能资源') from None
    path = path.replace('/active-skills/', '/skills/', 1)
    parts = PurePosixPath(path).parts
    if len(parts) < 4 or any(p.casefold() == 'scripts' for p in parts[3:]) or PurePosixPath(path).suffix.lower() not in {'.md', '.txt', '.rst'}:
        raise ValueError('required_files 只能自动加载文档（.md/.txt/.rst），脚本须显式按需读取')
    return path


def validate_required_files(metadata: object) -> list[str]:
    """Validate the project extension without reading files or checking existence."""
    if metadata is None:
        return []
    if not isinstance(metadata, dict):
        raise ValueError('技能 metadata 必须是映射')
    required = metadata.get('required_files', [])
    if not isinstance(required, list):
        raise ValueError('metadata.required_files 必须是文档路径字符串列表')
    for value in required:
        _dependency_path(value, '/skills/owner/SKILL.md')
    return list(required)


def _required_files(content: str) -> list[str]:
    lines = content.lstrip('\ufeff').splitlines()
    if not lines or lines[0].strip() != '---':
        return []
    closing = next((i for i, line in enumerate(lines[1:], 1) if line.strip() == '---'), None)
    if closing is None:
        raise ValueError('技能头部缺少结束分隔符，无法加载必需文件')
    try:
        header = yaml.safe_load('\n'.join(lines[1:closing]))
    except yaml.YAMLError:
        raise ValueError('技能头部 YAML 无效，无法加载必需文件') from None
    if not isinstance(header, dict):
        raise ValueError('技能头部必须是映射，无法加载必需文件')
    return validate_required_files(header.get('metadata'))


def dependency_evidence(item: dict, tool_name: str) -> dict:
    """Evidence only for a dependency whose content is included in the result."""
    return {**{key: value for key, value in item.items() if key != 'content'}, 'toolName': tool_name}


class SkillDependencyResolver:
    def __init__(self, files: dict[str, str], versions: dict | None = None):
        # No host filesystem or catalogue reads: this exact map is the boundary.
        self.files = {path.replace('/active-skills/', '/skills/', 1): content for path, content in files.items()
                      if path.startswith(('/skills/', '/active-skills/'))}
        self.versions = dict(versions or {})

    @classmethod
    def from_snapshot(cls, snapshot):
        files, versions = {}, {}
        for item in snapshot['skills']:
            if not item.get('enabled', True):
                continue
            base = '/skills/' + item['id'] + '/'
            files[base + 'SKILL.md'] = item['content']
            files.update({base + f['path']: f['content'] for f in item.get('files', [])})
            versions[item['id']] = item['version']
        return cls(files, versions)

    def load_required(self, path: str) -> dict:
        path = path.replace('/active-skills/', '/skills/', 1)
        result = {'requiredFiles': [], 'dependencyErrors': [], 'dependencyStatus': 'complete'}
        seen = {path}
        pending = [path] if path.endswith('/SKILL.md') else []
        while pending:
            owner = pending.pop(0)
            try:
                requirements = _required_files(self.files[owner])
            except (KeyError, ValueError) as exc:
                result['dependencyErrors'].append({'requiredBy': owner, 'code': 'invalid_required_files',
                    'message': str(exc) if isinstance(exc, ValueError) else '技能不在本轮已挂载资源中'})
                continue
            for requirement in requirements:
                target = _dependency_path(requirement, owner)
                if target in seen:
                    continue
                seen.add(target)
                skill_id = target.split('/')[2]
                if target not in self.files or f'/skills/{skill_id}/SKILL.md' not in self.files:
                    result['dependencyErrors'].append({'requiredBy': owner, 'path': target,
                        'code': 'required_file_unavailable', 'message': '必需文件未挂载、已停用或不存在；不能声明已完整读取此技能'})
                    continue
                content = self.files[target]
                result['requiredFiles'].append({'id': skill_id, 'skillId': skill_id, 'path': target,
                    'version': self.versions.get(skill_id, 'unversioned'),
                    'contentHash': hashlib.sha256(content.encode('utf-8')).hexdigest(),
                    'unit': 'characters', 'offset': 0, 'length': len(content), 'totalCharacters': len(content),
                    'complete': True, 'requiredBy': owner, 'readMode': 'required_file',
                    'compliance': 'not_evaluated', 'content': content})
                if target.endswith('/SKILL.md'):
                    pending.append(target)
        if result['dependencyErrors']:
            result['dependencyStatus'] = 'incomplete'
        return result

"""Evidence of actual Skill reads, separate from availability and compliance."""
from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from deepagents.backends.utils import validate_path
from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage
from langgraph.types import Command

from .skill_dependencies import SkillDependencyResolver, dependency_evidence


class SkillReadAuditMiddleware(AgentMiddleware):
    def __init__(self, files, versions, on_read):
        self.files, self.versions, self.on_read = files, versions or {}, on_read
        self.dependencies = SkillDependencyResolver(files, versions)

    def wrap_tool_call(self, request, handler):
        return self._after_read(request, handler(request))

    async def awrap_tool_call(self, request, handler):
        return self._after_read(request, await handler(request))

    def _after_read(self, request, result):
        call = request.tool_call
        if call['name'] != 'read_file':
            return result
        args = call.get('args') or {}
        # Match the canonical path read by the SDK, including accepted aliases
        # such as /skills/example/./SKILL.md and relative virtual paths.
        try:
            path = validate_path(args.get('file_path', ''))
        except (TypeError, ValueError):
            return result
        if path not in self.files or not path.startswith(('/skills/', '/active-skills/')):
            return result
        messages = [result] if isinstance(result, ToolMessage) else (getattr(result, 'update', {}) or {}).get('messages', [])
        success = next((m for m in messages if isinstance(m, ToolMessage) and m.status != 'error'), None)
        if success is None:
            return result
        content = self.files[path]
        skill_id = path.split('/')[2]
        dependencies = self.dependencies.load_required(path)
        if dependencies['requiredFiles'] or dependencies['dependencyErrors']:
            addition = ('\n\n<required-skill-files>\n'
                        + json.dumps(dependencies, ensure_ascii=False)
                        + '\n</required-skill-files>')
            combined = success.content + addition if isinstance(success.content, str) else [
                *success.content, {'type': 'text', 'text': addition}]
            updated = success.model_copy(update={'content': combined})
            if isinstance(result, ToolMessage):
                result = updated
            elif isinstance(result, Command):
                result = replace(result, update={**result.update,
                    'messages': [updated if item is success else item for item in messages]})
            else:
                return result
        # This describes the successful requested read window, not an assertion
        # that the model followed the instructions or saw every character.
        if self.on_read:
            self.on_read({'skillId': skill_id, 'path': path.replace('/active-skills/', '/skills/', 1),
                'version': self.versions.get(skill_id, 'unversioned'),
                'contentHash': hashlib.sha256(content.encode('utf-8')).hexdigest(),
                'unit': 'lines', 'offset': args.get('offset', 0), 'length': args.get('limit', 100),
                'totalLines': len(content.splitlines()), 'toolName': 'read_file',
                'compliance': 'not_evaluated'})
            for item in dependencies['requiredFiles']:
                self.on_read(dependency_evidence(item, 'read_file'))
        return result

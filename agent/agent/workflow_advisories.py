"""Non-blocking workflow guidance; valid graphs remain freely composable."""
from __future__ import annotations

from .node_definitions import get_definition


def image_workflow_advisories(graph: dict, selected_ids: list[str]) -> list[dict]:
    nodes = {node['id']: node for node in graph.get('nodes', [])}
    warnings = []
    for node_id in selected_ids:
        node = nodes[node_id]
        if node['type'] not in {'image.generate', 'image.edit'}:
            continue
        data = node.get('data') or {}
        values = data.get('inputsValues') or {}
        prompt = values.get('prompt') or {}
        selector = prompt.get('content')
        if (prompt.get('type') == 'ref' and isinstance(selector, list) and len(selector) == 2
                and selector[1] == 'text' and nodes.get(selector[0], {}).get('type') == 'document.extract'):
            warnings.append({'nodeId': node_id, 'field': 'prompt', 'code': 'DOCUMENT_TEXT_AS_IMAGE_PROMPT',
                'message': '当前把资料提取全文直接用作图片提示词。建议根据任务先整理画面主题、构图和需要出现的文字；'
                           '可使用文本模型或文本模板，也可由用户提供明确提示词。此提醒不限制连接方式。'})
        references = values.get('references')
        has_references = bool(references and (references.get('type') != 'constant' or references.get('content')))
        if references and references.get('type') == 'collection':
            has_references = any(item['type'] == 'ref' or not isinstance(item['content'], list) or item['content']
                                 for item in references['content'])
        definition = get_definition(node['type'], node.get('definitionVersion', 1))
        config = {**definition['defaults']['config'], **(data.get('config') or {})}
        if (node['type'] == 'image.generate' and config.get('preserveReference', False)
                and not has_references):
            warnings.append({'nodeId': node_id, 'field': 'references', 'code': 'PRESERVE_WITHOUT_REFERENCE',
                'message': '已要求参考原图但没有绑定图片，执行将被阻止。请实际看图并按作品选择原图；'
                           '严格保留客户实景或产品请使用确定性排版。仅纯创意图才明确关闭参考要求。'})
    return warnings

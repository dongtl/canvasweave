"""Validate admitted output reads and record the image positions actually used."""
from __future__ import annotations

from copy import deepcopy
import json


def content_id(node_id, output, index):
    return json.dumps([node_id, output, index], ensure_ascii=False, separators=(',', ':'))


def asset_refs(value, depth=0):
    if depth > 40:
        raise ValueError('Material output nesting exceeds limit')
    if isinstance(value, list):
        for item in value:
            yield from asset_refs(item, depth + 1)
    elif isinstance(value, dict):
        if 'assetId' in value:
            yield value
        else:
            for item in value.values():
                yield from asset_refs(item, depth + 1)


def validate_reuse_outputs(reused, nodes, targets, assets, task_id, definition_for, schema_matches):
    if not isinstance(reused, dict):
        raise ValueError('Reused outputs must be an object')
    for node_id, outputs in reused.items():
        if node_id not in nodes or node_id in targets:
            raise ValueError('An executed target cannot be replaced with reused outputs')
        node = nodes[node_id]
        schema = definition_for(node['type'], node.get('definitionVersion', 1))['outputSchema']
        if not isinstance(outputs, dict) or not outputs or not schema_matches(outputs, schema):
            raise ValueError('Reused outputs do not match the source output schema')
        for ref in asset_refs(outputs):
            identifier = ref.get('assetId')
            if not isinstance(identifier, str) or not identifier:
                raise ValueError('Reused material identity must be a nonempty asset ID')
            asset = assets.get(identifier)
            if asset is None or asset.get('taskId') != task_id:
                raise ValueError('Reused material does not belong to the current task')
            if ('version' in ref and (isinstance(ref['version'], bool)
                    or not isinstance(ref['version'], int) or ref['version'] != asset.get('version'))):
                raise ValueError('Reused material version does not match the admitted asset')
            if ref.get('mimeType') and ref['mimeType'] != asset.get('mimeType'):
                raise ValueError('Reused material media type does not match the admitted asset')
    return deepcopy(reused)


def _selectors(binding):
    if binding.get('type') == 'ref':
        yield binding['content']
    elif binding.get('type') == 'collection':
        for member in binding['content']:
            yield from _selectors(member)


def _registered_ref(item, assets):
    asset = assets[item['assetId']]
    return {'assetId': asset['id'], 'mimeType': asset['mimeType'],
            **({'version': asset['version']} if 'version' in asset else {})}


def consumed_image_versions(bindings, inputs, outputs, assets, action):
    """Direct image uses only; a reused source is never claimed as newly produced."""
    used = {}
    for name, binding in bindings.items():
        consumed = {ref['assetId'] for ref in asset_refs(inputs.get(name))}
        for selector in _selectors(binding):
            source, output = selector[:2]
            value = outputs.get(source, {}).get(output)
            slots = list(enumerate(value)) if isinstance(value, list) else [(0, value)]
            for index, item in slots:
                if len(selector) > 2 and selector[2].isdecimal() and index != int(selector[2]):
                    continue
                if not isinstance(item, dict) or item.get('assetId') not in consumed:
                    continue
                asset = assets.get(item['assetId'], {})
                if asset.get('mimeType', '').startswith('image/'):
                    used[content_id(source, output, index)] = _registered_ref(item, assets)
    if action and action.get('kind') == 'edit' and action.get('contentId'):
        base = inputs.get('image')
        if (isinstance(base, dict) and base.get('assetId') == action.get('baseAssetId')
                and base.get('assetId') in assets):
            used[action['contentId']] = _registered_ref(base, assets)
    return used

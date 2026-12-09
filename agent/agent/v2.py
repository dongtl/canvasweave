"""Versioned node execution against an API-owned graph and NodeRun ledger."""
from __future__ import annotations

import hashlib
from copy import deepcopy
import io
import json
import re
import uuid
import httpx
from datetime import datetime, timezone
from time import perf_counter

from PIL import Image
from langchain_core.messages import HumanMessage

from .diagnostics import safe_error, event, redact
from .extract import extract_document, image_media_type
from .image_model import ImageRequestRejected, UnknownSubmission, image_uri, validate_size, validate_reference_count
from .image_ops_v2 import layout_image, grid_images, export_assets, _geometry
from .node_definitions import HANDLERS, get_definition, list_definitions, register
from .runtime_control import RunInterrupted
from .tool_schemas import valid_selector_segment
from .canvas_execution import validate_reuse_outputs, consumed_image_versions
from .execution_failure import execution_failure, normalize_execution_failure, ProviderRequestRejected
from .reference_images import prepare_image_references, persist_reference_preparations

_TEMPLATE = re.compile(r'\{\{\s*([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}')
_SIZE_PART = r'(?:[1-9][0-9]{0,4}|\{\{\s*[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+\s*\}\})'
_COMPOSED_SIZE = re.compile(_SIZE_PART + 'x' + _SIZE_PART)
_PAID = frozenset({'llm', 'image.generate', 'image.edit'})
_JSON_TYPES = ('string', 'integer', 'number', 'boolean', 'array', 'object')


class NodePreflightError(ValueError):
    """An image setting rejected before execution with a precise canvas owner."""

    def __init__(self, node_id: str, field: str, label: str, detail: str):
        self.node_id, self.field = node_id, field
        super().__init__(f'节点 {node_id}（{label}）的 {field} 不合法：{detail}')


def _known_rejection(exc):
    status = getattr(exc, 'status_code', None)
    if status is None and isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
    return isinstance(status, int) and 400 <= status < 500


def _timestamp():
    return datetime.now(timezone.utc).isoformat()


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     default=str, separators=(',', ':')).encode()).hexdigest()


def _json_type(value, schema):
    kind = schema.get('type')
    if kind == 'string': return isinstance(value, str)
    if kind == 'integer': return isinstance(value, int) and not isinstance(value, bool)
    if kind == 'number': return isinstance(value, (int, float)) and not isinstance(value, bool)
    if kind == 'boolean': return isinstance(value, bool)
    if kind == 'array': return isinstance(value, list)
    if kind == 'object': return isinstance(value, dict)
    return True


def _collection_item_matches(value, schema):
    if not _json_type(value, schema) or ('enum' in schema and value not in schema['enum']):
        return False
    if isinstance(value, list):
        return (schema.get('minItems', 0) <= len(value) <= schema.get('maxItems', len(value))
                and all(_collection_item_matches(item, schema.get('items', {})) for item in value))
    if isinstance(value, dict):
        properties = schema.get('properties', {})
        return (all(key in value for key in schema.get('required', []))
                and (schema.get('additionalProperties') is not False or all(key in properties for key in value))
                and all(_collection_item_matches(value[key], field) for key, field in properties.items() if key in value))
    if isinstance(value, str):
        return (schema.get('minLength', 0) <= len(value) <= schema.get('maxLength', len(value))
                and ('pattern' not in schema or re.search(schema['pattern'], value) is not None))
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return schema.get('minimum', value) <= value <= schema.get('maximum', value)
    return True


def _flatten_members(values):
    return [item for value in values for item in (value if isinstance(value, list) else [value])]


def _binding_references(value, schema, field, *, member=False):
    if not isinstance(value, dict) or 'content' not in value:
        raise ValueError(f'Invalid FlowValue: {field}')
    kind, content = value.get('type'), value['content']
    if (member or kind == 'collection') and value.keys() - {'type', 'content'}:
        raise ValueError(f'Collection bindings and members accept only type and content: {field}')
    if member and kind not in ('constant', 'ref'):
        raise ValueError(f'Collection members must be constant or ref: {field}')
    if kind == 'constant':
        if not member and not _json_type(content, schema):
            raise ValueError(f'Invalid constant type: {field}')
    elif kind == 'ref':
        if (not isinstance(content, list) or len(content) < 2 or
                not all(valid_selector_segment(part, index) for index, part in enumerate(content))):
            raise ValueError(f'Invalid variable selector: {field}.content must use separate path segments')
        yield content, schema, field, member
    elif kind == 'template':
        if not isinstance(content, str):
            raise ValueError(f'Expected template text: {field}.content')
        if schema.get('type') == 'array':
            raise ValueError(f'Use collection or ref for array input: {field}')
        yield from (([m.group(1), *m.group(2).split('.')], {}, field, False)
                    for m in _TEMPLATE.finditer(content))
    elif kind == 'collection':
        if schema.get('type') != 'array':
            raise ValueError(f'Collection bindings require an array input: {field}')
        if not isinstance(content, list):
            raise ValueError(f'Collection content must be an array: {field}.content')
        for index, item in enumerate(content):
            yield from _binding_references(item, schema.get('items', {}), f'{field}.content[{index}]', member=True)
        constants = _flatten_members(item['content'] for item in content if item['type'] == 'constant')
        fixed_schema = schema if all(item['type'] == 'constant' for item in content) else {
            key: value for key, value in schema.items() if key not in {'minItems', 'enum'}
        }
        if not _collection_item_matches(constants, fixed_schema):
            raise ValueError(f'Collection items do not match input schema: {field}')
    else:
        raise ValueError(f'Invalid FlowValue: {field}')


def _reference_schema(schema, path, field):
    """Walk declared parts of a selector, leaving open parts to runtime."""
    for part in path:
        kind = schema.get('type') if isinstance(schema, dict) else None
        if kind == 'array':
            if not part.isdecimal():
                raise ValueError(f'{field}: reference selector requires a separate numeric array index')
            schema = schema.get('items', {})
            if schema is False:
                raise ValueError(f'{field}: reference selector cannot index an empty array schema')
        elif kind == 'object':
            schema = schema.get('properties', {}).get(part, schema.get('additionalProperties', {}))
            if schema is False:
                raise ValueError(f'{field}: reference selector property is absent from the output schema')
        elif kind in _JSON_TYPES:
            raise ValueError(f'{field}: reference selector cannot traverse a scalar output')
        else:
            return {}
    return schema if isinstance(schema, dict) else {}


def _validate_reference_type(source_schema, target_schema, field, collection_member):
    if collection_member and source_schema.get('type') == 'array':
        # A collection expands one array level. A possibly empty array can
        # contribute zero items even when its item type differs.
        if not source_schema.get('minItems'):
            return
        source_schema = source_schema.get('items', {})
    source = source_schema.get('type') if isinstance(source_schema, dict) else None
    target = target_schema.get('type') if isinstance(target_schema, dict) else None
    if (source in _JSON_TYPES and target in _JSON_TYPES and source != target
            and {source, target} != {'number', 'integer'}):
        raise ValueError(f'Reference type mismatch: {field} expects {target}, but the selected output is {source}')


def _validate_collection_assets(value, assets, task_id, depth=0):
    if depth > 40:
        raise ValueError('Collection asset value nesting is too deep')
    if isinstance(value, dict):
        if 'assetId' in value:
            asset_id = value['assetId']
            asset = assets.get(asset_id) if isinstance(asset_id, str) else None
            if not asset or asset.get('taskId', task_id) != task_id:
                raise ValueError('Collection asset does not belong to this task')
            if 'version' in value and (isinstance(value['version'], bool) or
                                       not isinstance(value['version'], (int, float)) or
                                       value['version'] < 1 or value['version'] != asset.get('version')):
                raise ValueError('Collection asset version must match the task asset')
            if 'mimeType' in value and value['mimeType'] != asset.get('mimeType'):
                raise ValueError('Collection asset MIME type must match the task asset')
        for item in value.values():
            _validate_collection_assets(item, assets, task_id, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _validate_collection_assets(item, assets, task_id, depth + 1)


def validate_graph(graph):
    """Validate the entire graph before any node can produce side effects."""
    if graph.get('schemaVersion') != 2:
        raise ValueError('V2 workflow requires schemaVersion=2')
    nodes = {}
    node_references = {}
    for node in graph.get('nodes', []):
        node_id = node.get('id')
        if not isinstance(node_id, str) or not node_id or node_id in nodes:
            raise ValueError('Missing or duplicate node ID')
        definition = get_definition(node.get('type'), node.get('definitionVersion', 1))
        data = node.get('data') or {}
        config = data.get('config') or {}
        values = data.get('inputsValues') or {}
        if not isinstance(config, dict) or not isinstance(values, dict):
            raise ValueError('Node config and inputsValues must be objects')
        input_fields = definition['inputSchema']['properties']
        for key, item in config.items():
            schema = input_fields.get(key)
            if schema is None or schema['extra']['binding'] != 'config' or not _json_type(item, schema):
                raise ValueError(f'Invalid node config: {node_id}.{key}')
        references = []
        for key, value in values.items():
            schema = input_fields.get(key)
            if schema is None or schema['extra']['binding'] != 'inputsValues':
                raise ValueError(f'Invalid node input: {node_id}.{key}')
            references.extend(_binding_references(value, schema, f'{node_id}.{key}'))
        for key, text in config.items():
            if isinstance(text, str):
                references.extend(([m.group(1), *m.group(2).split('.')], {}, f'{node_id}.{key}', False)
                                  for m in _TEMPLATE.finditer(text))
        node_references[node_id] = references
        nodes[node_id] = node
    parents = {key: set() for key in nodes}
    children = {key: set() for key in nodes}
    incoming = {key: [] for key in nodes}
    for edge in graph.get('edges', []):
        source, target = edge.get('sourceNodeID'), edge.get('targetNodeID')
        if source not in nodes or target not in nodes or source == target:
            raise ValueError('Invalid workflow edge')
        port = edge.get('sourcePortID')
        if nodes[source]['type'] == 'condition' and port not in {'true', 'false'}:
            raise ValueError('Condition edge requires true or false sourcePortID')
        parents[target].add(source)
        children[source].add(target)
        incoming[target].append(edge)
    order, visiting, visited = [], set(), set()
    def visit(key):
        if key in visiting: raise ValueError('Workflow cycle')
        if key in visited: return
        visiting.add(key)
        for parent in parents[key]: visit(parent)
        visiting.remove(key)
        visited.add(key)
        order.append(key)
    for key in nodes: visit(key)
    ancestors = {}
    for key in order:
        ancestors[key] = set(parents[key])
        for parent in parents[key]: ancestors[key].update(ancestors[parent])
    for node_id, references in node_references.items():
        for (source, output, *path), target_schema, field, collection_member in references:
            if source not in ancestors[node_id]:
                raise ValueError(f'Reference must be a control upstream node: {node_id} <- {source}')
            source_def = get_definition(nodes[source]['type'], nodes[source].get('definitionVersion', 1))
            output_schema = source_def['outputSchema']['properties'].get(output)
            if output_schema is None:
                raise ValueError(f'Unknown upstream output: {source}.{output}')
            selected_schema = _reference_schema(output_schema, path, field)
            _validate_reference_type(selected_schema, target_schema, field, collection_member)
    return nodes, order, parents, children, incoming


def selected_order(graph, scope='all', node_id=None, target_node_ids=None, reuse_outputs=None):
    nodes, order, parents, children, incoming = validate_graph(graph)
    if target_node_ids is not None:
        if (not isinstance(target_node_ids, list) or not target_node_ids
                or any(not isinstance(key, str) or key not in nodes for key in target_node_ids)
                or len(set(target_node_ids)) != len(target_node_ids)):
            raise ValueError('Invalid selected execution targets')
        targets = set(target_node_ids)
    elif scope == 'all':
        return nodes, order, incoming
    elif scope not in {'node', 'downstream'} or node_id not in nodes:
        raise ValueError('Invalid run scope or nodeId')
    else:
        targets = {node_id}
    selected = set()
    def add_parents(key):
        if key in selected: return
        selected.add(key)
        if reuse_outputs and key in reuse_outputs:
            return
        for parent in parents[key]: add_parents(parent)
    if target_node_ids is None and scope == 'downstream':
        pending = [node_id]
        while pending:
            key = pending.pop()
            for child in children[key]:
                if child not in targets:
                    targets.add(child)
                    pending.append(child)
    for key in targets: add_parents(key)
    return nodes, [key for key in order if key in selected], incoming


def validate_executable_graph(graph, scope='all', node_id=None, image_model_name=None,
                              target_node_ids=None, reuse_outputs=None):
    """Check selected nodes without running tools or submitting paid requests."""
    nodes, order, incoming = selected_order(graph, scope, node_id, target_node_ids, reuse_outputs)
    executable = [key for key in order if not reuse_outputs or key not in reuse_outputs]
    _validate_execution_nodes(nodes, unconditional_nodes(nodes, order, incoming) & set(executable), image_model_name)
    return nodes, order, incoming


def unconditional_nodes(nodes, order, incoming):
    """Nodes reachable without needing an unexecuted condition's branch value."""
    opened=set()
    for ident in order:
        if not incoming[ident] or any(edge['sourceNodeID'] in opened and nodes[edge['sourceNodeID']]['type']!='condition' for edge in incoming[ident]):
            opened.add(ident)
    return opened


def execution_fingerprint(node, config, inputs, profile_revision=None, *, locale=None):
    return _digest({'type':node['type'],'version':node.get('definitionVersion',1),'config':config,'inputs':inputs,
                    **({'modelProfileRevision':profile_revision} if profile_revision else {}),
                    **({'exportLocale':'en' if locale == 'en' else 'zh-CN'} if node['type'] == 'tool.export' else {})})


def _operation_text_model(default, inputs):
    from .model_runtime import active_bundle
    bundle=active_bundle.get()
    return (bundle.vision if inputs.get('images') else bundle.model) if bundle is not None else default


def _operation_image_model(model, kind):
    if hasattr(model, 'for_operation'):
        return model.for_operation(kind)
    # Tool validation runs in the same captured bundle, even when older callers
    # supplied only the legacy model-name argument.
    from .model_runtime import active_bundle
    bundle = active_bundle.get()
    if bundle is not None:
        return bundle.images.for_operation(kind)
    return model


def _local_image_geometry(kind, config, image_count=None):
    """Apply the same local geometry limits before admission and before rendering."""
    if kind == 'image.layout':
        width, height = config['width'], config['height']
        if any(type(value) is not int or not 64 <= value <= 4096 for value in (width, height)):
            raise ValueError('Invalid layout size')
        _geometry(width, height)
    elif kind == 'image.grid':
        columns, width, height = config['columns'], config['cellWidth'], config['cellHeight']
        if (type(columns) is not int or not 1 <= columns <= 64 or
                any(type(value) is not int or not 64 <= value <= 4096 for value in (width, height))):
            raise ValueError('Invalid grid geometry')
        _geometry(width, height)
        if image_count is not None and not 1 <= image_count <= 64:
            raise ValueError('Grid requires 1..64 images')
        # Even when upstream image count is unknown, a single row must fit.
        rows = ((image_count or 1) + columns - 1) // columns
        _geometry(columns * width, rows * height)


def _validate_execution_nodes(nodes, order, image_model_name):
    for selected_id in order:
        selected = nodes[selected_id]
        definition = get_definition(selected['type'], selected.get('definitionVersion', 1))
        values = (selected.get('data') or {}).get('inputsValues') or {}
        for field in definition['inputSchema'].get('required', []):
            if definition['inputSchema']['properties'][field]['extra']['binding'] == 'inputsValues' and field not in values:
                raise ValueError(f'Missing required input: {selected_id}.{field}')
        if selected['type'] in {'image.layout', 'image.grid'}:
            config = {**definition['defaults']['config'], **((selected.get('data') or {}).get('config') or {})}
            binding = values.get('images', {})
            image_count = None
            if binding.get('type') == 'constant' and isinstance(binding.get('content'), list):
                image_count = len(binding['content'])
            elif binding.get('type') == 'collection' and all(item['type'] == 'constant' for item in binding['content']):
                image_count = len(_flatten_members(item['content'] for item in binding['content']))
            try:
                _local_image_geometry(selected['type'], config, image_count)
            except ValueError as exc:
                label = redact(str((selected.get('data') or {}).get('label') or selected_id)).replace('\n', ' ')[:80]
                raise NodePreflightError(selected_id, 'geometry', label, str(exc)) from None
        if selected['type'] in {'image.generate', 'image.edit'}:
            image_model = _operation_image_model(image_model_name, selected['type'])
            actual_name = getattr(image_model, 'model', image_model)
            config = {**definition['defaults']['config'], **((selected.get('data') or {}).get('config') or {})}
            label = redact(str((selected.get('data') or {}).get('label') or selected_id)).replace('\n', ' ')[:80]
            size = config.get('size')
            dynamic_size = isinstance(size, str) and (
                _TEMPLATE.fullmatch(size) is not None or
                ('{{' in size and _COMPOSED_SIZE.fullmatch(size) is not None))
            if not dynamic_size:
                try:
                    if hasattr(image_model,'validate'):
                        image_model.validate('Validate image parameters',1 if selected['type']=='image.edit' else 0,size)
                    else:
                        validate_size(size, actual_name)
                except ValueError as exc:
                    raise NodePreflightError(selected_id, 'size', label, str(exc)) from None
            reference_binding = values.get('references')
            if reference_binding:
                refs = None
                if reference_binding['type'] == 'constant':
                    refs = reference_binding['content']
                elif reference_binding['type'] == 'collection':
                    refs = _flatten_members(item['content'] for item in reference_binding['content'] if item['type'] == 'constant')
                if isinstance(refs, list):
                    try:
                        count=len(refs) + (1 if selected['type'] == 'image.edit' else 0)
                        if hasattr(image_model,'validate'):
                            image_model.validate('Validate reference parameters',count,None if dynamic_size else size)
                        else:
                            validate_reference_count(count, actual_name)
                    except ValueError as exc:
                        raise NodePreflightError(selected_id, 'references', label, str(exc)) from None
            if selected['type'] == 'image.generate':
                count = config.get('count', 1)
                if isinstance(count, bool) or not isinstance(count, int) or count < 1:
                    raise NodePreflightError(selected_id, 'count', label, '图片数量需为正整数')


def build_patch(task, operations):
    """Validate one atomic graph patch against the latest task revision."""
    if not isinstance(operations, list) or not operations or len(operations) > 100:
        raise ValueError('Patch must contain 1..100 operations')
    graph = deepcopy(task['graph'])
    if graph.get('schemaVersion') != 2: raise ValueError('Task is not a v2 graph')
    nodes = graph['nodes']
    for operation in operations:
        kind = operation.get('type')
        if kind == 'add_node':
            nodes.append(deepcopy(operation['node']))
        elif kind == 'update_node':
            target = next((n for n in nodes if n['id'] == operation.get('id')), None)
            if target is None: raise ValueError('Node does not exist')
            data = target.setdefault('data', {})
            for key in operation.get('unsetData') or []: data.pop(key, None)
            data.update(deepcopy(operation.get('data') or {}))
            if 'position' in operation: target['position'] = deepcopy(operation['position'])
        elif kind == 'remove_node':
            removed = operation.get('id')
            nodes[:] = [n for n in nodes if n['id'] != removed]
            graph['edges'] = [edge for edge in graph['edges'] if removed not in
                              {edge['sourceNodeID'], edge['targetNodeID']}]
        elif kind == 'set_edges':
            graph['edges'] = deepcopy(operation['edges'])
        else:
            raise ValueError('Unsupported graph operation')
    validate_graph(graph)
    return operations


def _asset_ref(asset):
    return {'assetId': asset['id'], **({'version': asset['version']} if asset.get('version') is not None else {}),
        **({'mimeType': asset['mimeType']} if asset.get('mimeType') else {})}


def _walk(value, path):
    for part in path:
        if isinstance(value, dict):
            if part not in value:raise ValueError('Referenced output field is unavailable: '+part)
            value = value[part]
        elif isinstance(value, list) and part.isdecimal():
            if int(part)>=len(value):raise ValueError('Referenced output index is unavailable: '+part)
            value = value[int(part)]
        else: raise ValueError('Invalid output path')
    return value


def _render_template(template, outputs):
    def replace(match):
        node_id, path = match.group(1), match.group(2).split('.')
        if node_id not in outputs: raise ValueError('Inactive or unavailable reference')
        value = _walk(outputs[node_id], path)
        return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return _TEMPLATE.sub(replace, template)


def _resolve(value, outputs):
    if value['type'] == 'constant': return value.get('content')
    if value['type'] == 'template': return _render_template(value['content'], outputs)
    if value['type'] == 'collection': return _flatten_members(_resolve(item, outputs) for item in value['content'])
    selector = value['content']
    if selector[0] not in outputs: raise ValueError('Inactive or unavailable reference')
    return _walk(outputs[selector[0]], selector[1:])


def resolve_node_inputs(node, outputs, assets, task_id):
    """Shared pure resolution for execution and pre-admission diagnostics."""
    definition=get_definition(node['type'],node.get('definitionVersion',1))
    data=node.get('data') or {};values=data.get('inputsValues') or {}
    inputs={key:_resolve(value,outputs) for key,value in values.items()}
    for key in definition['inputSchema'].get('required',[]):
        if definition['inputSchema']['properties'][key]['extra']['binding']=='inputsValues' and key not in inputs:
            raise ValueError(f'Missing required input: {node["id"]}.{key}')
    for key,schema in definition['inputSchema']['properties'].items():
        if key not in inputs or schema['extra']['binding']!='inputsValues':continue
        if values[key]['type']=='collection':
            if not _collection_item_matches(inputs[key],schema):raise ValueError(f'Resolved collection items do not match input schema: {node["id"]}.{key}')
        elif not _json_type(inputs[key],schema):raise ValueError(f'Resolved input type mismatch: {node["id"]}.{key}')
        _validate_collection_assets(inputs[key],assets,task_id)
    config={**definition['defaults']['config'],**(data.get('config') or {})}
    config={key:_render_template(value,outputs) if isinstance(value,str) else value for key,value in config.items()}
    _local_image_geometry(node['type'], config,
                          len(inputs.get('images') or []) if node['type'] == 'image.grid' else None)
    return config,inputs


def _control_order(execution_order, incoming):
    """Include control ancestors even when a pinned output ends execution traversal."""
    order, seen = [], set()

    def visit(node_id):
        if node_id in seen:
            return
        seen.add(node_id)
        for edge in incoming[node_id]:
            visit(edge['sourceNodeID'])
        order.append(node_id)

    for node_id in execution_order:
        visit(node_id)
    return order


def _condition_port(result):
    return 'true' if result['value'] else 'false'


def _admitted_inactive_nodes(nodes, control_order, incoming, reuse):
    """Prove inactivity from admitted condition facts without evaluating nodes."""
    ports = {node_id: _condition_port(result) for node_id, result in reuse.items()
             if nodes[node_id]['type'] == 'condition'}
    inactive = set()

    def could_open(edge):
        source = edge['sourceNodeID']
        # An unknown value does not prove inactivity or authorize execution.
        return source not in inactive and (source not in ports or ports[source] == edge.get('sourcePortID'))

    for node_id in control_order:
        edges = incoming[node_id]
        if edges and not any(could_open(edge) for edge in edges):
            inactive.add(node_id)
    return inactive


class V2Executor:
    def __init__(self, business, model=None, image_model=None, ensure_running=None, *, vision_model=None):
        self.api, self.model, self.image_model = business, model, image_model
        self.vision_model = vision_model
        self.ensure_running = ensure_running or (lambda: None)
        self._canvas_image_inputs = {}

    def run(self, payload):
        self._canvas_image_inputs = {}
        run = payload['run']; task = payload['task']; task_id = task['id']
        graph = task['graph']
        try:
            default_scope = 'node' if run.get('operation') == 'extract' and run.get('nodeId') else 'all'
            scope = run.get('scope') or default_scope
            explicit_targets = run.get('targetNodeIds')
            reuse = payload.get('reuseOutputs') or {}
            nodes, order, incoming = selected_order(graph, scope, run.get('nodeId'), explicit_targets, reuse)
            targets = set(explicit_targets or [])
            if explicit_targets is None and scope in {'node', 'downstream'}:
                targets.add(run['nodeId'])
                if scope == 'downstream':
                    pending = [run['nodeId']]
                    descendants = {run['nodeId']}
                    while pending:
                        source = pending.pop()
                        for edge in graph['edges']:
                            if edge['sourceNodeID'] == source and edge['targetNodeID'] not in descendants:
                                descendants.add(edge['targetNodeID']); pending.append(edge['targetNodeID'])
                    targets = descendants
            captured_assets = {a['id']: a for a in payload.get('assets', [])}
            reuse = validate_reuse_outputs(reuse, nodes, targets, captured_assets, task_id,
                                          get_definition, _collection_item_matches)
            canvas_run = bool(run.get('canvasAction'))
            control_order = _control_order(order, incoming) if reuse else order
            inactive = set()
            execution_ids = set(order)
            if canvas_run:
                inactive = _admitted_inactive_nodes(nodes, control_order, incoming, reuse)
                execution_ids.difference_update(inactive - targets)
                # Canvas ancestors must use admitted gate facts. Selected gates may execute.
                execution_ids.difference_update(
                    key for key in order
                    if nodes[key]['type'] == 'condition' and key not in targets and key not in reuse)
            executable = [key for key in order if key in execution_ids and key not in inactive and key not in reuse]
            _validate_execution_nodes(nodes, unconditional_nodes(nodes, control_order, incoming) & set(executable), self.image_model)
            if canvas_run and any(nodes[key]['type'] in _PAID and key not in targets for key in executable):
                raise ValueError('画布操作缺少已固定的上游结果，不能隐式重新调用模型。')
        except NodePreflightError as exc:
            node = next(item for item in graph['nodes'] if item['id'] == exc.node_id)
            definition = get_definition(node['type'], node.get('definitionVersion', 1))
            config = {**definition['defaults']['config'], **((node.get('data') or {}).get('config') or {})}
            failure=execution_failure(exc,phase='validation',node=node,paid=node['type'] in _PAID)
            record = self._save(run, node, {}, 'failed', error=str(exc)[:500], config=config,failure=failure)
            event('node.failed', 'Node preflight failed', level='error', error=exc,
                  nodeId=exc.node_id, nodeType=node['type'], nodeRunId=record['id'], status='failed')
            return {'status': 'failed', 'message': str(exc)[:500], 'failure':failure}
        except ValueError as exc:
            return {'status': 'failed', 'message': str(exc)[:500], 'failure':execution_failure(exc,phase='validation')}
        forced = targets
        snap = self.api.snapshot(task_id)
        assets = {a['id']: a for a in snap.get('assets', [])}
        assets.update(captured_assets)
        try:
            for node_id in order:
                if node_id in reuse:
                    continue
                for key, value in ((nodes[node_id].get('data') or {}).get('inputsValues') or {}).items():
                    if value['type'] != 'collection':
                        continue
                    for item in value['content']:
                        if item['type'] == 'constant':
                            try:
                                _validate_collection_assets(item['content'], assets, task_id)
                            except ValueError as exc:
                                raise ValueError(f'{node_id}.{key}: {exc}') from None
        except ValueError as exc:
            return {'status': 'failed', 'message': str(exc)[:500], 'failure':execution_failure(exc,phase='validation')}
        history = snap.get('nodeRuns', [])
        outputs, active_ports = {}, {}

        def active_edge(edge):
            source = edge['sourceNodeID']
            return source in active_ports and (
                active_ports[source] is None or active_ports[source] == edge.get('sourcePortID'))

        def activate(node_id, result):
            port = _condition_port(result) if nodes[node_id]['type'] == 'condition' else None
            active_ports[node_id] = port

        for node_id in control_order:
            if node_id in execution_ids:
                self.ensure_running()
            node = nodes[node_id]
            execute_node = node_id in execution_ids and node_id not in reuse
            edges = incoming[node_id]
            if edges and not any(active_edge(edge) for edge in edges):
                if execute_node:
                    self._canvas_image_inputs = {}
                    self._save(run, node, {}, 'skipped', {})
                    event('node.skipped', 'Inactive branch skipped', nodeId=node_id, nodeType=node['type'])
                continue
            if node_id in reuse:
                outputs[node_id] = reuse[node_id]
                activate(node_id, reuse[node_id])
                event('node.reused', 'Pinned existing output read without executing its producer',
                      nodeId=node_id, nodeType=node['type'])
                continue
            if not execute_node:
                # Behind a pin, ordinary nodes forward control without executing or
                # providing data. A conditional edge requires its admitted value.
                if node['type'] != 'condition':
                    active_ports[node_id] = None
                continue
            self._canvas_image_inputs = {}
            self._prepared_image_inputs = None
            definition = get_definition(node['type'], node.get('definitionVersion', 1))
            started = perf_counter()
            record = None
            self._node_submission = None
            phase = 'validation'
            data = node.get('data') or {}
            config = {**definition['defaults']['config'], **(data.get('config') or {})}
            inputs = {}
            try:
                values = data.get('inputsValues') or {}
                config,inputs = resolve_node_inputs(node,outputs,assets,task_id)
                self._canvas_image_inputs = consumed_image_versions(
                    values, inputs, outputs, assets, run.get('canvasAction'))
                purpose = ('vision' if inputs.get('images') else 'main') if node['type'] == 'llm' else (
                    'imageEdit' if node['type'] == 'image.edit' else 'imageGenerate')
                model_profile = (run.get('modelSnapshot', {}).get('profiles') or {}).get(purpose) if node['type'] in _PAID else None
                fingerprint = execution_fingerprint(node,config,inputs,model_profile['revision'] if model_profile else None,
                                                    locale=run.get('locale'))
                prior = next((old for old in reversed(history) if old.get('nodeId') == node_id and
                              old.get('status') == 'succeeded' and old.get('inputHash') == fingerprint), None)
                if node['type'] in _PAID and any(old.get('nodeId') == node_id and
                        (normalize_execution_failure(old,paid=True) or {}).get('recovery')=='verify' for old in history):
                    raise UnknownSubmission('该节点此前的付费请求结果尚未核实，请先核对服务商记录和已保存素材。')
                if node['type'] in _PAID:
                    self._preflight_paid(node, config, inputs, assets, task_id=task_id)
                if prior and node_id not in forced:
                    result = prior.get('outputs') or {}
                    self._save(run, node, inputs, 'succeeded', result, fingerprint, config=config)
                else:
                    phase = 'persistence'
                    record = self._save(run, node, inputs, 'running', None, fingerprint, config=config)
                    event('node.start', 'Node execution started', nodeId=node_id, nodeType=node['type'],
                          nodeRunId=record['id'])
                    phase = 'execution'
                    result = self._execute(node, config, inputs, task_id, assets, record, run)
                    # Preserve a paid result before the final ledger write. A
                    # failed write must never make this charge look retryable.
                    if node['type'] in _PAID:
                        record['outputs'] = result
                    phase = 'persistence'
                    self._save(run, node, inputs, 'succeeded', result, fingerprint, record=record, config=config)
                outputs[node_id] = result
                activate(node_id, result)
                event('node.finished', 'Node execution succeeded', nodeId=node_id, nodeType=node['type'],
                      nodeRunId=record['id'] if record else None,
                      duration_ms=round((perf_counter()-started)*1000))
            except RunInterrupted:
                if record is not None and record.get('status') == 'running':
                    # Completed images stay attached to the ledger. An incomplete
                    # paid batch must not be automatically resubmitted.
                    partial = bool(record.get('outputs'))
                    self._save(run, node, inputs, 'unknown' if partial else 'skipped',
                               record.get('outputs'), record=record, config=config)
                raise
            except Exception as exc:
                message = safe_error(exc)['message'][:500]
                if node['type'] in _PAID and phase=='execution' and self._node_submission=='not_sent':phase='validation'
                failure=execution_failure(exc,phase=phase,node=node,inputs=inputs,record=record,paid=node['type'] in _PAID)
                status = 'unknown' if (isinstance(exc, UnknownSubmission) or (record and record.get('outputs')) or
                                      node['type'] in _PAID and failure['recovery']=='verify') else 'failed'
                self._save(run, node, inputs, status, record.get('outputs') if record else None,
                           record=record, error=message, config=config,failure=failure)
                event('node.failed', 'Node execution failed', level='error', error=exc,
                      nodeId=node_id, nodeType=node['type'], nodeRunId=record['id'] if record else None,
                      status=status, duration_ms=round((perf_counter()-started)*1000))
                return {'status': status, 'message': message, 'failure':failure}
        self.ensure_running()
        return {'status': 'succeeded', 'message': ''}

    def _save(self, run, node, inputs, status, outputs=None, input_hash=None, *, record=None, error=None, config=None,failure=None):
        stamp = _timestamp()
        row = record or {'id': str(uuid.uuid4()), 'runId': run['id'], 'taskId': run['taskId'],
                         'nodeId': node['id'], 'nodeType': node['type'],
                         'definitionVersion': node.get('definitionVersion', 1), 'startedAt': stamp}
        row = {**row, 'status': status, 'inputs': inputs}
        if self._canvas_image_inputs:
            row['imageInputs'] = deepcopy(self._canvas_image_inputs)
        if config is not None: row['config'] = config
        if input_hash: row['inputHash'] = input_hash
        if outputs is not None: row['outputs'] = outputs
        if error: row['error'] = error
        if failure: row['failure'] = failure
        if status != 'running': row['finishedAt'] = stamp
        self.api.save_node_run(run['taskId'], run['id'], row)
        return row

    def _preflight_paid(self, node, config, inputs, assets, *, task_id=None):
        kind = node['type']
        if not isinstance(inputs.get('prompt'), str) or not inputs['prompt'].strip():
            raise ValueError('Prompt is required')
        if kind == 'llm':
            selected_model = self.vision_model if inputs.get('images') and self.vision_model is not None else self.model
            if config.get('modelId') != 'default' or selected_model is None:
                raise ValueError('Authorized text model is unavailable')
            if hasattr(selected_model, 'require'):
                selected_model.require()
            refs = inputs.get('images') or []
        else:
            if self.image_model is None: raise ValueError('Image model is unavailable')
            size = config.get('size')
            selected_model = _operation_image_model(self.image_model,kind)
            if not hasattr(selected_model,'validate'):
                validate_size(size,getattr(selected_model,'model',None))
            count = config.get('count', 1) if kind == 'image.generate' else 1
            if isinstance(count, bool) or not isinstance(count, int) or count < 1:
                raise ValueError('Invalid image count')
            refs = inputs.get('references') or []
            if kind == 'image.edit':
                refs = [inputs.get('image')] + refs
        if not isinstance(refs, list) or any(
                not isinstance(ref, dict) or ref.get('assetId') not in assets for ref in refs):
            raise ValueError('参考图片必须是当前任务中真实存在的素材引用，请读取素材列表后选择，不要猜测 ID')
        for ref in refs:
            source_type = assets[ref['assetId']].get('mimeType', '')
            if source_type and not source_type.startswith('image/'):
                raise ValueError('参考输入不是图片素材。文档 ID 不能作为图片输入，也不能通过改写 mimeType 冒充图片；'
                                 '请先执行 document.extract，再绑定其中实际选中的图片素材。')
        if kind != 'llm':
            if not hasattr(selected_model,'validate'):
                validate_reference_count(len(refs),getattr(selected_model,'model',None))
            if hasattr(selected_model, 'validate'):
                selected_model.validate(inputs['prompt'], len(refs), config.get('size'))
            if config.get('preserveReference', True) and not refs:
                raise ValueError('已要求参考原图，但未绑定参考图，已停止生图。请查看并选择对应原图；'
                                 '不能为消除错误删除参考图。仅当用户要纯创意图时明确关闭参考要求。')
            if task_id is not None:
                prepared = self._prepare_image_references(node, config, inputs, assets, task_id)
                self._prepared_image_inputs = (node['id'], task_id, inputs, prepared)

    def _prepare_image_references(self, node, config, inputs, assets, task_id):
        selected = _operation_image_model(self.image_model, node['type'])
        refs = ([inputs['image']] if node['type'] == 'image.edit' else []) + (inputs.get('references') or [])
        caps = (getattr(selected, 'profile', None) or {}).get('capabilities', {})
        prepared = prepare_image_references(refs, assets, task_id,
            lambda ident: self.api.asset(task_id, ident), capabilities=caps)
        if hasattr(selected, 'validate'):
            selected.validate(inputs['prompt'], [value.raw for value in prepared], config.get('size'))
        return prepared

    def _execute(self, node, config, inputs, task_id, assets, record, run):
        handler = HANDLERS.get((node['type'], node.get('definitionVersion', 1)))
        if handler is None:
            raise ValueError('Node has no executable handler')
        return handler(self, node, config, inputs, task_id, assets, record, run)

    def _execute_builtin(self, node, config, inputs, task_id, assets, record, run):
        kind = node['type']; node_id = node['id']
        if kind in _PAID:self._node_submission='not_sent'
        if kind == 'input':
            values = dict(inputs)
            values.setdefault('text', '')
            values.setdefault('files', [_asset_ref(assets[aid]) for aid in config.get('assetIds', [])])
            values.setdefault('data', {})
            return values
        if kind == 'text.template': return {'text': config.get('template', '')}
        if kind == 'condition': return {'value': bool(inputs['value'])}
        if kind == 'output': return {'value': inputs['value']}
        if kind == 'tool.json.parse': return {'data': json.loads(inputs['text'])}
        if kind == 'tool.array.pick': return {'value': inputs['items'][inputs['index']]}
        if kind == 'document.extract':
            texts, extracted, blocks, warnings = [], [], [], []
            for ref in inputs.get('files', []):
                aid = ref['assetId']
                if aid not in assets: raise ValueError('Unknown source asset')
                filename = assets[aid]['filename']
                source_raw = self.api.asset(task_id, aid)
                source_hash = hashlib.sha256(source_raw).hexdigest()
                result = extract_document(filename, source_raw)
                for block in result.blocks:
                    sourced = {**block, 'sourceId': aid, 'filename': filename}
                    blocks.append(sourced)
                    if block.get('text'):
                        location = f"第{block['page']}页" if block.get('page') else f"块{block.get('index', len(blocks))}"
                        texts.append(f'[{filename} / {location}] {block["text"]}')
                warnings.extend({'sourceId': aid, 'filename': filename, 'message': warning}
                                for warning in getattr(result, 'limitations', []))
                if getattr(result, 'status', 'complete') == 'needs_visual_review':
                    warnings.append({'sourceId': aid, 'filename': filename, 'message': '需要视觉复核'})
                for index, image in enumerate(result.images, 1):
                    mime = image_media_type(image.data)
                    extension = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}[mime]
                    saved = self.api.upload(task_id, image.data, {'taskId': task_id, 'kind': 'extracted',
                        'filename': f'{node_id}-{index}.{extension}', 'mimeType': mime, 'nodeId': node_id,
                        'sourceId': aid, 'page': image.page, 'metadata': {
                            'documentImageIndex': index - 1, 'locationType': image.location_type,
                            'sourceDocumentHash': source_hash, 'imageSha256': hashlib.sha256(image.data).hexdigest()}})
                    assets[saved['id']] = saved
                    extracted.append(_asset_ref(saved))
            return {'text': '\n'.join(texts), 'files': extracted, 'data': {'blocks': blocks,
                    'warnings': warnings, 'needs_visual_review': bool(warnings)}}
        if kind == 'llm':
            refs = inputs.get('images') or []
            original_images = [self.api.asset(task_id, ref['assetId']) for ref in refs]
            content = ([{'type': 'text', 'text': inputs['prompt']}] +
                       [{'type': 'image_url', 'image_url': {'url': image_uri(raw)}} for raw in original_images]) if refs else inputs['prompt']
            identities = [{**{'assetId': ref['assetId'], 'sourceHash': hashlib.sha256(raw).hexdigest()},
                **({'version': version} if (version := assets.get(ref['assetId'], {}).get('version', ref.get('version'))) is not None else {})}
                for ref, raw in zip(refs, original_images)]
            self.ensure_running()
            try:
                selected_model = self.vision_model if refs and self.vision_model is not None else self.model
                self._node_submission='unknown'
                response = selected_model.invoke([HumanMessage(content=content,
                    additional_kwargs={'canvasweave_images': identities} if identities else {})])
            except Exception as exc:
                if getattr(exc,'submission',None)=='not_sent':raise
                if _known_rejection(exc):
                    status=getattr(exc,'status_code',None) or exc.response.status_code
                    raise ProviderRequestRejected(status) from None
                raise UnknownSubmission('文本模型请求结果尚不确定，请先核实服务商记录，勿自动重发。') from exc
            try:
                content = response.content
                return {'text': content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)}
            except Exception as exc:
                raise UnknownSubmission('文本模型已返回，但结果未能保存；请先核实记录，勿自动重发。') from exc
        if kind in {'image.generate', 'image.edit'}:
            image_model = self.image_model.for_operation(kind) if hasattr(self.image_model, 'for_operation') else self.image_model
            size = config.get('size', '1728x2304')
            count = config.get('count', 1) if kind == 'image.generate' else 1
            input_refs = ( [inputs['image']] if kind == 'image.edit' else [] ) + (inputs.get('references') or [])
            self._node_submission = 'not_sent'
            cached = getattr(self, '_prepared_image_inputs', None)
            prepared = (cached[3] if cached and cached[0] == node_id and cached[1] == task_id and cached[2] is inputs
                        else self._prepare_image_references(node, config, inputs, assets, task_id))
            preparations = persist_reference_preparations(self.api, task_id, input_refs, prepared, assets, run_id=run['id'])
            refs = [value.raw for value in prepared]
            provenance = {'generationMode': 'reference_generation' if refs else 'text_to_image',
                          'referenceAssets': [dict(assetId=ref['assetId'],
                              version=assets[ref['assetId']].get('version'),
                              sha256=value.source_sha256) for ref, value in zip(input_refs, prepared)],
                          'referencePreparations': preparations,
                          'reviewStatus': 'pending', 'model': getattr(image_model, 'model', None)}
            event('image.references', 'Image source selection; output requires comparison',
                  nodeId=node_id, nodeRunId=record['id'], referenceCount=len(refs),
                  generationMode=provenance['generationMode'])
            result = []
            for index in range(count):
                self.ensure_running()
                try:
                    self._node_submission='unknown'
                    raw = image_model.generate(inputs['prompt'], refs, size=size,
                                                    preserve_reference=config.get('preserveReference', True),
                                                    background_only=False)
                except Exception as exc:
                    if isinstance(exc, ImageRequestRejected):
                        if not result: raise
                        raise UnknownSubmission('部分图片已完成，请核对已保存素材及服务商记录后再决定是否继续。') from exc
                    if _known_rejection(exc) and not result:
                        raise ValueError('Image model rejected the request') from None
                    if isinstance(exc, ValueError) and not result:
                        raise
                    raise UnknownSubmission('图片提交结果尚不确定，请核对已保存素材及服务商记录，勿自动重发。') from exc
                finally:
                    if getattr(image_model, 'last_receipt', None):
                        record['modelReceipt'] = deepcopy(image_model.last_receipt)
                try:
                    with Image.open(io.BytesIO(raw)) as image:
                        output = io.BytesIO(); image.convert('RGB').save(output, 'PNG'); raw = output.getvalue()
                    saved = self.api.upload(task_id, raw, {'taskId': task_id, 'kind': 'generated',
                        'filename': f'{node_id}-{index+1}.png', 'mimeType': 'image/png', 'nodeId': node_id,
                        'nodeRunId': record['id'],
                        'version': self._version(assets, node_id, 'generated'), 'metadata': {**provenance,
                            **({'modelReceipt': deepcopy(record['modelReceipt'])} if record.get('modelReceipt') else {}),
                            'executionEvidence': {'nodeRunId': record['id'], 'attemptId': f"{record['id']}:{index + 1}",
                                'submission': 'sent', 'referenceAssets': provenance['referenceAssets'],
                                'referencePreparations': preparations}}})
                    assets[saved['id']] = saved
                    result.append(_asset_ref(saved))
                    record['outputs'] = {'images': list(result)}
                    progress = self._save(run, node, inputs, 'running', {'images': result},
                                          record.get('inputHash'), record=record, config=config)
                    record.update(progress)
                except Exception as exc:
                    raise UnknownSubmission('图片结果保存状态尚不确定，请核对已保存素材及服务商记录，勿自动重发。') from exc
            return {'images': result}
        if kind in {'image.layout', 'image.grid'}:
            _local_image_geometry(kind, config, len(inputs.get('images') or []) if kind == 'image.grid' else None)
            if kind == 'image.layout':
                source = self.api.asset(task_id, inputs['image']['assetId'])
                width, height = config['width'], config['height']
                raw = layout_image(source, inputs.get('title', ''), inputs.get('caption', ''),
                                   width=width, height=height)
            else:
                refs = inputs.get('images') or []
                columns, width, height = config['columns'], config['cellWidth'], config['cellHeight']
                raw = grid_images([self.api.asset(task_id, ref['assetId']) for ref in refs],
                                  columns=columns, cell_width=width, cell_height=height)
            saved = self.api.upload(task_id, raw, {'taskId': task_id, 'kind': 'layout',
                'filename': f'{node_id}.png', 'mimeType': 'image/png', 'nodeId': node_id,
                'nodeRunId': record['id'],
                'version': self._version(assets, node_id, 'layout'), 'metadata': {}})
            assets[saved['id']] = saved
            return {'images': [_asset_ref(saved)]}
        if kind == 'tool.export':
            refs = inputs.get('files') or []
            if not isinstance(refs, list) or not refs or len(refs) > 64:
                raise ValueError('Export requires 1..64 assets')
            files = []
            for index, ref in enumerate(refs, 1):
                aid = ref['assetId']
                if aid not in assets: raise ValueError('Unknown export asset')
                files.append((f'{index:03d}-{assets[aid]["filename"]}', self.api.asset(task_id, aid)))
            raw = export_assets(files, inputs.get('text', ''), manifest=refs, locale=run.get('locale'))
            saved = self.api.upload(task_id, raw, {'taskId': task_id, 'kind': 'export',
                'filename': f'{node_id}.zip', 'mimeType': 'application/zip', 'nodeId': node_id,
                'nodeRunId': record['id'],
                'version': self._version(assets, node_id, 'export'), 'metadata': {}})
            assets[saved['id']] = saved
            return {'file': _asset_ref(saved)}
        raise ValueError('Unsupported node type')

    @staticmethod
    def _version(assets, node_id, kind, offset=0):
        return 1 + offset + max((a.get('version') or 0 for a in assets.values()
                                 if a.get('nodeId') == node_id and a.get('kind') == kind), default=0)


for _definition in list_definitions():
    register(_definition, V2Executor._execute_builtin)

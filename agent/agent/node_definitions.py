"""Public, versioned v2 node catalogue; only executable nodes appear here."""
from __future__ import annotations

from copy import deepcopy
from .image_model import image_constraints


_SIZE_PATTERN = r'^(?:1K|1\.5K|2K|3K|4K|[1-9][0-9]{0,4}x[1-9][0-9]{0,4})$'


def _field(kind, description, *, binding='inputsValues', component=None, **constraints):
    result = {'type': kind, 'description': description, 'extra': {'binding': binding}}
    if component:
        result['extra']['formComponent'] = component
    result.update(constraints)
    return result


def _any(description):
    return {'description': description, 'extra': {'binding': 'inputsValues'}}


def _definition(node_type, label, category, description, inputs, outputs, *,
                config=None, defaults=None, ports=None, capabilities=None):
    schema = dict(inputs)
    for key, value in (config or {}).items():
        field = deepcopy(value)
        field['extra'] = {**field.get('extra', {}), 'binding': 'config'}
        schema[key] = field
    result = {'type': node_type, 'version': 1, 'label': label, 'category': category,
              'description': description,
              'inputSchema': {'type': 'object', 'properties': schema, 'additionalProperties': False},
              'outputSchema': {'type': 'object', 'properties': outputs, 'additionalProperties': False},
              'defaults': {'config': defaults or {}, 'inputsValues': {}}}
    if ports:
        result['ports'] = [{'id': port, 'label': port} for port in ports]
    if capabilities:
        result['capabilities'] = capabilities
    return result


TEXT = _field('string', '文本')
FILE = _field('object', '素材引用')
FILE['properties'] = {'assetId': {'type': 'string'}, 'version': {'type': 'number'},
                      'mimeType': {'type': 'string'}}
FILE['required'] = ['assetId']
FILES = _field('array', '素材引用列表')
FILES['items'] = {'type': 'object', 'properties': {'assetId': {'type': 'string'},
                                                   'version': {'type': 'number'},
                                                   'mimeType': {'type': 'string'}},
                  'required': ['assetId']}
DATA = _field('object', '结构化数据')
BOOLEAN = _field('boolean', '布尔值')


def _asset_refs(description):
    field = deepcopy(FILES)
    field['description'] = description
    return field

_DEFINITIONS = [
    _definition('input', '输入', 'input', '提供任务输入和已上传素材',
                {'text': TEXT, 'files': _asset_refs('输入素材引用列表'), 'data': DATA}, {'text': TEXT, 'files': FILES, 'data': DATA},
                config={'assetIds': _field('array', '已上传素材 ID')},
                defaults={'assetIds': []}),
    _definition('text.template', '文本模板', 'text', '用上游变量渲染文本模板',
                {}, {'text': TEXT}, config={'template': _field('string', '支持 {{节点ID.输出字段}} 引用', component='prompt-editor')},
                defaults={'template': ''}),
    _definition('condition', '条件分支', 'logic', '按条件选择 true 或 false 出口',
                {'value': _field('boolean', '条件值')}, {'value': BOOLEAN},
                ports=['true', 'false']),
    _definition('output', '输出', 'output', '输出指定的上游值',
                {'value': _any('待输出值')}, {'value': _any('输出值')}),
    _definition('document.extract', '文档提取', 'document', '从已上传文档提取文字与图片',
                {'files': _asset_refs('源素材引用列表')}, {'text': TEXT, 'files': FILES, 'data': DATA}),
    _definition('llm', '文本模型', 'model', '调用已配置的文本模型',
                {'prompt': _field('string', '提示词', component='prompt-editor'),
                 'images': _asset_refs('按分析目标选择的图片；容量以当前文字模型能力为准')}, {'text': TEXT},
                config={'modelId': _field('string', '已授权模型 ID')}, defaults={'modelId': 'default'},
                capabilities={'paid': True}),
    _definition('image.generate', '生成图片', 'image', '根据提示词生成图片',
                {'prompt': _field('string', '图片提示词', component='prompt-editor'),
                 'references': _asset_refs('先看图，再按这张作品选择参考素材；不要直接传入全部提取图片')}, {'images': FILES},
                config={'count': _field('integer', '本节点生成数量（逐张调用，数量按任务要求）', minimum=1),
                        'size': _field('string', '模型尺寸', pattern=_SIZE_PATTERN),
                        'preserveReference': _field('boolean', '要求参考原图（必须绑定图片，仍需核对结果；严格保留实景用图片排版）')},
                defaults={'count': 1, 'size': '1728x2304', 'preserveReference': False}, capabilities={'paid': True}),
    _definition('image.edit', '编辑图片', 'image', '参考原图与局部修改说明生成新图',
                {'image': FILE, 'prompt': _field('string', '修改说明', component='prompt-editor'),
                 'references': _asset_refs('按修改目标选择的其他参考图片，底图也计入模型输入数量')},
                {'images': FILES}, config={'size': _field('string', '模型尺寸', pattern=_SIZE_PATTERN),
                                          'preserveReference': _field('boolean', '保留原图关键外观')},
                defaults={'size': '1728x2304', 'preserveReference': True}, capabilities={'paid': True}),
    _definition('image.layout', '图片排版', 'image', '为图片添加标题和说明',
                {'image': FILE, 'title': TEXT, 'caption': TEXT}, {'images': FILES},
                config={'width': _field('integer', '输出宽度'), 'height': _field('integer', '输出高度')},
                defaults={'width': 1080, 'height': 1080}),
    _definition('image.grid', '图片拼接', 'image', '将任意数量图片排列成网格',
                {'images': _asset_refs('待拼接图片引用列表')}, {'images': FILES},
                config={'columns': _field('integer', '列数'), 'cellWidth': _field('integer', '单元格宽度'),
                        'cellHeight': _field('integer', '单元格高度')},
                defaults={'columns': 3, 'cellWidth': 1080, 'cellHeight': 1080}),
    _definition('tool.json.parse', '解析 JSON', 'tool', '将 JSON 文本解析为结构化值',
                {'text': TEXT}, {'data': _any('解析结果')}),
    _definition('tool.array.pick', '选择数组项', 'tool', '按序号读取数组中的一项',
                {'items': _field('array', '输入数组'), 'index': _field('integer', '从 0 开始的序号')},
                {'value': _any('选中的值')}),
    _definition('tool.export', '导出文件', 'tool', '将任意数量素材和文字打包为 ZIP',
                {'files': _asset_refs('待导出素材引用'), 'text': TEXT},
                {'file': FILE}),
]

_REQUIRED = {
    'condition': ['value'], 'output': ['value'], 'document.extract': ['files'],
    'llm': ['prompt'], 'image.generate': ['prompt'], 'image.edit': ['image', 'prompt'],
    'image.layout': ['image'], 'image.grid': ['images'], 'tool.json.parse': ['text'],
    'tool.array.pick': ['items', 'index'], 'tool.export': ['files'],
}
for _item in _DEFINITIONS:
    _item['inputSchema']['required'] = _REQUIRED.get(_item['type'], [])

DEFINITIONS = {(item['type'], item['version']): item for item in _DEFINITIONS}
HANDLERS = {}


def register(definition, handler):
    """Register an executable node without changing graph scheduling."""
    if not callable(handler) or not isinstance(definition, dict):
        raise ValueError('Node registration requires a definition and handler')
    node_type = definition.get('type')
    version = definition.get('version')
    if not isinstance(node_type, str) or not node_type or isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise ValueError('Invalid node definition')
    DEFINITIONS[(node_type, version)] = deepcopy(definition)
    HANDLERS[(node_type, version)] = handler


def list_definitions(image_model_name: str | None = None, *, profile_constraints: dict | None = None):
    if profile_constraints is None:
        from .model_runtime import active_bundle
        bundle = active_bundle.get()
        if bundle is not None:
            profile_constraints = {kind: {**profile['capabilities'],
                **((image_constraints(profile['model']) or {'allowCustomSize': True, 'verified': False})
                   if profile['capabilitySource'] == 'legacy_configuration' else {'verified': False, 'allowCustomSize': False}),
                'source': profile['capabilitySource']}
                for kind, purpose in (('image.generate', 'imageGenerate'), ('image.edit', 'imageEdit'))
                if (profile := bundle.snapshot['profiles'].get(purpose)) is not None}
    definitions = deepcopy(list(DEFINITIONS.values()))
    constraints = image_constraints(image_model_name)
    for item in definitions:
        if item['type'] not in {'image.generate', 'image.edit'}:
            continue
        selected = (profile_constraints or {}).get(item['type'], constraints)
        if selected:
            item['capabilities']['imageConstraints'] = deepcopy(selected)
            current_size = item['defaults']['config'].get('size')
            if (selected.get('supportedSizes') and current_size not in selected['supportedSizes']
                    and not (selected.get('allowCustomSize') and isinstance(current_size, str) and 'x' in current_size)):
                item['defaults']['config']['size'] = selected['supportedSizes'][0]
            if selected.get('maxReferenceImages') is not None:
                item['inputSchema']['properties']['references']['maxItems'] = max(0,
                    selected['maxReferenceImages'] - (1 if item['type'] == 'image.edit' else 0))
    return definitions


def get_definition(node_type: str, version: int):
    definition = DEFINITIONS.get((node_type, version))
    if definition is None:
        raise ValueError(f'Unsupported node definition: {node_type} v{version}')
    if node_type in {'image.generate', 'image.edit'}:
        from .model_runtime import active_bundle
        if active_bundle.get() is not None:
            return next(item for item in list_definitions() if item['type'] == node_type and item['version'] == version)
    return definition

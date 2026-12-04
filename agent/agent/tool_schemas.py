"""Model-facing structure for versioned workflow graph edits."""
from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from pydantic_core import PydanticCustomError


class _Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class Position(_Strict):
    x: float
    y: float


class ConstantValue(_Strict):
    type: Literal['constant']
    content: Any


def valid_selector_segment(part: object, index: int) -> bool:
    return (isinstance(part, str) and bool(part.strip()) and len(part) <= 128
            and part not in {'__proto__', 'prototype', 'constructor'}
            and (index != 1 or not any(char == '.' or char.isspace() for char in part)))


class RefValue(_Strict):
    type: Literal['ref']
    content: list[str] = Field(min_length=2, description='[来源节点ID, 输出字段, 路径段...]。数组下标单独填写，如 ["gen","images","0"]。')

    @field_validator('content')
    @classmethod
    def validate_selector(cls, selector: list[str]) -> list[str]:
        errors = [{'type': PydanticCustomError('selector_segment', 'invalid selector segment'),
                   'loc': (index,), 'input': part}
                  for index, part in enumerate(selector) if not valid_selector_segment(part, index)]
        if errors:
            raise ValidationError.from_exception_data(cls.__name__, errors)
        return selector


class TemplateValue(_Strict):
    type: Literal['template']
    content: str


CollectionMember = Annotated[Union[ConstantValue, RefValue], Field(discriminator='type')]


class CollectionValue(_Strict):
    type: Literal['collection']
    content: list[CollectionMember] = Field(description='仅用于数组输入。按顺序解析 constant 或 ref，展开一层。')


FlowValue = Annotated[Union[ConstantValue, RefValue, TemplateValue, CollectionValue], Field(discriminator='type')]


class BindInputArgs(_Strict):
    expected_revision: int
    node_id: str
    input_name: str
    value: FlowValue
    source_port_id: str = ''


class PromptResourceRef(_Strict):
    key: str
    name: str
    contentHash: str


class NodeData(_Strict):
    label: str
    config: dict[str, Any] = Field(default_factory=dict)
    inputsValues: dict[str, FlowValue] = Field(default_factory=dict,
        description='每个输入须为 {type: constant|ref|template|collection, content: 实际值或引用}。')
    promptResource: PromptResourceRef | None = None


class Node(_Strict):
    id: str
    type: str
    definitionVersion: int = 1
    position: Position
    data: NodeData


class Edge(_Strict):
    sourceNodeID: str
    targetNodeID: str
    sourcePortID: str | None = None
    targetPortID: str | None = None
    id: str | None = None


class AddNode(_Strict):
    type: Literal['add_node']
    node: Node


class UpdateNodeData(BaseModel):
    model_config = ConfigDict(extra='allow')
    inputsValues: dict[str, FlowValue] = Field(default_factory=dict)


class UpdateNode(_Strict):
    type: Literal['update_node']
    id: str
    data: UpdateNodeData = Field(default_factory=UpdateNodeData)
    unsetData: list[str] = Field(default_factory=list)
    position: Position | None = None


class RemoveNode(_Strict):
    type: Literal['remove_node']
    id: str


class SetEdges(_Strict):
    type: Literal['set_edges']
    edges: list[Edge]


class BindInput(_Strict):
    type: Literal['bind_input']
    id: str
    inputName: str
    value: FlowValue
    sourcePortID: str | None = None


PatchOperation = Annotated[Union[AddNode, UpdateNode, RemoveNode, SetEdges, BindInput], Field(discriminator='type')]

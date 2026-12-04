/** API-owned machine-readable contract, shared by human and Agent editing entry points. */
const id={type:'string',minLength:1,maxLength:128};
const position={type:'object',required:['x','y'],properties:{x:{type:'number'},y:{type:'number'}}};
const edge={type:'object',required:['sourceNodeID','targetNodeID'],properties:{sourceNodeID:id,targetNodeID:id,sourcePortID:id,targetPortID:id,id}};
const segment={...id,pattern:'\\S',not:{enum:['__proto__','prototype','constructor']}};
const constant={type:'object',required:['type','content'],properties:{type:{const:'constant'},content:{}}};
const ref={type:'object',required:['type','content'],properties:{type:{const:'ref'},content:{
  type:'array',minItems:2,prefixItems:[segment,{...segment,pattern:'^[^.\\s]+$'}],items:segment
}}};
const inputValue={oneOf:[
  constant,ref,
  {type:'object',required:['type','content'],properties:{type:{const:'template'},content:{type:'string'}}},
  {type:'object',required:['type','content'],additionalProperties:false,properties:{type:{const:'collection'},
    content:{type:'array',items:{oneOf:[{...constant,additionalProperties:false},{...ref,additionalProperties:false}]}}}}
]};
const inputsValues={type:'object',additionalProperties:inputValue};
export const workflowOperationContract={
  version:2,
  description:'所有操作在同一事务中按顺序应用，最后检查图、引用及素材归属；任何错误整体回滚。expectedRevision 使用读取时的任务 revision；聊天与纯坐标变化不构成内容冲突，语义变化必须重读。/commands 额外传 commandId 保证幂等。',
  schema:{$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',required:['expectedRevision','operations'],properties:{
    expectedRevision:{type:'integer',minimum:0},
    operations:{type:'array',maxItems:100,items:{oneOf:[
      {type:'object',required:['type','node'],properties:{type:{const:'add_node'},node:{type:'object',required:['id','type','position','data'],properties:{id,type:id,definitionVersion:{type:'integer',minimum:1},position,data:{type:'object',required:['label'],properties:{label:{type:'string',minLength:1,maxLength:300},config:{type:'object'},inputsValues},additionalProperties:true}}}}},
      {type:'object',required:['type','id'],properties:{type:{const:'update_node'},id,data:{type:'object',properties:{inputsValues}},unsetData:{type:'array',items:id},position},description:'data 按顶层键合并，inputsValues/config 若提供会替换整个对应对象；清空字段使用 unsetData。'},
      {type:'object',required:['type','id'],properties:{type:{const:'remove_node'},id},description:'同时删除相关边，但不会静默清除其他节点的引用；请在同一批次修复引用。'},
      {type:'object',required:['type','edges'],properties:{type:{const:'set_edges'},edges:{type:'array',maxItems:2000,items:edge}},description:'替换完整连线列表；条件节点分支由 sourcePortID 指定。'},
      {type:'object',required:['type','id','inputName','value'],properties:{type:{const:'bind_input'},id,inputName:id,sourcePortID:id,value:inputValue},
        description:'只改指定输入。ref 的 selector 为 [来源节点ID, 输出字段, 路径段...]，数组下标单独填写，如 ["gen","images","0"]。collection 仅用于数组输入，成员为 constant 或 ref，按顺序展开一层。没有祖先依赖时自动补普通边。collection 的新条件来源须在同批 set_edges 中明确 true/false 分支；单个 ref 可用 sourcePortID。template 只验证已有依赖。常量和重绑保留已有连线。'}
    ]}}
  }},
  limits:{nodes:500,edges:2000,operations:100},
  examples:[
    {expectedRevision:3,operations:[{type:'bind_input',id:'writer',inputName:'text',value:{type:'ref',content:['extractor','text']}}]},
    {expectedRevision:4,operations:[{type:'bind_input',id:'bouquet',inputName:'references',value:{type:'collection',content:[
      {type:'ref',content:['rose','images','0']},{type:'ref',content:['lily','images']}
    ]}}]}
  ]
} as const;

import { t as tr } from './i18n.ts';
import type {InputValue,NodeDefinition,RefValue,WorkflowNode} from './generated/contracts';
import type {Snapshot} from './api';
import {fieldLabels,normalizeSchema,type Schema} from './node-model.ts';

export interface DownstreamSource {nodeId:string;contentId?:string;identity?:string;selectedAsset?:{assetId:string;assetVersion?:number}}
export interface DownstreamChoice {
  id:string;output:string;input:string;path:string[];binding:'inputsValues'|'config';
  mode:'direct'|'collection'|'item'|'template';sourceType?:string;targetType?:string;
  count?:number;invalidIndices?:number[];sourceLabel:string;targetLabel:string;
}

function stable(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>JSON.stringify(key)+':'+stable(v)).join(',')+'}';
  return JSON.stringify(value)??'null';
}
function sourceIdentity(snapshot:Snapshot,node:WorkflowNode):string {
  const {label:_,...data}=node.data;
  const parents=snapshot.task.graph.edges.filter(e=>e.targetNodeID===node.id).map(({sourceNodeID,sourcePortID,targetPortID})=>({sourceNodeID,sourcePortID,targetPortID})).sort((a,b)=>stable(a).localeCompare(stable(b)));
  return stable([node.type,node.definitionVersion??1,data,parents]);
}
export function captureDownstream(snapshot:Snapshot,nodeId:string,contentId?:string):DownstreamSource {
  const node=snapshot.task.graph.nodes.find(n=>n.id===nodeId);
  if(!node)throw new Error(tr("来源节点已移除，无法添加下一步。"));
  const image=contentId?snapshot.canvasImages?.find(i=>i.id===contentId&&i.nodeId===nodeId):undefined;
  if(contentId&&!image)throw new Error(tr("所选图片已变化，请重新选择。"));
  return {nodeId,identity:sourceIdentity(snapshot,node),...(image?{contentId:image.id,selectedAsset:{assetId:image.current.assetId,assetVersion:image.current.assetVersion}}:{})};
}
export function sourceContextError(snapshot:Snapshot,source:DownstreamSource):string {
  const node=snapshot.task.graph.nodes.find(n=>n.id===source.nodeId);
  if(!node)return tr("来源节点已移除，无法添加下一步。");
  if(source.identity&&sourceIdentity(snapshot,node)!==source.identity)return tr("来源节点已变化，请关闭后重新选择。");
  if(source.contentId){
    const image=snapshot.canvasImages?.find(i=>i.id===source.contentId&&i.nodeId===source.nodeId);
    if(!image||source.selectedAsset&&(image.current.assetId!==source.selectedAsset.assetId||image.current.assetVersion!==source.selectedAsset.assetVersion))return tr("所选图片已变化，请关闭后重新选择。");
  }
  return '';
}
function constantOutputs(snapshot:Snapshot,node:WorkflowNode):Record<string,unknown>|undefined {
  if(node.type!=='input'||(node.definitionVersion??1)!==1)return;
  const inputs=node.data.inputsValues??{},ids=node.data.config?.assetIds??[];
  if(Object.values(inputs).some(v=>v.type!=='constant')||!Array.isArray(ids)||ids.some(id=>!snapshot.assets.some(a=>a.id===id&&a.taskId===snapshot.task.id)))return;
  return {text:'',files:ids.map(assetId=>({assetId})),data:{},...Object.fromEntries(Object.entries(inputs).map(([key,v])=>[key,v.content]))};
}
function records(snapshot:Snapshot,node:WorkflowNode){
  return (snapshot.nodeRuns??[]).map((row,index)=>({row,index})).filter(({row})=>row.nodeId===node.id&&row.taskId===snapshot.task.id)
    .sort((a,b)=>b.row.startedAt.localeCompare(a.row.startedAt)||b.index-a.index).map(({row})=>row);
}
function observedOutput(snapshot:Snapshot,node:WorkflowNode,output:string,history=false):{value:unknown}|undefined {
  const constants=constantOutputs(snapshot,node);
  if(constants&&Object.hasOwn(constants,output))return {value:constants[output]};
  const rows=records(snapshot,node),row=history?rows.find(r=>r.status==='succeeded'&&Object.hasOwn(r.outputs??{},output)):rows[0];
  if(row?.status==='succeeded'&&(history||!row.stale)&&Object.hasOwn(row.outputs??{},output))return {value:row.outputs![output]};
}
export function downstreamReady(snapshot:Snapshot,source:DownstreamSource,output:string):boolean {
  const node=snapshot.task.graph.nodes.find(n=>n.id===source.nodeId);
  if(!node||sourceContextError(snapshot,source))return false;
  if(observedOutput(snapshot,node,output))return true;
  // A confirmed replacement pins this image position even when its producer's old result is stale.
  // It does not make the rest of that producer's output reusable.
  const image=source.contentId?snapshot.canvasImages?.find(i=>i.id===source.contentId&&i.nodeId===node.id&&i.output===output):undefined;
  const selection=image&&snapshot.task.imageSelections?.[image.id];
  const row=records(snapshot,node)[0];
  if(!image||!selection||selection.selectionRevision<=0||row?.status!=='succeeded')return false;
  const original=row.outputs?.[output];
  const previous=Array.isArray(original)?original[image.index]:image.index===0?original:undefined;
  const current=asset(snapshot,{assetId:image.current.assetId});
  return !!asset(snapshot,previous)?.mimeType.startsWith('image/')&&!!current?.mimeType.startsWith('image/')&&
    selection.current.assetId===image.current.assetId&&selection.current.version===image.current.assetVersion&&
    current.version===image.current.assetVersion;
}
function asset(snapshot:Snapshot,value:unknown){
  return value&&typeof value==='object'&&!Array.isArray(value)&&'assetId' in value?snapshot.assets.find(a=>a.id===value.assetId&&a.taskId===snapshot.task.id):undefined;
}
const fileSchema:Schema={type:'object',properties:{assetId:{type:'string'}},required:['assetId']};
function inferred(snapshot:Snapshot,value:unknown):Schema {
  if(asset(snapshot,value))return fileSchema;
  if(Array.isArray(value)){
    const items=value.map(v=>inferred(snapshot,v)),first=items[0];
    return {type:'array',items:first&&items.every(v=>stable(v)===stable(first))?first:{}};
  }
  if(typeof value==='string'||typeof value==='boolean')return {type:typeof value};
  if(typeof value==='number')return {type:Number.isInteger(value)?'integer':'number'};
  return value&&typeof value==='object'?{type:'object'}:{};
}
const imageInputs:Record<string,string[]>={'image.generate':['references'],'image.edit':['image','references'],'image.layout':['image'],'image.grid':['images'],llm:['images']};
function isImage(snapshot:Snapshot,value:unknown):boolean {return !!asset(snapshot,value)?.mimeType.startsWith('image/');}

function compatible(source:Schema,target:Schema):boolean {
  if(!target.type)return true;
  if(!source.type)return false;
  if(source.type==='integer'&&target.type==='number')return true;
  if(source.type!==target.type)return false;
  if(target.type==='array')return !target.items||!!source.items&&compatible(source.items,target.items);
  if(target.type==='object')return (target.required??[]).every(key=>!!source.properties?.[key]&&compatible(source.properties[key],target.properties?.[key]??{}));
  return true;
}

function arrayCount(snapshot:Snapshot,node:WorkflowNode,output:string):number|undefined {
  const observed=observedOutput(snapshot,node,output);
  if(Array.isArray(observed?.value))return observed.value.length;
  if(output==='images'){
    if(node.type==='image.generate'){
      const count=Number(node.data.config?.count??1);return Number.isInteger(count)&&count>0?count:undefined;
    }
    if(['image.edit','image.layout','image.grid'].includes(node.type))return 1;
  }
}

export function downstreamChoices(snapshot:Snapshot,source:DownstreamSource,target:NodeDefinition,definitions:NodeDefinition[],preferredInput?:string):DownstreamChoice[]{
  const node=snapshot.task.graph.nodes.find(item=>item.id===source.nodeId);
  if(!node||sourceContextError(snapshot,source))return [];
  const definition=definitions.find(item=>item.type===node.type&&item.version===(node.definitionVersion??1));
  if(!definition)return [];
  const selected=source.contentId?snapshot.canvasImages?.find(image=>image.id===source.contentId&&image.nodeId===source.nodeId):undefined;
  if(source.contentId&&!selected)return [];
  const choices:DownstreamChoice[]=[];
  for(const [output,original] of Object.entries(normalizeSchema(definition.outputSchema).properties??{})){
    if(selected&&selected.output!==output)continue;
    const observed=observedOutput(snapshot,node,output,!!selected);
    const shape=original.type?original:observed?inferred(snapshot,observed.value):original;
    const indexed=!!selected&&(shape.type==='array'||selected.index>0);
    const value=selected?fileSchema:shape;
    const path=[node.id,output,...(indexed?[String(selected.index)]:[])];
    const count=selected?1:shape.type==='array'?arrayCount(snapshot,node,output):1;
    for(const [input,field] of Object.entries(normalizeSchema(target.inputSchema).properties??{})){
      const binding=field.extra?.binding??(input in (target.defaults.config??{})?'config':'inputsValues');
      let mode:DownstreamChoice['mode']|undefined;
      if(binding==='config'){
        if(target.type==='text.template'&&input==='template'&&path.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))mode='template';
      }else if(compatible(value,field))mode='direct';
      else if(field.type==='array'&&value.type!=='array'&&compatible(value,field.items??{}))mode='collection';
      else if(value.type==='array'&&field.type!=='array'&&compatible(value.items??{},field))mode='item';
      if(!mode)continue;
      let invalidIndices:number[]|undefined;
      if(imageInputs[target.type]?.includes(input)){
        if(node.type==='tool.export'&&output==='file')continue;
        if(selected){if(!isImage(snapshot,{assetId:selected.current.assetId}))continue;}
        else if(observed){
          if(mode==='item'&&Array.isArray(observed.value)){
            invalidIndices=observed.value.flatMap((v,index)=>isImage(snapshot,v)?[]:[index]);
            if(observed.value.length&&invalidIndices.length===observed.value.length)continue;
          }else if(!(Array.isArray(observed.value)?observed.value.every(v=>isImage(snapshot,v)):isImage(snapshot,observed.value)))continue;
        }
      }
      choices.push({id:JSON.stringify([path,input,binding,mode]),output,input,path,binding,mode,count,
        ...(invalidIndices?.length?{invalidIndices}:{}),
        sourceType:value.type,targetType:field.type,sourceLabel:String(original.title??fieldLabels[output]??output),targetLabel:String(field.title??fieldLabels[input]??input)});
    }
  }
  return preferredInput?choices.sort((a,b)=>Number(b.input===preferredInput)-Number(a.input===preferredInput)):choices;
}

export function validateDownstream(snapshot:Snapshot,source:DownstreamSource,target:NodeDefinition,definitions:NodeDefinition[],choice:DownstreamChoice,index?:number):void {
  const error=sourceContextError(snapshot,source);if(error)throw new Error(error);
  const current=downstreamChoices(snapshot,source,target,definitions).find(c=>c.id===choice.id);
  if(!current)throw new Error(tr("来源结果已变化，请关闭后重新选择。"));
  applyDownstream({id:'validation',type:target.type,position:{x:0,y:0},data:{label:target.label}},current,index);
}

export function applyDownstream(node:WorkflowNode,choice:DownstreamChoice,index?:number,extraText='',extraRefs:RefValue[]=[]):WorkflowNode {
  if(!choice)throw new Error(tr("请选择使用前一步的哪个结果。"));
  const path=[...choice.path];
  if(choice.mode==='item'){
    if(choice.count===0)throw new Error(tr("前一步没有可用结果，请先补充或生成内容。"));
    const selected=index??(choice.count===1?0:undefined);
    if(selected===undefined)throw new Error(tr("请选择使用第几项结果。"));
    if(!Number.isInteger(selected)||selected<0||choice.count!==undefined&&selected>=choice.count)throw new Error(tr("所选序号超出前一步输出范围。"));
    if(choice.invalidIndices?.includes(selected))throw new Error(tr("所选结果不是图片，请选择其中的图片。"));
    path.push(String(selected));
  }
  if(choice.binding==='config')return {...node,data:{...node.data,config:{...node.data.config,[choice.input]:`{{${path.join('.')}}}${extraText?'\n'+extraText:''}`}}};
  const ref:RefValue={type:'ref',content:path};
  let value:InputValue=choice.mode==='collection'?{type:'collection',content:[ref]}:ref;
  if(extraRefs.length){
    if(choice.targetType!=='array')throw new Error(tr("该输入只接受一项结果。"));
    value={type:'collection',content:[ref,...extraRefs]};
  }
  if(extraText&&choice.targetType==='string'&&choice.sourceType==='string'){
    if(!path.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))throw new Error(tr("该输出不能以文本模板补充说明，请使用原始引用。"));
    value={type:'template',content:`{{${path.join('.')}}}\n${extraText}`};
  }
  return {...node,data:{...node.data,inputsValues:{...node.data.inputsValues,[choice.input]:value}}};
}

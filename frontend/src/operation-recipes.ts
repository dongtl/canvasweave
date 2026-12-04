import { t as tr, localizedRows } from './i18n.ts';
import {workflowArrayIndex} from "./generated/contracts.ts";
import type {CanvasImageView, NodeDefinition, Workflow, WorkflowNode, WorkflowEdge, RefValue, NodeRun} from "./generated/contracts";
import {inputSelectors,normalizeSchema} from "./node-model.ts";
import type {SourcePorts} from "./node-bindings";

export interface Recipe { id:string; type:string; title:string; category:string; description:string; inputs:string; outputs:string; mode:string; field?:string; min?:number; max?:number }
export const recipes: Recipe[] = localizedRows([
  {id:"generate",type:"image.generate",title:"生成图片",category:"creation",description:"用文字描述或参考图生成新画面",inputs:"画面描述，可选参考图片",outputs:"新生成的图片",mode:"AI",field:"references",min:0},
  {id:"edit",type:"image.edit",title:"AI 修改",category:"creation",description:"以选定图片为底图生成修改候选",inputs:"一张图片和修改要求",outputs:"可对比、选用的修改版",mode:"AI",field:"image",min:1,max:1},
  {id:"fusion",type:"image.generate",title:"多图融合",category:"creation",description:"重新绘制画面，组合多张图片中的元素",inputs:"至少两张图片和组合要求",outputs:"融合后的新图片",mode:"AI",field:"references",min:2},
  {id:"grid",type:"image.grid",title:"拼成一张",category:"delivery",description:"把原图排列在同一张图上",inputs:"两张或更多图片，按所选顺序排列",outputs:"拼接后的图片",mode:"本地",field:"images",min:2},
  {id:"layout",type:"image.layout",title:"添加文字与排版",category:"creation",description:"在图片上添加标题与说明",inputs:"一张图片和要显示的文字",outputs:"排版后的图片",mode:"本地",field:"image",min:1,max:1},
  {id:"extract",type:"document.extract",title:"读取文档",category:"preparation",description:"从项目文档中提取文字与图片",inputs:"选择项目中的文档",outputs:"提取的内容和图片",mode:"本地"},
  {id:"export",type:"tool.export",title:"导出所选",category:"delivery",description:"将所选文件整理为交付包",inputs:"需要导出的图片或文件",outputs:"可下载的 ZIP 文件",mode:"本地",field:"files",min:1},
], ["title","description","inputs","outputs"]);
export function operationBinding(id:string, images: CanvasImageView[], isArray:(image:CanvasImageView)=>boolean) {
  const refs:RefValue[] = images.map(image => ({type:"ref",content:[image.nodeId,image.output,...(isArray(image)?[String(image.index)]:[])]}));
  return id === "layout" || id === "edit" ? refs[0] : {type:"collection" as const,content:refs};
}
export function arrayOutput(image:CanvasImageView,graph:Workflow,defs:NodeDefinition[],rows:NodeRun[]) {
  const node = graph.nodes.find(n=>n.id===image.nodeId);
  if (node?.type==="input") {
    const binding=node.data.inputsValues?.[image.output];
    if(binding?.type==="constant")return Array.isArray(binding.content);
    if(image.output==="files")return true;
  }
  const row=rows.filter(r=>r.nodeId===image.nodeId && r.status==="succeeded" && r.outputs && image.output in r.outputs).sort((a,b)=>(b.finishedAt??b.startedAt).localeCompare(a.finishedAt??a.startedAt))[0];
  if(row?.outputs)return Array.isArray(row.outputs[image.output]);
  const def=defs.find(d=>d.type===node?.type && d.version===(node?.definitionVersion??1));
  return image.index>0 || !!def && normalizeSchema(def.outputSchema).properties?.[image.output]?.type==="array";
}
export function operationEdges(node: WorkflowNode, graph: Workflow, definitions: NodeDefinition[], ports:SourcePorts) {
  const edges:WorkflowEdge[]=[];
  function add(key:string, path:string[]) {
    const source=graph.nodes.find(n=>n.id===path[0]);
    if(!source) throw new Error(tr("所选输入节点已移除，请重新选择。"));
    const options=definitions.find(d=>d.type===source.type && d.version===(source.definitionVersion??1))?.ports;
    const choice=ports[key], port=typeof choice==="string"?choice:choice?.[source.id];
    if(options?.length && !options.some(p=>p.id===port)) throw new Error(tr("请在高级输入设置中选择来源分支。"));
    if(!edges.some(e=>e.sourceNodeID===source.id && e.sourcePortID===(port||undefined)))
      edges.push({sourceNodeID:source.id,targetNodeID:node.id,...(port?{sourcePortID:port}:{})});
  }
  for(const [key,input] of Object.entries(node.data.inputsValues??{}))inputSelectors(input).forEach(path=>add(key,path));
  for(const [key,value] of Object.entries(node.data.config??{}))if(typeof value==="string")
    inputSelectors({type:"template",content:value}).forEach(path=>{if(graph.nodes.some(n=>n.id===path[0]))add(key,path);});
  return edges;
}

export function operationPreview(node:WorkflowNode,images:CanvasImageView[],isArray:(image:CanvasImageView)=>boolean) {
  const paths=[...Object.values(node.data.inputsValues??{}).flatMap(inputSelectors),
    ...Object.values(node.data.config??{}).flatMap(value=>typeof value==="string"?inputSelectors({type:"template",content:value}):[])];
  const used=new Map<string,CanvasImageView>();
  for(const [source,output,index] of paths){
    const matching=images.filter(image=>image.nodeId===source&&image.output===output&&
      (!isArray(image)||index===undefined||workflowArrayIndex(index)===image.index)).sort((a,b)=>a.index-b.index);
    for(const image of matching)used.set(image.id,image);
  }
  return [...used.values()];
}

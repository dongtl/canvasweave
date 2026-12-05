import {imageChoiceLabel} from './image-choice-label';
import { t as tr, getLocale, localizedRecord } from './i18n';
import { useLocale } from './i18n-react';
import { useRef, useState } from "react";
import { Search, ChevronRight, Sparkles, Images, Package, Type, FileText, Layers, GitBranch, Check } from "lucide-react";
import { Modal } from "./dialogs";
import { GenericFields, ConfigInput } from "./NodeFields";
import { arrayOutput, operationBinding, operationEdges, operationPreview, recipes, type Recipe } from "./operation-recipes";
import { chatImageRefs } from "./canvas-actions";
import { createCatalogNode, fieldLabels, normalizeSchema } from "./node-model";
import type { SourcePorts } from "./node-bindings";
import { nodeValidationErrors } from "./node-validation";
import { fileUrl, type CanvasSubmit, type Snapshot } from "./api";
import {applyDownstream,downstreamChoices,downstreamReady,sourceContextError,validateDownstream,type DownstreamSource} from "./downstream-binding";
import type { CanvasImageView, NodeDefinition, WorkflowNode } from "./generated/contracts";
import "./OperationPicker.css";

const categoryLabels=localizedRecord({common:"常用操作",preparation:"素材准备",creation:"创作与修改",delivery:"整理与交付",advanced:"高级流程",compatible:"可接续操作",all:"全部操作"});
const changedImages=(selected:CanvasImageView[],images:CanvasImageView[])=>selected.some(old=>!images.some(now=>now.id===old.id&&now.current.id===old.current.id&&now.current.assetId===old.current.assetId&&now.current.assetVersion===old.current.assetVersion&&now.current.version===old.current.version));


type Option = {recipe:Recipe; definition:NodeDefinition};
type Props = {
  snapshot:Snapshot; definitions:NodeDefinition[]; selected:CanvasImageView[];
  downstream?:DownstreamSource;
  initial?:string; loading:boolean; catalogError:string; reload():void; close():void;
  submit:CanvasSubmit; onAdded(nodeId:string,started:boolean):void; edit(image:CanvasImageView):void;
};
const icons={generate:Sparkles,edit:Sparkles,fusion:Layers,grid:Images,layout:Type,extract:FileText,export:Package};
function Icon({id}:{id:string}) {
  useLocale();const Glyph=icons[id as keyof typeof icons]??GitBranch;return <Glyph size={19} />;}
function advanced(definition:NodeDefinition):Option {
  const names=(schema:Record<string,unknown>)=>Object.entries(normalizeSchema(schema).properties??{}).map(([key,v])=>v.title??fieldLabels[key]??key).join(getLocale()==="en"?", ":"、");
  const known=recipes.find(r=>r.type===definition.type);
  const local=["input","output","text.template","condition","tool.json.parse","tool.array.pick"].includes(definition.type);
  return {definition,recipe:{id:"advanced/"+definition.type+"/"+definition.version,type:definition.type,title:definition.label,category:"advanced",description:definition.description,
    inputs:names(definition.inputSchema)||tr("按需配置"),outputs:names(definition.outputSchema)||tr("查看操作记录"),
    mode:definition.capabilities?.paid?"AI":known?.mode??(local||definition.capabilities?.paid===false?"本地":"服务定义")}};
}
export function OperationPicker(props:Props) {
  useLocale();
  const selectedChanged=changedImages(props.selected,props.snapshot.canvasImages??[]);
  const options:Option[]=recipes.flatMap(recipe=>{
    const definition=props.definitions.filter(d=>d.type===recipe.type).sort((a,b)=>b.version-a.version)[0];
    return definition?[{recipe,definition}]:[];
  });
  const [category,setCategory]=useState(props.downstream?"compatible":"common"),[query,setQuery]=useState(""),[choice,setChoice]=useState(props.initial??"");
  const [setup,setSetup]=useState(()=>Boolean(props.initial));
  const source=props.snapshot.task.graph.nodes.find(node=>node.id===props.downstream?.nodeId);
  const compatible=(option:Option)=>!props.downstream||downstreamChoices(props.snapshot,props.downstream,option.definition,props.definitions,option.recipe.id==="generate"?undefined:option.recipe.field).length>0;
  const catalog=props.downstream?[...options,...props.definitions.filter(d=>!recipes.some(r=>r.type===d.type)).map(advanced)]:category==="advanced"?props.definitions.map(advanced):options;
  const shown=catalog.filter(option=>(props.downstream?(category==="all"||compatible(option)):(category==="common"||category===option.recipe.category))&&[option.recipe.title,option.recipe.description,option.recipe.inputs,option.recipe.type].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const option=shown.find(o=>o.recipe.id===choice)??shown.find(compatible)??shown[0];
  const active=setup?catalog.find(o=>o.recipe.id===choice):undefined;
  if(setup && !active && !props.loading)return <Modal title={tr("添加操作")} close={props.close}><p className="action-empty" role="status">{props.catalogError||tr("当前目录暂未提供这个操作。")}</p><footer><button onClick={props.reload}>{tr("重新加载")}</button><button onClick={()=>setSetup(false)}>{tr("返回目录")}</button></footer></Modal>;
  if(active)return <Setup key={active.recipe.id} {...props} option={active} back={()=>setSetup(false)}/>;
  return <Modal title={props.downstream?tr("添加下一步"):tr("添加操作")} close={props.close} wide className="operation-modal">
    {props.downstream&&<div className="downstream-banner"><GitBranch size={17}/><div><strong>{source?tr("接在「{name}」之后",{name:source.data.label}):tr("来源节点已移除，无法添加下一步。")}</strong><small>{tr("选择操作后自动关联输出；有多种结果时再选择。")}</small></div></div>}
    <div className="operation-search"><Search size={16}/><input aria-label={tr("搜索操作")} placeholder={tr("想做什么？搜索名称或用途")} value={query} onChange={e=>setQuery(e.target.value)}/><span>{props.downstream?tr("自动关联前一步"):tr("已选 {count} 张图片",{count:props.selected.length})}</span></div>
    {selectedChanged&&<p className="downstream-warning" role="alert">{tr('所选图片已变化，请关闭目录后重新选择素材。')}</p>}
    {props.loading?<p role="status" className="action-empty">{tr("正在读取操作目录…")}</p>:props.catalogError?<p role="alert" className="action-empty">{props.catalogError} <button onClick={props.reload}>{tr("重新加载")}</button></p>:
    <div className="operation-browser"><nav aria-label={tr("操作分类")}>{(props.downstream?["compatible","all"]:["common","preparation","creation","delivery","advanced"]).map(name=><button key={name} className={category===name?"active":""} onClick={()=>setCategory(name)}>{categoryLabels[name as keyof typeof categoryLabels]}</button>)}</nav>
    <div className="operation-list">{shown.map(item=><button key={item.recipe.id} disabled={!compatible(item)} className={option?.recipe.id===item.recipe.id?"active":""} onClick={()=>setChoice(item.recipe.id)}><Icon id={item.recipe.id}/><span><strong>{item.recipe.title}</strong><small>{compatible(item)?item.recipe.description:tr("无法直接使用前一步的结果")}</small></span><em>{tr(item.recipe.mode)}</em></button>)}{!shown.length&&<p>{tr("没有匹配的操作。请更换关键词或分类。")}</p>}</div>
    {option&&<article className="operation-detail"><Icon id={option.recipe.id}/><h3>{option.recipe.title}</h3><p>{option.recipe.description}</p><h4>{tr("需要什么")}</h4><p>{option.recipe.inputs}</p><h4>{tr("会得到什么")}</h4><p>{option.recipe.outputs}</p><span className="action-badge">{option.recipe.mode==="AI"?tr("运行时调用模型"):option.recipe.mode==="本地"?tr("在本地处理"):tr("按服务端定义运行")}</span></article>}</div>}
    <footer><button onClick={props.close}>{tr("取消")}</button><button className="primary" disabled={!option||!compatible(option)||props.loading||!!props.catalogError||selectedChanged} onClick={()=>{setChoice(option!.recipe.id);setSetup(true);}}>{tr("下一步：确认素材与要求")} <ChevronRight size={14}/></button></footer>
  </Modal>;
}

function Setup({option,back,...props}:Props & {option:Option; back():void}) {
  useLocale();
  const {recipe,definition}=option, graph=props.snapshot.task.graph, images=props.snapshot.canvasImages??[];
  const [node,setNode]=useState<WorkflowNode>(()=>{const n=createCatalogNode(definition,crypto.randomUUID());
    n.data.label=recipe.title;
    if(recipe.id==="fusion")n.data.config={...n.data.config,preserveReference:true};
    return n;});
  const [picked,setPicked]=useState<CanvasImageView[]>(()=>props.downstream?[]:recipe.max?props.selected.slice(0,recipe.max):props.selected);
  const [choosing,setChoosing]=useState(!picked.length&&Boolean(recipe.min)),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [imageQuery,setImageQuery]=useState(''),[imageLimit,setImageLimit]=useState(24);
  const [ports,setPorts]=useState<SourcePorts>({});
  const fields = useRef<HTMLDivElement>(null);
  const field=recipe.field,advancedMode=recipe.id.startsWith("advanced/");
  const schema=normalizeSchema(definition.inputSchema).properties??{};
  const source=graph.nodes.find(n=>n.id===props.downstream?.nodeId);
  const sourceDefinition=props.definitions.find(d=>d.type===source?.type&&d.version===(source?.definitionVersion??1));
  const choices=props.downstream?downstreamChoices(props.snapshot,props.downstream,definition,props.definitions,recipe.id==="generate"?undefined:field):[];
  const [sourceChoice,setSourceChoice]=useState(()=>choices.length===1?choices[0].id:""),[itemIndex,setItemIndex]=useState<number>(),[extraText,setExtraText]=useState("");
  const choice=choices.find(item=>item.id===sourceChoice);
  const sourceNeedsRun=!!props.downstream&&!!choice&&!downstreamReady(props.snapshot,props.downstream,choice.output);
  const automaticField=!!props.downstream&&choice?.binding==="inputsValues"&&choice.input===field;
  const automaticArray=automaticField&&choice?.targetType==="array";
  const allowsExtra=!!choice&&(choice.input==="prompt"||choice.mode==="template");
  const [previewImages,setPreviewImages]=useState(images);
  const isArray=(image:CanvasImageView)=>arrayOutput(image,graph,props.definitions,props.snapshot.nodeRuns);
  let configured=field&&picked.length&&!automaticField?{...node,data:{...node.data,inputsValues:{...node.data.inputsValues,[field]:operationBinding(recipe.id,picked,isArray)}}}:node;
  let contextError="";
  if(props.downstream){
    contextError=sourceContextError(props.snapshot,props.downstream);
    if(!contextError&&!choice)contextError=choices.length?tr("请选择使用前一步的哪个结果。"):tr("当前操作无法直接使用前一步的结果，请返回目录选择其他操作。");
  }
  if(props.downstream&&choice&&source&&!contextError){
    try{
      const extras=automaticArray&&picked.length?operationBinding(recipe.id,picked,isArray):undefined;
      configured=applyDownstream(configured,choice,itemIndex,allowsExtra?extraText:"",extras?(extras.type==="collection"?extras.content:[extras]):[]);
    }catch(e){contextError=(e as Error).message;}
  }
  const seen=new Map(previewImages.map(image=>[image.id,image]));
  if(field)for(const image of picked)seen.set(image.id,image);
  const preview=operationPreview(configured,[...seen.values()],isArray);
  const primaryImages=images.filter(image=>image.nodeId===source?.id&&image.output===choice?.output&&(choice.mode==="item"?image.index===(itemIndex??(choice.count===1?0:-1)):choice.path.length>2?String(image.index)===choice.path[2]:true));
  const primaryIds=new Set(primaryImages.map(image=>image.id));
  const availableImages=automaticArray?images.filter(image=>!primaryIds.has(image.id)):images;
  const filteredImages=availableImages.filter(img=>imageChoiceLabel(img,props.snapshot.assets).toLocaleLowerCase().includes(imageQuery.toLocaleLowerCase()));
  const associatedCount=automaticArray?(choice?.count??(primaryImages.length||undefined)):undefined;
  const referenceLimit=field&&typeof schema[field]?.maxItems==="number"?schema[field].maxItems as number:undefined;
  const tooMany=referenceLimit!==undefined&&associatedCount!==undefined&&associatedCount+picked.length>referenceLimit;
  const stale=changedImages([...preview,...picked],images);
  function refreshPreview(){
    setPreviewImages(images);
    setPicked(old=>old.flatMap(p=>images.filter(i=>i.id===p.id)));
  }
  function input(key:string,value:unknown){setNode(n=>({...n,data:{...n.data,inputsValues:{...n.data.inputsValues,[key]:{type:"constant",content:value}}}}));}
  function toggle(image:CanvasImageView){
    if(picked.some(i=>i.id===image.id))setPicked(old=>old.filter(i=>i.id!==image.id));
    else setPicked(old=>recipe.max===1?[image]:[...old,image]);
  }
  async function save(run:boolean) {
    if(busy)return;
    const invalid = fields.current?.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(":invalid");
    if (invalid) {
      invalid.focus();
      invalid.reportValidity();
      return;
    }
    setError("");setBusy(true);
    try{
      if(contextError)throw new Error(contextError);
      if(run&&sourceNeedsRun)throw new Error(tr("前一步还没有当前可复用的结果，请先完成或更新前一步。"));
      if(run&&stale)throw new Error(tr("选中的图片已切换版本，请重新确认素材。"));
      if(field){
        const knownCount=automaticField?(choice?.mode==="item"?1:choice?.count):0;
        if(knownCount!==undefined&&knownCount+picked.length<(recipe.min??0))throw new Error(automaticField?tr("当前来源数量不足。{value}，可补充其他图片或调整前一步。",{value:recipe.inputs}):recipe.inputs);
      }
      if(recipe.id==="edit"&&!props.downstream){props.edit(picked[0]);return;}
      const next=configured;
      if(recipe.id==="layout" && !["title","caption"].some(key=>String(next.data.inputsValues?.[key]?.content??"").trim()))throw new Error(tr("请填写要添加的标题或说明。"));
      const errors=nodeValidationErrors(next,definition,run?"run":"save");
      if(errors.length)throw new Error(errors.map(e=>e.message).join(getLocale()==="en"?"; ":"；"));
      const edges=operationEdges(next,graph,props.definitions,ports);
      if(props.downstream&&!edges.some(edge=>edge.sourceNodeID===props.downstream?.nodeId))throw new Error(tr("下一步必须引用当前来源节点的输出。"));
      const context=props.downstream;
      await props.submit({kind:"operation",node:next,edges,run,...(run?{expectedImages:chatImageRefs(preview).canvasContext}:{})},props.snapshot.task.revision,context&&choice?latest=>{
        validateDownstream(latest,context,definition,props.definitions,choice,itemIndex);
        if(run&&!downstreamReady(latest,context,choice.output))throw new Error(tr("前一步还没有当前可复用的结果，请先完成或更新前一步。"));
      }:undefined);
      props.onAdded(next.id,run);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const textFields=recipe.id==="layout"?["title","caption"]:["generate","fusion"].includes(recipe.id)||recipe.id==="edit"&&props.downstream?["prompt"]:[];
  const textLabel=(key:string)=>key==="prompt"?(recipe.id==="fusion"?tr("你希望怎么组合？"):recipe.id==="edit"?tr("修改说明"):tr("你想生成什么画面？")):key==="title"?tr("标题"):tr("说明");
  const configFields=Object.keys(definition.defaults.config??{}).filter(key=>schema[key]&&key!=="preserveReference");
  const normalized=normalizeSchema(definition.inputSchema);
  const formDefinition=props.downstream&&choice?{...definition,inputSchema:{...normalized,properties:Object.fromEntries(Object.entries(normalized.properties??{}).filter(([key])=>key!==choice.input)),required:normalized.required?.filter(key=>key!==choice.input)}}:definition;
  return <Modal title={recipe.title} close={props.close} wide className="operation-modal">
    <div className="operation-setup" ref={fields}><div>
    {props.downstream&&<section className="downstream-setup"><div className="downstream-banner"><GitBranch size={17}/><div><strong>{source?tr("接在「{name}」之后",{name:source.data.label}):tr("来源节点已移除")}</strong><small>{tr("前一步的输出会作为本操作输入，保存时自动连接。")}</small></div></div>
      {choices.length>1&&<label>{tr("使用前一步的哪个结果")}<select aria-label={tr("使用前一步的哪个结果")} required value={sourceChoice} onChange={e=>{setSourceChoice(e.target.value);setItemIndex(undefined);}}><option value="">{tr("请选择结果及用途")}</option>{choices.map(item=><option key={item.id} value={item.id} data-output={item.output} data-input={item.input}>{item.sourceLabel} → {item.targetLabel}</option>)}</select></label>}
      {choice&&<p className="downstream-binding">{tr("自动关联：{source} → {target}",{source:choice.sourceLabel,target:choice.targetLabel})}</p>}
      {choice?.mode==="direct"&&choice.sourceType==="array"&&<p className="downstream-binding">{choice.count!==undefined?tr("使用这个输出的整个结果集合，当前 {count} 项。只需其中一张图片时，可先选中画布中的具体图片再添加。",{count:choice.count}):tr("使用这个输出的整个结果集合，运行后确定数量。只需其中一张图片时，可先选中画布中的具体图片再添加。")}</p>}
      {choice?.mode==="item"&&choice.count!==1&&<label>{tr("使用第几项结果")}<input aria-label={tr("使用第几项结果")} type="number" min={1} max={choice.count} step={1} required disabled={choice.count===0} value={itemIndex===undefined?"":itemIndex+1} onChange={e=>setItemIndex(e.target.value===""?undefined:Number(e.target.value)-1)}/><small>{choice.count===0?tr("前一步当前有 0 项，请先补充或生成内容。"):choice.count!==undefined?tr("前一步有 {count} 项，按 1 开始选择。",{count:choice.count}):tr("前一步尚未确定输出数量，序号从 1 开始。")}</small></label>}
      {!!sourceDefinition?.ports?.length&&choice&&<label>{tr("从哪个分支继续")}<select aria-label={tr("从哪个分支继续")} required value={typeof ports[choice.input]==="object"?(ports[choice.input] as Record<string,string>)[source!.id]??"":""} onChange={e=>{const value=e.target.value;setPorts(old=>({...old,[choice.input]:{...(typeof old[choice.input]==="object"?old[choice.input] as Record<string,string>:{}),[source!.id]:value}}));}}><option value="">{tr("请选择分支")}</option>{sourceDefinition.ports.map(port=><option key={port.id} value={port.id}>{port.label==="true"?tr("是"):port.label==="false"?tr("否"):port.label}</option>)}</select></label>}
      {contextError&&<p role="alert" className="downstream-warning">{contextError}</p>}
      {!contextError&&sourceNeedsRun&&<p className="downstream-warning">{tr("前一步还没有当前可复用的结果。可以先「只添加操作」搭建流程；立即运行下一步前，请先完成或更新前一步。")}</p>}
      {tooMany&&<p role="alert" className="downstream-warning">{tr("当前将关联 {count} 项，超过本操作可接收的 {max} 项。请先在来源节点选定要用的图片，再添加。",{count:associatedCount!+picked.length,max:referenceLimit})}</p>}
    </section>}
    {props.downstream&&primaryImages.length>0&&<details className="downstream-images"><summary>{tr("已关联结果中可预览的图片 · {count} 张",{count:primaryImages.length})}</summary><ol className="picked-images">{primaryImages.map(image=><li key={image.id}><img loading="lazy" src={fileUrl({id:image.current.assetId})} alt=""/><span>{tr("{name} · 第 {index} 张 · V{version}",{name:image.label,index:image.index+1,version:image.current.version})}</span></li>)}</ol></details>}
    {field&&(!automaticField||automaticArray&&availableImages.length>0)&&<section><div className="action-heading"><h3>{automaticArray?tr("补充其他图片（可选）"):tr("本次使用 {count} 张图片",{count:picked.length})}</h3><button onClick={()=>setChoosing(v=>!v)}>{choosing?tr("收起选择"):tr("重新选择")}</button></div>
      <ol className="picked-images">{picked.map(img=><li key={img.id}><img src={fileUrl({id:img.current.assetId})} alt=""/><span>{imageChoiceLabel(img,props.snapshot.assets)}</span></li>)}</ol>
      {choosing&&<><input type="search" value={imageQuery} aria-label={tr('搜索图片名称或出处')} placeholder={tr('搜索图片名称或出处')} onChange={e=>{setImageQuery(e.target.value);setImageLimit(24);}}/><div className="image-options">{filteredImages.slice(0,imageLimit).map(img=><button aria-pressed={picked.some(i=>i.id===img.id)} key={img.id} onClick={()=>toggle(img)}><img loading="lazy" src={fileUrl({id:img.current.assetId})} alt=""/>{imageChoiceLabel(img,props.snapshot.assets)}{picked.some(i=>i.id===img.id)&&<Check size={13}/>}</button>)}{!availableImages.length&&<p>{tr("暂无画布图片。请先上传图片或运行图片操作。")}</p>}</div>{filteredImages.length>imageLimit&&<button onClick={()=>setImageLimit(n=>n+24)}>{tr('显示更多图片')}</button>}</>}
    </section>}
    {advancedMode&&preview.length>0&&<section><h3>{tr("本次引用的图片")}</h3><ol className="picked-images">{preview.map(img=><li key={img.id}><img src={fileUrl({id:img.current.assetId})} alt=""/><span>{imageChoiceLabel(img,props.snapshot.assets)}</span></li>)}</ol></section>}
    {stale&&<p role="alert">{tr("预览的图片版本已变化。")}<button onClick={refreshPreview}>{tr("查看当前版本")}</button></p>}
    {textFields.filter(key=>!props.downstream||choice?.binding!=="inputsValues"||choice.input!==key).map(key=><label key={key}>{textLabel(key)}<textarea aria-label={textLabel(key)} rows={key==="prompt"?3:2} value={String(node.data.inputsValues?.[key]?.content??"")} onChange={e=>input(key,e.target.value)}/></label>)}
    {props.downstream&&allowsExtra&&<label>{tr("补充要求（可选）")}<textarea rows={3} value={extraText} onChange={e=>setExtraText(e.target.value)} placeholder={tr("会接在前一步的文本之后，保留来源关联")}/></label>}
    {recipe.id==="extract"&&(!props.downstream||choice?.input!=="files")&&<label>{tr("选择项目文档")}<select multiple value={(node.data.inputsValues?.files?.content as {assetId:string}[]??[]).map(a=>a.assetId)} onChange={e=>input("files",Array.from(e.target.selectedOptions,opt=>{const a=props.snapshot.assets.find(a=>a.id===opt.value)!;return {assetId:a.id,...(a.version!==undefined?{version:a.version}:{})};}))}>{props.snapshot.assets.filter(a=>a.kind==="source"&&!a.mimeType.startsWith("image/")).map(a=><option key={a.id} value={a.id}>{a.filename}</option>)}</select></label>}
    {!advancedMode && recipe.id!=="edit" && configFields.map(key=><label key={key}>{fieldLabels[key]??schema[key].title??key}<ConfigInput name={key} definition={definition} schema={schema[key]} value={node.data.config?.[key]} onChange={value=>setNode(n=>({...n,data:{...n.data,config:{...n.data.config,[key]:value}}}))}/></label>)}
    {advancedMode&&<GenericFields definition={formDefinition} node={node} graph={graph} definitions={props.definitions} assets={props.snapshot.assets} sourcePorts={ports} changeSourcePort={(key,port)=>setPorts(old=>({...old,[key]:port}))} change={data=>{setPreviewImages(images);setNode(n=>({...n,data}));}}/>}
    {field&&[...new Set(picked.map(i=>i.nodeId))].map(id=>{const source=graph.nodes.find(n=>n.id===id);const branches=props.definitions.find(d=>d.type===source?.type&&d.version===(source?.definitionVersion??1))?.ports;
      return branches?.length?<label key={id}>{tr("{name} 来源分支",{name:source?.data.label??id})}<select defaultValue="" onChange={e=>{const value=e.target.value;setPorts(old=>({...old,[field]:{...(typeof old[field]==="object"?old[field] as Record<string,string>:{}),[id]:value}}));}}><option value="">{tr("请选择分支")}</option>{branches.map(p=><option key={p.id} value={p.id}>{p.id==="true"?tr("是"):p.id==="false"?tr("否"):p.label}</option>)}</select></label>:null;})}
    </div><aside><span className="action-badge">{tr(recipe.mode)}</span><h3>{recipe.title}</h3><h4>{tr("输入")}</h4><p>{recipe.inputs}</p><h4>{tr("输出")}</h4><p>{recipe.outputs}</p>
    <p>{recipe.mode==="AI"?(recipe.type==="image.generate"?tr("运行时调用模型 {count} 次",{count:node.data.config?.count??1}):tr("运行时调用模型")):recipe.mode==="本地"?tr("使用本地处理"):tr("服务端未声明处理方式，请核对操作说明。")}</p></aside></div>
    {error&&<p className="action-error" role="alert">{tr(error)}</p>}
    <footer><button disabled={busy} onClick={back}>{tr("返回目录")}</button>{(recipe.id!=="edit"||props.downstream)&&<button disabled={busy||!!contextError} onClick={()=>void save(false)}>{tr("只添加操作")}</button>}<button className="primary" disabled={busy||!!contextError||!!sourceNeedsRun||tooMany} onClick={()=>void save(true)}>{busy?tr("正在提交…"):recipe.id==="edit"&&!props.downstream?tr("填写修改要求"):recipe.mode==="AI"?tr("添加并生成"):tr("添加并运行")}</button></footer>
  </Modal>;
}

import {assetChoiceLabel} from './image-choice-label';
import { t as tr, getLocale } from './i18n';
import { useLocale } from './i18n-react';
import {useEffect, useRef, useState, type ReactNode} from "react";
import { Download, History, ImagePlus, Images, Layers, RefreshCw, Replace, Sparkles, Type, Undo2, X, GitBranch, Upload, Check } from "lucide-react";
import type {Asset, CanvasImageView, CanvasImageVersion, CanvasUpdatePlan, NodeDefinition, Run} from "./generated/contracts";
import { api, fileUrl, type CanvasSubmit, type Snapshot } from "./api";
import { candidatePrompt, changeScope, originLabels, previewVersion, retryableRows, runStateLabels, unresolvedEdit } from "./canvas-actions";
import { OperationPicker } from "./OperationPicker";
import { Modal } from "./dialogs";
import { ResultSources } from "./ResultSources";
import {resultModelReceipt,resultRecord} from './result-sources';
import type {DownstreamSource} from "./downstream-binding";
import { friendlyRunError } from "./run-notice";
import { ConfigInput } from "./NodeFields";
import { normalizeSchema } from "./node-model";
import { imageConstraints, imageSizeError } from "./node-validation";
import {canvasDownloadItems} from './downloads';
import type {Downloads} from './useDownloads';
import "./CanvasActions.css";

type Panel = {kind:"replace"|"history"|"scope";id:string} | {kind:"edit"|"compare"|"sources";id:string;assetId:string} | {kind:"result";id:string;runId:string};
type Props = {
  controls: ReactNode; nodeCount: number;
  downloads:Downloads; resultCount:number;
  openResult?:{id:string;runId:string}; snapshot:Snapshot; selected:CanvasImageView[]; clear():void; multiple:boolean; toggleMultiple():void;
  addOpen:boolean; closeAdd():void;
  downstream?:DownstreamSource;
  addAfter?(image:CanvasImageView):void;
  operationSelected?:CanvasImageView[];
  definitions:NodeDefinition[]; loading:boolean; catalogError:string; reload():void; submit:CanvasSubmit;
  upload(file:File):Promise<Asset|undefined>; onAdded(id:string,started:boolean):void; showRun(id:string):void;
};
export function CanvasActions(p:Props) {
  useLocale();
  const [panel,setPanel]=useState<Panel|null>(null),[recipe,setRecipe]=useState<string>(),[notice,setNotice]=useState("");
  const [undo,setUndo]=useState<{id:string;before:string;after:string}|null>(null);
  const [saving,setSaving]=useState(false),[error,setError]=useState("");
  const flight=useRef(false);
  useEffect(()=>{if(p.openResult){setError("");setPanel({kind:"result",...p.openResult});}},[p.openResult]);
  const images=p.snapshot.canvasImages??[], single=p.selected.length===1?p.selected[0]:undefined;
  const image=images.find(i=>i.id===panel?.id);
  function open(next:Panel|null){if(flight.current)return;setError("");setPanel(next);}
  const close=()=>open(null);
  const runs=p.snapshot.runs, records=p.snapshot.nodeRuns??[];
  const selectedAsset=single&&p.snapshot.assets.find(a=>a.id===single.current.assetId);
  const selectedReceipt=selectedAsset&&resultModelReceipt(selectedAsset,resultRecord(selectedAsset,records));
  const related=(id:string)=>runs.filter(r=>r.canvasAction?.contentId===id).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  const activeEdit=(id:string)=>unresolvedEdit(id,runs,records);
  function edit(view:CanvasImageView,base=view.current){
    setRecipe(undefined);p.closeAdd();const active=activeEdit(view.id);
    open(active?{kind:"result",id:view.id,runId:active.id}:{kind:"edit",id:view.id,assetId:base.assetId});
  }
  async function execute(action:()=>Promise<void>) {
    if(flight.current)return;
    flight.current=true;setSaving(true);setError("");
    try{await action();}catch(e){setError((e as Error).message);}finally{flight.current=false;setSaving(false);}
  }
  async function use(view:CanvasImageView,assetId:string) {
    await execute(async()=>{
      await p.submit({kind:"select",contentId:view.id,assetId,expectedCurrentAssetId:view.current.assetId},p.snapshot.task.revision);
      setUndo({id:view.id,before:view.current.assetId,after:assetId});
      setPanel(null);setNotice(tr("已选用图片。可在版本中查看原图。"));
    });
  }
  const togglePicker=(id:string)=>{setError("");setRecipe(id);};
  const recent=single&&related(single.id)[0];
  const base=image && panel && "assetId" in panel ? previewVersion(image,panel.assetId):undefined;
  const prompt=base && candidatePrompt(base,records);
  const run=panel?.kind==="result"?runs.find(r=>r.id===panel.runId):undefined;
  const general=p.addOpen||Boolean(recipe);
  return <>
    <div className="content-toolbar" aria-label={tr("图片操作")}>
      <div className="canvas-heading">
        <div className="canvas-heading-title"><strong>{single?single.label:p.selected.length?tr("已选择 {count} 张图片",{count:p.selected.length}):tr("工作流画布")}</strong>{single?<span>{tr('当前使用 V{version}',{version:single.current.version})}</span>:!p.selected.length&&<span>{tr("{count} 个节点",{count:p.nodeCount})}</span>}</div>
        <div className="canvas-view-actions">
          <button aria-pressed={p.multiple} aria-label={tr("多选")} title={tr("多选")} onClick={p.toggleMultiple}><Images size={14}/><span>{tr("多选")}</span></button>
          {!!p.selected.length&&<button onClick={()=>{p.clear();setNotice("");}} aria-label={tr("取消选择")}><X size={15}/></button>}
        </div>
        {p.controls}
      </div>
      {!!p.snapshot.canvasRelationships?.some(line=>line.kind==='source')&&<p className="canvas-relationship-legend">{tr('实线表示执行关系；虚线表示素材来源。来源线只读，可在节点设置中修改输入。')}</p>}
      <div className="action-strip result-download-actions"><button data-download="canvas-all" disabled={p.downloads.busy||!p.resultCount} title={tr('下载当前选用的成果，不含原始素材、旧版本和未选用候选。')} onClick={()=>void p.downloads.zip({scope:'all'})}><Download/>{tr('下载全部成果 ({count})',{count:p.resultCount})}</button><small>{p.downloads.busy?tr('正在准备下载…'):tr('当前选用版本 · 本地打包')}</small></div>
      {single&&<div className="action-strip">
        <button data-download="canvas-current" disabled={p.downloads.busy||!selectedAsset} onClick={()=>{if(selectedAsset)void p.downloads.single(selectedAsset);}}><Download/>{tr('下载当前图片')}</button>
        <button onClick={()=>open({kind:"replace",id:single.id})}><Replace/>{tr("替换图片")}</button>
        <button onClick={()=>edit(single)}><Sparkles/>{tr("AI 修改")}</button><button onClick={()=>togglePicker("layout")}><Type/>{tr("添加文字")}</button>
        <button onClick={()=>open({kind:"history",id:single.id})}><History/>{tr("查看版本")}{single.candidateCount>0?tr(" · {count} 个候选",{count:single.candidateCount}):""}</button>
        <button onClick={()=>open({kind:"sources",id:single.id,assetId:single.current.assetId})}><GitBranch/>{tr("查看来源")}</button>
        {single.pendingNodeIds.length>0&&<button onClick={()=>open({kind:"scope",id:single.id})}><RefreshCw/>{tr("更新后续结果 ({count})",{count:single.pendingNodeIds.length})}</button>}
        {undo?.id===single.id && undo.after===single.current.assetId&&<button disabled={saving} onClick={()=>void use(single,undo.before)}><Undo2/>{tr("撤销上次选用")}</button>}
        {recent&&<button onClick={()=>open({kind:"result",id:single.id,runId:recent.id})}>{recent.canvasAction?.kind==="edit"?tr("查看修改进度"):tr("查看更新进度")}</button>}
      </div>}
      {p.selected.length>1&&<div className="action-strip"><button data-download="canvas-selected" disabled={p.downloads.busy} onClick={()=>void p.downloads.zip({scope:'selected',items:canvasDownloadItems(p.selected)})}><Download/>{tr('下载所选 ({count})',{count:p.selected.length})}</button><button onClick={()=>togglePicker("fusion")}><Layers/>{tr("融合生成")}</button><button onClick={()=>togglePicker("grid")}><Images/>{tr("拼成一张")}</button></div>}
      {!panel&&(notice||error)&&<p role={error?"alert":"status"}>{tr(error||notice)} <button onClick={()=>{setError("");setNotice("");}} aria-label={tr("关闭提示")}><X size={12}/></button></p>}
    </div>
    {single&&<aside className="creative-inspector" aria-label={tr('选中作品信息')}>
      <h3>{single.label}</h3><span className="current-version">{tr('当前使用 V{version}',{version:single.current.version})}</span>
      {single.candidateCount>0&&<p>{tr('{count} 个候选尚未选用',{count:single.candidateCount})}</p>}
      {selectedReceipt?.submission==='sent'&&<p>{selectedReceipt.referenceCount?tr('本版本请求携带 {count} 张参考图',{count:selectedReceipt.referenceCount}):tr('本版本请求未携带参考图')}</p>}
      <button onClick={()=>open({kind:'sources',id:single.id,assetId:single.current.assetId})}>{tr('查看来源与关系')}</button>
      <button onClick={()=>open({kind:'history',id:single.id})}>{tr('查看版本')}</button>
      {p.addAfter&&<button onClick={()=>p.addAfter!(single)}><ImagePlus size={14}/>{tr('在作品后添加一步')}</button>}
      {!!single.pendingNodeIds.length&&<><p className="creation-stale">{tr('{count} 项相关结果仍使用旧输入',{count:single.pendingNodeIds.length})}</p><button onClick={()=>open({kind:'scope',id:single.id})}>{tr('选择更新范围')}</button></>}
      <p>{tr('单击选择图片；放大查看版本。多选可下载或继续创作。')}</p>
    </aside>}
    {general&&<OperationPicker key={recipe??(p.downstream?"after:"+p.downstream.nodeId:"catalog")} {...p} selected={p.addOpen?(p.operationSelected??p.selected):p.selected} initial={recipe} close={()=>{setRecipe(undefined);p.closeAdd();}} edit={edit} onAdded={(id,started)=>{setRecipe(undefined);p.closeAdd();p.onAdded(id,started);}}/>}
    {panel&&image&&<Modal title={panel.kind==="sources"?tr("图片来源"):panel.kind==="replace"?tr("替换图片"):panel.kind==="edit"?tr("AI 修改"):panel.kind==="compare"?tr("选择要使用的图片"):panel.kind==="scope"?tr("更新后续结果"):panel.kind==="result"?tr("处理结果"):tr("{name} · 图片版本",{name:image.label})} close={close} wide className="canvas-action-modal">
      {panel.kind==="sources"&&<><ResultSources key={panel.assetId} assetId={panel.assetId} snapshot={p.snapshot}/><section className="read-only-relations"><h3>{tr('后续关联操作')}</h3><p>{tr('这里只读展示当前关联；实际使用的素材以上方版本记录为准。查看不会运行或修改流程。')}</p><ul>{p.snapshot.task.graph.edges.filter(e=>e.sourceNodeID===image.nodeId).map((e,i)=><li key={i}>{p.snapshot.task.graph.nodes.find(n=>n.id===e.targetNodeID)?.data.label??e.targetNodeID}</li>)}</ul></section><footer><button type="button" onClick={close}>{tr("返回画布")}</button></footer></>}
      {panel.kind==="replace"&&<Replacement key={image.id} image={image} images={images} assets={p.snapshot.assets} upload={p.upload} busy={saving} close={close} use={id=>void use(image,id)}/>}
      {panel.kind==="history"&&<HistoryPanel key={image.id} image={image} assets={p.snapshot.assets} busy={saving} close={close} use={id=>void use(image,id)} compare={id=>open({kind:"compare",id:image.id,assetId:id})} sources={assetId=>open({kind:"sources",id:image.id,assetId})} edit={v=>edit(image,v)}/>}
      {panel.kind==="compare"&&base&&<><div className="action-body"><p>{tr("当前使用 V{version}。对比图片后，选择是否切换。",{version:image.current.version})}</p><div className="compare-images"><Preview title={tr("当前图片")} version={image.current} assets={p.snapshot.assets}/><Preview title={base.candidate?tr("修改候选"):tr("所选版本")} version={base} assets={p.snapshot.assets}/></div>
        {base.baseAssetId&&<p>{tr("修改底图 · {name}",{name:versionName(image,base.baseAssetId,p.snapshot.assets)})}</p>}
        {prompt&&<p>{tr("本次修改要求 · {text}",{text:prompt})}</p>}
        <p className="action-note">{tr("选用后可单独确认相关结果的更新范围。")}</p></div>
        <footer><button disabled={saving} onClick={()=>edit(image,base)}>{tr("继续调整")}</button><button disabled={saving} onClick={close}>{base.candidate?tr("保留为候选"):tr("返回画布")}</button><button className="primary" disabled={saving||base.assetId===image.current.assetId} onClick={()=>void use(image,base.assetId)}>{tr("使用这个版本")}</button></footer></>}
      {panel.kind==="edit"&&base&&<EditPanel key={base.assetId} image={image} base={base} definition={p.definitions.find(d=>d.type==="image.edit")} assets={p.snapshot.assets} busy={saving} close={close} start={(prompt,size)=>void execute(async()=>{
        if(activeEdit(image.id))throw new Error(tr("已有修改请求正在处理或待核实，请查看进度。"));
        const receipt=await p.submit({kind:"edit",contentId:image.id,baseAssetId:base.assetId,prompt,...(size?{size}:{})},p.snapshot.task.revision);
        if(receipt.run)setPanel({kind:"result",id:image.id,runId:receipt.run.id});
      })}/>}
      {panel.kind==="scope"&&<Scope key={image.id} image={image} snapshot={p.snapshot} busy={saving} close={close} start={(plan,nodeIds)=>void execute(async()=>{
        const receipt=await p.submit({kind:"update",contentId:image.id,scopeHash:plan.scopeHash,modelSelectionToken:plan.modelSelection?.token,nodeIds},p.snapshot.task.revision);
        if(receipt.run)setPanel({kind:"result",id:image.id,runId:receipt.run.id});
      })}/>}
      {panel.kind==="result"&&(run?<Result run={run} snapshot={p.snapshot} image={image} busy={saving} close={close} showRun={()=>{close();p.showRun(run.id);}} compare={id=>open({kind:"compare",id:image.id,assetId:id})} edit={v=>edit(image,v)} retry={ids=>void execute(async()=>{
        const result=await p.submit({kind:"retry",runId:run.id,nodeIds:ids},p.snapshot.task.revision);
        if(result.run)setPanel({kind:"result",id:image.id,runId:result.run.id});
      })}/>:<p role="status" className="action-empty">{tr("正在同步处理记录…")}</p>)}
      {error&&<p className="action-error" role="alert">{tr(error)}</p>}
    </Modal>}
  </>;
}
function versionName(image:CanvasImageView,assetId:string,assets:Asset[]) {
  const version=previewVersion(image,assetId);
  return version?"V"+version.version:assets.find(a=>a.id===assetId)?.filename??assetId;
}
function Preview({title,version,assets}:{title:string;version:CanvasImageVersion;assets:Asset[]}) {
  useLocale();
  const asset=assets.find(a=>a.id===version.assetId);
  return <figure className="image-preview"><figcaption><strong>{title} · V{version.version}</strong><small title={asset?.filename}>{tr(originLabels[version.origin])}{version.origin==="upload" && asset?" · "+asset.filename:version.candidate?tr(" · 尚未选用"):""}</small></figcaption><img src={fileUrl({id:version.assetId})} alt={title}/></figure>;
}
function Replacement({image,images,assets,upload,busy,close,use}:{
  image:CanvasImageView;images:CanvasImageView[];assets:Asset[];upload(file:File):Promise<Asset|undefined>;busy:boolean;close():void;use(id:string):void;
}) {
  useLocale();
  const [chosen,setChosen]=useState(""),[query,setQuery]=useState(""),[uploading,setUploading]=useState(false),[error,setError]=useState("");
  const input=useRef<HTMLInputElement>(null);
  async function receive(file?:File) {
    if(!file||uploading)return;
    if(!file.type.startsWith("image/")){setError(tr("请选择图片文件。"));return;}
    setUploading(true);setError("");
    try{const asset=await upload(file);if(asset)setChosen(asset.id);}catch(e){setError((e as Error).message);}finally{setUploading(false);}
  }
  const asset=assets.find(a=>a.id===chosen), available=assets.filter(a=>a.mimeType.startsWith("image/")&&assetChoiceLabel(a,assets).toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const matching=images.flatMap(view=>view.versions.filter(v=>v.assetId===chosen));
  const source=matching.find(v=>v.origin==="edit" && v.baseAssetId)??image.versions.find(v=>v.assetId===chosen)??matching[0];
  return <><div className="action-body"><p>{tr("{name} · 当前使用 V{version}。选择项目图片，或上传后预览。",{name:image.label,version:image.current.version})}</p><div className="replace-grid"><section>
    <div className="action-heading"><h3>{tr("项目素材")}</h3><button disabled={uploading||busy} onClick={()=>input.current?.click()}><Upload size={14}/>{uploading?tr("上传中…"):tr("上传图片")}</button></div>
    <input hidden type="file" accept="image/*" ref={input} onChange={e=>{void receive(e.target.files?.[0]);e.target.value="";}}/>
    <input aria-label={tr("搜索图片名称")} placeholder={tr("搜索图片名称")} value={query} onChange={e=>setQuery(e.target.value)}/>
    <div className="replace-options" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();void receive(e.dataTransfer.files[0]);}}>
    {available.map(a=><button key={a.id} aria-pressed={a.id===chosen} onClick={()=>setChosen(a.id)}><img src={fileUrl(a)} alt=""/><span>{assetChoiceLabel(a,assets)}</span>{a.id===chosen&&<Check size={14}/>}</button>)}
    {!available.length&&<p>{tr("暂无匹配图片，可上传或更换关键词。")}</p>}</div></section>
    <aside><h3>{tr("即将使用")}</h3>{asset?<><img className="replacement-preview" src={fileUrl(asset)} alt={tr("替换预览")}/><strong>{asset.filename}</strong><small>{asset.mimeType} · {source?tr(originLabels[source.origin]):asset.kind==="source"?tr("上传图片"):asset.kind==="generated"?tr("生成图片"):asset.kind==="extracted"?tr("文档提取"):tr("本地排版")}</small></>:<div className="preview-empty"><ImagePlus size={28}/>{tr("选择图片后预览")}</div>}
    <p>{tr("只替换「{name}」的这个图片位置，直接使用文件，模型调用 0 次。",{name:image.label})}</p></aside></div></div>
    {error&&<p role="alert" className="action-error">{tr(error)}</p>}
    <footer><button disabled={busy} onClick={close}>{tr("取消")}</button><button className="primary" disabled={busy||uploading||!asset||chosen===image.current.assetId} onClick={()=>use(chosen)}>{tr("使用这张图片")}</button></footer></>;
}
function HistoryPanel({image,assets,busy,close,use,compare,edit,sources}:{image:CanvasImageView;assets:Asset[];busy:boolean;close():void;use(id:string):void;compare(id:string):void;edit(v:CanvasImageVersion):void;sources(id:string):void}) {
  useLocale();
  const [id,setId]=useState(image.current.assetId),view=previewVersion(image,id)??image.current;
  return <><div className="action-body"><p>{tr("当前使用 V{version}。点击版本可以预览，选用后才会改变画布。",{version:image.current.version})}</p><div className="history-grid"><Preview title={tr("正在查看")} version={view} assets={assets}/><section><h3>{tr("已保存的版本")}</h3>{[...image.versions].reverse().map(v=><button className="version-row" key={v.id} aria-pressed={v.id===view.id} onClick={()=>setId(v.assetId)}><strong>V{v.version}</strong><span>{tr(originLabels[v.origin])}</span><small>{v.assetId===image.current.assetId?tr("当前使用"):v.candidate?tr("候选"):tr("已保存")}</small></button>)}</section></div></div>
    <footer><button onClick={close}>{tr("返回")}</button><button onClick={()=>sources(view.assetId)}>{tr("查看此版本来源")}</button><button disabled={busy} onClick={()=>edit(view)}>{tr("以此版本继续调整")}</button>{view.candidate&&<button onClick={()=>compare(view.assetId)}>{tr("对比候选")}</button>}<button className="primary" disabled={busy||view.assetId===image.current.assetId} onClick={()=>use(view.assetId)}>{tr("使用 V{version}",{version:view.version})}</button></footer></>;
}
function EditPanel({image,base,assets,definition,busy,close,start}:{image:CanvasImageView;base:CanvasImageVersion;assets:Asset[];definition?:NodeDefinition;busy:boolean;close():void;start(prompt:string,size?:string):void}) {
  useLocale();
  const [prompt,setPrompt]=useState(""),[size,setSize]=useState(String(definition?.defaults.config?.size??""));
  const limits=definition&&imageConstraints(definition);
  const sizeError=limits?imageSizeError(size,limits):undefined;
  return <><div className="action-body"><p>{tr("本次底图已固定为「{name}」V{version}。",{name:image.label,version:base.version})}</p><div className="edit-grid"><Preview title={tr("修改底图")} version={base} assets={assets}/><section>
    <label>{tr("你希望怎么改？")}<textarea aria-label={tr("你希望怎么改？")} autoFocus rows={5} placeholder={tr("描述要保留的内容、希望改变的部分和效果")} value={prompt} onChange={e=>setPrompt(e.target.value)}/></label>
    {definition&&<label>{tr("输出尺寸")}<ConfigInput name="size" definition={definition} schema={normalizeSchema(definition.inputSchema).properties?.size??{type:"string"}} value={size} onChange={v=>setSize(String(v??""))}/></label>}
    {sizeError&&<p className="action-error">{sizeError}</p>}<p className="action-note">{tr("将调用图像模型 1 次，生成 1 张候选。当前使用 V{version}。",{version:image.current.version})}</p></section></div></div>
    <footer><button disabled={busy} onClick={close}>{tr("取消")}</button><button className="primary" disabled={busy||!prompt.trim()||!!sizeError} onClick={()=>start(prompt.trim(),size||undefined)}>{busy?tr("正在提交…"):tr("生成修改版")}</button></footer></>;
}
function Scope({image,snapshot,busy,close,start}:{image:CanvasImageView;snapshot:Snapshot;busy:boolean;close():void;start(plan:CanvasUpdatePlan,ids:string[]):void}) {
  useLocale();
  const [plan,setPlan]=useState<CanvasUpdatePlan>(),[ids,setIds]=useState<string[]>([]),[error,setError]=useState(""),[reload,setReload]=useState(0);
  useEffect(()=>{let active=true;setPlan(undefined);setError("");
    api.canvasPlan(snapshot.task.id,image.id).then(({plan:p})=>{if(active){setPlan(p);setIds(p.items.reduce<string[]>((acc,item)=>changeScope(p.items,acc,item.nodeId,true),[]));}}).catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[image.id,image.current.assetId,snapshot.task.id,reload]);
  const checked=plan?.items.filter(item=>ids.includes(item.nodeId))??[];
  return <><div className="action-body"><p>{image.label} · {plan?tr("本次固定使用 V{version}",{version:plan.source.version}):tr("正在读取更新范围…")}</p>
    {error&&<p role="alert">{tr(error)}</p>}{plan?.blockedReason&&<p role="alert">{tr(plan.blockedReason)}</p>}
    {plan?.items.map(item=><label className="scope-row" key={item.nodeId}><input type="checkbox" checked={ids.includes(item.nodeId)} disabled={!!item.blockedReason||busy} onChange={e=>setIds(old=>changeScope(plan.items,old,item.nodeId,e.target.checked))}/><span><strong>{item.label}</strong><small>{item.blockedReason?tr(item.blockedReason):item.dependencies.length?tr("依赖：{names}",{names:item.dependencies.map(id=>plan.items.find(i=>i.nodeId===id)?.label??id).join(getLocale()==="en"?", ":"、")}):tr("可直接更新")}</small></span><em>{item.modelCalls?"AI ×"+item.modelCalls:tr("本地 ×")+item.localTasks}</em></label>)}
    {plan&&!plan.items.length&&<p>{tr("当前没有需要更新的后续结果。")}</p>}
    <p className="action-note">{tr("所选 {count} 项 · 模型调用 {calls} 次 · 本地处理 {tasks} 次",{count:checked.length,calls:checked.reduce((n,i)=>n+i.modelCalls,0),tasks:checked.reduce((n,i)=>n+i.localTasks,0)})}</p>
    {!!plan?.modelSelection?.profiles.length&&<details><summary>{tr('本次更新使用的模型')}</summary>{plan.modelSelection.profiles.filter(p=>p.id).map(p=><p key={p.purpose}>{tr(p.purpose==='main'?'对话与规划':p.purpose==='vision'?'看图与审阅':p.purpose==='imageGenerate'?'图片生成':'图片修改')} · {p.label} · {p.model}</p>)}<small>{tr('提交前会核对模型选择；设置变化时需重新读取范围。')}</small></details>}
    <button disabled={busy} onClick={()=>setReload(n=>n+1)}>{tr("重新读取范围")}</button></div>
    <footer><button onClick={close} disabled={busy}>{tr("暂不更新")}</button><button className="primary" disabled={busy||!checked.length||!!plan?.blockedReason||plan?.source.assetId!==image.current.assetId} onClick={()=>plan&&start(plan,ids)}>{tr("更新 {count} 项结果",{count:checked.length})}</button></footer></>;
}
function Result({run,snapshot,image,busy,close,compare,edit,retry,showRun}:{run:Run;snapshot:Snapshot;image:CanvasImageView;busy:boolean;close():void;compare(id:string):void;edit(v:CanvasImageVersion):void;retry(ids:string[]):void;showRun():void}) {
  useLocale();
  const action=run.canvasAction!,isEdit=action.kind==="edit",source=action.sourceSelections[image.id];
  const candidate=image.versions.find(v=>v.producerNodeId&&(run.targetNodeIds??[run.nodeId]).includes(v.producerNodeId));
  const rows=snapshot.nodeRuns.filter(r=>r.runId===run.id);
  const retryIds=retryableRows(run,snapshot.runs,snapshot.nodeRuns);
  const base=action.baseAssetId?previewVersion(image,action.baseAssetId):undefined;
  return <><div className="action-body"><div className="action-heading"><h3>{isEdit?tr("生成修改候选"):tr("更新后续结果")}</h3><span className="action-badge" role="status">{tr(runStateLabels[run.status])}</span></div>
    {source&&<p>{tr("本批固定使用 {name} · {version}。画布当前使用 V{current}。",{name:image.label,version:versionName(image,source.assetId,snapshot.assets),current:image.current.version})}</p>}
    {(run.targetNodeIds??[]).map(id=>{const row=rows.find(r=>r.nodeId===id);return <div className="result-row" key={id}><strong>{snapshot.task.graph.nodes.find(n=>n.id===id)?.data.label??id}</strong><span>{row?tr(runStateLabels[row.status]):["failed","unknown","interrupted","succeeded"].includes(run.status)?tr("无执行记录"):tr("等待执行")}</span>{row?.error&&<small>{friendlyRunError(row.error,row.status)}</small>}</div>;})}
    {run.error&&<p role="alert">{friendlyRunError(run.error,run.status)}</p>}
    {run.status==="unknown"||rows.some(r=>r.status==="unknown")?<p className="action-note">{tr("请求结果待核实。请打开运行记录检查原请求。")}</p>:isEdit&&run.status==="succeeded"&&!candidate?<p role="status">{tr("正在同步修改候选，请稍后查看版本记录。")}</p>:retryIds.length>0?<p className="action-note">{tr("重试复用本批已保存的成功输出，只提交以下明确失败的结果。")}</p>:null}
    {candidate&&<Preview title={tr("修改版")} version={candidate} assets={snapshot.assets}/>}
    <button onClick={showRun}>{tr("查看运行记录")}</button></div><footer><button disabled={busy} onClick={close}>{tr("返回画布")}</button>
    {candidate&&<button className="primary" onClick={()=>compare(candidate.assetId)}>{tr("对比与选用")}</button>}
    {isEdit&&base&&run.status==="failed"&&!rows.some(r=>r.status==="unknown"||r.status==="running")&&<button onClick={()=>edit(base)}>{tr("调整要求后再生成")}</button>}
    {retryIds.length>0&&<button className="primary" disabled={busy} onClick={()=>retry(retryIds)}>{tr("重试失败项 ({count})",{count:retryIds.length})}</button>}</footer></>;
}

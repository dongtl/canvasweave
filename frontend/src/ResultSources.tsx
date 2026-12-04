import { t as tr, localizedRecord } from './i18n';
import { useLocale } from './i18n-react';
import {useEffect,useState} from 'react';
import {FileText,Image as ImageIcon,ArrowLeft} from 'lucide-react';
import type {ActivityDetail,ActivitySource,Asset} from './generated/contracts';
import {api,fileUrl,type Snapshot} from './api';
import {imageRunPrompt} from './run-prompt';
import {isTextOnlyResult,resultActivityId,resultRecord,resultSources,resultModelReceipt} from './result-sources';
import {receiptSummary} from './model-settings';

const labels:Record<ActivitySource['role'],string>=localizedRecord({image_input:'已作为图片输入',text_input:'文字处理来源',read:'已读取',unknown:'使用情况待核实',uploaded:'已上传'});
const versionLabel=(version:number|string)=>typeof version==='number'?tr("文件版本 V{version}",{version:version}):tr("原始版本");

export function ResultSources({assetId,snapshot}:{assetId:string;snapshot:Snapshot}){
  useLocale();
  const asset=snapshot.assets.find(item=>item.id===assetId);
  const record=asset&&resultRecord(asset,snapshot.nodeRuns??[]);
  const activityId=resultActivityId(record,snapshot.runs);
  const [detail,setDetail]=useState<ActivityDetail>(),[loading,setLoading]=useState(false),[error,setError]=useState(''),[reload,setReload]=useState(0);
  const [preview,setPreview]=useState<string>(),[failed,setFailed]=useState<Set<string>>(()=>new Set());
  const taskId=snapshot.task.id;
  const direct=asset?.kind==='source'||asset?.kind==='extracted';
  useEffect(()=>{
    let current=true;setDetail(undefined);setError('');setLoading(false);
    if(!activityId||direct)return;
    setLoading(true);
    api.activity(taskId,activityId).then(value=>{if(current)setDetail(value);}).catch(e=>{if(current)setError((e as Error).message);}).finally(()=>{if(current)setLoading(false);});
    return()=>{current=false;};
  },[taskId,assetId,activityId,direct,reload]);
  const sources=detail&&resultSources(detail,assetId);
  const entries=[...(sources?.used??[]),...(sources?.read??[])];
  const shown=entries.find(source=>source.assetId===preview);
  const documentOf=(file:Asset|undefined)=>file?.sourceId?snapshot.assets.find(item=>item.id===file.sourceId):undefined;
  const markFailed=(id:string)=>setFailed(previous=>new Set([...previous,id]));
  function sourceCard(source:ActivitySource,index:number){
    const file=snapshot.assets.find(item=>item.id===source.assetId),document=documentOf(file),page=source.page??file?.page;
    const origin=document?.filename??(file?.kind==='source'?file.filename:undefined);
    return <article className="result-source-card" key={source.id??`${source.role}:${source.assetId}:${index}`}>
      {source.mimeType.startsWith('image/')?<button type="button" className="result-source-thumbnail" aria-label={tr("预览参考图：{name}",{name:source.filename})} onClick={()=>setPreview(source.assetId)}>
        {failed.has(source.assetId)?<span><ImageIcon size={24}/>{tr("图片当前不可读")}</span>:<img src={fileUrl({id:source.assetId})} alt="" onError={()=>markFailed(source.assetId)}/>}
      </button>:<div className="result-source-file"><FileText size={26}/></div>}
      <div className="result-source-description"><span className={`source-role ${source.role}`}>{labels[source.role]}</span><strong>{source.filename}</strong>
        {origin&&(origin!==source.filename||page)&&<span>{origin}{page?tr(" · 第 {index} 页",{index:page}):''}</span>}{!origin&&page&&<span>{tr("第 {index} 页 · 来源文件当前不可用",{index:page})}</span>}
        <small>{versionLabel(source.version)}</small><p>{tr(source.evidence)}</p>
        <details><summary>{tr("查看版本标识")}</summary><code>{source.version}</code></details>
      </div>
    </article>;
  }
  if(!asset)return <div className="action-body"><p role="status">{tr("该版本文件当前不可用，不能还原它的来源。")}</p></div>;
  const origin=documentOf(asset),prompt=record&&imageRunPrompt(record),receipt=resultModelReceipt(asset,record),model=receiptSummary(receipt);
  if(shown)return <section className="action-body result-source-preview" aria-label={tr("参考图预览")}><button autoFocus type="button" onClick={()=>setPreview(undefined)}><ArrowLeft size={14}/>{tr("返回来源列表")}</button><h3>{shown.filename}</h3>{failed.has(shown.assetId)?<p role="status">{tr("该参考图片当前不可读，来源记录仍保留。")}</p>:<img src={fileUrl({id:shown.assetId})} alt={tr("参考图预览：{name}",{name:shown.filename})} onError={()=>markFailed(shown.assetId)}/>}</section>;
  return <div className="action-body result-sources">
    <section className="result-source-target" aria-label={tr("正在核对的结果")}><img src={fileUrl(asset)} alt={asset.filename}/><div><strong>{asset.filename}</strong><small>{asset.version!=null?tr("文件版本 V{version}",{version:asset.version}):tr("原始文件")}</small><p>{tr("来源固定对应这张图片，不随当前节点设置改变。")}</p></div></section>
    {direct?<section className="result-source-origin">
      <h3>{tr("原始来源")}</h3><p>{asset.kind==='source'?tr("这是一张直接上传的原始图片。"):tr("这张图片从上传资料中提取，未经过模型生成。")}</p>
      {origin?<a href={fileUrl(origin)} download={origin.filename}>{origin.filename}{asset.page?tr(" · 第 {index} 页",{index:asset.page}):''}</a>:asset.kind==='extracted'?<p>{asset.page?tr("来源文件当前不可用，记录页码为第 {index} 页。",{index:asset.page}):tr("来源文件当前不可用。")}</p>:null}
    </section>:<>
      {loading&&<p role="status">{tr("正在读取这张图片的来源…")}</p>}
      {error&&<div role="alert"><p>{tr(error)}</p><button type="button" onClick={()=>setReload(value=>value+1)}>{tr("重新读取")}</button></div>}
      {!loading&&!error&&(!activityId||detail&&!sources)&&<p role="status">{tr("这张图片的来源记录不完整，无法确认当时使用了哪些素材。")}</p>}
      {sources&&<>
        <section aria-label={tr("这张图片的输入来源")}><h3>{tr("这张图片的输入来源 · {count} 项",{count:sources.used.length})}</h3>
          {sources.used.length?sources.used.map(sourceCard):<p>{isTextOnlyResult(asset,record)?tr("本次为文生图，没有参考图片输入。"):tr("未取得可核实的输入来源记录，不能据此判断是否使用过材料。")}</p>}
        </section>
        {sources.read.length>0&&<details className="result-source-read"><summary>{tr("本次任务另外读取的资料 · {count} 项",{count:sources.read.length})}</summary><p>{tr("这些资料有读取记录，尚无记录证明用于这张图片。读取不代表已经采用。")}</p>{sources.read.map(sourceCard)}</details>}
      </>}
    </>}
    {model&&receipt&&<section className="result-model-receipt"><h3>{tr('本次模型调用')}</h3><p>{tr('请求模型')}：<code>{model.requested}</code></p><p>{tr('响应报告模型')}：<code>{model.reported??tr('未报告，无法核实实际型号')}</code></p>{receipt.providerRequestId&&<p>{tr('供应商请求编号')}：<code>{receipt.providerRequestId}</code></p>}<p>{tr('图片输入数量')}：{model.references} · {tr(model.submission==='sent'?'请求已发送':model.submission==='unknown'?'调用结果待核实':'未提交模型')}</p><p>{tr(model.boundary==='gateway_request'?'记录证明图片已发送给网关，网关之后的路由需查看网关日志。':'记录对应发往供应商的请求，不证明模型采用了图片中的每个细节。')}</p><details><summary>{tr('查看输入图片指纹（按发送顺序）')}</summary>{receipt.referenceHashes.map((hash,i)=><p key={i}><code>{i+1}. {hash}</code></p>)}</details><details className="result-source-prompt"><summary>{tr('原始要求与实际提示词')}</summary><h4>{tr('用户输入提示词')}</h4><pre>{receipt.userPrompt}</pre><h4>{tr('实际发送提示词（含适配约束）')}</h4><pre>{receipt.effectivePrompt}</pre></details></section>}
    {!receipt&&prompt!==undefined&&<details className="result-source-prompt"><summary>{tr("本次提示词")}</summary><p>{tr("执行时保存的实际输入；不代表文案的逐条出处已经核验。")}</p><pre>{prompt}</pre></details>}
    {!direct&&<p className="action-note">{tr("已传入参考图不代表像素级复制，也不能证明生成内容真实；需结合实际结果对照。")}</p>}
  </div>;
}

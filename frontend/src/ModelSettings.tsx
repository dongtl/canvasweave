import {useEffect,useReducer,useRef,useState} from 'react';
import {t as tr,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import {Modal} from './dialogs';
import {api,ApiError} from './api';
import type {ModelCheck,ModelCheckRequest,ModelPurpose} from './generated/contracts';
import {checkBudget,checkIdentity,initialModelState,modelChoices,modelPurposes,modelReducer,purposeLabels,sameBindings,selectionErrors} from './model-settings';
import {ModelConnection} from './ModelConnection';
import {connectionBindings,type ModelConnectionResult} from './model-connection';
import './ModelSettings.css';
const hints:Record<ModelPurpose,string>={main:'理解要求、规划步骤并调用工具',vision:'读取图片内容和核对结果；可独立于对话模型',imageGenerate:'从文字或参考图片生成新图片',imageEdit:'根据选中的图片和要求生成修改候选'};
const capLabels:Record<ModelCheckRequest['capability'],string>={tools:'工具调用',vision:'图片理解',generate:'图片生成',references:'参考图输入',edit:'图片修改'};
const roleForCap:Record<ModelCheckRequest['capability'],ModelPurpose>={tools:'main',vision:'vision',generate:'imageGenerate',references:'imageGenerate',edit:'imageEdit'};
const statuses:Record<ModelCheck['status'],string>={running:'测试进行中',succeeded:'检查通过',failed:'检查未通过',unknown:'调用结果待核实'};
export function ModelSettings({close,onSaved,onConnected}:{close():void;onSaved?():void|Promise<void>;onConnected?():void}){
 useLocale();
 const [state,dispatch]=useReducer(modelReducer,initialModelState),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [profileId,setProfileId]=useState(''),[capability,setCapability]=useState<ModelCheckRequest['capability']>('tools');
 const [confirm,setConfirm]=useState(false),[leave,setLeave]=useState(false),[checks,setChecks]=useState<ModelCheck[]>([]);
 const [connecting,setConnecting]=useState(false);
 const seq=useRef(0),alive=useRef(true),flight=useRef(false);
 async function reload(){const n=++seq.current;dispatch({type:'load',seq:n});setError('');
  try{const value=await api.modelSettings();if(alive.current&&seq.current===n){dispatch({type:'loaded',seq:n,value});setChecks(value.checks);}}
  catch(e){if(alive.current&&seq.current===n){dispatch({type:'failed',seq:n});setError((e as Error).message);}}
 }
 useEffect(()=>{alive.current=true;void reload();return()=>{alive.current=false;};},[]);
 const base=state.base,draft=state.draft,dirty=!!base&&!sameBindings(draft,base.bindings),errors=base&&draft?selectionErrors(draft,base.catalog):{};
 const profile=base?.catalog.profiles.find(p=>p.id===profileId),budget=checkBudget(capability,true);
 const canCheck=!!profile&&modelChoices([profile],roleForCap[capability]).length>0&&(capability!=='references'||profile.capabilities.references==='supported');
 const requestClose=()=>{if(busy)return;if(dirty)setLeave(true);else close();};
 async function applyConnection(result:ModelConnectionResult){
  if(!base||!draft||state.conflict)throw new Error(tr('请先对照最新模型选择，再应用新连接。'));
  const sent=connectionBindings(draft,result);
  for(const purpose of modelPurposes)dispatch({type:'change',purpose,value:sent[purpose]});
  try{
   const latest=await api.modelSettings();
   if(latest.version!==base.version)throw new Error(tr('请先对照最新模型选择，再应用新连接。'));
   const value=await api.saveModelSettings(base.version,sent,latest.catalog.revision);
   dispatch({type:'saved',sent,value});setConnecting(false);setNotice('已保存。新任务使用此选择，已有运行保留原模型。');
   await onSaved?.();onConnected?.();
  }catch(e){await reload();throw e;}
 }
 async function save(){if(!base||!draft||flight.current)return;const sent={...draft};flight.current=true;setBusy(true);setError('');setNotice('');
  try{const value=await api.saveModelSettings(base.version,sent,base.catalog.revision);if(alive.current){dispatch({type:'saved',sent,value});await onSaved?.();onConnected?.();setNotice('已保存。新任务使用此选择，已有运行保留原模型。');}}
  catch(e){if(alive.current){setError((e as Error).message);if(e instanceof ApiError&&(e.code==='MODEL_SETTINGS_CONFLICT'||e.code==='MODEL_CATALOG_CHANGED'))await reload();}}
  finally{flight.current=false;if(alive.current)setBusy(false);}
 }
 async function check(live:boolean){if(!base||!canCheck||flight.current)return;flight.current=true;setBusy(true);setConfirm(false);setError('');setNotice('');
  try{const result=await api.checkModel({requestId:crypto.randomUUID(),profileId,capability,live,maxCalls:checkBudget(capability,live),catalogRevision:base.catalog.revision});if(alive.current)setChecks(rows=>[result,...rows.filter(r=>r.id!==result.id)].slice(0,20));}
  catch(e){if(alive.current){setError((e as Error).message);setNotice('未自动重试。请刷新测试记录核实原请求，再决定是否重新测试。');}}
  finally{flight.current=false;if(alive.current)setBusy(false);}
 }
 function renderPurpose(purpose:ModelPurpose){
  if(!base||!draft)return null;
  let id=draft[purpose];if(id==='follow_main')id=draft.main;if(id==='follow_image_generate')id=draft.imageGenerate;
  const current=base.catalog.profiles.find(p=>p.id===id),choices=modelChoices(base.catalog.profiles,purpose);
  return <section className="model-purpose" key={purpose}><label htmlFor={'model-'+purpose}>{tr(purposeLabels[purpose])}</label><p>{tr(hints[purpose])}</p>
   <select id={'model-'+purpose} disabled={busy} value={draft[purpose]??''} onChange={e=>{dispatch({type:'change',purpose,value:e.target.value||null});setNotice('');}}>
    <option value="">{tr('暂不使用')}</option>
    {purpose==='vision'&&<option value="follow_main">{tr('跟随对话模型')}</option>}{purpose==='imageEdit'&&<option value="follow_image_generate">{tr('跟随图片生成模型')}</option>}
    {draft[purpose]&&!['follow_main','follow_image_generate'].includes(draft[purpose]!)&&!choices.some(p=>p.id===draft[purpose])&&<option value={draft[purpose]!} disabled>{draft[purpose]} · {tr('不可用')}</option>}
    {choices.map(p=><option value={p.id} key={p.id}>{p.label} · {p.provider}</option>)}
   </select>
   {errors[purpose]&&<small role="alert" className="model-error">{tr(errors[purpose]!)}</small>}
   {current&&<><code>{current.model}</code><small>{current.mode==='gateway'?tr('经模型网关'):tr('直接连接')} · {tr('配置声明支持，需测试确认')}</small>
    {Array.isArray(current.capabilities.supportedSizes)&&<small>{tr('支持尺寸')} · {(current.capabilities.supportedSizes as string[]).join(' / ')}</small>}
    {typeof current.capabilities.maxReferenceImages==='number'&&<small>{tr('最多参考图：{count} 张',{count:current.capabilities.maxReferenceImages})}</small>}
   </>}
  </section>;
 }
 return <Modal title={tr('模型设置')} close={requestClose} wide className="model-settings">
  <div className="model-settings-body">
   <p className="model-intro">{tr('为不同工作选择模型。上传、直接替换、排版与导出在本地完成。模型密钥由服务端管理。')}</p>
   {base&&<div className="connection-actions"><button onClick={()=>setConnecting(v=>!v)} disabled={busy}>{tr(connecting?'收起连接表单':'添加模型连接')}</button><small>{tr('可直接在页面接入模型；已有配置继续保留。')}</small></div>}
   {base&&connecting&&<ModelConnection onBusy={setBusy} apply={applyConnection} cancel={()=>setConnecting(false)}/>}
   {state.loading&&!base&&<p role="status">{tr('正在读取模型目录…')}</p>}
   {error&&<p role="alert" className="model-error">{translateSystemText(error)}</p>}{notice&&<p role="status" className="model-notice">{tr(notice)}</p>}
   {base&&draft&&<>
    <div className="model-purpose-grid">{(['main','imageGenerate'] as ModelPurpose[]).map(renderPurpose)}</div>
    <details className="model-advanced" open={!!errors.vision||!!errors.imageEdit||undefined}><summary>{tr('高级：独立配置看图与图片修改')}</summary><p>{tr('默认可跟随主要模型；需要不同供应商或型号时再单独选择。')}</p><div className="model-purpose-grid">{(['vision','imageEdit'] as ModelPurpose[]).map(renderPurpose)}</div></details>
    {state.conflict&&<section className="model-conflict" role="alert"><strong>{tr('设置已在其他位置更新，你的选择已保留。')}</strong>
     <p>{tr('请对照最新设置，再确认是否用当前选择保存。')}</p><ul>{modelPurposes.filter(p=>draft[p]!==base.bindings[p]).map(p=><li key={p}>{tr(purposeLabels[p])} · {tr('最新')}：{base.bindings[p]??tr('暂不使用')} → {tr('你的选择')}：{draft[p]??tr('暂不使用')}</li>)}</ul>
     <button onClick={()=>dispatch({type:'acknowledge'})}>{tr('已对照，保留我的选择')}</button></section>}
    <section className="model-tests"><h3>{tr('能力检查')}</h3><p>{tr('免费检查只验证本地配置。真实测试使用合成素材，可能产生供应商费用；不会自动运行。')}</p>
     <div className="model-test-fields"><label>{tr('测试档案')}<select aria-label={tr('测试档案')} value={profileId} disabled={busy} onChange={e=>{setProfileId(e.target.value);setConfirm(false);}}><option value="">{tr('请选择模型档案')}</option>{base.catalog.profiles.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
      <label>{tr('测试能力')}<select aria-label={tr('测试能力')} value={capability} disabled={busy} onChange={e=>{setCapability(e.target.value as typeof capability);setConfirm(false);}}>{Object.entries(capLabels).map(([key,label])=><option value={key} key={key}>{tr(label)}</option>)}</select></label></div>
     <div className="model-test-buttons"><button disabled={!canCheck||busy} onClick={()=>void check(false)}>{tr('检查配置 · 不调用模型')}</button><button disabled={!canCheck||busy} onClick={()=>setConfirm(true)}>{tr('真实调用测试…')}</button></div>
     {confirm&&<div className="model-confirm" role="alert"><p>{tr('将测试 {name} 的{capability}，最多发起 {count} 次模型调用，可能计费。',{name:profile?.label,capability:tr(capLabels[capability]),count:budget})}</p><small>{tr('次数为应用发出的调用数。网关或供应商内部执行情况以其账单和日志为准。')}</small><div><button onClick={()=>setConfirm(false)}>{tr('取消')}</button><button className="primary" onClick={()=>void check(true)} disabled={busy}>{tr('确认测试')}</button></div></div>}
     <p className="model-hint">{tr('单次测试通过不代表所有尺寸、参考数量和任务都能成功。')}</p>
     <details open={checks.length>0}><summary>{tr('最近测试记录')} · {checks.length}</summary><div className="model-checks">{checks.map(row=>{const tested=checkIdentity(row,base.catalog);return <article key={row.id}><strong>{tested.label} · {tr(capLabels[row.capability])}</strong><span>{tr(statuses[row.status])} · {row.live?tr('真实测试'):tr('配置检查')}</span><small>{new Date(row.createdAt).toLocaleString()} · {tr('已发起 {count} 次调用',{count:row.calls??'?'})}</small><code>{tested.model??tr('未保存型号信息')} · {tested.revision?.slice(0,12)??'?'}</code>{tested.stale&&<p>{tr('档案已更改，此记录仅适用于当时的模型与连接。')}</p>}{row.receipt?.providerRequestId&&<code>{tr('供应商请求编号')}：{row.receipt.providerRequestId}</code>}{row.code&&<code>{row.code}</code>}{row.status==='unknown'&&<p>{tr('请求可能已被接收，请先核实；系统不会自动重试。')}</p>}</article>;})}</div></details>
    </section>
    <details className="model-admin"><summary>{tr('管理员：连接与密钥配置')}</summary><p>{tr('在 Agent 实际加载的环境配置文件中设置 MODEL_PROFILES_FILE 和档案引用的密钥变量。默认文件为 agent/.env；PLATFORM_ENV_FILE 和 MODELS_ENV_FILE 可指定其他文件。重启 Agent 后刷新，浏览器只保存档案编号。')}</p><p>{tr('参考 docs/models.md 或 docs/models.en.md 的单密钥示例。')}</p>{base.catalog.managerUrl&&<a href={base.catalog.managerUrl} target="_blank" rel="noreferrer">{tr('打开模型网关管理页面')} ↗</a>}</details>
   </>}
   {leave&&<div className="model-confirm" role="alert"><p>{tr('还有未保存的模型选择。关闭后将丢弃这些选择。')}</p><button onClick={()=>setLeave(false)}>{tr('继续编辑')}</button><button onClick={close}>{tr('丢弃并关闭')}</button></div>}
  </div>
  <footer><span className="model-footer-state" role="status">{busy?tr('正在处理，请等待结果…'):dirty?tr('有未保存的选择'):tr('选择已与服务端同步')}</span><button disabled={busy||state.loading} onClick={()=>void reload()}>{tr('刷新目录与记录')}</button><button className="primary" disabled={!draft||!dirty||busy||state.loading||state.conflict||Object.keys(errors).length>0} onClick={()=>void save()}>{tr('保存模型选择')}</button></footer>
 </Modal>;
}

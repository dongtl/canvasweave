import {useRef,useState} from 'react';
import {Plug,LoaderCircle} from 'lucide-react';
import {t as tr,translateSystemText} from './i18n';
import {useLocale} from './i18n-react';
import {api} from './api';
import {connectionDraftErrors,connectionPayload,connectionProtocols,type ConnectionDraft,type ModelConnectionInput,type ModelConnectionResult} from './model-connection';
import './Creation.css';

const protocolLabels:Record<string,string>={chat_completions:'Chat Completions',responses:'Responses',openai_images:'OpenAI Images',ark_images:'Ark Images',gemini_generate_content:'Gemini Generate Content',gemini_interactions:'Gemini Interactions'};

export function ModelConnection({apply,cancel,onBusy}:{apply(result:ModelConnectionResult):Promise<void>;cancel():void;onBusy?(value:boolean):void}){
 useLocale();
 const [provider,setProvider]=useState<ModelConnectionInput['provider']>('openai_compatible'),[mode,setMode]=useState<'direct'|'gateway'>('direct');
 const [label,setLabel]=useState(''),[url,setUrl]=useState(''),[key,setKey]=useState(''),[chat,setChat]=useState(''),[image,setImage]=useState('');
 const [vision,setVision]=useState(false),[references,setReferences]=useState(false),[edit,setEdit]=useState(false),[limit,setLimit]=useState('');
 const [inputLimit,setInputLimit]=useState(''),[single,setSingle]=useState(false),[chatFlavor,setChatFlavor]=useState(''),[imageFlavor,setImageFlavor]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[created,setCreated]=useState<ModelConnectionResult>();
 const [guidance,setGuidance]=useState<{context:string;maximum:number|null}>();
 const requestId=useRef(crypto.randomUUID()),flight=useRef(false),attempted=useRef(false),submitted=useRef<ModelConnectionInput>();
 const draft:ConnectionDraft={provider,mode,label,url,key,chat,image,vision,references,edit,limit,inputLimit,single,chatFlavor,imageFlavor};
 const guidanceContext=JSON.stringify([provider,mode,image.trim(),imageFlavor]);
 const maximum=guidance?.context===guidanceContext?guidance.maximum??undefined:undefined;
 const errors=connectionDraftErrors(draft,maximum),hasErrors=Object.keys(errors).length>0,hasChat=!!chat.trim(),hasImage=!!image.trim();
 const chatOptions=connectionProtocols(provider,mode,'chat'),imageOptions=connectionProtocols(provider,mode,'image');
 const changed=()=>{
  if(created||attempted.current){setCreated(undefined);submitted.current=undefined;requestId.current=crypto.randomUUID();attempted.current=false;}
  setError('');
 };
 function changeMode(next:ConnectionDraft['mode']){
  changed();setMode(next);
  if(chatFlavor&&!connectionProtocols(provider,next,'chat').includes(chatFlavor))setChatFlavor('');
  if(imageFlavor&&!connectionProtocols(provider,next,'image').includes(imageFlavor))setImageFlavor('');
 }
 async function save(){
  if(flight.current)return;
  if(!created&&hasErrors){setError(tr('请先按表单提示补全当前模型的设置。'));return;}
  flight.current=true;setBusy(true);onBusy?.(true);setError('');
  try{
   let result=created;
   if(!result){
    if(!submitted.current&&hasImage&&guidance?.context!==guidanceContext){
     const limits=await api.modelConnectionGuidance({provider,mode,imageModel:image.trim(),...(imageFlavor?{imageApiFlavor:imageFlavor}:{})});
     setGuidance({context:guidanceContext,maximum:limits.maxReferenceImages});
     const validation=connectionDraftErrors(draft,limits.maxReferenceImages??undefined);
     if(Object.keys(validation).length){setError(translateSystemText(Object.values(validation)[0]!));return;}
    }
    attempted.current=true;
    submitted.current??=connectionPayload(draft,requestId.current,tr('我的模型连接'));
    result=await api.createModelConnection(submitted.current);
    setCreated(result);setKey('');submitted.current=undefined;
   }
   await apply(result);
  }catch(e){setError((e as Error).message);}
  finally{flight.current=false;setBusy(false);onBusy?.(false);}
 }
 const locked=busy||!!created;
 return <form className="model-connection" aria-label={tr('连接模型')} onSubmit={e=>{e.preventDefault();void save();}}>
  <h3><Plug size={18}/> {tr('连接模型')}</h3>
  <p>{tr('只需配置一次。密钥由本机服务端保存，保存后不回显；注册连接不会调用模型。')}</p>
  <div className="connection-fields">
   <label>{tr('连接名称')}<input value={label} disabled={busy} onChange={e=>{changed();setLabel(e.target.value);}} placeholder={tr('我的模型连接')}/></label>
   <label>{tr('服务类型')}<select aria-label={tr('服务类型')} value={provider} disabled={busy} onChange={e=>{changed();setProvider(e.target.value as typeof provider);setChatFlavor('');setImageFlavor('');}}><option value="openai_compatible">OpenAI Compatible</option><option value="openai">OpenAI</option><option value="volcengine">Volcengine / Ark</option><option value="gemini">Gemini</option></select></label>
   <label className="full">{tr('服务地址')}<input type="url" autoComplete="off" required disabled={locked} value={url} onChange={e=>{changed();setUrl(e.target.value);}} placeholder="https://example.com/v1"/></label>
   {!created&&<label className="full">{tr('API 密钥')}<input type="password" autoComplete="new-password" required value={key} disabled={busy} onChange={e=>{changed();setKey(e.target.value);}} placeholder={tr('输入密钥，保存后不回显')}/></label>}
   <label>{tr('对话与规划模型 ID')}<input value={chat} disabled={locked} onChange={e=>{changed();setChat(e.target.value);}} placeholder={tr('填写账号可用的模型 ID')}/></label>
   <label>{tr('图片生成模型 ID')}<input value={image} disabled={locked} onChange={e=>{changed();setImage(e.target.value);}} placeholder={tr('可选，可使用另一条连接')}/></label>
  </div>
  <p>{tr('至少填写一种模型。对话模型需支持工具调用；能力声明仍需真实测试确认。')}</p>
  <details><summary>{tr('高级连接、图片能力与接口形式')}</summary><div>
   <label>{tr('连接方式')}<select aria-label={tr('连接方式')} value={mode} disabled={locked} onChange={e=>changeMode(e.target.value as typeof mode)}><option value="direct">{tr('直接连接')}</option><option value="gateway">{tr('兼容网关')}</option></select></label>
   <label>{tr('对话接口形式')}<select aria-label={tr('对话接口形式')} value={chatFlavor} disabled={locked||!hasChat} onChange={e=>{changed();setChatFlavor(e.target.value);}}><option value="">{tr('自动适配：{protocol}',{protocol:protocolLabels[chatOptions[0]]})}</option>{chatOptions.map(value=><option key={value} value={value}>{protocolLabels[value]}</option>)}</select></label>
   <label>{tr('图片接口形式')}<select aria-label={tr('图片接口形式')} value={imageFlavor} disabled={locked||!hasImage} onChange={e=>{changed();setImageFlavor(e.target.value);}}><option value="">{tr('自动适配：{protocol}',{protocol:protocolLabels[imageOptions[0]]})}</option>{imageOptions.map(value=><option key={value} value={value}>{protocolLabels[value]}</option>)}</select></label>
   <p className="connection-field-help">{tr('直连只列出该服务的接口；网关保留全部适配器，请按网关实际支持的接口选择。')}</p>
   <label><input type="checkbox" checked={vision} disabled={locked||!hasChat} onChange={e=>{changed();setVision(e.target.checked);}}/>{tr('对话模型支持图片理解')}</label>
   {hasChat&&vision&&<label>{tr('单次看图数量上限')}<input aria-label={tr('单次看图数量上限')} type="number" min="1" max="20" step="1" required value={inputLimit} aria-invalid={!!errors.inputLimit} disabled={locked} onChange={e=>{changed();setInputLimit(e.target.value);}}/><small>{tr('填写该型号每次能接收的图片数；本地上限为 20 张，不代表供应商支持 20 张。')}</small></label>}
   <label><input type="checkbox" checked={references} disabled={locked||!hasImage} onChange={e=>{changed();setReferences(e.target.checked);}}/>{tr('图片模型支持参考图')}</label>
   <label>{tr('最多参考图数量')}<input aria-label={tr('最多参考图数量')} type="number" min="1" max={maximum??100} step="1" required={hasImage&&references} value={references?limit:''} aria-invalid={!!errors.limit} disabled={locked||!hasImage||!references} onChange={e=>{changed();setLimit(e.target.value);}}/><small>{tr('开启参考图后填写该型号的实际数量上限；未开启时不会提交此设置。')}{maximum!==undefined&&tr(' 已知型号上限：{max} 张。',{max:maximum})}</small></label>
   <label><input type="checkbox" checked={edit} disabled={locked||!hasImage} onChange={e=>{changed();setEdit(e.target.checked);}}/>{tr('图片模型支持修改图片')}</label>
   {hasImage&&edit&&!references&&<p className="connection-field-help">{tr('仅修改图片时固定使用 1 张底图，无需另填参考图数量。')}</p>}
   {mode==='gateway'&&hasImage&&<label><input type="checkbox" checked={single} disabled={locked} onChange={e=>{changed();setSingle(e.target.checked);}}/>{tr('此网关已保证图片请求不自动重试或切换后备路由')}</label>}
  </div></details>
  {created&&<p role="status" className="connection-created">{tr('连接已保存，密钥已从表单清除；请确认模型用途选择。')}</p>}
  {error&&<p role="alert" className="model-error">{translateSystemText(error)}</p>}
  {!created&&hasErrors&&<div className="connection-guidance" role="status">{Object.entries(errors).map(([field,message])=><p key={field}>{translateSystemText(message!)}</p>)}</div>}
  <div className="connection-actions"><button type="button" disabled={busy} onClick={cancel}>{tr('返回模型选择')}</button><small>{tr('保存不会发起付费测试。已有运行继续使用原模型快照。')}</small><button className="primary" type="submit" disabled={busy||!created&&(!key||!url.trim()||hasErrors)}>{busy&&<LoaderCircle size={15} className="spin"/>}{created?tr('应用新连接'):tr('保存并使用此连接')}</button></div>
 </form>;
}

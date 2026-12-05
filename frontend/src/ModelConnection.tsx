import {useRef,useState} from 'react';import {Plug,LoaderCircle} from 'lucide-react';
import {t as tr,translateSystemText} from './i18n';import {useLocale} from './i18n-react';import {api} from './api';
import type {ModelConnectionInput,ModelConnectionResult} from './model-connection';import './Creation.css';

export function ModelConnection({apply,cancel,onBusy}:{apply(result:ModelConnectionResult):Promise<void>;cancel():void;onBusy?(value:boolean):void}){
 useLocale();
 const [provider,setProvider]=useState<ModelConnectionInput['provider']>('openai_compatible'),[mode,setMode]=useState<'direct'|'gateway'>('direct');
 const [label,setLabel]=useState(''),[url,setUrl]=useState(''),[key,setKey]=useState(''),[chat,setChat]=useState(''),[image,setImage]=useState('');
 const [vision,setVision]=useState(false),[references,setReferences]=useState(false),[edit,setEdit]=useState(false),[limit,setLimit]=useState('');
 const [inputLimit,setInputLimit]=useState('');
 const [single,setSingle]=useState(false),[chatFlavor,setChatFlavor]=useState(''),[imageFlavor,setImageFlavor]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[created,setCreated]=useState<ModelConnectionResult>();
 const requestId=useRef(crypto.randomUUID()),flight=useRef(false),attempted=useRef(false);
 const submitted=useRef<ModelConnectionInput>();
 const missingVision=!!chat.trim()&&vision&&(!Number.isInteger(Number(inputLimit))||Number(inputLimit)<1||Number(inputLimit)>20);
 const changed=()=>{if(created||attempted.current){setCreated(undefined);submitted.current=undefined;requestId.current=crypto.randomUUID();attempted.current=false;}setError('');};
 async function save(){
  if(flight.current)return;flight.current=true;setBusy(true);onBusy?.(true);setError('');
  try{
   let result=created;
   if(!result){
    attempted.current=true;
    submitted.current??={requestId:requestId.current,label:label.trim()||tr('我的模型连接'),provider,mode,baseUrl:url.trim(),apiKey:key,
     ...(chat.trim()?{chatModel:chat.trim(),vision,...(vision&&inputLimit?{maxInputImages:Number(inputLimit)}:{}),...(chatFlavor?{chatApiFlavor:chatFlavor}:{})}:{}),
     ...(image.trim()?{imageModel:image.trim(),imageReferences:references,imageEdit:edit,...(limit?{maxReferenceImages:Number(limit)}:{}),...(imageFlavor?{imageApiFlavor:imageFlavor}:{})}:{}),
     ...(mode==='gateway'?{gateway:{singleSubmission:single}}:{})};
    result=await api.createModelConnection(submitted.current);
    setCreated(result);setKey('');submitted.current=undefined;
   }
   await apply(result);
  }catch(e){setError((e as Error).message);}finally{flight.current=false;setBusy(false);onBusy?.(false);}
 }
 return <form className="model-connection" aria-label={tr('连接模型')} onSubmit={e=>{e.preventDefault();void save();}}>
  <h3><Plug size={18}/> {tr('连接模型')}</h3><p>{tr('只需配置一次。密钥由本机服务端保存，保存后不回显；注册连接不会调用模型。')}</p>
  <div className="connection-fields">
   <label>{tr('连接名称')}<input value={label} disabled={busy} onChange={e=>{changed();setLabel(e.target.value);}} placeholder={tr('我的模型连接')}/></label>
   <label>{tr('服务类型')}<select value={provider} disabled={busy} onChange={e=>{changed();setProvider(e.target.value as typeof provider);setChatFlavor('');setImageFlavor('');}}><option value="openai_compatible">OpenAI Compatible</option><option value="openai">OpenAI</option><option value="volcengine">Volcengine / Ark</option><option value="gemini">Gemini</option></select></label>
   <label className="full">{tr('服务地址')}<input type="url" autoComplete="off" required disabled={busy||!!created} value={url} onChange={e=>{changed();setUrl(e.target.value);}} placeholder="https://example.com/v1"/></label>
   {!created&&<label className="full">{tr('API 密钥')}<input type="password" autoComplete="new-password" required value={key} disabled={busy} onChange={e=>{changed();setKey(e.target.value);}} placeholder={tr('输入密钥，保存后不回显')}/></label>}
   <label>{tr('对话与规划模型 ID')}<input value={chat} disabled={busy||!!created} onChange={e=>{changed();setChat(e.target.value);}} placeholder={tr('填写账号可用的模型 ID')}/></label>
   <label>{tr('图片生成模型 ID')}<input value={image} disabled={busy||!!created} onChange={e=>{changed();setImage(e.target.value);}} placeholder={tr('可选，可使用另一条连接')}/></label>
  </div>
  <p>{tr('至少填写一种模型。对话模型需支持工具调用；能力声明仍需真实测试确认。')}</p>
  <details><summary>{tr('高级连接、图片能力与接口形式')}</summary><div>
   <label>{tr('连接方式')}<select value={mode} disabled={busy||!!created} onChange={e=>{changed();setMode(e.target.value as typeof mode);}}><option value="direct">{tr('直接连接')}</option><option value="gateway">{tr('兼容网关')}</option></select></label>
   <label>{tr('对话接口形式')}<select value={chatFlavor} disabled={busy||!!created} onChange={e=>{changed();setChatFlavor(e.target.value);}}><option value="">{tr('按服务类型适配')}</option><option value="chat_completions">Chat Completions</option><option value="responses">Responses</option><option value="gemini_generate_content">Gemini Generate Content</option></select></label>
   <label>{tr('图片接口形式')}<select value={imageFlavor} disabled={busy||!!created} onChange={e=>{changed();setImageFlavor(e.target.value);}}><option value="">{tr('按服务类型适配')}</option><option value="openai_images">OpenAI Images</option><option value="ark_images">Ark Images</option><option value="gemini_generate_content">Gemini Generate Content</option><option value="gemini_interactions">Gemini Interactions</option></select></label>
   <label>{tr('最多参考图数量')}<input type="number" min="1" max="100" value={limit} disabled={busy||!!created} onChange={e=>{changed();setLimit(e.target.value);}}/></label>
   <label><input type="checkbox" checked={vision} disabled={busy||!!created} onChange={e=>{changed();setVision(e.target.checked);}}/>{tr('对话模型支持图片理解')}</label>
   {vision&&<label>{tr('单次看图数量上限')}<input type="number" min="1" max="20" required value={inputLimit} disabled={busy||!!created} onChange={e=>{changed();setInputLimit(e.target.value);}}/></label>}
   <label><input type="checkbox" checked={references} disabled={busy||!!created} onChange={e=>{changed();setReferences(e.target.checked);}}/>{tr('图片模型支持参考图')}</label>
   <label><input type="checkbox" checked={edit} disabled={busy||!!created} onChange={e=>{changed();setEdit(e.target.checked);}}/>{tr('图片模型支持修改图片')}</label>
   {mode==='gateway'&&<label><input type="checkbox" checked={single} disabled={busy||!!created} onChange={e=>{changed();setSingle(e.target.checked);}}/>{tr('此网关已保证图片请求不自动重试或切换后备路由')}</label>}
  </div></details>
  {created&&<p role="status" className="connection-created">{tr('连接已保存，密钥已从表单清除；请确认模型用途选择。')}</p>}
  {error&&<p role="alert" className="model-error">{translateSystemText(error)}</p>}
  {missingVision&&<p className="model-error">{tr('请在高级设置中填写单次看图数量上限（1–20）。')}</p>}
  <div className="connection-actions"><button type="button" disabled={busy} onClick={cancel}>{tr('返回模型选择')}</button><small>{tr('保存不会发起付费测试。已有运行继续使用原模型快照。')}</small><button className="primary" type="submit" disabled={busy||!created&&(!key||!url.trim()||!chat.trim()&&!image.trim()||missingVision)}>{busy&&<LoaderCircle size={15} className="spin"/>}{created?tr('应用新连接'):tr('保存并使用此连接')}</button></div>
 </form>;
}

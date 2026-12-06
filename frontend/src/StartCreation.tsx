import {useRef} from 'react';
import {Paperclip,Upload,ArrowRight,Plus,Settings2,X,LoaderCircle} from 'lucide-react';
import {t as tr} from './i18n';import {useLocale} from './i18n-react';
import './Creation.css';

export interface CreationDraft {message:string;files:File[]}
interface Props {draft:CreationDraft;change(draft:CreationDraft):void;start(manual?:boolean):void;models():void;busy:boolean;pending:boolean;error:string;phase?:string;connected?:boolean;rejectedFile?:number;discardRejected?():void}
export function StartCreation(p:Props){
 useLocale();const input=useRef<HTMLInputElement>(null);
 const add=(files:File[])=>p.change({...p.draft,files:[...p.draft.files,...files]});
 return <section className="start-creation" aria-label={tr('开始新创作')} aria-busy={p.busy}>
  <div className="creation-intro"><h1>{tr('你想做出什么作品？')}</h1><p>{tr('描述目标、上传资料，或者两者一起。之后可以边看作品边修改。')}</p></div>
  <form onSubmit={e=>{e.preventDefault();p.start();}} className="creation-composer">
   <textarea aria-label={tr('创作目标')} value={p.draft.message} disabled={p.busy||p.pending} rows={3} onChange={e=>p.change({...p.draft,message:e.target.value})} placeholder={tr('例如：我想用这些资料做一组介绍图片，先一起确定内容与风格。')}/>
   <div className="creation-drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();if(!p.busy&&!p.pending)add(Array.from(e.dataTransfer.files));}}>
    <Upload size={24}/><div><strong>{tr('拖入文件，或选择素材')}</strong><span>{tr('支持多文件混合上传 · PPTX、DOCX、PDF 和图片')}</span></div>
    <button type="button" disabled={p.busy||p.pending} onClick={()=>input.current?.click()}>{tr('选择文件')}</button>
   </div>
   <input hidden multiple type="file" ref={input} accept=".pptx,.docx,.pdf,.png,.jpg,.jpeg,.webp" onChange={e=>{add(Array.from(e.target.files??[]));e.target.value='';}}/>
   {!!p.draft.files.length&&<ul className="creation-attachments">{p.draft.files.map((file,i)=><li key={i}><Paperclip size={13}/><span>{file.name}</span><button type="button" disabled={p.busy||p.pending&&p.rejectedFile!==i} aria-label={tr('移除素材：{name}',{name:file.name})} onClick={()=>p.pending?p.discardRejected?.():p.change({...p.draft,files:p.draft.files.filter((_,j)=>i!==j)})}><X size={13}/></button></li>)}</ul>}
   {p.rejectedFile!==undefined&&<p>{tr('该文件未被接受，可移除后继续；修正后可在项目中重新上传。')}</p>}
   {p.error&&<p role="alert" className="creation-error">{p.error}</p>}
   {p.phase&&<p role="status" className="creation-progress">{p.busy&&<LoaderCircle className="spin" size={14}/>} {tr(p.phase)}</p>}
   <div className="creation-submit"><button type="button" disabled={p.busy} onClick={p.models}><Settings2 size={15}/>{p.connected===false?tr('连接模型'):tr('模型设置')}</button><span>{tr('项目自动建立并保存，名称可稍后修改。')}</span><button className="primary" disabled={p.busy||!p.pending&&!p.draft.message.trim()&&!p.draft.files.length} type="submit">{p.busy?<LoaderCircle className="spin" size={15}/>:<ArrowRight size={15}/>} {p.pending?tr('核对并继续本次创作'):tr('开始创作')}</button></div>
  </form>
  <div className="creation-secondary"><span>{tr('想自己搭建？')}</span><button disabled={p.busy||p.pending} onClick={()=>p.start(true)}><Plus size={15}/>{tr('手动添加操作')}</button><span>{tr('所有步骤、连线和参数都在同一张工作流画布中。')}</span></div>
 </section>;
}

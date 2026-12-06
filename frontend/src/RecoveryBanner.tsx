import {LoaderCircle,Info,CheckCircle2,RefreshCw} from 'lucide-react';
import {t as tr,translateSystemText} from './i18n';import {useLocale} from './i18n-react';
import type {ActivityDetail} from './generated/contracts';import {recoveryPresentation} from './recovery-presentation';
import {activityStageTitle} from './activity-stage';
import './Creation.css';
export function RecoveryBanner({activity,details,refresh,proceed,models,upload,busy=false,compact=false}:{activity:ActivityDetail;details():void;refresh():void;proceed():void;models?():void;upload?():void;busy?:boolean;compact?:boolean}){
 useLocale();const p=recoveryPresentation(activity),action=p.action==='refresh'?refresh:p.action==='models'&&models?models:p.action==='continue'?proceed:details;
 const complete=p.kind==='recovered'||!['running','queued','reviewing'].includes(activity.status)&&p.kind==='working';
 const brief=compact&&p.kind==='recovered';
 if(compact&&p.kind==='working')return null;
 return <section className={`recovery-banner ${p.kind} ${compact?'compact':''}`} aria-label={tr('本轮处理与下一步')} role="status">
  <div className="recovery-heading">{complete?<CheckCircle2 size={18}/>:['working','recovering'].includes(p.kind)&&['running','queued','reviewing'].includes(activity.status)?<LoaderCircle size={18} className="spin"/>:<Info size={18}/>}<strong>{tr(p.title)}</strong>{!compact&&<span>{tr('已保存 {count} 项成果',{count:p.outputCount})}</span>}</div>
  {!brief&&p.impact&&<p>{translateSystemText(p.impact)}</p>}{!brief&&p.stage&&<p className="recovery-stage">{tr('当前阶段')}：{activityStageTitle({title:p.stage,titleSource:p.stageTitleSource},activity.legacy)}</p>}
  <div className="recovery-actions"><button disabled={busy||p.action==='continue'&&!activity.canContinue&&!activity.canStop} onClick={action}>{p.action==='refresh'&&<RefreshCw size={14}/>} {tr(p.label)}</button>
   {['input','adjust'].includes(p.kind)&&upload&&<button disabled={busy} onClick={upload}>{tr('补充或替换资料')}</button>}
   {!compact&&<small>{tr('系统执行记录、AI 检查建议与用户是否满意分别保存。')}</small>}
  </div>
 </section>;
}

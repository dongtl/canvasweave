import type {ActivityDetail, ActivityStatus} from './generated/contracts';
import {t as tr} from './i18n.ts';

export function taskOutcomeBadge(activity: Pick<ActivityDetail, 'status' | 'outputCount' | 'delivery' | 'unresolvedSubmission'>): { status: ActivityStatus; label?: string } {
    if (activity.unresolvedSubmission && activity.status !== 'interrupted')
        return { status: 'needs_verification' };
    if (activity.status === 'needs_plan' && activity.delivery && activity.outputCount > 0)
        return { status: 'not_checked', label: tr('还有检查记录待补齐') };
    return { status: activity.status };
}

type Input=Pick<ActivityDetail,'status'|'outputCount'|'pendingIssueCount'|'resolvedIssueCount'|'unresolvedSubmission'>&Partial<Pick<ActivityDetail,'issues'|'openQuestions'|'stages'|'runs'|'legacy'|'canContinue'>>;
export function recoveryPresentation(a:Input){
 const pending=a.issues?.filter(i=>i.state==='open')??[];
 const unknown=a.unresolvedSubmission||a.status==='needs_verification'||pending.some(i=>i.submission==='unknown'&&i.phase!=='review'&&!['EXECUTION_FAILED','HISTORICAL_REASON_MISSING','TOOL_FAILED'].includes(i.code));
 const currentStage=a.stages?.find(s=>['running','queued'].includes(s.status));
 const base={outputCount:a.outputCount,stage:currentStage?.title,stageTitleSource:currentStage?.titleSource};
 const continuation=a.legacy&&a.canContinue===false?{action:'details',label:'查看失败步骤并调整'} as const:{action:'continue',label:'补充要求或调整范围'} as const;
 if(unknown)return {...base,kind:'verify',title:'先核实原请求的结果',impact:'请求可能已经执行。已有成果保留，核实前不会自动重复生成。',action:'refresh',label:'核实原请求'} as const;
 const active=['running','queued','reviewing'].includes(a.status);
 if(active&&pending.length&&!pending.some(i=>i.needsUserAction))return {...base,kind:'recovering',title:'遇到问题，正在自动处理',impact:'正在诊断并继续受影响的步骤，已有成果保留。无需重复发送相同要求。',action:'details',label:'查看恢复经过'} as const;
 if(pending.some(i=>i.needsUserAction&&/MODEL_|CREDENTIAL|UNAUTHORIZED|AUTHENTICATION|API_KEY|CLOSED_ENDPOINT/.test(i.code)))return {...base,kind:'models',title:'需要检查模型连接或能力',impact:'当前所需模型不可用。已有作品保留，调整连接后可补充指令继续。',action:'models',label:'检查模型设置'} as const;
 if(a.status==='needs_input'||a.openQuestions?.length)return {...base,kind:'input',title:'需要补充信息才能继续',impact:a.openQuestions?.[0]?.text??'请补充缺少的素材或要求；已完成的部分会保留。',action:'continue',label:'补充信息并继续'} as const;
 if(['needs_adjustment','failed','not_checked','needs_plan'].includes(a.status)||a.pendingIssueCount>0)return {...base,kind:'adjust',title:'本轮仍有未完成事项',impact:'已有产物可以查看。请核对影响范围后补充要求，部分成功不代表整项任务完成。',...continuation} as const;
 if(['succeeded','ready'].includes(a.status)&&a.resolvedIssueCount>0)return {...base,kind:'recovered',title:a.status==='succeeded'?'已恢复并完成本轮处理':'已有成果已就绪',impact:'历史问题与修正过程已保留。可以继续调整或导出，效果由你判断。',action:'details',label:'查看恢复经过'} as const;
 if(a.status==='interrupted')return {...base,kind:'stopped',title:'任务已停止，已有内容保留',impact:'继续处理需要你明确发起，不会因刷新页面自动重跑。',action:'continue',label:'继续处理'} as const;
 return {...base,kind:'working',title:a.status==='queued'?'等待开始处理':a.status==='reviewing'?'正在核对已有结果':a.status==='running'?'正在处理本次要求':'已有成果已保存',impact:'',action:'details',label:'查看处理经过'} as const;
}

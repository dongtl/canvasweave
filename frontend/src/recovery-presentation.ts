import type {ActivityDetail, ActivityStatus} from './generated/contracts';
import {t as tr} from './i18n.ts';

export function taskOutcomeBadge(activity: Pick<ActivityDetail, 'status' | 'outputCount' | 'delivery' | 'unresolvedSubmission'>): { status: ActivityStatus; label?: string } {
    if (activity.unresolvedSubmission && activity.status !== 'interrupted')
        return { status: 'needs_verification' };
    if (activity.status === 'needs_plan' && activity.delivery && activity.outputCount > 0)
        return { status: 'not_checked', label: tr('还有检查记录待补齐') };
    return { status: activity.status };
}

type Input=Pick<ActivityDetail,'status'|'outputCount'|'pendingIssueCount'|'resolvedIssueCount'|'unresolvedSubmission'>&Partial<Pick<ActivityDetail,'issues'|'openQuestions'|'stages'|'runs'|'outputs'|'legacy'|'canContinue'>>;

export function hasSavedOutputs(a:Pick<ActivityDetail,'outputCount'>&Partial<Pick<ActivityDetail,'outputs'>>):boolean {
 return a.outputCount>0||!!a.outputs?.some(output=>output.kind==='file'&&!output.missing);
}

export function unfinishedTaskImpact(a:Input):string {
 if(a.outputCount>0)return '已有产物可以查看。请核对影响范围后补充要求，部分成功不代表整项任务完成。';
 if(hasSavedOutputs(a))return '已保存的文件仍可查看，本轮尚无交付成果。请在任务详情查看当前计划、输入与检查要求。';
 const executionRecorded=a.runs?.some(run=>['execute','generate'].includes(run.operation))||a.stages?.some(stage=>stage.attempts.length>0);
 if(!executionRecorded&&a.issues?.some(issue=>issue.state==='open'&&issue.phase==='preflight'&&issue.submission==='not_sent'))
  return '本轮尚无已保存成果。受影响的请求在执行前被拦住，未提交生成。请在任务详情查看具体原因。';
 if(a.status==='needs_plan')return '本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。';
 return '本轮尚无已保存成果。请在任务详情查看未完成步骤与检查要求。';
}

export function recoveryPresentation(a:Input){
 const pending=a.issues?.filter(i=>i.state==='open')??[];
 const unknown=a.unresolvedSubmission||a.status==='needs_verification'||pending.some(i=>i.submission==='unknown'&&i.phase!=='review'&&!['EXECUTION_FAILED','HISTORICAL_REASON_MISSING','TOOL_FAILED'].includes(i.code));
 const currentStage=a.stages?.find(s=>['running','queued'].includes(s.status));
 const base={outputCount:a.outputCount,stage:currentStage?.title,stageTitleSource:currentStage?.titleSource};
 const hasOutputs=hasSavedOutputs(a);
 const emptyRoundTitle=hasOutputs?'本轮处理已结束，已保存的文件保留':'本轮处理已结束，尚无已保存成果';
 const continuation=a.legacy&&a.canContinue===false?{action:'details',label:'查看失败步骤并调整'} as const:{action:'continue',label:'补充要求或调整范围'} as const;
 if(unknown)return {...base,kind:'verify',title:'先核实原请求的结果',impact:hasOutputs?'请求可能已经执行。已有成果保留，核实前不会自动重复生成。':'请求可能已经执行，结果尚未核实。核实前不会自动重复生成。',action:'refresh',label:'核实原请求'} as const;
 if(a.status==='interrupted')return {...base,kind:'stopped',title:hasOutputs?'任务已停止，已有内容保留':'任务已停止',impact:'继续处理需要你明确发起，不会因刷新页面自动重跑。',action:'continue',label:'继续处理'} as const;
 const active=['running','queued','reviewing'].includes(a.status);
 if(active&&pending.length&&!pending.some(i=>i.needsUserAction))return {...base,kind:'recovering',title:'遇到问题，正在自动处理',impact:hasOutputs?'正在诊断并继续受影响的步骤，已有成果保留。无需重复发送相同要求。':'正在诊断并继续受影响的步骤，当前尚无已保存成果。无需重复发送相同要求。',action:'details',label:'查看恢复经过'} as const;
 if(pending.some(i=>i.needsUserAction&&/MODEL_|CREDENTIAL|UNAUTHORIZED|AUTHENTICATION|API_KEY|CLOSED_ENDPOINT/.test(i.code)))return {...base,kind:'models',title:'需要检查模型连接或能力',impact:hasOutputs?'当前所需模型不可用。已有作品保留，调整连接后可补充指令继续。':'当前所需模型不可用。调整连接后可补充指令继续。',action:'models',label:'检查模型设置'} as const;
 if(a.status==='needs_input'||a.openQuestions?.length)return {...base,kind:'input',title:'需要补充信息才能继续',impact:a.openQuestions?.[0]?.text??(hasOutputs?'请补充缺少的素材或要求；已完成的部分会保留。':'请补充缺少的素材或要求；当前尚无已保存成果。'),action:'continue',label:'补充信息并继续'} as const;
 if(['needs_adjustment','failed','not_checked','needs_plan'].includes(a.status)||a.pendingIssueCount>0)return {...base,kind:'adjust',title:'本轮仍有未完成事项',impact:unfinishedTaskImpact(a),...continuation} as const;
 if(['succeeded','ready'].includes(a.status)&&a.resolvedIssueCount>0)return {...base,kind:'recovered',title:a.outputCount>0?(a.status==='succeeded'?'已恢复并完成本轮处理':'已有成果已就绪'):emptyRoundTitle,impact:a.outputCount>0?'历史问题与修正过程已保留。可以继续调整或导出，效果由你判断。':'历史问题与修正过程已保留。可在任务详情查看处理记录。',action:'details',label:'查看恢复经过'} as const;
 return {...base,kind:'working',title:a.status==='queued'?'等待开始处理':a.status==='reviewing'?(a.outputCount>0?'正在核对已有结果':'正在核对任务记录'):a.status==='running'?'正在处理本次要求':a.outputCount>0?'已有成果已保存':emptyRoundTitle,impact:'',action:'details',label:'查看处理经过'} as const;
}

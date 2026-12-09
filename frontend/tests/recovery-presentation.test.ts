import test from 'node:test';import assert from 'node:assert/strict';
import {translateAt} from '../src/i18n.ts';
const r=await import('../src/recovery-presentation.ts').catch(()=>({}));
const base={status:'running',outputCount:2,pendingIssueCount:0,resolvedIssueCount:0,unresolvedSubmission:false,issues:[],openQuestions:[],runs:[],stages:[]};
test('unknown submissions win over ordinary failed steps and offer inspection rather than automatic retry',()=>{
 assert.equal(typeof r.recoveryPresentation,'function');
 const p=r.recoveryPresentation({...base,status:'failed',unresolvedSubmission:true,issues:[{state:'open',submission:'unknown',code:'TIMEOUT',message:'unknown'}]});
 assert.equal(p.kind,'verify');assert.equal(p.action,'refresh');assert.equal(p.outputCount,2);
});
test('active recovery does not ask the user to repeat the same instruction',()=>{
 assert.equal(typeof r.recoveryPresentation,'function');
 const p=r.recoveryPresentation({...base,pendingIssueCount:1,issues:[{state:'open',submission:'not_sent',needsUserAction:false,code:'BAD_INPUT',message:'repairing'}]});
 assert.equal(p.kind,'recovering');assert.equal(p.action,'details');
});
test('partial completion never becomes success and resolved historical failures do not remain current errors',()=>{
 assert.equal(typeof r.recoveryPresentation,'function');
 assert.equal(r.recoveryPresentation({...base,status:'needs_input',pendingIssueCount:1,openQuestions:[{text:'Choose the input'}]}).kind,'input');
 assert.equal(r.recoveryPresentation({...base,status:'succeeded',resolvedIssueCount:2,issues:[{state:'resolved',submission:'not_sent'}]}).kind,'recovered');
 assert.equal(r.recoveryPresentation({...base,status:'needs_adjustment',pendingIssueCount:1,resolvedIssueCount:2}).kind,'adjust');
});

test('a synthesized legacy failed issue is actionable, while explicit unknown submission evidence still requires verification',()=>{
 const issue={state:'open',submission:'unknown',phase:'execution',code:'EXECUTION_FAILED',message:'local resource missing',needsUserAction:true};
 assert.equal(r.recoveryPresentation({...base,status:'failed',pendingIssueCount:1,issues:[issue]}).kind,'adjust');
 assert.equal(r.recoveryPresentation({...base,status:'failed',pendingIssueCount:1,issues:[{...issue,code:'IMAGE_REQUEST_UNCONFIRMED'}]}).kind,'verify');
});

test('planning without outputs describes missing preparation even when there are no user-action issues',()=>{
 const activity={...base,status:'needs_plan',outputCount:0,delivery:{status:'needs_plan',goalId:'goal',scopeHash:'',items:[],issues:[]}};
 const p=r.recoveryPresentation(activity);
 assert.equal(p.kind,'adjust');assert.equal(p.action,'continue');
 assert.equal(p.impact,'本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。');
 assert.equal(translateAt(p.impact,'en'),'No outputs are saved for this round. The plan, inputs, or check requirements still need work. See task details for the reason.');
 assert.equal(r.recoveryPresentation({...activity,outputCount:3}).impact,'已有产物可以查看。请核对影响范围后补充要求，部分成功不代表整项任务完成。');
 const historical=r.recoveryPresentation({...activity,outputs:[{kind:'file',missing:false}]});
 assert.equal(historical.impact,'已保存的文件仍可查看，本轮尚无交付成果。请在任务详情查看当前计划、输入与检查要求。');
 assert.equal(translateAt(historical.impact,'en'),'Saved files remain available, but this round has no delivered outputs. See task details for the current plan, inputs, and check requirements.');
 for(const output of [{kind:'file',missing:true},{kind:'text',missing:false}])
  assert.equal(r.recoveryPresentation({...activity,outputs:[output]}).impact,'本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。');
});

test('only unresolved preflight not-sent evidence without execution records claims generation was not submitted',()=>{
 const issue={state:'open',phase:'preflight',submission:'not_sent',code:'ARBITRARY_VALIDATION_CODE',message:'private input',needsUserAction:false};
 const activity={...base,status:'failed',outputCount:0,issues:[issue]};
 const p=r.recoveryPresentation(activity);
 assert.equal(p.impact,'本轮尚无已保存成果。受影响的请求在执行前被拦住，未提交生成。请在任务详情查看具体原因。');
 assert.equal(translateAt(p.impact,'en'),'No outputs are saved for this round. The affected request was blocked before execution and was not submitted for generation. See task details for the reason.');
 for(const overrides of [
  {issues:[{...issue,state:'resolved'}]},
  {issues:[{...issue,phase:'review'}]},
  {runs:[{operation:'execute',status:'failed'}]},
  {runs:[{operation:'generate',status:'succeeded'}]},
  {stages:[{status:'failed',attempts:[{nodeType:'image.generate'}]}]},
 ])assert.doesNotMatch(r.recoveryPresentation({...activity,...overrides}).impact,/未提交生成/);
});

test('unfinished output-free outcomes never describe partial success or existing results',()=>{
 for(const status of ['failed','not_checked','needs_adjustment']){
  const p=r.recoveryPresentation({...base,status,outputCount:0});
  assert.equal(p.kind,'adjust');
  assert.equal(p.impact,'本轮尚无已保存成果。请在任务详情查看未完成步骤与检查要求。');
  assert.equal(translateAt(p.impact,'en'),'No outputs are saved for this round. See task details for unfinished steps and check requirements.');
  assert.match(r.recoveryPresentation({...base,status}).impact,/已有产物可以查看/);
 }
});

test('zero-output verification, recovery, questions and stopped tasks retain their own next action',()=>{
 const cases=[
  {activity:{status:'needs_verification',unresolvedSubmission:true},kind:'verify',action:'refresh',impact:'请求可能已经执行，结果尚未核实。核实前不会自动重复生成。'},
  {activity:{status:'running',pendingIssueCount:1,issues:[{state:'open',needsUserAction:false,submission:'not_sent',code:'BAD_INPUT'}]},kind:'recovering',action:'details',impact:'正在诊断并继续受影响的步骤，当前尚无已保存成果。无需重复发送相同要求。'},
  {activity:{status:'failed',issues:[{state:'open',needsUserAction:true,submission:'not_sent',code:'MODEL_UNAVAILABLE'}]},kind:'models',action:'models',impact:'当前所需模型不可用。调整连接后可补充指令继续。'},
  {activity:{status:'needs_input'},kind:'input',action:'continue',impact:'请补充缺少的素材或要求；当前尚无已保存成果。'},
  {activity:{status:'needs_input',openQuestions:[{text:'Which reference should I use?'}]},kind:'input',action:'continue',impact:'Which reference should I use?'},
  {activity:{status:'interrupted',pendingIssueCount:1,issues:[{state:'open',needsUserAction:false,submission:'not_sent',code:'BAD_INPUT'}]},kind:'stopped',action:'continue',impact:'继续处理需要你明确发起，不会因刷新页面自动重跑。'},
 ];
 for(const {activity,kind,action,impact} of cases){
  const p=r.recoveryPresentation({...base,...activity,outputCount:0});
  assert.equal(p.kind,kind);assert.equal(p.action,action);assert.equal(p.impact,impact);
  assert.doesNotMatch(p.title,/已有内容|已有成果/);
  assert.doesNotMatch(translateAt(p.impact,'en'),/[\u3400-\u9fff]/);
 }
 assert.equal(r.recoveryPresentation({...base,outputCount:0,status:'queued'}).title,'等待开始处理');
 assert.equal(r.recoveryPresentation({...base,outputCount:0,status:'reviewing'}).title,'正在核对任务记录');
 for(const status of ['ready','succeeded'])assert.equal(r.recoveryPresentation({...base,outputCount:0,status}).title,'本轮处理已结束，尚无已保存成果');
 const recovered=r.recoveryPresentation({...base,status:'ready',outputCount:0,resolvedIssueCount:1});
 assert.equal(recovered.kind,'recovered');assert.equal(recovered.title,'本轮处理已结束，尚无已保存成果');
 assert.equal(recovered.impact,'历史问题与修正过程已保留。可在任务详情查看处理记录。');
 assert.equal(r.recoveryPresentation({...base,status:'ready',outputCount:0,outputs:[{kind:'file',missing:false}]}).title,'本轮处理已结束，已保存的文件保留');
 assert.equal(r.recoveryPresentation({...base,status:'interrupted',outputCount:0,unresolvedSubmission:true,pendingIssueCount:1}).kind,'verify');
});

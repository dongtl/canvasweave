import test from 'node:test';
import assert from 'node:assert/strict';
import * as conversation from '../src/conversation.ts';
import { setLocale } from '../src/i18n.ts';
import * as recovery from '../src/recovery-presentation.ts';
import type { ActivityDetail, ConversationEvent, Message, Run } from '../src/generated/contracts.ts';

const start = '2026-12-06T01:00:00Z';
const end = '2026-12-06T01:02:00Z';
const later = '2026-12-06T01:03:00Z';
const run: Run = {
  id: 'run', taskId: 'project', goalId: 'goal', operation: 'chat', status: 'succeeded',
  createdAt: start, updatedAt: end, inputRevision: 1,
};
const activity: ActivityDetail = {
  id: 'goal:goal', goalId: 'goal', title: 'User title', requirement: 'User requirement',
  status: 'succeeded', legacy: false, outputCount: 0, pendingIssueCount: 0, resolvedIssueCount: 0,
  unresolvedSubmission: false, createdAt: start, updatedAt: end, canStop: false, canContinue: true,
  requirements: [], runs: [run], stages: [], outputs: [], sources: [], issues: [], openQuestions: [],
  historyFrozen: true, currentInputsChanged: false, notices: [], reportSignature: 'current-facts',
};
const message: Message = {
  id: 'persisted', runId: run.id, role: 'assistant', text: '保存的结果和用户原文', refs: [], createdAt: end,
};
const marker: ConversationEvent = {
  id: 'marker', taskId: 'project', runId: run.id, type: 'status', toolName: 'delivery.task_summary',
  sequence: 1, createdAt: end, summaryEvidence: { goalId: 'goal', signature: 'current-facts' },
};

test('selects the finalized coordinator reply through its activity run, retaining the authored text', () => {
  const otherRun: Run = { ...run, id: 'other', goalId: 'other' };
  const expertRun: Run = { ...run, id: 'delegate', operation: 'delegate' };
  const messages = [message, { ...message, id: 'unrelated', runId: otherRun.id }, { ...message, id: 'expert', runId: expertRun.id }];
  const markers = [marker, { ...marker, runId: otherRun.id }, { ...marker, runId: expertRun.id }];
  assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, runs: [run, otherRun, expertRun] }, messages, markers), message);
});

test('a missing, unmarked or newer pending final reply opens the task record', () => {
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [], [marker]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], []), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [{ ...marker, summaryEvidence: undefined }]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, reportSignature: undefined }, [message], [marker]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [{ ...marker, summaryEvidence: { goalId: 'other-goal', signature: 'current-facts' } }]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [{ ...message, runId: undefined }], [marker]), undefined);
  const newer: Run = { ...run, id: 'next-run', status: 'running', createdAt: end, updatedAt: end };
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [marker], [run, newer]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, runs: [run, { ...newer, status: 'succeeded' }] }, [message], [marker]), undefined);
});

test('a suspended run, changed inputs or marker from another project cannot point to an outdated completion', () => {
  for (const status of ['queued', 'running', 'reviewing'] as const)
    assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, status }, [message], [marker]), undefined, status);
  assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, status: 'interrupted', reportSignature: 'stopped' }, [message], [marker]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, currentInputsChanged: true }, [message], [marker]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [{ ...marker, taskId: 'other-project' }]), undefined);
  assert.equal(conversation.findTaskSummaryMessage('other-project', activity, [message], [marker]), undefined);
});

test('a finalized report can cover an earlier unconfirmed request and other unfinished outcomes', () => {
  const unknown: Run = { ...run, id: 'unknown', operation: 'execute', status: 'unknown', updatedAt: '2026-12-06T01:01:00Z' };
  const partialReply = { ...message, text: '部分成果已保存，还有一次请求的结果待核实。' };
  const partial: ActivityDetail = { ...activity, status: 'needs_verification', unresolvedSubmission: true, runs: [run, unknown] };
  assert.equal(conversation.findTaskSummaryMessage('project', partial, [partialReply], [marker]), partialReply);
  assert.equal(conversation.findTaskSummaryMessage('project', partial, [partialReply], []), undefined);
  for (const status of ['needs_plan', 'not_checked', 'failed', 'needs_input'] as const)
    assert.equal(conversation.findTaskSummaryMessage('project', { ...activity, status }, [message], [marker]), message, status);
});

test('resolving another goal’s outstanding request invalidates the saved report even when this goal did not get a new timestamp', () => {
  const currentScope = { ...activity, reportSignature: 'foreign-fence-resolved' };
  assert.equal(conversation.findTaskSummaryMessage('project', currentScope, [message], [marker]), undefined);
});

test('a receipt after the summary marker but before the coordinator finishes invalidates the saved report', () => {
  const unknown: Run = { ...run, id: 'unknown', operation: 'execute', status: 'unknown', updatedAt: '2026-12-06T01:02:30Z' };
  const completedRun = { ...run, updatedAt: later };
  const currentScope: ActivityDetail = { ...activity, status: 'needs_verification', unresolvedSubmission: true,
    reportSignature: 'late-receipt', updatedAt: later, runs: [completedRun, unknown] };
  assert.equal(conversation.findTaskSummaryMessage('project', currentScope, [message], [marker]), undefined);
});

test('routine finish bookkeeping does not invalidate a report with unchanged facts', () => {
  const completedRun = { ...run, updatedAt: later };
  const afterFinish = { ...activity, updatedAt: '2026-12-06T01:04:00Z', runs: [completedRun] };
  assert.equal(conversation.findTaskSummaryMessage('project', afterFinish, [message], [marker]), message);
});

test('older loaded facts cannot validate a matching marker while a newer projection is pending', () => {
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [marker], [run], false), undefined);
  assert.equal(conversation.findTaskSummaryMessage('project', activity, [message], [marker], [run], true), message);
});

test('task badges describe missing checks on existing outputs and reserve planning for tasks without outputs', () => {
  const missingChecks: ActivityDetail = { ...activity, status: 'needs_plan', outputCount: 6,
    delivery: { status: 'needs_plan', goalId: 'goal', scopeHash: '', items: [], issues: [] },
  };
  try {
    setLocale('en', { persist: false });
    assert.deepEqual(recovery.taskOutcomeBadge(missingChecks), { status: 'not_checked', label: 'Checks incomplete' });
    assert.deepEqual(recovery.taskOutcomeBadge({ ...missingChecks, outputCount: 0 }), { status: 'needs_plan' });
    setLocale('zh-CN', { persist: false });
    assert.deepEqual(recovery.taskOutcomeBadge(missingChecks), { status: 'not_checked', label: '还有检查记录待补齐' });
    assert.deepEqual(recovery.taskOutcomeBadge({ ...missingChecks, unresolvedSubmission: true }), { status: 'needs_verification' });
  } finally {
    setLocale('zh-CN', { persist: false });
  }
});

test('six saved outputs and missing reference-check declarations produce a factual record in both languages', () => {
  const outputs = Array.from({ length: 6 }, (_, index) => ({
    id: String(index), kind: 'file' as const, assetId: String(index), version: 1,
    filename: `${index}.png`, mimeType: 'image/png', url: '/assets', missing: false, checks: [],
  }));
  const record: ActivityDetail = { ...activity, status: 'needs_plan', outputs, outputCount: 6, resolvedIssueCount: 1,
    issues: [{ id: 'review', code: 'REFERENCE_COVERAGE_SOURCES_REQUIRED', message: 'internal details', state: 'open',
      phase: 'review', submission: 'unknown', needsUserAction: false, createdAt: end }],
  };
  try {
    setLocale('zh-CN', { persist: false });
    assert.deepEqual(conversation.taskRecordFacts(record), [
      '已保存 6 项成果，可在任务详情中查看。', '参考资料的检查记录还不完整，无需重新上传已保存的资料。',
    ]);
    setLocale('en', { persist: false });
    assert.deepEqual(conversation.taskRecordFacts(record), [
      '6 outputs are saved and available in task details.', 'The reference checks are incomplete. You can keep using the materials already saved.',
    ]);
    assert.deepEqual(conversation.taskRecordFacts({ ...activity, status: 'needs_verification' }), [
      'The result of an earlier request is still unconfirmed.',
    ]);
  } finally {
    setLocale('zh-CN', { persist: false });
  }
});

test('a zero-output delivery plan produces preparation facts rather than saved-result checks in both languages',()=>{
  const record:ActivityDetail={...activity,status:'needs_plan',delivery:{status:'needs_plan',goalId:'goal',scopeHash:'',items:[],issues:[]}};
  try{
    setLocale('zh-CN',{persist:false});
    assert.deepEqual(conversation.taskRecordFacts(record),['本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。']);
    setLocale('en',{persist:false});
    assert.deepEqual(conversation.taskRecordFacts(record),['No outputs are saved for this round. The plan, inputs, or check requirements still need work. See task details for the reason.']);
    const submitted:ActivityDetail={...record,status:'not_checked',runs:[{...run,operation:'execute'}]};
    assert.deepEqual(conversation.taskRecordFacts(submitted),['No outputs are saved for this round. See task details for unfinished steps and check requirements.']);
  }finally{setLocale('zh-CN',{persist:false});}
});

test('zero-output preflight facts use submission evidence while reference checks keep their distinct source meaning',()=>{
  const issue:ActivityDetail['issues'][number]={id:'preflight',code:'INVALID_REFERENCE',state:'open',phase:'preflight',submission:'not_sent',needsUserAction:false,createdAt:end,message:'private detail'};
  const record:ActivityDetail={...activity,status:'needs_plan',issues:[issue]};
  const source:ActivityDetail['sources'][number]={assetId:'source',version:1,filename:'saved.png',mimeType:'image/png',url:'/assets',role:'uploaded',outputAssetIds:[],evidence:'uploaded'};
  try{
    setLocale('en',{persist:false});
    assert.deepEqual(conversation.taskRecordFacts(record),['No outputs are saved for this round. The affected request was blocked before execution and was not submitted for generation. See task details for the reason.']);
    assert.deepEqual(conversation.taskRecordFacts({...record,sources:[source],issues:[{...issue,code:'REFERENCE_COVERAGE_SOURCES_REQUIRED',phase:'review',submission:'unknown'}]}),[
      'No outputs are saved for this round. The plan, inputs, or check requirements still need work. See task details for the reason.',
      'The reference checks are incomplete. You can keep using the materials already saved.',
    ]);
  }finally{setLocale('zh-CN',{persist:false});}
});

test('saved-result checks remain available for positive output counts',()=>{
  const record:ActivityDetail={...activity,status:'needs_plan',outputCount:2,delivery:{status:'needs_plan',goalId:'goal',scopeHash:'',items:[],issues:[]}};
  assert.deepEqual(conversation.taskRecordFacts(record),['已有结果的检查记录还不完整。']);
  assert.deepEqual(conversation.taskRecordFacts({...record,status:'not_checked'}),['已有结果的检查记录还不完整。']);
  const output:ActivityDetail['outputs'][number]={id:'earlier',kind:'file',assetId:'earlier',version:1,filename:'earlier.png',mimeType:'image/png',url:'/assets',missing:false,checks:[]};
  assert.deepEqual(conversation.taskRecordFacts({...record,outputCount:0,outputs:[output]}),['已保存一项成果，可在任务详情中查看。','已保存的文件仍可查看，本轮尚无交付成果。请在任务详情查看当前计划、输入与检查要求。']);
  assert.deepEqual(conversation.taskRecordFacts({...record,outputCount:0,outputs:[{...output,kind:'text',value:'an obsolete note'}]}),['本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。']);
  assert.deepEqual(conversation.taskRecordFacts({...record,outputCount:0,outputs:[{...output,missing:true}]}),['部分成果文件已无法打开。','本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。']);
  assert.deepEqual(conversation.taskRecordFacts({...record,outputCount:0,currentInputsChanged:true}),['当前画布输入已变化，需按最新输入核对计划与要求。','本轮尚无已保存成果。计划、输入或检查要求仍需完善，请在任务详情查看具体原因。']);
});

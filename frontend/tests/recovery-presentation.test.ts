import test from 'node:test';import assert from 'node:assert/strict';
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

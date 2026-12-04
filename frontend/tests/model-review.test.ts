import test from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../src/model-settings.ts';
import * as sources from '../src/result-sources.ts';
import {imageConstraints,imageSizeError} from '../src/node-validation.ts';
const settings=(bindings:any,version=0):any=>({version,bindings,catalog:{profiles:[],defaults:bindings},checks:[]});
const original={main:'a',vision:'v',imageGenerate:'i',imageEdit:'follow_image_generate'};
const loaded=()=>model.modelReducer(model.modelReducer(model.initialModelState,{type:'load',seq:1}),{type:'loaded',seq:1,value:settings(original)});
test('pristine refresh adopts changes from another tab without phantom edits',()=>{
 let s=model.modelReducer(loaded(),{type:'load',seq:2});s=model.modelReducer(s,{type:'loaded',seq:2,value:settings({...original,main:'b'},1)});
 assert.equal(s.draft?.main,'b');assert.equal(s.conflict,false);assert(model.sameBindings(s.draft,s.base!.bindings));
});
test('independent remote edits merge while only genuine same-purpose collisions require confirmation',()=>{
 let s=model.modelReducer(loaded(),{type:'change',purpose:'imageEdit',value:null});
 s=model.modelReducer(s,{type:'load',seq:2});s=model.modelReducer(s,{type:'loaded',seq:2,value:settings({...original,main:'b'},1)});
 assert.equal(s.draft?.main,'b');assert.equal(s.draft?.imageEdit,null);assert.equal(s.conflict,false);
 s=model.modelReducer(s,{type:'load',seq:3});s=model.modelReducer(s,{type:'loaded',seq:3,value:settings({...original,main:'b',imageEdit:'i'},2)});
 assert.equal(s.conflict,true);assert.equal(s.draft?.imageEdit,null);
});
test('historical check identity comes from its snapshot and detects changed revisions',()=>{
 const old={id:'a',label:'Original label',model:'old-model',revision:'a'.repeat(64)},current={...old,label:'New label',model:'new-model',revision:'b'.repeat(64)};
 const identity=model.checkIdentity({profileId:'a',capability:'tools',snapshot:{profiles:{main:old}}} as any,{profiles:[current]} as any);
 assert.equal(identity.label,'Original label');assert.equal(identity.model,'old-model');assert.equal(identity.stale,true);
});
test('administrator-declared preset limits remain enforced without official Ark ranges',()=>{
 const limits=imageConstraints({capabilities:{imageConstraints:{verified:false,supportedSizes:['auto','1024x1024'],allowCustomSize:false}}} as any);
 assert(limits);assert.equal(imageSizeError('auto',limits),undefined);assert(imageSizeError('2K',limits));
});
test('a saved image uses its own receipt when a later submission from the same node becomes unknown',()=>{
 const good={requestedProvider:'openai',requestedModel:'first-model',reportedModel:'first-reported',evidenceBoundary:'provider_request',referenceHashes:[],referenceCount:0,userPrompt:'first',effectivePrompt:'first',size:'1024x1024',submission:'sent',providerRequestId:'first-request'};
 const record={id:'batch',taskId:'t',nodeId:'n',modelReceipt:{...good,submission:'unknown',providerRequestId:'second-request'},outputs:{images:[{assetId:'a'},{assetId:'b'}]}};
 const asset={id:'a',taskId:'t',nodeId:'n',metadata:{modelReceipt:good}};
 assert.deepEqual(sources.resultModelReceipt(asset as any,record as any),good);
 assert.equal(sources.resultModelReceipt({...asset,metadata:{}} as any,record as any),undefined);
 assert.equal(sources.resultModelReceipt({...asset,metadata:{modelReceipt:{apiKey:'bad'}}} as any,record as any),undefined);
 assert.equal(sources.resultModelReceipt({...asset,metadata:{}} as any,{...record,status:'unknown',config:{count:2},outputs:{images:[{assetId:'a'}]}} as any),undefined);
});

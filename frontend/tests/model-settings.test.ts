import test from 'node:test';
import assert from 'node:assert/strict';
import {initialModelState,modelReducer,modelChoices,selectionErrors,checkBudget,receiptSummary} from '../src/model-settings.ts';
import type {ModelSettings,ModelProfile,ModelReceipt} from '../src/generated/contracts';
const profile=(id:string,capabilities:Record<string,unknown>,apiFlavor='chat_completions'):ModelProfile=>({id,label:id,connectionId:'direct',connectionRevision:'a',revision:'a',provider:'openai',mode:'direct',baseUrl:'https://example.invalid/v1',gateway:{},model:id,apiFlavor,capabilitySource:'administrator',capabilities,available:true});
const profiles=[profile('main',{tools:'supported',vision:'unsupported'}),profile('vision',{vision:'supported'}),profile('image',{generate:'supported',edit:'supported',references:'supported'},'openai_images')];
const settings=(version=0):ModelSettings=>({version,bindings:{main:'main',vision:'vision',imageGenerate:'image',imageEdit:'follow_image_generate'},catalog:{schemaVersion:1,revision:'a',profiles,defaults:{main:'main',vision:'vision',imageGenerate:'image',imageEdit:'follow_image_generate'},legacy:false,managerUrl:null},checks:[]});
const loaded=()=>modelReducer(modelReducer(initialModelState,{type:'load',seq:1}),{type:'loaded',seq:1,value:settings()});
test('refresh and locale rerenders preserve unsaved model choices',()=>{
 let s=modelReducer(loaded(),{type:'change',purpose:'imageEdit',value:null});
 s=modelReducer(s,{type:'load',seq:2});s=modelReducer(s,{type:'loaded',seq:2,value:settings()});
 assert.equal(s.draft?.imageEdit,null);assert.equal(s.conflict,false);
});
test('stale async responses cannot replace the newest settings or draft',()=>{
 let s=modelReducer(loaded(),{type:'load',seq:3});s=modelReducer(s,{type:'loaded',seq:2,value:settings(7)});
 assert.equal(s.base?.version,0);assert.equal(s.loading,true);
});
test('CAS conflict keeps all edits and requires explicit confirmation against latest version',()=>{
 let s=modelReducer(loaded(),{type:'change',purpose:'imageEdit',value:null});
 s=modelReducer(s,{type:'load',seq:2});s=modelReducer(s,{type:'loaded',seq:2,value:{...settings(1),bindings:{...settings().bindings,imageEdit:'image'}}});
 assert.equal(s.conflict,true);assert.equal(s.draft?.imageEdit,null);assert.equal(s.base?.version,1);
 s=modelReducer(s,{type:'acknowledge'});assert.equal(s.conflict,false);
});
test('save completion does not discard edits made after submission',()=>{
 let s=loaded(),sent={...s.draft!};s=modelReducer(s,{type:'change',purpose:'imageEdit',value:null});
 s=modelReducer(s,{type:'saved',sent,value:settings(1)});
 assert.equal(s.draft?.imageEdit,null);assert.equal(s.base?.version,1);
});
test('selector rejects wrong API forms, unavailable keys and incompatible follow choices',()=>{
 assert.deepEqual(modelChoices(profiles,'main').map(p=>p.id),['main']);
 assert.deepEqual(modelChoices(profiles,'imageGenerate').map(p=>p.id),['image']);
 assert.equal(modelChoices([{...profiles[2],available:false}],'imageEdit').length,0);
 assert.ok(selectionErrors({...settings().bindings,vision:'follow_main'},settings().catalog).vision);
 assert.deepEqual(selectionErrors(settings().bindings,settings().catalog),{});
 assert.deepEqual(selectionErrors({main:null,vision:null,imageGenerate:null,imageEdit:null},settings().catalog),{});
});
test('real checks require bounded explicit budgets; local checks make zero calls',()=>{
 assert.equal(checkBudget('tools',true),2);assert.equal(checkBudget('references',true),1);assert.equal(checkBudget('edit',false),0);
});
test('receipt keeps requested and reported identities distinct and never invents upstream proof',()=>{
 const r:ModelReceipt={requestedProvider:'openai',requestedModel:'route-image',reportedModel:null,evidenceBoundary:'gateway_request',referenceCount:2,referenceHashes:['a'.repeat(64),'b'.repeat(64)],userPrompt:'user',effectivePrompt:'user + constraints',size:'1024x1024',submission:'sent'};
 assert.deepEqual(receiptSummary(r),{requested:'openai / route-image',reported:null,boundary:'gateway_request',references:2,submission:'sent'});
 assert.equal(receiptSummary(undefined),undefined);
});

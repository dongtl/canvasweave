import {test} from "node:test";
import assert from "node:assert/strict";
import {prepareChatAttempt} from "../src/chat-request.ts";
import {conversationProgress} from "../src/conversation.ts";
import {getLocale,setLocale} from '../src/i18n.ts';

test('chat captures its initial language and preserves it after an uncertain receipt',()=>{
  const old=getLocale();
  try {
    setLocale('en',{persist:false});
    const input={message:'请保留这段原文',nodeIds:['image']};
    const first=prepareChatAttempt(undefined,input);
    assert.equal(first.request.locale,'en');
    setLocale('zh-CN',{persist:false});
    assert.equal(prepareChatAttempt(first,input),first);
    assert.equal(first.request.locale,'en');
    assert.equal(first.request.message,input.message);
    assert.equal(prepareChatAttempt(undefined,input).request.locale,'zh-CN');
  } finally {setLocale(old,{persist:false});}
});

test("uncertain chat retry retains admission ID and the exact selected historical version",()=>{
  const input={message:"换背景",nodeIds:["image"],contextRefs:[{assetId:"original-v1",version:1}]};
  const first=prepareChatAttempt(undefined,input);
  assert.equal(prepareChatAttempt(first,structuredClone(input)).request.requestId,first.request.requestId);
  input.contextRefs[0].version=2;
  assert.equal(first.request.contextRefs![0].version,1,"Draft mutations cannot alter the already submitted request");
  assert.notEqual(prepareChatAttempt(first,input).request.requestId,first.request.requestId);
});
test("out-of-order same-name tools settle by call ID and retain their execution links",()=>{
  const make=(id:string,type:string,toolCallId:string,relatedRunId?:string)=>({id,taskId:"t",runId:"r",sequence:Number(id),createdAt:"2026-01-01",type,toolName:"run_nodes",toolCallId,relatedRunId});
  const events=[make("1","tool.started","a"),make("2","tool.started","b"),make("3","tool.completed","b","run-b"),make("4","tool.failed","a")];
  const progress=conversationProgress(events as never,[],[]);
  assert.equal(progress[0].tools[0].status,"failed");
  assert.equal(progress[0].tools[1].status,"completed");
  assert.equal(progress[0].tools[1].relatedRunId,"run-b");
});
test("same text and file addressed to different output slots starts a distinct chat attempt",()=>{
  const ref={assetId:"shared",version:15};
  const input={message:"只改选中的那张",nodeIds:["source"],contextRefs:[ref],canvasContext:[{contentId:"first",...ref}]};
  const first=prepareChatAttempt(undefined,input);
  assert.equal(prepareChatAttempt(first,input).request.requestId,first.request.requestId);
  const second=prepareChatAttempt(first,{...input,canvasContext:[{contentId:"second",...ref}]});
  assert.notEqual(first.request.requestId,second.request.requestId);
});

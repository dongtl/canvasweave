import test from 'node:test';
import assert from 'node:assert/strict';
import {conversationProgress} from '../src/conversation.ts';
import type {ConversationEvent} from '../src/generated/contracts.ts';

test('已验证的解决关联把原失败标为已处理，保留原原因',()=>{
  const base={taskId:'p',runId:'r',createdAt:'2026-12-03T00:00:00Z',toolName:'run_nodes'};
  const events:ConversationEvent[]=[{...base,id:'a',type:'tool.failed',sequence:1,toolCallId:'old',problem:{code:'REVISION_CONFLICT',message:'版本变化',submission:'not_sent',scope:'s'}},
    {...base,id:'b',type:'tool.completed',sequence:2,toolCallId:'new',resolvesToolCallIds:['old'],resolutionScope:'s'}];
  const progress=conversationProgress(events,[],[]);assert.equal(progress[0].tools[0].status,'resolved');assert.equal(progress[0].tools[0].text,'版本变化');
  events[1].resolutionScope='other';assert.equal(conversationProgress(events,[],[])[0].tools[0].status,'failed');
});

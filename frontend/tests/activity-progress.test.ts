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

test('画布修改的已保存解决回执在处理经过中标记原失败已处理',()=>{
  for(const toolName of ['patch_workflow','bind_input','connect_ports']) {
    const base={taskId:'p',runId:'r',createdAt:'2026-12-08T00:00:00Z',toolName};
    const events:ConversationEvent[]=[
      {...base,id:'bad',type:'tool.failed',sequence:1,toolCallId:'bad-call',problem:{code:'INVALID_ASSET',message:'引用版本不匹配',submission:'not_sent',scope:'same-scope'}},
      {...base,id:'fixed',type:'tool.completed',sequence:2,toolCallId:'fixed-call',commandId:'saved-command',resolvesToolCallIds:['bad-call'],resolutionScope:'same-scope'},
    ];
    const tools=conversationProgress(events,[],[])[0].tools;
    assert.equal(tools[0].status,'resolved',toolName);
    assert.equal(tools[0].text,'引用版本不匹配');
    assert.equal(tools[1].status,'completed');
  }
});

test('读取、不同工具或范围、缺回执以及未知结果不会消除画布失败',()=>{
  const base={taskId:'p',runId:'r',createdAt:'2026-12-08T00:00:00Z',toolName:'bind_input'};
  const failure:ConversationEvent={...base,id:'bad',type:'tool.failed',sequence:1,toolCallId:'bad-call',problem:{code:'INVALID_ASSET',message:'引用错误',submission:'not_sent',scope:'same-scope'}};
  const completed:ConversationEvent={...base,id:'fixed',type:'tool.completed',sequence:2,toolCallId:'fixed-call',commandId:'saved-command',resolvesToolCallIds:['bad-call'],resolutionScope:'same-scope'};
  for(const replacement of [
    {...completed,toolName:'get_latest_task'},
    {...completed,toolName:'patch_workflow'},
    {...completed,resolutionScope:'other-scope'},
    {...completed,commandId:undefined},
  ])assert.equal(conversationProgress([failure,replacement],[],[])[0].tools[0].status,'failed');
  const unknown={...failure,problem:{...failure.problem!,submission:'unknown' as const}};
  assert.equal(conversationProgress([unknown,completed],[],[])[0].tools[0].status,'failed');
});

test('恢复回合的限定解决回执只处理指定父回合中的失败',()=>{
  const base={taskId:'p',createdAt:'2026-12-08T00:00:00Z',toolName:'bind_input'};
  const events:ConversationEvent[]=[
    {...base,runId:'parent',id:'parent-bad',type:'tool.failed',sequence:1,toolCallId:'reused-call',problem:{code:'INVALID_ASSET',message:'父回合引用错误',submission:'not_sent',scope:'scope'}},
    {...base,runId:'resume',id:'current-bad',type:'tool.failed',sequence:2,toolCallId:'reused-call',problem:{code:'INVALID_ASSET',message:'当前回合另一错误',submission:'not_sent',scope:'scope'}},
    {...base,runId:'resume',id:'correction',type:'tool.completed',sequence:3,toolCallId:'fixed',commandId:'verified-command',resolutionScope:'scope',resolvesToolCalls:[{runId:'parent',toolCallId:'reused-call'}]},
  ];
  const groups=conversationProgress(events,[],[]);
  assert.equal(groups[0].tools[0].status,'resolved');
  assert.equal(groups[0].tools[0].text,'父回合引用错误');
  assert.equal(groups[1].tools[0].status,'failed');
  assert.equal(groups[1].tools[1].status,'completed');
  events[0].problem!.submission='unknown';
  assert.equal(conversationProgress(events,[],[])[0].tools[0].status,'failed');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {activitySources,projectActivity,type ActivityData} from '../src/activity.js';
import type {Asset,ConversationEvent} from '../src/contracts.js';
const time='2026-12-03T00:00:00Z';
function fixture():ActivityData {
  const source=(id:string):Asset=>({id,taskId:'p',kind:'source',filename:id+'.png',version:1,mimeType:'image/png',url:'/api/assets/'+id+'/file',createdAt:time,metadata:{storage:{sha256:id.padEnd(64,'0')}}});
  const refs=['a','b','c','d','e'].map(assetId=>({assetId,version:1,sha256:assetId.padEnd(64,'0')}));
  return {task:{id:'p',title:'项目',requirement:'项目',graph:{schemaVersion:2,nodes:[],edges:[]},revision:0,messages:[],createdAt:time,updatedAt:time},goals:[{id:'g',taskId:'p',parentRunId:'r',requirement:'本次要求',status:'completed',plan:[],constraints:[],resumeCount:0,createdAt:time,updatedAt:time}],currentGoalId:'g',reports:{},events:[],workspaceEvents:[],
    runs:[{id:'r',taskId:'p',goalId:'g',operation:'execute',status:'succeeded',inputRevision:0,createdAt:time,updatedAt:time}],
    records:[{id:'n',runId:'r',taskId:'p',nodeId:'image',nodeType:'image.generate',definitionVersion:1,status:'succeeded',inputs:{references:refs.map(({assetId,version})=>({assetId,version}))},outputs:{images:[{assetId:'out',version:1}]},startedAt:time}],
    assets:[...refs.map(r=>source(r.assetId)),source('unused'),{...source('out'),kind:'generated',nodeId:'image',metadata:{nodeRunId:'n',executionEvidence:{nodeRunId:'n',submission:'sent',attemptId:'n:1',referenceAssets:refs}}}]};
}
test('逐成果确认五张实际提交的原图，与仅上传素材分开',()=>{
  const d=fixture();const result=projectActivity(d,d.goals[0]);
  const used=result.sources.filter(s=>s.role==='image_input');assert.equal(used.length,5);
  assert(used.every(s=>s.outputAssetIds.includes('out')));
  assert.equal(result.sources.find(s=>s.assetId==='unused')?.role,'uploaded');
});
test('错误版本或哈希、只有输入绑定、仅看图均不能冒充图像提交',()=>{
  const d=fixture();d.assets[0].version=2;d.assets[1].metadata.storage={sha256:'f'.repeat(64)};
  let result=projectActivity(d,d.goals[0]);assert.equal(result.sources.filter(s=>s.role==='image_input').length,3);
  delete d.assets.at(-1)!.metadata.executionEvidence;
  result=projectActivity(d,d.goals[0]);assert.equal(result.sources.filter(s=>s.role==='image_input').length,0);
  d.records[0].nodeType='llm';result=projectActivity(d,d.goals[0]);assert.equal(result.sources.filter(s=>s.role==='image_input').length,0);
});
test('三条前置拒绝只由同范围实际提交的成功回执解决，保留原事件',()=>{
  const d=fixture();
  d.events=[1,2,3].map(i=>({id:'e'+i,taskId:'p',runId:'r',type:'tool.failed',toolName:'run_nodes',toolCallId:'call'+i,sequence:i,createdAt:time,problem:{code:'REVISION_CONFLICT',message:'画布版本变化',submission:'not_sent',scope:'scope'}} as ConversationEvent));
  d.events.push({id:'ok',taskId:'p',runId:'r',type:'tool.completed',toolName:'run_nodes',toolCallId:'accepted',relatedRunId:'child',sequence:4,createdAt:time,resolvesToolCallIds:['call1','call2','call3'],resolutionScope:'scope'});
  let result=projectActivity(d,d.goals[0]);assert.equal(result.resolvedIssueCount,3);assert.equal(result.pendingIssueCount,0);assert.equal(result.issues.length,3);
  d.events[3].resolutionScope='another';result=projectActivity(d,d.goals[0]);assert.equal(result.resolvedIssueCount,0);
  d.events[3].resolutionScope='scope';d.events[0].problem!.submission='unknown';result=projectActivity(d,d.goals[0]);assert.equal(result.resolvedIssueCount,2);
});
test('activity issues preserve read and write tool names when submission is unknown',()=>{
  const d=fixture();
  d.events=['get_latest_task','read_workspace_document','patch_workflow'].map((toolName,index)=>({
    id:'unknown-'+index,taskId:'p',runId:'r',type:'tool.failed',toolName,toolCallId:'call-'+index,sequence:index+1,createdAt:time,
    problem:{code:'TOOL_FAILED',message:'Tool outcome is unavailable',submission:'unknown',scope:'a'.repeat(64)},
  }));
  const issues=projectActivity(d,d.goals[0]).issues;
  assert.deepEqual(issues.map(issue=>({toolName:issue.toolName,submission:issue.submission})),[
    {toolName:'get_latest_task',submission:'unknown'},
    {toolName:'read_workspace_document',submission:'unknown'},
    {toolName:'patch_workflow',submission:'unknown'},
  ]);
});
test('成果计数不把历史版本当成额外交付，默认显示本次检查对应版本',()=>{
  const d=fixture();const old={...d.assets.at(-1)!,id:'past',version:1};d.assets.push(old);
  d.assets.find(a=>a.id==='out')!.version=2;
  d.records.unshift({...d.records[0],id:'old-record',outputs:{images:[{assetId:'past',version:1}]}});
  d.reports.g={goalId:'g',acceptanceRevision:1,scopeHash:'s',requirementsHash:'r',status:'ready',requirements:[],issues:[],batches:[],items:[{id:'result',description:'成果',status:'ready',findings:[],checks:[],outputs:[{nodeId:'image',output:'images',assetId:'out',version:2}]}]};
  const result=projectActivity(d,d.goals[0]);assert.equal(result.outputCount,1);assert.equal(result.outputs[0].assetId,'out');assert.equal(result.outputs.length,2);
});
test('节点输入摘录来自该成果的执行记录并去掉敏感内容',()=>{
  const d=fixture();d.records[0].inputs.prompt='本次节点要求 api_key=secret';
  const output=projectActivity(d,d.goals[0]).outputs[0];assert.match(output.nodePrompt!,/本次节点要求/);assert.equal(output.nodePrompt!.includes('secret'),false);
});
test('历史成果被复用时仍能核对原始五图，并明确不是本轮再次提交',()=>{
  const d=fixture();d.runs[0].goalId='previous';d.runs.push({...d.runs[0],id:'new-chat',goalId:'g',operation:'chat'});
  d.records.unshift({...d.records[0],id:'reused-record',runId:'new-chat'});
  for(const source of d.assets.slice(0,5))source.kind='generated';
  d.reports.g={goalId:'g',acceptanceRevision:1,scopeHash:'s',requirementsHash:'r',status:'ready',requirements:[],issues:[],batches:[],items:[{id:'reuse',description:'复用结果',status:'ready',findings:[],checks:[],outputs:[{nodeId:'image',output:'images',assetId:'out',version:1}]}]};
  const result=projectActivity(d,d.goals[0]);const sources=result.sources.filter(s=>s.role==='image_input');
  assert.equal(sources.length,5);assert(sources.every(s=>/原生成|复用/.test(s.evidence)));
});
test('无关画布新增不使旧成果过期，但实际生成输入变化会提示',()=>{
  const d=fixture();d.task.graph.nodes=[{id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'配图',prompt:'原输入'}}];
  d.closures={g:{closedAt:time,goal:structuredClone(d.goals[0]),graph:structuredClone(d.task.graph)}};
  d.task.graph.nodes.push({id:'unrelated',type:'input',position:{x:0,y:0},data:{label:'另一任务'}});
  assert.equal(projectActivity(d,d.goals[0]).currentInputsChanged,false);
  d.task.graph.nodes[0].data.prompt='修改后的输入';assert.equal(projectActivity(d,d.goals[0]).currentInputsChanged,true);
});
test('用户交付清单区分最终与过程成果时，详情默认先展示最终成果',()=>{
  const d=fixture();d.assets.push({...d.assets.at(-1)!,id:'final',nodeId:'final-node'});
  d.records.push({...d.records[0],id:'final-record',nodeId:'final-node',outputs:{images:[{assetId:'final',version:1}]}});
  const items=[{id:'source',description:'过程图',role:'intermediate' as const,mediaType:'image',expectedCount:1,production:'independent' as const,checks:[]},{id:'final',description:'最终成果',role:'final' as const,mediaType:'image',expectedCount:1,production:'independent' as const,checks:[]}];
  d.goals[0].acceptance={schemaVersion:1,revision:1,sourceMessageIds:[],items,bindings:[]};
  d.reports.g={goalId:'g',acceptanceRevision:1,scopeHash:'s',requirementsHash:'r',status:'ready',requirements:[],issues:[],batches:[],items:items.map(i=>({id:i.id,description:i.description,status:'ready',findings:[],checks:[],outputs:[{nodeId:i.id==='final'?'final-node':'image',output:'images',assetId:i.id==='final'?'final':'out',version:1}]}))};
  const result=projectActivity(d,d.goals[0]);assert.equal(result.outputs[0].assetId,'final');assert.equal(result.outputs[0].role,'final');
});

test('文本来源须沿捕获的引用链匹配实际输入，读取或断链不能冒充采用',()=>{
  const d=fixture();delete d.assets.at(-1)!.metadata.executionEvidence;
  const image=d.records[0];image.inputs={prompt:'layout based on document'};
  const base={...image,outputs:undefined};
  d.records.push({...base,id:'extract-record',nodeId:'extract',nodeType:'document.extract',inputs:{files:[{assetId:'a',version:1}]},outputs:{text:'document body'}},
    {...base,id:'llm-record',nodeId:'llm',nodeType:'llm',inputs:{prompt:'document body'},outputs:{text:'layout based on document'}});
  d.captured=new Map([['r',{schemaVersion:2,nodes:[
    {id:'image',type:'image.generate',position:{x:0,y:0},data:{label:'图片',inputsValues:{prompt:{type:'ref',content:['llm','text']}}}},
    {id:'llm',type:'llm',position:{x:0,y:0},data:{label:'文本处理',inputsValues:{prompt:{type:'template',content:'{{extract.text}}'}}}},
    {id:'extract',type:'document.extract',position:{x:0,y:0},data:{label:'资料读取'}}
  ],edges:[]}]]);
  let result=projectActivity(d,d.goals[0]);let source=result.sources.find(s=>s.assetId==='a')!;
  assert.equal(source.role,'text_input');assert.deepEqual(source.outputAssetIds,['out']);
  assert.equal(result.sources.filter(s=>s.role==='image_input').length,0);
  image.inputs.prompt='unrelated prompt';result=projectActivity(d,d.goals[0]);source=result.sources.find(s=>s.assetId==='a')!;
  assert.equal(source.role,'read');assert.deepEqual(source.outputAssetIds,[]);
  image.inputs.prompt='layout based on document';d.captured.clear();result=projectActivity(d,d.goals[0]);
  assert.equal(result.sources.find(s=>s.assetId==='a')!.role,'read');
});

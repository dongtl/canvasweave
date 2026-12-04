import test from 'node:test';
import assert from 'node:assert/strict';
import type {Asset,NodeRun,Run,ActivityDetail} from '../src/generated/contracts';
import {resultRecord,resultActivityId,resultSources,isTextOnlyResult} from '../src/result-sources.ts';

const asset=(id:string,extra:Partial<Asset>={}):Asset=>({id,taskId:'task',kind:'generated',filename:id+'.png',mimeType:'image/png',nodeId:'node',createdAt:'2026-12-04T00:00:00Z',metadata:{},...extra});
const record=(id:string,assetId:string,extra:Partial<NodeRun>={}):NodeRun=>({id,taskId:'task',runId:'run-'+id,nodeId:'node',nodeType:'image.generate',status:'succeeded',startedAt:'2026-12-04T00:00:00Z',inputs:{},outputs:{images:[{assetId}]},...extra});
const run=(id:string,extra:Partial<Run>={}):Run=>({id,taskId:'task',operation:'execute',status:'succeeded',createdAt:'2026-12-04T00:00:00Z',updatedAt:'2026-12-04T00:00:00Z',...extra});

test('来源匹配精确图片及原记录，不借用同节点较新执行',()=>{
  const old=record('old','old'),current=record('new','new');
  assert.equal(resultRecord(asset('old',{metadata:{executionEvidence:{nodeRunId:'old'}}}),[current,old]),old);
  assert.equal(resultRecord(asset('old'),[current,old]),old);
});
test('明确记录指针失效、输出或节点不匹配时不猜测其他记录',()=>{
  const good=record('good','old');
  assert.equal(resultRecord(asset('old',{metadata:{executionEvidence:{nodeRunId:'missing'}}}),[good]),undefined);
  assert.equal(resultRecord(asset('old',{metadata:{nodeRunId:'wrong'}}),[record('wrong','new'),good]),undefined);
  assert.equal(resultRecord(asset('old',{metadata:{nodeRunId:'wrong'}}),[record('wrong','old',{nodeId:'other'}),good]),undefined);
  assert.equal(resultRecord(asset('old',{metadata:{nodeRunId:'good',executionEvidence:{nodeRunId:null}}}),[good]),undefined);
});
test('无指针时仅接受唯一的同项目产生记录',()=>{
  assert.equal(resultRecord(asset('old'),[record('a','old'),record('b','old')]),undefined);
  assert.equal(resultRecord(asset('old'),[record('a','old',{taskId:'other'})]),undefined);
  assert.equal(resultRecord(asset('old'),[]),undefined);
});
test('同一图片在多个画布位置复用时仍按文件身份定位原执行',()=>{
  const original=record('original','same');
  assert.equal(resultRecord(asset('same'),[record('unrelated','other'),original]),original);
});
test('来源详情沿实际父运行定位目标，人工独立运行保留legacy身份',()=>{
  assert.equal(resultActivityId(record('child','image'),[run('run-child',{parentRunId:'parent'}),run('parent',{goalId:'goal'})]),'goal:goal');
  assert.equal(resultActivityId(record('solo','image'),[run('run-solo')]),'legacy:run-solo');
  assert.equal(resultActivityId(record('child','image'),[run('run-child',{parentRunId:'parent'}),run('parent')]),'legacy:parent');
});
test('历史运行缺失、跨项目或父链成环时明确无法定位',()=>{
  const r=record('a','image');
  assert.equal(resultActivityId(undefined,[]),undefined);
  assert.equal(resultActivityId(r,[]),undefined);
  assert.equal(resultActivityId(r,[run('run-a',{taskId:'other',goalId:'wrong'})]),undefined);
  assert.equal(resultActivityId(r,[run('run-a',{parentRunId:'missing'})]),undefined);
  assert.equal(resultActivityId(r,[run('run-a',{parentRunId:'b'}),run('b',{parentRunId:'run-a'})]),undefined);
});
test('仅显示选中结果的输入，读取记录分开展示且不提升为输入证据',()=>{
  const used={assetId:'ref',role:'image_input',outputAssetIds:['old']};
  const text={assetId:'copy',role:'text_input',outputAssetIds:['old']};
  const read={assetId:'doc',role:'read',outputAssetIds:[]};
  const wrong={assetId:'other',role:'image_input',outputAssetIds:['new']};
  const detail={outputs:[{assetId:'old'}],sources:[used,text,read,wrong,{...read,assetId:'ref'}]} as ActivityDetail;
  assert.deepEqual(resultSources(detail,'old'),{used:[used,text],read:[read]});
  assert.equal(resultSources(detail,'missing'),undefined);
});
test('文生图必须有对应原记录的提交证据，缺少历史不能伪装为无参考图',()=>{
  const r=record('a','image');
  const a=asset('image',{metadata:{generationMode:'text_to_image',executionEvidence:{nodeRunId:'a',submission:'sent'}}});
  assert.equal(isTextOnlyResult(a,r),true);
  assert.equal(isTextOnlyResult(a,undefined),false);
  assert.equal(isTextOnlyResult({...a,metadata:{}},r),false);
  assert.equal(isTextOnlyResult(a,{...r,id:'wrong'}),false);
  assert.equal(isTextOnlyResult(a,{...r,inputs:{references:[{assetId:'ref'}]}}),false);
  assert.equal(isTextOnlyResult(a,{...r,inputs:{references:{assetId:'invalid'}}}),false);
});

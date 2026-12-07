import test from 'node:test';
import assert from 'node:assert/strict';
import type {NodeDefinition,WorkflowNode,CanvasImageView} from '../src/generated/contracts';
import type {Snapshot} from '../src/api';
import * as downstream from '../src/downstream-binding.ts';
const {downstreamChoices,applyDownstream,captureDownstream,sourceContextError,validateDownstream,downstreamReady}=downstream;
import {operationEdges} from '../src/operation-recipes.ts';

const text={type:'string'},file={type:'object',properties:{assetId:text},required:['assetId']},files={type:'array',items:file};
const definition=(type:string,inputs:Record<string,unknown>,outputs:Record<string,unknown>,config:Record<string,unknown>={}):NodeDefinition=>({type,version:1,label:type,category:'test',description:'fixture',inputSchema:{type:'object',properties:inputs},outputSchema:{type:'object',properties:outputs},defaults:{config,inputsValues:{}}});
const src=definition('input',{},{text,files,data:{type:'object'}});
const gen=definition('image.generate',{prompt:text,references:files,size:{...text,extra:{binding:'config'}}},{images:files},{size:'1024x1024'});
const layout=definition('image.layout',{image:file,title:text,caption:text},{images:files});
const out=definition('output',{value:{}},{value:{}});
const template=definition('text.template',{template:{...text,extra:{binding:'config'}}},{text},{template:''});
const node=(type='input',data:WorkflowNode['data']={label:'source'}):WorkflowNode=>({id:'source',type,definitionVersion:1,position:{x:0,y:0},data});
const snapshot=(source:WorkflowNode,images:CanvasImageView[]=[]):Snapshot=>({task:{id:'task',graph:{schemaVersion:2,nodes:[source],edges:[]}},assets:['a','b'].map(id=>({id,taskId:'task',mimeType:'image/png'})),nodeRuns:[],canvasImages:images} as unknown as Snapshot);
const next=(type='next'):WorkflowNode=>({id:'next',type,position:{x:0,y:0},data:{label:'next',config:{untouched:true},inputsValues:{other:{type:'constant',content:'keep'}}}});

test('文字输出自动用于提示词，尺寸等config不作为数据输入',()=>{
  const source=node('text.template'),s=snapshot(source);const choices=downstreamChoices(s,{nodeId:source.id},gen,[template,gen]);
  assert.equal(choices.length,1);assert.equal(choices[0].input,'prompt');
  const bound=applyDownstream(next(),choices[0]);assert.deepEqual(bound.data.inputsValues?.prompt,{type:'ref',content:['source','text']});assert.equal(bound.data.config?.untouched,true);
});
test('通用对象不能伪装成文件引用，素材数组保留整体引用',()=>{
  const onlyData=definition('source-type',{},{data:{type:'object'}}),s=snapshot(node('source-type'));
  assert.equal(downstreamChoices(s,{nodeId:'source'},layout,[onlyData,layout]).length,0);
  const choices=downstreamChoices(snapshot(node()),{nodeId:'source'},gen,[src,gen]);
  assert.deepEqual(choices.map(c=>[c.output,c.input]),[['text','prompt'],['files','references']]);
  assert.deepEqual(applyDownstream(next(),choices[1]).data.inputsValues?.references,{type:'ref',content:['source','files']});
});
test('数组变单项必须选择有效序号，不默认截取第一张',()=>{
  const s=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[{assetId:'a'},{assetId:'b'}]}}}));
  const choices=downstreamChoices(s,{nodeId:'source'},layout,[src,layout],'image');assert.equal(choices.length,3);const choice=choices.find(c=>c.input==='image')!;assert.equal(choice.count,2);
  assert.throws(()=>applyDownstream(next(),choice),/第几项/);
  assert.throws(()=>applyDownstream(next(),choice,2),/范围/);
  assert.deepEqual(applyDownstream(next(),choice,1).data.inputsValues?.image,{type:'ref',content:['source','files','1']});
});
test('单张未执行生图节点可预先关联，唯一项自动使用索引0',()=>{
  const s=snapshot(node('image.generate',{label:'source',config:{count:1}}));
  const choice=downstreamChoices(s,{nodeId:'source'},layout,[gen,layout],'image')[0];
  assert.deepEqual(applyDownstream(next(),choice).data.inputsValues?.image,{type:'ref',content:['source','images','0']});
});
test('明确选择的画布位置保持精确索引，不混入其他节点的选择',()=>{
  const image={id:'slot',nodeId:'source',output:'files',index:1,current:{assetId:'b'}} as CanvasImageView;
  const s=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[{assetId:'a'},{assetId:'b'}]}}}),[image]);const choice=downstreamChoices(s,{nodeId:'source',contentId:'slot'},gen,[src,gen])[0];
  assert.deepEqual(applyDownstream(next(),choice).data.inputsValues?.references,{type:'collection',content:[{type:'ref',content:['source','files','1']}]});
  assert.equal(downstreamChoices(s,{nodeId:'other',contentId:'slot'},gen,[src,gen]).length,0);
  assert.equal(downstreamChoices(s,{nodeId:'source',contentId:'missing'},gen,[src,gen]).length,0);
});

function observed(value:unknown,type='output',images:CanvasImageView[]=[]){
  const s=snapshot(node(type),images);
  s.nodeRuns=[{id:'record',nodeId:'source',taskId:'task',runId:'run',nodeType:type,status:'succeeded',startedAt:'2026-12-04T00:00:00Z',inputs:{},outputs:{value}}];return s;
}
test('多态输出中的第二张图片保留索引，标量图片不附加错误索引',()=>{
  const image={id:'slot',nodeId:'source',output:'value',index:1,current:{assetId:'b'}} as CanvasImageView;
  const s=observed([{assetId:'a'},{assetId:'b'}],'output',[image]);const c={nodeId:'source',contentId:'slot'};
  assert.deepEqual(applyDownstream(next(),downstreamChoices(s,c,out,[out])[0]).data.inputsValues?.value,{type:'ref',content:['source','value','1']});
  assert.deepEqual(applyDownstream(next(),downstreamChoices(s,c,layout,[out,layout])[0]).data.inputsValues?.image,{type:'ref',content:['source','value','1']});
  const scalar=observed({assetId:'a'},'output',[{...image,index:0,current:{assetId:'a'}} as CanvasImageView]);
  assert.deepEqual(applyDownstream(next(),downstreamChoices(scalar,c,out,[out])[0]).data.inputsValues?.value,{type:'ref',content:['source','value']});
});
test('已知空列表保持数量0，不能伪装为未知并绑定不存在的项',()=>{
  const s=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[]}}}));
  const c=downstreamChoices(s,{nodeId:'source'},layout,[src,layout]).find(c=>c.input==='image')!;assert.equal(c.count,0);assert.throws(()=>applyDownstream(next(),c,998),/没有|范围/);
  const empty=observed([]);const p=downstreamChoices(empty,{nodeId:'source'},definition('pick',{item:{}},{}),[out])[0];assert.equal(p.count,0);
  const legacy=snapshot(node('input',{label:'source',config:{assetIds:['a','b']}}));assert.equal(downstreamChoices(legacy,{nodeId:'source'},layout,[src,layout]).find(c=>c.input==='image')?.count,2);
});
test('已知非图片文件不能进入图片字段，混合列表不被静默过滤',()=>{
  const s=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[{assetId:'pdf'},{assetId:'a'}]}}}));
  s.assets.push({id:'pdf',taskId:'task',mimeType:'application/pdf'} as never);
  assert.equal(downstreamChoices(s,{nodeId:'source'},gen,[src,gen]).some(c=>c.input==='references'),false);
  const c=downstreamChoices(s,{nodeId:'source'},layout,[src,layout]).find(c=>c.input==='image')!;
  assert.throws(()=>applyDownstream(next(),c,0),/不是图片/);assert.deepEqual(applyDownstream(next(),c,1).data.inputsValues?.image,{type:'ref',content:['source','files','1']});
  const doc=definition('document.extract',{files},{text});assert(downstreamChoices(s,{nodeId:'source'},doc,[src,doc]).some(c=>c.input==='files'));
  const zip=definition('tool.export',{files},{file});assert.equal(downstreamChoices(snapshot(node('tool.export')),{nodeId:'source'},gen,[zip,gen]).length,0);
});
test('冻结来源身份，类型、版本、输入变化和选图变化都要求重新选择',()=>{
  const s=snapshot(node('text.template',{label:'source',config:{template:'a'}}));const context=captureDownstream(s,'source');
  assert.equal(sourceContextError(s,context),'');const renamed=snapshot({...s.task.graph.nodes[0],position:{x:900,y:9},data:{...s.task.graph.nodes[0].data,label:'renamed'}});assert.equal(sourceContextError(renamed,context),'');
  for(const changed of [{...s.task.graph.nodes[0],type:'llm'},{...s.task.graph.nodes[0],definitionVersion:2},{...s.task.graph.nodes[0],data:{label:'source',config:{template:'b'}}}])assert.match(sourceContextError(snapshot(changed),context),/变化/);
  const image={id:'slot',nodeId:'source',output:'files',index:0,current:{assetId:'a',assetVersion:1}} as CanvasImageView;
  const selected=snapshot(node(),[image]),pin=captureDownstream(selected,'source','slot');
  assert.equal(sourceContextError(selected,pin),'');selected.canvasImages[0]={...image,current:{...image.current,assetId:'b'}};assert.match(sourceContextError(selected,pin),/图片已变化/);
  selected.canvasImages[0]={...image,current:{...image.current,assetVersion:2}};assert.match(sourceContextError(selected,pin),/图片已变化/);
});
test('提交刷新后重新检查来源和范围，不能重基到已经缩短的列表',()=>{
  const s=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[{assetId:'a'},{assetId:'b'}]}}}));const context=captureDownstream(s,'source');const choice=downstreamChoices(s,context,layout,[src,layout]).find(c=>c.input==='image')!;
  validateDownstream(s,context,layout,[src,layout],choice,1);
  const changed=snapshot(node('input',{label:'source',inputsValues:{files:{type:'constant',content:[{assetId:'a'}]}}}));assert.throws(()=>validateDownstream(changed,context,layout,[src,layout],choice,1),/变化|范围/);
});
test('含引用的input需要已执行结果，纯常量input可合成输出',()=>{
  const s=snapshot(node('input',{label:'source',inputsValues:{text:{type:'ref',content:['other','text']}}}));assert.equal(downstreamReady(s,{nodeId:'source'},'text'),false);
  const constant=snapshot(node('input',{label:'source',inputsValues:{text:{type:'constant',content:'ready'}}}));assert.equal(downstreamReady(constant,{nodeId:'source'},'text'),true);
});
test('标量可组合为列表，补充来源保持顺序且不改源节点',()=>{
  const single=definition('single',{},{file}),source=node('single');const before=JSON.stringify(source);
  const choice=downstreamChoices(snapshot(source),{nodeId:'source'},gen,[single,gen])[0];
  const bound=applyDownstream(next(),choice,undefined,'',[{type:'ref',content:['other','images','1']}]);
  assert.deepEqual(bound.data.inputsValues?.references,{type:'collection',content:[{type:'ref',content:['source','file']},{type:'ref',content:['other','images','1']}]});assert.equal(JSON.stringify(source),before);
});
test('模板渲染明确使用模板引用，其余配置字段不猜测绑定',()=>{
  const choice=downstreamChoices(snapshot(node('text.template')),{nodeId:'source'},template,[template])[0];
  assert.equal(choice.binding,'config');assert.equal(applyDownstream(next(),choice).data.config?.template,'{{source.text}}');
  const unsafe={...node('text.template'),id:'source.with.dot'};assert.equal(downstreamChoices(snapshot(unsafe),{nodeId:unsafe.id},template,[template]).length,0);
});
test('多种来源保留歧义，来源已移除或类型不匹配时不给无效绑定',()=>{
  assert.equal(downstreamChoices(snapshot(node()),{nodeId:'source'},out,[src,out]).length,3);
  assert.equal(downstreamChoices(snapshot(node()),{nodeId:'missing'},out,[src,out]).length,0);
  const bool=definition('bool',{},{value:{type:'boolean'}});assert.equal(downstreamChoices(snapshot(node('bool')),{nodeId:'source'},gen,[bool,gen]).length,0);
});
test('条件分支必须显式选择，关联通过现有边校验而不是装饰连线',()=>{
  const branch={...definition('condition',{},{value:{type:'boolean'}}),ports:[{id:'true',label:'true'},{id:'false',label:'false'}]};
  const s=snapshot(node('condition'));const choice=downstreamChoices(s,{nodeId:'source'},out,[branch,out])[0];const bound=applyDownstream(next(),choice);
  assert.throws(()=>operationEdges(bound,s.task.graph,[branch,out],{}),/分支/);
  assert.deepEqual(operationEdges(bound,s.task.graph,[branch,out],{value:{source:'false'}}),[{sourceNodeID:'source',targetNodeID:'next',sourcePortID:'false'}]);
});
test('补充提示词保留原输出引用和其他节点输入',()=>{
  const choice=downstreamChoices(snapshot(node('text.template')),{nodeId:'source'},gen,[template,gen])[0];const base=next();const bound=applyDownstream(base,choice,undefined,'更简洁');
  assert.deepEqual(bound.data.inputsValues?.prompt,{type:'template',content:'{{source.text}}\n更简洁'});assert.deepEqual(bound.data.inputsValues?.other,base.data.inputsValues?.other);assert.equal(base.data.inputsValues?.prompt,undefined);
});

function selectedStaleResult(array=true){
  const current={id:'b',assetId:'b',assetVersion:8,version:2,origin:'upload',createdAt:'2026-12-07T00:00:00Z'} as const;
  const image={id:'slot',nodeId:'source',output:'value',index:0,current,versions:[current]} as unknown as CanvasImageView;
  const s=observed(array?[{assetId:'a',version:7}]:{assetId:'a',version:7},'output',[image]);
  s.assets[0].version=7;s.assets[1].version=8;
  s.nodeRuns[0].stale=true;
  s.task.imageSelections={slot:{baseline:{assetId:'a',version:7},current:{assetId:'b',version:8},history:[current],selectionRevision:1}};
  return s;
}

test('明确选用的替换图片可从旧结果的精确位置继续，整个旧列表仍须更新',()=>{
  for(const array of [false,true]){
    const s=selectedStaleResult(array),source=captureDownstream(s,'source','slot');
    assert.equal(downstreamReady(s,source,'value'),true);
    assert.equal(downstreamReady(s,captureDownstream(s,'source'),'value'),false);
    assert.equal(downstreamReady(s,source,'missing'),false);
    const choice=downstreamChoices(s,source,layout,[out,layout])[0];
    assert.deepEqual(applyDownstream(next(),choice).data.inputsValues?.image,{type:'ref',content:['source','value',...(array?['0']:[])]});
  }
});

test('旧结果的选用覆盖不放行未确认、来源变化、缺失素材或未完成的运行',()=>{
  const changes:Array<[string,(s:Snapshot)=>void]>=[
    ['unselected',s=>{delete s.task.imageSelections;}],
    ['automatic selection',s=>{s.task.imageSelections!.slot.selectionRevision=0;}],
    ['invalid selection revision',s=>{s.task.imageSelections!.slot.selectionRevision=-1;}],
    ['different selected asset',s=>{s.task.imageSelections!.slot.current.assetId='a';}],
    ['different selected version',s=>{s.task.imageSelections!.slot.current.version=99;}],
    ['different actual version',s=>{s.assets[1].version=99;}],
    ['missing selected file',s=>{s.assets=s.assets.filter(a=>a.id!=='b');}],
    ['selected file is not an image',s=>{s.assets[1].mimeType='application/pdf';}],
    ['missing original file',s=>{s.assets=s.assets.filter(a=>a.id!=='a');}],
    ['original output is not an image',s=>{s.assets[0].mimeType='application/pdf';}],
    ['missing original output',s=>{s.nodeRuns[0].outputs={};}],
    ['vanished original slot',s=>{s.nodeRuns[0].outputs={value:[]};}],
    ['non-image original slot',s=>{s.nodeRuns[0].outputs={value:[{message:'not an image'}]};}],
    ['missing execution',s=>{s.nodeRuns=[];}],
    ['newer pending execution',s=>{s.nodeRuns.push({...s.nodeRuns[0],id:'newer',status:'unknown',startedAt:'2026-12-07T00:00:00Z'});}],
    ...(['running','unknown','failed','skipped'] as const).map(status=>[status,(s:Snapshot)=>{s.nodeRuns[0].status=status;}] as [string,(s:Snapshot)=>void]),
    ['changed source',s=>{s.task.graph.nodes[0].data.config={changed:true};}],
    ['changed picture',s=>{s.canvasImages[0].current={...s.canvasImages[0].current,assetId:'a'};}],
    ['removed slot',s=>{s.canvasImages=[];}],
  ];
  for(const [name,change] of changes){
    const s=selectedStaleResult(),source=captureDownstream(s,'source','slot');change(s);
    assert.equal(downstreamReady(s,source,'value'),false,name);
  }
});

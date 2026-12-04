import test from 'node:test';
import assert from 'node:assert/strict';
import {setLocale,localizeDefinitions} from '../src/i18n.ts';
import {categoryLabels,fieldLabels,createCatalogNode} from '../src/node-model.ts';
import {recipes,operationEdges} from '../src/operation-recipes.ts';
import {imageSizeError,nodeValidationErrors,promptAdvice} from '../src/node-validation.ts';
import {applyDownstream,captureDownstream,downstreamChoices,sourceContextError} from '../src/downstream-binding.ts';
import type {NodeDefinition,WorkflowNode} from '../src/generated/contracts';
import type {Snapshot} from '../src/api';

const text={type:'string'},file={type:'object',properties:{assetId:text},required:['assetId']},files={type:'array',items:file};
const source:NodeDefinition={type:'input',version:1,label:'输入',category:'input',description:'文本、文件或结构化数据输入',inputSchema:{type:'object',properties:{}},outputSchema:{type:'object',properties:{files}},defaults:{config:{},inputsValues:{}}};
const layout:NodeDefinition={type:'image.layout',version:1,label:'图文排版',category:'image',description:'本地图文排版',inputSchema:{type:'object',required:['title'],properties:{image:file,title:text}},outputSchema:{type:'object',properties:{images:files}},defaults:{config:{},inputsValues:{title:{type:'constant',content:''}}}};
const input:WorkflowNode={id:'source',type:'input',position:{x:0,y:0},data:{label:'生成图片',inputsValues:{files:{type:'constant',content:[{assetId:'a'},{assetId:'b'}]}}}};

test('canvas catalog labels react to English and Chinese without changing category or recipe identities',()=>{
  const ids=recipes.map(({id,type,category})=>({id,type,category}));
  setLocale('en',{persist:false});
  assert.equal(fieldLabels.prompt,'Prompt');assert.equal(categoryLabels.image,'Image');
  assert.equal(recipes.find(row=>row.id==='grid')?.title,'Combine into one image');
  assert.equal(recipes.find(row=>row.id==='generate')?.category,'creation');
  setLocale('zh-CN',{persist:false});
  assert.equal(fieldLabels.prompt,'提示词');assert.equal(recipes.find(row=>row.id==='grid')?.title,'拼成一张');
  assert.deepEqual(recipes.map(({id,type,category})=>({id,type,category})),ids);
});

test('English validation and advice retain machine field names and become Chinese on return',()=>{
  const node={id:'next',type:'image.generate',position:{x:0,y:0},data:{label:'提示词',inputsValues:{prompt:{type:'ref',content:['doc','text']}}}} as WorkflowNode;
  const def={...layout,inputSchema:{type:'object',required:['prompt'],properties:{prompt:text}}};
  setLocale('en',{persist:false});
  assert.deepEqual(nodeValidationErrors({...node,data:{label:'提示词'}},def,'run'),[{field:'prompt',group:'inputsValues',message:'Prompt: Complete this field first.'}]);
  assert.match(promptAdvice(node,{nodes:[{...input,id:'doc',type:'document.extract'}],edges:[]})??'',/entire document/);
  assert.equal(imageSizeError('bad',{supportedSizes:['MEDIUM'],allowCustomSize:false} as never),'Choose a size preset supported by this model.');
  setLocale('zh-CN',{persist:false});
  assert.equal(nodeValidationErrors({...node,data:{label:'提示词'}},def,'run')[0].message,'提示词：请先填写。');
});

test('localized downstream choices preserve exact array selectors, choice ids and source identity',()=>{
  const s={task:{id:'task',graph:{schemaVersion:2,nodes:[input],edges:[]}},assets:['a','b'].map(id=>({id,taskId:'task',mimeType:'image/png'})),nodeRuns:[],canvasImages:[]} as unknown as Snapshot;
  const before=JSON.stringify(s),context=captureDownstream(s,'source');
  const zh=downstreamChoices(s,context,layout,[source,layout]).find(row=>row.input==='image')!;
  setLocale('en',{persist:false});
  const defs=localizeDefinitions([source,layout]);
  const en=downstreamChoices(s,context,defs[1],defs).find(row=>row.input==='image')!;
  assert.equal(en.sourceLabel,'Files');assert.equal(en.targetLabel,'Image');assert.equal(en.id,zh.id);
  const node=applyDownstream(createCatalogNode(defs[1],'next'),en,1);
  assert.deepEqual(node.data.inputsValues?.image,{type:'ref',content:['source','files','1']});
  assert.equal(sourceContextError(s,context),'');assert.equal(JSON.stringify(s),before);
  assert.deepEqual(operationEdges(node,s.task.graph,defs,{}),[{sourceNodeID:'source',targetNodeID:'next'}]);
  assert.throws(()=>applyDownstream(node,en),/Choose which result item/);
  setLocale('zh-CN',{persist:false});
  assert.throws(()=>applyDownstream(node,zh),/请选择使用第几项结果/);
});

test('built-in definitions translate their metadata while default prompts and custom labels stay original',()=>{
  const builtin={...source,defaults:{config:{template:'生成图片'},inputsValues:{text:{type:'constant',content:'提示词'}}}} as NodeDefinition;
  const custom={...source,type:'custom.user',label:'输入',description:'提示词'};
  const before=JSON.stringify([builtin,custom]);
  setLocale('en',{persist:false});
  const defs=localizeDefinitions([builtin,custom]);
  assert.equal(createCatalogNode(defs[0],'new').data.label,'Input');
  assert.equal(defs[0].defaults.config?.template,'生成图片');assert.equal(defs[1].label,'输入');
  assert.equal(JSON.stringify([builtin,custom]),before);
  setLocale('zh-CN',{persist:false});
  assert.equal(localizeDefinitions(defs)[0].label,'输入');
});

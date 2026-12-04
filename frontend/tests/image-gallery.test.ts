import test from 'node:test';
import assert from 'node:assert/strict';
import type {Asset, CanvasImageView, WorkflowNode} from '../src/generated/contracts.ts';
import {nodeGalleryImages, filterGalleryImages, gallerySelection, galleryImageKey, GALLERY_PREVIEW_COUNT} from '../src/image-gallery.ts';
import {canvasNodeSize} from '../src/generated/canvas-layout.ts';
import {operationBinding} from '../src/operation-recipes.ts';
import {outputAssetIds} from '../src/node-model.ts';

const asset=(id:string,extra:Partial<Asset>={}):Asset=>({id,taskId:'task',kind:'extracted',filename:`${id}.png`,mimeType:'image/png',url:`/files/${id}`,metadata:{},createdAt:'',version:1,...extra});
const slot=(id:string,assetId:string,index:number,extra:Partial<CanvasImageView['current']>={}):CanvasImageView=>({id,nodeId:'extract',output:'images',index,label:id,current:{id:`v-${id}`,assetId,assetVersion:1,version:1,origin:'extracted',...extra},versions:[],candidateCount:0,pendingNodeIds:[]} as CanvasImageView);

test('gallery preserves slot index order and duplicate assets in distinct slots',()=>{
  const items=nodeGalleryImages('extract',[asset('a'),asset('b')],[slot('last','a',8),slot('first','b',0),slot('again','a',1)],['a','b']);
  assert.deepEqual(items.map(i=>i.view?.id),['first','again','last']);
  assert.equal(new Set(items.map(galleryImageKey)).size,3);
  assert.equal(GALLERY_PREVIEW_COUNT,4);
});
test('legacy outputs preserve output order rather than asset storage order',()=>{
  const items=nodeGalleryImages('extract',[asset('a'),asset('b'),asset('doc',{mimeType:'application/pdf'})],[],['b','doc','a']);
  assert.deepEqual(items.map(i=>i.asset.id),['b','a']);
});
test('source and page filters use real document metadata and preserve order',()=>{
  const source=asset('doc',{filename:'Brand.PDF',kind:'source',mimeType:'application/pdf'});
  const items=nodeGalleryImages('extract',[source,asset('a',{sourceId:'doc',page:3}),asset('b',{sourceId:'doc'}),asset('c')],[slot('a','a',0),slot('b','b',1),slot('c','c',2)],[]);
  assert.equal(items[0].source?.filename,'Brand.PDF');
  assert.equal(items[1].asset.page,undefined);
  assert.deepEqual(filterGalleryImages(items,{source:'doc',page:'unknown',query:'',selectedOnly:false},[]).map(i=>i.asset.id),['b']);
  assert.deepEqual(filterGalleryImages(items,{source:'',page:'',query:'brand',selectedOnly:true},[galleryImageKey(items[0])]).map(i=>i.asset.id),['a']);
});
test('selection never silently transfers to a replaced version or a deleted slot',()=>{
  const old=nodeGalleryImages('extract',[asset('a')],[slot('a','a',0),slot('gone','a',1)],[]);
  const now=nodeGalleryImages('extract',[asset('b')],[slot('a','b',0,{version:2})],[]);
  assert.deepEqual(gallerySelection(now,old.map(galleryImageKey)),{items:[],staleCount:2});
  const same=gallerySelection(old,[galleryImageKey(old[1]),galleryImageKey(old[0])]);
  assert.deepEqual(same.items.map(i=>i.view?.id),['gone','a']);
});
test('layout estimates remain bounded with hundreds of uploads or generated images',()=>{
  const node=(type:string,count:number):WorkflowNode=>({id:'n',type,position:{x:0,y:0},data:{label:'n',config:{count},inputsValues:{files:{type:'constant',content:Array.from({length:count},(_,i)=>({assetId:String(i),mimeType:'image/png'}))}}}});
  assert.deepEqual(canvasNodeSize(node('input',500)),canvasNodeSize(node('input',4)));
  assert.deepEqual(canvasNodeSize(node('image.generate',100)),canvasNodeSize(node('image.generate',4)));
});

test('gallery selections carry the exact chosen output indices into an operation',()=>{
  const images=nodeGalleryImages('extract',[asset('a'),asset('b')],[slot('first','a',1),slot('last','b',29)],[]);
  const selected=gallerySelection(images,images.map(galleryImageKey)).items.map(item=>item.view!);
  assert.deepEqual(operationBinding('generate',selected,()=>true),{type:'collection',content:[{type:'ref',content:['extract','images','1']},{type:'ref',content:['extract','images','29']}]});
});
test('a missing file and a changed file version invalidate selection even if the slot stays',()=>{
  const original=nodeGalleryImages('extract',[asset('a')],[slot('one','a',0)],[]);
  const missing=nodeGalleryImages('extract',[],[slot('one','a',0)],[]);
  assert.equal(missing.length,1);assert.equal(missing[0].available,false);
  assert.equal(gallerySelection(missing,original.map(galleryImageKey)).staleCount,1);
  const revised=nodeGalleryImages('extract',[asset('a',{version:2})],[slot('one','a',0,{assetVersion:2})],[]);
  assert.equal(gallerySelection(revised,original.map(galleryImageKey)).staleCount,1);
});

test('selected-only reveals every selection while other filters are temporarily suspended',()=>{
  const items=nodeGalleryImages('extract',[asset('a',{sourceId:'doc',page:1}),asset('b',{sourceId:'other',page:2})],[slot('a','a',0),slot('b','b',1)],[]);
  const filter={source:'doc',page:'2',query:'missing-name',selectedOnly:true};
  assert.deepEqual(filterGalleryImages(items,filter,items.map(galleryImageKey)).map(i=>i.asset.id),['a','b']);
  assert.deepEqual(filterGalleryImages(items,{...filter,selectedOnly:false},items.map(galleryImageKey)),[]);
});
test('legacy result discovery preserves repeated output occurrences for gallery identity',()=>{
  const output={images:[{assetId:'a'},{assetId:'b'},{assetId:'a'}]};
  const ids=outputAssetIds(output,{preserveDuplicates:true});
  const items=nodeGalleryImages('legacy',[asset('a'),asset('b')],[],ids);
  assert.deepEqual(items.map(i=>i.asset.id),['a','b','a']);
  assert.equal(new Set(items.map(galleryImageKey)).size,3);
  assert.deepEqual(outputAssetIds(output),['a','b'],'existing set-based callers keep their contract');
});

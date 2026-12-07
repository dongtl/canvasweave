import test from 'node:test';
import assert from 'node:assert/strict';
import {canvasFixture,node} from './helpers/canvas.js';
import {captureDownstream,downstreamChoices,downstreamReady} from '../../frontend/src/downstream-binding.ts';

test('an explicitly selected replacement on a stale result can feed the next local operation',async t=>{
  const f=await canvasFixture(t);
  await f.select('replacement');
  const slot=JSON.stringify(['grid','images',0]);
  await f.call('POST','/canvas-images/'+encodeURIComponent(slot)+'/select',{
    requestId:'replace-stale-grid',expectedRevision:1,expectedCurrentAssetId:'grid-old',assetId:'two'
  });
  const snapshot=await f.call('GET','');
  const grid=snapshot.canvasImages.find((v:any)=>v.id===slot);
  assert.equal(grid.current.assetId,'two');
  assert.equal(snapshot.nodeRuns.find((v:any)=>v.nodeId==='grid').stale,true);
  assert.ok(snapshot.task.imageSelections[slot].selectionRevision>0);
  const file={type:'object',properties:{assetId:{type:'string'}},required:['assetId']};
  const definition=(type:string,inputSchema:any,outputSchema:any)=>({type,version:1,label:type,category:'test',description:'fixture',inputSchema,outputSchema,defaults:{config:{},inputsValues:{}}});
  const defs=[definition('image.grid',{}, {type:'object',properties:{images:{type:'array',items:file}}}),
    definition('image.layout',{type:'object',properties:{image:file}}, {type:'object',properties:{images:{type:'array',items:file}}})];
  const source=captureDownstream(snapshot,'grid',slot);
  const choice=downstreamChoices(snapshot,source,defs[1],defs,'image').find(c=>c.input==='image');
  assert.ok(choice);
  // The API deliberately admits this exact confirmed replacement and pins its actual bytes.
  const added=await f.call('POST','/canvas-operations',{
    requestId:'layout-confirmed-replacement',expectedRevision:2,run:true,
    node:node('next-local','image.layout',{image:{type:'ref',content:['grid','images','0']},title:{type:'constant',content:'Keep selected image'}}),
    edges:[{sourceNodeID:'grid',targetNodeID:'next-local'}],
    expectedImages:[{contentId:slot,assetId:'two',version:8}]
  });
  assert.deepEqual((await f.app.store.getSnapshot(added.run.id))?.reuseOutputs?.grid.images,[f.ref('two',8)]);
  assert.equal(downstreamReady(snapshot,source,'images'),true);
  assert.equal(downstreamReady(snapshot,captureDownstream(snapshot,'grid'),'images'),false);
});

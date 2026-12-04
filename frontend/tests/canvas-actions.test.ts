import test from "node:test";
import assert from "node:assert/strict";
const helpers = await import("../src/canvas-actions.ts").catch(() => ({}));
const recipes = await import("../src/operation-recipes.ts").catch(() => ({}));
function slot(id, index, version) {
  const current = { id, assetId:id, version:6, ...(version === undefined ? {} : {assetVersion:version}) };
  return {id:"opaque/"+id,nodeId:"source",output:"images",index,label:"素材",current,versions:[current]};
}
const first=slot("A",0), second=slot("B",1,14);
test("selection addresses individual output slots and conversation preserves order and real asset versions",()=>{
  const selected=helpers.toggleImage([second.id],first.id,true);
  assert.deepEqual(helpers.selectedImages([first,second],selected),[second,first]);
  assert.deepEqual(helpers.imageContext([second,first]),[{assetId:"B",version:14},{assetId:"A"}]);
  assert.deepEqual(helpers.toggleImage(selected,second.id,true),[first.id]);
});
test("browsing a historic version is read-only until the explicit use command",()=>{
  const row={...first,versions:[first.current,second.current]};
  assert.equal(helpers.previewVersion(row,"B"),second.current);
  assert.equal(row.current.assetId,"A");
});
test("dependent checkboxes close transitively and remain in plan order",()=>{
  const items=[{nodeId:"a",dependencies:[]},{nodeId:"b",dependencies:["a"]},{nodeId:"c",dependencies:["b"]},{nodeId:"d",dependencies:[]}];
  assert.deepEqual(helpers.changeScope(items,["d"],"c",true),["a","b","c","d"]);
  assert.deepEqual(helpers.changeScope(items,["a","b","c","d"],"a",false),["d"]);
});
test("hidden execution steps and their port edges survive visible graph edits",()=>{
  const node=(id,data={})=>({id,type:"image.edit",data:{label:id,...data},position:{x:0,y:0}});
  const hidden=node("candidate",{canvasRole:"candidate",canvasTarget:first.id});
  const edge={sourceNodeID:"a",targetNodeID:"candidate",sourcePortID:"true"};
  const graph={schemaVersion:2,nodes:[node("a"),hidden,node("b")],edges:[edge]};
  const visible=helpers.contentGraph(graph);
  assert.deepEqual(visible.nodes.map(n=>n.id),["a","b"]);
  visible.nodes=[{...visible.nodes[0],position:{x:9,y:5}},visible.nodes[1]];
  const merged=helpers.restoreContentGraph(graph,visible);
  assert.deepEqual(merged.nodes,[visible.nodes[0],hidden,visible.nodes[1]]);
  assert.deepEqual(merged.edges,[edge]);
});
test("recipes keep ordered scalar and indexed selectors and describe model/local work",()=>{
  const paths=recipes.operationBinding("fusion",[second,first],()=>true);
  assert.deepEqual(paths,{type:"collection",content:[{type:"ref",content:["source","images","1"]},{type:"ref",content:["source","images","0"]}]});
  assert.deepEqual(recipes.operationBinding("layout",[first],()=>false),{type:"ref",content:["source","images"]});
  assert.equal(recipes.recipes.find(r=>r.id==="fusion").mode,"AI");
  assert.equal(recipes.recipes.find(r=>r.id==="grid").mode,"本地");
});
test("a lost receipt is recovered only from the original task, command and canonical run",()=>{
  const args={taskId:"t",requestId:"req",kind:"edit"};
  const run={id:"correct",taskId:"t",status:"running"};
  const events=[{taskId:"other",commandId:"req",type:"canvas.edit",runId:"wrong"},{taskId:"t",commandId:"req",type:"canvas.edit",runId:"correct"}];
  assert.equal(helpers.knownReceipt(args,events,[run]).run,run);
  assert.equal(helpers.knownReceipt({...args,requestId:"absent"},events,[run]),undefined);
  assert.equal(helpers.knownReceipt(args,events,[]),undefined);
});
test("running, unknown and successful sibling attempts cannot be retried",()=>{
  const run={id:"base",status:"failed",targetNodeIds:["yes","unknown","busy","done"],canvasAction:{kind:"update"}};
  const runs=[run,{id:"child",status:"running",targetNodeIds:["busy"],canvasAction:{kind:"update",retryOf:"base"}}];
  const rows=["yes","unknown","busy","done"].map((nodeId,i)=>({runId:"base",nodeId,status:["failed","unknown","failed","succeeded"][i]}));
  assert.deepEqual(helpers.retryableRows(run,runs,rows),["yes"]);
});
test("focused historic edit stays on its displayed asset and candidate navigation reveals hidden producer",()=>{
  const old=slot("old",0,17), next=slot("new",0,88);
  const view={...old,current:next.current,versions:[old.current,next.current]};
  assert.deepEqual(helpers.displayedImageTarget([view],"old"),{assetId:"old",contentId:view.id});
  assert.equal(helpers.revealRelations({nodes:[{id:"candidate",data:{canvasRole:"candidate"}}]},["candidate"]),true);
});
test("candidate description comes from the immutable producing output even when live settings change",()=>{
  const records=[{nodeId:"edit",status:"succeeded",inputs:{prompt:"original"},outputs:{images:[{assetId:"candidate"}]}},{nodeId:"edit",status:"succeeded",inputs:{prompt:"next"},outputs:{images:[{assetId:"different"}]}}];
  assert.equal(helpers.candidatePrompt({assetId:"candidate",producerNodeId:"edit"},records),"original");
  assert.equal(helpers.candidatePrompt({assetId:"other",producerNodeId:"edit"},records),undefined);
});
test("ordered canvas context retains positions sharing a file while attachments use one factual file",()=>{
  const a=slot("same",0,19), b={...a,id:"different-position",index:1};
  assert.deepEqual(helpers.chatImageRefs([b,a]),{canvasContext:[{assetId:"same",version:19,contentId:b.id},{assetId:"same",version:19,contentId:a.id}],contextRefs:[{assetId:"same",version:19}]});
});

test("operation preview matches the actual ordered bindings and distinct same-file slots",()=>{
  const same={...second,current:{...first.current,assetVersion:17}},other={...first,current:same.current};
  const node={data:{inputsValues:{input:{type:"collection",content:[{type:"ref",content:["source","images","01"]},{type:"ref",content:["source","images"]}]}},config:{template:"{{source.images.0.assetId}} / {{name}}"}}};
  for(const index of ["01","٠١","１"]){
    node.data.inputsValues.input.content[0].content[2]=index;
    assert.deepEqual(recipes.operationPreview(node,[other,same],()=>true).map(i=>i.id),[second.id,first.id]);
  }
});

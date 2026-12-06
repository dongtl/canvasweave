import test from 'node:test';import assert from 'node:assert/strict';
const p=await import('../src/creation-presentation.ts').catch(()=>({}));
const node=(id,type='image.generate')=>({id,type,data:{label:id},position:{x:0,y:0}});
const graph={schemaVersion:2,nodes:[node('input','input'),node('text','text.template'),node('work'),{...node('candidate','image.edit'),data:{label:'candidate',canvasRole:'candidate'}}],edges:[{sourceNodeID:'input',targetNodeID:'text'},{sourceNodeID:'text',targetNodeID:'work'},{sourceNodeID:'work',targetNodeID:'candidate'}]};
const image={id:'slot',nodeId:'work',current:{origin:'generated'}};
test('creation projection shows works without technical nodes or lines and never mutates the original',()=>{
 assert.equal(typeof p.creationGraph,'function');const before=JSON.stringify(graph);
 assert.deepEqual(p.creationGraph(graph,[image]).nodes.map(n=>n.id),['work']);
 assert.deepEqual(p.creationGraph(graph,[image]).edges,[]);assert.equal(JSON.stringify(graph),before);
});
test('moving a creative card preserves all hidden nodes, inputs and port edges',()=>{
 assert.equal(typeof p.restoreCreationGraph,'function');const visible={schemaVersion:2,nodes:[{...graph.nodes[2],position:{x:80,y:90},data:{label:'accidental serializer change'}}],edges:[]};
 const merged=p.restoreCreationGraph(graph,visible,['work']);
 assert.equal(merged.nodes.length,4);assert.deepEqual(merged.edges,graph.edges);assert.deepEqual(merged.nodes[2].position,{x:80,y:90});assert.equal(merged.nodes[2].data.label,'work');
});
test('preparation remains discoverable before any generated output, and removing a visible node keeps unrelated hidden nodes',()=>{
 assert.equal(typeof p.creationGraph,'function');assert(p.creationGraph(graph,[]).nodes.some(n=>n.id==='input'));
 const merged=p.restoreCreationGraph(graph,{schemaVersion:2,nodes:[],edges:[]},['work']);
 assert.deepEqual(merged.nodes.map(n=>n.id),['input','text','candidate']);
 assert.deepEqual(merged.edges,[graph.edges[0]]);
});

test('legacy editing retains data and edge edits while explicit hidden manual targets reveal the full editor',()=>{
 const legacy={...graph,schemaVersion:1},changed={...legacy,nodes:legacy.nodes.map(n=>({...n,data:{...n.data,label:'renamed'}})),edges:[...legacy.edges,{sourceNodeID:'input',targetNodeID:'work'}]};
 assert.deepEqual(p.restoreCreationGraph(legacy,changed,legacy.nodes.map(n=>n.id)),changed);
 assert.equal(p.canvasPresentation(legacy,false),'advanced');
 assert.equal(p.revealCreationTarget(graph,[image],['text']),true);
 assert.equal(p.revealCreationTarget(graph,[image],['work']),false);
});

test('creation visibility explains retained preparation steps and edges without changing saved flow or fixed material bindings',()=>{
 assert.equal(typeof p.creationVisibility,'function');const before=JSON.stringify(graph);
 assert.deepEqual(p.creationVisibility(graph,[image]),{visibleNodes:1,hiddenNodes:3,hiddenEdges:3,totalNodes:4});
 assert.equal(JSON.stringify(graph),before);
 const legacy={...graph,schemaVersion:1};assert.deepEqual(p.creationVisibility(legacy,[]),{visibleNodes:4,hiddenNodes:0,hiddenEdges:0,totalNodes:4});
});

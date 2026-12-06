import test from 'node:test';
import assert from 'node:assert/strict';
import {creationGraph,restoreCreationGraph,arrangeCreationGraph,canvasPresentation,creationVisibility,revealCreationTarget} from '../src/creation-presentation.ts';
const node=(id,type='image.generate')=>({id,type,data:{label:id},position:{x:0,y:0}});
const graph={schemaVersion:2,nodes:[node('input','input'),node('parser','document.extract'),node('text','text.template'),node('work'),{...node('candidate','image.edit'),data:{label:'candidate',canvasRole:'candidate'}}],edges:[{sourceNodeID:'input',targetNodeID:'parser'},{sourceNodeID:'parser',targetNodeID:'text'},{sourceNodeID:'text',targetNodeID:'work'}]};
const image={id:'slot',nodeId:'work',current:{origin:'generated'}};
test('normal canvas retains input, parser, text, work and candidate nodes with their execution edges',()=>{
 const before=JSON.stringify(graph);assert.deepEqual(creationGraph(graph,[image]),graph);assert.equal(JSON.stringify(graph),before);
 assert.deepEqual(creationVisibility(graph,[image]),{visibleNodes:5,hiddenNodes:0,hiddenEdges:0,totalNodes:5});
});
test('full canvas preserves manual parameter, position and execution edge edits',()=>{
 const edited=structuredClone(graph);edited.nodes[2].data.inputsValues={text:{type:'constant',content:'用户改写'}};edited.nodes[2].position={x:80,y:90};edited.edges.push({sourceNodeID:'input',targetNodeID:'work'});
 assert.deepEqual(restoreCreationGraph(graph,edited,graph.nodes.map(n=>n.id)),edited);
});
test('stored old presentation choices cannot hide workflow controls or require reveal mode',()=>{
 assert.equal(canvasPresentation(graph,false),'advanced');assert.equal(canvasPresentation(graph,true),'advanced');assert.equal(revealCreationTarget(graph,[image],['parser','text']),false);
});
test('arrange uses the complete execution graph and moves preparatory nodes without semantic edits',()=>{
 const arranged=arrangeCreationGraph(graph,[image]);assert.deepEqual(arranged.nodes.map(n=>n.data),graph.nodes.map(n=>n.data));assert.deepEqual(arranged.edges,graph.edges);
 for(const edge of graph.edges)assert.ok(arranged.nodes.find(n=>n.id===edge.targetNodeID).position.x>arranged.nodes.find(n=>n.id===edge.sourceNodeID).position.x);
});

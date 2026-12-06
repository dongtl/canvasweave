import type {Workflow,CanvasImageView} from './generated/contracts';
import {arrangeCanvas} from './generated/canvas-layout.ts';

export function canvasPresentation(graph:Workflow,relations:boolean):'advanced'|'creative'{return graph.schemaVersion!==2||relations?'advanced':'creative';}
export function revealCreationTarget(graph:Workflow,images:CanvasImageView[],ids:string[]):boolean{
 const visible=new Set(creationGraph(graph,images).nodes.map(n=>n.id));return graph.nodes.some(n=>ids.includes(n.id)&&!visible.has(n.id));
}

export function creationGraph(graph:Workflow,images:CanvasImageView[]):Workflow {
 if(graph.schemaVersion!==2)return graph;
 const outputNodes=new Set(images.filter(i=>!['upload','extracted'].includes(i.current.origin)).map(i=>i.nodeId));
 const imageNodes=new Set(images.map(i=>i.nodeId));
 const hasWorks=outputNodes.size>0;
 const nodes=graph.nodes.filter(n=>n.data.canvasRole!=='candidate'&&(outputNodes.has(n.id)||n.type.startsWith('image.')||
  !hasWorks&&(imageNodes.has(n.id)||['input','source','document.extract'].includes(n.type))));
 return {...graph,nodes,edges:[]};
}
export function creationVisibility(graph:Workflow,images:CanvasImageView[]){
 const visible=creationGraph(graph,images);return {visibleNodes:visible.nodes.length,hiddenNodes:graph.nodes.length-visible.nodes.length,hiddenEdges:graph.edges.length-visible.edges.length,totalNodes:graph.nodes.length};
}
/** Creation edits move the same nodes; hidden processing data/ports are never reserialized. */
export function restoreCreationGraph(full:Workflow,visible:Workflow,previousVisibleIds:string[]):Workflow {
 if(full.schemaVersion!==2)return visible;
 const changes=new Map(visible.nodes.map(n=>[n.id,n]));const previous=new Set(previousVisibleIds);
 const nodes=full.nodes.flatMap(n=>{
  const changed=changes.get(n.id);if(changed)return[{...n,position:changed.position}];
  return previous.has(n.id)?[]:[n];
 });
 const ids=new Set(nodes.map(n=>n.id));
 return {...full,nodes,edges:full.edges.filter(e=>ids.has(e.sourceNodeID)&&ids.has(e.targetNodeID))};
}
export function arrangeCreationGraph(full:Workflow,images:CanvasImageView[],measurements?:Parameters<typeof arrangeCanvas>[1],viewport?:Parameters<typeof arrangeCanvas>[2]):Workflow {
 const visible=creationGraph(full,images),arranged=arrangeCanvas(visible,measurements,viewport);
 const positions=new Map(arranged.nodes.map(n=>[n.id,n.position]));
 return {...full,nodes:full.nodes.map(n=>positions.has(n.id)?{...n,position:positions.get(n.id)!}:n)};
}

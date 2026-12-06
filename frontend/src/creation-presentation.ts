import type {Workflow,CanvasImageView} from './generated/contracts';
import {arrangeCanvas} from './generated/canvas-layout.ts';

/** Compatibility adapters: every canvas now edits the same complete workflow. */
export function canvasPresentation(_graph:Workflow,_relations:boolean):'advanced'{return 'advanced';}
export function revealCreationTarget(_graph:Workflow,_images:CanvasImageView[],_ids:string[]):boolean{return false;}
export function creationGraph(graph:Workflow,_images:CanvasImageView[]):Workflow{return graph;}
export function creationVisibility(graph:Workflow,_images:CanvasImageView[]){
 return {visibleNodes:graph.nodes.length,hiddenNodes:0,hiddenEdges:0,totalNodes:graph.nodes.length};
}
export function restoreCreationGraph(_full:Workflow,edited:Workflow,_previousVisibleIds:string[]):Workflow{return edited;}
export function arrangeCreationGraph(full:Workflow,_images:CanvasImageView[],measurements?:Parameters<typeof arrangeCanvas>[1],viewport?:Parameters<typeof arrangeCanvas>[2]):Workflow{
 return arrangeCanvas(full,measurements,viewport);
}

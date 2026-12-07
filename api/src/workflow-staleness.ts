import { isDeepStrictEqual } from 'node:util';
import type { Workflow } from './contracts.js';

export function semanticAncestors(graph:Workflow,nodeId:string) {
  const included=new Set<string>();
  const visit=(id:string)=>{if(included.has(id))return;included.add(id);for(const edge of graph.edges)if(edge.targetNodeID===id)visit(edge.sourceNodeID);};
  visit(nodeId);
  return {
    schemaVersion:graph.schemaVersion??1,
    nodes:graph.nodes.filter(n=>included.has(n.id)).map(n=>{
      const {label:_label,...data}=n.data;
      return {id:n.id,type:n.type,definitionVersion:n.definitionVersion??1,data};
    }).sort((a,b)=>a.id.localeCompare(b.id)),
    edges:graph.edges.filter(e=>included.has(e.sourceNodeID)&&included.has(e.targetNodeID)).map(e=>({source:e.sourceNodeID,target:e.targetNodeID,sourcePort:e.sourcePortID??'',targetPort:e.targetPortID??''})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))
  };
}
/** Revisions also advance for chat/layout; only input-affecting ancestry invalidates a result. */
export function nodeResultIsStale(captured:Workflow,current:Workflow,nodeId:string):boolean {
  if(!captured.nodes.some(n=>n.id===nodeId)||!current.nodes.some(n=>n.id===nodeId))return true;
  return !isDeepStrictEqual(semanticAncestors(captured,nodeId),semanticAncestors(current,nodeId));
}

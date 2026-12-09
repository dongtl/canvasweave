import {createHash} from 'node:crypto';

export const graphEditTools=new Set(['patch_workflow','bind_input','connect_ports']);
export const graphEditPreflightCodes=new Set(['INVALID_TOOL_SCHEMA','INVALID_GRAPH','INVALID_INPUT','INVALID_ASSET',
  'INVALID_OPERATIONS','INVALID_COMMAND','NODE_NOT_FOUND','REVISION_CONFLICT','INVALID_REVISION',
  'ASSET_REFERENCE_VERSION_UNDECLARED','ASSET_REFERENCE_VERSION_MISMATCH','ASSET_REFERENCE_MIME_MISMATCH']);
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const id=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=128;
const sorted=(values:string[])=>values.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
const ordered=(values:unknown[])=>values.sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
const scope=(tool:string,descriptors:unknown[])=>createHash('sha256').update(JSON.stringify([tool,ordered(descriptors)])).digest('hex');
function edgeDescriptor(value:unknown):string[]|undefined {
  if(!record(value)||!id(value.sourceNodeID)||!id(value.targetNodeID)||
      (value.sourcePortID!==undefined&&!id(value.sourcePortID))||(value.targetPortID!==undefined&&!id(value.targetPortID)))return;
  // A rejected port value may be corrected; the connection endpoints stay fixed.
  return [value.sourceNodeID,value.targetNodeID];
}
function descriptor(op:unknown):unknown[]|undefined {
  if(!record(op))return;
  if(op.type==='add_node'){
    if(!record(op.node)||!id(op.node.id)||!id(op.node.type))return;
    const version=op.node.definitionVersion??1;
    if(!Number.isSafeInteger(version)||(version as number)<1)return;
    // Creation owns the whole typed node, so filling missing fields is a correction.
    return ['add_node',op.node.id,op.node.type,version];
  }
  if(op.type==='remove_node')return id(op.id)?['remove_node',op.id]:undefined;
  if(op.type==='bind_input')return id(op.id)&&id(op.inputName)?['bind_input',op.id,op.inputName]:undefined;
  if(op.type==='set_edges'){
    if(!Array.isArray(op.edges))return;
    const edges=op.edges.map(edgeDescriptor);if(edges.some(edge=>!edge))return;
    return ['set_edges',ordered(edges)];
  }
  if(op.type==='update_node'){
    if(!id(op.id)||(op.data!==undefined&&!record(op.data))||
        (op.unsetData!==undefined&&(!Array.isArray(op.unsetData)||!op.unsetData.every(id))))return;
    const fields=Object.entries(op.data??{}).flatMap(([key,value])=>
      ['inputsValues','config'].includes(key)&&record(value)&&Object.keys(value).length
        ?Object.keys(value).map(field=>key+'.'+field):[key]);
    return ['update_node',op.id,sorted(fields),sorted([...(op.unsetData as string[]??[])]),op.position!==undefined&&op.position!==null];
  }
}

/** Values/revisions may change during correction; tool, operations, targets and fields must match. */
export function graphEditEvidenceScopes(tool:string,operations:unknown):string[] {
  if(!graphEditTools.has(tool)||!Array.isArray(operations)||!operations.length)return [];
  if(tool==='connect_ports'){
    const op=operations[0];
    if(operations.length!==1||!record(op)||op.type!=='set_edges'||!Array.isArray(op.edges))return [];
    const edges=op.edges.map(edgeDescriptor);if(edges.some(edge=>!edge))return [];
    return edges.map(edge=>scope(tool,[['connect_ports',...edge!]]));
  }
  const descriptors=operations.map(descriptor);if(descriptors.some(value=>!value))return [];
  if(tool==='bind_input'&&(operations.length!==1||!record(operations[0])||operations[0].type!=='bind_input'))return [];
  return [scope(tool,descriptors)];
}

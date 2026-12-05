import type {ExecutionFailure} from './contracts.js';

const keys=new Set(['schemaVersion','code','category','phase','submission','recovery','message','nodeId','inputHash']);
const text=(value:unknown,max:number)=>typeof value==='string'&&value.trim().length>0&&value.length<=max;
export function isExecutionFailure(raw:unknown):raw is ExecutionFailure {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return false;
  const value=raw as Record<string,unknown>;
  return Object.keys(value).every(key=>keys.has(key))&&value.schemaVersion===1&&
    text(value.code,128)&&/^[A-Z][A-Z0-9_]*$/.test(value.code as string)&&
    ['input','dependency','configuration','provider','internal','submission_unknown'].includes(String(value.category))&&
    ['validation','execution','persistence'].includes(String(value.phase))&&
    ['not_sent','sent','unknown','local'].includes(String(value.submission))&&
    ['repair','diagnose','verify','human'].includes(String(value.recovery))&&text(value.message,1000)&&
    (value.nodeId===undefined||text(value.nodeId,128))&&(value.inputHash===undefined||text(value.inputHash,256))&&
    !(value.recovery==='repair'&&['sent','unknown'].includes(String(value.submission)));
}

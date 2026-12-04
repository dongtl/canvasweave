import type {ActivityDetail,Asset,NodeRun,Run,ModelReceipt} from './generated/contracts';
import {outputAssetIds} from './node-model.ts';

function validReceipt(value:unknown):value is ModelReceipt{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const r=value as Record<string,unknown>,fields=['requestedProvider','requestedModel','reportedProvider','reportedModel','profileId','profileRevision','providerRequestId','evidenceBoundary','referenceHashes','referenceCount','userPrompt','effectivePrompt','size','operation','submission'];
 return Object.keys(r).every(k=>fields.includes(k))&&['requestedProvider','requestedModel'].every(k=>typeof r[k]==='string'&&(r[k] as string).length>0)&&
  ['provider_request','gateway_request'].includes(String(r.evidenceBoundary))&&['sent','unknown','not_sent'].includes(String(r.submission))&&
  Array.isArray(r.referenceHashes)&&r.referenceHashes.length<=100&&r.referenceHashes.every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h))&&r.referenceCount===r.referenceHashes.length&&
  typeof r.userPrompt==='string'&&r.userPrompt.length<=100000&&typeof r.effectivePrompt==='string'&&r.effectivePrompt.length<=200000&&
  (r.size===null||typeof r.size==='string')&&['reportedProvider','reportedModel','providerRequestId','profileId','profileRevision','operation'].every(k=>r[k]===undefined||r[k]===null||typeof r[k]==='string'&&(r[k] as string).length<=200);
}
export function resultModelReceipt(asset:Asset,record:NodeRun|undefined):ModelReceipt|undefined{
 if(Object.hasOwn(asset.metadata,'modelReceipt'))return validReceipt(asset.metadata.modelReceipt)?asset.metadata.modelReceipt:undefined;
 if(!record||record.taskId!==asset.taskId||record.nodeId!==asset.nodeId)return;
 const outputs=outputAssetIds(record.outputs);
 // A batch's last request cannot be attributed to every saved output.
 if(record.status==='succeeded'&&Number(record.config?.count??1)===1&&outputs.length===1&&outputs[0]===asset.id&&validReceipt(record.modelReceipt)&&record.modelReceipt.submission==='sent')return record.modelReceipt;
}

export function resultRecord(asset:Asset,records:NodeRun[]):NodeRun|undefined {
  const evidence=asset.metadata.executionEvidence;
  const explicit=evidence&&typeof evidence==='object'&&!Array.isArray(evidence)?(evidence as Record<string,unknown>).nodeRunId:undefined;
  if(explicit!==undefined&&typeof explicit!=='string')return;
  const pin=explicit??asset.metadata.nodeRunId;
  const matches=(record:NodeRun)=>record.taskId===asset.taskId&&(!asset.nodeId||record.nodeId===asset.nodeId)&&outputAssetIds(record.outputs).includes(asset.id);
  if(pin!==undefined)return typeof pin==='string'?records.find(record=>record.id===pin&&matches(record)):undefined;
  const candidates=records.filter(matches);
  return candidates.length===1?candidates[0]:undefined;
}

export function resultActivityId(record:NodeRun|undefined,runs:Run[]):string|undefined {
  if(!record)return;
  const seen=new Set<string>();let id:string|undefined=record.runId;
  while(id&&!seen.has(id)){
    seen.add(id);
    const run=runs.find(row=>row.id===id&&row.taskId===record.taskId);
    if(!run)return;
    if(run.goalId)return 'goal:'+run.goalId;
    if(!run.parentRunId)return 'legacy:'+run.id;
    id=run.parentRunId;
  }
}

export function resultSources(detail:Pick<ActivityDetail,'outputs'|'sources'>,assetId:string){
  if(!detail.outputs.some(output=>output.assetId===assetId))return;
  const used=detail.sources.filter(source=>source.outputAssetIds.includes(assetId));
  const usedIds=new Set(used.map(source=>source.assetId));
  const read=detail.sources.filter(source=>source.role==='read'&&!usedIds.has(source.assetId));
  return {used,read};
}

export function isTextOnlyResult(asset:Asset,record:NodeRun|undefined):boolean {
  const evidence=asset.metadata.executionEvidence as Record<string,unknown>|undefined;
  const references=record?.inputs.references;
  return !!record&&record.nodeType==='image.generate'&&asset.metadata.generationMode==='text_to_image'&&
    evidence?.submission==='sent'&&evidence.nodeRunId===record.id&&
    (references===undefined||Array.isArray(references)&&references.length===0);
}

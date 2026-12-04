import type {ActivityDetail,Asset,NodeRun,Run} from './generated/contracts';
import {outputAssetIds} from './node-model.ts';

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

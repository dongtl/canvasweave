import {createHash} from 'node:crypto';
import type {Goal,NodeRun,Run,Task} from './contracts.js';

/** Evidence index, not a content-reading claim. Goal records and their keys are retained. */
function valueEvidence(value:unknown):unknown {
  if(typeof value==='string'&&value.length>4096)return {contentAvailable:false,characters:value.length,
    sha256:createHash('sha256').update(value).digest('hex')};
  if(Array.isArray(value))return value.map(valueEvidence);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,valueEvidence(item)]));
  return value;
}
function graphEvidence(graph:Task['graph'],contentScope:Set<string>) {
  return {nodes:graph.nodes.map(node=>({id:node.id,type:node.type,definitionVersion:node.definitionVersion??1,
    ...(contentScope.has(node.id)?{data:valueEvidence(node.data)}:{contentAvailable:false})})),edges:graph.edges};
}
export function executionEvidence(data:{task:Task;goal:Goal;goals:Goal[];runs:Run[];records:NodeRun[];captured?:Map<string,Task['graph']>}) {
  const chain=[data.goal];
  while(chain.at(-1)?.continuedFromGoalId){
    const previous=data.goals.find(goal=>goal.id===chain.at(-1)!.continuedFromGoalId);
    if(!previous||chain.some(goal=>goal.id===previous.id))break;
    chain.push(previous);
  }
  const origin=chain.at(-1)!;
  const original=data.captured?.get(origin.parentRunId);
  const goalIds=new Set(chain.map(goal=>goal.id));
  const owned=new Set(data.runs.filter(run=>goalIds.has(run.goalId??'')).map(run=>run.id));
  const scopedRecords=data.records.filter(record=>owned.has(record.runId));
  const plannedNodes=chain.flatMap(goal=>(goal.plan as Array<Record<string,unknown>>).flatMap(step=>Array.isArray(step?.nodeIds)?step.nodeIds:[]));
  const selectedNodes=data.runs.filter(run=>owned.has(run.id)).flatMap(run=>run.canvasContext?.flatMap(ref=>{
    try {const position=JSON.parse(ref.contentId);return Array.isArray(position)&&typeof position[0]==='string'?[position[0]]:[];}catch{return [];}
  })??[]);
  const contentScope=new Set<string>([...scopedRecords.map(record=>record.nodeId),...plannedNodes,...selectedNodes]);
  const previous=new Map<string,NodeRun>();
  for(const record of data.records)if(!owned.has(record.runId)&&contentScope.has(record.nodeId))previous.set(record.nodeId,record);
  const records=[...previous.values(),...scopedRecords];
  const relevantRuns=new Set(records.map(record=>record.runId));
  return {schemaVersion:1,originalScopeCaptured:!!original,originGoalId:origin.id,
    originalGraph:original?graphEvidence(original,contentScope):null,currentGraph:graphEvidence(data.task.graph,contentScope),
    plan:chain.map(goal=>({goalId:goal.id,steps:(goal.plan as Array<Record<string,unknown>>).map(step=>
      ({id:step.id,title:step.title,nodeIds:step.nodeIds,required:step.required}))})),
    runs:data.runs.filter(run=>!['chat','resume'].includes(run.operation)&&(owned.has(run.id)||relevantRuns.has(run.id))).map(run=>
      ({id:run.id,goalId:run.goalId,parentRunId:run.parentRunId,operation:run.operation,status:run.status,
        scope:run.scope,nodeId:run.nodeId,createdAt:run.createdAt,error:run.error,failure:run.failure})),
    nodeRuns:records.map(record=>({id:record.id,runId:record.runId,nodeId:record.nodeId,nodeType:record.nodeType,
      status:record.status,inputHash:record.inputHash,inputs:valueEvidence(record.inputs),config:valueEvidence(record.config),
      outputs:valueEvidence(record.outputs),error:record.error,failure:record.failure,
      startedAt:record.startedAt,finishedAt:record.finishedAt,stale:record.stale})),
    contentPolicy:'Fields marked contentAvailable=false are not supplied (large text or unselected node content). Hashes identify values; they do not verify their content. Missing execution or content evidence cannot be called passed.'};
}

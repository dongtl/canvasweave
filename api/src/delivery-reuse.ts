import {isDeepStrictEqual} from 'node:util';
import type {DeliveryBatch, DeliveryObservation, DeliveryProvenance, DeliveryReport, DeliveryReview, DeliverySession, Message, Run} from './contracts.js';
import {deliveryRequirementsHash, deriveDeliveryReport, requirementCheck, type DeliveryData} from './delivery.js';

type ReviewContext = {data:DeliveryData;review?:Run['deliveryReview']};

function exactOutputRefs(report:DeliveryReport,message:Message) {
  const pins = new Map(report.items.flatMap(item=>item.outputs.flatMap(output=>
    output.assetId&&output.mimeType?.startsWith('image/')?[[output.assetId,output.version] as const]:[])));
  const refs = message.contextRefs??[];
  return refs.length===pins.size && new Set(refs.map(ref=>ref.assetId)).size===pins.size && refs.every(ref=>{
    const version = pins.get(ref.assetId);
    // Legacy assets have an immutable creation identity in the scope but no numeric AssetRef version.
    return typeof version==='number'?ref.version===version:typeof version==='string'&&ref.version===undefined;
  });
}

function selectedReport(report:DeliveryReport,message:Message,priorRequirements:string,context?:ReviewContext) {
  const review = context?.review;
  if(!review) return message.contextRefs?.length?undefined:report;
  if(review.mode!=='missing_only'||review.scopeHash!==report.scopeHash||
    message.canvasContext?.length||message.replyTo||!exactOutputRefs(report,message)) return;
  if(review.sourceGoalId===report.goalId) return report;

  const {data} = context;
  const source = data.goals.find(goal=>goal.id===review.sourceGoalId&&goal.taskId===data.goal.taskId);
  if(!source?.acceptance||!['completed','stopped'].includes(source.status)||data.goal.continuedFromGoalId!==source.id) return;
  // A protected continuation copies the source contract and appends exactly the admitted message.
  const inherited = {...source.acceptance,revision:1,sourceMessageIds:[...source.acceptance.sourceMessageIds,message.id]};
  if(!isDeepStrictEqual(data.goal.acceptance,inherited)) return;
  const sourceReport = deriveDeliveryReport({...data,goal:source});
  if(sourceReport.requirementsHash===priorRequirements) return sourceReport;
}

function sourceLineage(goalId:string,data?:DeliveryData) {
  const lineage = new Set([goalId]);
  let parent = data?.goals.find(goal=>goal.id===goalId)?.continuedFromGoalId;
  while(parent && !lineage.has(parent)) {
    const goal = data?.goals.find(goal=>goal.id===parent&&goal.taskId===data.task.id);
    if(!goal) break;
    lineage.add(goal.id);
    parent=goal.continuedFromGoalId;
  }
  return lineage;
}

const settled = (session:DeliverySession) => ['ready','needs_adjustment','not_checked'].includes(session.status);

export function continuationEvidence(report:DeliveryReport, sessions:DeliverySession[], message:Message, context?:ReviewContext) {
  const observations:DeliveryObservation[] = [];
  const reviews:DeliveryReview[] = [];
  const reusedResults:NonNullable<DeliverySession['reusedResults']> = [];
  // The current review message may be new, but earlier requirements must have been reviewed.
  const priorRequirements = deliveryRequirementsHash(report.requirements.slice(0,-1));
  const selected = selectedReport(report,message,priorRequirements,context);
  const source = sessions.filter(session=>session.goalId===selected?.goalId).at(-1);
  if(!selected || !source || !settled(source) || source.scopeHash!==selected.scopeHash ||
    !isDeepStrictEqual(source.batches,report.batches) ||
    report.requirements.at(-1)?.messageId!==message.id ||
    (source.requirementsHash!==report.requirementsHash && source.requirementsHash!==priorRequirements))
    return {observations,reviews,reusedResults};

  const lineage = sourceLineage(source.goalId,context?.data);
  function observedOrigin(batch:DeliveryBatch,provenance:DeliveryProvenance) {
    const origin = sessions.find(session=>session.id===provenance.sessionId);
    if(provenance.batchId===batch.id && origin && settled(origin) && lineage.has(origin.goalId) &&
      isDeepStrictEqual(origin.batches.find(row=>row.id===batch.id),batch) &&
      origin.observations.some(row=>row.batchId===batch.id && !row.reusedFrom && isDeepStrictEqual(row.images,batch.images))) return origin;
  }

  for(const batch of report.batches) {
    const localSource = {sessionId:source.id,batchId:batch.id};
    const observation = source.observations.find(row=>row.batchId===batch.id && isDeepStrictEqual(row.images,batch.images) &&
      (!row.reusedFrom||observedOrigin(batch,row.reusedFrom)));
    const review = source.reviews.find(row=>row.batchId===batch.id);
    const carried = review ?? source.reusedResults?.find(row=>row.batchId===batch.id);
    const results = batch.assignments.flatMap(({itemId,checkId})=>{
      if(itemId===requirementCheck.itemId&&checkId===requirementCheck.checkId) return [];
      const row = carried?.results.find(result=>result.itemId===itemId&&result.checkId===checkId);
      if(!row || row.verdict==='not_checked') return [];
      if(row.reusedFrom) {
        const origin = observedOrigin(batch,row.reusedFrom);
        const original = origin?.reviews.find(review=>review.batchId===batch.id)?.results.find(result=>result.itemId===itemId&&result.checkId===checkId);
        if(!original||original.reusedFrom||original.verdict!==row.verdict||!isDeepStrictEqual(original.findings,row.findings)) return [];
      } else if(!observation) return [];
      return [{...row,reusedFrom:row.reusedFrom??localSource}];
    });

    if(observation && review && results.length===batch.assignments.length) {
      observations.push({...observation,reusedFrom:observation.reusedFrom??localSource});
      reviews.push({batchId:batch.id,results,reusedFrom:review.reusedFrom??localSource});
    } else if(results.length) {
      reusedResults.push({batchId:batch.id,results});
    }
  }
  return {observations,reviews,reusedResults};
}

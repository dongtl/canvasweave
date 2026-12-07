// Shared result selection v0.1.0; update from the API release artifact.
import type {Asset,CanvasImageView,DownloadItem,NodeRun,Task} from './contracts.js';

export interface DownloadSnapshot {task:Task;assets:Asset[];nodeRuns:NodeRun[];canvasImages:CanvasImageView[]}
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** Current saved results only. Shared by the API and UI; it performs no I/O or mutation. */
export function downloadResults(snapshot:DownloadSnapshot):DownloadItem[] {
 const {task,assets,nodeRuns,canvasImages}=snapshot;
 const byAsset=new Map(assets.filter(asset=>asset.taskId===task.id).map(asset=>[asset.id,asset]));
 const nodes=new Map(task.graph.nodes.map(node=>[node.id,node]));
 const eligible=(id:string)=>{const node=nodes.get(id);return node&&node.type!=='input'&&node.type!=='document.extract'&&node.data.canvasRole!=='candidate';};
 const result:DownloadItem[]=[],seen=new Set<string>();
 function add(asset:Asset,contentId?:string){
  if(seen.has(asset.id))return;
  seen.add(asset.id);result.push({assetId:asset.id,...(asset.version!==undefined?{version:asset.version}:{}),...(contentId?{contentId}:{})});
 }
 for(const image of canvasImages){
  if(!eligible(image.nodeId))continue;
  const current=byAsset.get(image.current.assetId);
  if(!current?.mimeType.startsWith('image/'))continue;
  // A source forwarded through an output is still source material. A saved result
  // position retains its identity when the user adopts an upload or edit there.
  // Candidate presence alone is not adoption. The current version qualifies even
  // if a read model retains its candidate flag; saved adopted history remains evidence.
  const adopted=[image.current,...image.versions.filter(version=>!version.candidate),
   ...(task.imageSelections?.[image.id]?.history.filter(version=>!version.candidate)??[])];
  const produced=adopted.some(version=>['generated','edit','layout'].includes(version.origin)||
   ['generated','layout','export'].includes(byAsset.get(version.assetId)?.kind??''));
  if(produced)add(current,image.id);
 }
 const latest=new Map<string,NodeRun>();
 for(const run of nodeRuns)if(run.taskId===task.id&&run.status==='succeeded'&&run.outputs&&eligible(run.nodeId))latest.set(run.nodeId,run);
 function visit(value:unknown):void {
  if(Array.isArray(value)){value.forEach(visit);return;}
  if(!record(value))return;
  if(typeof value.assetId==='string'){
   const asset=byAsset.get(value.assetId);
   if(asset&&!asset.mimeType.startsWith('image/')&&['generated','layout','export'].includes(asset.kind))add(asset);
   return;
  }
  Object.values(value).forEach(visit);
 }
 for(const run of latest.values())visit(run.outputs);
 return result;
}

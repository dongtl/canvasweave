import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp,open,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Zip,ZipPassThrough} from 'fflate';
import type {FastifyInstance} from 'fastify';
import type {Asset,DownloadItem,DownloadRequest} from './contracts.js';
import {ApiError,object} from './domain.js';
import {downloadResults,type DownloadSnapshot} from './download-selection.js';
import type {FileStore,StorageLocation} from './files.js';
import type {Store} from './store.js';

// Keep ZIP32 and temporary disk usage bounded without limiting ordinary galleries.
const MAX_ENTRIES=5000;
const MAX_FILE_BYTES=256*1024*1024;
const MAX_TOTAL_BYTES=1024*1024*1024;
const MAX_FILENAME_BYTES=220;
const COLLISION_SUFFIX_BYTES=Buffer.byteLength(` (${MAX_ENTRIES})`,'utf8');
const invalid=()=>new ApiError(400,'INVALID_DOWNLOAD_REQUEST','下载参数无效，请重新选择要下载的文件');
const tooLarge=()=>new ApiError(413,'DOWNLOAD_TOO_LARGE','下载超过单次限制（5000 个文件、单文件 256 MiB、总计 1 GiB），请分批下载');
const changed=()=>new ApiError(409,'DOWNLOAD_SELECTION_CHANGED','所选图片位置或文件版本已变化，请重新确认后下载');
const cancelled=()=>new ApiError(499,'DOWNLOAD_CANCELLED','下载已取消');

function requestBody(input:unknown):DownloadRequest {
 if(!object(input))throw invalid();
 if(input.scope==='all'&&Object.keys(input).length===1)return {scope:'all'};
 if(input.scope!=='selected'||Object.keys(input).some(key=>!['scope','items'].includes(key))||!Array.isArray(input.items))throw invalid();
 if(input.items.length>MAX_ENTRIES)throw tooLarge();
 const items:DownloadItem[]=input.items.map(value=>{
  if(!object(value)||Object.keys(value).some(key=>!['assetId','version','contentId'].includes(key))||
   typeof value.assetId!=='string'||!value.assetId.trim()||value.assetId.length>128||
   value.version!==undefined&&(!Number.isSafeInteger(value.version)||(value.version as number)<1)||
   value.contentId!==undefined&&(typeof value.contentId!=='string'||!value.contentId.trim()||value.contentId.length>4096))throw invalid();
  return {assetId:value.assetId,...(value.version!==undefined?{version:value.version as number}:{}),...(value.contentId!==undefined?{contentId:value.contentId as string}:{})};
 });
 return {scope:'selected',items};
}

function resolveSelection(snapshot:DownloadSnapshot,request:DownloadRequest):Asset[] {
 const refs=request.scope==='all'?downloadResults(snapshot):request.items;
 if(!refs.length)throw new ApiError(400,'DOWNLOAD_EMPTY','当前没有可下载的结果，请先选择已有文件');
 if(refs.length>MAX_ENTRIES)throw tooLarge();
 const assets=new Map(snapshot.assets.filter(asset=>asset.taskId===snapshot.task.id).map(asset=>[asset.id,asset]));
 const images=new Map(snapshot.canvasImages.map(image=>[image.id,image]));
 let declared=0;
 return refs.map(ref=>{
  const asset=assets.get(ref.assetId);
  if(!asset)throw new ApiError(400,'INVALID_DOWNLOAD_SELECTION','所选文件不属于当前项目，请重新选择');
  if(ref.contentId!==undefined){
   const view=images.get(ref.contentId);
   if(!view||view.current.assetId!==ref.assetId||view.current.assetVersion!==ref.version||asset.version!==ref.version)throw changed();
  }else if(ref.version!==undefined&&ref.version!==asset.version)throw changed();
  const size=(asset.metadata.storage as StorageLocation|undefined)?.byteSize;
  if(typeof size==='number'&&Number.isFinite(size)&&size>=0){declared+=size;if(size>MAX_FILE_BYTES||declared>MAX_TOTAL_BYTES)throw tooLarge();}
  return asset;
 });
}

function boundedFilename(name:string,maxBytes:number):string {
 const dot=name.lastIndexOf('.'),tail=dot>0?name.slice(dot):'';
 // Preserve ordinary extensions without letting an arbitrary long suffix consume
 // the entire filename budget. UTF-8 bytes also bound Windows UTF-16 units.
 const extension=Buffer.byteLength(tail,'utf8')<=32?tail:'';
 const base=extension?name.slice(0,dot):name;
 let length=Buffer.byteLength(extension,'utf8'),stem='';
 for(const character of base){
  const bytes=Buffer.byteLength(character,'utf8');
  if(length+bytes>maxBytes)break;
  stem+=character;length+=bytes;
 }
 return stem.replace(/[. ]+$/,'')+extension;
}

/** A leaf filename that can be extracted safely on Windows, macOS and Linux. */
export function downloadFilename(value:string,fallback='file'):string {
 const leaf=Buffer.from(value,'utf8').toString('utf8').normalize('NFC').split(/[\\/]/).at(-1)??'';
 let name=leaf.replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g,'_').trim().replace(/[. ]+$/,'');
 if(!name||name==='.'||name==='..')name=fallback;
 if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))name='_'+name;
 return boundedFilename(name,MAX_FILENAME_BYTES);
}

export function attachmentDisposition(value:string):string {
 const name=downloadFilename(value);
 const encoded=encodeURIComponent(name).replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
 const ascii=name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_');
 return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function entryNames(assets:Asset[]):string[] {
 const used=new Set<string>(),nextNumbers=new Map<string,number>();
 return assets.map(asset=>{
  // Every accepted selection fits a suffix through " (5000)" without further
  // shortening the stem or discarding its extension during collision handling.
  const original=boundedFilename(downloadFilename(asset.filename),MAX_FILENAME_BYTES-COLLISION_SUFFIX_BYTES),dot=original.lastIndexOf('.');
  const base=dot>0?original.slice(0,dot):original,extension=dot>0?original.slice(dot):'';
  const originalKey=original.toLocaleLowerCase('en-US');
  let number=nextNumbers.get(originalKey)??1,name=number===1?original:`${base} (${number})${extension}`;
  while(used.has(name.toLocaleLowerCase('en-US')))name=`${base} (${++number})${extension}`;
  nextNumbers.set(originalKey,number+1);
  used.add(name.toLocaleLowerCase('en-US'));return name;
 });
}

async function archiveFiles(assets:Asset[],files:FileStore,isCancelled:()=>boolean) {
 const directory=await mkdtemp(join(tmpdir(),'canvasweave-download-'));
 const path=join(directory,'results.zip');
 const cleanup=()=>rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:50});
 let handle:Awaited<ReturnType<typeof open>>|undefined;
 let zip:Zip|undefined;
 try{
  handle=await open(path,'wx');
  let pending:Promise<unknown>=Promise.resolve(),failure:Error|undefined,total=0;
  zip=new Zip((error,data)=>{
   if(error){failure=error;return;}
   // Drain every entry before reading the next. Only one file's bytes and its
   // current output chunks can be retained by this write queue.
   pending=pending.then(()=>handle!.writeFile(data));
  });
  const names=entryNames(assets);
  for(let index=0;index<assets.length;index++){
   if(isCancelled())throw cancelled();
   const asset=assets[index],location=asset.metadata.storage as StorageLocation|undefined;
   const data=await files.read(asset.id,location).catch(()=>{throw new ApiError(409,'DOWNLOAD_FILE_UNAVAILABLE','所选文件当前不可读取，下载未生成，请检查文件后重试');});
   if(isCancelled())throw cancelled();
   total+=data.length;
   if(data.length>MAX_FILE_BYTES||total>MAX_TOTAL_BYTES)throw tooLarge();
   if(location&&(location.byteSize!==data.length||location.sha256&&createHash('sha256').update(data).digest('hex')!==location.sha256))
    throw new ApiError(409,'DOWNLOAD_FILE_UNAVAILABLE','所选文件与保存信息不符，下载未生成，请检查文件后重试');
   const entry=new ZipPassThrough(names[index]);
   zip.add(entry);entry.push(data,true);
   await pending;if(failure)throw failure;
  }
  zip.end();await pending;if(failure)throw failure;
  if(isCancelled())throw cancelled();
  await handle.close();handle=undefined;
  return {path,cleanup};
 }catch(error){
  zip?.terminate();await handle?.close();await cleanup();
  if(error instanceof ApiError)throw error;
  throw new ApiError(500,'DOWNLOAD_FAILED','文件打包失败，下载未生成，请重试');
 }
}

export function registerDownloadRoutes(app:FastifyInstance,store:Store,files:FileStore) {
 app.post<{Params:{id:string}}>('/api/tasks/:id/downloads',async(req,reply)=>{
  const input=requestBody(req.body);
  // One transaction captures positions, immutable identities and project ownership.
  const snapshot=await store.projectSnapshot(req.params.id);
  const assets=resolveSelection(snapshot,input);
  let stopped=false;
  const stop=()=>{stopped=true;};
  const closed=()=>{if(!reply.raw.writableFinished)stop();};
  req.raw.once('aborted',stop);reply.raw.once('close',closed);
  let archive:Awaited<ReturnType<typeof archiveFiles>>;
  try{archive=await archiveFiles(assets,files,()=>stopped||req.raw.aborted);}
  catch(error){req.raw.off('aborted',stop);reply.raw.off('close',closed);throw error;}
  const stream=createReadStream(archive.path);
  const disconnect=()=>{if(!reply.raw.writableFinished)stream.destroy();};
  reply.raw.off('close',closed);reply.raw.once('close',disconnect);
  stream.once('close',()=>{
   req.raw.off('aborted',stop);reply.raw.off('close',disconnect);
   void archive.cleanup().catch(error=>app.log.error(error,'Download temporary archive cleanup failed'));
  });
  reply.type('application/zip').header('Content-Disposition',attachmentDisposition(downloadFilename(snapshot.task.title,'project')+'-results.zip'));
  return reply.send(stream);
 });
}

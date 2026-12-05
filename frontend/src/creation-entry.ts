import type {Asset} from './generated/contracts';

export interface CreationAttempt {
 requestId:string; message:string; files:File[]; title:string; requirement:string;
 taskId?:string; uploaded:number; assets:Asset[]; complete:boolean;
 locale:'zh-CN'|'en';fileRequests:string[];failedUpload?:{index:number;definitive:boolean};
}
export function creationAttempt(requestId:string,message:string,files:File[],locale:string):CreationAttempt {
 const text=message.trim();
 return {requestId,message:text,files:[...files],title:(text.split(/\r?\n/)[0]||files[0]?.name|| (locale==='en'?'New creation':'新创作')).slice(0,60),
  requirement:text||(locale==='en'?'Organize uploaded materials':'整理上传的素材'),uploaded:0,assets:[],complete:false,locale:locale==='en'?'en':'zh-CN',fileRequests:files.map((_,i)=>`${requestId}:upload:${i}`)};
}
export function discardRejectedFile(attempt:CreationAttempt):boolean {
 if(!attempt.failedUpload?.definitive||attempt.failedUpload.index!==attempt.uploaded)return false;
 attempt.files.splice(attempt.uploaded,1);attempt.fileRequests.splice(attempt.uploaded,1);attempt.failedUpload=undefined;return true;
}
interface Ports {
 create(body:{requestId:string;title:string;requirement:string}):Promise<{id:string}>;
 upload(taskId:string,file:File,requestId:string):Promise<Asset[]>;
 chat(taskId:string,message:string,refs:Array<{assetId:string;version?:number}>,requestId:string,locale:'zh-CN'|'en'):Promise<unknown>;
}
export async function beginCreation(attempt:CreationAttempt,ports:Ports):Promise<string> {
 if(attempt.complete)return attempt.taskId!;
 if(!attempt.taskId)attempt.taskId=(await ports.create({requestId:attempt.requestId,title:attempt.title,requirement:attempt.requirement})).id;
 while(attempt.uploaded<attempt.files.length){
  try{
   const assets=await ports.upload(attempt.taskId,attempt.files[attempt.uploaded],attempt.fileRequests[attempt.uploaded]);
   attempt.assets.push(...assets);attempt.uploaded++;attempt.failedUpload=undefined;
  }catch(error){const status=(error as {status?:number}).status;attempt.failedUpload={index:attempt.uploaded,definitive:[400,413,415,422].includes(status??0)};throw error;}
 }
 if(attempt.message)await ports.chat(attempt.taskId,attempt.message,attempt.assets.map(a=>({assetId:a.id,...(a.version!==undefined?{version:a.version}:{})})),attempt.requestId+':chat',attempt.locale);
 attempt.complete=true;return attempt.taskId;
}

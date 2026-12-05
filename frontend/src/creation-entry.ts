import type {Asset} from './generated/contracts';

export interface CreationAttempt {
 requestId:string; message:string; files:File[]; title:string; requirement:string;
 taskId?:string; uploaded:number; assets:Asset[]; complete:boolean;
}
export function creationAttempt(requestId:string,message:string,files:File[],locale:string):CreationAttempt {
 const text=message.trim();
 return {requestId,message:text,files:[...files],title:(text.split(/\r?\n/)[0]||files[0]?.name|| (locale==='en'?'New creation':'新创作')).slice(0,60),
  requirement:text||(locale==='en'?'Organize uploaded materials':'整理上传的素材'),uploaded:0,assets:[],complete:false};
}
interface Ports {
 create(body:{requestId:string;title:string;requirement:string}):Promise<{id:string}>;
 upload(taskId:string,file:File):Promise<Asset[]>;
 chat(taskId:string,message:string,refs:Array<{assetId:string;version?:number}>,requestId:string):Promise<unknown>;
}
export async function beginCreation(attempt:CreationAttempt,ports:Ports):Promise<string> {
 if(attempt.complete)return attempt.taskId!;
 if(!attempt.taskId)attempt.taskId=(await ports.create({requestId:attempt.requestId,title:attempt.title,requirement:attempt.requirement})).id;
 while(attempt.uploaded<attempt.files.length){
  const assets=await ports.upload(attempt.taskId,attempt.files[attempt.uploaded]);
  attempt.assets.push(...assets);attempt.uploaded++;
 }
 if(attempt.message)await ports.chat(attempt.taskId,attempt.message,attempt.assets.map(a=>({assetId:a.id,...(a.version!==undefined?{version:a.version}:{})})),attempt.requestId+':chat');
 attempt.complete=true;return attempt.taskId;
}

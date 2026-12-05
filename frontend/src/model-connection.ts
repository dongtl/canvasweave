import type {ModelBindings,ModelCatalog} from './generated/contracts';
export interface ModelConnectionInput {
 requestId:string;label:string;provider:'openai'|'openai_compatible'|'volcengine'|'gemini';mode:'direct'|'gateway';baseUrl:string;apiKey:string;
 chatModel?:string;imageModel?:string;chatApiFlavor?:string;imageApiFlavor?:string;vision?:boolean;maxInputImages?:number;imageReferences?:boolean;imageEdit?:boolean;maxReferenceImages?:number;gateway?:{type?:string;version?:string;singleSubmission?:boolean};
}
export interface ModelConnectionResult {catalog:ModelCatalog;profiles:{main?:string;imageGenerate?:string}}
export function connectionBindings(current:ModelBindings,result:ModelConnectionResult):ModelBindings {
 const next={...current};
 if(result.profiles.main){next.main=result.profiles.main;const p=result.catalog.profiles.find(p=>p.id===next.main);if(next.vision==='follow_main'&&p?.capabilities.vision!=='supported')next.vision=null;}
 if(result.profiles.imageGenerate){next.imageGenerate=result.profiles.imageGenerate;const p=result.catalog.profiles.find(p=>p.id===next.imageGenerate);if(next.imageEdit==='follow_image_generate'&&p?.capabilities.edit!=='supported')next.imageEdit=null;}
 return next;
}

import type {ModelBindings,ModelCatalog} from './generated/contracts';
export interface ModelConnectionInput {
 requestId:string;label:string;provider:'openai'|'openai_compatible'|'volcengine'|'gemini';mode:'direct'|'gateway';baseUrl:string;apiKey:string;
 chatModel?:string;imageModel?:string;chatApiFlavor?:string;imageApiFlavor?:string;vision?:boolean;maxInputImages?:number;imageReferences?:boolean;imageEdit?:boolean;maxReferenceImages?:number;gateway?:{type?:string;version?:string;singleSubmission?:boolean};
}
export interface ConnectionDraft {
 provider:ModelConnectionInput['provider'];mode:ModelConnectionInput['mode'];label:string;url:string;key:string;
 chat:string;image:string;vision:boolean;references:boolean;edit:boolean;limit:string;inputLimit:string;single:boolean;chatFlavor:string;imageFlavor:string;
}
const protocols={
 openai:{chat:['chat_completions','responses'],image:['openai_images']},
 openai_compatible:{chat:['chat_completions','responses'],image:['openai_images']},
 volcengine:{chat:['chat_completions'],image:['ark_images']},
 gemini:{chat:['gemini_generate_content'],image:['gemini_generate_content','gemini_interactions']},
};
export function connectionProtocols(provider:ConnectionDraft['provider'],mode:ConnectionDraft['mode'],purpose:'chat'|'image'):string[]{
 const direct=protocols[provider][purpose];
 const adapters=purpose==='chat'?['chat_completions','responses','gemini_generate_content']:['openai_images','ark_images','gemini_generate_content','gemini_interactions'];
 return mode==='gateway'?[...new Set([...direct,...adapters])]:[...direct];
}
export type ConnectionDraftErrors=Partial<Record<'models'|'chatFlavor'|'imageFlavor'|'inputLimit'|'limit'|'gateway',string>>;
export function connectionDraftErrors(draft:ConnectionDraft,maxReferenceImages?:number):ConnectionDraftErrors {
 const errors:ConnectionDraftErrors={},chat=!!draft.chat.trim(),image=!!draft.image.trim();
 if(!chat&&!image)errors.models='请至少填写对话或图片生成模型 ID。';
 if(chat&&draft.chatFlavor&&!connectionProtocols(draft.provider,draft.mode,'chat').includes(draft.chatFlavor))errors.chatFlavor='请选择当前服务支持的对话接口形式。';
 if(image&&draft.imageFlavor&&!connectionProtocols(draft.provider,draft.mode,'image').includes(draft.imageFlavor))errors.imageFlavor='请选择当前服务支持的图片接口形式。';
 const validCount=(raw:string,max:number)=>raw.trim()!==''&&Number.isInteger(Number(raw))&&Number(raw)>=1&&Number(raw)<=max;
 if(chat&&draft.vision&&!validCount(draft.inputLimit,20))errors.inputLimit='请填写单次看图数量上限：1–20 之间的整数，并以该型号实际限制为准。';
 if(image&&draft.references&&!validCount(draft.limit,100))errors.limit='请填写最多参考图数量：1–100 之间的整数，并以该型号实际限制为准。';
 if(image&&draft.references&&validCount(draft.limit,100)&&maxReferenceImages!==undefined&&Number(draft.limit)>maxReferenceImages)errors.limit='当前型号最多支持 {max} 张参考图，请减少数量。'.replace('{max}',String(maxReferenceImages));
 if(image&&draft.mode==='gateway'&&!draft.single)errors.gateway='图片请求需要网关保证不自动重试或切换后备路由，请确认后再保存。';
 return errors;
}
export function connectionPayload(draft:ConnectionDraft,requestId:string,defaultLabel:string):ModelConnectionInput {
 return {requestId,label:draft.label.trim()||defaultLabel,provider:draft.provider,mode:draft.mode,baseUrl:draft.url.trim(),apiKey:draft.key,
  ...(draft.chat.trim()?{chatModel:draft.chat.trim(),vision:draft.vision,...(draft.vision?{maxInputImages:Number(draft.inputLimit)}:{}),...(draft.chatFlavor?{chatApiFlavor:draft.chatFlavor}:{})}:{}),
  ...(draft.image.trim()?{imageModel:draft.image.trim(),imageReferences:draft.references,imageEdit:draft.edit,...(draft.references?{maxReferenceImages:Number(draft.limit)}:draft.edit?{maxReferenceImages:1}:{}),...(draft.imageFlavor?{imageApiFlavor:draft.imageFlavor}:{})}:{}),
  ...(draft.mode==='gateway'?{gateway:draft.image.trim()?{singleSubmission:draft.single}:{}}:{})};
}
export interface ModelConnectionResult {catalog:ModelCatalog;profiles:{main?:string;imageGenerate?:string}}
export function connectionBindings(current:ModelBindings,result:ModelConnectionResult):ModelBindings {
 const next={...current};
 if(result.profiles.main){next.main=result.profiles.main;const p=result.catalog.profiles.find(p=>p.id===next.main);if(next.vision==='follow_main'&&p?.capabilities.vision!=='supported')next.vision=null;}
 if(result.profiles.imageGenerate){next.imageGenerate=result.profiles.imageGenerate;const p=result.catalog.profiles.find(p=>p.id===next.imageGenerate);if(next.imageEdit==='follow_image_generate'&&p?.capabilities.edit!=='supported')next.imageEdit=null;}
 return next;
}

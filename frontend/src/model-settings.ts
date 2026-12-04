import type {ModelBindings,ModelPurpose,ModelProfile,ModelCatalog,ModelSettings,ModelCheckRequest,ModelCheck,ModelReceipt} from './generated/contracts';
export const modelPurposes:ModelPurpose[]=['main','vision','imageGenerate','imageEdit'];
export const purposeLabels:Record<ModelPurpose,string>={main:'对话与规划',vision:'看图与审阅',imageGenerate:'图片生成',imageEdit:'图片修改'};
const capabilities:Record<ModelPurpose,string>={main:'tools',vision:'vision',imageGenerate:'generate',imageEdit:'edit'};
const chatForms=['chat_completions','responses','gemini_generate_content'];
const imageForms=['ark_images','openai_images','gemini_generate_content','gemini_interactions'];
export function modelChoices(profiles:ModelProfile[],purpose:ModelPurpose){return profiles.filter(p=>p.available!==false&&p.capabilities[capabilities[purpose]]==='supported'&&
 (purpose==='main'||purpose==='vision'?chatForms:imageForms).includes(p.apiFlavor)&&
 (purpose==='main'||purpose==='vision'||p.mode==='direct'||p.gateway.singleSubmission===true));}
export function selectionErrors(bindings:ModelBindings,catalog:ModelCatalog):Partial<Record<ModelPurpose,string>>{
 const errors:Partial<Record<ModelPurpose,string>>={};
 for(const purpose of modelPurposes){let id=bindings[purpose];if(id===null)continue;
  if(purpose==='vision'&&id==='follow_main')id=bindings.main;
  if(purpose==='imageEdit'&&id==='follow_image_generate')id=bindings.imageGenerate;
  if(id===null){errors[purpose]='跟随的用途尚未选择模型';continue;}
  if(!modelChoices(catalog.profiles,purpose).some(p=>p.id===id))errors[purpose]='该档案缺少此用途的能力、有效连接或调用保障';
 }return errors;
}
export function checkBudget(capability:ModelCheckRequest['capability'],live:boolean){return live?(capability==='tools'?2:1):0;}
export function checkIdentity(check:ModelCheck,catalog:ModelCatalog){
 const purpose:ModelPurpose=check.capability==='tools'?'main':check.capability==='vision'?'vision':check.capability==='edit'?'imageEdit':'imageGenerate';
 const captured=check.snapshot?.profiles?.[purpose],current=catalog.profiles.find(p=>p.id===check.profileId);
 return {label:captured?.label??check.profileId,model:captured?.model??null,revision:captured?.revision??null,
   stale:!captured||!current||current.revision!==captured.revision};
}
export function receiptSummary(receipt:ModelReceipt|undefined){if(!receipt)return;return {
 requested:receipt.requestedProvider+' / '+receipt.requestedModel,
 reported:receipt.reportedModel?[receipt.reportedProvider,receipt.reportedModel].filter(Boolean).join(' / '):null,
 boundary:receipt.evidenceBoundary,references:receipt.referenceCount,submission:receipt.submission,
};}
export const sameBindings=(a:ModelBindings|null,b:ModelBindings|null)=>a!==null&&b!==null&&modelPurposes.every(p=>a[p]===b[p]);
export interface ModelDraftState {base:ModelSettings|null;draft:ModelBindings|null;seq:number;loading:boolean;conflict:boolean}
export const initialModelState:ModelDraftState={base:null,draft:null,seq:0,loading:false,conflict:false};
type Action={type:'load';seq:number}|{type:'loaded';seq:number;value:ModelSettings}|{type:'failed';seq:number}|{type:'change';purpose:ModelPurpose;value:string|null}|{type:'saved';sent:ModelBindings;value:ModelSettings}|{type:'acknowledge'};
export function modelReducer(state:ModelDraftState,action:Action):ModelDraftState{
 switch(action.type){
 case 'load':return {...state,seq:action.seq,loading:true};
 case 'loaded':{
   if(state.seq!==action.seq)return state;
   const draft={...action.value.bindings};let collision=false;
   for(const purpose of modelPurposes){
     if(state.base&&state.draft&&state.draft[purpose]!==state.base.bindings[purpose]){
       draft[purpose]=state.draft[purpose];
       if(action.value.bindings[purpose]!==state.base.bindings[purpose]&&action.value.bindings[purpose]!==state.draft[purpose])collision=true;
     }
   }
   return {...state,base:action.value,draft,loading:false,conflict:state.conflict||collision};
 }
 case 'failed':return action.seq===state.seq?{...state,loading:false}:state;
 case 'change':return state.draft?{...state,draft:{...state.draft,[action.purpose]:action.value}}:state;
 case 'saved':return {...state,base:action.value,draft:sameBindings(state.draft,action.sent)?{...action.value.bindings}:state.draft,conflict:false};
 case 'acknowledge':return {...state,conflict:false};
 }
}

import {createHash,randomUUID} from 'node:crypto';
import type {Db} from './database.js';
import {ApiError,object,nonempty} from './domain.js';
import type {ExecuteRequest,Run,ModelPurpose,ModelBindings,ModelProfile,ModelCatalog,ModelSelectionSnapshot,ModelSettings,ModelCheckRequest,ModelCheck} from './contracts.js';
import {executionWithAncestors} from './acceptance.js';
import {request as httpRequest} from 'undici';

export const modelPurposes:ModelPurpose[]=['main','vision','imageGenerate','imageEdit'];
const profileKeys=new Set(['id','label','connectionId','connectionRevision','provider','mode','baseUrl','gateway','model','apiFlavor','revision','capabilitySource','capabilities','available']);
const snapshotKeys=new Set(['schemaVersion','id','localOnly','catalogRevision','bindingVersion','bindings','profiles']);
const gatewayKeys=new Set(['type','version','singleSubmission']);
const connectionFields=['requestId','label','provider','mode','baseUrl','apiKey','chatModel','imageModel','chatApiFlavor','imageApiFlavor',
  'vision','imageReferences','imageEdit','maxInputImages','maxReferenceImages','gateway'];
const chatFlavors=['chat_completions','responses','gemini_generate_content'];
const imageFlavors=['ark_images','openai_images','gemini_generate_content','gemini_interactions'];
const capabilityFlags=new Set(['tools','vision','generate','edit','references','mask','structuredOutput']);
const capabilityLimits=new Set(['maxReferenceImages','maxInputImages','maxImageBytes','maxPixels','contextWindowTokens','maxInputTokens','maxOutputTokens']);
const hex=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable=()=>new ApiError(503,'MODEL_SERVICE_UNAVAILABLE','模型服务暂不可用，请检查 Agent 后重试；本次尚未提交模型任务。');
const invalidConnection=()=>new ApiError(400,'MODEL_CONNECTION_INVALID','请检查连接地址、型号、密钥和能力设置；本次未提交模型任务。');
const connectionConflict=()=>new ApiError(409,'MODEL_CONNECTION_CONFLICT','该注册请求已用于不同内容，请检查已保存的连接。');
const purposeForCheck={tools:'main',vision:'vision',generate:'imageGenerate',references:'imageGenerate',edit:'imageEdit'} as const;
export const localModelSnapshot=():ModelSelectionSnapshot=>({schemaVersion:1,id:'local',localOnly:true,bindings:{},profiles:{}});

function boundedModelText(value:unknown,max:number):value is string{
  return typeof value==='string'&&value.trim().length>0&&[...value].length<=max;
}
function safeUrl(value:unknown):boolean{
  if(!boundedModelText(value,2048))return false;
  try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}
}
function connectionText(value:unknown,max:number,noSpace=false):value is string{
  return boundedModelText(value,max)&&value===value.trim()&&
    !/[\u0000-\u001F\u007F\uD800-\uDFFF\uFEFF]/u.test(value)&&(!noSpace||!/[\s\u0085]/u.test(value));
}
function registrationUrl(value:unknown):boolean{
  if(!connectionText(value,2048,true)||!/^https?:\/\/[^/]/i.test(value)||/[?#\\]/.test(value)||!safeUrl(value))return false;
  const url=new URL(value);
  const authority=value.split('/')[2];
  if(url.port==='0'||/[@%]/.test(authority))return false;
  if(url.hostname.startsWith('['))return /^\[[0-9a-fA-F:.]+\](?::[0-9]*)?$/.test(authority);
  if(!/^[a-zA-Z0-9_.-]+$/.test(url.hostname)||!/[a-zA-Z0-9_-]/.test(url.hostname))return false;
  // Reject numeric shorthand that the WHATWG parser would silently rewrite.
  const rawHost=authority.split(':')[0].replace(/\.$/,'');
  return !/^(?:\d+\.){3}\d+$/.test(url.hostname)||rawHost===url.hostname;
}
function validGateway(value:unknown):value is Record<string,unknown>{
  return object(value)&&Object.keys(value).every(key=>gatewayKeys.has(key)&&
    (key==='singleSubmission'?typeof value[key]==='boolean':typeof value[key]==='string'&&[...value[key]].length<=100));
}
function includesCredential(value:unknown,key:string,strict=false):boolean{
  if(typeof value==='string'){
    let decoded=value;
    try{decoded=decodeURIComponent(value);}catch{/* A URI escape can be an ordinary model name. */}
    return [value,decoded].some(text=>text===key||(strict||key.length>=8)&&text.includes(key));
  }
  if(Array.isArray(value))return value.some(item=>includesCredential(item,key,strict));
  return object(value)&&Object.entries(value).some(([name,item])=>includesCredential(name,key,strict)||includesCredential(item,key,strict));
}
function connectionRequest(input:unknown):Record<string,unknown>&{apiKey:string}{
  if(!object(input)||Object.keys(input).some(field=>!connectionFields.includes(field))||
    !connectionText(input.requestId,128,true)||!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.requestId)||
    !connectionText(input.label,200)||!connectionText(input.apiKey,4096,true)||!registrationUrl(input.baseUrl)||
    !['volcengine','openai','gemini','openai_compatible'].some(provider=>provider===input.provider)||
    !['direct','gateway'].some(mode=>mode===input.mode))throw invalidConnection();
  const {apiKey,...fields}=input;
  const validVisionLimit=input.vision===true?
    typeof input.maxInputImages==='number'&&Number.isInteger(input.maxInputImages)&&input.maxInputImages>=1&&input.maxInputImages<=20:
    input.maxInputImages===undefined;
  if((input.chatModel===undefined&&input.imageModel===undefined)||
    [input.chatModel,input.imageModel].some(model=>model!==undefined&&!connectionText(model,200,true))||
    (input.chatApiFlavor!==undefined&&!chatFlavors.some(flavor=>flavor===input.chatApiFlavor))||
    (input.imageApiFlavor!==undefined&&!imageFlavors.some(flavor=>flavor===input.imageApiFlavor))||
    [input.vision,input.imageReferences,input.imageEdit].some(flag=>flag!==undefined&&typeof flag!=='boolean')||!validVisionLimit||
    (input.maxReferenceImages!==undefined&&(!Number.isSafeInteger(input.maxReferenceImages)||Number(input.maxReferenceImages)<1||Number(input.maxReferenceImages)>100))||
    (input.gateway!==undefined&&(!validGateway(input.gateway)||input.mode==='direct'&&Object.keys(input.gateway).length>0))||
    (input.chatModel===undefined&&(input.chatApiFlavor!==undefined||input.vision!==undefined))||
    (input.imageModel===undefined&&[input.imageApiFlavor,input.imageReferences,input.imageEdit,input.maxReferenceImages].some(value=>value!==undefined)))throw invalidConnection();
  const userFields=[input.requestId,input.label,input.baseUrl,input.chatModel,input.imageModel,...Object.values(input.gateway??{})];
  if(includesCredential(userFields,apiKey,true)||includesCredential(fields,apiKey))throw invalidConnection();
  return {...fields,apiKey};
}
function validCapabilities(value:unknown):boolean{
  return object(value)&&Object.entries(value).every(([name,item])=>{
    if(capabilityFlags.has(name))return item==='supported'||item==='unsupported'||item==='unknown';
    if(capabilityLimits.has(name))return typeof item==='number'&&Number.isInteger(item)&&item>=1&&item<=1_000_000_000;
    return name==='supportedSizes'&&Array.isArray(item)&&item.length>=1&&item.length<=100&&item.every(size=>
      typeof size==='string'&&/^(?:[1-9]\d{0,4}x[1-9]\d{0,4}|1K|1\.5K|2K|3K|4K|auto)$/.test(size));
  });
}
function validBindings(value:unknown):value is ModelBindings{
  return object(value)&&Object.keys(value).every(p=>modelPurposes.includes(p as ModelPurpose))&&
    modelPurposes.every(p=>value[p]===null||nonempty(value[p],128));
}
function validProfile(value:unknown,withAvailability=false):value is ModelProfile{
  return object(value)&&Object.keys(value).every(k=>profileKeys.has(k))&&
    ['id','label','connectionId','provider','model','apiFlavor','capabilitySource'].every(k=>boundedModelText(value[k],200))&&
    hex(value.connectionRevision)&&hex(value.revision)&&['direct','gateway'].includes(String(value.mode))&&safeUrl(value.baseUrl)&&
    validGateway(value.gateway)&&validCapabilities(value.capabilities)&&
    (!withAvailability||typeof value.available==='boolean');
}
function validSnapshot(value:unknown):value is ModelSelectionSnapshot{
  const profiles=object(value)&&object(value.profiles)?value.profiles:undefined;
  return object(value)&&Object.keys(value).every(k=>snapshotKeys.has(k))&&value.schemaVersion===1&&hex(value.id)&&value.localOnly===false&&hex(value.catalogRevision)&&
    (value.bindingVersion===undefined||Number.isSafeInteger(value.bindingVersion)&&Number(value.bindingVersion)>=0)&&validBindings(value.bindings)&&object(value.profiles)&&
    profiles!==undefined&&Object.keys(profiles).length===4&&modelPurposes.every(p=>profiles[p]===null||validProfile(profiles[p]));
}
function publicCatalog(value:unknown):ModelCatalog{
  if(!object(value)||Object.keys(value).some(k=>!['schemaVersion','revision','profiles','defaults','legacy','managerUrl'].includes(k))||value.schemaVersion!==1||!hex(value.revision)||
    !Array.isArray(value.profiles)||value.profiles.length>300||!value.profiles.every(p=>validProfile(p,true))||!validBindings(value.defaults)||
    typeof value.legacy!=='boolean'||(value.managerUrl!==null&&!safeUrl(value.managerUrl)))throw unavailable();
  return structuredClone(value) as unknown as ModelCatalog;
}
function validReceipt(value:unknown):boolean{
  const fields=['requestedProvider','requestedModel','reportedProvider','reportedModel','profileId','profileRevision','providerRequestId',
    'evidenceBoundary','referenceHashes','referenceCount','userPrompt','effectivePrompt','size','operation','submission'];
  if(!object(value)||Object.keys(value).some(k=>!fields.includes(k))||!nonempty(value.requestedProvider,100)||!boundedModelText(value.requestedModel,200)||
    !['provider_request','gateway_request'].includes(String(value.evidenceBoundary))||!['not_sent','sent','unknown'].includes(String(value.submission))||
    !Array.isArray(value.referenceHashes)||value.referenceHashes.length>100||!value.referenceHashes.every(hex)||value.referenceCount!==value.referenceHashes.length||
    typeof value.userPrompt!=='string'||value.userPrompt.length>100000||typeof value.effectivePrompt!=='string'||value.effectivePrompt.length>200000||
    (value.size!==null&&!nonempty(value.size,100)))return false;
  return ['reportedProvider','reportedModel','providerRequestId','profileId','profileRevision','operation'].every(k=>value[k]===undefined||value[k]===null||boundedModelText(value[k],200));
}

export function requiredModelPurposes(run:Run,input:ExecuteRequest):ModelPurpose[]{
  if(['chat','resume','delegate'].includes(run.operation))return ['main'];
  if(run.operation==='export')return [];
  const graph=input.task.graph;
  if(graph.schemaVersion!==2){
    if(run.operation==='generate'||run.operation==='extract'){
      const plans=graph.nodes.filter(n=>n.type==='plan');
      const sources=new Map(graph.nodes.filter(n=>n.type==='source').map(n=>[n.id,n]));
      const pendingSources=input.assets.some(a=>a.kind==='source'&&a.nodeId&&sources.has(a.nodeId)&&
        !['complete','needs_visual_review'].includes(String(sources.get(a.nodeId)!.data.extractionStatus)));
      const missingFacts=plans.some(n=>!n.data.facts||(Array.isArray(n.data.facts)&&!n.data.facts.length));
      const planning=!plans.length||plans.some(n=>n.data.needsRebind)||run.operation==='generate'&&(pendingSources||missingFacts);
      if(run.operation==='extract'&&!planning)return [];
      // Legacy execution always walks target descendants, then their ancestors;
      // its scope semantics differ from v2 and a prepared plan is only read.
      const targets=run.operation==='generate'&&(input.nodeIds?.length||run.nodeId)?
        (input.nodeIds?.length?input.nodeIds:[run.nodeId!]):graph.nodes.filter(n=>n.type==='export').map(n=>n.id);
      const ids=new Set(targets.flatMap(id=>[...executionWithAncestors(graph,
        {...run,nodeId:id,scope:'downstream',targetNodeIds:undefined})]));
      const images=graph.nodes.filter(n=>ids.has(n.id)&&n.type==='image');
      return [...new Set<ModelPurpose>([...(planning?['main' as const]:[]),
        ...images.flatMap(n=>n.data.strategy==='preserve'?[]:[(n.data.strategy==='edit'?'imageEdit':'imageGenerate') as ModelPurpose]),
        ...(!plans.length&&!graph.nodes.some(n=>n.type==='image')?['imageGenerate' as const]:[])])];
    }
    const selected=graph.nodes.filter(n=>!run.nodeId||n.id===run.nodeId);
    return [...new Set(selected.flatMap(n=>n.type==='plan'?['main' as const]:n.type==='image'&&n.data.strategy!=='preserve'?[(n.data.strategy==='edit'?'imageEdit':'imageGenerate') as ModelPurpose]:[]))];
  }
  if(run.operation==='extract')return [];
  const ids=executionWithAncestors(graph,run,input.reuseOutputs);
  const selected=graph.nodes.filter(n=>ids.has(n.id)&&!input.reuseOutputs?.[n.id]);
  const hasImages=(value:unknown):boolean=>{
    if(!object(value))return false;
    if(value.type==='constant')return Array.isArray(value.content)?value.content.length>0:!!value.content;
    if(value.type==='collection'&&Array.isArray(value.content))return value.content.some(hasImages);
    return true; // Resolve dynamic bindings conservatively at execution.
  };
  return [...new Set(selected.flatMap(n=>n.type==='llm'?[
    (hasImages(n.data.inputsValues?.images)?'vision':'main') as ModelPurpose]:n.type==='image.generate'?['imageGenerate' as const]:n.type==='image.edit'?['imageEdit' as const]:[]))];
}

export class ModelService{
  constructor(private readonly agentUrl:string,private readonly token:string,private readonly timeoutMs=3000){}
  private async request(path:string,body?:unknown,timeout=this.timeoutMs):Promise<any>{
    try{
      const response=await httpRequest(new URL(path,this.agentUrl),{method:body===undefined?'GET':'POST',
        headers:{'X-Internal-Token':this.token,...(body===undefined?{}:{'Content-Type':'application/json'})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),headersTimeout:timeout,bodyTimeout:timeout,
        idempotent:false,signal:AbortSignal.timeout(timeout)});
      const text=await response.body.text();if(text.length>2*1024*1024)throw unavailable();
      if(response.statusCode>=300&&response.statusCode<400)throw unavailable();
      const result=JSON.parse(text);
      if(response.statusCode<200||response.statusCode>=300){
        const allowed=['MODEL_CATALOG_CHANGED','MODEL_SELECTION_INVALID','MODEL_UNAVAILABLE','MODEL_CAPABILITY_UNAVAILABLE','MODEL_GATEWAY_UNVERIFIED',
          'MODEL_CONNECTION_INVALID','MODEL_CONNECTION_CONFLICT'];
        const code=object(result)&&allowed.includes(String(result.code))?String(result.code):'MODEL_SERVICE_UNAVAILABLE';
        if(code==='MODEL_CONNECTION_INVALID')throw invalidConnection();
        if(code==='MODEL_CONNECTION_CONFLICT')throw connectionConflict();
        throw new ApiError(response.statusCode===409?409:response.statusCode>=500?503:400,code,
          code==='MODEL_CATALOG_CHANGED'?'模型目录已变化，请重新加载后确认选择。':'所选模型配置或能力不可用，请检查模型设置；本次未提交模型任务。');
      }
      return result;
    }catch(error){if(error instanceof ApiError)throw error;throw unavailable();}
  }
  async catalog():Promise<ModelCatalog>{return publicCatalog(await this.request('/v1/models'));}
  async connectionGuidance(input:unknown):Promise<{maxReferenceImages:number|null}>{
    if(!object(input)||Object.keys(input).some(k=>!['provider','mode','imageModel','imageApiFlavor'].includes(k))||
       !['openai','openai_compatible','volcengine','gemini'].some(v=>v===input.provider)||!['direct','gateway'].some(v=>v===input.mode)||
       !connectionText(input.imageModel,200,true)||(input.imageApiFlavor!==undefined&&!imageFlavors.some(v=>v===input.imageApiFlavor)))throw invalidConnection();
    const value=await this.request('/v1/models/connections/guidance',input);
    if(!object(value)||Object.keys(value).length!==1||!Object.hasOwn(value,'maxReferenceImages')||
       !(value.maxReferenceImages===null||Number.isInteger(value.maxReferenceImages)&&Number(value.maxReferenceImages)>=1&&Number(value.maxReferenceImages)<=100))throw unavailable();
    return {maxReferenceImages:value.maxReferenceImages as number|null};
  }
  async registerConnection(input:unknown):Promise<{catalog:ModelCatalog;profiles:{main?:string;imageGenerate?:string}}>{
    const fields=connectionRequest(input);
    const result:unknown=await this.request('/v1/models/connections',fields);
    if(!object(result)||Object.keys(result).some(key=>!['catalog','profiles'].includes(key))||!object(result.profiles)||
      includesCredential(result,fields.apiKey))throw unavailable();
    const catalog=publicCatalog(result.catalog);
    const expected:Record<string,unknown>={main:fields.chatModel,imageGenerate:fields.imageModel};
    const profiles:Record<string,string>={};
    if(Object.keys(result.profiles).some(purpose=>!Object.hasOwn(expected,purpose)))throw unavailable();
    for(const [purpose,model] of Object.entries(expected)){
      const id=result.profiles[purpose];
      if(model===undefined&&id===undefined)continue;
      if(!nonempty(id,128)||!catalog.profiles.some(profile=>profile.id===id&&profile.model===model&&profile.available))throw unavailable();
      profiles[purpose]=id;
    }
    return {catalog,profiles};
  }
  private async preferences(db:Db):Promise<{version:number;bindings:ModelBindings}|undefined>{
    const row=await db.one(`SELECT version,body FROM ${db.table('media_workflow_model_settings')} WHERE id=1`);
    return row?{version:Number(row.version),bindings:JSON.parse(row.body)}:undefined;
  }
  async settings(db:Db):Promise<ModelSettings>{
    const [catalog,saved,rows]=await Promise.all([this.catalog(),this.preferences(db),db.many(`SELECT body FROM ${db.table('media_workflow_model_checks')} ORDER BY created_at DESC LIMIT 20`)]);
    return {version:saved?.version??0,bindings:saved?.bindings??catalog.defaults,catalog,checks:rows.map(r=>JSON.parse(r.body))};
  }
  async resolve(bindings:ModelBindings,required:ModelPurpose[],catalogRevision:string,bindingVersion:number):Promise<ModelSelectionSnapshot>{
    const result=await this.request('/v1/models/resolve',{bindings,required,expectedRevision:catalogRevision,bindingVersion});
    if(!validSnapshot(result))throw unavailable();
    return result;
  }
  async save(db:Db,input:unknown):Promise<ModelSettings>{
    if(!object(input)||Object.keys(input).some(k=>!['expectedVersion','bindings','catalogRevision'].includes(k))||
      !Number.isSafeInteger(input.expectedVersion)||Number(input.expectedVersion)<0||!validBindings(input.bindings)||!hex(input.catalogRevision))
      throw new ApiError(400,'MODEL_SELECTION_INVALID','请选择已注册的模型档案和有效的设置版本。');
    const saved=await this.preferences(db);if((saved?.version??0)!==input.expectedVersion)
      throw new ApiError(409,'MODEL_SETTINGS_CONFLICT','模型设置已在其他位置更新；当前选择已保留，请重新加载后保存。');
    const catalog=await this.catalog();
    const resolved=await this.resolve(input.bindings,[],String(input.catalogRevision),Number(input.expectedVersion)+1);
    if(input.bindings.vision==='follow_main'&&resolved.profiles.main&&resolved.profiles.main.capabilities.vision!=='supported')
      throw new ApiError(400,'MODEL_SELECTION_INVALID','当前主模型不能看图，请单独选择视觉模型或关闭此用途。');
    const version=Number(input.expectedVersion)+1;
    await db.exec(`INSERT INTO ${db.table('media_workflow_model_settings')}(id,version,body) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,body=excluded.body`,[version,JSON.stringify(input.bindings)]);
    return {version,bindings:structuredClone(input.bindings),catalog,checks:(await db.many(`SELECT body FROM ${db.table('media_workflow_model_checks')} ORDER BY created_at DESC LIMIT 20`)).map(r=>JSON.parse(r.body))};
  }
  async preview(db:Db,required:boolean){
    const saved=await this.preferences(db);
    const catalog=required?await this.catalog():undefined;
    const bindings=saved?.bindings??catalog?.defaults;
    const token=(required?'models:':'local:')+hash({version:saved?.version??0,catalogRevision:catalog?.revision??null,bindings:bindings??null});
    return {token,version:saved?.version??0,catalogRevision:catalog?.revision??null,
      profiles:catalog?modelPurposes.map(purpose=>{let id=bindings![purpose];if(id==='follow_main')id=bindings!.main;if(id==='follow_image_generate')id=bindings!.imageGenerate;
        const p=catalog.profiles.find(p=>p.id===id);return {purpose,id:p?.id??null,label:p?.label??null,model:p?.model??null};}):[]};
  }
  async capture(db:Db,run:Run,input:ExecuteRequest,source?:Run,expectedToken?:string):Promise<ModelSelectionSnapshot>{
    if(source){
      if(!source.modelSnapshot)throw new ApiError(409,'MODEL_SNAPSHOT_REQUIRED','原运行未记录模型选择，请明确发起新任务。');
      return structuredClone(source.modelSnapshot);
    }
    const required=requiredModelPurposes(run,input);
    // A user can select only local steps from a preview that also listed paid steps.
    // Verify against the preview's boundary, rather than changing its meaning here.
    if(!required.length&&expectedToken!==undefined){const preview=await this.preview(db,expectedToken.startsWith('models:'));if(preview.token!==expectedToken)
      throw new ApiError(409,'CANVAS_MODEL_CHANGED','模型选择已变化，请重新预览后确认更新。');}
    if(!required.length)return localModelSnapshot();
    const saved=await this.preferences(db),catalog=await this.catalog();
    const bindings=saved?.bindings??catalog.defaults;
    if(expectedToken!==undefined&&'models:'+hash({version:saved?.version??0,catalogRevision:catalog.revision,bindings})!==expectedToken)
      throw new ApiError(409,'CANVAS_MODEL_CHANGED','模型选择已变化，请重新预览后确认更新。');
    return this.resolve(bindings,required,catalog.revision,saved?.version??0);
  }
  async beginCheck(db:Db,input:unknown):Promise<{check:ModelCheck;created:boolean}>{
    if(!object(input)||Object.keys(input).some(k=>!['requestId','profileId','capability','live','maxCalls','catalogRevision'].includes(k))||
      !nonempty(input.requestId,128)||!nonempty(input.profileId,128)||!Object.hasOwn(purposeForCheck,String(input.capability))||typeof input.live!=='boolean'||!hex(input.catalogRevision)||
      input.maxCalls!==(input.live?(input.capability==='tools'?2:1):0))throw new ApiError(400,'MODEL_CHECK_INVALID','请选择测试能力，并明确确认本次最多调用次数。');
    const request=input as unknown as ModelCheckRequest;
    const fingerprint=hash(request);
    const previous=await db.one(`SELECT body,fingerprint FROM ${db.table('media_workflow_model_checks')} WHERE request_id=?`,[request.requestId]);
    if(previous){if(previous.fingerprint!==fingerprint)throw new ApiError(409,'IDEMPOTENCY_CONFLICT','测试编号已用于其他选择');return{check:JSON.parse(previous.body),created:false};}
    const catalog=await this.catalog();
    const bindings={...catalog.defaults,[purposeForCheck[request.capability]]:request.profileId};
    const snapshot=await this.resolve(bindings,[purposeForCheck[request.capability]],request.catalogRevision,0);
    const time=new Date().toISOString();
    const check:ModelCheck={...request,id:randomUUID(),snapshot,status:'running',createdAt:time,updatedAt:time};
    await db.exec(`INSERT INTO ${db.table('media_workflow_model_checks')}(id,request_id,fingerprint,status,created_at,body) VALUES(?,?,?,?,?,?)`,[check.id,request.requestId,fingerprint,check.status,time,JSON.stringify(check)]);
    return {check,created:true};
  }
  async performCheck(check:ModelCheck):Promise<ModelCheck>{
    try{
      const result=await this.request('/v1/models/check',{snapshot:check.snapshot,capability:check.capability,live:check.live,maxCalls:check.maxCalls},check.live?Math.max(500000,this.timeoutMs):this.timeoutMs);
      if(!object(result)||!['succeeded','failed','unknown'].includes(String(result.status))||!Number.isSafeInteger(result.calls)||Number(result.calls)>check.maxCalls||Number(result.calls)<0)
        throw unavailable();
      if(result.receipt!==undefined&&!validReceipt(result.receipt))throw unavailable();
      return {...check,status:result.status as ModelCheck['status'],calls:Number(result.calls),updatedAt:new Date().toISOString(),
        ...(object(result.image)&&hex(result.image.sha256)&&Number.isSafeInteger(result.image.width)&&Number.isSafeInteger(result.image.height)?{image:result.image as unknown as NonNullable<ModelCheck['image']>}:{}),
        ...(object(result.receipt)?{receipt:result.receipt as unknown as NonNullable<ModelCheck['receipt']>}:{}),
        ...(typeof result.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(result.code)?{code:result.code}:{})};
    }catch(error){return {...check,status:error instanceof ApiError&&error.status<500?'failed':check.live?'unknown':'failed',code:'MODEL_CHECK_UNCONFIRMED',updatedAt:new Date().toISOString()};}
  }
}

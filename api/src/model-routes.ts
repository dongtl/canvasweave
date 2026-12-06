import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Store} from './store.js';
import {ApiError} from './domain.js';

function sameOrigin(request:FastifyRequest,credentialWrite=false){
  const origin=request.headers.origin;
  const fetchSite=request.headers['sec-fetch-site'];
  if(origin===undefined)return;
  try{
    const candidate=new URL(origin),host=new URL(`${request.protocol}://${request.headers.host}`);
    const loopback=(value:string)=>['localhost','127.0.0.1','[::1]'].includes(value);
    if(['http:','https:'].includes(candidate.protocol)&&(!credentialWrite||fetchSite===undefined||fetchSite==='same-origin')&&
       (candidate.origin===host.origin||(!credentialWrite||fetchSite==='same-origin')&&loopback(candidate.hostname)&&loopback(host.hostname)))return;
  }catch{/* Reject malformed and opaque origins. */}
  throw new ApiError(403,'MODEL_ORIGIN_FORBIDDEN','请从当前应用页面修改模型设置');
}

export function registerModelRoutes(app:FastifyInstance,store:Store){
  app.get('/api/model-settings',()=>store.modelSettings());
  app.patch('/api/model-settings',async request=>{sameOrigin(request);return store.saveModelSettings(request.body);});
  app.post('/api/model-connections',async request=>{sameOrigin(request,true);return store.registerModelConnection(request.body);});
  app.post('/api/model-connections/guidance',async request=>{sameOrigin(request);return store.modelConnectionGuidance(request.body);});
  app.post('/api/model-checks',async request=>{sameOrigin(request);return store.checkModel(request.body);});
  app.get<{Params:{id:string}}>('/api/model-checks/:id',async request=>{
    const check=await store.modelCheck(request.params.id);
    if(!check)throw new ApiError(404,'MODEL_CHECK_NOT_FOUND','找不到该模型测试记录');return check;
  });
}

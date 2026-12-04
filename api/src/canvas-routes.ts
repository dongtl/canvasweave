import type {FastifyInstance,FastifyRequest} from 'fastify';
import {ApiError,object} from './domain.js';
import type {Store} from './store.js';
import type {CanvasCommand} from './canvas-store.js';
import {localeFromHeader} from './locale.js';

export function registerCanvasRoutes(app:FastifyInstance,store:Store,authorize:(req:FastifyRequest)=>Promise<void>,emit:(id:string,type:string,data:unknown)=>void) {
  for(const internal of [false,true]){
    const prefix=(internal?'/internal':'/api')+'/tasks/:id';
    const options=internal?{preHandler:authorize}:{};
    app.get<{Params:{id:string};Querystring:{parentRunId?:string}}>(prefix+'/canvas-images',options,async req=>
      ({images:await store.canvasImages(req.params.id,internal?{parentRunId:req.query.parentRunId}:undefined)}));
    async function command(req:FastifyRequest<{Params:{id:string;contentId?:string;runId?:string}}>,kind:CanvasCommand){
      if(!object(req.body))throw new ApiError(400,'INVALID_BODY','需要操作参数');
      const {id,contentId,runId}=req.params;
      const {result,created}=await store.canvasCommand(id,kind,contentId??runId??'',req.body,internal,
        internal?undefined:localeFromHeader(req.headers['accept-language']));
      if(!created)return result;
      if(result.task)emit(id,'task.updated',result.task);
      if(result.run)emit(id,'run.updated',result.run);
      emit(id,'canvas.updated',{taskId:id});
      return result;
    }
    for(const kind of ['select','edit'] as const)app.post<{Params:{id:string;contentId:string}}>(prefix+'/canvas-images/:contentId/'+kind,options,req=>command(req,kind));
    if(internal)continue;
    app.get<{Params:{id:string};Querystring:{contentId:string}}>(prefix+'/canvas-updates',req=>store.canvasPlan(req.params.id,req.query.contentId));
    app.post<{Params:{id:string}}>(prefix+'/canvas-updates',req=>command(req,'update'));
    app.post<{Params:{id:string;runId:string}}>(prefix+'/canvas-updates/:runId/retry',req=>command(req,'retry'));
    app.post<{Params:{id:string}}>(prefix+'/canvas-operations',req=>command(req,'operation'));
  }
}


import type { FastifyInstance, FastifyRequest } from 'fastify';
import { logContext, type AppLogger } from './logging.js';
import { fail, object } from './domain.js';

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}
export function requestFields(req: FastifyRequest) {
  const params = req.params as Record<string,string> | undefined;
  return { requestId:req.id, method:req.method, path:req.routeOptions.url ?? '/unmatched',
    ...(req.routeOptions.url?.includes('/tasks/:id') && params?.id ? {taskId:params.id} : {}) };
}

export function registerHttpLogging(app: FastifyInstance, logger: AppLogger) {
  const starts = new WeakMap<FastifyRequest, number>();
  app.addHook('onRequest', (req, reply, done) => {
    starts.set(req, performance.now());
    reply.header('X-Request-ID', req.id);
    logContext.run(requestFields(req), done);
  });
  app.addHook('onResponse', async (req, reply) => {
    const path=req.routeOptions.url;
    // Health polling and diagnostic delivery should not overwhelm the actual error records.
    const level=path==='/health'||path==='/api/diagnostics/frontend' ? 'debug' : reply.statusCode>=500 ? 'error' : reply.statusCode>=400 ? 'warn' : 'info';
    logger[level]('http.completed','请求处理完成',{...requestFields(req),status:reply.statusCode,durationMs:Math.round(performance.now()-(starts.get(req)??performance.now()))});
  });

  let windowStart=Date.now(), total=0;
  const counts=new Map<string,number>();
  app.post('/api/diagnostics/frontend',{bodyLimit:8192},async (req,reply) => {
    if(Date.now()-windowStart>=60000) { windowStart=Date.now();total=0;counts.clear(); }
    const count=counts.get(req.ip)??0;
    if(count>=20||total>=100) return reply.status(429).send({error:{code:'DIAGNOSTICS_LIMIT',message:'诊断上报过于频繁'}});
    counts.set(req.ip,count+1);total++;
    const value=req.body;
    if(!object(value)) fail('INVALID_DIAGNOSTIC','诊断记录无效');
    const entry=value as Record<string,unknown>;
    const allowed=new Set(['event','message','requestId','path','method','status','durationMs','stack']);
    if(Object.keys(entry).some(key=>!allowed.has(key)) || !['browser.error','browser.unhandled_rejection','http.failed','react.error'].includes(String(entry.event)) ||
      typeof entry.message!=='string'||!entry.message.length||entry.message.length>500 ||
      (entry.requestId!==undefined&&!validRequestId(entry.requestId)) ||
      (entry.path!==undefined&&(typeof entry.path!=='string'||entry.path.length>500)) ||
      (entry.stack!==undefined&&(typeof entry.stack!=='string'||entry.stack.length>4000)) ||
      (entry.method!==undefined&&(typeof entry.method!=='string'||!/^[A-Z]{1,12}$/.test(entry.method))) ||
      (entry.status!==undefined&&(!Number.isInteger(entry.status)||(entry.status as number)<0||(entry.status as number)>599)) ||
      (entry.durationMs!==undefined&&(typeof entry.durationMs!=='number'||!Number.isFinite(entry.durationMs)||entry.durationMs<0||entry.durationMs>86400000))) fail('INVALID_DIAGNOSTIC','诊断记录无效');
    logger.warn(entry.event as string,entry.message as string,{
      service:'frontend',source:'browser',requestId:entry.requestId??req.id,reportRequestId:req.id,
      ...(typeof entry.path==='string'?{path:entry.path.split(/[?#]/,1)[0]}:{}),
      ...(entry.method?{method:entry.method}:{}),...(entry.status!==undefined?{status:entry.status}:{}),
      ...(entry.durationMs!==undefined?{durationMs:entry.durationMs}:{}),...(entry.stack?{error:{name:'BrowserError',message:entry.message,stack:entry.stack}}:{})
    });
    return reply.status(202).send({accepted:true});
  });
}

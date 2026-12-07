import {createHash} from 'node:crypto';
import {registerCanvasRoutes} from './canvas-routes.js';
import {notifyCancelledAttempt,registerWorkspaceRoutes} from './workspace-routes.js';
import {registerPromptRoutes} from './prompt-routes.js';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { extname, basename } from 'node:path';
import type { Asset, ConversationEvent, ExecuteRequest, ExecuteResponse, Run, Task, Workflow, WorkflowNode, WorkflowResource } from './contracts.js';
import { ApiError, applyOperations, fail, makeMessage, nonempty, now, object, uuid, validateConversationEvent, validateGraph, validateNodeRun, validateRefs, validateSummaryEvidence, type SummaryEvidence } from './domain.js';
import { Store } from './store.js';
import { LocalFileStore, type FileStore, type StorageLocation } from './files.js';
import { logContext, scrubText, silentLogger, type AppLogger } from './logging.js';
import { registerHttpLogging, requestFields, validRequestId } from './http-logging.js';
import { RunWorker } from './worker.js';
import {chatRequest} from './conversation-state.js';
import {englishErrorMessage,englishErrors,localeFromHeader} from './locale.js';
import { workflowOperationContract } from './workflow-operations.js';
import {AgentExecutionClient, type AgentExecutionResponse} from './agent-http.js';
import {canvasNodeSize, findNodePosition, layoutSources} from './canvas-layout.js';
import {ModelService} from './models.js';
import {registerModelRoutes} from './model-routes.js';
import {isExecutionFailure} from './execution-failure.js';
import {attachmentDisposition,registerDownloadRoutes} from './downloads.js';

export interface AppConfig {
  models?:ModelService;
  logger?: AppLogger;
  databasePath?: string;
  databaseAutoMigrate?: boolean;
  storagePath?: string;
  agentUrl?: string;
  internalToken?: string;
  workerEnabled?: boolean;
  agentTimeoutMs?: number;
  fileStore?: FileStore;
  shutdownTimeoutMs?: number;
  workerPollIntervalMs?: number;
  workerFailureBackoffMaxMs?: number;
  readinessTimeoutMs?: number;
}
const sourceTypes: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'
};
const internalTypes: Record<string, string[]> = {
  source: Object.values(sourceTypes),
  extracted: ['application/json', 'image/png', 'image/jpeg', 'image/webp'],
  generated: ['image/png', 'image/jpeg', 'image/webp'],
  layout: ['image/png', 'image/jpeg', 'image/webp'],
  export: ['application/zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']
};
const MAX_FILE = 25 * 1024 * 1024;
const MAX_TOTAL = 100 * 1024 * 1024;
const MAX_EXPANDED = 250 * 1024 * 1024;
async function readMultipart<T>(read:()=>Promise<T>):Promise<T> {
  try {return await read();}
  catch(error) {
    // Normalize transport/parser faults only while reading multipart parts.
    // A later storage failure, even with the same stream code, remains a 500.
    if(!(error instanceof ApiError)&&error instanceof Error&&(
      (error as NodeJS.ErrnoException).code==='ERR_STREAM_PREMATURE_CLOSE'||[
        'Multipart: Boundary not found','Unexpected end of multipart data',
        'Part terminated early due to unexpected end of multipart data',
      ].includes(error.message)))
      fail('INVALID_MULTIPART','上传内容不完整或格式不正确，本次上传未保存。请重新选择文件上传。');
    throw error;
  }
}
function validateOfficeArchive(data: Buffer) {
  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) fail('INVALID_ARCHIVE', 'Office document is not a ZIP archive');
  let eocd = -1;
  for (let p = data.length - 22; p >= Math.max(0, data.length - 65557); p--) {
    if (data.readUInt32LE(p) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd < 0) fail('INVALID_ARCHIVE', 'Office archive directory is missing');
  const count = data.readUInt16LE(eocd + 10);
  const directorySize = data.readUInt32LE(eocd + 12);
  let offset = data.readUInt32LE(eocd + 16);
  if (count > 5000 || offset + directorySize > eocd) fail('INVALID_ARCHIVE', 'Office archive is too large or invalid');
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > eocd || data.readUInt32LE(offset) !== 0x02014b50) fail('INVALID_ARCHIVE', 'Office archive directory is invalid');
    const compressed = data.readUInt32LE(offset + 20);
    const uncompressed = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > eocd || uncompressed === 0xffffffff || compressed === 0xffffffff) fail('INVALID_ARCHIVE', 'Office archive directory is invalid');
    const entry = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (!entry || entry.startsWith('/') || entry.includes('\\') || entry.split('/').includes('..')) fail('INVALID_ARCHIVE', 'Office archive path is invalid');
    expanded += uncompressed;
    if (expanded > MAX_EXPANDED || (compressed > 0 && uncompressed / compressed > 200)) fail('ARCHIVE_TOO_LARGE', 'Office document expands beyond the allowed limit');
    offset = end;
  }
  if (offset !== data.readUInt32LE(eocd + 16) + directorySize) fail('INVALID_ARCHIVE', 'Office archive directory is invalid');
}
function filename(value: unknown): string {
  if (!nonempty(value, 255) || value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('\0') || basename(value) !== value) fail('INVALID_FILENAME', 'Filename must be a simple name');
  return value as string;
}
function body(req: { body: unknown }): Record<string, unknown> {
  if (!object(req.body)) fail('INVALID_BODY', 'JSON object is required');
  return req.body as Record<string, unknown>;
}
function taskOr404(task: Task | undefined): Task {
  if (!task) fail('TASK_NOT_FOUND', 'Task does not exist', 404);
  return task as Task;
}
function makeRun(task: Task, operation: Run['operation'], extras: Partial<Run> = {}): Run {
  const time = now();
  return { id: uuid(), taskId: task.id, operation, status: 'queued', createdAt: time, updatedAt: time, inputRevision: task.revision, ...extras };
}
function validateAssetMetadata(raw: unknown, task: Task): Omit<Asset, 'id' | 'url' | 'createdAt'> {
  if (!object(raw)) fail('INVALID_ASSET', 'Asset metadata is invalid');
  const value = raw as Record<string, unknown>;
  if (value.taskId !== task.id || !nonempty(value.kind, 32) || !internalTypes[value.kind as string] ||
    !nonempty(value.filename, 255) || !nonempty(value.mimeType, 150) || !internalTypes[value.kind as string].includes(value.mimeType as string)) fail('INVALID_ASSET', 'Asset metadata is invalid');
  filename(value.filename);
  // Node ownership is checked atomically in Store, including late results of saved executions.
  if (value.nodeId !== undefined && !nonempty(value.nodeId, 128)) fail('NODE_NOT_FOUND', 'Node does not exist', 404);
  if (value.version !== undefined && (!Number.isInteger(value.version) || (value.version as number) < 1)) fail('INVALID_ASSET', 'Asset version is invalid');
  if (value.sourceId !== undefined && !nonempty(value.sourceId, 128)) fail('INVALID_ASSET', 'Source ID is invalid');
  if (value.page !== undefined && (!Number.isInteger(value.page) || (value.page as number) < 1)) fail('INVALID_ASSET', 'Page is invalid');
  if (value.metadata !== undefined && !object(value.metadata)) fail('INVALID_ASSET', 'Asset metadata is invalid');
  return { taskId: task.id, kind: value.kind as Asset['kind'], filename: value.filename as string, mimeType: value.mimeType as string, ...(value.nodeId ? { nodeId: value.nodeId as string } : {}), ...(value.version ? { version: value.version as number } : {}), ...(value.sourceId ? { sourceId: value.sourceId as string } : {}), ...(value.page ? { page: value.page as number } : {}), metadata: (value.metadata as Record<string, unknown>) ?? {} };
}
export async function createApp(config: AppConfig = {}) {
  const logger=config.logger??silentLogger;
  const storagePath = config.storagePath ?? './data/files';
  const fileStore = config.fileStore ?? new LocalFileStore(storagePath);
  if (fileStore instanceof LocalFileStore) await fileStore.initialize();
  const store = await Store.open({...config,fileStore,deferRecovery:true});
  const app = Fastify({ logger: false, routerOptions:{maxParamLength:4096}, bodyLimit: 1024 * 1024, requestIdHeader:false,
    genReqId:req=>validRequestId(req.headers['x-request-id'])?req.headers['x-request-id']:uuid()
  }) as unknown as FastifyInstance & { store: Store; processNextRun: () => Promise<boolean>; startWorker: () => Promise<void>; stopWorker: () => Promise<void> };
  app.store = store;
  registerHttpLogging(app,logger);
  await app.register(multipart, { preservePath: true, limits: { fileSize: MAX_FILE, files: 20, fields: 2, parts: 22 } });
  const listeners = new Map<string, Set<(type: string, data: unknown) => void>>();
  const streams = new Set<{end: () => void}>();
  const emit = (id: string, type: string, data: unknown) => {
    for (const fn of listeners.get(id) ?? []) fn(type, data);
  };
  app.setErrorHandler((error, req, reply) => {
    const status=error instanceof ApiError?error.status:(error as {statusCode?:number}).statusCode??500;
    const send=(status:number,code:string,message:string,details?:ApiError['details'])=>reply.status(status).send({error:{code,
      message:englishErrors(req.headers['accept-language'])?englishErrorMessage(code,status):message,...(details?{details}:{})}});
    if(status>=500) logger.error('http.failed','请求处理异常',{...requestFields(req),error});
    if (error instanceof ApiError) return send(error.status,error.code,error.message,error.details);
    if ((error as any).code === 'FST_ERR_CTP_BODY_TOO_LARGE') return send(413,'REQUEST_BODY_TOO_LARGE','单次 JSON 请求超过 1 MiB 传输大小限制，未保存或截断内容。该限制不是模型上下文窗口；较大资料请通过文件上传。');
    if ((error as any).statusCode === 413 || String((error as any).code).includes('FST_REQ_FILE_TOO_LARGE')) return send(413,'FILE_TOO_LARGE','Upload limit exceeded');
    if (typeof (error as any).statusCode === 'number' && (error as any).statusCode >= 400 && (error as any).statusCode < 500) return send((error as any).statusCode,'INVALID_REQUEST','Invalid request');
    if ((error as any).validation) return send(400,'INVALID_BODY','Invalid request');
    return send(500,'INTERNAL_ERROR','Request failed');
  });
  const snapshot=(id:string)=>store.projectSnapshot(id);
  const internal = async (req: { headers: Record<string, unknown> }) => {
    if (!config.internalToken) fail('AGENT_NOT_CONFIGURED', 'Internal API token is not configured', 503);
    if (req.headers['x-internal-token'] !== config.internalToken) fail('UNAUTHORIZED', 'Invalid internal token', 401);
  };
  registerWorkspaceRoutes(app,store,internal,emit,config,runId=>sendCancellation(runId,runId));
  registerCanvasRoutes(app,store,internal,emit);
  registerModelRoutes(app,store);
  registerPromptRoutes(app,store);
  registerDownloadRoutes(app,store,fileStore);
  const emitStaleness=async(taskId:string)=>{for(const record of await store.listNodeRuns(taskId))emit(taskId,'node-run.updated',record);};
  const eventQuery=(query:Record<string,unknown>)=>{
    const integer=(value:unknown,key:string,max:number)=>{
      if(typeof value!=='string'||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)>max)fail('INVALID_QUERY',`${key} is invalid`);
      return Number(value);
    };
    const afterSequence=query.afterSequence===undefined?undefined:integer(query.afterSequence,'afterSequence',Number.MAX_SAFE_INTEGER);
    const limit=query.limit===undefined?500:integer(query.limit,'limit',1000);
    if(limit<1)fail('INVALID_QUERY','limit must be positive');
    return {afterSequence,limit};
  };
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/api/workflow-operations',async()=>workflowOperationContract);
  app.get('/internal/workflow-operations',{preHandler:internal},async()=>workflowOperationContract);
  let readiness: Promise<boolean> | undefined;
  let closing = false;
  let startupReady = false;
  app.get('/ready', async (_req, reply) => {
    if (closing || !startupReady) return reply.status(503).send({status:'unavailable'});
    if (!readiness) {
      const probe = store.probe().then(() => true, () => false);
      readiness = probe;
      void probe.finally(() => { if (readiness === probe) readiness = undefined; });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const ready = await Promise.race([readiness,new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), config.readinessTimeoutMs ?? 3000); timer.unref(); })]);
      return ready && !closing && startupReady ? {status:'ok'} : reply.status(503).send({status:'unavailable'});
    } finally { if (timer) clearTimeout(timer); }
  });
  app.get('/api/tasks', async () => ({ tasks: await store.listTasks() }));
  app.get('/api/node-definitions', async () => {
    if (!config.agentUrl || !config.internalToken) fail('AGENT_NOT_CONFIGURED', 'Node catalog requires the Agent service', 503);
    try {
      const response = await fetch(new URL('/v1/node-definitions', config.agentUrl), {
        headers: { 'x-internal-token': config.internalToken! },
        signal: AbortSignal.timeout(config.readinessTimeoutMs ?? 3000)
      });
      if (!response.ok) fail('NODE_CATALOG_UNAVAILABLE', 'Node catalog is unavailable', 503);
      const catalog: unknown = await response.json();
      if (!object(catalog) || !Array.isArray(catalog.definitions)) fail('INVALID_NODE_CATALOG', 'Node catalog is invalid', 502);
      const definitions=(catalog as {definitions: unknown[]}).definitions;
      if (!definitions.every(value=>object(value) && nonempty(value.type,128) && Number.isSafeInteger(value.version) && Number(value.version)>0 &&
        nonempty(value.label,300) && nonempty(value.category,128) && typeof value.description==='string' &&
        object(value.inputSchema) && object(value.outputSchema) && object(value.defaults))) fail('INVALID_NODE_CATALOG','Node catalog is invalid',502);
      if(config.models){
        const settings=await store.modelSettings();
        for(const raw of definitions){
          if(!object(raw)||!['image.generate','image.edit'].includes(String(raw.type)))continue;
          const purpose=raw.type==='image.edit'?'imageEdit':'imageGenerate';
          let id=settings.bindings[purpose];if(id==='follow_image_generate')id=settings.bindings.imageGenerate;
          const profile=settings.catalog.profiles.find(p=>p.id===id);
          const capabilities=object(raw.capabilities)?raw.capabilities:{};
          const legacyConstraints=object(capabilities.imageConstraints)?capabilities.imageConstraints:undefined;
          delete capabilities.imageConstraints;
          capabilities.selectedModel=profile?{id:profile.id,label:profile.label,model:profile.model,available:profile.available}:
            {id:null,available:false};
          if(profile){
            const legacy=profile.capabilitySource==='legacy_configuration';
            const constraints={...profile.capabilities,verified:false,allowCustomSize:legacy,
              ...(legacy?legacyConstraints:{}),source:profile.capabilitySource};
            capabilities.imageConstraints=constraints;
            const defaults=raw.defaults as Record<string,unknown>;
            const config=object(defaults.config)?defaults.config:{};
            if(Array.isArray(profile.capabilities.supportedSizes)&&profile.capabilities.supportedSizes.length&&
              !profile.capabilities.supportedSizes.includes(config.size)&&!(legacy&&typeof config.size==='string'&&config.size.includes('x')))
              config.size=profile.capabilities.supportedSizes[0];
            defaults.config=config;
            const properties=(raw.inputSchema as {properties?:Record<string,Record<string,unknown>>}).properties;
            if(properties?.references&&typeof profile.capabilities.maxReferenceImages==='number')properties.references.maxItems=
              Math.max(0,profile.capabilities.maxReferenceImages-(purpose==='imageEdit'?1:0));
          }
          raw.capabilities=capabilities;
        }
      }
      return { definitions };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      logger.warn('agent.catalog_failed','节点目录读取失败',{error});
      return fail('NODE_CATALOG_UNAVAILABLE','Node catalog is unavailable',503);
    }
  });
  app.post('/api/tasks', async req => {
    const input = body(req);
    if(input.requestId!==undefined&&!nonempty(input.requestId,128))fail('INVALID_TASK','Creation request ID is invalid');
    if (!nonempty(input.requirement)) fail('INVALID_TASK', 'Requirement is required');
    if (input.title !== undefined && !nonempty(input.title, 300)) fail('INVALID_TASK', 'Title is invalid');
    if (input.outputMode !== undefined && !['series', 'grid'].includes(String(input.outputMode))) fail('INVALID_TASK', 'Output mode is invalid');
    if (input.count !== undefined && (!Number.isSafeInteger(input.count) || Number(input.count) < 1)) fail('INVALID_TASK', 'Count must be a positive integer');
    const time = now();
    const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const creationSignature=input.requestId?digest([input.requestId,input.title??null,input.requirement,input.outputMode??null,input.count??null]):undefined;
    const task: Task = { id: input.requestId?'creation-'+digest(input.requestId).slice(0,40):uuid(), ...(creationSignature?{creationSignature}:{}),title: (input.title as string | undefined) ?? (input.requirement as string).slice(0, 60), requirement: input.requirement as string,
      ...(input.outputMode!==undefined?{outputMode:input.outputMode as Task['outputMode']}:{}),...(input.count!==undefined?{count:input.count as number}:{}),
      revision: 0, graph: { schemaVersion: 2, nodes: [], edges: [] }, messages: [], createdAt: time, updatedAt: time };
    const saved=await store.createTask(task);
    logger.info('task.created','任务已创建',{requestId:req.id,taskId:task.id});
    return saved;
  });
  app.get<{ Params: { id: string } }>('/api/tasks/:id', async req => snapshot(req.params.id));
  app.patch<{Params:{id:string}}>('/api/tasks/:id/name',async req=>{
    const input=body(req);
    if(!nonempty(input.title,300)||!Number.isSafeInteger(input.expectedRevision)||Number(input.expectedRevision)<0)fail('INVALID_TASK','A valid project name and revision are required');
    const saved=await store.updateTask(req.params.id,Number(input.expectedRevision),task=>{
      if(task.revision!==input.expectedRevision)fail('REVISION_CONFLICT','项目已更新，请读取最新名称后再保存',409);
      return {...task,title:String(input.title).trim(),revision:task.revision+1,updatedAt:now()};
    });
    emit(saved.id,'task.updated',{revision:saved.revision});return saved;
  });
  app.delete<{Params:{id:string}}>('/api/tasks/:id',async req=>{
    await store.deleteTask(req.params.id);
    emit(req.params.id,'task.deleted',{id:req.params.id});
    logger.info('task.deleted','任务已从工作区删除，保留资料及历史',{requestId:req.id,taskId:req.params.id});
    return {deleted:true,id:req.params.id};
  });
  app.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/api/tasks/:id/conversation-events',async req=>{
    taskOr404(await store.getTask(req.params.id));
    return {events:await store.listConversationEvents(req.params.id,eventQuery(req.query))};
  });
  app.get<{ Params: { id: string } }>('/api/tasks/:id/history', async req => {
    taskOr404(await store.getTask(req.params.id));
    const revisions=await store.listTaskRevisions(req.params.id);
    return {revisions:revisions.map(({task,...record})=>record)};
  });
  app.get<{ Params: { id: string; revision: string } }>('/api/tasks/:id/history/:revision', async req => {
    taskOr404(await store.getTask(req.params.id));
    if(!/^\d+$/.test(req.params.revision)||!Number.isSafeInteger(Number(req.params.revision))) fail('INVALID_REVISION','版本号无效');
    const revision=await store.getTaskRevision(req.params.id,Number(req.params.revision));
    if(!revision) fail('REVISION_NOT_FOUND','该任务版本不存在',404);
    return revision;
  });
  app.get<{ Params: { id: string } }>('/api/runs/:id/events', async req => {
    if(!await store.getRun(req.params.id)) fail('RUN_NOT_FOUND','运行记录不存在',404);
    return {events:await store.listRunEvents(req.params.id)};
  });
  app.patch<{ Params: { id: string } }>('/api/tasks/:id/graph', async req => {
    const input = body(req);
    if (!Number.isInteger(input.expectedRevision) || (input.expectedRevision as number) < 0) fail('INVALID_REVISION', 'Expected revision is required');
    const task = await store.updateTask(req.params.id, input.expectedRevision as number, current => applyOperations(current, input.operations));
    emit(task.id, 'task.updated', task);
    await emitStaleness(task.id);
    return task;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/chat', async req => {
    const {task,run,created}=await store.admitChat(req.params.id,chatRequest(body(req)));
    if(created) {
      emit(task.id, 'task.updated', task);
      emit(task.id, 'run.updated', run);
      emit(task.id,'workspace.updated',await store.workspace(task.id));
    }
    logger.info('run.queued','任务已加入执行队列',{requestId:req.id,taskId:task.id,runId:run.id,operation:run.operation});
    return { run };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/runs', async req => {
    const input = body(req);
    if (!['execute','generate','export'].includes(String(input.operation))) fail('INVALID_RUN', 'Operation is invalid');
    const task = taskOr404(await store.getTask(req.params.id));
    if (input.nodeId !== undefined && (!nonempty(input.nodeId, 128) || !task.graph.nodes.some(n => n.id === input.nodeId))) fail('NODE_NOT_FOUND', 'Node does not exist', 404);
    if (input.scope !== undefined && !['node','downstream','all'].includes(String(input.scope))) fail('INVALID_RUN','Execution scope is invalid');
    if ((input.scope === 'node' || input.scope === 'downstream') && !input.nodeId) fail('INVALID_RUN','This execution scope requires a node');
    const run = makeRun(task, input.operation as Run['operation'], {
      locale:localeFromHeader(req.headers['accept-language']),
      ...(input.nodeId ? { nodeId: input.nodeId as string } : {}),
      ...(input.operation === 'execute' || input.scope !== undefined ? {scope: (input.scope ?? (input.nodeId ? 'downstream' : 'all')) as Run['scope']} : {})
    });
    await store.createRun(run);
    logger.info('run.queued','任务已加入执行队列',{requestId:req.id,taskId:task.id,runId:run.id,operation:run.operation});
    emit(task.id, 'run.updated', run);
    return run;
  });
  app.get<{ Params: { id: string } }>('/api/tasks/:id/events', async (req, reply) => {
    if (closing) return reply.status(503).send({status:'unavailable'});
    taskOr404(await store.getTask(req.params.id));
    const lastEventId=req.headers['last-event-id'];
    if(lastEventId!==undefined&&(typeof lastEventId!=='string'||!/^conversation:\d+$/.test(lastEventId)||!Number.isSafeInteger(Number(lastEventId.slice(13)))))fail('INVALID_EVENT_CURSOR','Last-Event-ID is invalid');
    let eventSequence=typeof lastEventId==='string'?Number(lastEventId.slice(13)):0;
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Request-ID':req.id });
    streams.add(reply.raw);
    const write = (type: string, data: unknown) => reply.raw.write(`${type==='conversation.event'?`id: conversation:${(data as ConversationEvent).sequence}\n`:''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    let initializing = true;
    let revision = -1;
    const pending: {type:string;data:unknown}[] = [];
    const deliver = (type: string, data: unknown) => {
      if (initializing) { pending.push({type,data}); return; }
      if (reply.raw.writableEnded) return;
      if (type === 'task.deleted') {write(type,data);reply.raw.end();return;}
      if(type==='conversation.event') {
        const sequence=(data as ConversationEvent).sequence;
        if(sequence<=eventSequence)return;
        eventSequence=sequence;
      }
      if (type === 'task.updated') {
        const value = data as Task | {task:Task};
        const nextRevision = 'task' in value ? value.task.revision : value.revision;
        if (nextRevision < revision) return;
        revision = nextRevision;
      }
      write(type,data);
    };
    let group = listeners.get(req.params.id);
    if (!group) { group = new Set(); listeners.set(req.params.id, group); }
    group.add(deliver);
    const heartbeat=setInterval(()=>{if(!reply.raw.destroyed)reply.raw.write(': keepalive\n\n');},15000);heartbeat.unref();
    reply.raw.on('close', () => { clearInterval(heartbeat);streams.delete(reply.raw); group?.delete(deliver); if (group?.size === 0) listeners.delete(req.params.id); });
    reply.hijack();
    let initial;
    try { initial=await snapshot(req.params.id); }
    catch(error) {
      if(error instanceof ApiError&&error.code==='TASK_NOT_FOUND')write('task.deleted',{id:req.params.id});
      else logger.error('sse.initialization_failed','事件订阅初始化失败',{taskId:req.params.id,error});
      reply.raw.end();return;
    }
    const replay:ConversationEvent[]=[];
    if(lastEventId!==undefined) {
      let cursor=eventSequence;
      for(;;) {
        const page=await store.listConversationEvents(req.params.id,{afterSequence:cursor,limit:1000});
        replay.push(...page);if(page.length<1000)break;cursor=page.at(-1)!.sequence;
      }
    }
    initializing = false;
    deliver('task.updated', initial);
    for(const event of replay)deliver('conversation.event',event);
    for (const event of pending) deliver(event.type,event.data);
  });
  app.get<{ Params: { id: string } }>('/api/assets/:id/file', async (req, reply) => {
    const asset = await store.getAsset(req.params.id);
    if (!asset) fail('ASSET_NOT_FOUND', 'Asset does not exist', 404);
    const existing = asset as Asset;
    const content = await fileStore.read(existing.id,existing.metadata.storage as StorageLocation|undefined).catch(error => {
      logger.error('storage.read_failed','素材读取失败',{requestId:req.id,assetId:existing.id,taskId:existing.taskId,error});
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return fail('ASSET_NOT_FOUND', 'Asset file does not exist', 404);
      throw error;
    });
    reply.type(existing.mimeType).header('Content-Disposition',attachmentDisposition(existing.filename));
    return reply.send(content);
  });
  app.get('/api/resources/workflows', async () => ({ workflows: await store.listResources() }));
  app.post('/api/resources/workflows', async req => {
    const input = body(req);
    if (!nonempty(input.name, 200) || !object(input.graph)) fail('INVALID_WORKFLOW', 'Workflow name and graph are required');
    validateGraph(input.graph as unknown as Workflow);
    const resource: WorkflowResource = { id: uuid(), name: input.name as string, graph: structuredClone(input.graph as unknown as Workflow) };
    await store.createResource(resource);
    return resource;
  });
  app.get<{ Params: { id: string } }>('/internal/tasks/:id', { preHandler: internal }, async req => snapshot(req.params.id));
  app.post<{Params:{id:string;runId:string}}>('/internal/tasks/:id/runs/:runId/events',{preHandler:internal},async req=>{
    const input=validateConversationEvent(body(req));
    // 流事件是可恢复的对话正文，不应复用日志的长度裁剪；仍保留凭据脱敏。
    if(input.text!==undefined)input.text=logger.redact?logger.redact(input.text,Infinity):scrubText(input.text,[config.internalToken??''],Infinity);
    const {event,created}=await store.appendConversationEvent(req.params.id,req.params.runId,input);
    if(created)emit(req.params.id,'conversation.event',event);
    return event;
  });
  app.post<{Params:{id:string}}>('/internal/tasks/:id/runs',{preHandler:internal},async req=>{
    const input=body(req);
    if(!['node','downstream','all'].includes(String(input.scope))||!nonempty(input.requestId,128)||!nonempty(input.parentRunId,128))fail('INVALID_RUN','scope, requestId and parentRunId are required');
    if(!Number.isSafeInteger(input.expectedRevision)||Number(input.expectedRevision)<0)fail('INVALID_REVISION','Expected revision is required');
    if(input.nodeId!==undefined&&!nonempty(input.nodeId,128))fail('INVALID_RUN','Node ID is invalid');
    if(input.planStepId!==undefined&&!nonempty(input.planStepId,128))fail('INVALID_RUN','Plan step ID is invalid');
    if(input.scope!=='all'&&!input.nodeId)fail('INVALID_RUN','This scope requires a node');
    const task=taskOr404(await store.getTask(req.params.id));
    const run=await store.createInternalRun(makeRun(task,'execute',{scope:input.scope as Run['scope'],...(input.nodeId?{nodeId:input.nodeId as string}:{}),parentRunId:input.parentRunId as string}),input.requestId as string,input.expectedRevision as number,input.planStepId as string|undefined);
    emit(task.id,'run.updated',run);
    emit(task.id,'workspace.updated',await store.workspace(task.id));
    return {run};
  });
  const sendCancellation = async (runId:string,requestId:string,signal?:AbortSignal):Promise<boolean> => {
    if(!config.agentUrl||!config.internalToken)return false;
    try {
      const timeout=AbortSignal.timeout(config.readinessTimeoutMs??3000);
      const response=await fetch(new URL(`/v1/runs/${encodeURIComponent(runId)}/cancel`,config.agentUrl),{
        method:'POST',headers:{'x-internal-token':config.internalToken,'x-request-id':requestId},
        signal:signal?AbortSignal.any([signal,timeout]):timeout
      });
      const result:unknown=response.ok?await response.json():undefined;
      const accepted=response.ok&&object(result)&&result.accepted===true;
      if(!accepted)logger.warn('agent.cancel_pending','取消已记录，等待执行端安全停止',{runId,status:response.status});
      return accepted;
    } catch(error) {
      if(!signal?.aborted)logger.warn('agent.cancel_pending','取消已记录，执行端确认尚未到达',{runId,error});
      return false;
    }
  };
  app.post<{Params:{id:string}}>('/api/runs/:id/cancel',async req=>{
    const run=await store.requestCancel(req.params.id);
    await notifyCancelledAttempt(store,run,emit,id=>sendCancellation(id,req.id));
    return {run:(await store.getRun(run.id))??run};
  });
  app.post<{Params:{taskId:string;runId:string}}>('/internal/tasks/:taskId/runs/:runId/completion',{preHandler:internal},async req=>{
    const input=body(req),status=input.status;
    if(status!=='succeeded'&&status!=='failed'&&status!=='interrupted'&&status!=='unknown')return fail('INVALID_RUN','执行结果状态无效');
    if(input.message!==undefined&&typeof input.message!=='string')return fail('INVALID_RUN','执行结果说明无效');
    if(input.failure!==undefined&&!isExecutionFailure(input.failure))return fail('INVALID_RUN','执行故障信息无效');
    const error=status!=='succeeded'&&typeof input.message==='string'?
      (logger.redact?logger.redact(input.message):scrubText(input.message,[config.internalToken??''])).trim().slice(0,500):undefined;
    const {taskId,runId}=req.params;
    const failure=input.failure===undefined?undefined:{...input.failure,message:(logger.redact?logger.redact(input.failure.message):scrubText(input.failure.message,[config.internalToken??''])).slice(0,1000)};
    if(await store.completeExecution(taskId,runId,status,error,failure)){
      emit(taskId,'run.updated',await store.getRun(runId));
      emit(taskId,'workspace.updated',await store.workspace(taskId));
    }
    return {accepted:true};
  });
  app.post<{ Params: { taskId: string; runId: string } }>('/internal/tasks/:taskId/runs/:runId/node-runs', { preHandler: internal }, async req => {
    const record=validateNodeRun(body(req));
    if (record.taskId!==req.params.taskId || record.runId!==req.params.runId) fail('INVALID_NODE_RUN','Node execution does not match the requested task and run');
    const saved=await store.upsertNodeRun(record);
    const current=(await store.listNodeRuns(saved.taskId)).find(item=>item.id===saved.id)??saved;
    emit(saved.taskId,'node-run.updated',current);
    if(saved.status==='succeeded')emit(saved.taskId,'canvas.updated',{taskId:saved.taskId});
    return current;
  });
  app.post<{ Params: { id: string } }>('/internal/tasks/:id/actions', { preHandler: internal }, async req => {
    const input = body(req);
    if (!Number.isInteger(input.expectedRevision) || (input.expectedRevision as number) < 0) fail('INVALID_REVISION', 'Expected revision is required');
    const evidence=input.expectedSummaryEvidence===undefined?undefined:validateSummaryEvidence(input.expectedSummaryEvidence);
    let summary:{runId:string;evidence:SummaryEvidence}|undefined;
    if(evidence) {
      if(!object(input.message)||!nonempty(input.message.runId,128)||!nonempty(input.message.text)||
        input.operations!==undefined&&(!Array.isArray(input.operations)||input.operations.length!==0))
        throw new ApiError(400,'INVALID_SUMMARY_EVIDENCE','任务总结只能保存归属明确的回复，不能同时修改画布。');
      summary={runId:input.message.runId,evidence};
    }else if(object(input.message)&&input.message.runId!==undefined) {
      if(!nonempty(input.message.runId,128))fail('INVALID_MESSAGE','Message runId is invalid');
      const run=await store.getRun(input.message.runId as string);
      if(!run||run.taskId!==req.params.id)fail('RUN_NOT_FOUND','Message run does not belong to this task',404);
    }
    const task = await store.updateTask(req.params.id, input.expectedRevision as number, (current, assets) => {
      const edited = applyOperations(current, input.operations ?? []);
      if (input.message !== undefined) {
        if (!object(input.message) || !nonempty(input.message.text)) fail('INVALID_MESSAGE', 'Message is invalid');
        const message = input.message as Record<string, unknown>;
        edited.messages.push(makeMessage('assistant', message.text as string, validateRefs(message.refs ?? [], current, assets),message.runId as string|undefined));
      }
      return edited;
    },summary?.runId??String(input.parentRunId??req.headers['x-agent-run-id']??req.headers['x-request-id']??''),summary);
    emit(task.id, 'task.updated', task);
    if(Array.isArray(input.operations)&&input.operations.length)await emitStaleness(task.id);
    return task;
  });
  app.post<{ Params: { id: string } }>('/internal/tasks/:id/assets', { preHandler: internal }, async req => {
    const task = taskOr404(await store.getTask(req.params.id));
    let data: Buffer | undefined, raw: unknown;
    await readMultipart(async()=>{
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || data) fail('INVALID_UPLOAD', 'Exactly one file is required');
        data = await part.toBuffer();
      } else if (part.fieldname === 'metadata') {
        try { raw = JSON.parse(String(part.value)); } catch { fail('INVALID_ASSET', 'Metadata must be JSON'); }
      }
    }
    });
    if (!data || !raw) fail('INVALID_UPLOAD', 'File and metadata are required');
    const meta = validateAssetMetadata(raw, task);
    if (meta.sourceId) {
      const source = await store.getAsset(meta.sourceId);
      if (!source || source.taskId !== task.id || source.kind !== 'source') fail('INVALID_ASSET', 'Source asset does not belong to this task');
    }
    const asset: Asset = { ...meta, id: uuid(), url: '', createdAt: now() };
    asset.url = `/api/assets/${asset.id}/file`;
    await fileStore.save(asset.id, data as Buffer);
    delete asset.metadata.storage;
    if(fileStore.location) asset.metadata.storage=fileStore.location(asset.id,data as Buffer);
    try { await store.insertAsset(asset); }
    catch (error) { await fileStore.remove(asset.id,asset.metadata.storage as StorageLocation|undefined); throw error; }
    emit(task.id, 'task.updated', await snapshot(task.id));
    return asset;
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/uploads', async req => {
    const task = taskOr404(await store.getTask(req.params.id));
    const uploadRequest=req.headers['x-upload-request-id'];
    if(uploadRequest!==undefined&&(!nonempty(uploadRequest,128)||uploadRequest!==uploadRequest.trim()))fail('INVALID_UPLOAD','Invalid upload receipt identifier');
    const files: { name: string; mime: string; data: Buffer }[] = [];
    let total = 0;
    await readMultipart(async()=>{
    for await (const part of req.parts()) {
      if (part.type !== 'file' || part.fieldname !== 'files') fail('INVALID_UPLOAD', 'Only files fields are allowed');
      const filePart = part as Extract<typeof part, { type: 'file' }>;
      const name = filename(filePart.filename);
      const mime = sourceTypes[extname(name).toLowerCase()];
      if (!mime || mime !== filePart.mimetype) fail('UNSUPPORTED_FILE', 'Unsupported file type');
      const data = await filePart.toBuffer();
      if (['.docx', '.pptx'].includes(extname(name).toLowerCase())) validateOfficeArchive(data);
      total += data.length;
      if (total > MAX_TOTAL) fail('FILE_TOO_LARGE', 'Total upload limit exceeded', 413);
      files.push({ name, mime, data });
    }
    });
    if (!files.length) fail('INVALID_UPLOAD', 'At least one file is required');
    const receipt=typeof uploadRequest==='string'?{id:createHash('sha256').update(uploadRequest).digest('hex'),fingerprint:createHash('sha256').update(JSON.stringify(files.map(file=>({name:file.name,mime:file.mime,sha256:createHash('sha256').update(file.data).digest('hex')})))).digest('hex')}:undefined;
    const generic = task.graph.schemaVersion === 2;
    const english=localeFromHeader(req.headers['accept-language'])==='en';
    const inputId=uuid(), extractorId=uuid();
    const assets: Asset[] = files.map(file => {
      const id = uuid();
      return { id, taskId: task.id, kind: 'source', filename: file.name, mimeType: file.mime, url: `/api/assets/${id}/file`, nodeId: generic ? inputId : id, metadata: {}, createdAt: now() };
    });
    const written: string[] = [];
    let committed=false;
    try {
      for (let i = 0; i < files.length; i++) {
        await fileStore.save(assets[i].id, files[i].data); written.push(assets[i].id);
        if(fileStore.location) assets[i].metadata.storage=fileStore.location(assets[i].id,files[i].data);
      }
      const saved = await store.saveUploadWithReceipt(task.id, assets, current => {
        const start={x:80,y:80};
        const nodes: WorkflowNode[] = generic ? [
          {id:inputId,type:'input',definitionVersion:1,position:start,data:{label:english?'Uploaded assets':'上传资料',inputsValues:{files:{type:'constant',content:assets.map(a=>({assetId:a.id,mimeType:a.mimeType}))}}}},
          {id:extractorId,type:'document.extract',definitionVersion:1,position:start,data:{label:english?'Extract source content':'资料解析',inputsValues:{files:{type:'ref',content:[inputId,'files']}}}}
        ] : assets.map(a => ({ id: a.id, type: 'source', position: start, data: { label: a.filename, assetId: a.id } }));
        const graph: Workflow = { ...current.graph, nodes: [...current.graph.nodes], edges:[...current.graph.edges,...(generic?[{sourceNodeID:inputId,targetNodeID:extractorId}]:[])] };
        for (const node of nodes) {
          node.position=findNodePosition(graph,{sourceIds:layoutSources(node),size:canvasNodeSize(node)});
          graph.nodes.push(node);
        }
        validateGraph(graph);
        return { ...current, graph, revision: current.revision + 1, updatedAt: now() };
      },receipt);
      committed=true;
      if(saved.replay)await Promise.all(written.map(id=>fileStore.remove(id,assets.find(asset=>asset.id===id)?.metadata.storage as StorageLocation|undefined)));
      emit(task.id, 'task.updated', saved.task);
      logger.info('upload.saved','资料上传完成，节点等待用户运行',{requestId:req.id,taskId:task.id,fileCount:files.length,byteSize:total});
      return { assets:saved.assets, task:saved.task };
    } catch (error) {
      if(!committed)await Promise.all(written.map(id => fileStore.remove(id,assets.find(asset=>asset.id===id)?.metadata.storage as StorageLocation|undefined)));
      throw error;
    }
  });
  type Lane='chat'|'execution'|'delegate0'|'delegate1'|'delegate2';
  const activeRunIds:Partial<Record<Lane,string>>={};
  const agentExecution = new AgentExecutionClient(config.agentTimeoutMs ?? 1800000);
  const processOneRun = async (lane:Lane,signal: AbortSignal) => {
    const next = await store.nextQueued(lane.startsWith('delegate')?'delegate':lane as 'chat'|'execution');
    if (next && config.agentUrl && config.internalToken) {
      // An unavailable or occupied Agent must not consume queued work.
      const response = await fetch(new URL('/ready', config.agentUrl), {
        signal: AbortSignal.any([signal,AbortSignal.timeout(config.readinessTimeoutMs??3000)])
      });
      if (!response.ok) throw new Error('Agent is not ready');
      const readiness = await response.json() as {acceptingChat?:boolean;acceptingExecution?: boolean;acceptingDelegation?:boolean};
      const accepting=lane.startsWith('delegate')?readiness.acceptingDelegation:lane==='chat'?(readiness.acceptingChat??readiness.acceptingExecution):readiness.acceptingExecution;
      if (accepting === false) throw new Error('Agent is occupied');
    }
    if (!next || !(await store.claimRun(next.id))) return false;
    activeRunIds[lane] = next.id;
    try {
    const run = await store.getRun(next.id);
    if (!run) return false;
    if(run.cancelRequestedAt) {
      await store.finishRun(run.id,'interrupted','Cancelled before dispatch');
      emit(run.taskId,'run.updated',await store.getRun(run.id));
      return true;
    }
    return await logContext.run({requestId:run.id,runId:run.id,taskId:run.taskId},async()=>{
    const started=performance.now();
    logger.info('run.started','开始执行任务',{requestId:run.id,runId:run.id,taskId:run.taskId,operation:run.operation});
    emit(run.taskId, 'run.updated', run);
    emit(run.taskId,'workspace.updated',await store.workspace(run.taskId));
    if (!config.agentUrl || !config.internalToken) {
      await store.finishRun(run.id, 'failed', 'Agent service is not configured');
    } else {
      const saved = await store.getSnapshot(run.id);
      if (!saved) {
        await store.finishRun(run.id, 'failed', 'Run input is unavailable');
      } else {
        const request: ExecuteRequest = { ...saved, ...(['resume','delegate'].includes(run.operation)?{task:taskOr404(await store.getTask(run.taskId)),assets:await store.listAssets(run.taskId)}:{}), run };
        // A cancellation may reach Agent before /execute is admitted. Retry only
        // the control request while this original execution is still in flight.
        const cancelMonitor=new AbortController();
        const cancelSignal=AbortSignal.any([signal,cancelMonitor.signal]);
        let cancelWork:Promise<void>|undefined;
        let cancelAcknowledged=false;
        const cancelTimer=setInterval(()=>{
          if(cancelWork||cancelAcknowledged||cancelSignal.aborted)return;
          cancelWork=(async()=>{
            const current=await store.getRun(run.id);
            if(current?.status==='running'&&current.cancelRequestedAt&&!cancelSignal.aborted)
              cancelAcknowledged=await sendCancellation(run.id,run.id,cancelSignal);
          })().catch(error=>logger.warn('agent.cancel_check_failed','取消状态检查失败',{runId:run.id,error})).finally(()=>{cancelWork=undefined;});
        },500);
        cancelTimer.unref();
        let response: AgentExecutionResponse | undefined;
        try {
          response = await agentExecution.execute(new URL('/v1/execute', config.agentUrl), {
            headers: { 'content-type': 'application/json', 'x-internal-token': config.internalToken, 'x-request-id':run.id },
            body: JSON.stringify(request),
            signal
          });
          logger.info('agent.response','Agent 返回响应',{runId:run.id,taskId:run.taskId,status:response.status,durationMs:Math.round(performance.now()-started)});
          if (signal.aborted) throw new Error('API is shutting down');
          if (!response.ok) {
            if (response.status === 429) workers[lane].backoff();
            let detail:string|undefined;
            if(response.status!==429&&response.headers.get('content-type')?.includes('json')) {
              // Only accept the Agent's public message fields, never arbitrary
              // response bodies, validation inputs, stacks or provider objects.
              // Invalid JSON propagates to unknown: it is not a parameter rejection.
              const failure:unknown=await response.json();
              if(object(failure)) {
                const candidate=[failure.detail,failure.message,object(failure.error)?failure.error.message:undefined]
                  .find((value):value is string=>typeof value==='string'&&value.trim().length>0);
                if(candidate)detail=(logger.redact?logger.redact(candidate):scrubText(candidate,[config.internalToken])).trim();
              }
            }
            const status=response.status>=500?'unknown':'failed';
            const error=(response.status===429?'Agent 正在处理其他任务，请稍后手动重试。':detail||`Agent returned HTTP ${response.status}`).slice(0,500);
            logger.warn('agent.execution_failed','Agent 执行未完成',{runId:run.id,taskId:run.taskId,status,httpStatus:response.status,error});
            await store.finishRun(run.id,status,error,status==='unknown'?'dispatch_unconfirmed':'finished');
          } else {
            const result = await response.json() as ExecuteResponse;
            if (signal.aborted) throw new Error('API is shutting down');
            if (!result || !['succeeded', 'failed', 'unknown','interrupted'].includes(result.status)||(result.failure!==undefined&&!isExecutionFailure(result.failure))) await store.finishRun(run.id, 'unknown', 'Agent response was invalid','dispatch_unconfirmed');
            else {
              let error: string | undefined;
              if (result.status !== 'succeeded') {
                const detail = typeof result.message === 'string'
                  ? (logger.redact ? logger.redact(result.message) : scrubText(result.message, [config.internalToken])).trim().slice(0, 500)
                  : undefined;
                error = detail || (result.status === 'unknown' ? '处理结果尚不确定，请核实后再重试。' : '处理未完成，已保存的资料和结果仍然保留。');
                logger.warn('agent.execution_failed', 'Agent 执行未完成', { requestId: run.id, runId: run.id, taskId: run.taskId, status: result.status, error });
              }
              const failure=result.failure?{...result.failure,message:(logger.redact?logger.redact(result.failure.message):scrubText(result.failure.message,[config.internalToken??''])).slice(0,1000)}:undefined;
              await store.finishRun(run.id, result.status, error,'finished',failure);
            }
          }
        } catch (error) {
          logger.error('agent.request_failed','Agent 调用中断，需核实处理结果后再重试',{runId:run.id,taskId:run.taskId,error,durationMs:Math.round(performance.now()-started)});
          await store.finishRun(run.id, 'unknown', 'Agent request timed out or connection was interrupted; verify before retrying','dispatch_unconfirmed');
        } finally {
          response?.close();
          clearInterval(cancelTimer);
          cancelMonitor.abort();
          await cancelWork;
        }
      }
    }
    const completed=await store.getRun(run.id);
    logger[completed?.status==='succeeded'?'info':'warn']('run.completed','任务执行结束',{requestId:run.id,runId:run.id,taskId:run.taskId,status:completed?.status,durationMs:Math.round(performance.now()-started)});
    emit(run.taskId, 'run.updated', completed);
    emit(run.taskId,'workspace.updated',await store.workspace(run.taskId));
    return true;
    });
    } finally { delete activeRunIds[lane]; }
  };
  const makeWorker=(lane:Lane)=>new RunWorker(signal=>processOneRun(lane,signal),logger,config.workerPollIntervalMs??1000,config.workerFailureBackoffMaxMs??30000,
    async () => { const id=activeRunIds[lane];if(id)await store.finishRun(id,'unknown','API shutdown interrupted the wait; verify Agent result before retrying','dispatch_unconfirmed'); });
  const workers={chat:makeWorker('chat'),execution:makeWorker('execution'),delegate0:makeWorker('delegate0'),delegate1:makeWorker('delegate1'),delegate2:makeWorker('delegate2')};
  // Preserve the public test/manual drain entry point: each call attempts the oldest queued lane.
  app.processNextRun = async () => {
    const next=await store.nextQueued();
    if(!next)return false;
    if(next.operation==='delegate'){for(const lane of ['delegate0','delegate1','delegate2'] as const){const result=await workers[lane].processNextRun();if(result)return true;}return false;}
    return workers[['chat','resume'].includes(next.operation)?'chat':'execution'].processNextRun();
  };
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  app.startWorker = async () => {
    if (closing) return;
    startPromise ??= (async () => {
      // Only the process which successfully bound its listener may recover runs.
      await store.interruptOrphans();
      if (closing) return;
      startupReady = true;
      if (config.workerEnabled !== false) {Object.values(workers).forEach(worker=>worker.start());}
    })();
    return startPromise;
  };
  app.stopWorker = () => {
    stopPromise ??= (async () => {
      closing = true;
      for (const stream of streams) stream.end();
      streams.clear();
      await Promise.all(Object.values(workers).map(worker=>worker.stop(config.shutdownTimeoutMs??30000)));
    })();
    return stopPromise;
  };
  app.addHook('preClose', app.stopWorker);
  app.addHook('onClose', async () => { try { await agentExecution.close(); } finally { await store.close(); } });
  return app;
}

/** Normal service startup always captures model choices; embedders may inject a service. */
export async function createConfiguredApp(config:AppConfig={}){
  return createApp({...config,models:config.models??(config.agentUrl&&config.internalToken?
    new ModelService(config.agentUrl,config.internalToken):undefined)});
}

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import type { AppConfig } from './app.js';

function booleanValue(value:string|undefined,key:string,fallback:boolean) {
  if(value===undefined)return fallback;
  const normalized=value.trim().toLowerCase();
  if(normalized!=='true'&&normalized!=='false')throw new Error(`${key} 必须是 true 或 false`);
  return normalized==='true';
}
function serviceUrl(value:string,key:string) {
  try {
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error();
    return url.origin;
  } catch { throw new Error(`${key} 必须是有效的 HTTP/HTTPS 服务地址，不包含凭据、路径或查询参数`); }
}

/** Only the service entry point reads configuration. Tests construct isolated apps. */
export function loadServerConfig(options: {root?: string; env?: NodeJS.ProcessEnv} = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? fileURLToPath(new URL('..', import.meta.url));
  const environment = env.APP_ENV || 'local';
  if (!['local', 'test', 'prod'].includes(environment)) throw new Error('APP_ENV 必须是 local、test 或 prod');
  const path = env.PLATFORM_ENV_FILE || resolve(root, '.env');
  if (env.PLATFORM_ENV_FILE && !existsSync(path)) throw new Error('指定的环境配置文件不存在');
  const file = existsSync(path) ? parseEnv(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {};
  const get = (key: string) => env[key] ?? file[key];
  const logLevel=get('LOG_LEVEL')||'info';
  if(!['debug','info','warn','error'].includes(logLevel)) throw new Error('LOG_LEVEL 必须是 debug、info、warn 或 error');
  const positiveInteger=(key:string,fallback:number,max:number)=>{
    const raw=get(key);
    const value=Number(raw??fallback);
    if((raw!==undefined&&!/^\d+$/.test(raw.trim()))||!Number.isSafeInteger(value)||value<1||value>max) throw new Error(`${key} 必须是 1–${max} 范围内的整数`);
    return value;
  };
  const logging={directory:resolve(root,get('LOG_DIR')||'logs'),level:logLevel,
    maxBytes:positiveInteger('LOG_MAX_BYTES',10485760,1073741824),backupCount:positiveInteger('LOG_BACKUP_COUNT',5,100)};
  const portKey=get('API_PORT')!==undefined?'API_PORT':get('SERVER_PORT')!==undefined?'SERVER_PORT':'API_PORT';
  const port=positiveInteger(portKey,8000,65535);
  const host=get('API_HOST')||'127.0.0.1';
  if(/[\s\/@?#]/.test(host))throw new Error('API_HOST 必须是有效的监听主机名或 IP 地址');
  const internalToken=get('INTERNAL_TOKEN');
  if(internalToken&&/[\r\n\x00]/.test(internalToken))throw new Error('INTERNAL_TOKEN 不允许包含换行或空字符');
  if (environment !== 'local' && !internalToken) throw new Error('服务器环境必须配置 INTERNAL_TOKEN');
  const app: AppConfig = {
    databasePath: resolve(root,get('SQLITE_PATH') || 'data/development.sqlite'),
    storagePath: resolve(root,get('STORAGE_PATH') || 'data/files'),
    agentUrl: serviceUrl(get('AGENT_URL') || 'http://127.0.0.1:8001','AGENT_URL'),
    internalToken: internalToken || 'media-workflow-local',
    workerEnabled: booleanValue(get('API_WORKER_ENABLED'),'API_WORKER_ENABLED',true),
    agentTimeoutMs: positiveInteger('AGENT_TIMEOUT_MS',1800000,86400000),
    shutdownTimeoutMs:positiveInteger('API_SHUTDOWN_TIMEOUT_MS',30000,300000),
    workerPollIntervalMs:positiveInteger('API_WORKER_POLL_MS',1000,60000),
    workerFailureBackoffMaxMs:positiveInteger('API_WORKER_MAX_BACKOFF_MS',30000,300000),
    readinessTimeoutMs:positiveInteger('READINESS_TIMEOUT_MS',3000,30000),
  };
  if(app.workerFailureBackoffMaxMs!<app.workerPollIntervalMs!)throw new Error('API_WORKER_MAX_BACKOFF_MS 不能小于 API_WORKER_POLL_MS');
  // A function prevents accidentally serializing this list when inspecting configuration.
  const getLogSecrets=()=>Object.entries({...file,...env}).filter(([key,value])=>/password|secret|token|(?:api|access)[_-]?key/i.test(key)&&typeof value==='string'&&value.length>0).map(([,value])=>value as string);
  return { environment, host, port, app, logging, getLogSecrets };
}

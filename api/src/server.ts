import { createConfiguredApp, type createApp } from './app.js';
import { loadServerConfig } from './config.js';
import { createLogger } from './logging.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const serviceRoot=fileURLToPath(new URL('..',import.meta.url));
let logger=createLogger({directory:resolve(serviceRoot,process.env.LOG_DIR||'logs')});
let app:Awaited<ReturnType<typeof createApp>>|undefined;
let stopping=false;
let shutdownTimeoutMs=30000;
async function stop(signal:string) {
  if(stopping)return;
  stopping=true;
  logger.info('service.stopping','正在关闭 API 服务，等待当前任务结束',{signal});
  const deadline = app ? setTimeout(() => {
    logger.error('service.stop_deadline','API 关闭超过最终期限，请核实未完成运行状态',{signal});
    process.exit(1);
  },shutdownTimeoutMs+10000) : undefined;
  try { await app?.stopWorker(); await app?.close();logger.info('service.stopped','API 服务已关闭'); }
  catch(error) { logger.error('service.stop_failed','API 服务关闭异常',{error});process.exitCode=1; }
  finally { if(deadline)clearTimeout(deadline); await logger.close(); }
}
try {
  const config=loadServerConfig();
  shutdownTimeoutMs=config.app.shutdownTimeoutMs??30000;
  await logger.close();
  logger=createLogger({...config.logging,secrets:config.getLogSecrets()});
  logger.info('service.starting','正在启动 API 服务',{environment:config.environment,pid:process.pid,nodeVersion:process.version,host:config.host,port:config.port,
    database:'sqlite',workerEnabled:config.app.workerEnabled,storage:'local',logDirectory:config.logging.directory});
  app=await createConfiguredApp({...config.app,logger});
  await app.listen({host:config.host,port:config.port});
  await app.startWorker();
  logger.info('service.ready','API 服务启动完成',{host:config.host,port:config.port});
  process.once('SIGINT',()=>void stop('SIGINT'));
  process.once('SIGTERM',()=>void stop('SIGTERM'));
} catch(error) {
  logger.error('service.start_failed','API 服务启动失败，请查看数据库和配置错误记录',{error});
  process.exitCode=1;
  await stop('startup_failure');
}

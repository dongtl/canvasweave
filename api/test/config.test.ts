import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadServerConfig} from '../src/config.js';

test('public defaults use local storage and skip historical environment files',async t=>{
  const root=await mkdtemp(join(tmpdir(),'media-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'.env.local'),'SERVER_PORT=8123\nPLATFORM_DATABASE_ENABLED=true\nOSS_ENABLED=true\n');
  const result=loadServerConfig({root,env:{}});
  assert.equal(result.environment,'local');
  assert.equal(result.host,'127.0.0.1');
  assert.equal(result.port,8000);
  assert.equal(result.app.internalToken,'media-workflow-local');
  assert.equal(result.app.databasePath,join(root,'data','development.sqlite'));
  assert.equal(result.app.storagePath,join(root,'data','files'));
  await writeFile(join(root,'.env'),'SERVER_PORT=8123\n');
  assert.equal(loadServerConfig({root,env:{}}).port,8123);
});

test('default service root is the API repository even when launched from another directory',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'media-launch-'));
  const previous=process.cwd();
  t.after(()=>{process.chdir(previous);return rm(directory,{recursive:true,force:true});});
  const file=join(directory,'.env.local');await writeFile(file,'SERVER_PORT=8124\n');
  process.chdir(directory);
  const result=loadServerConfig({env:{PLATFORM_ENV_FILE:file}});
  const repoRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
  assert.equal(result.port,8124);
  assert.equal(result.app.databasePath,join(repoRoot,'data','development.sqlite'));
});

test('server environment uses SQLite and an explicit internal token',async t=>{
  const root=await mkdtemp(join(tmpdir(),'media-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  assert.throws(()=>loadServerConfig({root,env:{APP_ENV:'test'}}),/INTERNAL_TOKEN/);
  const result=loadServerConfig({root,env:{APP_ENV:'test',INTERNAL_TOKEN:'test-only'}});
  assert.equal(result.app.databasePath,join(root,'data','development.sqlite'));
  assert.equal(result.app.internalToken,'test-only');
});

test('logging paths are repository-relative, bounds validated and secrets not serialized in diagnostics configuration',async t=>{
  const root=await mkdtemp(join(tmpdir(),'media-log-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'.env'),'LOG_DIR=custom-logs\nLOG_LEVEL=debug\nPG_PASSWORD=FAKE_PASSWORD\nINTERNAL_TOKEN=FAKE_TOKEN\n');
  const result=loadServerConfig({root,env:{}});
  assert.equal(result.logging.directory,join(root,'custom-logs'));
  assert.equal(result.logging.level,'debug');
  assert.equal(result.logging.maxBytes,10485760);
  assert(!JSON.stringify(result.logging).includes('FAKE_'));
  assert(result.getLogSecrets().includes('FAKE_PASSWORD'));
  for(const env of [{LOG_BACKUP_COUNT:'0'},{LOG_MAX_BYTES:'NaN'},{LOG_MAX_BYTES:'0'},{LOG_LEVEL:'verbose'}]) assert.throws(()=>loadServerConfig({root,env}),/LOG_/);
});

test('operational switches and timeouts fail early instead of changing behavior silently',async t=>{
  const root=await mkdtemp(join(tmpdir(),'media-runtime-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [key,value] of Object.entries({API_WORKER_ENABLED:'1',AGENT_TIMEOUT_MS:'NaN',API_SHUTDOWN_TIMEOUT_MS:'1.5',API_PORT:'65536'})) {
    assert.throws(()=>loadServerConfig({root,env:{[key]:value}}),new RegExp(key));
  }
  assert.throws(()=>loadServerConfig({root,env:{API_WORKER_POLL_MS:'2000',API_WORKER_MAX_BACKOFF_MS:'1000'}}),/BACKOFF/);
  const result=loadServerConfig({root,env:{API_WORKER_ENABLED:'FALSE',SQLITE_PATH:'state/db.sqlite',STORAGE_PATH:'uploads'}});
  assert.equal(result.app.workerEnabled,false);
  assert.equal(result.app.databasePath,join(root,'state/db.sqlite'));
  assert.equal(result.app.storagePath,join(root,'uploads'));
});

test('service addresses reject malformed URLs without echoing credentials',async t=>{
  const root=await mkdtemp(join(tmpdir(),'media-url-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  for(const address of ['ftp://agent','http://user:DO_NOT_ECHO@agent','http://agent?token=DO_NOT_ECHO','invalid']) {
    assert.throws(()=>loadServerConfig({root,env:{AGENT_URL:address}}),error=>error instanceof Error&&error.message.includes('AGENT_URL')&&!error.message.includes('DO_NOT_ECHO'));
  }

});

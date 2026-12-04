import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import type { Task, Run, Asset } from '../src/contracts.js';

const time = '2026-09-17T00:00:00.000Z';
const taskFixture = (): Task => ({ id:'task',title:'Campaign',requirement:'Evidence based',outputMode:'series',count:3,revision:0,createdAt:time,updatedAt:time,
  graph:{nodes:[{id:'plan',type:'plan',position:{x:1,y:2},data:{label:'Plan',facts:[{id:'fact',text:'Factory',sourceId:'source',block:1,quote:'Factory'}]}},{id:'image',type:'image',position:{x:3,y:4},data:{label:'Image',prompt:'original',operationId:'op-one',phase:'submitted',repairRegion:{x:0,y:0,width:.2,height:.2}}}],edges:[{sourceNodeID:'plan',targetNodeID:'image'}]},messages:[] });
const runFixture = (id = 'run'): Run => ({id,taskId:'task',operation:'generate',status:'queued',inputRevision:0,createdAt:time,updatedAt:time});
const assetFixture = (): Asset => ({id:'source',taskId:'task',kind:'source',filename:'brief.txt',mimeType:'text/plain',url:'/api/assets/source/file',metadata:{storage:{backend:'oss',key:'ai-media-workflow/assets/source',bucket:'test',byteSize:7,sha256:'abc'}},createdAt:time});
async function fixture(t:test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'media-persistence-'));
  const path = join(dir,'db.sqlite');
  t.after(async()=>{assert(resolve(dir).startsWith(resolve(tmpdir())+sep));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  return {path};
}

test('task revisions retain changed facts, prompts, repair details, messages and current projections after reopen', async t=>{
  const {path}=await fixture(t);let store=await Store.open({databasePath:path});
  await store.createTask(taskFixture());
  await store.updateTask('task',0,current=>({...current,revision:1,graph:{nodes:current.graph.nodes.map(n=>n.id==='image'?{...n,data:{label:'Image',prompt:'new',operationId:'op-two',phase:'completed'}}:n),edges:[]},messages:[{id:'message',role:'user',text:'Change prompt',refs:[],createdAt:time}]}));
  await store.close();store=await Store.open({databasePath:path});
  try {
    const history=await store.listTaskRevisions('task');assert.deepEqual(history.map(r=>r.revision),[0,1]);
    const old=await store.getTaskRevision('task',0);assert.equal(old?.task.graph.nodes[1].data.prompt,'original');assert.deepEqual(old?.task.graph.nodes[1].data.repairRegion,{x:0,y:0,width:.2,height:.2});
    assert.equal((old?.task.graph.nodes[0].data.facts as {quote:string}[])[0].quote,'Factory');
    assert.equal((await store.getTask('task'))?.messages[0].text,'Change prompt');
    const db=new DatabaseSync(path);try {
      assert.equal(db.prepare('SELECT prompt FROM media_workflow_task_nodes WHERE node_id=?').get('image')?.prompt,'new');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_workflow_task_edges').get()?.n,0);
      assert.equal(db.prepare('SELECT text FROM media_workflow_task_messages').get()?.text,'Change prompt');
    } finally {db.close();}
  } finally {await store.close();}
});

test('run transitions and frozen execution input survive finish and uncertain restart without duplicate events',async t=>{
  const {path}=await fixture(t);let store=await Store.open({databasePath:path});await store.createTask(taskFixture());
  await store.createRun(runFixture());assert.equal(await store.claimRun('run'),true);assert.equal(await store.claimRun('run'),false);
  await store.finishRun('run','succeeded');await store.finishRun('run','failed','late');
  await store.createRun(runFixture('orphan'));await store.claimRun('orphan');await store.close();
  store=await Store.open({databasePath:path});
  assert.deepEqual((await store.listRunEvents('run')).map(e=>e.status),['queued','running','succeeded']);
  assert.deepEqual((await store.listRunEvents('orphan')).map(e=>e.status),['queued','running','unknown']);
  assert.equal((await store.getSnapshot('run'))?.task.graph.nodes[1].data.prompt,'original');
  await store.close();store=await Store.open({databasePath:path});
  assert.equal((await store.listRunEvents('orphan')).length,3);await store.close();
});

test('upload persists only assets and graph while chat atomically saves messages and queued events',async t=>{
  const {path}=await fixture(t);const store=await Store.open({databasePath:path});
  try {
    await store.createTask(taskFixture());
    await store.saveUpload('task',[assetFixture()],old=>({...old,revision:1}));
    await store.saveChat('task',old=>({...old,revision:2,messages:[{id:'chat',role:'user',text:'Hello',refs:[],createdAt:time}]}),runFixture('chat'),['image']);
    assert.deepEqual((await store.listTaskRevisions('task')).map(r=>r.revision),[0,1,2]);
    assert.equal(await store.getRun('upload'),undefined);assert.equal((await store.getSnapshot('chat'))?.nodeIds?.[0],'image');
    const db=new DatabaseSync(path);try {
      const asset=db.prepare('SELECT storage_backend,storage_key,byte_size,sha256 FROM media_workflow_assets').get();
      assert.deepEqual({...asset},{storage_backend:'oss',storage_key:'ai-media-workflow/assets/source',byte_size:7,sha256:'abc'});
      db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON media_workflow_run_events BEGIN SELECT RAISE(ABORT, 'event unavailable'); END");
    } finally {db.close();}
    await assert.rejects(store.saveChat('task',old=>({...old,revision:3,messages:[]}),runFixture('fail')),/event unavailable/);
    assert.equal((await store.getTask('task'))?.revision,2);assert.equal((await store.listTaskRevisions('task')).length,3);assert.equal(await store.getRun('fail'),undefined);
    const verify=new DatabaseSync(path);try{assert.equal(verify.prepare('SELECT text FROM media_workflow_task_messages').get()?.text,'Hello');}finally{verify.close();}
  } finally {await store.close();}
});

test('legacy four-table database upgrades additively and migration repeat preserves all old records',async t=>{
  const {path}=await fixture(t);const db=new DatabaseSync(path);db.exec(`
    CREATE TABLE media_workflow_tasks(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE media_workflow_assets(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES media_workflow_tasks(id),body TEXT NOT NULL);
    CREATE TABLE media_workflow_runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES media_workflow_tasks(id),status TEXT NOT NULL,body TEXT NOT NULL,input_snapshot TEXT NOT NULL);
    CREATE TABLE media_workflow_resources(id TEXT PRIMARY KEY,body TEXT NOT NULL);
  `);
  const task=taskFixture();db.prepare('INSERT INTO media_workflow_tasks VALUES(?,?,?)').run(task.id,task.revision,JSON.stringify(task));
  db.prepare('INSERT INTO media_workflow_assets VALUES(?,?,?)').run('source','task',JSON.stringify(assetFixture()));
  db.prepare('INSERT INTO media_workflow_runs VALUES(?,?,?,?,?)').run('run','task','succeeded',JSON.stringify({...runFixture(),status:'succeeded'}),JSON.stringify({run:runFixture(),task,assets:[]}));
  db.prepare('INSERT INTO media_workflow_resources VALUES(?,?)').run('workflow',JSON.stringify({id:'workflow',name:'Template',graph:task.graph}));db.close();
  let store=await Store.open({databasePath:path});await store.close();store=await Store.open({databasePath:path,databaseAutoMigrate:false});
  try {
    assert.deepEqual(await store.getTask('task'),task);assert.equal((await store.listAssets('task'))[0].filename,'brief.txt');
    assert.equal((await store.listTaskRevisions('task')).length,1);assert.equal((await store.listRunEvents('run'))[0].status,'succeeded');
    assert.equal((await store.listResourceVersions('workflow'))[0].resource.name,'Template');
    const projection=new DatabaseSync(path);
    try {
      const edge=projection.prepare('SELECT source_node_id,target_node_id,source_port_id,target_port_id FROM media_workflow_task_edges').get();
      assert.deepEqual({...edge},{source_node_id:'plan',target_node_id:'image',source_port_id:'',target_port_id:''});
      assert.equal(projection.prepare('SELECT COUNT(*) AS n FROM media_workflow_node_runs').get()?.n,0);
    } finally {projection.close();}
  } finally {await store.close();}
});

test('startup rejects pending migrations, modified checksums, newer versions and missing required columns',async t=>{
  const {path}=await fixture(t);
  await assert.rejects(Store.open({databasePath:path,databaseAutoMigrate:false}),/migration/i);
  const store=await Store.open({databasePath:path});await store.close();
  const db=new DatabaseSync(path);const original=db.prepare('SELECT checksum FROM media_workflow_schema_migrations WHERE version=1').get()?.checksum as string;
  db.prepare('UPDATE media_workflow_schema_migrations SET checksum=? WHERE version=1').run('edited');
  await assert.rejects(Store.open({databasePath:path}),/checksum|drift/i);
  db.prepare('UPDATE media_workflow_schema_migrations SET checksum=? WHERE version=1').run(original);
  db.exec("INSERT INTO media_workflow_schema_migrations VALUES(999,'future','future','2026-09-17')");
  await assert.rejects(Store.open({databasePath:path}),/newer|unknown|version/i);
  db.exec('DELETE FROM media_workflow_schema_migrations WHERE version=999');
  db.exec('ALTER TABLE media_workflow_task_nodes RENAME COLUMN prompt TO lost_prompt');db.close();
  await assert.rejects(Store.open({databasePath:path}),/drift|column|prompt/i);
});

test('failed legacy backfill rolls back all migration DDL and preserves source data',async t=>{
  const {path}=await fixture(t);const db=new DatabaseSync(path);
  db.exec('CREATE TABLE media_workflow_tasks(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,body TEXT NOT NULL)');
  db.prepare('INSERT INTO media_workflow_tasks VALUES(?,?,?)').run('broken',0,'not json');db.close();
  await assert.rejects(Store.open({databasePath:path}),/JSON|Unexpected token/i);
  const verify=new DatabaseSync(path);try {
    assert.equal(verify.prepare('SELECT body FROM media_workflow_tasks').get()?.body,'not json');
    assert.deepEqual(verify.prepare('PRAGMA table_info(media_workflow_tasks)').all().map(r=>r.name),['id','revision','body']);
    assert.equal(verify.prepare("SELECT name FROM sqlite_master WHERE name='media_workflow_task_revisions'").get(),undefined);
  } finally {verify.close();}
});

test('competing task edits commit one revision and never leave a rejected edit in history',async t=>{
  const {path}=await fixture(t);const store=await Store.open({databasePath:path});
  try {
    await store.createTask(taskFixture());
    const results=await Promise.allSettled([
      store.updateTask('task',0,current=>({...current,revision:1,title:'first'})),
      store.updateTask('task',0,current=>({...current,revision:1,title:'second'}))
    ]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    assert.equal((await store.getTask('task'))?.title,'first');
    assert.deepEqual((await store.listTaskRevisions('task')).map(r=>r.task.title),['Campaign','first']);
  } finally {await store.close();}
});

test('resource creation saves its complete graph as a durable first version',async t=>{
  const {path}=await fixture(t);let store=await Store.open({databasePath:path});
  const resource={id:'workflow',name:'Workflow',graph:taskFixture().graph};
  await store.createResource(resource);await store.close();store=await Store.open({databasePath:path});
  try {
    assert.deepEqual((await store.listResourceVersions('workflow')).map(v=>({version:v.version,resource:v.resource})),[{version:1,resource}]);
  } finally {await store.close();}
});

test('failed task creation and run transition roll back their current state and history together',async t=>{
  const {path}=await fixture(t);const store=await Store.open({databasePath:path});
  try {
    const db=new DatabaseSync(path);
    db.exec("CREATE TRIGGER reject_revision BEFORE INSERT ON media_workflow_task_revisions BEGIN SELECT RAISE(ABORT, 'history unavailable'); END");
    await assert.rejects(store.createTask(taskFixture()),/history unavailable/);
    assert.equal(await store.getTask('task'),undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_workflow_task_nodes').get()?.n,0);
    db.exec('DROP TRIGGER reject_revision');
    await store.createTask(taskFixture());await store.createRun(runFixture());
    db.exec("CREATE TRIGGER reject_running BEFORE INSERT ON media_workflow_run_events WHEN NEW.status='running' BEGIN SELECT RAISE(ABORT, 'events unavailable'); END");
    await assert.rejects(store.claimRun('run'),/events unavailable/);
    assert.equal((await store.getRun('run'))?.status,'queued');
    assert.deepEqual((await store.listRunEvents('run')).map(event=>event.status),['queued']);db.close();
  } finally {await store.close();}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {executionEvidenceScope} from '../src/activity.js';
import {graphEditEvidenceScopes} from '../src/graph-edit-evidence.js';

const scope=(tool:string,descriptors:unknown[])=>createHash('sha256').update(JSON.stringify([tool,descriptors])).digest('hex');
const bindingScope=scope('bind_input',[['bind_input','image','references']]);
test('canonical batch scopes retain native UTF-16 ordering for non-BMP target IDs',()=>{
  const operations=[{type:'add_node',node:{id:'\ue000',type:'image.generate'}},{type:'add_node',node:{id:'🐈',type:'image.generate'}}];
  assert.deepEqual(graphEditEvidenceScopes('patch_workflow',operations),[scope('patch_workflow',[['add_node','🐈','image.generate',1],['add_node','\ue000','image.generate',1]])]);
});
async function fixture(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'graph-edit-evidence-'));
  const app=await createApp({databasePath:join(dir,'db'),storagePath:join(dir,'files'),internalToken:'local',workerEnabled:false});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const task=(await app.inject({method:'POST',url:'/api/tasks',payload:{requirement:'Synthetic graph correction'}})).json();
  const owner=(await app.inject({method:'POST',url:`/api/tasks/${task.id}/chat`,payload:{message:'Prepare the graph'}})).json().run;
  assert(await app.store.claimRun(owner.id));
  await app.store.command(task.id,{commandId:'seed',parentRunId:owner.id,expectedRevision:(await app.store.getTask(task.id))!.revision,operations:['image','other'].map(id=>({type:'add_node',node:{id,type:'image.generate',position:{x:0,y:0},data:{label:id}}}))});
  const emit=(payload:object)=>app.inject({method:'POST',url:`/internal/tasks/${task.id}/runs/${owner.id}/events`,headers:{'x-internal-token':'local'},payload});
  const command=async(commandId:string,operations:unknown[])=>app.store.command(task.id,{commandId,parentRunId:owner.id,expectedRevision:(await app.store.getTask(task.id))!.revision,operations});
  const failure=(id:string,submission='not_sent',toolName='bind_input',code='ASSET_REFERENCE_VERSION_UNDECLARED',evidenceScope=bindingScope)=>emit({id,type:'tool.failed',toolName,toolCallId:id,problem:{code,message:'Safe reference rejection',submission,scope:evidenceScope}});
  const complete=(id:string,commandId:string,toolName='bind_input',resolutionScope=bindingScope,resolvesToolCallIds=['bad-version'])=>emit({id,type:'tool.completed',toolName,toolCallId:id,commandId,resolutionScope,resolvesToolCallIds});
  return {app,task,owner,emit,command,failure,complete};
}

test('only same tool and exact command-backed node/input correction resolves a known edit failure',async t=>{
  const {app,task,failure,command,complete}=await fixture(t);
  assert.equal((await failure('bad-version')).statusCode,200);
  const bind=(id:string,inputName:string)=>({type:'bind_input',id,inputName,value:{type:'constant',content:[]}});
  await command('other-node',[bind('other','references')]);
  await command('other-field',[bind('image','prompt')]);
  await command('corrected',[bind('image','references')]);
  for(const [id,commandId] of [['wrong-node','other-node'],['wrong-field','other-field'],['missing','absent']])assert.equal((await complete(id,commandId)).statusCode,400);
  assert.equal((await complete('wrong-tool','corrected','patch_workflow')).statusCode,400);
  const accepted=await complete('corrected-event','corrected');
  assert.equal(accepted.statusCode,200,accepted.body);
  const detail=await app.store.activityDetail(task.id,'goal:'+(await app.store.workspace(task.id)).goal!.id);
  const issue=detail.issues.find(issue=>issue.code==='ASSET_REFERENCE_VERSION_UNDECLARED');
  assert.equal(issue?.state,'resolved');
  assert.match(issue!.resolution!,/画布|修改/);
  assert.equal(detail.outputCount,0);
  assert.equal((await app.store.listRuns(task.id)).filter(run=>run.operation==='execute').length,0);
});

test('read/validation and graph save cannot resolve execution preflight or unknown graph writes',async t=>{
  const {emit,failure,command,complete}=await fixture(t);
  assert.equal((await failure('bad-version','unknown')).statusCode,200);
  await command('corrected',[{type:'bind_input',id:'image',inputName:'references',value:{type:'constant',content:[]}}]);
  assert.equal((await complete('unknown-resolved','corrected')).statusCode,400);
  assert.equal((await complete('read-resolved','corrected','get_latest_task')).statusCode,400);
  assert.equal((await complete('validate-resolved','corrected','validate_workflow')).statusCode,400);
  assert.equal((await failure('execution','not_sent','run_nodes','REVISION_CONFLICT',executionEvidenceScope({scope:'all'}))).statusCode,200);
  assert.equal((await complete('execution-resolved','corrected','bind_input',executionEvidenceScope({scope:'all'}),['execution'])).statusCode,400);
  assert.equal((await emit({id:'unsupported',type:'tool.failed',toolName:'bind_input',toolCallId:'unsupported',problem:{code:'SOME_UNKNOWN_CODE',message:'Safe',submission:'not_sent',scope:bindingScope}})).statusCode,400);
});

test('batch update resolution includes exact changed field paths and operation kind',async t=>{
  const {failure,command,complete}=await fixture(t);
  const updateScope=scope('patch_workflow',[['update_node','image',['inputsValues.references'],[],false]]);
  assert.equal((await failure('bad-version','not_sent','patch_workflow','INVALID_TOOL_SCHEMA',updateScope)).statusCode,200);
  await command('label',[{type:'update_node',id:'image',data:{label:'A new label'}}]);
  await command('binding',[{type:'bind_input',id:'image',inputName:'references',value:{type:'constant',content:[]}}]);
  await command('fields',[{type:'update_node',id:'image',data:{inputsValues:{references:{type:'constant',content:[]}}}}]);
  assert.equal((await complete('label-event','label','patch_workflow',updateScope)).statusCode,400);
  assert.equal((await complete('binding-event','binding','patch_workflow',updateScope)).statusCode,400);
  const accepted=await complete('fields-event','fields','patch_workflow',updateScope);
  assert.equal(accepted.statusCode,200,accepted.body);
});

test('a previously saved command cannot resolve a later rejected edit with the same scope',async t=>{
  const {command,failure,complete}=await fixture(t);
  await command('earlier',[{type:'bind_input',id:'image',inputName:'references',value:{type:'constant',content:[]}}]);
  const rejected=await failure('bad-version');assert.equal(rejected.statusCode,200,rejected.body);
  assert.equal((await complete('old-receipt','earlier')).statusCode,400);
  await command('after-rejection',[{type:'bind_input',id:'image',inputName:'references',value:{type:'constant',content:[]}}]);
  const corrected=await complete('new-receipt','after-rejection');assert.equal(corrected.statusCode,200,corrected.body);
});

test('creating a different node type or schema version does not resolve the rejected creation',async t=>{
  const {failure,command,complete}=await fixture(t);
  const create=(type:string,definitionVersion=1)=>({type:'add_node',node:{id:'new-node',type,definitionVersion,position:{x:0,y:0},data:{label:'Synthetic node'}}});
  const originalScope=graphEditEvidenceScopes('patch_workflow',[create('image.generate')])[0];
  assert.equal((await failure('bad-version','not_sent','patch_workflow','INVALID_ASSET',originalScope)).statusCode,200);
  await command('other-kind',[create('text.template')]);
  assert.equal((await complete('other-kind-event','other-kind','patch_workflow',originalScope)).statusCode,400);
  await command('remove-other-kind',[{type:'remove_node',id:'new-node'}]);
  await command('other-version',[create('image.generate',2)]);
  assert.equal((await complete('other-version-event','other-version','patch_workflow',originalScope)).statusCode,400);
  await command('remove-other-version',[{type:'remove_node',id:'new-node'}]);
  await command('correct-kind',[{...create('image.generate'),node:{...create('image.generate').node,data:{label:'Synthetic node',inputsValues:{prompt:{type:'constant',content:'An abstract poster'}}}}}]);
  const corrected=await complete('correct-kind-event','correct-kind','patch_workflow',originalScope);
  assert.equal(corrected.statusCode,200,corrected.body);
});

test('correcting a rejected branch port resolves only the same source and target connection',async t=>{
  const {failure,command,complete}=await fixture(t);
  await command('condition',[{type:'add_node',node:{id:'gate',type:'condition',position:{x:0,y:0},data:{label:'Gate'}}}]);
  const edges=(targetNodeID:string,sourcePortID?:string)=>[{sourceNodeID:'gate',targetNodeID,...(sourcePortID?{sourcePortID}:{})}];
  await assert.rejects(command('bad-port',[{type:'set_edges',edges:edges('image')}]));
  const originalScope=graphEditEvidenceScopes('connect_ports',[{type:'set_edges',edges:edges('image')}])[0];
  assert.equal((await failure('bad-version','not_sent','connect_ports','INVALID_INPUT',originalScope)).statusCode,200);
  await command('other-connection',[{type:'set_edges',edges:edges('other','true')}]);
  assert.equal((await complete('other-connection-event','other-connection','connect_ports',originalScope)).statusCode,400);
  await command('correct-port',[{type:'set_edges',edges:edges('image','true')}]);
  const corrected=await complete('correct-port-event','correct-port','connect_ports',originalScope);
  assert.equal(corrected.statusCode,200,corrected.body);
  const before=graphEditEvidenceScopes('patch_workflow',[{type:'set_edges',edges:edges('image')}]);
  const after=graphEditEvidenceScopes('patch_workflow',[{type:'set_edges',edges:edges('image','true')}]);
  assert.deepEqual(before,after);
});

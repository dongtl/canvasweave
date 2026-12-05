// Production API + actual Python Agent + native SDK, with synthetic loopback models.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {root,python,pause,digest,startCoreRuntime} from './core-test-runtime.mjs';
import {startLocalModel,deliveryReviewRequest,visualDecision,latestToolReceipt} from './local-model.mjs';

const fixtures=join(root,'api/artifacts','recovery-fixtures-'+Date.now());
await mkdir(fixtures,{recursive:true});
execFileSync(python,['-c',"from PIL import Image;from pathlib import Path;import sys;p=Path(sys.argv[1]);Image.new('RGB',(128,128),'blue').save(p/'blue.png');Image.new('RGB',(128,128),'red').save(p/'red.png')",fixtures],{windowsHide:true});
const blue=await readFile(join(fixtures,'blue.png')),red=await readFile(join(fixtures,'red.png'));
const constant=content=>({type:'constant',content});
const ref=(id,key)=>({type:'ref',content:[id,key]});
const node=(id,type,inputsValues={},config={})=>({id,type,definitionVersion:1,position:{x:0,y:0},data:{label:id,inputsValues,config}});
const tool=(name,args)=>({role:'assistant',content:'',tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const say=content=>({role:'assistant',content});
const checks=[],calls=[];
let runtime,model,current,reviewCount=0;

async function answer(body){
  const review=deliveryReviewRequest(body);
  if(review){
    assert(review.images.length>0,'Verification must receive actual pixels');
    assert(review.images.every(image=>image.pixels.length>100));reviewCount++;
    return visualDecision(review.context.assignments.map(({itemId,checkId})=>({itemId,checkId,verdict:'passed',findings:['Synthetic blue-square fixture checked; not a real-model quality assessment.']})));
  }
  assert(current,'Unexpected model request outside a scenario');
  assert(++current.turns<80,'Coordinator did not converge');
  console.log(JSON.stringify({scenario:current.kind,turn:current.turns,lastTool:latestToolReceipt(body.messages).name}));
  const available=body.tools?.map(t=>t.function.name)||[];
  if(!available.includes('update_task_goal')){
    if(latestToolReceipt(body.messages).name!=='get_node')return tool('get_node',{node_id:'parse'});
    return say(JSON.stringify({summary:'JSON text is invalid. The original request supplies the exact valid configuration; keep the successful image.',
      artifactRefs:[],proposal:{nodeId:'parse',input:'text',value:'{"theme":"blue","language":"en"}'},unresolved:[]}));
  }
  const snap=await runtime.snapshot(current.id),w=await runtime.request(`/api/tasks/${current.id}/workspace`),goal=w.goal;
  const records=snap.nodeRuns,latest=id=>records.filter(r=>r.nodeId===id).at(-1);
  if(goal?.questions?.some(q=>q.status==='open'))return say('The provider result is unconfirmed. Please check the provider receipt before another submission. Existing results are preserved.');
  if(['completed','deliverable'].includes(goal?.status))return say('The requested results have been verified. Successful work was preserved.');
  if(!goal?.acceptance){
    const source=snap.task.messages.findLast(m=>m.role==='user');
    return tool('update_task_goal',{status:'active',plan:[{id:'image-step',title:'Create the blue square',nodeIds:['image'],runIds:[],status:'planned',required:true},
      ...(current.kind==='partial'?[{id:'config-step',title:'Parse exact requested configuration',nodeIds:['parse','result'],runIds:[],status:'planned',required:true}]:[])],
      acceptance:{schemaVersion:1,revision:1,sourceMessageIds:[source.id],items:[{id:'picture',description:'One blue square',role:'final',mediaType:'image',expectedCount:1,production:'independent',checks:[
        {id:'count',kind:'structural',rule:'count',description:'Exactly one image'},
        {id:'visual',kind:'visual',scope:'output',description:'Check the synthetic blue-square output'}]}],bindings:[{itemId:'picture',nodeId:'image',output:'images'}]}});
  }
  if(!current.started){current.started=true;return tool('run_nodes',{expected_revision:snap.task.revision,scope:'all'});}
  const unknown=snap.runs.find(r=>r.operation==='execute'&&r.status==='unknown');
  if(unknown){
    if(!current.testedFence){current.testedFence=true;return tool('run_nodes',{expected_revision:snap.task.revision,scope:'all'});}
    return tool('ask_user',{question:'The provider submission has no confirmed result. Please check its receipt or dashboard; should the saved attempt be marked resolved?',options:['Keep waiting for a receipt','I have a confirmed provider receipt'],node_ids:['image']});
  }
  if(snap.runs.some(r=>['execute','delegate'].includes(r.operation)&&['queued','running'].includes(r.status)))return say('The next authorised step is running. I will continue when its result arrives.');
  if(current.kind==='partial'&&latest('parse')?.status==='failed'){
    if(!w.agentTasks.length)return tool('delegate_task',{role:'diagnosis',title:'Diagnose the local JSON failure',instructions:'Read the parse node, its real failure and the original requested JSON. Propose the smallest input correction. Preserve the already generated image; do not change the user requirement.'});
    assert(w.agentTasks.some(a=>a.status==='succeeded'),'Diagnostic specialist must finish before adopting its proposal');
    const parse=snap.task.graph.nodes.find(n=>n.id==='parse');
    if(parse.data.inputsValues.text.content!=='{"theme":"blue","language":"en"}'){
      current.validated=false;
      return tool('bind_input',{expected_revision:snap.task.revision,node_id:'parse',input_name:'text',value:constant('{"theme":"blue","language":"en"}')});
    }
  }
  if(current.kind==='size'){
    const image=snap.task.graph.nodes.find(n=>n.id==='image');
    if(image.data.config.size==='invalid-size'){
      if(!current.inspected){current.inspected=true;return tool('get_node',{node_id:'image'});}
      return tool('patch_workflow',{expected_revision:snap.task.revision,operations:[{type:'update_node',id:'image',data:{config:{...image.data.config,size:'1024x1024'}}}]});
    }
  }
  if(current.kind==='references'){
    const image=snap.task.graph.nodes.find(n=>n.id==='image');
    if(image.data.inputsValues.references.type!=='constant'){
      if(!current.inspected){current.inspected=true;return tool('view_workspace_image',{asset_id:current.target.id});}
      return tool('bind_input',{expected_revision:snap.task.revision,node_id:'image',input_name:'references',value:constant([{assetId:current.target.id,version:current.target.version}])});
    }
  }
  if(!current.validated){current.validated=true;return tool('validate_workflow',{scope:'all'});}
  if(latest('image')?.status!=='succeeded'||current.kind==='partial'&&latest('parse')?.status!=='succeeded')return tool('run_nodes',{expected_revision:snap.task.revision,scope:'all'});
  if(snap.runs.some(r=>r.operation==='resume'&&r.status==='queued'))
    return say('Saved results are available. The queued result-follow-up turn will finish verification and close the goal.');
  const report=w.delivery;
  if(report.status!=='ready')return tool('verify_current_results',{});
  return tool('update_task_goal',{status:'completed'});
}

async function waitComplete(id,{unknown=false}={}){
  const end=Date.now()+90000;let quiet=0;
  while(Date.now()<end){
    await writeFile(join(runtime.out,'agent-live.log'),runtime.logs);
    const snap=await runtime.snapshot(id),w=await runtime.request(`/api/tasks/${id}/workspace`);
    if(!snap.runs.some(r=>['queued','running'].includes(r.status))&&
       (unknown?w.goal?.status==='waiting_user':['completed','deliverable'].includes(w.goal?.status))){
      if(++quiet>=3)return {snapshot:snap,workspace:w};
    }else quiet=0;
    await pause(100);
  }
  await runtime.evidence(id,'timeout-'+current.kind);throw Error('Recovery did not converge: '+current.kind);
}

try{
  model=await startLocalModel(join(fixtures,'blue.png'),{requireImageReference:false,onChatRequest:answer,onImageRequest(body){
    calls.push({scenario:current.kind,prompt:body.prompt,referenceHashes:(body.image||[]).map(uri=>digest(Buffer.from(uri.split(',')[1],'base64')))});
    if(current.kind==='references')assert.deepEqual(calls.at(-1).referenceHashes,[digest(blue)],'The selected source bytes must reach the image provider');
    if(current.kind==='unknown')return new Response(JSON.stringify({error:{code:'SyntheticServerFailure'}}),{status:503,headers:{'content-type':'application/json'}});
  }});
  runtime=await startCoreRuntime({name:'autonomous-recovery',modelUrl:model.url});
  for(const kind of ['partial','size','references','unknown']){
    current={kind,turns:0};const before=calls.length;
    const requirement=kind==='partial'?'Create one blue square and parse this exact configuration: {"theme":"blue","language":"en"}. Keep successful outputs while fixing failures.':kind==='references'?'Create one blue square using the uploaded blue-marker.png as the actual image reference. Keep all uploaded sources.':kind==='unknown'?'Create one blue square. If the provider result is unknown, verify the existing attempt and do not submit a duplicate.':'Create one blue square at 1024x1024. Correct invalid node parameters within this request.';
    const task=await runtime.request('/api/tasks','POST',{title:'Recovery test: '+kind,requirement});current.id=task.id;
    let sources=[];
    if(kind==='references'){
      const form=new FormData();for(let i=0;i<20;i++)form.append('files',new Blob([i===15?blue:red],{type:'image/png'}),i===15?'blue-marker.png':`red-${i}.png`);
      const response=await fetch(runtime.apiUrl+`/api/tasks/${task.id}/uploads`,{method:'POST',body:form});assert.equal(response.status,200,await response.text());
      sources=(await runtime.snapshot(task.id)).assets;current.target=sources.find(a=>a.filename==='blue-marker.png');assert(current.target);
    }
    const nodes=[...(kind==='references'?[node('source','input',{files:constant(sources.map(a=>({assetId:a.id,version:a.version})) )})]:[]),
      node('image','image.generate',{prompt:constant('A simple blue square'),...(kind==='references'?{references:constant([])}: {})},{count:1,size:kind==='size'?'invalid-size':'1024x1024',preserveReference:kind==='references'}),
      ...(kind==='partial'?[node('parse','tool.json.parse',{text:constant('{broken')}),node('result','output',{value:ref('parse','data')})]:[])];
    const edges=kind==='partial'?[{sourceNodeID:'image',targetNodeID:'parse'},{sourceNodeID:'parse',targetNodeID:'result'}]:kind==='references'?[{sourceNodeID:'source',targetNodeID:'image'}]:[];
    const beforeGraph=await runtime.snapshot(task.id);
    await runtime.request(`/api/tasks/${task.id}/graph`,'PATCH',{expectedRevision:beforeGraph.task.revision,operations:[...nodes.map(node=>({type:'add_node',node})),{type:'set_edges',edges:[...beforeGraph.task.graph.edges,...edges]}]});
    if(kind==='references')await runtime.request(`/api/tasks/${task.id}/graph`,'PATCH',{expectedRevision:(await runtime.snapshot(task.id)).task.revision,operations:[{type:'bind_input',id:'image',inputName:'references',value:ref('source','files')}]});
    await runtime.chat(task.id,requirement,{locale:'en'});
    const result=await waitComplete(task.id,{unknown:kind==='unknown'}),snap=result.snapshot;
    const evidence=await runtime.evidence(task.id,'case-'+kind);assert(!snap.runs.some(r=>r.status==='failed'&&r.operation!=='execute'),JSON.stringify(snap.runs));
    assert.equal(calls.length-before,1,'Each scenario submits exactly one actual image request');
    if(kind==='partial'){
      assert(snap.nodeRuns.some(r=>r.nodeId==='parse'&&r.status==='failed'&&r.failure?.recovery==='repair'));
      assert(snap.nodeRuns.some(r=>r.nodeId==='parse'&&r.status==='succeeded'&&r.outputs.data.theme==='blue'));
      assert.equal(result.workspace.agentTasks.filter(a=>a.status==='succeeded').length,1);
      assert.equal(snap.assets.filter(a=>a.kind==='generated').length,1,'Successful image must be reused, not regenerated');
    }
    if(kind==='size'||kind==='references'){
      assert(evidence.events.events.some(e=>e.type==='tool.failed'&&e.toolName==='run_nodes'&&e.problem?.submission==='not_sent'),'Input diagnosis must be visible before submission');
      assert.equal(snap.runs.filter(r=>r.operation==='execute').length,1,'Preflight rejection must not enter the execution queue');
    }
    if(kind==='references')assert.equal(snap.assets.filter(a=>a.kind==='source').length,20,'Selecting inputs must preserve the material library');
    if(kind==='unknown'){
      assert.equal(snap.runs.filter(r=>r.operation==='execute').length,1);
      assert(snap.nodeRuns.some(r=>r.status==='unknown'&&r.failure?.recovery==='verify'));
      assert(snap.task.messages.some(m=>m.role==='assistant'&&m.text.includes('provider')),'The actual question/diagnosis must remain visible');
      await pause(500);assert.equal(calls.length-before,1);
    }else assert.equal(result.workspace.delivery.status,'ready');
    checks.push({scenario:kind,taskId:task.id,modelTurns:current.turns,imageRequests:1,goalStatus:result.workspace.goal.status});console.log(JSON.stringify(checks.at(-1)));
  }
  assert.equal(model.failures.length,0,model.failures.join('\n'));assert(reviewCount>=3);
  await writeFile(join(runtime.out,'recovery-summary.json'),JSON.stringify({checks,reviewCount,calls},null,2));
  console.log(JSON.stringify({passed:true,checks:checks.length,reviewCount,artifacts:runtime.out}));
}finally{await runtime?.close();await model?.close();}

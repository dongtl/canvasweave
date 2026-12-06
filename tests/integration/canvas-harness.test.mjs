// Isolated real HTTP API + native SDK/checkpointer. All model responses are offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve,dirname,join} from 'node:path';
import {canvasFixture} from '../../api/test/helpers/canvas.ts';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const localPython=join(repo,'agent','.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
const python=process.env.CANVAS_TEST_PYTHON??(existsSync(localPython)?localPython:process.platform==='win32'?'python':'python3');

test('real API manual edits reach native continuation and reopened checkpoints', {timeout:120000}, async t=>{
  const {app,call,select,databasePath}=await canvasFixture(t);
  const edited=await app.inject({method:'PATCH',url:'/api/tasks/project/graph',payload:{expectedRevision:0,operations:[{type:'update_node',id:'src',data:{inputsValues:{prompt:{type:'constant',content:'USER_MANUAL_PROMPT_1'}}}}]}});
  assert.equal(edited.statusCode,200,edited.body);
  await select('replacement','one',1,'manual-upload-choice');
  await call('POST','/chat',{message:'只核对当前图片与排版，不额外生成。',requestId:'observer-goal'});
  const before=await call('GET','/canvas-context?nodeIds='+encodeURIComponent(JSON.stringify(['src','grid','other'])));
  assert.equal(before.protocol,'canvas-context/1');
  assert.equal(before.projectId,'project');
  await app.listen({host:'127.0.0.1',port:0});
  const url=app.server.address();
  assert.equal(typeof url,'object');
  const result=await new Promise((accept,reject)=>{
    const child=spawn(python,['-u',join(repo,'tests/integration/canvas_harness_driver.py'),`http://127.0.0.1:${url.port}`,join(dirname(databasePath),'harness.sqlite')],{
      cwd:join(repo,'agent'),windowsHide:true,
      env:{...process.env,PYTHONPATH:join(repo,'agent'),PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1',LANGSMITH_TRACING:'false',LANGCHAIN_TRACING_V2:'false'},
      stdio:['ignore','pipe','pipe'],
    });
    let stdout='',stderr='';
    child.stdout.on('data',chunk=>{stdout+=chunk.toString();});
    child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
    child.on('error',reject);
    child.on('close',code=>code===0?accept(stdout):reject(new Error(`offline harness exited ${code}: ${stderr.slice(-6000)}\n${stdout.slice(-2000)}`)));
    t.after(()=>{if(child.exitCode===null)child.kill();});
  });
  assert.match(String(result),/CANVAS_HARNESS_INTEGRATION_OK/);
  const snapshot=await app.store.projectSnapshot('project');
  assert.equal(snapshot.task.graph.nodes.find(node=>node.id==='src').data.inputsValues.prompt.content,'USER_MANUAL_PROMPT_FINAL');
  assert.equal(snapshot.task.graph.nodes.some(node=>node.id==='other'),false);
  assert.equal(snapshot.canvasImages.find(image=>image.nodeId==='src'&&image.index===0).current.assetId,'two');
  assert.equal(snapshot.runs.filter(run=>run.operation==='execute').length,1,'manual operations and offline conversation submit no image execution');
});

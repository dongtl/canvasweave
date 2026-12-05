import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {Agent,request} from 'undici';
import {ModelService} from '../src/models.js';
import type {ModelCheck} from '../src/contracts.js';

const check:ModelCheck={id:'check',requestId:'check',profileId:'fixture',capability:'generate',live:true,maxCalls:1,
  catalogRevision:'a'.repeat(64),status:'running',createdAt:'2026-12-05T00:00:00Z',updatedAt:'2026-12-05T00:00:00Z',
  snapshot:{schemaVersion:1,id:'local',localOnly:true,bindings:{},profiles:{}}};

async function fixture(t:test.TestContext,mode:'headers'|'body'|'redirect',delayMs=1500){
  let submissions=0;
  const server=createServer(async(req,res)=>{
    submissions++;
    for await(const _ of req){};
    res.setHeader('content-type','application/json');
    if(mode==='redirect'&&req.url==='/v1/models/check'){res.writeHead(302,{location:'/redirected'});res.end('{}');return;}
    if(mode==='body'){res.writeHead(200);res.write('{"status":');}
    const timer=setTimeout(()=>res.end(mode==='body'?'"succeeded","calls":1}':'{"status":"succeeded","calls":1}'),delayMs);
    res.on('close',()=>clearTimeout(timer));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert(address&&typeof address!=='string');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  return {service:new ModelService(`http://127.0.0.1:${address.port}`,'fixture'),submissions:()=>submissions};
}

for(const mode of ['headers','body'] as const)test(`model check delayed ${mode} use the application deadline beyond native fetch defaults`,async t=>{
  const dispatcher=new Agent();t.after(()=>dispatcher.destroy());
  // Same scaled parser-budget regression used by execution HTTP tests.
  t.mock.method(globalThis,'fetch',async(url:URL,init:RequestInit={})=>{
    const response=await request(url,{dispatcher,method:'POST',headers:Object.fromEntries(new Headers(init.headers)),
      body:init.body as string,signal:init.signal,headersTimeout:30,bodyTimeout:30});
    return new Response(await response.body.text(),{status:response.statusCode});
  });
  const {service,submissions}=await fixture(t,mode);
  const result=await service.performCheck(check);
  assert.equal(result.status,'succeeded');assert.equal(result.calls,1);assert.equal(submissions(),1);
});

test('a model check reaching its explicit deadline remains unknown and is never resubmitted',async t=>{
  const original=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',()=>original(40));
  const {service,submissions}=await fixture(t,'headers',500);
  assert.equal((await service.performCheck(check)).status,'unknown');
  assert.equal(submissions(),1);
});

test('a redirected model check stays unconfirmed and does not forward internal credentials',async t=>{
  const {service,submissions}=await fixture(t,'redirect',0);
  assert.equal((await service.performCheck(check)).status,'unknown');
  assert.equal(submissions(),1);
});

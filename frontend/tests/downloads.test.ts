import test from 'node:test';
import assert from 'node:assert/strict';
import {api,ApiError,request} from '../src/api.ts';
import * as downloads from '../src/downloads.ts';
const image=(id:string,assetId:string,version?:number)=>({id,current:{assetId,assetVersion:version,version:99}});
const deferred=()=>{let resolve!: (response:Response)=>void;const promise=new Promise<Response>(r=>{resolve=r;});return {promise,resolve};};

test('selected downloads pin current immutable file versions and retain two same-file positions in selection order',()=>{
  assert.equal(typeof downloads.canvasDownloadItems,'function');
  assert.deepEqual(downloads.canvasDownloadItems([image('second','same',17),image('first','same',17),image('old','other')]),[
    {assetId:'same',version:17,contentId:'second'}, {assetId:'same',version:17,contentId:'first'}, {assetId:'other',contentId:'old'},
  ]);
});
test('gallery downloads pin current slots but retain explicit legacy file selections',()=>{
  assert.equal(typeof downloads.galleryDownloadItems,'function');
  assert.deepEqual(downloads.galleryDownloadItems([
    {asset:{id:'same',version:17},view:image('second','same',17)},
    {asset:{id:'same',version:17},view:image('first','same',17)},
    {asset:{id:'raw',version:7}},
  ]),[{assetId:'same',version:17,contentId:'second'},{assetId:'same',version:17,contentId:'first'},{assetId:'raw',version:7}]);
});
test('binary transport preserves exact ZIP bytes, Unicode filename, request language and cancellation without changing JSON reads',async()=>{
  assert.equal(typeof api.downloadResults,'function');
  const original=globalThis.fetch,calls:{url:string;init?:RequestInit}[]=[],abort=new AbortController();
  globalThis.fetch=async(url,init)=>{
    calls.push({url:String(url),init});
    return String(url).endsWith('/downloads')?new Response(new Uint8Array([80,75,3,4,255]),{headers:{'Content-Type':'application/zip','Content-Disposition':"attachment; filename=results.zip; filename*=UTF-8''%E6%88%90%E6%9E%9C.zip"}}):Response.json({task:'unchanged'});
  };
  try{
    const file=await api.downloadResults('project/id',{scope:'selected',items:[{assetId:'same',version:17,contentId:'one'}]},abort.signal);
    assert.deepEqual([...new Uint8Array(await file.blob.arrayBuffer())],[80,75,3,4,255]);
    assert.equal(file.filename,'成果.zip');
    assert.equal(calls[0].url,'/api/tasks/project%2Fid/downloads');
    assert.equal(calls[0].init?.method,'POST');
    assert.equal(calls[0].init?.signal,abort.signal);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)),{scope:'selected',items:[{assetId:'same',version:17,contentId:'one'}]});
    assert.equal(new Headers(calls[0].init?.headers).get('Accept-Language'),'zh-CN');
    assert.match(new Headers(calls[0].init?.headers).get('X-Request-ID')!,/^[A-Za-z0-9_-]{1,64}$/);
    assert.deepEqual(await request('/api/tasks'),{task:'unchanged'});
  }finally{globalThis.fetch=original;}
});
test('single file response uses the immutable asset endpoint and strips unsafe filename path characters',async()=>{
  assert.equal(typeof api.downloadAsset,'function');
  const original=globalThis.fetch;let path='';
  globalThis.fetch=async(url)=>{path=String(url);return new Response('image',{headers:{'Content-Disposition':"attachment; filename*=UTF-8''..%2F%E6%88%90%E6%9E%9C%5Cname.png"}});};
  try{const file=await api.downloadAsset({id:'asset/id',filename:'fallback.png'});assert.equal(path,'/api/assets/asset%2Fid/file');assert.equal(file.filename,'成果_name.png');assert.equal(await file.blob.text(),'image');}
  finally{globalThis.fetch=original;}
});
test('packaging failures preserve actionable API errors instead of downloading JSON or retrying',async()=>{
  assert.equal(typeof api.downloadResults,'function');
  const original=globalThis.fetch;let attempts=0;
  globalThis.fetch=async(url)=>String(url).includes('/diagnostics')?new Response(null,{status:202}):(++attempts,Response.json({error:{code:'DOWNLOAD_SELECTION_CHANGED',message:'Review your selected version',details:{contentId:'slot'}}},{status:409,headers:{'X-Request-ID':'download-123'}}));
  try{await assert.rejects(api.downloadResults('t',{scope:'all'}),(error:unknown)=>error instanceof ApiError&&error.code==='DOWNLOAD_SELECTION_CHANGED'&&error.message==='Review your selected version'&&error.requestId==='download-123'&&error.details?.contentId==='slot');assert.equal(attempts,1);}
  finally{globalThis.fetch=original;}
});
test('download sessions disable duplicate submissions and never save a late response after project navigation',async()=>{
  assert.equal(typeof downloads.DownloadSession,'function');
  const original=globalThis.fetch,pending=deferred(),saved:unknown[]=[],states:unknown[]=[];let calls=0,current=true,signal:AbortSignal|undefined;
  globalThis.fetch=async(url,init)=>{calls++;signal=init?.signal as AbortSignal;return pending.promise;};
  try{
    const session=new downloads.DownloadSession('project',state=>states.push(state),file=>saved.push(file),()=>current);
    const first=session.zip({scope:'all'});await session.zip({scope:'selected',items:[{assetId:'no'}]});
    assert.equal(calls,1);assert.deepEqual(states[0],{busy:true,error:''});
    current=false;session.dispose();assert.equal(signal?.aborted,true);
    pending.resolve(new Response('old project',{headers:{'Content-Type':'application/zip'}}));await first;
    assert.equal(saved.length,0);assert.equal(states.length,1);
  }finally{globalThis.fetch=original;}
});
test('a disposed gallery cannot trigger a file download even when the request ignores abort',async()=>{
  assert.equal(typeof downloads.DownloadSession,'function');
  const original=globalThis.fetch,pending=deferred(),saved:unknown[]=[];
  globalThis.fetch=async()=>pending.promise;
  try{const session=new downloads.DownloadSession('t',()=>{},file=>saved.push(file));const active=session.single({id:'current',filename:'current.png'});session.dispose();pending.resolve(new Response('bytes'));await active;assert.equal(saved.length,0);}
  finally{globalThis.fetch=original;}
});
test('a failed ZIP leaves the session ready for an explicit retry and emits a nonblocking message',async()=>{
  assert.equal(typeof downloads.DownloadSession,'function');
  const original=globalThis.fetch,states:any[]=[],saved:any[]=[];let fail=true;
  globalThis.fetch=async(url)=>String(url).includes('/diagnostics')?new Response(null,{status:202}):fail?Response.json({error:{code:'MISSING_FILE',message:'Missing image bytes'}},{status:404}):new Response('zip',{headers:{'Content-Disposition':'attachment; filename="ready.zip"'}});
  try{const session=new downloads.DownloadSession('t',state=>states.push(state),file=>saved.push(file));await session.zip({scope:'all'});assert.deepEqual(states.at(-1),{busy:false,error:'Missing image bytes'});assert.equal(saved.length,0);fail=false;await session.zip({scope:'all'});assert.equal(saved[0].filename,'ready.zip');assert.deepEqual(states.at(-1),{busy:false,error:''});}
  finally{globalThis.fetch=original;}
});
test('saving a blob uses a removable download anchor and releases its object URL',()=>{
  assert.equal(typeof downloads.saveDownload,'function');
  const originalDocument=globalThis.document,originalCreate=URL.createObjectURL,originalRevoke=URL.revokeObjectURL,originalTimeout=globalThis.setTimeout;
  const events:string[]=[];const anchor={href:'',download:'',click(){events.push('click:'+this.download);},remove(){events.push('remove');}};
  globalThis.document={createElement:()=>anchor,body:{append:()=>events.push('append')}} as any;
  URL.createObjectURL=()=>{events.push('create');return 'blob:result';};URL.revokeObjectURL=url=>events.push('revoke:'+url);
  globalThis.setTimeout=((callback:()=>void)=>{callback();return 1;}) as any;
  try{downloads.saveDownload({blob:new Blob(['bytes']),filename:'成果.png'});assert.equal(anchor.href,'blob:result');assert.deepEqual(events,['create','append','click:成果.png','remove','revoke:blob:result']);}
  finally{globalThis.document=originalDocument;URL.createObjectURL=originalCreate;URL.revokeObjectURL=originalRevoke;globalThis.setTimeout=originalTimeout;}
});
test('a filename containing only path characters falls back to a safe download name',async()=>{
  const original=globalThis.fetch;globalThis.fetch=async()=>new Response('image');
  try{const file=await api.downloadAsset({id:'safe',filename:'../\\'});assert.equal(file.filename,'download');}
  finally{globalThis.fetch=original;}
});
test('project identity guards a late response before unmount cleanup has a chance to run',async()=>{
  const original=globalThis.fetch,pending=deferred(),saved:unknown[]=[],states:unknown[]=[];let current=true;
  globalThis.fetch=async()=>pending.promise;
  try{const session=new downloads.DownloadSession('old',state=>states.push(state),file=>saved.push(file),()=>current);const active=session.zip({scope:'all'});current=false;pending.resolve(new Response('old bytes'));await active;assert.equal(saved.length,0);assert.deepEqual(states,[{busy:true,error:''}]);session.dispose();}
  finally{globalThis.fetch=original;}
});
test('network download failures show localized retry guidance',async()=>{
  const original=globalThis.fetch,states:any[]=[];
  globalThis.fetch=async(url)=>{if(String(url).includes('/diagnostics'))return new Response(null,{status:202});throw new TypeError('Failed to fetch');};
  try{const session=new downloads.DownloadSession('t',state=>states.push(state),()=>assert.fail('No file should download'));await session.zip({scope:'selected',items:[{assetId:'chosen',version:17,contentId:'slot'}]});assert.deepEqual(states.at(-1),{busy:false,error:'下载失败，请稍后重试。'});}
  finally{globalThis.fetch=original;}
});
test('download filenames retain legal underscores including the server prefix for Windows reserved names',async()=>{
  const original=globalThis.fetch;
  try{
    for(const filename of ['_CON.png','__frame.png']){
      globalThis.fetch=async()=>new Response('image',{headers:{'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(filename)}});
      const file=await api.downloadAsset({id:'image',filename});
      assert.equal(file.filename,filename);
    }
  }finally{globalThis.fetch=original;}
});

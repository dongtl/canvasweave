import test from 'node:test';
import assert from 'node:assert/strict';
const entry=await import('../src/creation-entry.ts').catch(()=>({}));

test('first creation retains the project and uploaded files when chat submission fails, and reuses the request',async()=>{
 assert.equal(typeof entry.beginCreation,'function');
 const files=[{name:'intro.pdf'},{name:'photo.webp'}], calls=[];
 const attempt=entry.creationAttempt('request','Describe the goal',files,'en');
 let reject=true;
 const ports={create:async body=>{calls.push(['create',body]);return {id:'project'};},upload:async(id,file)=>{calls.push(['upload',file.name]);return [{id:file.name}];},chat:async(id,message,refs,requestId)=>{calls.push(['chat',requestId]);if(reject)throw Error('receipt unavailable');}};
 await assert.rejects(entry.beginCreation(attempt,ports));
 assert.equal(attempt.taskId,'project');assert.equal(attempt.uploaded,2);
 reject=false;await entry.beginCreation(attempt,ports);
 assert.equal(calls.filter(c=>c[0]==='create').length,1);
 assert.equal(calls.filter(c=>c[0]==='upload').length,2);
 assert.deepEqual(calls.filter(c=>c[0]==='chat').map(c=>c[1]),['request:chat','request:chat']);
});

test('partial uploads resume from the failed file and upload-only starts do not send invented chat goals',async()=>{
 assert.equal(typeof entry.beginCreation,'function');
 const attempt=entry.creationAttempt('upload','',[{name:'a.pdf'},{name:'b.png'}],'zh-CN');let fail=true,chat=0,created=0;const uploads=[];
 const ports={create:async()=>{created++;return{id:'p'};},upload:async(id,file)=>{uploads.push(file.name);if(file.name==='b.png'&&fail)throw Error('upload failure');return[{id:file.name}];},chat:async()=>{chat++;}};
 await assert.rejects(entry.beginCreation(attempt,ports));fail=false;await entry.beginCreation(attempt,ports);
 assert.equal(created,1);assert.deepEqual(uploads,['a.pdf','b.png','b.png']);assert.equal(chat,0);
 assert.equal(attempt.complete,true);
 assert(!attempt.requirement.includes('style'));
});

test('definitively rejected attachment can be removed without losing confirmed uploads or changing other receipt IDs',async()=>{
 const attempt=entry.creationAttempt('stable','','good bad tail'.split(' ').map(name=>({name})),'en');const receipts=[];
 const ports={create:async()=>({id:'p'}),upload:async(id,file,receipt)=>{receipts.push([file.name,receipt]);if(file.name==='bad')throw Object.assign(Error('invalid archive'),{status:400});return[{id:file.name}];},chat:async()=>{}};
 await assert.rejects(entry.beginCreation(attempt,ports));assert.equal(attempt.failedUpload?.index,1);assert.equal(attempt.failedUpload?.definitive,true);
 assert.equal(entry.discardRejectedFile(attempt),true);await entry.beginCreation(attempt,ports);
 assert.equal(attempt.taskId,'p');assert.deepEqual(attempt.assets.map(a=>a.id),['good','tail']);
 assert.deepEqual(receipts,[['good','stable:upload:0'],['bad','stable:upload:1'],['tail','stable:upload:2']]);
});

test('first chat replay retains its submitted language even after the UI switches language',async()=>{
 const attempt=entry.creationAttempt('locale','A goal',[],'zh-CN');const locales=[];let fail=true;
 const ports={create:async()=>({id:'p'}),upload:async()=>[],chat:async(id,text,refs,requestId,locale)=>{locales.push(locale);if(fail)throw Error('lost receipt');}};
 await assert.rejects(entry.beginCreation(attempt,ports));fail=false;await entry.beginCreation(attempt,ports);
 assert.deepEqual(locales,['zh-CN','zh-CN']);
});

import test from 'node:test';import assert from 'node:assert/strict';
const m=await import('../src/model-connection.ts').catch(()=>({}));
test('applying a text-only connection preserves independent vision and only resets incompatible follow bindings',()=>{
 assert.equal(typeof m.connectionBindings,'function');
 const base={main:'old',vision:'vision-independent',imageGenerate:'old-image',imageEdit:'follow_image_generate'};
 const result={profiles:{main:'new'},catalog:{profiles:[{id:'new',capabilities:{tools:'supported',vision:'unsupported'}}]}};
 assert.equal(m.connectionBindings(base,result).vision,'vision-independent');
 assert.equal(m.connectionBindings({...base,vision:'follow_main'},result).vision,null);
 assert.equal(base.main,'old');
});
test('image-only registration keeps the chat model and never enables undeclared edit capability',()=>{
 assert.equal(typeof m.connectionBindings,'function');
 const base={main:'chat',vision:'follow_main',imageGenerate:'old',imageEdit:'follow_image_generate'};
 const result={profiles:{imageGenerate:'new-image'},catalog:{profiles:[{id:'new-image',capabilities:{generate:'supported',edit:'unsupported'}}]}};
 assert.deepEqual(m.connectionBindings(base,result),{...base,imageGenerate:'new-image',imageEdit:null});
});

const draft={provider:'openai',mode:'direct',label:'',url:'https://example.invalid/v1',key:'synthetic-key',chat:'chat',image:'image',vision:false,references:false,edit:false,limit:'',inputLimit:'',single:false,chatFlavor:'',imageFlavor:''};
test('direct protocol choices follow the provider and gateway retains every supported adapter',()=>{
 assert.equal(typeof m.connectionProtocols,'function');
 assert.deepEqual(m.connectionProtocols('openai','direct','chat'),['chat_completions','responses']);
 assert.deepEqual(m.connectionProtocols('volcengine','direct','image'),['ark_images']);
 assert.deepEqual(m.connectionProtocols('gemini','direct','chat'),['gemini_generate_content']);
 assert.deepEqual(m.connectionProtocols('openai_compatible','direct','image'),['openai_images']);
 assert(m.connectionProtocols('openai','gateway','image').includes('gemini_interactions'));
 assert.equal(m.connectionProtocols('gemini','gateway','chat')[0],'gemini_generate_content');
 assert.equal(m.connectionProtocols('volcengine','gateway','image')[0],'ark_images');
 assert(m.connectionDraftErrors({...draft,chatFlavor:'gemini_generate_content'}).chatFlavor);
});
test('reference and vision limits and gateway confirmation are explained before a request can be sent',()=>{
 assert.equal(typeof m.connectionDraftErrors,'function');
 for(const limit of ['', '0','1.5','101'])assert(m.connectionDraftErrors({...draft,references:true,limit}).limit);
 assert.deepEqual(m.connectionDraftErrors({...draft,references:true,limit:'2'}),{});
 assert(m.connectionDraftErrors({...draft,vision:true,inputLimit:''}).inputLimit);
 assert(m.connectionDraftErrors({...draft,mode:'gateway'}).gateway);
 assert.deepEqual(m.connectionDraftErrors({...draft,mode:'gateway',single:true}),{});
 assert.deepEqual(m.connectionDraftErrors({...draft,image:'',mode:'gateway'}),{});
});

test('authoritative known-model limits reject over-limit references without guessing limits for another model or gateway',()=>{
 const known={...draft,provider:'volcengine',image:'doubao-seedream-4-5-251128',references:true,limit:'15'};
 assert.match(m.connectionDraftErrors(known,14).limit??'',/14/);
 assert.deepEqual(m.connectionDraftErrors({...known,limit:'14'},14),{});
 assert.deepEqual(m.connectionDraftErrors({...known,image:'enterprise-endpoint'},undefined),{});
 assert.deepEqual(m.connectionDraftErrors({...known,mode:'gateway',single:true},undefined),{});
});
test('inactive fields are omitted and edit-only uses one base image without an unrelated reference count',()=>{
 assert.equal(typeof m.connectionPayload,'function');
 const text=m.connectionPayload({...draft,image:'',references:true,edit:true,limit:'20',inputLimit:'3'},'req','My connection');
 assert.equal(text.imageModel,undefined);assert.equal(text.maxReferenceImages,undefined);assert.equal(text.maxInputImages,undefined);assert.equal(text.label,'My connection');
 const editing=m.connectionPayload({...draft,chat:'',vision:true,inputLimit:'',edit:true,limit:'20'},'req','My connection');
 assert.equal(editing.vision,undefined);assert.equal(editing.maxReferenceImages,1);
 assert.deepEqual(m.connectionDraftErrors({...draft,chat:'',vision:true,inputLimit:'',edit:true,limit:'20'}),{});
 const generation=m.connectionPayload({...draft,limit:'20'},'req','My connection');assert.equal(generation.maxReferenceImages,undefined);
});

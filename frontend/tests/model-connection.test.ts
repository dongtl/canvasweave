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

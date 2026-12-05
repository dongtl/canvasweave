import test from 'node:test';import assert from 'node:assert/strict';
const m=await import('../src/image-choice-label.ts').catch(()=>({}));
test('document images are identified by source filename and actual page, not opaque extracted filenames',()=>{
 assert.equal(typeof m.imageChoiceLabel,'function');
 const assets=[{id:'source',filename:'产品说明.pdf'},{id:'photo',filename:'opaque-uuid-12.png',sourceId:'source',page:7}];
 const label=m.imageChoiceLabel({label:'读取文档',index:2,current:{assetId:'photo',version:3}},assets);
 assert(label.includes('产品说明.pdf'));assert(label.includes('7'));assert(label.includes('V3'));assert(!label.includes('opaque-uuid'));
});

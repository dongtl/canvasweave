import {readFile,writeFile,readdir,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const lock=JSON.parse(await readFile('package-lock.json','utf8'));
const sections=['Third-party notices\nGenerated from the locked npm dependencies. Original notices are preserved below.\n'];
const missing=[];
for(const [path,entry] of Object.entries(lock.packages)){
  if(!path.startsWith('node_modules/')||entry.dev||entry.link)continue;
  let files;try{files=await readdir(path);}catch{continue;}
  const licenses=files.filter(name=>/^licen[sc]e(?:[.-]|$)|^notice(?:[.-]|$)|^copying(?:[.-]|$)/i.test(name));
  sections.push(`\n${'='.repeat(70)}\n${path.replace('node_modules/','')} ${entry.version}\nDeclared license: ${entry.license??'see package'}\n`);
  if(!licenses.length){
    if(path.startsWith('node_modules/@flowgram.ai/'))sections.push(await readFile('docs/licenses/flowgram-MIT.txt','utf8'));
    else if(path==='node_modules/bezier-js')sections.push((await readFile('docs/licenses/flowgram-MIT.txt','utf8')).replace('Copyright (c) 2025 Bytedance Ltd. and/or its affiliates','Copyright (c) 2023 Pomax'));
    else {const readme=files.find(n=>/^readme\.md$/i.test(n));const content=readme?await readFile(join(path,readme),'utf8'):'';const match=content.match(/^## license[\s\S]*/im);if(match)sections.push(match[0]);else missing.push(path);}
  }
  for(const file of licenses){try{sections.push(await readFile(join(path,file),'utf8'));}catch{}}
}
await mkdir('public',{recursive:true});
await writeFile('public/third-party-notices.txt',sections.join('\n').replace(/[ \t]+$/gm, ''),'utf8');
console.log(JSON.stringify({packages:Object.keys(lock.packages).length,missing},null,2));

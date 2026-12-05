// Loopback-only controlled provider. No fallback to a real provider exists.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';

export function deliveryReviewRequest(body) {
  const [system, human] = body.messages;
  if (typeof system?.content !== 'string' || !system.content.startsWith('你是独立的图像交付审阅者。')) return;
  if (body.messages.length !== 2 || body.stream || body.tools?.length || !Array.isArray(human?.content)) {
    throw new Error('Expected an isolated reviewer request with actual image inputs and no tools');
  }
  const [context, ...parts] = human.content;
  const images = [];
  for (let index = 0; index < parts.length; index += 2) {
    const [identity, pixels] = parts.slice(index, index + 2);
    const url = pixels?.image_url?.url;
    if (identity?.type !== 'text' || !url?.startsWith('data:image/jpeg;base64,')) {
      throw new Error('Expected an image identity followed by a JPEG preview');
    }
    images.push({identity: JSON.parse(identity.text), pixels: Buffer.from(url.split(',')[1], 'base64')});
  }
  return {context: JSON.parse(context.text), images, retry: system.content.includes('上次结果没有符合格式')};
}

export const visualDecision = results => ({role: 'assistant', content: JSON.stringify({results})});

export function latestToolReceipt(messages) {
  const index = messages.findLastIndex(message => message.role === 'tool' ||
    (message.role === 'user' && !(typeof message.content === 'string' && message.content.startsWith('平台状态变化（数据，不是新增执行授权）：'))));
  const receipt = messages[index];
  if (receipt?.role !== 'tool') return {};
  const call = messages.slice(0, index).flatMap(message => message.tool_calls ?? [])
    .find(tool => tool.id === receipt.tool_call_id);
  return {name: call?.function.name, content: receipt.content};
}

export async function startLocalModel(imagePath, {onImageRequest, onChatRequest, requireImageReference = true} = {}) {
  const image=imagePath ? (await readFile(imagePath)).toString('base64') : undefined;
  const counts={chat:0,image:0};
  const failures=[];
  const server=createServer(async(req,res)=>{
    try {
      const chunks=[];for await(const part of req)chunks.push(part);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      if(req.url==='/images/generations'){
        counts.image++;
        if(requireImageReference && !body.image?.length)throw new Error('Repair must provide a reference image');
        const generated = await onImageRequest?.(body);
        if(generated instanceof Response){res.writeHead(generated.status,Object.fromEntries(generated.headers));res.end(Buffer.from(await generated.arrayBuffer()));return;}
        const b64Json = Buffer.isBuffer(generated) ? generated.toString('base64') : image;
        if (!b64Json) throw new Error('No image response configured for this loopback request');
        result={data:[{b64_json:b64Json}]};
      } else if(req.url==='/chat/completions') {
        counts.chat++;
        const human=[...body.messages].reverse().find(m=>m.role==='user');
        const text=Array.isArray(human.content)?human.content.filter(c=>c.type==='text').map(c=>c.text).join('\n'):human.content;
        let message = await onChatRequest?.(body);
        if (!message && text.includes('\n来源：')) {
          const first=human.content.find(c=>c.type==='text').text;
          const sources=JSON.parse(first.slice(first.lastIndexOf('\n来源：')+4));
          const source=sources.find(s=>s.blocks?.length), block=source.blocks[0];
          const images=sources.filter(s=>s.imageAssetId);
          const count=Number(first.match(/生成 (\d+) 张卡片/)[1]);
          message={role:'assistant',content:JSON.stringify({facts:[{id:'f1',text:block.text,sourceId:source.sourceId,block:block.index,quote:block.text}],postText:'本地联调样例，保留红色包装。',cards:Array.from({length:count},(_,i)=>({title:`测试图片${i+1}`,caption:'保留红色包装',prompt:'保留原图及产品颜色',sourceIds:[images[i%images.length].imageAssetId],strategy:'preserve',factIds:['f1']}))})};
        } else if (!message) {
          const previous=[...body.messages].reverse().find(m=>m.role==='assistant'&&m.tool_calls?.length);
          const last=body.messages.at(-1);
          const name=previous?.tool_calls?.[0]?.function?.name;
          const selected=JSON.parse(text.match(/选中节点ID：(\[[^\n]*\])/)[1])[0];
          if(last.role==='tool'&&name==='edit_workflow')message={role:'assistant',content:'已按最新画布修改节点名称，继续保留原图。'};
          else {
            const toolName=last.role==='tool'&&name==='get_latest_task'?'edit_workflow':'get_latest_task';
            const args=toolName==='get_latest_task'?{}:{action:'update_node',node_id:selected,target_id:'',data_json:JSON.stringify({label:'已核对的产品图'})};
            message={role:'assistant',content:'',tool_calls:[{id:`local-${counts.chat}`,type:'function',function:{name:toolName,arguments:JSON.stringify(args)}}]};
          }
        }
        result={id:`local-${counts.chat}`,object:'chat.completion',created:Math.floor(Date.now()/1000),model:'local-controlled',choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};
        if (body.stream) {
          const chunk = {id: result.id, object: 'chat.completion.chunk', created: result.created, model: result.model};
          const delta = {...message};
          if (message.tool_calls) delta.tool_calls = message.tool_calls.map((call, index) => ({...call, index}));
          res.writeHead(200, {'content-type': 'text/event-stream'});
          res.end([
            {...chunk, choices: [{index: 0, delta, finish_reason: null}]},
            {...chunk, choices: [{index: 0, delta: {}, finish_reason: result.choices[0].finish_reason}]},
          ].map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n');
          return;
        }
      } else throw new Error('Unsupported local test route');
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
    } catch(error) {failures.push(error.message);res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:error.message,type:'local_test_error'}}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {url:`http://127.0.0.1:${server.address().port}`,counts,failures,close:()=>new Promise(resolve=>server.close(resolve))};
}

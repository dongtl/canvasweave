import {scrubText} from './logging.js';
function clean(text:string,limit:number):string {
  const safe=text.replace(/data:[^,\s]+;base64,[A-Za-z0-9+/=\r\n]+/gi,'[图像数据已省略]')
    .replace(/[A-Za-z]:[\\/][^"'<>\r\n|;,]*/g,'[本地路径]')
    .replace(/(?<!\w)\\+[^"'<>\r\n|;,]*/g,'[本地路径]')
    .replace(/(?<![:\w/])\/(?:[^/\s"'<>]+\/)+[^"'<>\r\n|;,]*/g,'[本地路径]');
  return scrubText(safe,[],limit);
}
export const redactDiagnostic=(text:string)=>clean(text,3000);
export const redactActivityContent=(text:string)=>clean(text,text.length);

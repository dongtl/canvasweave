import {enCore} from './locales/en-core.ts';
import {enCanvas} from './locales/en-canvas.ts';
import {enService} from './locales/en-service.ts';
import {enModels} from './locales/en-models.ts';
import {enGallery} from './locales/en-gallery.ts';
import {enCreation} from './locales/en-creation.ts';
import type {NodeDefinition} from './generated/contracts';

export type Locale='zh-CN'|'en';
export const LOCALE_KEY='canvasweave:locale';
const listeners=new Set<()=>void>();
let current:Locale='zh-CN';
const english:Record<string,string>={...enCore,...enCanvas,...enService,...enModels,...enGallery,...enCreation};
const reverseEnglish=new Map(Object.entries(english).map(([key,value])=>[value,key]));
type StorageLike={getItem?(key:string):string|null;setItem(key:string,value:string):void};
function browserStorage():StorageLike|undefined {try{return typeof window==='undefined'?undefined:window.localStorage;}catch{return undefined;}}
export function resolveLocale(saved:unknown,languages:readonly string[]=[]):Locale {
  if(saved==='zh-CN'||saved==='en')return saved;
  return languages[0]?.toLowerCase().startsWith('zh')?'zh-CN':'en';
}
export const getLocale=():Locale=>current;
export const subscribeLocale=(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};};
export function setLocale(locale:Locale,options:{persist?:boolean;storage?:StorageLike}={}):void {
  if(locale!=='en'&&locale!=='zh-CN')return;
  if(options.persist!==false)try{(options.storage??browserStorage())?.setItem(LOCALE_KEY,locale);}catch{/* Session language remains usable. */}
  if(typeof document!=='undefined'){
    document.documentElement.lang=locale;
    document.title=locale==='en'?'CanvasWeave · Workspace':'CanvasWeave · 工作空间';
  }
  if(locale!==current){current=locale;listeners.forEach(listener=>listener());}
}
export function initializeLocale(storage=browserStorage(),languages:readonly string[]=typeof navigator==='undefined'?[]:navigator.languages):Locale {
  let saved:string|null=null;try{saved=storage?.getItem?.(LOCALE_KEY)??null;}catch{/* Browser preference still works. */}
  const locale=resolveLocale(saved,languages);setLocale(locale,{persist:false});return locale;
}
const interpolate=(text:string,values:Record<string,unknown>)=>text.replace(/\{([A-Za-z_][\w]*)\}/g,(part,key)=>Object.hasOwn(values,key)?String(values[key]):part);
export function translateAt(key:string,locale:Locale,values:Record<string,unknown>={}):string {
  const source=Object.hasOwn(english,key)?key:reverseEnglish.get(key)??key;
  return interpolate(locale==='en'?english[source]??key:source,values);
}
export function t(key:string,values:Record<string,unknown>={}):string {return translateAt(key,current,values);}
const escapePattern=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function messagePattern(template:string) {
  const names:string[]=[];let start=0,pattern='^';
  for(const match of template.matchAll(/\{([A-Za-z_][\w]*)\}/g)) {
    pattern+=escapePattern(template.slice(start,match.index))+'([\\s\\S]*?)';
    names.push(match[1]);start=match.index!+match[0].length;
  }
  return {regex:new RegExp(pattern+escapePattern(template.slice(start))+'$'),names};
}
const messageTemplates=Object.entries(english).filter(([key])=>key.includes('{')).flatMap(([key,value])=>[
  {key,...messagePattern(key)},{key,...messagePattern(value)},
]);
/** For system notices cached in component state only; never pass authored content here. */
export function translateSystemText(message:string,locale:Locale=current):string {
  if(Object.hasOwn(english,message)||reverseEnglish.has(message))return translateAt(message,locale);
  for(const entry of messageTemplates) {
    const match=entry.regex.exec(message);
    if(match)return translateAt(entry.key,locale,Object.fromEntries(entry.names.map((name,index)=>[name,match[index+1]])));
  }
  return message;
}
/** Lazy lookup keeps module-level label records reactive without changing their enum keys. */
export function localizedRecord<T extends Record<string,string>>(source:T):T {
  return Object.defineProperties({},Object.fromEntries(Object.keys(source).map(key=>[key,{enumerable:true,get:()=>t(source[key])}]))) as T;
}
export function localizedRows<T extends object>(rows:T[],fields:readonly (keyof T)[]):T[] {
  return rows.map(row=>Object.defineProperties({...row},Object.fromEntries(fields.map(key=>[key,{enumerable:true,get:()=>typeof row[key]==='string'?t(row[key] as string):row[key]}]))) as T);
}
const builtinTypes=new Set(['input','output','condition','text.template','document.extract','llm','image.generate','image.edit','image.layout','image.grid','tool.json.parse','tool.array.pick','tool.export']);
function schemaLabels(value:unknown,locale:Locale):unknown {
  if(Array.isArray(value))return value.map(item=>typeof item==='object'?schemaLabels(item,locale):item);
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,(key==='title'||key==='description')&&typeof item==='string'?translateAt(item,locale):typeof item==='object'?schemaLabels(item,locale):item]));
}
export function localizeDefinitions(definitions:NodeDefinition[],locale:Locale=current):NodeDefinition[] {
  return definitions.map(def=>!builtinTypes.has(def.type)?def:{...def,label:translateAt(def.label,locale),description:translateAt(def.description,locale),
    inputSchema:schemaLabels(def.inputSchema,locale) as Record<string,unknown>,outputSchema:schemaLabels(def.outputSchema,locale) as Record<string,unknown>,
    ports:def.ports?.map(port=>({...port,label:translateAt(port.label,locale)}))});
}
export const formatDate=(value:string,options?:Intl.DateTimeFormatOptions)=>new Date(value).toLocaleString(current==='en'?'en-US':'zh-CN',options);

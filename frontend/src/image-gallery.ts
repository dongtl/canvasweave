import type {Asset, CanvasImageView} from './generated/contracts';
import {CANVAS_IMAGE_PREVIEW_COUNT} from './generated/canvas-layout.ts';

export const GALLERY_PREVIEW_COUNT=CANVAS_IMAGE_PREVIEW_COUNT;
export const GALLERY_BATCH_SIZE=24;
// The API admits at most 100 canvasContext entries per chat request.
export const GALLERY_CHAT_LIMIT=100;
export interface GalleryImage {
  nodeId:string;
  index:number;
  asset:Asset;
  view?:CanvasImageView;
  source?:Asset;
  available:boolean;
}
export interface GalleryFilter {source:string;page:string;query:string;selectedOnly:boolean}
export interface GalleryState extends GalleryFilter {selected:string[];loaded:number;scrollTop:number}
export const emptyGalleryState=():GalleryState=>({source:'',page:'',query:'',selectedOnly:false,selected:[],loaded:GALLERY_BATCH_SIZE,scrollTop:0});

/** Slot identity and both file/display versions matter: the same file may occupy two slots. */
export function galleryImageKey(item:GalleryImage):string {
  return JSON.stringify([item.view?.id??[item.nodeId,item.index],item.asset.id,item.view?.current.id,
    item.view?.current.version,item.view?.current.assetVersion??item.asset.version??null]);
}
export function nodeGalleryImages(nodeId:string,assets:Asset[],views:CanvasImageView[],outputIds:string[]):GalleryImage[] {
  const byId=new Map(assets.map(a=>[a.id,a]));
  const slots=views.filter(v=>v.nodeId===nodeId);
  const ports=[...new Set(slots.map(v=>v.output))];
  const source=(asset:Asset):Asset|undefined=>{
    let next=asset.sourceId?byId.get(asset.sourceId):undefined;
    const visited=new Set([asset.id]);
    while(next?.sourceId&&!visited.has(next.id)) {
      visited.add(next.id);
      const parent=byId.get(next.sourceId);
      if(!parent||visited.has(parent.id))break;
      next=parent;
    }
    return next;
  };
  if(slots.length)return slots.sort((a,b)=>ports.indexOf(a.output)-ports.indexOf(b.output)||a.index-b.index).map(view=>{
    const found=byId.get(view.current.assetId);
    const asset=found??{id:view.current.assetId,taskId:'',kind:'generated',filename:view.label,mimeType:'image/unknown',url:'',metadata:{},createdAt:''} as Asset;
    return {nodeId,index:view.index,asset,view,source:source(asset),available:!!found&&asset.mimeType.startsWith('image/')};
  });
  return outputIds.flatMap((id,index)=>{
    const asset=byId.get(id);
    return asset?.mimeType.startsWith('image/')?[{nodeId,index,asset,source:source(asset),available:true}]:[];
  });
}
export function gallerySelection(items:GalleryImage[],keys:readonly string[]):{items:GalleryImage[];staleCount:number} {
  const byKey=new Map(items.filter(item=>item.available).map(item=>[galleryImageKey(item),item]));
  const unique=[...new Set(keys)];
  const selected=unique.flatMap(key=>byKey.has(key)?[byKey.get(key)!]:[]);
  return {items:selected,staleCount:unique.length-selected.length};
}
export function filterGalleryImages(items:GalleryImage[],filter:GalleryFilter,selected:readonly string[]):GalleryImage[] {
  const query=filter.query.trim().toLocaleLowerCase();
  const keys=new Set(selected);
  if(filter.selectedOnly)return items.filter(item=>keys.has(galleryImageKey(item)));
  return items.filter(item=>(!filter.source||(item.source?.id??item.asset.sourceId??'')===filter.source)&&
    (!filter.page||(filter.page==='unknown'?item.asset.page==null:String(item.asset.page)===filter.page))&&
    (!filter.selectedOnly||keys.has(galleryImageKey(item)))&&
    (!query||[item.asset.filename,item.source?.filename,item.view?.label].some(v=>v?.toLocaleLowerCase().includes(query))));
}

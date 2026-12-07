import {api, ApiError, type BinaryDownload} from './api.ts';
import type {Asset, CanvasImageView, DownloadItem, DownloadRequest} from './generated/contracts';
import type {GalleryImage} from './image-gallery.ts';
import {t as tr} from './i18n.ts';

export function canvasDownloadItems(images: readonly CanvasImageView[]): DownloadItem[] {
  return images.map(image=>({assetId:image.current.assetId,
    ...(image.current.assetVersion===undefined?{}:{version:image.current.assetVersion}),contentId:image.id}));
}
export function galleryDownloadItems(items: readonly GalleryImage[]): DownloadItem[] {
  return items.map(item=>item.view ? canvasDownloadItems([item.view])[0] : {
    assetId:item.asset.id,...(item.asset.version===undefined?{}:{version:item.asset.version}),
  });
}
export function saveDownload(file: BinaryDownload): void {
  const url=URL.createObjectURL(file.blob);
  const anchor=document.createElement('a');
  anchor.href=url;anchor.download=file.filename;
  try { document.body.append(anchor);anchor.click(); }
  finally { anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000); }
}
export interface DownloadState {busy:boolean;error:string}
/** Each session belongs to one project/view; disposal also guards responses that ignore abort. */
export class DownloadSession {
  private active?: AbortController;
  private disposed=false;
  private taskId:string;
  private publish:(state:DownloadState)=>void;
  private save:(file:BinaryDownload)=>void;
  private isCurrent:()=>boolean;
  constructor(taskId:string,publish:(state:DownloadState)=>void,
    save:(file:BinaryDownload)=>void=saveDownload,isCurrent:()=>boolean=()=>true) {
    this.taskId=taskId;this.publish=publish;this.save=save;this.isCurrent=isCurrent;
  }
  zip(input: DownloadRequest): Promise<void> {
    return this.perform(signal=>api.downloadResults(this.taskId,input,signal));
  }
  single(asset: Pick<Asset,'id'|'filename'>): Promise<void> {
    return this.perform(signal=>api.downloadAsset(asset,signal));
  }
  dispose():void {this.disposed=true;this.active?.abort();}
  private async perform(request:(signal:AbortSignal)=>Promise<BinaryDownload>):Promise<void> {
    if(this.disposed||this.active||!this.isCurrent())return;
    const controller=new AbortController();this.active=controller;
    this.publish({busy:true,error:''});
    let error='';
    try {
      const file=await request(controller.signal);
      if(!this.disposed&&!controller.signal.aborted&&this.isCurrent())this.save(file);
    } catch(cause) {
      if(!controller.signal.aborted)error=cause instanceof ApiError?cause.message:tr('下载失败，请稍后重试。');
    } finally {
      this.active=undefined;
      if(!this.disposed&&this.isCurrent())this.publish({busy:false,error});
    }
  }
}

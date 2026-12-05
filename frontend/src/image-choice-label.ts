import type {Asset,CanvasImageView} from './generated/contracts';
import {t as tr} from './i18n.ts';
export function assetChoiceLabel(asset:Asset,assets:Asset[]):string {
 const source=asset.sourceId?assets.find(a=>a.id===asset.sourceId):undefined;
 return (source?.filename??asset.filename)+(asset.page!=null?' · '+tr('第 {page} 页',{page:asset.page}):'');
}
export function imageChoiceLabel(view:CanvasImageView,assets:Asset[]):string {
 const asset=assets.find(a=>a.id===view.current.assetId);
 return (asset?assetChoiceLabel(asset,assets):view.label)+' · V'+view.current.version;
}

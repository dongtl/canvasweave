import {useState} from 'react';
import {ImageOff} from 'lucide-react';
import type {Asset} from './generated/contracts';
import {fileUrl} from './api';
import {t as tr} from './i18n';

/** Mount with an asset/version key so a newly selected version can load independently. */
export function ImageThumbnail({asset,alt,unavailable=false,onError}:{asset:Asset;alt?:string;unavailable?:boolean;onError?():void}) {
  const [failed,setFailed]=useState(false);
  return unavailable||failed?<span className="image-thumbnail-unavailable"><ImageOff size={26}/><span>{tr('图片暂不可用')}</span></span>:
    <img src={fileUrl(asset)} alt={alt??asset.filename} loading="lazy" decoding="async" onError={()=>{setFailed(true);onError?.();}}/>;
}

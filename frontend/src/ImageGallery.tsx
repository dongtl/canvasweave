import {useEffect,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent} from 'react';
import {ArrowLeft,Check,ChevronLeft,ChevronRight,Download,Images,Search} from 'lucide-react';
import {Modal} from './dialogs';
import {ImageThumbnail} from './ImageThumbnail';
import {useLocale} from './i18n-react';
import {t as tr} from './i18n';
import {useDownloads} from './useDownloads';
import {galleryDownloadItems} from './downloads';
import {GALLERY_BATCH_SIZE,GALLERY_CHAT_LIMIT,filterGalleryImages,galleryImageKey,gallerySelection,type GalleryImage,type GalleryState} from './image-gallery';
import './ImageGallery.css';

interface Props {
  taskId:string;
  active?:boolean;
  title:string;items:GalleryImage[];initial:GalleryState;initialAssetId?:string;busy:boolean;
  remember(state:GalleryState):void;close():void;use(items:GalleryImage[],mode:'chat'|'operation'):void;
}
const pageLabel=(item:GalleryImage)=>item.asset.page!=null?tr('第 {page} 页',{page:item.asset.page}):
  tr(item.source&&!item.source.mimeType.startsWith('image/')?'未标页码':'图片素材');
const sourceLabel=(item:GalleryImage)=>item.source?.filename??tr(item.asset.kind==='source'?'上传图片':'当前节点结果');

export function ImageGallery(p:Props) {
  useLocale();
  const downloads=useDownloads(p.active===false?undefined:p.taskId);
  const [state,setState]=useState(p.initial),[activeKey,setActiveKey]=useState(()=>{const item=p.initialAssetId&&p.items.find(i=>i.asset.id===p.initialAssetId);return item?galleryImageKey(item):undefined;});
  const [broken,setBroken]=useState<Set<string>>(()=>new Set()),[error,setError]=useState('');
  const scroll=useRef(p.initial.scrollTop),body=useRef<HTMLDivElement>(null),stateRef=useRef(state),rememberRef=useRef(p.remember);
  const previewBack=useRef<HTMLButtonElement>(null),lastPreview=useRef(0),revealPreview=useRef(false);
  stateRef.current=state;rememberRef.current=p.remember;
  useEffect(()=>{rememberRef.current({...state,scrollTop:scroll.current});},[state]);
  const items=useMemo(()=>p.items.map(i=>broken.has(galleryImageKey(i))?{...i,available:false}:i),[p.items,broken]);
  const filtered=useMemo(()=>filterGalleryImages(items,state,state.selected),[items,state]);
  const selection=useMemo(()=>gallerySelection(items,state.selected),[items,state.selected]);
  const active=items.find(i=>galleryImageKey(i)===activeKey),position=filtered.findIndex(i=>galleryImageKey(i)===activeKey);
  const sourceOptions=[...new Map(items.filter(i=>i.source||i.asset.sourceId).map(i=>[i.source?.id??i.asset.sourceId!,i.source?.filename??i.asset.sourceId!])).entries()];
  const sourceItems=items.filter(i=>!state.source||(i.source?.id??i.asset.sourceId)===state.source);
  const pages=[...new Set(sourceItems.flatMap(i=>i.asset.page!=null?[i.asset.page]:[]))].sort((a,b)=>a-b);
  const unknownPage=sourceItems.some(i=>i.asset.page==null);
  const outdatedSource=!!state.source&&!sourceOptions.some(([id])=>id===state.source);
  const outdatedPage=!!state.page&&(state.page==='unknown'?!unknownPage:!pages.includes(Number(state.page)));
  useLayoutEffect(()=>{
    if(activeKey){previewBack.current?.focus({preventScroll:true});return;}
    if(body.current){
      body.current.scrollTop=scroll.current;
      const thumbnail=body.current.querySelector<HTMLButtonElement>(`[data-gallery-index="${lastPreview.current}"] .gallery-thumbnail`);
      thumbnail?.focus({preventScroll:true});
      if(revealPreview.current&&thumbnail){thumbnail.scrollIntoView({block:'nearest'});scroll.current=body.current.scrollTop;revealPreview.current=false;}
    }
  },[activeKey]);
  useEffect(()=>{if(activeKey&&!active){setActiveKey(undefined);setError(tr('图片列表已更新，请重新选择要查看的图片。'));}},[activeKey,active]);
  function remember(){p.remember({...stateRef.current,scrollTop:scroll.current});}
  function close(){remember();p.close();}
  function back(){setActiveKey(undefined);}
  function filter(change:Partial<GalleryState>){scroll.current=0;if(body.current)body.current.scrollTop=0;setState(old=>({...old,...change,loaded:GALLERY_BATCH_SIZE,scrollTop:0}));}
  function toggle(item:GalleryImage){if(!item.available)return;const key=galleryImageKey(item);setError('');setState(old=>({...old,selected:old.selected.includes(key)?old.selected.filter(i=>i!==key):[...old.selected,key]}));}
  function preview(item:GalleryImage){
    lastPreview.current=items.indexOf(item)+1;
    const needed=Math.ceil((filtered.indexOf(item)+1)/GALLERY_BATCH_SIZE)*GALLERY_BATCH_SIZE;
    if(needed>state.loaded){revealPreview.current=true;setState(old=>({...old,loaded:Math.max(old.loaded,needed)}));}
    setError('');setActiveKey(galleryImageKey(item));
  }
  function move(delta:number){const next=filtered[position+delta];if(next)preview(next);}
  function keyboard(event:KeyboardEvent){
    if(!activeKey||event.target instanceof HTMLInputElement||event.target instanceof HTMLSelectElement||event.target instanceof HTMLTextAreaElement)return;
    if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();event.stopPropagation();move(event.key==='ArrowLeft'?-1:1);}
  }
  function use(mode:'chat'|'operation'){
    if(selection.staleCount||!selection.items.length||(mode==='chat'&&state.selected.length>GALLERY_CHAT_LIMIT))return;
    try{remember();p.use(selection.items,mode);}catch(e){setError((e as Error).message);}
  }
  const canOperate=selection.items.every(i=>i.view);
  const canQuote=canOperate||selection.items.length===1;
  const chatLimit=state.selected.length>GALLERY_CHAT_LIMIT;
  return <Modal title={tr('全部图片 · {name}',{name:p.title})} close={close} onEscape={activeKey?back:close} className="image-gallery">
    <div className="image-gallery-shell" onKeyDown={keyboard}>
      {active?<>
        <div className="gallery-preview-nav"><button ref={previewBack} onClick={back}><ArrowLeft size={15}/>{tr('返回全部图片')}</button><span>{position>=0?`${position+1} / ${filtered.length}`:tr('当前图片')}</span><div><button aria-label={tr('上一张图片')} disabled={position<=0} onClick={()=>move(-1)}><ChevronLeft size={18}/></button><button aria-label={tr('下一张图片')} disabled={position<0||position>=filtered.length-1} onClick={()=>move(1)}><ChevronRight size={18}/></button></div></div>
        <div className="gallery-preview">
          <div className="gallery-preview-image"><ImageThumbnail key={galleryImageKey(active)} asset={active.asset} unavailable={!active.available} onError={()=>setBroken(old=>new Set(old).add(galleryImageKey(active)))}/></div>
          <aside><strong>{active.asset.filename}</strong><dl><dt>{tr('来源文件')}</dt><dd>{sourceLabel(active)}</dd><dt>{tr('页码')}</dt><dd>{pageLabel(active)}</dd><dt>{tr('素材顺序')}</dt><dd>{tr('第 {index} 张图片',{index:items.indexOf(active)+1})}</dd>{active.view&&<><dt>{tr('画布版本')}</dt><dd>V{active.view.current.version}</dd></>}</dl>
            <label className="gallery-preview-select"><input type="checkbox" checked={state.selected.includes(galleryImageKey(active))} disabled={!active.available} onChange={()=>toggle(active)}/>{tr('选择这张图片')}</label>
            <button data-download="gallery-current" disabled={downloads.busy||!active.available} onClick={()=>void downloads.single(active.asset)}><Download size={15}/>{tr('下载当前图片')}</button>
            <p>{tr('左右方向键切换，Esc 返回图片列表。')}</p></aside>
        </div>
      </>:<>
        <div className="gallery-description"><span><Images size={16}/>{tr('共 {count} 张图片',{count:items.length})}</span><span>{tr('按原始顺序展示，勾选后可引用或继续创作。')}</span></div>
        <div className="gallery-filters">
          <label className="gallery-search"><Search size={16}/><input autoFocus disabled={state.selectedOnly} aria-label={tr('搜索图片或文件名')} placeholder={tr('搜索图片或文件名')} value={state.query} onChange={e=>filter({query:e.target.value})}/></label>
          <select disabled={state.selectedOnly} aria-label={tr('来源文件筛选')} value={state.source} onChange={e=>filter({source:e.target.value,page:''})}><option value="">{tr('所有来源')}</option>{outdatedSource&&<option value={state.source}>{tr('来源已移除')}</option>}{sourceOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select>
          <select disabled={state.selectedOnly} aria-label={tr('页码筛选')} value={state.page} onChange={e=>filter({page:e.target.value})}><option value="">{tr('所有页码')}</option>{outdatedPage&&<option value={state.page}>{tr('页码已移除')}</option>}{pages.map(page=><option key={page} value={String(page)}>{tr('第 {page} 页',{page})}</option>)}{unknownPage&&<option value="unknown">{tr('未标页码')}</option>}</select>
          <button aria-pressed={state.selectedOnly} onClick={()=>filter({selectedOnly:!state.selectedOnly})}>{state.selectedOnly&&<Check size={14}/>} {tr('仅看已选')} ({state.selected.length})</button>
          {(state.source||state.page||state.query||state.selectedOnly)&&<button onClick={()=>filter({source:'',page:'',query:'',selectedOnly:false})}>{tr('重置筛选')}</button>}
          {state.selectedOnly&&<small className="gallery-filter-note">{tr('正在查看全部已选图片，其他筛选暂不应用。')}</small>}
        </div>
        <div className="gallery-scroll" ref={body} onScroll={e=>{scroll.current=e.currentTarget.scrollTop;}}>
          {!filtered.length?<div className="gallery-empty"><Images size={34}/><h3>{tr(items.length?'没有符合筛选的图片':'这里还没有图片')}</h3><p>{tr(items.length?'试试调整筛选，或取消仅看已选。':'节点产出图片后，可以在这里查看。')}</p></div>:
            <div className="image-gallery-grid" role="list" aria-label={tr('图片列表')}>
              {filtered.slice(0,state.loaded).map(item=>{const key=galleryImageKey(item),index=items.indexOf(item)+1,chosen=state.selected.includes(key);return <article role="listitem" className={chosen?'selected':''} key={key} data-gallery-index={index}>
                <button className="gallery-thumbnail" aria-label={tr('预览第 {index} 张图片',{index})} onClick={()=>preview(item)}><ImageThumbnail asset={item.asset} unavailable={!item.available} onError={()=>setBroken(old=>new Set(old).add(key))}/></button>
                <label className="gallery-check"><input type="checkbox" aria-label={tr('选择第 {index} 张图片：{name}',{index,name:item.asset.filename})} checked={chosen} disabled={!item.available} onChange={()=>toggle(item)}/><span className="sr-only">{tr('选择图片')}</span></label>
                <button className="gallery-download" data-download="gallery-image" disabled={downloads.busy||!item.available} aria-label={tr('下载图片：{name}',{name:item.asset.filename})} title={tr('下载当前图片')} onClick={()=>void downloads.single(item.asset)}><Download size={16}/></button>
                <div className="gallery-caption"><strong title={item.asset.filename}>{index}. {item.asset.filename}</strong><span title={sourceLabel(item)}>{sourceLabel(item)}</span><small>{pageLabel(item)}{item.view?` · V${item.view.current.version}`:''}</small></div>
              </article>;})}
            </div>}
          {filtered.length>0&&<div className="gallery-load"><span>{tr('已显示 {shown} / {total} 张',{shown:Math.min(state.loaded,filtered.length),total:filtered.length})}</span>{state.loaded<filtered.length&&<button onClick={()=>setState(old=>({...old,loaded:old.loaded+GALLERY_BATCH_SIZE}))}>{tr('加载更多图片')}</button>}</div>}
        </div>
      </>}
      {selection.staleCount>0&&<div className="gallery-warning" role="alert">{tr('{count} 项选择已失效或图片不可用，请确认后继续。',{count:selection.staleCount})}<button onClick={()=>setState(old=>({...old,selected:selection.items.map(galleryImageKey)}))}>{tr('移除失效选择')}</button></div>}
      {error&&<p className="gallery-error" role="alert">{error}</p>}
      {downloads.error&&<p className="gallery-error" role="alert">{tr(downloads.error)}</p>}
      {downloads.busy&&<p className="gallery-download-status" role="status">{tr('正在准备下载…')}</p>}
      {chatLimit&&<p className="gallery-warning" role="status">{tr('对话最多引用 {limit} 张图片，请减少选择后再引用。',{limit:GALLERY_CHAT_LIMIT})}</p>}
      {!canOperate&&selection.items.length>0&&<p className="gallery-error">{tr('这些旧版结果尚未关联画布位置，可逐张引用到对话。')}</p>}
      <footer className="gallery-footer"><div><strong>{tr('已选择 {count} 张图片',{count:state.selected.length})}</strong>{state.selected.length>0&&<button onClick={()=>setState(old=>({...old,selected:[]}))}>{tr('清空选择')}</button>}</div><div><button data-download="gallery-selected" disabled={downloads.busy||!selection.items.length||!!selection.staleCount} onClick={()=>void downloads.zip({scope:'selected',items:galleryDownloadItems(selection.items)})}><Download size={15}/>{tr('下载所选 ({count})',{count:state.selected.length})}</button><button disabled={p.busy||!selection.items.length||!!selection.staleCount||!canQuote||chatLimit} onClick={()=>use('chat')}>{tr('引用到对话')}</button><button className="primary" disabled={p.busy||!selection.items.length||!!selection.staleCount||!canOperate} onClick={()=>use('operation')}>{tr('用于下一步')}<ChevronRight size={15}/></button></div></footer>
    </div>
  </Modal>;
}

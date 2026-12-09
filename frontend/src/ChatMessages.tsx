import {forwardRef,useImperativeHandle,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {ArrowDown} from 'lucide-react';
import {t as tr} from './i18n';
import {useLocale} from './i18n-react';
import {createChatScroll} from './chat-scroll';

export interface ChatMessagesHandle {pauseFollowing():void;}
const editing=(target:EventTarget|null)=>target instanceof Element&&!!target.closest('input,textarea,select,[contenteditable="true"]');

export const ChatMessages=forwardRef<ChatMessagesHandle,{visible:boolean;children:ReactNode}>(function ChatMessages({visible,children},ref){
  useLocale();
  const viewport=useRef<HTMLDivElement>(null),content=useRef<HTMLDivElement>(null);
  const controller=useRef<ReturnType<typeof createChatScroll>>();
  const [following,setFollowing]=useState(true);
  useImperativeHandle(ref,()=>({pauseFollowing:()=>controller.current?.pause()}),[]);
  useLayoutEffect(()=>{
    const view=viewport.current,body=content.current;
    if(!view||!body)return;
    const control=createChatScroll(view,setFollowing,{
      requestFrame:callback=>requestAnimationFrame(callback),cancelFrame:id=>cancelAnimationFrame(id),
    });
    controller.current=control;
    const refresh=()=>control.refresh();
    const observer=typeof ResizeObserver==='undefined'?undefined:new ResizeObserver(refresh);
    observer?.observe(view);observer?.observe(body);
    body.addEventListener('load',refresh,true);
    control.refresh();
    return()=>{observer?.disconnect();body.removeEventListener('load',refresh,true);control.dispose();controller.current=undefined;};
  },[]);
  useLayoutEffect(()=>{controller.current?.setVisible(visible);},[visible]);
  useLayoutEffect(()=>{controller.current?.refresh();});
  return <div className="messages-region">
    <div className="messages" ref={viewport} role="region" aria-label={tr('对话消息')} tabIndex={0}
      onScroll={()=>controller.current?.handleScroll()}
      onWheel={event=>{if(!editing(event.target))controller.current?.handleWheel(event.deltaY);}}
      onKeyDown={event=>{if(!event.defaultPrevented)controller.current?.handleKeyDown(event.key,event.shiftKey,
        editing(event.target)||event.target instanceof Element&&!!event.target.closest('button,a'));}}
      onTouchStart={event=>{if(event.touches.length===1&&!editing(event.target))controller.current?.handleTouchStart(event.touches[0].clientY);}}
      onTouchMove={event=>{if(event.touches.length===1&&!editing(event.target))controller.current?.handleTouchMove(event.touches[0].clientY);}}>
      <div className="messages-content" ref={content}>{children}</div>
    </div>
    {!following&&<button type="button" className="chat-back-to-latest" onClick={()=>{
      controller.current?.resume();viewport.current?.focus({preventScroll:true});
    }}><ArrowDown size={14} aria-hidden="true"/>{tr('回到最新')}</button>}
  </div>;
});

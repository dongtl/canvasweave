import {useLayoutEffect,useMemo,useRef,useState} from 'react';
import {DownloadSession,type DownloadState} from './downloads';
import type {Asset, DownloadRequest} from './generated/contracts';

export interface Downloads extends DownloadState {
  zip(input:DownloadRequest):Promise<void>;
  single(asset:Pick<Asset,'id'|'filename'>):Promise<void>;
}
export function useDownloads(taskId:string|undefined):Downloads {
  const [state,setState]=useState<DownloadState&{context?:symbol}>({busy:false,error:''});
  const current=useRef<DownloadSession>();
  const context=useMemo(()=>Symbol(taskId),[taskId]),activeContext=useRef(context);
  // Invalidate an old project's response immediately, including before effect cleanup.
  activeContext.current=context;
  useLayoutEffect(()=>{
    const session=new DownloadSession(taskId??'',value=>setState({...value,context}),undefined,()=>activeContext.current===context);
    current.current=session;
    return ()=>{session.dispose();if(current.current===session)current.current=undefined;};
  },[context,taskId]);
  return {busy:state.context===context&&state.busy,error:state.context===context?state.error:'',
    zip:input=>taskId&&activeContext.current===context&&current.current?current.current.zip(input):Promise.resolve(),
    single:asset=>taskId&&activeContext.current===context&&current.current?current.current.single(asset):Promise.resolve()};
}

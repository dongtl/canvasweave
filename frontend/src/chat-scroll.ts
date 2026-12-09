export type ChatScrollViewport = {scrollTop:number;scrollHeight:number;clientHeight:number};
export type ChatScrollScheduler = {requestFrame:(callback:FrameRequestCallback)=>number;cancelFrame:(id:number)=>void};

export function createChatScroll(viewport:ChatScrollViewport,changed:(following:boolean)=>void,scheduler:ChatScrollScheduler) {
  let following=true,visible=true,disposed=false,lastTop=viewport.scrollTop;
  let frame:number|undefined,touchY:number|undefined,restorePosition=false;
  function cancel() {
    if(frame!==undefined)scheduler.cancelFrame(frame);
    frame=undefined;
  }
  function setFollowing(value:boolean) {
    if(disposed||following===value)return;
    following=value;
    if(!value)cancel();
    changed(value);
  }
  function schedule(restore=false) {
    if(disposed||!visible)return;
    restorePosition ||= restore;
    if(frame!==undefined)return;
    frame=scheduler.requestFrame(()=>{
      frame=undefined;
      if(disposed||!visible||viewport.clientHeight<=0)return;
      if(following)viewport.scrollTop=viewport.scrollHeight;
      else if(restorePosition)viewport.scrollTop=lastTop;
      restorePosition=false;
      lastTop=viewport.scrollTop;
    });
  }
  function pause(){
    if(disposed)return;
    cancel();restorePosition=false;setFollowing(false);
  }
  return {
    refresh(){if(following)schedule();},
    pause,
    resume(){if(disposed)return;setFollowing(true);schedule();},
    handleScroll(){
      if(disposed||!visible||viewport.clientHeight<=0||restorePosition)return;
      const top=viewport.scrollTop;
      // Growing content can move the bottom away while scrollTop stays fixed.
      // Only an actual upward movement (or explicit input) pauses following.
      if(viewport.scrollHeight-viewport.clientHeight-top<=2)setFollowing(true);
      else if(top<lastTop-1)setFollowing(false);
      lastTop=top;
    },
    handleWheel(deltaY:number){
      if(visible&&viewport.scrollHeight>viewport.clientHeight&&deltaY<0)pause();
    },
    handleKeyDown(key:string,shift:boolean,interactive:boolean){
      if(!interactive&&(key==='ArrowUp'||key==='PageUp'||key==='Home'||key===' '&&shift))pause();
    },
    handleTouchStart(y:number){touchY=y;},
    handleTouchMove(y:number){
      if(touchY!==undefined&&y-touchY>3&&viewport.scrollHeight>viewport.clientHeight)pause();
      touchY=y;
    },
    setVisible(value:boolean){
      if(disposed||visible===value)return;
      visible=value;
      if(value)schedule(true);
      else cancel();
    },
    dispose(){disposed=true;cancel();},
    isFollowing:()=>following,
  };
}

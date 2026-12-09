import assert from 'node:assert/strict';
import test from 'node:test';
import {createChatScroll} from '../src/chat-scroll.ts';

function fixture() {
  let top=0, next=0;
  const frames=new Map<number,FrameRequestCallback>();
  const states:boolean[]=[];
  const view={scrollHeight:1000,clientHeight:300,
    get scrollTop(){return top;},
    set scrollTop(value:number){top=Math.max(0,Math.min(value,this.scrollHeight-this.clientHeight));}};
  const control=createChatScroll(view,value=>states.push(value),{
    requestFrame:callback=>{const id=++next;frames.set(id,callback);return id;},
    cancelFrame:id=>{frames.delete(id);},
  });
  const flush=()=>{const pending=[...frames.values()];frames.clear();for(const frame of pending)frame(0);};
  return {view,control,flush,states};
}

test('initial history and growing content stay at the latest item',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();assert.equal(view.scrollTop,700);
  view.scrollHeight=1400;control.refresh();flush();assert.equal(view.scrollTop,1100);
});

test('content growth at an unchanged scroll position is not a user scroll-up',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();
  view.scrollHeight=1500;control.handleScroll();control.refresh();flush();
  assert.equal(view.scrollTop,1200);
  assert.equal(control.isFollowing(),true);
});

test('wheel-up cancels a pending follow and leaves history readable during streaming',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();
  view.scrollHeight=1400;control.refresh();
  control.handleWheel(-100);view.scrollTop=500;control.handleScroll();flush();
  view.scrollHeight=1800;control.refresh();flush();
  assert.equal(view.scrollTop,500);
  assert.equal(control.isFollowing(),false);
});

test('scrollbar movement pauses following and returning to the bottom resumes it',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();view.scrollTop=220;control.handleScroll();
  view.scrollHeight=1500;control.refresh();flush();assert.equal(view.scrollTop,220);
  view.scrollTop=1200;control.handleScroll();
  view.scrollHeight=1900;control.refresh();flush();assert.equal(view.scrollTop,1600);
});

test('back-to-latest resumes immediately and continues to follow later growth',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();control.pause();view.scrollTop=100;control.handleScroll();
  control.resume();flush();assert.equal(view.scrollTop,700);
  view.scrollHeight=1300;control.refresh();flush();assert.equal(view.scrollTop,1000);
});

test('keyboard history navigation pauses, while editing keys do not',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();control.handleKeyDown('ArrowUp',false,true);
  view.scrollHeight=1200;control.refresh();flush();assert.equal(view.scrollTop,900);
  control.handleKeyDown('PageUp',false,false);view.scrollTop=400;control.handleScroll();
  view.scrollHeight=1600;control.refresh();flush();assert.equal(view.scrollTop,400);
});

test('touch movement pauses reading without making a tap stop following',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();control.handleTouchStart(100);control.handleTouchMove(101);
  view.scrollHeight=1300;control.refresh();flush();assert.equal(view.scrollTop,1000);
  control.handleTouchStart(100);control.handleTouchMove(130);view.scrollTop=800;control.handleScroll();
  view.scrollHeight=1600;control.refresh();flush();assert.equal(view.scrollTop,800);
});

test('hidden panels preserve paused history and following panels catch up when reopened',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();control.pause();view.scrollTop=250;control.handleScroll();
  control.setVisible(false);view.clientHeight=0;view.scrollTop=0;control.handleScroll();
  view.scrollHeight=1500;control.refresh();flush();
  view.clientHeight=300;control.setVisible(true);flush();assert.equal(view.scrollTop,250);
  control.resume();flush();control.setVisible(false);view.clientHeight=0;
  view.scrollHeight=2000;control.refresh();flush();view.clientHeight=300;control.setVisible(true);flush();
  assert.equal(view.scrollTop,1700);
});

test('explicit historical summary navigation remains paused during further updates',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();control.pause();view.scrollTop=120;control.handleScroll();
  view.scrollHeight=1400;control.refresh();flush();assert.equal(view.scrollTop,120);
});

test('showing a hidden panel cannot mistake its native scroll reset for user navigation',()=>{
  for(const paused of [true,false]) {
    const {view,control,flush}=fixture();
    control.refresh();flush();
    if(paused){control.pause();view.scrollTop=250;control.handleScroll();}
    control.setVisible(false);view.clientHeight=0;view.scrollTop=0;
    view.clientHeight=300;control.setVisible(true);control.handleScroll();flush();
    assert.equal(view.scrollTop,paused?250:700);
    assert.equal(control.isFollowing(),!paused);
  }
});

test('viewport growth clamping the native bottom does not turn following off',()=>{
  const {view,control,flush}=fixture();
  control.refresh();flush();
  view.clientHeight=500;view.scrollTop=500;control.handleScroll();
  assert.equal(control.isFollowing(),true);
  view.scrollHeight=1400;control.refresh();flush();assert.equal(view.scrollTop,900);
});

test('disposing prevents delayed frames from moving a different project view',()=>{
  const {view,control,flush,states}=fixture();
  control.refresh();control.dispose();flush();control.resume();control.handleScroll();flush();
  assert.equal(view.scrollTop,0);assert.deepEqual(states,[]);
});

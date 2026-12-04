import test from 'node:test';
import assert from 'node:assert/strict';
import {activityLocation,activityUrl,createActivityRequestGuard} from '../src/activity-navigation.ts';

test('详情、页签、成果版本可刷新恢复，并保留其他参数和 hash',()=>{
  const url=activityUrl('http://localhost/?task=p&debug=1#anchor',{id:'goal:g',tab:'issues',assetId:'a',version:'2'});
  assert.deepEqual(activityLocation(url),{id:'goal:g',tab:'issues',assetId:'a',version:'2'});
  assert.equal(new URL(url).searchParams.get('debug'),'1');assert.equal(new URL(url).hash,'#anchor');
  assert.equal(new URL(url).searchParams.get('view'),'activities');
  const list=activityUrl(url,{tab:'results'});assert.equal(activityLocation(list).id,undefined);assert.equal(new URL(list).searchParams.has('asset'),false);
});
test('未知页签回到结果页，不把空值当作任务',()=>{
  assert.deepEqual(activityLocation('http://localhost/?activity=&tab=garbage'),{tab:'results'});
});
test('切走后再回到同一任务，旧异步请求仍失效',()=>{
  const guard=createActivityRequestGuard();const first=guard.begin();
  guard.cancel();const another=guard.begin();const reopened=guard.begin();
  assert.equal(guard.current(first),false);assert.equal(guard.current(another),false);assert.equal(guard.current(reopened),true);
});

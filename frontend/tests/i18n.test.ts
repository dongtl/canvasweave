import test from 'node:test';
import assert from 'node:assert/strict';
import * as i18n from '../src/i18n.ts';

test('saved language wins; first use supports Chinese variants and an English fallback',()=>{
  assert.equal(i18n.resolveLocale('en',['zh-CN']),'en');
  assert.equal(i18n.resolveLocale(null,['zh-TW']),'zh-CN');
  assert.equal(i18n.resolveLocale('invalid',['en-US']),'en');
  assert.equal(i18n.resolveLocale(null,['fr-FR']),'en');
});
test('system labels change while interpolated user content stays opaque',()=>{
  i18n.setLocale('en',{persist:false});
  assert.equal(i18n.t('项目'),'Projects');
  assert.equal(i18n.t('正在打开「{name}」',{name:'项目'}),'Opening “项目”');
  i18n.setLocale('zh-CN',{persist:false});assert.equal(i18n.t('项目'),'项目');
});
test('locale subscribers update without a reload, and failing storage does not block switching',()=>{
  let calls=0;const stop=i18n.subscribeLocale(()=>calls++);
  i18n.setLocale('en',{storage:{setItem(){throw Error('unavailable')}}});
  assert.equal(i18n.getLocale(),'en');assert.equal(calls,1);stop();
  i18n.setLocale('zh-CN',{persist:false});assert.equal(calls,1);
});
test('lazy system dictionaries update without changing their keys',()=>{
  const labels=i18n.localizedRecord({project:'项目'});
  i18n.setLocale('en',{persist:false});assert.equal(labels.project,'Projects');
  i18n.setLocale('zh-CN',{persist:false});assert.equal(labels.project,'项目');assert.deepEqual(Object.keys(labels),['project']);
});
test('cached system notices translate both ways without translating their opaque values',()=>{
  const key='工作流「{value0}」已保存，可在资源库中加载。';
  const name='项目 [portrait] $5 / 素材';
  const chinese=i18n.translateAt(key,'zh-CN',{value0:name});
  const english=i18n.translateAt(key,'en',{value0:name});
  assert.equal(i18n.translateSystemText(chinese,'en'),english);
  assert.equal(i18n.translateSystemText(english,'zh-CN'),chinese);
  assert.equal(i18n.translateSystemText('Unrecognized external detail','en'),'Unrecognized external detail');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {translateAt} from '../src/i18n.ts';
test('download controls and progress explain current results in both languages',()=>{
  for(const [zh,en] of [
    ['下载全部成果','Download all results'],['下载全部成果 ({count})','Download all results (3)'],
    ['下载当前图片','Download current image'],['下载所选 ({count})','Download selected (3)'],
    ['下载图片：{name}','Download image: 作品.png'],['正在准备下载…','Preparing download…'],
    ['下载失败，请稍后重试。','Download failed. Please try again.'],
  ]){assert.equal(translateAt(zh,'en',{count:3,name:'作品.png'}),en);assert.equal(translateAt(zh,'zh-CN',{count:3,name:'作品.png'}),zh.replace('{count}','3').replace('{name}','作品.png'));}
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {activityMessageScope,reviewActivityRequest} from '../src/activity-actions.ts';

test('旧问题草稿固定 Goal 与具体问题身份，不随当前问题变化',()=>{
  assert.deepEqual(activityMessageScope({goalId:'goal',continued:false,questionId:'q1'}),{expectedGoalId:'goal',replyTo:'q1'});
  assert.deepEqual(activityMessageScope({goalId:'history',continued:true}),{continuedFromGoalId:'history'});
});
test('复查请求明确固定范围、版本和模式，查看本身不产生请求',()=>{
  const activity={goalId:'goal',canContinue:true,canStop:false,review:{available:true,scopeHash:'hash',outputs:[{assetId:'image',version:2,filename:'image.png'}]}} as any;
  const request=reviewActivityRequest(activity,'missing_only');
  assert.equal(request.reviewRequest.scopeHash,'hash');assert.equal(request.reviewRequest.mode,'missing_only');
  assert.deepEqual(request.contextRefs,[{assetId:'image',version:2}]);assert.equal(request.continuedFromGoalId,'goal');
  activity.review.available=false;assert.throws(()=>reviewActivityRequest(activity,'full'));
});

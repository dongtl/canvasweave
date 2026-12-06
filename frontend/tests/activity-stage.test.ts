import test from 'node:test';import assert from 'node:assert/strict';
const stage=await import('../src/activity-stage.ts').catch(()=>({}));const i18n=await import('../src/i18n.ts');
test('system stage names translate in goals and legacy records while authored plan titles retain their text',()=>{
 assert.equal(typeof stage.activityStageTitle,'function');i18n.setLocale('en',{persist:false});
 assert.equal(stage.activityStageTitle({title:'理解与沟通',titleSource:'system'}),i18n.t('理解与沟通'));
 assert.notEqual(stage.activityStageTitle({title:'理解与沟通',titleSource:'system'}),'理解与沟通');
 assert.equal(stage.activityStageTitle({title:'理解与沟通',titleSource:'plan'}),'理解与沟通');
 assert.equal(stage.activityStageTitle({title:'运行工作流',titleSource:'system'}),'Run workflow');
 assert.equal(stage.activityStageTitle({title:'运行工作流',titleSource:'plan'}),'运行工作流');
 assert.equal(stage.activityStageTitle({title:'用户自定流程'}),'用户自定流程');
 assert.equal(stage.activityStageTitle({title:'执行画布'},true),i18n.t('执行画布'));
 i18n.setLocale('zh-CN',{persist:false});assert.equal(stage.activityStageTitle({title:'理解与沟通',titleSource:'system'}),'理解与沟通');
});

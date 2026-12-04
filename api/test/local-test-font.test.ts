import test from 'node:test';
import assert from 'node:assert/strict';
import {fontEnvironment} from './integration/font-config.mjs';

test('local service tests retain an explicitly configured Chinese font on every platform',()=>{
  for(const platform of ['darwin','linux','win32'])assert.deepEqual(fontEnvironment({AGENT_FONT_PATH:'/fonts/custom-cjk.otf'},platform),{AGENT_FONT_PATH:'/fonts/custom-cjk.otf'});
});
test('local tests do not force a Windows font path on other systems',()=>{
  assert.deepEqual(fontEnvironment({},'linux'),{});assert.deepEqual(fontEnvironment({},'darwin'),{});
});
test('Windows local tests retain their installed-system-font fallback',()=>{
  assert.equal(fontEnvironment({},'win32').AGENT_FONT_PATH,'C:/Windows/Fonts/msyh.ttc');
});

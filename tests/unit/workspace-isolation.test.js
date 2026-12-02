import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAiPlatform } from '../../src/ai/platform.js';

test('legacy environment credentials stay in the original company and cannot be consumed by a new company',()=>{
 const directory=mkdtempSync(join(tmpdir(),'crm-company-key-'));
 const original=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='fixture-legacy-company-key';
 let legacy,other;
 try{
  legacy=createAiPlatform({directory:join(directory,'original')});
  other=createAiPlatform({directory:join(directory,'new-company'),allowEnvironmentCredentials:false});
  assert.equal(legacy.provider('openai').configured,true);
  assert.equal(legacy.provider('openai').source,'environment');
  assert.equal(other.provider('openai').configured,false);
  assert.equal(other.key('openai'),null);
  assert.equal(other.listAgents().length,0);
 }finally{
  legacy?.close();other?.close();if(original===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=original;
  rmSync(directory,{recursive:true,force:true});
 }
});

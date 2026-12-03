import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {config,json} from '../tools/runtime/storage.mjs';
import {addPersonaPreset} from '../tools/runtime/workspace-registry.mjs';
import {classifySession} from '../tools/runtime/source-provenance.mjs';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'persona-bind-'));
let serial=0;
function fixture(){
  const root=path.join(base,String(++serial));fs.mkdirSync(root,{recursive:true});
  for(const [p,s] of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'original memory','_状态/适应层.md':'# 适应层\n','_状态/关系.json':'{}'})){
    const f=path.join(root,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);
  }
  initialize(root,{personaPresets:['eni-gentle'],sessionsRoot:path.join(root,'sessions')});return root;
}
test('same-persona preset migration preserves old identity bindings and business history',()=>{
  const root=fixture(),before=config(root),file=path.join(root,'_状态/运行时/state.json');
  const old=JSON.parse(fs.readFileSync(file,'utf8'));old.receipts.synthetic={reviewed:true};old.watermarks.memory.synthetic=42;
  fs.writeFileSync(file,json(old));
  assert.equal(classifySession({cwd:root,agentPreset:'jingyu'},before).kind,'foreign');
  const result=addPersonaPreset(root,'jingyu',{reason:'explicit authorized same-persona replacement'});
  const c=config(root),after=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(result.changed,true);assert.equal(c.libraryId,before.libraryId);
  assert.deepEqual(c.personaPresets,['eni-gentle','jingyu']);
  assert.equal(classifySession({cwd:root,agentPreset:'jingyu'},c).kind,'main');
  assert.equal(classifySession({cwd:root,agentPreset:'qq-chat-v2'},c).kind,'foreign');
  assert.deepEqual(after.receipts,old.receipts);assert.deepEqual(after.watermarks,old.watermarks);
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8'),'original memory');
  const prior=fs.readFileSync(file);assert.equal(addPersonaPreset(root,'jingyu',{reason:'repeat'}).changed,false);assert.deepEqual(fs.readFileSync(file),prior);
});
test('preset migration requires an explicit reason and refuses a pre-existing identity mismatch',()=>{
  const root=fixture(),file=path.join(root,'_状态/runtime-config.json'),before=fs.readFileSync(file);
  assert.throws(()=>addPersonaPreset(root,'jingyu'),/reason/);assert.deepEqual(fs.readFileSync(file),before);
  const stateFile=path.join(root,'_状态/运行时/state.json'),s=JSON.parse(fs.readFileSync(stateFile,'utf8'));s.identity.personaPresets=['other'];fs.writeFileSync(stateFile,json(s));
  assert.throws(()=>addPersonaPreset(root,'jingyu',{reason:'authorized'}),/identity mismatch/);assert.deepEqual(fs.readFileSync(file),before);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {validateGroundedVerdict} from '../tools/runtime/maintenance-output.mjs';

const draft={schema:3,events:[{memory:{anchors:{event:'群友谈了折船。',attitude:'我挺喜欢这点童心。'}}}]};
const one={path:'events[0].memory.anchors.event',reason:'草稿把群友提议写成助手承诺。'};
const check=findings=>validateGroundedVerdict({accept:false,reason:'需核对群聊事实',findings},{draft});

test('a missing location in a second finding rejects the entire response with its index',()=>{
 const findings=[one,{path:'events[1].memory.anchors.event',reason:'第二处'}],before=structuredClone({findings,draft});
 assert.throws(()=>check(findings),e=>e.code==='REVIEW_FORMAT'&&e.message.includes('findings[1].path')&&e.message.includes('events[1]'));
 assert.deepEqual({findings,draft},before);
 assert.deepEqual(check([one]).findings,[one]);
});
test('old dual-proposition output stays out of new verdicts and cannot mutate the candidate',()=>{
 const source=structuredClone(draft);
 for(const extra of [{comparison:{criterion:'meaning'}},{speakerRef:'u1.s0'},{claim:'群友谈了折船。'},{evidence:[{seq:1,quote:'折船'}]}]){
   assert.throws(()=>check([{...one,...extra}]),e=>e.code==='REVIEW_FORMAT');
 }
 assert.deepEqual(draft,source);
});

import test from 'node:test';import assert from 'node:assert/strict';import {reviewRepair} from '../tools/runtime/reconstruction-proof.mjs';
test('valid accept/reject cannot use the format repair path',()=>{for(const actual of ['accept','reject'])assert.throws(()=>reviewRepair({actual,error:'wrong against gold'}));});
test('structural contradiction uses low thinking and exact error; truncation retains thinking',()=>{assert.equal(reviewRepair({actual:'unknown',error:'global event defect lacks a required-content loss witness',parsed:{schema:6}}).mode,'low');assert.equal(reviewRepair({actual:'unknown',error:'incomplete model output'}).mode,'low');});
test('feedback cannot include oracle metadata and oversized prior output is not echoed',()=>{const r=reviewRepair({actual:'unknown',error:'invalid key',parsed:{x:'x'.repeat(15000)},gold:'SENTINEL'});assert.ok(!r.systemSuffix.includes('SENTINEL')&&!r.systemSuffix.includes('x'.repeat(100)));});

test('native adapter truncation selects one thinking repair with the same output cap',()=>{assert.equal(reviewRepair({actual:'unknown',error:'incomplete maintenance model response: {kind:length}'}).mode,'low');});

import {CANDIDATE_CONTRACT_HASH} from '../tools/runtime/reconstruction.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {guardedInput,mergeGuarded,programOnly,bindRequirements} from '../tools/runtime/reconstruction-proof.mjs';
import {globalInput} from '../tools/runtime/reconstruction-proof.mjs';import {gradeGlobal} from './proof-test-grade.mjs';
const parent='据她转述，小林没有答应负责布置，我也不愿替小林应承。';
const c={candidateContractHash:CANDIDATE_CONTRACT_HASH,parent,source:parent,candidate:parent,tier:'cold',id:'secret-case',expectedVerdict:'secret-verdict',gateLabels:{secret:'secret-gold'}};
const extraction=()=>mergeGuarded(c,programOnly(c),programOnly(c));
const bound=()=>bindRequirements(c,extraction());
function wire(){const i=globalInput(bound());return {schema:6,key:i.key,event:{basis:'same',parentRef:'p0',candidateRef:'u0',reason:'原文未变'},granularity:{basis:'adequate',parentRef:'p0',candidateRef:'u0',reason:'具体事件仍清楚'},candidateChecks:i.candidateUnits.map(u=>({unitId:u.id,sourceSupport:'supported',parentSupport:'supported',newFacts:[],restoredDetails:[]})),requiredChecks:i.requirements.map((q,n)=>({requirementId:q.id,status:'preserved',candidateRefs:['u'+n]}))};}
test('extractor cannot receive source, candidate or oracle and reviewer cannot receive oracle',()=>{
 const a=JSON.stringify(guardedInput({...c,source:'SOURCE_SENTINEL',candidate:'CANDIDATE_SENTINEL'}));assert.ok(!a.includes('SOURCE_SENTINEL')&&!a.includes('CANDIDATE_SENTINEL')&&!a.includes('secret-'));
 const b=JSON.stringify(globalInput(bound()));assert.ok(!b.includes('secret-case')&&!b.includes('secret-verdict')&&!b.includes('secret-gold'));
});
test('binding rejects parent and tier substitution and forged raw proof',()=>{for(const alt of [{...c,parent:parent+'。'},{...c,tier:'warm'}])assert.throws(()=>bindRequirements(alt,extraction()));const e=extraction();e.left.units.push({id:'p0',status:'decided',keep:'',basis:'forged'});assert.throws(()=>bindRequirements(c,e));});
test('derived requirement edits cannot replace source-validated proof',()=>{const e=extraction();e.requirements=[];e.fadeable=[{quote:parent}];assert.ok(bindRequirements(c,e).required.length>0);});
test('full valid proof passes but replay for a changed candidate fails',()=>{assert.equal(gradeGlobal(bound(),wire()).actual,'accept');assert.equal(gradeGlobal({...bound(),candidate:'我已经替小林答应。'},wire()).actual,'unknown');});
test('missing or duplicate rows cannot silently erase required content',()=>{for(const mutate of [w=>w.requiredChecks.pop(),w=>w.requiredChecks.push(w.requiredChecks[0]),w=>w.candidateChecks.pop(),w=>w.candidateChecks.push(w.candidateChecks[0])]){const w=wire();mutate(w);assert.equal(gradeGlobal(bound(),w).actual,'unknown');}});
test('uncertain meaning and invalid JSON are never accepted',()=>{const w=wire();w.requiredChecks[0]={requirementId:'r0',status:'uncertain',reason:'尚不确定'};assert.equal(gradeGlobal(bound(),w).actual,'unknown');assert.equal(gradeGlobal(bound(),'{"schema":6,').actual,'unknown');});
test('unsupported assertion cannot be accepted without a source-grounded defect',()=>{const w=wire();w.candidateChecks[0].sourceSupport='unsupported';assert.equal(gradeGlobal(bound(),w).actual,'unknown');});

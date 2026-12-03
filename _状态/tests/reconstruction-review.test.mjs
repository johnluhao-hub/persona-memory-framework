import test from 'node:test';
import assert from 'node:assert/strict';

test('only bounded evidence repair may use 9000 and prepared route must match its purpose',()=>{
 const base={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high',maxTokens:30000};
 const repair=maintenanceRoute(base,{kind:'reconstruction-evidence-review-repair-low'});assert.equal(repair.maxTokens,9000);verifyMaintenanceRoute(repair,{...repair},{kind:'reconstruction-evidence-review-repair-low'});
 assert.throws(()=>verifyMaintenanceRoute(repair,{...repair}));assert.throws(()=>verifyMaintenanceRoute(repair,{...repair,maxTokens:6000},{kind:'reconstruction-evidence-review-repair-low'}));assert.throws(()=>verifyMaintenanceRoute(repair,{...repair,maxTokens:12000},{kind:'reconstruction-evidence-review-repair-low'}));
 for(const kind of ['reconstruction-generation','reconstruction-essential-left','reconstruction-essential-right','reconstruction-evidence-review','review','draft']){const route=maintenanceRoute(base,{kind});assert.equal(route.maxTokens,6000);verifyMaintenanceRoute(route,{...route},{kind});assert.throws(()=>verifyMaintenanceRoute({...route,maxTokens:9000},{...route,maxTokens:9000},{kind}));}
 assert.equal(base.maxTokens,30000);
});
import {decodeReview,validateReview,reviewInput,REVIEW_PROTOCOL,REVIEW_CHECKS} from '../tools/runtime/reconstruction.mjs';
import {maintenanceRoute,verifyMaintenanceRoute} from '../tools/runtime/maintenance-policy.mjs';
import {createBudgetObservation} from '../tools/runtime/budget-observation.mjs';

test('review sampling is pinned only for the inspected provider and recorded after prepare',()=>{
  const c={provider:'deepseek-official',model:'deepseek-flash',temperature:0.7,reasoningEffort:'high'},before=JSON.stringify(c);
  const r=maintenanceRoute(c,{kind:'reconstruction-review'});assert.equal(r.temperature,0);assert.equal(r.reasoningEffort,'off');
  const generation=maintenanceRoute(c,{kind:'reconstruction-generation'});assert.equal(generation.temperature,undefined);assert.equal(generation.reasoningEffort,'low');assert.equal(generation.maxTokens,6000);verifyMaintenanceRoute(generation,{...generation});
  for(const kind of ['generation','review'])assert.equal(maintenanceRoute(c,{kind}).temperature,0.7);
  assert.equal(maintenanceRoute({...c,provider:'unverified'},{kind:'reconstruction-review'}).temperature,0.7);
  assert.equal(JSON.stringify(c),before);verifyMaintenanceRoute(r,{...r});
  assert.throws(()=>verifyMaintenanceRoute(r,{...r,temperature:0.7}),/temperature/);
  const observation=createBudgetObservation({route:r});observation.prepared(r);
  const result=observation.finish();assert.equal(result.route.temperature,0);assert.equal(result.effectiveRoute.temperature,0);
});

function fixture(){
  const job={key:'named',tier:'cold',sourceText:'他说妹妹想学陶艺，他还没有报名。我有点期待。',parentText:'他说妹妹想学陶艺，他还没有报名。我有点期待。'};
  const candidate={key:'named',action:'REWRITE',text:'他说妹妹想学陶艺，他未报名；我略有期待。',anchors:[],omitted:[],reason:'synthetic'};
  const wire={key:'named',protocol:4,accept:true,reason:'同义且保留限定',checks:Object.fromEntries(REVIEW_CHECKS.map(k=>[k,[true,'q0',null,'none','各项已核对']]))};
  return {job,candidate,wire};
}
const decode=({job,candidate,wire})=>decodeReview(job,candidate,wire,{requiredProtocol:4});
const invalid=e=>e.code==='INVALID_RECONSTRUCTION_REVIEW';

test('named review gates are independent of object insertion order',()=>{
  const f=fixture();f.wire.checks=Object.fromEntries(Object.entries(f.wire.checks).reverse());
  assert.equal(decode(f).accept,true);assert.equal(decode(f).checks.sameIncident.sourceQuote,'他说妹妹想学陶艺');
});
test('current review cannot fall back to positional or old protocol gates',()=>{
  const f=fixture();f.wire.checks=Object.values(f.wire.checks);assert.throws(()=>decode(f),invalid);
  f.wire.protocol=3;assert.throws(()=>decode(f),/current review protocol/);
  assert.equal(decodeReview(f.job,f.candidate,f.wire).accept,true);
});
test('every named gate and valid source reference remain mandatory',()=>{
  for(const gate of REVIEW_CHECKS){const f=fixture();delete f.wire.checks[gate];assert.throws(()=>decode(f),invalid);}
  const f=fixture();f.wire.checks.sameIncident[1]=null;assert.throws(()=>decode(f),invalid);
  f.wire.checks.sameIncident[1]='q999';assert.throws(()=>decode(f),invalid);
  f.wire.checks.extra=[true,'q0',null,'none','extra'];assert.throws(()=>decode(f),invalid);
});
test('named status reversal is rejected with exact contrast evidence',()=>{
  const f=fixture();f.candidate.text='他已报名陶艺，我有点期待。';f.wire.accept=false;
  f.wire.checks.modalityAndOutcome=[false,'q1','c0','changed_status','未报名变已报名'];
  assert.throws(()=>decode(f),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');
  f.wire.accept=true;assert.throws(()=>decode(f),invalid);
});
test('named review does not relax issue taxonomy or candidate grounding',()=>{
  const f=fixture();f.wire.accept=false;f.wire.checks.modalityAndOutcome=[false,'q1','c0','changed_negation','错放检查项'];
  assert.throws(()=>decode(f),/different gate/);
  f.wire.checks.modalityAndOutcome=[false,'q1',null,'changed_status','缺失候选证据'];assert.throws(()=>decode(f),/locate a candidate/);
  f.wire.checks.modalityAndOutcome=[false,'q1','c999','changed_status','虚构编号'];assert.throws(()=>decode(f),invalid);
});
test('grain loss can reject missing content but cannot use another gate issue',()=>{
  const f=fixture();f.candidate.text='发生了一件事，我有感觉。';f.wire.accept=false;
  f.wire.checks.grainAndAnchors=[false,'q0',null,'grain_loss','不能认出事件'];
  assert.throws(()=>decode(f),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');
  f.wire.checks.grainAndAnchors[3]='missing_core';assert.throws(()=>decode(f),invalid);
});
test('review input exposes per-gate contracts without changing source or candidate',()=>{
  const {job,candidate}=fixture(),a=JSON.stringify(job),b=JSON.stringify(candidate),input=reviewInput(job,candidate);
  assert.deepEqual([...input.reviewGates.map(x=>x.gate),...input.programChecks.map(x=>x.gate)].sort(),[...REVIEW_CHECKS].sort());
  assert.equal(input.noRestorationPossible,true);
  assert.ok(input.reviewGates.every(g=>g.sourceRequired&&g.candidateRequired));
  assert.equal(JSON.stringify(job),a);assert.equal(JSON.stringify(candidate),b);
});

function paired(){const f=fixture();f.wire.protocol=5;f.wire.checks=Object.fromEntries(REVIEW_CHECKS.map(k=>[k,[true,'q0','c0','语义对照保留']]));return f;}
const decodePaired=f=>decodeReview(f.job,f.candidate,f.wire,{requiredProtocol:5});
test('paired protocol grounds both sides even for a positive verdict',()=>{
  const f=paired(),r=decodePaired(f);assert.equal(r.accept,true);
  assert.equal(r.checks.sameIncident.sourceQuote,'他说妹妹想学陶艺');
  assert.equal(r.checks.sameIncident.candidateQuote,'他说妹妹想学陶艺');
  for(const key of REVIEW_CHECKS){const p=paired();p.wire.checks[key][2]=null;assert.throws(()=>decodePaired(p),invalid);}
});
test('paired protocol cannot omit any gate or smuggle an issue category',()=>{
  for(const key of REVIEW_CHECKS){const p=paired();delete p.wire.checks[key];assert.throws(()=>decodePaired(p),invalid);}
  const p=paired();p.wire.checks.sameIncident.push('missing_core');assert.throws(()=>decodePaired(p),invalid);
  p.wire.issues=[];assert.throws(()=>decodePaired(p),invalid);
});
test('paired negative verdict requires a consistent global verdict and real references',()=>{
  const f=paired();f.candidate.text='他已报名陶艺，我有点期待。';f.wire.checks.modalityAndOutcome=[false,'q1','c0','未报名变已报名'];
  assert.throws(()=>decodePaired(f),invalid);f.wire.accept=false;
  assert.throws(()=>decodePaired(f),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');
  f.wire.checks.modalityAndOutcome[1]='q999';assert.throws(()=>decodePaired(f),invalid);
});
test('normalized paired review revalidates candidate quotations before publication',()=>{
  const f=paired(),r=decodePaired(f);r.checks.sameIncident.candidateQuote='凭空写的句子';f.wire=r;
  assert.throws(()=>decodePaired(f),/ungrounded paired evidence/);
});
test('paired review retains no-restoration and exact-parent invariants',()=>{
  const f=paired();f.wire.accept=false;f.wire.checks.noRestoredDetails[0]=false;
  assert.throws(()=>decodePaired(f),/nothing was previously faded/);
  f.wire.checks.noRestoredDetails[0]=true;f.wire.checks.sameIncident[0]=false;f.candidate.action='NO_CHANGE';f.candidate.text=f.job.parentText;
  assert.throws(()=>decodePaired(f),/do not rejudge/);
});
test('old protocol reviews remain readable but cannot authorize a current attempt',()=>{
  const f=fixture();assert.equal(decodeReview(f.job,f.candidate,f.wire).accept,true);
  assert.throws(()=>decodeReview(f.job,f.candidate,f.wire,{requiredProtocol:5}),/current review protocol/);
});

function delegated({faded=false,unchanged=false}={}){
 const sourceText='她在码头送我围巾。我有点开心。',parentText=faded?'她送我围巾。我有点开心。':sourceText;
 const job={key:'delegated',tier:'cold',sourceText,parentText},candidate={key:job.key,action:unchanged?'NO_CHANGE':'REWRITE',text:unchanged?parentText:'她送了围巾，我有点开心。',anchors:[],omitted:[],reason:'synthetic'};
 const owned=sourceText===parentText||candidate.text===parentText;
 const wire={key:job.key,protocol:8,accept:true,reason:'逐项检查',checks:Object.fromEntries(REVIEW_CHECKS.filter(k=>!owned||k!=='noRestoredDetails').map(k=>[k,{ok:true,sourceRef:'q0',candidateRef:'c0',reason:'来源与候选对照一致'}]))};
 return {job,candidate,wire};
}
const splitDecode=f=>decodeReview(f.job,f.candidate,f.wire,{requiredProtocol:8});
test('program-owned no-restoration is computed before asking for the remaining six gates',()=>{
 assert.equal(REVIEW_PROTOCOL,9);const f=delegated(),input=reviewInput(f.job,f.candidate);
 assert.equal(input.modelGates.length,6);assert.ok(!input.modelGates.includes('noRestoredDetails'));
 assert.deepEqual(input.reviewGates.map(g=>g.gate),input.modelGates);assert.equal(input.programChecks[0].gate,'noRestoredDetails');
 const r=splitDecode(f);assert.equal(r.checks.noRestoredDetails.decidedBy,'program');assert.equal(r.checks.noRestoredDetails.ok,true);assert.equal(r.checks.sameIncident.decidedBy,'model');assert.equal(Object.keys(r.checks).length,7);
});
test('program-owned gate cannot be supplied or contradicted by a model wire',()=>{
 for(const ok of [true,false]){const f=delegated();f.wire.checks.noRestoredDetails={ok,sourceRef:'q0',candidateRef:'c0',reason:'额外裁决'};assert.throws(()=>splitDecode(f),invalid);}
});
test('program-owned proof does not excuse changed events or new facts',()=>{
 const f=delegated();f.candidate.text='她送了手套，我有点开心。';f.wire.accept=false;f.wire.checks.sameIncident={ok:false,sourceRef:'q0',candidateRef:'c0',reason:'围巾变手套'};f.wire.checks.noNewFacts={ok:false,sourceRef:'q0',candidateRef:'c0',reason:'新增手套事件'};
 assert.throws(()=>splitDecode(f),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED'&&e.review.checks.noRestoredDetails.decidedBy==='program'&&e.issues.some(i=>i.gate==='sameIncident'));
});
test('faded parents still require independent semantic no-restoration review',()=>{
 const f=delegated({faded:true}),input=reviewInput(f.job,f.candidate);assert.equal(input.modelGates.length,7);assert.deepEqual(input.programChecks,[]);
 delete f.wire.checks.noRestoredDetails;assert.throws(()=>splitDecode(f),invalid);
 f.wire.checks.noRestoredDetails={ok:false,sourceRef:'q0',candidateRef:'c0',reason:'恢复旧地点'};f.wire.accept=false;assert.throws(()=>splitDecode(f),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');
});
test('exact parent retention is another byte-proven case even when source is more detailed',()=>{
 const f=delegated({faded:true,unchanged:true}),r=splitDecode(f);assert.equal(r.checks.noRestoredDetails.proof.rule,'candidate-equals-parent');assert.equal(r.accept,true);
});
test('program proof binds all three texts and cannot authorize a different candidate',()=>{
 const f=delegated(),r=splitDecode(f);f.candidate.text+='变';assert.throws(()=>validateReview(f.job,f.candidate,r),/program proof/);
});
test('tampered program verdict, identity and hashes fail closed before publication',()=>{
 for(const change of [r=>r.checks.noRestoredDetails.ok=false,r=>r.checks.noRestoredDetails.decidedBy='model',r=>r.checks.noRestoredDetails.proof.parentHash='0'.repeat(64),r=>r.checks.noRestoredDetails.proof.rule='fake']){
  const f=delegated(),r=splitDecode(f);change(r);assert.throws(()=>validateReview(f.job,f.candidate,r),invalid);
 }
});
test('program proof cannot be manufactured for a changed candidate and a faded parent',()=>{
 const f=delegated(),r=splitDecode(f);f.job.parentText='她送我围巾。我有点开心。';assert.throws(()=>validateReview(f.job,f.candidate,r),invalid);
});
test('split wire still requires every model gate, grounded evidence and coherent accept flag',()=>{
 for(const change of [f=>delete f.wire.checks.attitudePreserved,f=>f.wire.checks.sameIncident.sourceRef='q999',f=>f.wire.checks.sameIncident.candidateRef=null,f=>f.wire.accept=false,f=>f.wire.checks.sameIncident.ok=false]){const f=delegated();change(f);assert.throws(()=>splitDecode(f),invalid);}
});
test('v5 history remains readable but cannot certify the new split protocol',()=>{
 const f=paired();assert.equal(decodePaired(f).accept,true);assert.throws(()=>decodeReview(f.job,f.candidate,f.wire,{requiredProtocol:8}),/current review protocol/);
});

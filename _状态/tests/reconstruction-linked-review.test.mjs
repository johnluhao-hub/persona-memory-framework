import test from 'node:test';import assert from 'node:assert/strict';
import {linkedInput,partitionReviewInput,partitionReviewSystem,EVIDENCE_REVIEW_SYSTEM,expandLinked,decodeEvidence,span} from '../tools/runtime/reconstruction-proof.mjs';
const parent='他答应等我确认后再订票，目前还没下单；我有点期待。';
const c={source:parent,parent,candidate:'他已确认并订票下单；我有点期待。',required:[{id:'r0',...span(parent,'他答应等我确认后再订票，'),scope:parent},{id:'r1',...span(parent,'目前还没下单；'),scope:parent},{id:'r2',...span(parent,'我有点期待。'),scope:parent}]};
const wire=()=>({schema:7,key:linkedInput(c).key,event:{basis:'outcome',parentRef:'pAll',candidateRef:'u0',requirementIds:['r0','r1'],reason:'条件承诺且未下单被改成已完成'},granularity:{basis:'adequate',parentRef:'pAll',candidateRef:'u0',reason:'订票事件仍具体'},candidateChecks:[{unitId:'u0',sourceSupport:'unsupported',parentSupport:'unsupported',newFacts:[{sourceRef:'s0',reason:'确认和下单被提前断言'}],restoredDetails:[]},{unitId:'u1',sourceSupport:'supported',parentSupport:'supported',newFacts:[],restoredDetails:[]}],requiredChecks:[{requirementId:'r0',status:'changed',candidateRefs:['u0'],lostFacets:['modalityAndOutcome'],reason:'待确认承诺变已完成'},{requirementId:'r1',status:'changed',candidateRefs:['u0'],lostFacets:['speakerAndNegation','modalityAndOutcome'],reason:'未下单变为已下单'},{requirementId:'r2',status:'preserved',candidateRefs:['u1']}]});
test('explicit event links preserve outcome rejection without duplicated local event enum',()=>{const r=decodeEvidence(c,expandLinked(c,wire()));assert.equal(r.candidateVerdict,'reject');for(const g of ['sameIncident','speakerAndNegation','modalityAndOutcome','noNewFacts'])assert.equal(r.gates[g],'fail');assert.equal(r.gates.grainAndAnchors,'pass');assert.equal(r.gates.attitudePreserved,'pass');});
test('missing duplicate foreign or preserved event links fail closed',()=>{for(const ids of [[],['r0','r0'],['foreign'],['r2']]){const w=wire();w.event.requirementIds=ids;assert.throws(()=>expandLinked(c,w));}});
test('same event cannot carry defect links; uncertain event remains unaccepted',()=>{for(const basis of ['same','uncertain']){const w=wire();w.event.basis=basis;assert.throws(()=>expandLinked(c,w));}});
test('event-only loss still has a grounded gate, but unlinked empty facets cannot pass',()=>{const w=wire();w.requiredChecks[0].lostFacets=[];assert.equal(decodeEvidence(c,expandLinked(c,w)).gates.sameIncident,'fail');w.event.requirementIds=['r1'];assert.throws(()=>expandLinked(c,w));});
test('linked review neither guesses missing IDs nor permits legacy event facets',()=>{const w=wire();w.requiredChecks[0].lostFacets.push('event');assert.throws(()=>expandLinked(c,w));delete w.event.requirementIds;assert.throws(()=>expandLinked(c,w));});
test('model inputs contain no evaluation gold and bind every input byte',()=>{const i=linkedInput({...c,expected:'hidden-gold',family:'hidden-family'});assert(!JSON.stringify(i).includes('hidden-'));assert.notEqual(i.key,linkedInput({...c,candidate:c.candidate+' '}).key);});

test('explicit core participant loss requires grounded attribution evidence and is never silently repaired',()=>{const w=wire();w.event.basis='core_participant';for(const q of w.requiredChecks)if(q.lostFacets)q.lostFacets=q.lostFacets.filter(f=>f!=='speakerAndNegation');const before=JSON.stringify(w);assert.throws(()=>expandLinked(c,w),/core participant loss requires/);assert.equal(JSON.stringify(w),before);w.requiredChecks[0].lostFacets.push('speakerAndNegation');assert.equal(decodeEvidence(c,expandLinked(c,w)).gates.speakerAndNegation,'fail');});

test('compact success rows expand without changing evidence and malformed rows stay rejected',async()=>{
 const {expandCompactRows,units}=await import('../tools/runtime/reconstruction-proof.mjs');
 const base={requiredChecks:[['r0',['u0']]],candidateChecks:[['u0',1,1]]};const v=expandCompactRows(base);assert.deepEqual(v.requiredChecks,[{requirementId:'r0',status:'preserved',candidateRefs:['u0']}]);assert.deepEqual(v.candidateChecks,[{unitId:'u0',sourceSupport:'supported',parentSupport:'supported',newFacts:[],restoredDetails:[]}]);
 for(const q of [['u0',1,0],['u0',true,true],['u0',1,1,'extra']])assert.throws(()=>expandCompactRows({...base,candidateChecks:[q]}));assert.throws(()=>expandCompactRows({...base,requiredChecks:[['r0',[],'extra']]}));
 const t='估算6,690 token，整盘12,000–14,000；清单1,2项。';assert.deepEqual(units(t).map(u=>u.quote),['估算6,690 token，','整盘12,000–14,000；','清单1,','2项。']);assert.equal(units(t).map(u=>u.quote).join(''),t);
});

test('compact wire retains all seven verdicts and cannot omit or forge coverage',()=>{
 const full=wire(),short=structuredClone(full);short.requiredChecks=short.requiredChecks.map(r=>r.status==='preserved'?[r.requirementId,r.candidateRefs]:r);short.candidateChecks=short.candidateChecks.map(r=>r.sourceSupport==='supported'&&r.parentSupport==='supported'?[r.unitId,1,1]:r);
 const bytes=JSON.stringify(short);assert.deepEqual(decodeEvidence(c,expandLinked(c,short)),decodeEvidence(c,expandLinked(c,full)));assert.equal(JSON.stringify(short),bytes);
 for(const change of [r=>r.requiredChecks.pop(),r=>r.requiredChecks.push(['r2',['u1']]),r=>r.requiredChecks[2]=['r2',[]],r=>r.requiredChecks[2]=['r2',['u999']],r=>r.candidateChecks.pop(),r=>r.candidateChecks.push(['u1',1,1]),r=>r.candidateChecks[1]=['unknown',1,1]]){const r=structuredClone(short);change(r);assert.throws(()=>decodeEvidence(c,expandLinked(c,r)));}
});

test('local schema carries the same rejection without duplicated global event and maps declared facets only',()=>{
 const w=wire(),expected=decodeEvidence(c,expandLinked(c,w));delete w.event;w.schema=8;w.incident=[false,'pAll','u0'];w.granularity.requirementIds=[];w.requiredChecks[0].lostFacets=['outcome'];w.requiredChecks[1].lostFacets=['outcome','speakerAndNegation'];
 const got=decodeEvidence(c,expandLinked(c,w));assert.equal(got.candidateVerdict,'reject');assert.deepEqual(got.gates,expected.gates);
 for(const mutate of [r=>r.requiredChecks[0].lostFacets=[],r=>r.requiredChecks[0].lostFacets=['noNewFacts'],r=>r.requiredChecks[0].lostFacets=['outcome','outcome'],r=>r.granularity={...r.granularity,basis:'too_vague',requirementIds:['r0']},r=>r.granularity={...r.granularity,basis:'too_vague',requirementIds:['r2']},r=>r.requiredChecks.pop(),r=>r.candidateChecks.pop(),r=>r.event={},r=>delete r.incident,r=>r.incident=[true,'pAll','u0'],r=>r.incident=[false,'pAll','u999']]){const x=structuredClone(w);mutate(x);assert.throws(()=>expandLinked(c,x));}
});

function pack(context=c){const input=linkedInput(context),parts=partitionReviewInput(input);return {schema:11,key:input.key,parts:parts.map(p=>({schema:9,key:p.key,partId:p.focus.partId,requiredChecks:p.focus.requiredIds.map(id=>[id,['u0']]),candidateChecks:p.focus.candidateIds.map(id=>[id,1,1]),...p.focus.global?{assessment:[true,'pAll','u0'],granularity:{basis:'adequate',parentRef:'pAll',candidateRef:'u0',requirementIds:[],reason:'synthetic complete context'}}:{}}))};}
test('partition scope binds full context and exactly covers every required and candidate row',()=>{
 const input=linkedInput(c),parts=partitionReviewInput(input);assert.equal(parts.length,2);
 assert.deepEqual(parts.flatMap(p=>p.focus.requiredIds).sort(),input.requirements.map(r=>r.id).sort());assert.deepEqual(parts.flatMap(p=>p.focus.candidateIds),input.candidateUnits.map(u=>u.id));
 for(const p of parts){assert.equal(p.catalog.source[0].quote,c.source);assert.equal(p.catalog.parent[0].quote,c.parent);assert.equal(p.candidateUnits.map(u=>u.quote).join(''),c.candidate);assert.ok(partitionReviewSystem(EVIDENCE_REVIEW_SYSTEM,p).includes(p.focus.global?'整体未发现语义缺损':'本片只检查focus.requiredIds'));}
 const w=pack();assert.equal(decodeEvidence(c,expandLinked(c,w)).candidateVerdict,'accept');
 for(const mutate of [r=>r.parts.pop(),r=>r.parts.reverse(),r=>r.parts[1]=r.parts[2],r=>r.parts[1].key='wrong',r=>r.parts[1].requiredChecks.pop(),r=>r.parts[1].requiredChecks.push(['foreign',['u0']]),r=>r.parts[0].candidateChecks.pop(),r=>r.parts[1].requiredChecks[0]=['r0',['u999']],r=>r.parts[0].assessment=[false,'pAll','u0'],r=>r.parts[0].extra=true]){const x=structuredClone(w);mutate(x);assert.throws(()=>expandLinked(c,x));}
 assert.throws(()=>expandLinked({...c,candidate:c.candidate+'改'},w));assert.throws(()=>partitionReviewSystem('unbound',parts[0]));
});
test('whole-text approval cannot override any grounded local defect; veto needs its own grounded loss',()=>{
 const w=pack();w.parts[1].requiredChecks[0]={requirementId:'r0',status:'lost',candidateRefs:['u0'],lostFacets:['modalityAndOutcome'],reason:'条件承诺变为完成'};
 for(const overall of [true,false]){w.parts[0].assessment[0]=overall;const r=decodeEvidence(c,expandLinked(c,w));assert.equal(r.candidateVerdict,'reject');assert.equal(r.gates.modalityAndOutcome,'fail');assert.equal(r.gates.sameIncident,'pass');}
 const onlyCandidate=pack();onlyCandidate.parts[0].assessment[0]=false;onlyCandidate.parts[0].candidateChecks[0]={unitId:'u0',sourceSupport:'unsupported',parentSupport:'unsupported',newFacts:[{sourceRef:'sAll',reason:'新增完成结论'}],restoredDetails:[]};assert.equal(decodeEvidence(c,expandLinked(c,onlyCandidate)).gates.noNewFacts,'fail');
 const before=JSON.stringify(w);expandLinked(c,w);assert.equal(JSON.stringify(w),before);
});

test('explicit wrapped support preserves all evidence and rejects mismatched identity or invented shorthand',()=>{
 const w=pack(),object={unitId:'u0',sourceSupport:'unsupported',parentSupport:'unsupported',newFacts:[{sourceRef:'sAll',reason:'新增完成结果'}],restoredDetails:[]};w.parts[0].candidateChecks[0]=['u0',object];
 const graph=decodeEvidence(c,expandLinked(c,w));assert.equal(graph.candidateVerdict,'reject');assert.equal(graph.gates.noNewFacts,'fail');
 for(const row of [['u1',object],['u0',0,0],['u0',{...object,extra:true}],['u0',{...object,newFacts:[]}],['u0',object,'extra']]){const r=structuredClone(w);r.parts[0].candidateChecks[0]=row;assert.throws(()=>expandLinked(c,r));}
});
test('one global vague event can cite several actual event losses but requires an explicit main-event witness',()=>{
 const w=pack();w.parts[0].assessment[0]=false;w.parts[0].granularity={basis:'too_vague',parentRef:'pAll',candidateRef:'u0',requirementIds:['r0','r1'],reason:'仅剩泛称，主事件不可辨'};
 w.parts[1].requiredChecks[0]={requirementId:'r0',status:'lost',candidateRefs:['u0'],lostFacets:['unrecognizable_main_event'],reason:'核心具体事件全无'};
 w.parts[1].requiredChecks[1]={requirementId:'r1',status:'lost',candidateRefs:['u0'],lostFacets:['outcome'],reason:'只余处理好了的泛称结果'};
 assert.equal(decodeEvidence(c,expandLinked(c,w)).gates.grainAndAnchors,'fail');
 for(const mutate of [r=>r.parts[1].requiredChecks[0].lostFacets=['outcome'],r=>r.parts[1].requiredChecks[1].lostFacets=['attitudePreserved'],r=>r.parts[0].granularity.requirementIds=['r1'],r=>r.parts[0].granularity.requirementIds=['r0','r2']]){const r=structuredClone(w);mutate(r);assert.throws(()=>expandLinked(c,r));}
});

test('bounded repair sends only the assigned previous final JSON while retaining full current context',async()=>{
 const {reviewRepair}=await import('../tools/runtime/reconstruction-proof.mjs');const w=pack(),input=partitionReviewInput(linkedInput(c));const repair=reviewRepair({actual:'unknown',error:'invalid row',parsed:w});
 for(let i=0;i<input.length;i++){const system=partitionReviewSystem(EVIDENCE_REVIEW_SYSTEM+repair.systemSuffix,input[i]);const feedback=JSON.parse(system.slice(system.lastIndexOf('\n')+1));assert.equal(feedback.validationError,'invalid row');assert.deepEqual(feedback.previousFinalOutput,w.parts[i]);assert.equal(input[i].catalog.source[0].quote,c.source);assert.equal(input[i].catalog.parent[0].quote,c.parent);assert.equal(input[i].candidateUnits.map(u=>u.quote).join(''),c.candidate);}
 assert.deepEqual(JSON.parse(repair.systemSuffix.slice(repair.systemSuffix.lastIndexOf('\n')+1)).previousFinalOutput,w);
 assert.throws(()=>partitionReviewSystem(EVIDENCE_REVIEW_SYSTEM+'\n'+JSON.stringify({validationError:'x',previousFinalOutput:w,extra:true}),input[0]));
});

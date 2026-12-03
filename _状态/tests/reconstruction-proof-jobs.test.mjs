import {scopeEvidence} from './reconstruction-proof-fixtures.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {atomic,json,readJson,hash} from '../tools/runtime/storage.mjs';
import {published} from '../tools/runtime/transaction.mjs';
import {setReconstruction,drainReconstruction,reconstructionStatus,reconstructionStore,stageReconstruction,reconstructionPlan,queueReconstruction,setReconstructionBudget,reconstructionDailyLimit,migrateReconstructionReview} from '../tools/runtime/reconstruction-jobs.mjs';
import {maintenanceRoute,verifyMaintenanceRoute} from '../tools/runtime/maintenance-policy.mjs';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'proof-jobs-')),NOW=Date.parse('2026-10-30T12:00:00+08:00'),DAY=86400000;
const persona='合成测试人格：诚实并保留原态度。',author='synthetic-test',model='synthetic';let serial=0;
const parent='她送我三枚胸针，我有点开心。',short='她送我胸针，我有点开心。';
function fixture({automatic=true,text=parent,limit=8}={}){
 const root=path.join(base,String(++serial));fs.mkdirSync(root,{recursive:true});const at=new Date(NOW-10*DAY).toISOString();
 const entry={id:'e1',incidentId:'incident-e1',attitudeVersion:1,text,direction:'淡',type:'shi',arousal:'中',createdAt:at,occurredAt:at,lastSeen:at,citations:[{seq:1,quote:text}],sourceSession:'synthetic'};
 for(const [p,v]of Object.entries({'库/①人格.md':persona,'库/②模糊/条目.jsonl':JSON.stringify(entry)+'\n','库/②模糊/②模糊.md':'# ②\n','_状态/适应层.md':'# 适应层\n','库/底片/会话清单.jsonl':''}))atomic(path.join(root,p),v);
 atomic(path.join(root,'_状态/关系.json'),json({_meta:{schema:1,rev:0},state:{affection:0,stage:'陌生',branch:null,pending:null,pendingPhase:null,pendingAttempts:0,pendingClose:null},dynamics:{decay:1,approach:1,revive:1,persistence:1},trail:[],milestones:[]}));
 initialize(root,{personaPresets:['synthetic'],sessionsRoot:path.join(root,'sessions')});setReconstruction(root,{enabled:true,automatic,personaFile:'库/①人格.md',author,reason:'test'});if(limit!==4)setReconstructionBudget(root,limit,{author,reason:'isolated test budget'});return root;
}
const rootPath=(root,p)=>path.join(root,'_状态/运行时/reconstruction',p);
const stateFile=root=>path.join(rootPath(root,'jobs'),fs.readdirSync(rootPath(root,'jobs'))[0],'status.json');
function goodReview(input){
 return {schema:7,key:input.key,event:{requirementIds:[],basis:'same',parentRef:'pAll',candidateRef:'u0',reason:'同一赠送事件'},granularity:{basis:'adequate',parentRef:'pAll',candidateRef:'u0',reason:'赠送胸针及态度可辨'},
 candidateChecks:input.candidateUnits.map(u=>({unitId:u.id,sourceSupport:'supported',parentSupport:'supported',newFacts:[],restoredDetails:[]})),
 requiredChecks:input.requirements.map(q=>({requirementId:q.id,status:'preserved',candidateRefs:[input.candidateUnits.find(u=>u.quote.includes(q.quote.replace(/[，。；]/g,'')))?.id??'u0']}))};
}
async function invoke(r){
 if(r.kind.startsWith('essential-'))return {schema:4,key:r.input.key,units:r.input.units.map(u=>({id:u.id,status:'decided',keep:u.quote.replace('三枚',''),basis:'保留赠送行为、对象，淡化普通件数'}))};
 if(r.kind==='generation')return {candidates:r.input.jobs.map(j=>({key:j.key,action:'REWRITE',segments:[short],anchorRefs:[],omitted:['普通数量'],reason:'事件和态度保留'}))};
 return scopeEvidence(r.input,goodReview(r.input));
}
const run=(root,options={})=>drainReconstruction(root,{persona,model,author,invoke,now:()=>NOW,...options});
const originals=root=>fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8');

test('default four-call policy waits across days and reserves all nonempty review parts before generation',async()=>{
 const root=fixture({automatic:false,limit:4}),before=originals(root),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'default limit regression'});assert.equal(reconstructionDailyLimit(root),4);
 const calls=[],observed=async r=>{calls.push(r.kind);return invoke(r);};await run(root,{invoke:observed});assert.equal(reconstructionStatus(root).budget.calls,2);
 assert.equal((await run(root,{invoke:observed})).skipped,'daily-budget');assert.deepEqual(calls,['essential-left','essential-right']);
 const result=await run(root,{now:()=>NOW+DAY,invoke:observed});assert.equal(result.accepted,1);assert.equal(result.status.budget.calls,3);assert.deepEqual(calls,['essential-left','essential-right','generation',...Array(2).fill('evidence-review')]);assert.equal(originals(root),before);assert.equal(reconstructionStore(root).automatic,false);
 const claim=readJson(path.join(result.audit,'claim.json'));assert.equal(claim.reservedCalls,3);assert.equal(claim.dailyCallLimit,4);
});

test('real CLI parses budget and migrate-review operands and preserves used calls and originals',async()=>{
 const root=fixture({automatic:false}),before=originals(root),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'CLI integration'});await run(root);
 const sf=stateFile(root),st=readJson(sf),dir=rootPath(root,'jobs/'+key),state=readJson(path.join(dir,'proofs',st.proofHash+'.json'));state.binding.reviewSystemHash='a'.repeat(64);const bytes=json(state),oldHash=hash(bytes);atomic(path.join(dir,'proofs',oldHash+'.json'),bytes);atomic(sf,json({...st,proofHash:oldHash}));const budget={day:'2026-10-30',calls:4,lastAt:NOW};atomic(rootPath(root,'budget.json'),json(budget));
 fs.cpSync(path.join(import.meta.dirname,'../tools'),path.join(root,'_状态/tools'),{recursive:true});
 const cli=(...args)=>spawnSync(process.execPath,[path.join(root,'_状态/tools/persona-runtime.mjs'),'reconstruction',...args,'--author',author,'--reason','explicit CLI integration'],{encoding:'utf8',windowsHide:true});
 const limit=cli('budget','8');assert.equal(limit.status,0,limit.stderr);assert.equal(JSON.parse(limit.stdout).dailyCalls,8);assert.deepEqual(readJson(rootPath(root,'budget.json')),budget);
 const migration=cli('migrate-review',key);assert.equal(migration.status,0,migration.stderr);assert.equal(JSON.parse(migration.stdout).migrated,true);assert.equal(fs.readFileSync(path.join(dir,'proofs',oldHash+'.json'),'utf8'),bytes);assert.deepEqual(readJson(rootPath(root,'budget.json')),budget);assert.equal(originals(root),before);assert.equal(reconstructionStore(root).automatic,false);
});

test("impossible budget exits unchanged without model review or a new representation",async()=>{
const text='我很喜欢这段细致认真而又温柔体贴的陪伴，也非常珍惜那份不催促不索取又愿意等待我慢慢整理思绪的耐心。',root=fixture({text}),before=originals(root);let calls=0;const result=await run(root,{invoke:async()=>{calls++;throw Error('no model work needed');}});assert.equal(calls,0);assert.equal(result.unchanged,1);assert.equal(result.accepted,0);assert.equal(reconstructionStore(root).records.length,0);assert.equal(readJson(stateFile(root)).state,'UNCHANGED');assert.equal(originals(root),before);assert.equal(reconstructionStatus(root).queue.length,0);assert.equal(reconstructionStatus(root).due,0);
});

test('impossible budget never publishes when model transport is unavailable',async()=>{
 const text='我很喜欢这段细致认真而又温柔体贴的陪伴，也非常珍惜那份不催促不索取又愿意等待我慢慢整理思绪的耐心。',root=fixture({text}),before=originals(root);
 const bad=async r=>{assert.notEqual(r.kind,'generation');return r.kind.startsWith('essential-')?invoke(r):{};};
 for(let n=0;n<4;n++)await run(root,{invoke:bad,now:()=>NOW+n*DAY});
 assert.equal(reconstructionStore(root).records.length,0);assert.equal(originals(root),before);assert.equal(readJson(stateFile(root)).state,'UNCHANGED');
});

test('two essential calls and generation/review use five reservations within the explicit eight-call test limit; originals and publication agree',async()=>{
 const root=fixture(),before=originals(root),kinds=[];const observed=async r=>{kinds.push(r.kind);return invoke(r);};
 const a=await run(root,{invoke:observed});assert.equal(a.phase,'essentials');assert.equal(a.essentialReady,true);assert.equal(reconstructionStatus(root).budget.calls,2);
 const b=await run(root,{invoke:observed});assert.equal(b.accepted,1);assert.equal(reconstructionStatus(root).budget.calls,5);assert.deepEqual(kinds,['essential-left','essential-right','generation',...Array(2).fill('evidence-review')]);
 assert.equal(originals(root),before);const record=reconstructionStore(root).records[0];assert.equal(record.review.protocol,9);assert.equal(record.text,short);assert.equal(record.review.accept,true);
 assert.ok(published(root,{now:NOW}).files['库/②模糊/②模糊.md'].includes('胸针'));
});
test('interruption after left extraction resumes only the unfinished right side',async()=>{
 const root=fixture(),controller=new AbortController(),calls=[];
 await run(root,{signal:controller.signal,invoke:async r=>{calls.push(r.kind);const value=await invoke(r);controller.abort();return value;}});
 assert.deepEqual(calls,['essential-left']);assert.equal(readJson(stateFile(root)).state,'PENDING');
 const next=await run(root,{now:()=>NOW+DAY,invoke:async r=>{calls.push(r.kind);return invoke(r);}});assert.equal(next.essentialReady,true);assert.deepEqual(calls,['essential-left','essential-right']);
 assert.equal(reconstructionStatus(root).budget.calls,1);assert.equal((await run(root,{now:()=>NOW+DAY})).accepted,1);
});
test('disagreement gets one extra pair and cannot spend generation calls beyond the day cap',async()=>{
 const root=fixture({limit:4});await run(root,{invoke:async r=>{const v=await invoke(r);if(r.kind==='essential-left')v.units[0].keep=r.input.units[0].quote;return scopeEvidence(r.input,v);}});
 assert.equal(reconstructionStore(root).records.length,0);const second=await run(root);assert.equal(second.essentialReady,true);assert.equal(reconstructionStatus(root).budget.calls,4);
 assert.equal((await run(root)).skipped,'daily-budget');assert.equal((await run(root,{now:()=>NOW+DAY})).accepted,1);
});
test('two valid decided pairs conservatively retain disputed details, without claiming consensus',async()=>{
 const root=fixture(),disagree=async r=>{const v=await invoke(r);if(r.kind==='essential-left')v.units[0].keep=r.input.units[0].quote;return v;};
 await run(root,{invoke:disagree});const second=await run(root,{invoke:disagree});assert.equal(second.essentialReady,true);const st=readJson(stateFile(root));assert.equal(st.state,'PENDING');
 const proof=readJson(path.join(path.dirname(stateFile(root)),'proofs',st.proofHash+'.json'));assert.equal(proof.rounds.length,2);assert.equal(reconstructionStore(root).records.length,0);assert.notDeepEqual(proof.rounds[1].left.wire,proof.rounds[1].right.wire);
 const result=await run(root,{now:()=>NOW+DAY,invoke:async r=>r.kind==='generation'?{candidates:r.input.jobs.map(j=>({key:j.key,action:'NO_CHANGE',segments:[],anchorRefs:[],omitted:[],reason:'保留分歧内容'}))}:invoke(r)});
 assert.equal(result.accepted,0);assert.equal(result.unchanged,1);assert.equal(reconstructionStore(root).records.length,0);assert.equal(originals(root).includes(parent),true);
});
test('both reviewers uncertain do not become consensus acceptance',async()=>{
 const root=fixture(),uncertain=async r=>{const v=await invoke(r);v.units.forEach(u=>u.status='uncertain');return v;};await run(root,{invoke:uncertain});assert.equal((await run(root,{invoke:uncertain})).exhausted,true);assert.equal(reconstructionStore(root).records.length,0);
});
test('conservative essentials cannot publish a candidate that independent review rejects',async()=>{
 const root=fixture(),before=originals(root),disagree=async r=>{const v=await invoke(r);if(r.kind==='essential-left')v.units[0].keep=r.input.units[0].quote;return v;};
 await run(root,{invoke:disagree});await run(root,{invoke:disagree});
 const bad=async r=>{if(r.kind==='generation')return invoke(r);const v=goodReview(r.input);v.requiredChecks[0]={requirementId:r.input.requirements[0].id,status:'missing',lostFacets:['attitudePreserved'],reason:'合成拒绝见证，不能因保守合并绕过独立审核'};return v;};
 await run(root,{now:()=>NOW+DAY,invoke:bad});assert.equal(reconstructionStore(root).records.length,0);assert.equal(originals(root),before);
});
test('tampered proof is blocked; changed source needs a separate fresh proof and cannot reuse the old one',async()=>{
 for(const mode of ['proof','source']){const root=fixture();await run(root);const originalStatus=stateFile(root),st=readJson(originalStatus);if(mode==='proof')fs.appendFileSync(path.join(path.dirname(originalStatus),'proofs',st.proofHash+'.json'),' ');else{const e=JSON.parse(originals(root));e.text+='改动';atomic(path.join(root,'库/②模糊/条目.jsonl'),JSON.stringify(e)+'\n');}
 let calls=0;await run(root,{invoke:async r=>{calls++;assert.equal(mode,'source');assert.ok(r.kind.startsWith('essential-'));assert.ok(r.input.parent.endsWith('改动'));return invoke(r);}});assert.equal(calls,mode==='source'?2:0);assert.equal(readJson(originalStatus).state,'STALE');assert.equal(reconstructionStore(root).records.length,0);}
});
test('persona, route and library-grant changes invalidate stored essentials',async()=>{
 for(const mode of ['persona','model','grant']){const root=fixture();await run(root);if(mode==='grant'){const f=path.join(root,'_状态/runtime-config.json'),c=readJson(f);c.maxAttempts=2;atomic(f,json(c));}
 let calls=0;await run(root,{...(mode==='persona'?{persona:persona+'变化',getPersona:()=>persona+'变化'}:{}),...(mode==='model'?{model:'other'}:{}),invoke:async()=>{calls++;throw Error('must not call');}});assert.equal(calls,0);assert.equal(readJson(stateFile(root)).state,'STALE');}
});
test('invalid review keeps candidate, waits for budget and allows exactly one targeted repair',async()=>{
 const root=fixture({limit:5});await run(root);let generations=0;const a=await run(root,{invoke:async r=>{if(r.kind==='generation'){generations++;return invoke(r);}const v=await invoke(r);v.requiredChecks=[];return v;}});
 assert.equal(a.accepted,0);assert.equal(readJson(stateFile(root)).state,'PENDING');assert.equal((await run(root)).skipped,'daily-budget');const kinds=[];
 const next=await run(root,{now:()=>NOW+DAY,invoke:async r=>{kinds.push(r.kind);assert.match(r.system,/程序检查结果/);return invoke(r);}});assert.equal(next.accepted,1);assert.deepEqual(kinds,Array(1).fill('evidence-review-repair-low'));assert.equal(generations,1);assert.equal(reconstructionStatus(root).budget.calls,1);
});
test('second invalid review stays paused without repeated repair or publication',async()=>{
 const root=fixture();await run(root);const invalid=async r=>r.kind==='generation'?invoke(r):{};await run(root,{invoke:invalid});await run(root,{now:()=>NOW+DAY,invoke:invalid});assert.equal(readJson(stateFile(root)).state,'PAUSED');let calls=0;await run(root,{now:()=>NOW+2*DAY,invoke:async()=>{calls++;}});assert.equal(calls,0);assert.equal(reconstructionStore(root).records.length,0);
});
test('source/persona/grant changes during review still prevent publication',async()=>{
 for(const mode of ['source','persona','grant']){const root=fixture();await run(root);let actual=persona;await run(root,{getPersona:()=>actual,invoke:async r=>{const v=await invoke(r);if(r.kind==='evidence-review'){if(mode==='persona')actual+='变更';else if(mode==='source'){const e=JSON.parse(originals(root));e.text+='变更';atomic(path.join(root,'库/②模糊/条目.jsonl'),JSON.stringify(e)+'\n');}else{const f=path.join(root,'_状态/runtime-config.json'),c=readJson(f);c.maxAttempts=2;atomic(f,json(c));}}return v;}});assert.equal(reconstructionStore(root).records.length,0);}
});
test('fully reviewed proof recovers after interruption without a model call',async()=>{
 const root=fixture();await run(root);const a=await run(root,{fault:where=>{if(where==='reviewed')throw Error('synthetic crash');}});assert.equal(a.accepted,0);let calls=0;const b=await run(root,{now:()=>NOW+DAY,invoke:async()=>{calls++;throw Error('must not call');}});assert.equal(b.resumed,true);assert.equal(b.accepted,1);assert.equal(calls,0);
});
test('manual candidate with automatic collection off still needs essentials plus independent review',async()=>{
 const root=fixture({automatic:false}),job=reconstructionPlan(root)[0];stageReconstruction(root,job.key,{candidate:{key:job.key,action:'REWRITE',text:short,anchors:[],omitted:['普通数量'],reason:'synthetic'},author,reason:'synthetic',draftModel:'codex-test',model});
 const kinds=[];const observed=async r=>{kinds.push(r.kind);return invoke(r);};await run(root,{invoke:observed});assert.equal((await run(root,{invoke:observed})).accepted,1);assert.deepEqual(kinds,['essential-left','essential-right',...Array(2).fill('evidence-review')]);assert.equal(reconstructionStatus(root).automatic,false);assert.equal(reconstructionStatus(root).budget.calls,4);
});
test('only inspected proof kinds get low reasoning; budget and foreground config stay unchanged',()=>{
 const c={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high',temperature:0.7},before=json(c);
 for(const kind of ['reconstruction-generation','reconstruction-essential-left','reconstruction-essential-right','reconstruction-evidence-review','reconstruction-evidence-review-repair-low']){const r=maintenanceRoute(c,{kind});assert.equal(r.maxTokens,kind==='reconstruction-evidence-review-repair-low'?9000:6000);assert.equal(r.reasoningEffort,'low');assert.equal(r.temperature,undefined);verifyMaintenanceRoute(r,{...r},{kind});assert.throws(()=>verifyMaintenanceRoute(r,{...r,reasoningEffort:'high'},{kind}));}
 const r=maintenanceRoute(c,{kind:'reconstruction-evidence-review-repair-disabled'});assert.equal(r.reasoningEffort,'off');assert.equal(r.temperature,0);assert.equal(json(c),before);
 assert.throws(()=>maintenanceRoute({...c,provider:'unverified'},{kind:'reconstruction-evidence-review'}));
});

test('single controlled automatic job keeps collection off, drafts absent and daily budget enforced',async()=>{
 const root=fixture({automatic:false}),before=originals(root),plan=reconstructionPlan(root),key=plan[0].key;
 assert.throws(()=>queueReconstruction(root,key,{author,model}));
 const queued=queueReconstruction(root,key,{author,model,reason:'explicit bounded test'});assert.equal(queued.automatic,false);
 assert.throws(()=>queueReconstruction(root,key,{author,model,reason:'must not reset'}),/already exists/);
 assert.equal(readJson(stateFile(root)).candidateHash,undefined);assert.equal(reconstructionStore(root).automatic,false);
 const calls=[];for(let n=0;n<4;n++)await run(root,{invoke:async r=>{calls.push(r.kind);return invoke(r);}});
 assert(calls.includes('generation'));assert(calls.includes('evidence-review'));assert.equal(reconstructionStatus(root,{now:NOW}).budget.calls,5);
 assert.equal(reconstructionStore(root).records[0].draftProvenance.kind,'model');assert.equal(reconstructionStore(root).records[0].text,short);assert.equal(originals(root),before);assert.equal(reconstructionStore(root).automatic,false);
 assert.throws(()=>queueReconstruction(root,'0'.repeat(64),{author,model,reason:'unplanned'}),/not pending/);
});

test('audited daily limit can rise without resetting usage, proofs or collection and can fall below spent',async()=>{
 const root=fixture({automatic:false,limit:4}),before=originals(root),dbBefore=fs.readFileSync(path.join(root,'库/②模糊/派生.json'),'utf8'),cfgBefore=fs.readFileSync(path.join(root,'_状态/runtime-config.json'),'utf8');
 const key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'scoped budget test'});
 const budget={day:'2026-10-30',calls:4,lastAt:NOW};atomic(rootPath(root,'budget.json'),json(budget));assert.equal(reconstructionDailyLimit(root),4);assert.equal((await run(root)).skipped,'daily-budget');
 const changed=setReconstructionBudget(root,10,{author,reason:'explicit bounded increase'});assert.equal(changed.previous,4);assert.equal(changed.automatic,false);assert.deepEqual(readJson(rootPath(root,'budget.json')),budget);assert.equal(reconstructionStatus(root,{now:NOW}).dailyCallLimit,10);
 for(let i=0;i<4;i++)await run(root);assert.equal(reconstructionStatus(root,{now:NOW}).budget.calls,9);assert.equal(reconstructionStore(root).records.length,1);assert.equal(reconstructionStore(root).automatic,false);assert.equal(originals(root),before);assert.equal(fs.readFileSync(path.join(root,'_状态/runtime-config.json'),'utf8'),cfgBefore);
 assert.equal((await run(root)).skipped,'no-ready-jobs');setReconstructionBudget(root,2,{author,reason:'lower without erasing spent'});assert.equal(readJson(rootPath(root,'budget.json')).calls,9);assert.equal((await run(root)).skipped,'daily-budget');assert.equal(readJson(rootPath(root,'budget-policy.json')).history.length,2);
});
test('invalid or foreign daily budget fails closed without changing the semantic policy or originals',()=>{
 const root=fixture({automatic:false,limit:4}),before=originals(root),dbBefore=fs.readFileSync(path.join(root,'库/②模糊/派生.json'),'utf8');for(const n of [0,-1,33,2.5,NaN,Infinity,'8'])assert.throws(()=>setReconstructionBudget(root,n,{author,reason:'bad'}));assert.throws(()=>setReconstructionBudget(root,8,{author}));assert.equal(reconstructionDailyLimit(root),4);
 setReconstructionBudget(root,8,{author,reason:'test'});assert.equal(fs.readFileSync(path.join(root,'库/②模糊/派生.json'),'utf8'),dbBefore);const p=rootPath(root,'budget-policy.json'),v=readJson(p);v.libraryId='foreign';atomic(p,json(v));assert.throws(()=>reconstructionDailyLimit(root),/invalid/);assert.equal(originals(root),before);
});

 test('review-only migration reuses completed essentials, preserves old proof and spent calls',async()=>{
 const root=fixture({automatic:false,limit:4}),before=originals(root),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'test'});await run(root);
 const sf=stateFile(root),st=readJson(sf),dir=rootPath(root,'jobs/'+key),state=readJson(path.join(dir,'proofs',st.proofHash+'.json'));state.binding.reviewSystemHash='a'.repeat(64);const bytes=json(state),oldHash=hash(bytes);atomic(path.join(dir,'proofs',oldHash+'.json'),bytes);atomic(sf,json({...st,proofHash:oldHash}));atomic(rootPath(root,'budget.json'),json({day:'2026-10-30',calls:4,lastAt:NOW}));setReconstructionBudget(root,8,{author,reason:'test'});
 const m=migrateReconstructionReview(root,key,{author,reason:'only review text changed'});assert(m.migrated);assert.notEqual(m.proofHash,oldHash);assert.equal(fs.readFileSync(path.join(dir,'proofs',oldHash+'.json'),'utf8'),bytes);assert.equal(readJson(rootPath(root,'budget.json')).calls,4);
 const calls=[];await run(root,{invoke:async r=>{calls.push(r.kind);return invoke(r);}});assert.deepEqual(calls,['generation',...Array(2).fill('evidence-review')]);assert.equal(reconstructionStatus(root,{now:NOW}).budget.calls,7);assert.equal(reconstructionStore(root).records.length,1);assert.equal(originals(root),before);assert.equal(reconstructionStore(root).automatic,false);assert.throws(()=>migrateReconstructionReview(root,key,{author,reason:'must not reopen'}));
 });
 test('review-only migration refuses a changed extraction contract and preserves pending status',async()=>{
 const root=fixture({automatic:false,limit:4}),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'test'});await run(root);const sf=stateFile(root),st=readJson(sf),dir=rootPath(root,'jobs/'+key),state=readJson(path.join(dir,'proofs',st.proofHash+'.json'));state.binding.reviewSystemHash='a'.repeat(64);state.binding.essentialSystemHash='b'.repeat(64);const bytes=json(state),h=hash(bytes);atomic(path.join(dir,'proofs',h+'.json'),bytes);atomic(sf,json({...st,proofHash:h}));const before=fs.readFileSync(sf,'utf8');assert.throws(()=>migrateReconstructionReview(root,key,{author,reason:'not allowed'}),/cannot change/);assert.equal(fs.readFileSync(sf,'utf8'),before);
 });

test('lean generation keeps full parent and literal guards; independent review still receives every essential',async()=>{
 const root=fixture({automatic:false}),before=originals(root),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'lean proposal contract test'});
 const observed=[];const probe=async r=>{observed.push(r);return invoke(r);};await run(root,{invoke:probe});assert.equal((await run(root,{invoke:probe})).accepted,1);
 const gen=observed.find(r=>r.kind==='generation'),review=observed.find(r=>r.kind==='evidence-review');assert.deepEqual(Object.keys(gen.input),['binding','jobs']);assert.equal(gen.input.binding.personaHash,hash(persona));assert.equal(gen.input.jobs[0].parentText,parent);assert.equal(gen.input.jobs[0].essentialContent,undefined);assert.deepEqual(gen.input.jobs[0].parentAnchors,[]);assert.equal(gen.input.jobs[0].maxAnchorRefs,0);assert.ok(gen.input.jobs[0].requiredPhrases.some(p=>p.quote.includes('有点开心')));assert.ok(review.input.requirements.some(r=>r.quote.includes('开心')));assert.ok(review.input.requirements.some(r=>r.quote.includes('胸针')));assert.equal(originals(root),before);assert.equal(reconstructionStore(root).automatic,false);
});

test('verified generation truncation retains exact parent at next phase without generating again',async()=>{
 const root=fixture({automatic:false}),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'interruption recovery test'});await run(root);let generations=0;
 const cut=async r=>{if(r.kind!=='generation')return invoke(r);generations++;const finish={kind:'length'};atomic(path.join(r.auditDir,'reconstruction-generation-input.json'),json({system:r.system,input:r.input}));atomic(path.join(r.auditDir,'reconstruction-generation-output.json'),json({text:'',finish}));atomic(path.join(r.auditDir,'reconstruction-generation-budget.json'),json({error:'length'}));throw Error('incomplete maintenance model response: '+JSON.stringify(finish));};
 await run(root,{invoke:cut});assert.equal(reconstructionStore(root).records.length,0);const st=readJson(stateFile(root)),old=fs.readFileSync(rootPath(root,'attempts/'+st.token+'/generation/reconstruction-generation-output.json'));
 const r=await run(root,{invoke:cut,now:()=>NOW+DAY});assert.equal(r.accepted,0);assert.equal(r.unchanged,1);assert.equal(generations,1);assert.equal(reconstructionStore(root).records.length,0);assert.equal(readJson(stateFile(root)).state,'UNCHANGED');assert.equal(r.compression.savedChars,0);assert.deepEqual(fs.readFileSync(rootPath(root,'attempts/'+st.token+'/generation/reconstruction-generation-output.json')),old);assert.equal(reconstructionStore(root).automatic,false);
});
test('error text without saved generation evidence never authorizes early retention',async()=>{
 const root=fixture({automatic:false}),key=reconstructionPlan(root)[0].key;queueReconstruction(root,key,{author,model,reason:'missing proof test'});await run(root);let calls=0;const cut=async r=>{if(r.kind!=='generation')return invoke(r);calls++;throw Error('incomplete maintenance model response: {"kind":"length"}');};await run(root,{invoke:cut});await run(root,{invoke:cut,now:()=>NOW+DAY});assert.equal(calls,2);assert.equal(reconstructionStore(root).records.length,0);
});

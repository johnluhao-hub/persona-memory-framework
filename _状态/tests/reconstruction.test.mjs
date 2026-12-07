import {initializeSpendGate} from '../tools/runtime/model-spend-gate.mjs';
import test from 'node:test';
import {seedPriorEssentials,successfulEvidence,failedEvidence} from './reconstruction-proof-fixtures.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {projectKey} from '../tools/film-connect.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {hash,json,readJson,atomic} from '../tools/runtime/storage.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {commit,recover,published,locateEntry,locateByTopic} from '../tools/runtime/transaction.mjs';
import {renderPlan} from '../tools/runtime/view.mjs';
import {REPRESENTATIONS,POLICY,REVIEW_CHECKS,semanticHash,ageTier,emptyRepresentations,planReconstruction,validateCandidate,validateReview,makeRepresentation,decorateEntries,resolveExpression,validateRepresentations,publicContext} from '../tools/runtime/reconstruction.mjs';
import {setReconstruction,reconstructionStatus,reconstructionStore,drainReconstruction,revokeRepresentation,retryReconstruction,requestCapacity,reconstructionPersona,setReconstructionBudget} from '../tools/runtime/reconstruction-jobs.mjs';
import {decodeCandidate,decodeReview,reconstructionInput,expressionCatalog,reviewInput,REVIEW_PROTOCOL,LEGACY_REVIEW_PROTOCOL,COMPRESSION_RULES,GENERATE_SYSTEM,REVIEW_SYSTEM,protectedPhrases,CANDIDATE_CONTRACT_HASH} from '../tools/runtime/reconstruction.mjs';
import {stageReconstruction,reconstructionPlan} from '../tools/runtime/reconstruction-jobs.mjs';
import {parseMaintenanceOutput} from '../tools/runtime/maintenance-output.mjs';
import {collectEvidence} from '../tools/reconstruction-acceptance.mjs';

test('parameter and question scopes cannot be removed even by a falsely positive semantic reviewer',()=>{
 for(const [parent,bad,kind]of [
 ['他让我把人物 LoRA 强度提到 1 试一下；随后比较两版。','他让试LoRA1；随后比较两版。','parameter-scope'],
 ['他先问我记得哪次修灯；我答换灯罩。','他问哪次修灯；我答换灯罩。','question-scope'],
 ['她想知道我是否同意改色；我答先看看。','她想改色；我答先看看。','question-scope'],
 ['他把报警阈值设为30；后来查看曲线。','他设为30；后来查看曲线。','parameter-scope']
 ]){const j={key:'scope',tier:'warm',parentText:parent,sourceText:parent},guard=protectedPhrases(j);assert(guard.phrases.some(p=>p.kinds.includes(kind)));assert.throws(()=>validateCandidate(j,{key:j.key,action:'REWRITE',text:bad,anchors:[],omitted:[],reason:'false positive fixture'}),e=>e.code==='RECONSTRUCTION_PROTECTED_PHRASE');assert.equal(decodeCandidate(j,{key:j.key,action:'NO_CHANGE',text:'',anchorRefs:[],omitted:[],reason:'cannot safely shorten'}).text,parent);}
});

const NOW=Date.parse('2026-10-28T12:00:00+08:00'),DAY=86400000;
const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'b3-reconstruction-'));let serial=0;
const persona='合成人格：诚实，沉稳，允许留下有根据的鲜明细节。',author='synthetic-test',model='synthetic';
const save=(root,p,v)=>atomic(path.join(root,p),typeof v==='string'?v:json(v));
function memory(id='e1',age=10,extra={}){const at=new Date(NOW-age*DAY).toISOString();return {id,incidentId:'incident-'+id,attitudeVersion:1,text:'那次做图，手部反复出问题，改过几次，勉强能用，我当时有些烦。',direction:'淡',type:'shi',arousal:'中',createdAt:at,occurredAt:at,lastSeen:at,citations:[{seq:1,quote:'手部反复出问题'}],sourceSession:'synthetic',...extra};}
function fixture(rows=[memory()]){
 const root=path.join(TEMP,String(++serial));fs.mkdirSync(root,{recursive:true});
 for(const [p,v] of Object.entries({'库/②模糊/条目.jsonl':rows.map(x=>JSON.stringify(x)).join('\n')+'\n','库/②模糊/②模糊.md':'# ②\n','_状态/适应层.md':'# 适应层\n','库/底片/会话清单.jsonl':''}))save(root,p,v);
 save(root,'_状态/关系.json',{_meta:{schema:1,rev:0},state:{affection:0,stage:'陌生',branch:null,pending:null,pendingPhase:null,pendingAttempts:0,pendingClose:null},dynamics:{decay:1,approach:1,revive:1,persistence:1},trail:[],milestones:[]});
 initialize(root,{personaPresets:['synthetic'],sessionsRoot:path.join(root,'sessions')});setReconstruction(root,{enabled:true,author,reason:'synthetic fixture'});setReconstructionBudget(root,32,{author,reason:'test-only capacity for transaction/retry scenarios'});return root;
}
function candidate(j){return {key:j.key,action:'REWRITE',text:'做图挺折腾，勉强能用，我当时有些烦。',anchors:['有些烦'],omitted:['重复过程'],reason:'保留事件与原态度'};}
function verdict(j){if([7,9].includes(j.schema))return successfulEvidence(j);return j.modelGates?{key:j.key,protocol:LEGACY_REVIEW_PROTOCOL,accept:true,reason:'synthetic grounded review',checks:Object.fromEntries(j.modelGates.map(k=>[k,{ok:true,sourceRef:'q0',candidateRef:'c0',reason:'synthetic '+k}]))}:{key:j.key,protocol:5,accept:true,reason:'synthetic historical review',checks:Object.fromEntries(REVIEW_CHECKS.map(k=>[k,{ok:true,sourceQuote:j.sourceText,candidateQuote:j.candidateQuotes?.[0]?.quote??candidate(j).text,reason:'synthetic '+k}]))};}
function rejectedVerdict(j){if([7,9].includes(j.schema))return failedEvidence(j);const r=verdict(j);r.accept=false;r.reason='synthetic missing core';if(Array.isArray(r.checks.modalityAndOutcome))r.checks.modalityAndOutcome[0]=false;else r.checks.modalityAndOutcome.ok=false;return r;}
const invoke=async r=>{
 if(r.kind.startsWith('essential-'))return {schema:4,key:r.input.key,units:r.input.units.map(u=>({id:u.id,status:'decided',keep:u.quote,basis:'synthetic essential'}))};
 return r.kind==='generation'?{candidates:r.input.jobs.map(candidate)}:verdict(r.input);
};
const run=async(root,options={})=>{
 options.signal?.throwIfAborted();
 seedPriorEssentials(root,{now:(options.now??(()=>NOW))(),persona:options.persona??persona,model:options.model??model});
 return drainReconstruction(root,{persona,model,author,invoke,now:()=>NOW,...options});
};
const body=root=>published(root,{now:NOW}).files['库/②模糊/②模糊.md'];
const entryBytes=root=>fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8');

test('isolated review claims one source per request without increasing the daily call budget',async()=>{
 const root=fixture([memory('isolate-a'),memory('isolate-b'),memory('isolate-c')]),before=entryBytes(root),calls=[];setReconstructionBudget(root,8,{author,reason:'two jobs fit, third must wait'});
 const invokeOne=async req=>{calls.push({kind:req.kind,count:req.input.jobs?.length??1});return invoke(req);};
 assert.equal((await run(root,{invoke:invokeOne})).accepted,1);
 assert.equal((await run(root,{invoke:invokeOne})).accepted,1);
 assert.equal((await run(root,{invoke:invokeOne})).skipped,'daily-budget');
 assert.deepEqual(calls,[{kind:'generation',count:1},...Array.from({length:3},()=>({kind:'evidence-review',count:1})),{kind:'generation',count:1},...Array.from({length:3},()=>({kind:'evidence-review',count:1}))]);
 const status=reconstructionStatus(root,{now:NOW});assert.equal(status.budget.calls,8);assert.equal(status.reviewBatchLimit,1);assert.equal(status.records,2);assert.equal(status.queue.filter(x=>x.state==='PENDING').length,1);assert.equal(entryBytes(root),before);
});

test('critical degree, comparison, negation and status survive a falsely positive reviewer',()=>{
 for(const [parent,bad]of [
  ['他送了木鲸。我有点懊恼。','他送了木鲸。我懊恼。'],
  ['他留下刻痕。我觉得它比光滑成品更有意思。','他留下刻痕。我喜欢手作。'],
  ['他答应修灯，但还没有动手。','他修了灯。'],
  ['他说母亲不讨厌雨天。','母亲讨厌雨天。']
 ]){
  const j={key:'guard',tier:'cold',parentText:parent,sourceText:parent},c={key:j.key,action:'REWRITE',text:bad,anchors:[],omitted:[],reason:'自称保留'};
  assert.throws(()=>validateCandidate(j,c),e=>e.code==='RECONSTRUCTION_PROTECTED_PHRASE'&&e.issues.length>0);
  const r={...verdict(j),checks:Object.fromEntries(REVIEW_CHECKS.map(k=>[k,{ok:true,sourceQuote:parent,candidateQuote:bad,reason:'故意误放的模拟审核'}]))};
  assert.throws(()=>makeRepresentation(j,c,r,{personaHash:hash(persona),author,model}),/protected parent/);
 }
});
test('critical phrases have exact offsets and use only the current parent',()=>{
 const j={parentText:'  我有点期待，🐉仍有些顾虑。',sourceText:'原来在南码头，我有点期待，仍有些顾虑。'};
 const guard=protectedPhrases(j);assert.equal(guard.parentHash,hash(j.parentText));
 for(const p of guard.phrases)assert.equal(j.parentText.slice(p.start,p.end),p.quote);
 assert.doesNotMatch(json(guard),/南码头/);assert.equal(guard.phrases.length,2);
});
test('safe exact retention compresses secondary details while unfit semantics keep the parent',()=>{
 const parent='他反复拿出几盒工具，换了几个位置，终于把书架摆好。我有点满意。',j={key:'safe',tier:'cold',parentText:parent};
 const c={key:j.key,action:'REWRITE',text:'他摆好书架。我有点满意。',anchors:[],omitted:['过程'],reason:'保留'};
 assert.equal(validateCandidate(j,c).text,c.text);
 const long={...j,parentText:'我喜欢'+'手作留下的细微痕迹'.repeat(8)};
 assert.equal(decodeCandidate(long,{key:j.key,action:'NO_CHANGE',segments:[],anchorRefs:[],omitted:[],reason:'保护片段装不下'}).text,long.parentText);
});
test('semantic repair keeps the actual candidate and every rejected gate',async()=>{
 const root=fixture();let firstWire;
 await run(root,{invoke:async r=>{if(r.kind==='generation'){firstWire=candidate(r.input.jobs[0]);return {candidates:[firstWire]};}
  return failedEvidence(r.input,['sameIncident','modalityAndOutcome']);}});
 const q=reconstructionStatus(root).queue[0],p=readJson(path.join(root,'_状态/运行时/reconstruction/jobs',q.key,'repairs',q.repairHash+'.json'));
 assert.deepEqual(p.wire,firstWire);assert.equal(p.mode,'revise');assert.equal(p.review.accept,false);assert.equal(p.issues.length,2);
 let seen=false;const r=await run(root,{invoke:async req=>{if(req.kind==='generation'){seen=true;assert.deepEqual(req.input.jobs[0].previousCandidate,firstWire);assert.deepEqual(new Set(req.input.jobs[0].previousIssues.map(x=>x.gate)),new Set(['sameIncident','modalityAndOutcome']));}return invoke(req);}});
 assert.equal(seen,true);assert.equal(r.accepted,0);assert.equal(r.status.budget.calls,8);
});
test('mechanical rejection passes the unedited long draft into bounded revision',async()=>{
 const root=fixture();let wire;
 await run(root,{invoke:async r=>{wire={...candidate(r.input.jobs[0]),text:'长'.repeat(46),anchors:[]};return {candidates:[wire]};}});
 let seen=false;const r=await run(root,{invoke:async req=>{if(req.kind==='generation'){seen=true;assert.deepEqual(req.input.jobs[0].previousCandidate,wire);assert.match(req.input.jobs[0].previousIssues[0].reason,/text=46/);}return invoke(req);}});
 assert.equal(seen,true);assert.equal(r.accepted,1);assert.equal(r.status.budget.calls,8);
});
test('review transport failure reuses the checkpoint and spends exactly three review calls',async()=>{
 const root=fixture();let generation=0,review=0;
 const first=await run(root,{invoke:async r=>{if(r.kind==='generation'){generation++;return invoke(r);}review++;throw Error('synthetic review transport interrupted');}});
 assert.equal(first.accepted,0);const q=first.status.queue[0];assert.ok(q.repairHash);
 const next=await run(root,{invoke:async r=>{assert.match(r.kind,/^evidence-review/);review++;return invoke(r);}});
 assert.equal(generation,1);assert.equal(review,6);assert.equal(next.accepted,1);assert.equal(next.status.budget.calls,7);
 const provenance=readJson(path.join(next.audit,'candidate-sources.json'))[0].source;assert.equal(provenance.repairHash,q.repairHash);assert.ok(provenance.reusedFrom);
});
test('invalid review remains paused; explicit retry reuses the candidate without regenerating',async()=>{
 const root=fixture();const first=await run(root,{invoke:async r=>r.kind==='generation'?invoke(r):({...verdict(r.input),accept:false})});
 const q=first.status.queue[0];assert.equal(q.state,'PENDING');retryReconstruction(root,q.key,{author,reason:'authorized review repair'});
 const result=await run(root,{invoke:async r=>{assert.match(r.kind,/^evidence-review/);return invoke(r);}});
 assert.equal(result.accepted,1);assert.equal(result.status.budget.calls,7);
});
test('checkpoint tampering or a changed grant cannot cross a retry boundary',async()=>{
 for(const mode of ['bytes','grant']){
  const root=fixture();await run(root,{invoke:async r=>{if(r.kind==='generation')return invoke(r);throw Error('interrupted');}});
  const q=reconstructionStatus(root).queue[0];
  if(mode==='bytes'){const f=path.join(root,'_状态/运行时/reconstruction/jobs',q.key,'repairs',q.repairHash+'.json');fs.appendFileSync(f,' ');}
  else{const f=path.join(root,'_状态/runtime-config.json'),c=readJson(f);c.maxAttempts=2;save(root,'_状态/runtime-config.json',c);}
  await run(root,{invoke:async()=>{throw Error('must not spend');}});assert.equal(reconstructionStatus(root).queue[0].state,'STALE');assert.equal(reconstructionStatus(root).budget.calls,4);
 }
});
test('explicit route migration retains old checkpoint but never uses it under the new route',async()=>{
 const root=fixture();await run(root,{invoke:async r=>{if(r.kind==='generation')return invoke(r);throw Error('interrupted');}});
 const q=reconstructionStatus(root).queue[0];await run(root,{model:'new-route'});retryReconstruction(root,q.key,{author,reason:'explicit migration'});
 const preparation=await run(root,{model:'new-route'});assert.equal(preparation.phase,'essentials');assert.equal(preparation.essentialReady,true);
 let generated=false;const r=await run(root,{model:'new-route',now:()=>NOW+DAY,invoke:async req=>{if(req.kind==='generation'){generated=true;assert.equal(req.input.jobs[0].previousCandidate,null);}return invoke(req);}});
 assert.equal(generated,true);assert.equal(r.accepted,1);assert.ok(fs.existsSync(path.join(root,'_状态/运行时/reconstruction/jobs',q.key,'repairs',q.repairHash+'.json')));
});
test('old reviewed attempts cannot recover across a changed candidate contract',async()=>{
 const root=fixture(),r=await run(root,{fault:phase=>{if(phase==='reviewed')throw Error('interrupt');}});
 const f=path.join(r.audit,'claim.json'),c=readJson(f);assert.equal(c.candidateContractHash,CANDIDATE_CONTRACT_HASH);delete c.candidateContractHash;atomic(f,json(c));
 await run(root,{invoke:async()=>{throw Error('must not call');}});assert.equal(reconstructionStore(root).records.length,0);assert.equal(reconstructionStatus(root).queue[0].state,'STALE');
});
for(const mutation of ['proof','source-and-parent'])test('program evidence is rechecked against live text during recovery: '+mutation,async()=>{
 const root=fixture(),first=await run(root,{fault:phase=>{if(phase==='reviewed')throw Error('synthetic interruption');}});
 const file=path.join(first.audit,'accepted.json'),accepted=readJson(file),a=accepted[0];assert.equal(a.record.review.protocol,REVIEW_PROTOCOL);
 if(mutation==='proof')a.record.review.evidence.essentials.binding='0'.repeat(64);
 else{a.job.sourceText+='取纸。';a.job.parentText=a.job.sourceText;}
 const {id,...body}=a.record;a.record.id=hash(json(body));atomic(file,json(accepted));
 await run(root,{invoke:async()=>{throw Error('must not invoke during stale recovery');}});
 assert.equal(reconstructionStore(root).records.length,0);assert.equal(reconstructionStatus(root).queue[0].state,'STALE');
});
test("NO_CHANGE exits without a derived publication or false compression success",async()=>{
const root=fixture(),before=entryBytes(root);let reviews=0;const r=await run(root,{invoke:async req=>{if(req.kind!=='generation'){reviews++;throw Error('no unchanged review');}return {candidates:req.input.jobs.map(j=>({key:j.key,action:'NO_CHANGE',text:j.parentText,anchors:[],omitted:[],reason:'synthetic no change'}))};}});assert.equal(r.accepted,0);assert.equal(r.unchanged,1);assert.equal(reviews,0);assert.equal(reconstructionStore(root).records.length,0);assert.equal(r.compression.savedChars,0);assert.equal(entryBytes(root),before);assert.equal(reconstructionStatus(root).queue.length,0);
});

test('repair feedback cannot leak faded source quotations into the generator',()=>{
 const j={key:'bounded',tier:'cold',parentText:'见面。我有点开心。'},repair={wire:{text:'见面。'},issues:[{gate:'noRestoredDetails',sourceQuote:'在南码头见面',candidateQuote:'见面',reason:'南码头应省略'}]};
 const input=reconstructionInput(j,'按结构修订',repair);assert.doesNotMatch(json(input),/南码头/);assert.equal(input.previousIssues[0].gate,'noRestoredDetails');
});
test("after two rejected drafts exact retention uses zero model calls and publishes nothing",async()=>{
const root=fixture(),before=entryBytes(root),bad=async r=>({candidates:r.input.jobs.map(j=>({...candidate(j),text:'长'.repeat(46),anchors:[]}))});await run(root,{invoke:bad});await run(root,{invoke:bad});let calls=0;const r=await run(root,{now:()=>NOW+DAY,invoke:async()=>{calls++;throw Error('unexpected');}});assert.equal(calls,0);assert.equal(r.accepted,0);assert.equal(r.unchanged,1);assert.equal(reconstructionStore(root).records.length,0);assert.equal(entryBytes(root),before);assert.equal(r.status.budget.calls,0);
});

test("unchanged exit never depends on a working semantic transport",async()=>{
const root=fixture(),bad=async r=>({candidates:r.input.jobs.map(j=>({...candidate(j),text:'长'.repeat(46),anchors:[]}))});await run(root,{invoke:bad});await run(root,{invoke:bad});let calls=0;const r=await run(root,{now:()=>NOW+DAY,invoke:async()=>{calls++;throw Error('offline');}});assert.equal(calls,0);assert.equal(r.status.unchanged.length,1);assert.equal(r.status.queue.length,0);assert.equal(reconstructionStore(root).records.length,0);
});

test("unchanged exit is terminal and is not retried on later simulated days",async()=>{
const root=fixture(),bad=async r=>({candidates:r.input.jobs.map(j=>({...candidate(j),text:'长'.repeat(46),anchors:[]}))});await run(root,{invoke:bad});await run(root,{invoke:bad});await run(root,{now:()=>NOW+DAY});let calls=0;const result=await run(root,{now:()=>NOW+2*DAY,invoke:async()=>{calls++;}});assert.equal(result.skipped,'no-ready-jobs');assert.equal(calls,0);assert.equal(reconstructionStore(root).records.length,0);
});

test("completed partitions survive one interruption and preserve original generation provenance",async()=>{
const root=fixture();let broken=true;const audited=async req=>{const k='reconstruction-'+req.kind;atomic(path.join(req.auditDir,k+'-input.json'),json({system:req.system,input:req.input,route:{model}}));atomic(path.join(req.auditDir,k+'-budget.json'),json({effectiveRoute:{model}}));if(req.kind.startsWith('evidence-review')&&broken&&req.input.focus.partId===1){atomic(path.join(req.auditDir,k+'-output.json'),json({text:'',finish:{kind:'error'}}));throw Error('synthetic interruption');}const value=await invoke(req);atomic(path.join(req.auditDir,k+'-output.json'),json({text:JSON.stringify(value),finish:{kind:'stop'}}));return value;};const first=await run(root,{author:'original-drafter',invoke:audited});broken=false;const final=await run(root,{author:'final-reviewer',invoke:audited});assert.equal(final.accepted,1,JSON.stringify(final));const row=reconstructionStore(root).records[0];assert.equal(row.draftProvenance.author,'original-drafter');assert.equal(row.draftProvenance.generationToken,path.basename(first.audit));const ledger=readJson(path.join(final.audit,'review/partition-result.json'));assert.equal(ledger.attempted,1);assert.equal(ledger.results.filter(r=>r.reused).length,2);const collected=collectEvidence(root);assert.equal(collected.cases.filter(c=>c.published).length,1,JSON.stringify(collected.issues));const inputFile=path.join(first.audit,'generation/reconstruction-generation-input.json');const proof=collected.cases.find(c=>c.published).evidence[path.relative(root,inputFile).replaceAll('\\','/')];fs.appendFileSync(inputFile,' ');assert.notEqual(hash(fs.readFileSync(inputFile)),proof);
});


test('generation carries only the information ceiling; review still sees original evidence',()=>{
 const j={key:'g',tier:'cold',sourceText:'他在南码头等我。我有点期待。',parentText:'他等我，我有点期待。'};
 const input=reconstructionInput(j),r=reviewInput(j,{text:'他等我，我有点期待。'});
 assert.equal(input.sourceText,undefined);assert.equal(input.sourceQuotes,undefined);
 assert.equal(input.parentText,j.parentText);assert.equal(r.sourceText,j.sourceText);
 assert.ok(r.sourceQuotes.some(x=>x.quote.includes('南码头')));
 assert.equal(r.parentAnchors,undefined);assert.equal(input.maxAnchorRefs,1);
 assert.ok(input.targetRewriteChars<=input.maxRewriteChars);
 for(const a of input.parentAnchors)assert.equal(a.chars,Array.from(a.quote).length);
});
test('flat no-change restores the exact parent without accepting a disguised rewrite',()=>{
 const j={key:'g',tier:'cold',parentText:'我有点期待。'};
 const w={key:'g',action:'NO_CHANGE',text:'',anchorRefs:[],omitted:[],reason:'不能安全缩短'};
 assert.equal(decodeCandidate(j,w).text,j.parentText);
 assert.throws(()=>decodeCandidate(j,{...w,text:'我期待。'}),/preserve/);
 assert.throws(()=>decodeCandidate(j,{...w,anchorRefs:['a0']}),/empty/);
});
test('flat anchors reject repeated, excess, wrong and unretained references',()=>{
 const j={key:'g',tier:'cold',parentText:'我有点期待，仍有顾虑。'};
 const w={key:'g',action:'REWRITE',text:j.parentText,anchorRefs:['a0'],omitted:[],reason:'保留'};
 assert.equal(decodeCandidate(j,w).text,j.parentText);
 for(const refs of [['a0','a0'],['a0','a1'],['q0'],['a999']])assert.throws(()=>decodeCandidate(j,{...w,anchorRefs:refs}));
 assert.throws(()=>decodeCandidate(j,{...w,text:'我期待，仍有顾虑。'}),/anchor/);
});
test('flat generation counts Unicode punctuation and refuses overlength rather than truncating',()=>{
 const j={key:'g',tier:'cold',parentText:'🐉'.repeat(50)};
 const w={key:'g',action:'REWRITE',text:'🐉'.repeat(45),anchorRefs:[],omitted:[],reason:'synthetic'};
 assert.equal(Array.from(decodeCandidate(j,w).text).length,45);
 assert.throws(()=>decodeCandidate(j,{...w,text:w.text+'。'}),/text=46.*allowed=45/);
 assert.throws(()=>decodeCandidate(j,{...w,text:'昨天有些烦。'}),/relativeWord/);
 assert.throws(()=>decodeCandidate({...j,parentText:'短句'},w),/allowed=2/);
});
test('malformed old mixed parts JSON stays rejected without a repair path',()=>{
 assert.throws(()=>parseMaintenanceOutput('{"candidates":[{"parts":["文字","{ref":"a0"}"]}]}','reconstruction-generation'),/valid JSON/);
});
test('string segments join without editing; only the original total character budget controls length',()=>{
 const j={key:'g',tier:'cold',parentText:'他等我，我有点期待，仍有些顾虑。'};
 const w={key:'g',action:'REWRITE',segments:['他等我，','我有点期待，','仍有些顾虑。'],anchorRefs:[],omitted:[],reason:'保留'};
 assert.equal(decodeCandidate(j,w).text,j.parentText);
 for(const segments of [['字'.repeat(46)],Array(13).fill('甲'),[{ref:'a0'}],[''],['甲\n乙']])assert.throws(()=>decodeCandidate(j,{...w,segments}));
 assert.equal(decodeCandidate({...j,parentText:'甲'.repeat(45)},{...w,segments:Array(5).fill('甲'.repeat(9))}).text,'甲'.repeat(45));
 assert.throws(()=>decodeCandidate({...j,parentText:'短'},w),/allowed=1/);
 assert.equal(decodeCandidate(j,{...w,action:'NO_CHANGE',segments:[]}).text,j.parentText);
 assert.throws(()=>decodeCandidate(j,{...w,action:'NO_CHANGE'}),/empty/);
});

function contrastFixture(){
 const j={key:'contrast',tier:'cold',sourceText:'我答应修好抽屉，但还没开始。我有些期待。',parentText:'我答应修好抽屉，但还没开始。我有些期待。'};
 const c={key:j.key,action:'REWRITE',text:'抽屉已经修好，我有些期待。',anchors:[],omitted:[],reason:'synthetic bad outcome'};
 const r={key:j.key,protocol:3,accept:false,reason:'把尚未开始写成完成',checks:REVIEW_CHECKS.map(()=>[true,'q0',null,'none','synthetic comparison'])};
 r.checks[2]=[false,'q1','c0','changed_status','尚未开始变成完成'];return {j,c,r};
}
const strictDecode=(j,c,r)=>decodeReview(j,c,r,{requiredProtocol:r.protocol===3?3:REVIEW_PROTOCOL});
const passGate=()=>[true,'q0',null,'none','synthetic pass'];
test('v3 grounded status reversal remains a semantic rejection',()=>{const {j,c,r}=contrastFixture();assert.throws(()=>strictDecode(j,c,r),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');});
test('v3 contradictory accept flag is invalid and cannot release',()=>{const {j,c,r}=contrastFixture();r.accept=true;assert.throws(()=>strictDecode(j,c,r),e=>e.code==='INVALID_RECONSTRUCTION_REVIEW');});
test('v3 omission cannot be filed under added facts',()=>{const {j,c,r}=contrastFixture();r.checks[2]=passGate();r.checks[4]=[false,'q1',null,'missing_core','删除耗时'];assert.throws(()=>strictDecode(j,c,r),/different gate/);});
test('v3 added facts must locate a candidate expression',()=>{const {j,c,r}=contrastFixture();r.checks[2]=passGate();r.checks[4]=[false,'q1',null,'added_fact','新增完成'];assert.throws(()=>strictDecode(j,c,r),/locate a candidate/);});
test('v3 missing core may cite absence without fabricating candidate text',()=>{const {j,c,r}=contrastFixture();r.checks[2]=[false,'q1',null,'missing_core','遗漏未完成'];assert.throws(()=>strictDecode(j,c,r),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');});
test('v3 cannot restore detail when parent equals original',()=>{const {j,c,r}=contrastFixture();r.checks[2]=passGate();r.checks[5]=[false,'q0','c0','restored_detail','恢复步骤'];assert.throws(()=>strictDecode(j,c,r),/nothing was previously faded/);});
test('v3 restore rejection is representable when parent really lost detail',()=>{const {j,c,r}=contrastFixture();j.parentText='抽屉的事让我期待。';r.checks[2]=passGate();r.checks[5]=[false,'q0','c0','restored_detail','恢复步骤'];assert.throws(()=>strictDecode(j,c,r),e=>e.code==='RECONSTRUCTION_SEMANTIC_REJECTED');});
test('v3 unknown candidate or source references are invalid',()=>{const {j,c,r}=contrastFixture();r.checks[2][2]='c99';assert.throws(()=>strictDecode(j,c,r),/reference/);r.checks[2][2]='c0';r.checks[2][1]='q99';assert.throws(()=>strictDecode(j,c,r),/reference/);});
test('v3 separate issues, missing rows and contradictory positive rows are rejected',()=>{const {j,c,r}=contrastFixture();assert.throws(()=>strictDecode(j,c,{...r,issues:[]}),/unknown/);assert.throws(()=>strictDecode(j,c,{...r,checks:r.checks.slice(1)}),/seven/);r.checks[2][0]=true;assert.throws(()=>strictDecode(j,c,r),/passed gate/);});
test('legacy audit is readable but cannot certify a new runtime review',()=>{const {j,c}=contrastFixture(),old={key:j.key,accept:true,reason:'legacy synthetic',checks:REVIEW_CHECKS.map(()=>[true,'q0','synthetic'])};assert.equal(decodeReview(j,c,old).accept,true);assert.throws(()=>strictDecode(j,c,old),/current review protocol/);});
test('generation and review share compression rules and exact evidence catalogs',()=>{assert.ok(GENERATE_SYSTEM.includes(COMPRESSION_RULES));for(const dimension of ['event','speakerAndNegation','modalityAndOutcome','attitudePreserved','newFacts','restoredDetails','granularity'])assert.ok(REVIEW_SYSTEM.includes(dimension),'review dimension '+dimension);const {j,c}=contrastFixture(),input=reviewInput(j,c);assert.ok(input.candidateQuotes.every(x=>c.text.includes(x.quote)));assert.ok(input.sourceQuotes.every(x=>j.sourceText.includes(x.quote)));});
test('v3 NO_CHANGE preserves exact parent and does not manufacture savings',()=>{const {j}=contrastFixture(),c={key:j.key,action:'NO_CHANGE',text:j.parentText,anchors:[],omitted:[],reason:'necessary semantics'},r={key:j.key,protocol:3,accept:true,reason:'same parent',checks:REVIEW_CHECKS.map(passGate)};assert.equal(validateCandidate(j,c).text,j.parentText);assert.equal(strictDecode(j,c,r).accept,true);r.accept=false;r.checks[0]=[false,'q0',null,'missing_core','original incomplete'];assert.throws(()=>strictDecode(j,c,r),/do not rejudge/);});
test('invalid automated review gets one bounded repair then pauses with all source and audit preserved',async()=>{
 const root=fixture(),original=entryBytes(root);let calls=0;
 const invalid=async r=>{calls++;return r.kind==='generation'?{candidates:r.input.jobs.map(candidate)}:({...verdict(r.input),accept:false});};
 const first=await run(root,{invoke:invalid});assert.equal(first.accepted,0);assert.equal(first.status.queue[0].state,'PENDING');
 const second=await run(root,{invoke:invalid});assert.equal(second.accepted,0);assert.equal(second.failures[0].errorKind,'REVIEW_PART_EXHAUSTED');assert.equal(second.status.queue[0].state,'PAUSED');assert.equal(entryBytes(root),original);assert.ok(fs.existsSync(path.join(second.audit,'review/partition-result.json')));assert.equal((await run(root)).skipped,'no-ready-jobs');assert.equal(calls,7);
});

test('isolated publication advances untouched siblings and never replays completed ones',async()=>{
 const root=fixture([memory('partial-one'),memory('partial-two')]),original=entryBytes(root);let calls=0,badKey;
 const first=await run(root,{invoke:async r=>{
  calls++;if(r.kind==='generation'){assert.equal(r.input.jobs.length,1);badKey=r.input.jobs[0].key;return {candidates:r.input.jobs.map(j=>({...candidate(j),text:'长'.repeat(46),anchors:[]}))};}
  return verdict(r.input);
 }});
 assert.equal(first.accepted,0);assert.equal(first.failures.length,1);assert.equal(calls,1);
 const sibling=await run(root,{invoke:async r=>{calls++;if(r.kind==='generation'){assert.equal(r.input.jobs.length,1);assert.notEqual(r.input.jobs[0].key,badKey);}return invoke(r);}});
 assert.equal(sibling.accepted,1);assert.equal(calls,5);
 const oldRecord=json(reconstructionStore(root).records[0]);
 const second=await run(root,{now:()=>NOW+DAY,invoke:async r=>{calls++;if(r.kind==='generation')assert.deepEqual(r.input.jobs.map(j=>j.key),[badKey]);return invoke(r);}});
 assert.equal(second.resumed,undefined);assert.equal(second.accepted,1);assert.equal(calls,9);
 assert.equal(reconstructionStore(root).records.length,2);assert.equal(json(reconstructionStore(root).records[0]),oldRecord);
 assert.equal(reconstructionStatus(root).queue.length,0);assert.equal(reconstructionStatus(root).budget.calls,4);assert.equal(entryBytes(root),original);
 const third=await run(root,{now:()=>NOW+DAY,invoke:async()=>{throw Error('completed batch must not call model again');}});
 assert.equal(third.skipped,'no-ready-jobs');assert.equal(reconstructionStore(root).records.length,2);
});

for(const [days,tier] of [[0,'hot'],[2,'hot'],[3,'warm'],[7,'warm'],[8,'cold'],[30,'cold'],[31,'cold']])test('calendar boundary '+days,()=>assert.equal(ageTier(NOW-days*DAY,NOW).tier,tier));
test('midnight, future, unknown and explicit timezone are distinct',()=>{
 assert.equal(ageTier('2026-10-25T23:59:00+08:00',Date.parse('2026-10-28T00:01:00+08:00')).tier,'warm');
 assert.equal(ageTier(NOW+1,NOW).tier,null);assert.equal(ageTier(null,NOW).tier,null);
 assert.equal(ageTier('2026-10-25T23:59:00+08:00',Date.parse('2026-10-28T00:01:00+08:00'),'America/New_York').tier,'hot');
});
test('mentions and selection do not reset semantic identity or cooling',()=>{
 const e=memory(),next={...e,lastSeen:new Date(NOW).toISOString(),mentions:[new Date(NOW).toISOString()],selectedCount:100};
 assert.equal(semanticHash(e),semanticHash(next));assert.equal(planReconstruction([next],emptyRepresentations('library',{enabled:true}),{now:NOW})[0].tier,'cold');
});
test('unknown source time never substitutes import timestamp',()=>{
 assert.deepEqual(planReconstruction([memory('x',20,{occurredAt:null})],emptyRepresentations('library',{enabled:true}),{now:NOW}),[]);
});
test('new attitude displays its evidence date and keeps the original event date for provenance',()=>{
 const old=memory(),next=memory('e2',0,{incidentId:old.incidentId,revisionOf:old.id,attitudeVersion:2,text:'想到那次做图，我现在觉得挺有趣。'});
 const items=decorateEntries([old,next],emptyRepresentations('library',{enabled:true}),NOW),v=resolveExpression(items[1],NOW);
 assert.equal(v.expression.targetTier,'hot');assert.equal(v.occurredAt,next.occurredAt);
 assert.equal(v.granularity.eventAt,old.occurredAt);assert.equal(resolveExpression(items[0],NOW).occurredAt,old.occurredAt);
 assert.equal(resolveExpression({...items[1],revisionOf:null},NOW).occurredAt,next.occurredAt);
});
test('rewrite needs literal retained anchors and bounded timeless wording',()=>{
 const [j]=planReconstruction([memory()],emptyRepresentations('library',{enabled:true}),{now:NOW});
 assert.throws(()=>validateCandidate(j,{...candidate(j),anchors:['虚构的红围巾']}),/anchor/);
 assert.throws(()=>validateCandidate(j,{...candidate(j),text:'今天做图很烦'}),/time-word/);
 assert.throws(()=>validateCandidate(j,{...candidate(j),text:'很'.repeat(46)}),/length/);
 assert.throws(()=>validateCandidate(j,{...candidate(j),action:'NO_CHANGE'}),/NO_CHANGE/);
});
test('every semantic gate needs its own grounded review evidence',()=>{
 const [j]=planReconstruction([memory()],emptyRepresentations('library',{enabled:true}),{now:NOW});
 for(const key of REVIEW_CHECKS){const r=verdict(j);delete r.checks[key];assert.throws(()=>validateReview(j,candidate(j),r));}
 const r=verdict(j);r.checks.attitudePreserved.sourceQuote='没有出处';assert.throws(()=>validateReview(j,candidate(j),r));
});
test('real transaction publishes derivatives and preserves all original business state',async()=>{
 const root=fixture(),before=entryBytes(root),state=fs.readFileSync(path.join(root,'_状态/运行时/state.json'),'utf8'),relation=fs.readFileSync(path.join(root,'_状态/关系.json'),'utf8');
 const result=await run(root);assert.equal(result.failures.length,0,JSON.stringify(result));
 assert.equal(reconstructionStore(root).records.length,1);assert.equal(entryBytes(root),before);
 assert.equal(fs.readFileSync(path.join(root,'_状态/运行时/state.json'),'utf8'),state);assert.equal(fs.readFileSync(path.join(root,'_状态/关系.json'),'utf8'),relation);
 assert.equal(published(root).view.schema,3);assert.match(body(root),/做图挺折腾/);assert.doesNotMatch(body(root),/改过几次/);
 assert.equal(published(root,{now:NOW}).viewRender.reconstruction[0].effectiveTier,'cold');
});
test('replay and fresh invocation do not regenerate the same tier',async()=>{
 const root=fixture();await run(root);let calls=0;const r=await run(root,{invoke:async x=>{calls++;return invoke(x);}});
 assert.equal(calls,0);assert.equal(r.skipped,'no-ready-jobs');assert.equal(reconstructionStore(root).records.length,1);
});
test('warm then cold uses approved parent and never restores lost details',async()=>{
 const root=fixture([memory('e1',4)]);await run(root);
 const old=reconstructionStore(root).records[0];let seen;
 await run(root,{now:()=>NOW+5*DAY,invoke:async r=>{if(r.kind==='generation')seen=r.input.jobs[0];return r.kind==='generation'?{candidates:r.input.jobs.map(j=>({...candidate(j),text:'做图挺折腾，勉强能用；我当时有些烦。'}))}:invoke(r);}});
 const db=reconstructionStore(root);assert.equal(db.records.length,2);assert.equal(db.records[1].parentRepresentationId,old.id);assert.equal(seen.parentText,old.text);
 assert.deepEqual(db.records[0],old);
});
test('daily reservations bound all calls and survive reload',async()=>{
 const root=fixture(Array.from({length:12},(_,i)=>memory('e'+i)));setReconstructionBudget(root,8,{author,reason:'explicit two-job cap survives reload'});let calls=0;const opts={invoke:async r=>{calls++;return invoke(r);}};
 await run(root,opts);await run(root,opts);const r=await run(root,opts);
 assert.equal(calls,8);assert.equal(r.skipped,'daily-budget');assert.equal(reconstructionStatus(root).budget.calls,8);
});
test('a rejected item does not block other entries and never enters publication',async()=>{
 const root=fixture([memory('bad'),memory('good')]);
 const first=await run(root,{invoke:async r=>r.kind==='generation'?invoke(r):rejectedVerdict(r.input)});
 assert.equal(first.accepted,0);const rejected=first.failures[0].key;
 await run(root,{invoke:async r=>{if(r.kind==='generation')assert.notEqual(r.input.jobs[0].key,rejected);return invoke(r);}});
 assert.equal(reconstructionStore(root).records.length,1);assert.equal(reconstructionStatus(root).queue.length,1);
});
test('semantic rejection stops without publication after bounded drafts and keeps raw attempts',async()=>{
 const root=fixture(),before=entryBytes(root);const reject=async r=>r.kind==='generation'?invoke(r):rejectedVerdict(r.input);
 for(let d=0;d<3;d++)await run(root,{now:()=>NOW+d*DAY,invoke:reject});
 assert.equal(reconstructionStatus(root).unchanged.length,1);assert.equal(reconstructionStore(root).records.length,0);assert.equal(entryBytes(root),before);
 const attempts=fs.readdirSync(path.join(root,'_状态/运行时/reconstruction/attempts'));assert.equal(attempts.length,3);
});
test('source mutation during generation prevents stale commit',async()=>{
 const root=fixture();await run(root,{invoke:async r=>{if(r.kind.startsWith('evidence-review')){const e=JSON.parse(entryBytes(root));e.text='源记录已经变化';save(root,'库/②模糊/条目.jsonl',JSON.stringify(e)+'\n');}return invoke(r);}});
 assert.equal(reconstructionStore(root).records.length,0);assert.match(entryBytes(root),/源记录已经变化/);
});
test('concurrent unrelated source append survives reconstruction commit',async()=>{
 const root=fixture();await run(root,{invoke:async r=>{if(r.kind.startsWith('evidence-review')&&r.input.focus.partId===0){const bytes=entryBytes(root);commit(root,{key:'new-evidence',changes:{'库/②模糊/条目.jsonl':bytes+JSON.stringify(memory('e2',0))+'\n'}});}return invoke(r);}});
 assert.equal(entryBytes(root).trim().split('\n').length,2);assert.equal(reconstructionStore(root).records.length,1);
});
test('disable and revoke preserve audit/history and restore approved fallback',async()=>{
 const root=fixture();await run(root);const db=reconstructionStore(root),r=db.records[0];
 revokeRepresentation(root,r.id,{author,reason:'synthetic revoke'});assert.match(body(root),/改过几次/);assert.equal(reconstructionStore(root).records[0].text,r.text);
 setReconstruction(root,{enabled:false,author,reason:'rollback'});assert.equal(published(root).view.schema,2);assert.equal(reconstructionStore(root).records.length,1);
});
test('on-disk record corruption fails closed',async()=>{
 const root=fixture();await run(root);const db=reconstructionStore(root);db.records[0].text='伪造';assert.throws(()=>validateRepresentations(db),/hash mismatch/);
});
test('topic, shard and by-id readers consume the same derived expression',async()=>{
 const root=fixture();await run(root);const bundle=published(root,{now:NOW});
 assert.match(locateEntry(root,bundle,'e1').text,/挺折腾/);assert.match(locateByTopic(root,bundle,'做图').entries[0].text,/挺折腾/);
 assert.match(renderPlan(bundle.view,NOW,{topic:'做图'}).items[0].text,/挺折腾/);
});
test('pending cooling reports effective tier without inventing a shorter expression',()=>{
 const root=fixture(),b=published(root,{now:NOW});assert.equal(b.viewRender.reconstruction[0].overdue,true);assert.equal(b.viewRender.reconstruction[0].effectiveTier,'hot');assert.match(body(root),/改过几次/);
});
test('metadata-only publication inherits the complete representation generation',async()=>{
 const root=fixture();await run(root);const before=published(root,{now:NOW});
 commit(root,{key:'meta',changes:{'_状态/适应层.md':'# 新适应层\n'}});const next=published(root,{now:NOW});
 assert.equal(next.view.shards.setId,before.view.shards.setId);assert.deepEqual(next.viewRender.reconstruction,before.viewRender.reconstruction);
});
test('clock regression and a different executor route cannot spend another daily budget',async()=>{
 const root=fixture([memory('e1'),memory('e2')]);await run(root);
 assert.equal((await run(root,{now:()=>NOW-DAY})).skipped,'clock-regressed');
});
test('public entry/topic/context readers never leak the internal hot index',async()=>{
 const root=fixture();await run(root);const b=published(root,{now:NOW});
 for(const data of [locateEntry(root,b,'e1'),locateByTopic(root,b,'做图'),publicContext(b,NOW)]){
   assert.doesNotMatch(JSON.stringify(data),/hotText|改过几次|granularity/);
 }
 const pointer=readJson(path.join(root,'_状态/运行时/current.json'));
 const frozen=readJson(path.join(root,'_状态/运行时/published',pointer.id+'.json')).files['库/②模糊/②模糊.md'];
 assert.match(frozen,/B3兼容快照/);assert.match(frozen,/做图挺折腾/);assert.doesNotMatch(frozen,/改过几次/);
});
test('capacity request lowers expression only when needed and never changes age',async()=>{
 const root=fixture([memory('e1',0)]);requestCapacity(root,['e1'],{author,reason:'synthetic tight budget'});assert.equal((await run(root)).phase,'essentials');assert.equal((await run(root)).accepted,1);
 const b=published(root,{now:NOW});assert.equal(b.viewRender.reconstruction[0].effectiveTier,'hot');
 const plan=renderPlan(b.view,NOW,{budgetChars:27});assert.equal(plan.items[0].expression.effectiveTier,'cold');assert.equal(plan.items[0].expression.targetTier,'hot');assert.equal(plan.items[0].expression.capacity,true);
 assert.equal(JSON.parse(entryBytes(root)).occurredAt,new Date(NOW).toISOString());
});
test('reviewed output resumes after interruption without a model call',async()=>{
 const root=fixture();const first=await run(root,{fault:phase=>{if(phase==='reviewed')throw Error('synthetic interruption');}});
 assert.equal(first.accepted,0);let calls=0;const second=await run(root,{invoke:async()=>{calls++;throw Error('must not call');}});
 assert.equal(second.accepted,1);assert.equal(second.resumed,true);assert.equal(calls,0);assert.equal(reconstructionStatus(root).budget.calls,4);
});
for(const phase of ['prepared','before-publish','after-publish'])test('transaction interruption recovers exactly once at '+phase,async()=>{
 const root=fixture(),before=entryBytes(root);await run(root,{fault:p=>{if(p===phase)throw Error('synthetic interruption '+p);}});
 recover(root);await run(root);assert.equal(reconstructionStore(root).records.length,1);assert.equal(entryBytes(root),before);assert.match(body(root),/挺折腾/);
});
test('failed retries receive precise previous feedback and explicit requeue keeps old inputs',async()=>{
 const root=fixture();await run(root,{invoke:async r=>r.kind==='generation'?{candidates:r.input.jobs.map(j=>({...candidate(j),anchors:['无出处']}))}:invoke(r)});
 const key=reconstructionStatus(root).queue[0].key;retryReconstruction(root,key,{author,reason:'synthetic authorized correction'});
 let feedback;await run(root,{invoke:async r=>{feedback??=r.input.jobs?.[0]?.previousIssues?.[0]?.reason;return invoke(r);}});
 assert.match(feedback,/anchor/);assert.equal(reconstructionStore(root).records.length,1);
 assert.equal(fs.readdirSync(path.join(root,'_状态/运行时/reconstruction/jobs',key,'retries')).length,1);
});
test('route change pauses old frozen jobs until explicit reviewed migration',async()=>{
 const root=fixture();await run(root,{invoke:async()=>{throw Error('synthetic provider failure');}});
 assert.equal((await run(root,{model:'different'})).skipped,'no-ready-jobs');
 assert.equal(reconstructionStatus(root).queue[0].state,'STALE');
 retryReconstruction(root,reconstructionStatus(root).queue[0].key,{author,reason:'synthetic route migration'});
 const prepared=await run(root,{model:'different'});assert.equal(prepared.phase,'essentials');assert.equal(prepared.essentialReady,true);
 const result=await run(root,{model:'different',now:()=>NOW+DAY});assert.equal(result.accepted,1);
});
test('persona or library authorization change during review prevents publication',async()=>{
 for(const mode of ['persona','grant']){
 const root=fixture();let actual=persona;
 const result=await run(root,{getPersona:()=>actual,invoke:async r=>{if(r.kind.startsWith('evidence-review')){if(mode==='persona')actual+='变更';else{const c=readJson(path.join(root,'_状态/runtime-config.json'));c.maxAttempts=2;save(root,'_状态/runtime-config.json',c);}}return invoke(r);}});
 assert.equal(result.accepted,0);assert.equal(reconstructionStore(root).records.length,0);
 }
});
test('revoking warm expression also retires its dependent cold expression',async()=>{
 const root=fixture([memory('e1',4)]);await run(root);await run(root,{now:()=>NOW+5*DAY,invoke:async r=>r.kind==='generation'?{candidates:r.input.jobs.map(j=>({...candidate(j),text:'做图挺折腾，勉强能用；我当时有些烦。'}))}:invoke(r)});
 const warm=reconstructionStore(root).records.find(r=>r.tier==='warm');revokeRepresentation(root,warm.id,{author,reason:'synthetic parent revoke'});
 assert.match(published(root,{now:NOW+5*DAY}).files['库/②模糊/②模糊.md'],/改过几次/);
 assert.equal(reconstructionStore(root).records.length,2);
});
test('configured persona source is stable and raw mutable system context is unused',()=>{
 const root=fixture();save(root,'personality.txt',persona);setReconstruction(root,{enabled:true,author,reason:'synthetic pinned persona',personaFile:'personality.txt'});
 assert.equal(reconstructionPersona(root),persona);assert.equal(reconstructionStatus(root).nextWakeMs,1800000);
});
test('reference decoding retains exact source text and rejects unknown or mixed refs',()=>{
 const j={key:'k',tier:'cold',sourceText:'主人没有责怪我。我有些烦。',parentText:'主人没有责怪我。我有些烦。'};
 const wire={key:'k',action:'REWRITE',text:'主人没有责怪我。我有些烦。',anchorRefs:['a0'],omitted:[],reason:'保留'};
 const c=decodeCandidate(j,wire);assert.deepEqual(c.anchors,['主人没有责怪我']);
 assert.throws(()=>decodeCandidate(j,{...wire,anchorRefs:['q0']}),/unknown/);
 assert.throws(()=>decodeCandidate(j,{...wire,anchors:['伪造']}),/unknown/);
 assert.throws(()=>decodeCandidate(j,{...wire,text:'主人没责怪我。我有些烦。'}),/anchor/);
 const r={key:'k',accept:true,reason:'synthetic',checks:REVIEW_CHECKS.map(()=>[true,'q0','synthetic'])};
 const decoded=decodeReview(j,c,r);assert.equal(decoded.checks.sameIncident.sourceQuote,'主人没有责怪我');
 assert.throws(()=>decodeReview(j,c,{...r,checks:r.checks.slice(1)}),/seven/);
 for(let i=0;i<7;i++){const bad=structuredClone(r);bad.checks[i][0]=false;assert.throws(()=>decodeReview(j,c,bad));}
 assert.throws(()=>decodeReview(j,c,{...r,checks:r.checks.map(()=>[true,'q999','fake'])}),/ref/);
});
test('catalog slices remain verbatim including Unicode and are bounded',()=>{
 const text='🐉'.repeat(130)+'，保留否定。';const catalog=expressionCatalog(text,'q');
 assert.ok(catalog.length<=48);for(const r of catalog){assert.ok(text.includes(r.quote));assert.ok(Array.from(r.quote).length<=80);}
 const input=reconstructionInput({key:'x',sourceText:text,parentText:'否定'});assert.equal(input.parentAnchors[0].quote,'否定');
});
test('body references are inserted literally and NO_CHANGE cannot change any byte',()=>{
 const j={key:'k',tier:'cold',sourceText:'我没护短，逐条核对。',parentText:'我没护短，逐条核对。'};
 const c=decodeCandidate(j,{key:'k',action:'REWRITE',parts:[{ref:'a0'},'，逐条核对。'],omitted:[],reason:'保留态度与查验句'});
 assert.equal(c.text,'我没护短，逐条核对。');assert.deepEqual(c.anchors,['我没护短']);
 assert.throws(()=>decodeCandidate(j,{key:'k',action:'REWRITE',parts:[{ref:'a0'},'，核对。'],omitted:[],reason:'删了已锁定查验句'}),e=>e.code==='RECONSTRUCTION_PROTECTED_PHRASE');
 const keep=decodeCandidate(j,{key:'k',action:'NO_CHANGE',parts:[],omitted:[],reason:'已简洁'});assert.equal(keep.text,j.parentText);
 assert.throws(()=>decodeCandidate(j,{key:'k',action:'NO_CHANGE',parts:['偷偷改'],omitted:[],reason:'fake'}));
 assert.throws(()=>decodeCandidate(j,{key:'k',action:'REWRITE',parts:[{ref:'a99'}],omitted:[],reason:'fake'}));
});
test('aborted foreground maintenance cannot charge a new reconstruction attempt',async()=>{
 const root=fixture(),controller=new AbortController();controller.abort();await assert.rejects(()=>run(root,{signal:controller.signal}));
 assert.equal(reconstructionStatus(root).budget,null);assert.equal(reconstructionStatus(root).queue.length,0);
});
function manualFixture(){const root=fixture([memory('one'),memory('two')]);save(root,'personality.txt',persona);setReconstruction(root,{enabled:false,automatic:false,personaFile:'personality.txt',author,reason:'manual controlled rollout'});return root;}
test('manual proposal cannot publish before independent review and reserves only three review calls',async()=>{
 const root=manualFixture(),before=entryBytes(root),job=reconstructionPlan(root).find(j=>j.sourceEntryId==='one');
 stageReconstruction(root,job.key,{candidate:candidate({...job,parentText:memory().text}),author:'codex-test',draftModel:'synthetic-drafter',model,reason:'synthetic authorization'});
 assert.equal(reconstructionStore(root).records.length,0);setReconstruction(root,{enabled:true,author,reason:'review manual only'});
 const kinds=[];await run(root,{invoke:async r=>{kinds.push(r.kind);return invoke(r);}});
 assert.deepEqual(kinds,Array(3).fill('evidence-review'));assert.equal(reconstructionStatus(root).budget.calls,3);assert.equal(reconstructionStore(root).records.length,1);
 assert.equal(reconstructionStore(root).records[0].draftProvenance.author,'codex-test');assert.equal(entryBytes(root),before);
 assert.equal((await run(root)).skipped,'no-ready-jobs');
});
test('a rejected manual proposal pauses once and preserves its signed file',async()=>{
 const root=manualFixture(),job=reconstructionPlan(root)[0],proposal=stageReconstruction(root,job.key,{candidate:candidate(job),author,draftModel:'draft',model,reason:'synthetic'});
 setReconstruction(root,{enabled:true,author,reason:'review'});await run(root,{invoke:async r=>rejectedVerdict(r.input)});
 assert.equal(reconstructionStatus(root).queue[0].state,'PAUSED');assert.equal((await run(root)).skipped,'no-ready-jobs');assert.equal(reconstructionStore(root).records.length,0);
 assert.ok(fs.existsSync(path.join(root,'_状态/运行时/reconstruction/jobs',job.key,'candidates',proposal.candidateHash+'.json')));
});
test('tampering a staged candidate is detected before any model call',async()=>{
 const root=manualFixture(),job=reconstructionPlan(root)[0],proposal=stageReconstruction(root,job.key,{candidate:candidate(job),author,draftModel:'draft',model,reason:'synthetic'});
 const file=path.join(root,'_状态/运行时/reconstruction/jobs',job.key,'candidates',proposal.candidateHash+'.json');fs.appendFileSync(file,' ');
 setReconstruction(root,{enabled:true,author,reason:'review'});let calls=0;await run(root,{invoke:async()=>{calls++;}});
 assert.equal(calls,0);assert.equal(reconstructionStatus(root).queue[0].state,'STALE');assert.equal(reconstructionStatus(root).budget,null);
});
test('native adapter and background worker use the B3 wire contract and record actual expression assembly',async(t)=>{
 const root=fixture(),original=entryBytes(root),hooks=new Map(),calls=[];initializeSpendGate(path.join(root,'_状态/模型费用闸门'),{campaignId:'b3-controlled',enabled:true,author,reason:'synthetic SDK only; network blocked'});
 const envBefore={root:process.env.DSH_MODEL_BUDGET_ROOT,campaign:process.env.DSH_MODEL_CAMPAIGN};process.env.DSH_MODEL_BUDGET_ROOT=path.join(root,'_状态/模型费用闸门');process.env.DSH_MODEL_CAMPAIGN='b3-controlled';t.after(()=>{for(const [key,value]of [['DSH_MODEL_BUDGET_ROOT',envBefore.root],['DSH_MODEL_CAMPAIGN',envBefore.campaign]])if(value===undefined)delete process.env[key];else process.env[key]=value;});
 save(root,'personality.txt',persona);save(root,'库/PROTOCOL.md','合成人格协议');save(root,'库/表达纪律.md','合成表达纪律');
 setReconstruction(root,{enabled:true,author,reason:'adapter test',personaFile:'personality.txt'});
 const sid='session-99999999-1111-4111-8111-111111111111',header={type:'session',version:4,id:sid,cwd:root,agentPreset:'synthetic',createdAt:Date.now()};
 const sourceFile=path.join(root,'sessions',projectKey(root),sid,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(sourceFile),{recursive:true});
 const events=[header,{type:'request/header',seq:0,time:Date.now(),data:{header:{config:{provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high'}}}},{type:'system/message',seq:1,time:Date.now(),data:{message:{content:[{type:'text',text:'DYNAMIC_SYSTEM_CONTEXT_MUST_NOT_BECOME_PERSONA'}]}}}];
 fs.writeFileSync(sourceFile,zstdCompressSync(Buffer.from(events.map(JSON.stringify).join('\n')+'\n')));const sourceHash=hash(fs.readFileSync(sourceFile));
 const ctx={on:(n,f)=>hooks.set(n,f),agents:{list:()=>[]},sessions:{flush:async()=>true},logger:()=>({warn:()=>{},info:()=>{}}),llm:{prepareCall:async route=>({config:route,stream:async function*(request){
   const input=JSON.parse(request.messages[0].content[0].text);calls.push({input,system:request.system,route});
   assert.doesNotMatch(request.system,/最终草稿才含schema/);let output;
   if(input.schema===4){assert.equal(route.reasoningEffort,'low');assert.equal(input.source,undefined);assert.equal(input.candidate,undefined);output={schema:4,key:input.key,units:input.units.map(u=>({id:u.id,status:'decided',keep:u.quote,basis:'synthetic literal essentials'}))};}
   else if([7,9].includes(input.schema)){assert.equal(route.reasoningEffort,'low');output=successfulEvidence(input);}
   else{assert.equal(input.persona,undefined);assert.equal(input.binding.personaHash,hash(persona));assert.equal(route.reasoningEffort,'low');assert.equal(route.maxTokens,6000);assert.equal(request.temperature,undefined);output={candidates:input.jobs.map(j=>{const c=candidate(j),gaps=[];let pos=0;for(const fixed of j.layout.fixed){const i=c.text.indexOf(fixed,pos);assert.ok(i>=0);gaps.push(c.text.slice(pos,i));pos=i+fixed.length;}gaps.push(c.text.slice(pos));return {key:j.key,action:c.action,gaps:c.action==='REWRITE'?gaps:[]};})};}
   yield {type:'usage',usage:{inputTokens:100,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:100}};yield {type:'text-delta',text:JSON.stringify(output)};yield {type:'finish',reason:{kind:'stop'}};
 }})}};
 const agent={id:sid,session:{header}},api=applyAdapter(ctx,{root,createUserMessage:m=>m,timeoutMs:20000,backgroundDelayMs:60000});
 try{
   await api.maintain(agent);await api.maintain(agent);assert.equal(calls.length,6);assert.equal(reconstructionStore(root).records.length,1);assert.equal(entryBytes(root),original);assert.equal(hash(fs.readFileSync(sourceFile)),sourceHash);
   const collected=collectEvidence(root);assert.deepEqual(collected.issues,[]);assert.equal(collected.cases.length,1);assert.equal(collected.preparations.length,1);assert.equal(collected.cases[0].currentPrompts,true);
   const injected=await hooks.get('agent/pre-step')({agent,messages:[],signal:new AbortController().signal},async()=>({kind:'continue',messages:[]}));
   assert.match(JSON.stringify(injected.messages),/做图挺折腾/);assert.doesNotMatch(JSON.stringify(injected.messages),/改过几次|hotText/);
   const receipt=readJson(path.join(root,'_状态/运行时/context-assemblies',hash(sid)+'.json'));assert.equal(receipt.memory.viewSchema,3);assert.equal(receipt.memory.expressions[0].effectiveTier,'cold');
   const responseFile=path.join(root,'_状态/运行时/reconstruction/attempts',collected.cases[0].attempt,'review/part-0/reconstruction-evidence-review-output.json'),responseBytes=fs.readFileSync(responseFile);
   const response=JSON.parse(responseBytes);response.text='{}';fs.writeFileSync(responseFile,json(response));
   const altered=collectEvidence(root);assert.equal(altered.cases.length,0);assert.ok(altered.issues.some(i=>/cached provider|checkpoint/.test(i.reason)));
   fs.writeFileSync(responseFile,responseBytes);assert.deepEqual(collectEvidence(root).issues,[]);
 }finally{await hooks.get('dispose')();}
});

test('literal layout preserves original clause punctuation and blocks malformed boundaries',async()=>{
 const {literalLayout,decodeCandidate,compressionEffect}=await import('../tools/runtime/reconstruction.mjs');
 const parent='她没有反对；后来送来🐉画，我有些开心。',j={key:'punct',tier:'warm',parentText:parent,sourceText:parent,conservativePhrases:['她没有反对','没有反对']};
 const layout=literalLayout(j);assert.ok(layout.fixed.includes('她没有反对；'));assert.equal(layout.gaps.map((gap,i)=>gap+(layout.fixed[i]??'')).join(''),parent);
 const valid=decodeCandidate(j,{key:j.key,action:'REWRITE',gaps:layout.gaps});assert.equal(valid.text,parent);
 const leading=[...layout.gaps];leading[0]='，'+leading[0];assert.throws(()=>decodeCandidate(j,{key:j.key,action:'REWRITE',gaps:leading}),/punctuation boundary/);
 const trailing=[...layout.gaps];trailing[trailing.length-1]+='；';assert.throws(()=>decodeCandidate(j,{key:j.key,action:'REWRITE',gaps:trailing}),/punctuation boundary/);
 assert.deepEqual(compressionEffect('我读了书。','我读了书'),{savedChars:1,formatOnly:true});assert.equal(compressionEffect('她送来🐉画。','她送🐉画。').formatOnly,false);
 assert.equal(compressionEffect('她送来🐉画。','她送来🐉画。').formatOnly,false);
});

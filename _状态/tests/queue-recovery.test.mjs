import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {initialize,discover,drain,status,retry} from '../tools/runtime/scheduler.mjs';
import {commit} from '../tools/runtime/transaction.mjs';
import {json,hash,readJson,config} from '../tools/runtime/storage.mjs';
import {verifyBatch} from '../tools/runtime/source.mjs';
import {projectKey} from '../tools/film-connect.mjs';
import {validateDraft,validateObservations,observationEligibility,outcomeEligibility,initialReflections,reflect} from '../tools/runtime/domain.mjs';
import {modelInput} from '../tools/runtime/prompts.mjs';
import {parseMaintenanceOutput,validateGroundedVerdict} from '../tools/runtime/maintenance-output.mjs';
import {runMaintenancePhase} from '../tools/runtime/maintenance-flow.mjs';

const noOp=()=>({schema:1,review:'本批为合成工作查询，无新记忆',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系事件',citations:[]}});
const observation=()=>({key:'check-workflow',result:'pass',scenario:'in-scope',userSeq:1,assistantSeq:3,quote:'我已检查已有流程',reason:'合成行为核对',reminded:false});
const rule=(status='candidate')=>({key:'check-workflow',version:1,status,scope:'复用工作流任务',rule:'先查已有流程',support:[],counter:[],observations:[],trialAt:10,trialBatch:'earlier-trial'});
const batch=()=>({libraryId:'11111111-1111-4111-8111-111111111111',id:'new-batch',sessionId:'session-22222222-2222-4222-8222-222222222222',messages:[{seq:1,role:'user',time:20,text:'先查已有流程'},{seq:3,role:'assistant',time:21,text:'我已检查已有流程'}],views:[{seq:2,commitId:'a'.repeat(64),trials:[{key:'check-workflow',version:1}]}]});
const refs=r=>({schema:1,events:{},patterns:{'check-workflow':r}});
const author='dsh-test/synthetic-queue-recovery';
const allow=async()=>({accept:true,reason:'语义核对通过'});

test('an operator source note stays bound to the paused attempt and requests a new generation and review',async()=>{
 const {root,id,dir}=fixture();
 const broken=async()=>parseMaintenanceOutput('{','generation');
 for(let i=0;i<3;i++){
   const p=status(root).pending[0];
   await drain(root,{author,generate:broken,review:allow,now:()=>Math.max(Date.now(),p.nextAt??0)+1});
 }
 const last=readJson(path.join(dir,'status.json'));
 assert.equal(last.state,'PAUSED');
 const note={attempt:last.lastAttempt,evidenceHash:hash(json(readJson(path.join(dir,'evidence.json')))),text:'逐项核对原始行。'};
 assert.throws(()=>retry(root,id,{discardDraft:true,sourceNote:{...note,attempt:randomUUID()}}),/same paused attempt/);
 assert.throws(()=>retry(root,id,{discardDraft:true,sourceNote:{...note,evidenceHash:'stale'}}),/same paused attempt/);
 assert.deepEqual(readJson(path.join(dir,'status.json')),last);
 const q=retry(root,id,{discardDraft:true,sourceNote:note});
 assert.equal(q.forceGenerate,true);assert.equal(q.reviewRetry,null);assert.ok(q.revision.feedback.includes(note.text));
 assert.equal(q.revision.sourceGroundedRegeneration,undefined);
 let reviewed=0;
 const review=async(input)=>{assert.equal(input.revision,undefined);assert.ok(!JSON.stringify(input.draft).includes(note.text));reviewed++;return allow();};
 await drain(root,{author,generate:async({revision})=>{assert.ok(revision.feedback.includes(note.text));return broken();},review});
 const again=readJson(path.join(dir,'status.json'));
 assert.equal(again.state,'REVISING');assert.equal(reviewed,0);
 await drain(root,{author,now:()=>again.nextAt+1,generate:async({revision})=>{
   assert.match(revision.feedback,/generation response is not one valid JSON object/);
   assert.equal(revision.feedback.split(note.text).length,2);
   return noOp();
 },review});
 assert.equal(reviewed,1);assert.equal(readJson(path.join(dir,'status.json')).state,'DONE');
});

function repairReview(){
 const finding={path:'review',reason:'应区分请求和已经完成的事'};
 return {finding,raw:{accept:false,reason:'合成有据拒稿',findings:[finding]}};
}
test('normal independent review passes only the verified finding fields to the next generation with its candidate hash',async()=>{
 const {root,dir}=fixture(),{finding,raw}=repairReview(),original=noOp();
 await drain(root,{author,generate:async()=>original,review:async input=>runMaintenancePhase('review',{...input,persona:'synthetic'},async()=>raw)});
 const failed=status(root).pending[0],file=path.join(dir,'attempts',failed.lastAttempt,'review.json');
 assert.deepEqual(readJson(file),raw,'retain the original reviewer output for audit');
 const expected={draftHash:hash(json(original)),reason:raw.reason,findings:[finding]};
 assert.deepEqual(failed.repairContext.semanticFeedback,expected);
 let generationInput;
 await drain(root,{author,now:()=>failed.nextAt+1,generate:async input=>runMaintenancePhase('generation',{...input,persona:'synthetic'},async req=>{generationInput=req.input;return original;}),review:allow});
 assert.deepEqual(generationInput.revision.semanticFeedback,expected);
 assert.deepEqual(generationInput.revision.previousDraft,original);
 assert.deepEqual(readJson(file),raw);
});

test('formal retry restores legacy missing findings after later malformed generations, only from the matching frozen refusal',async()=>{
 const {root,id,dir}=fixture(),{finding,raw}=repairReview(),draft=noOp();
 await drain(root,{author,generate:async()=>draft,review:async()=>raw});
 const first=status(root).pending[0],audit=path.join(dir,'attempts',first.lastAttempt);
 save(path.join(audit,'review.json'),raw);
 for(let i=0;i<2;i++){const q=status(root).pending[0];await drain(root,{author,now:()=>q.nextAt+1,generate:async()=>parseMaintenanceOutput('{','generation'),review:allow});}
 const statusFile=path.join(dir,'status.json'),paused=readJson(statusFile),before=fs.readFileSync(path.join(audit,'review.json'));
 delete paused.repairContext.semanticFeedback.findings; save(statusFile,paused);
 assert.equal(paused.state,'PAUSED');assert.equal(paused.repairContext.semanticFeedback.findings,undefined);
 const next=retry(root,id);
 assert.deepEqual(next.revision.semanticFeedback,{draftHash:hash(json(draft)),reason:raw.reason,findings:[finding]});
 assert.match(next.revision.feedback,/one valid JSON/);
 assert.equal(readJson(path.join(dir,'retries',fs.readdirSync(path.join(dir,'retries'))[0],'retry.json')).status.repairContext.semanticFeedback.findings,undefined);
 assert.deepEqual(fs.readFileSync(path.join(audit,'review.json')),before);
 for(const [name,change] of [
   ['candidate.json',x=>({...x,review:'another candidate'})],
   ['evidence.json',x=>({...x,throughSeq:x.throughSeq+1})],
   ['review.json',x=>({...x,reason:'another rejection'})],
   ['review.json',x=>({...x,accept:true})],
   ['review.json',x=>({...x,findings:[{...x.findings[0],claim:'not in the candidate'}]})],
   ['outcome.json',x=>({...x,code:'REVIEW_FORMAT'})]
 ]){
   const file=path.join(audit,name),original=readJson(file);
   save(file,change(original));save(statusFile,paused);
   assert.equal(retry(root,id).revision.semanticFeedback.findings,undefined,name);
   save(file,original);
 }
 const missing=fixture(),old={...paused,repairContext:{...paused.repairContext,evidenceHash:hash(json(readJson(path.join(missing.dir,'evidence.json'))))}};
 save(path.join(missing.dir,'status.json'),old);
 assert.equal(fs.existsSync(path.join(missing.dir,'attempts')),false);
 const noAudit=retry(missing.root,missing.id);
 assert.equal(noAudit.revision.semanticFeedback.reason,raw.reason);assert.equal(noAudit.revision.semanticFeedback.findings,undefined);
});

test('observation contract names missing and mistyped fields without coercion, including not-assessed',()=>{
 const b=batch(),d=noOp();d.observations=[{...observation(),result:'not-assessed'}];
 for(const value of [undefined,null,'false',0]){d.observations[0].reminded=value;const before=json(d);assert.throws(()=>validateDraft(b,d),e=>e.message.includes('observations[0].reminded')&&e.message.includes('explicit JSON boolean'));assert.equal(json(d),before);}
 d.observations[0]={...observation(),result:'unknown',scenario:null};delete d.observations[0].reminded;
 assert.throws(()=>validateDraft(b,d),e=>['observations[0].result','observations[0].scenario','observations[0].reminded'].every(p=>e.message.includes(p)));
 d.observations[0]={...observation(),result:'not-assessed'};assert.doesNotThrow(()=>validateDraft(b,d));
});

test('semantic rejection survives malformed generation, exhaustion and formal retry with a fresh independent review',async()=>{
 const {root,id,dir,sessionId}=fixture(),original=noOp();original.review='我替用户完成了全部工作';let generated=0,reviewed=0;
 const rejected={accept:false,reason:'完成者归属没有依据',findings:[{path:'review',reason:'完成者归属没有依据'}]};
 await drain(root,{author,generate:async()=>{generated++;return original;},review:async()=>{reviewed++;return rejected;}});
 const first=status(root).pending[0],candidateFile=path.join(dir,'attempts',first.lastAttempt,'candidate.json'),candidateBytes=fs.readFileSync(candidateFile);
 for(let n=0;n<2;n++){const q=status(root).pending[0];await drain(root,{author,now:()=>q.nextAt+1,generate:async({revision})=>{generated++;assert.equal(revision.semanticFeedback.reason,rejected.reason);assert.deepEqual(revision.previousDraft,original);return parseMaintenanceOutput('{broken','generation');},review:async()=>{throw Error('malformed candidate must not reach review');}});}
 const paused=status(root).pending[0];assert.equal(paused.state,'PAUSED');assert.equal(paused.attempts,3);assert.deepEqual(paused.revision.previousDraft,original);assert.equal(paused.revision.semanticFeedback.reason,rejected.reason);assert.match(paused.revision.feedback,/one valid JSON/);
 assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 await drain(root,{author,now:()=>paused.nextAt+1,generate:async()=>{throw Error('paused budget must not reset');},review:allow});
 const retried=retry(root,id);assert.deepEqual(retried.revision.previousDraft,original);assert.equal(retried.revision.semanticFeedback.reason,rejected.reason);
 const restarted=await import('../tools/runtime/scheduler.mjs?repair-restart='+randomUUID());
 await restarted.drain(root,{author,generate:async({revision})=>{generated++;assert.match(revision.feedback,/one valid JSON/);assert.equal(revision.semanticFeedback.reason,rejected.reason);return noOp();},review:async()=>{reviewed++;return allow();}});
 assert.equal(generated,4);assert.equal(reviewed,2);assert.equal(status(root).pending.length,0);assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);assert.deepEqual(fs.readFileSync(candidateFile),candidateBytes);assert.equal(readJson(path.join(dir,'status.json')).repairContext,null);
});

test('invalid new candidate retains the last machine-validated candidate and semantic feedback separately',async()=>{
 const {root}=fixture(),valid=noOp();await drain(root,{author,generate:async()=>valid,review:async()=>({accept:false,reason:'须核对主体',findings:[{path:'review',reason:'须核对主体'}]})});
 const q=status(root).pending[0],invalid={...noOp(),observations:[{key:'invalid'}]};
 await drain(root,{author,now:()=>q.nextAt+1,generate:async()=>invalid,review:async()=>{throw Error('invalid fields cannot be reviewed');}});
 const next=status(root).pending[0];assert.deepEqual(next.revision.previousDraft,invalid);assert.deepEqual(next.revision.lastValidatedDraft,valid);assert.equal(next.revision.semanticFeedback.reason,'须核对主体');assert.match(next.error,/observations\[0\]\.reminded/);
});

test('unvalidated reviewer output cannot become retained semantic feedback',async()=>{
 const {root}=fixture();await drain(root,{author,generate:async()=>noOp(),review:async()=>({accept:false,reason:''})});
 const q=status(root).pending[0];assert.equal(q.errorCode,'REVIEW_FORMAT');assert.equal(q.repairContext.semanticFeedback,null);assert.equal(q.revision,null);
});

test('retained repair context from another evidence hash is discarded before use',async()=>{
 const {root,dir}=fixture(),file=path.join(dir,'status.json'),old=readJson(file);
 save(file,{...old,repairContext:{evidenceHash:'f'.repeat(64),lastValidatedDraft:{foreign:true},semanticFeedback:{reason:'foreign'}},revision:{evidenceHash:'f'.repeat(64),previousDraft:{foreign:true},feedback:'foreign'}});
 await drain(root,{author,generate:async({revision})=>{assert.equal(revision,null);return parseMaintenanceOutput('{broken','generation');},review:allow});
 const q=status(root).pending[0];assert.equal(q.revision.previousDraft,null);assert.equal(q.revision.semanticFeedback,null);assert.notEqual(q.repairContext.evidenceHash,'f'.repeat(64));
});

test('literal citation rejection identifies the quote field and trusted original punctuation without repairing it',()=>{
 const b=batch();b.messages[0].text='我说的是甲，乙，丙';const d=noOp();d.events=[{incident:'synthetic-literal',citations:[{seq:1,quote:'我说的是甲、乙、丙'}],memory:null}];
 const before=json(d);assert.throws(()=>validateDraft(b,d),e=>e.message.includes('events[0].citations[0].quote')&&e.message.includes('sourceUserExcerpt='+JSON.stringify(b.messages[0].text))&&e.message.includes('submittedQuote=')&&e.message.includes('sourceExcerptComplete=true'));
 assert.equal(json(d),before);d.events[0].citations[0].quote=b.messages[0].text;assert.equal(validateDraft(b,d),d);
 d.events[0].citations[0]={seq:3,quote:'我已检查已有流程'};assert.throws(()=>validateDraft(b,d),e=>e.message.includes('seq is not a user message')&&!e.message.includes('sourceUserExcerpt='));
});

test('literal diagnostic excerpts remain bounded and partial excerpts are explicitly marked',()=>{
 const b=batch();b.messages[0].text='甲'.repeat(2000);const d=noOp();d.events=[{incident:'synthetic-long-literal',citations:[{seq:1,quote:'不存在'}],memory:null}];
 assert.throws(()=>validateDraft(b,d),e=>e.message.includes('sourceExcerptComplete=false')&&e.message.length<1300&&!e.message.includes('甲'.repeat(181)));
});

test('multiline original quotes fail with bounded single-line examples and cannot be flattened into invented evidence',()=>{
 const b=batch();b.messages[0].text='那家老店还在\n我想去看看';const d=noOp();d.events=[{incident:'synthetic-multiline',citations:[{seq:1,quote:b.messages[0].text}],memory:null}];const before=json(d);
 assert.throws(()=>validateDraft(b,d),e=>e.message.includes('quoteContainsLineBreak=true')&&e.message.includes('sourceLineExamples=["那家老店还在","我想去看看"]'));
 assert.equal(json(d),before);d.events[0].citations[0].quote='那家老店还在 我想去看看';assert.throws(()=>validateDraft(b,d),/citation is not literal human evidence/);
 d.events[0].citations[0].quote='那家老店还在';assert.equal(validateDraft(b,d),d);
 b.messages[0].text='甲'.repeat(1000)+'\n'+'乙'.repeat(1000);d.events[0].citations[0].quote='甲\n乙';assert.throws(()=>validateDraft(b,d),e=>e.message.length<800&&!e.message.includes('甲'.repeat(181))&&!e.message.includes('乙'.repeat(181)));
});

test('formal retry refreshes old machine feedback, preserves its candidate, and requires independent review before commit',async()=>{
 const {root,id,sessionId,dir}=fixture(),d=noOp();d.events=[{incident:'synthetic-literal',citations:[{seq:1,quote:'先查、已有流程'}],memory:null}];
 const oldCandidate=path.join(dir,'attempts/old-attempt/candidate.json');save(oldCandidate,d);const oldHash=hash(fs.readFileSync(oldCandidate));
 save(path.join(dir,'status.json'),{state:'PAUSED',attempts:3,nextAt:0,error:'citation is not literal human evidence',lastAttempt:'old-attempt'});
 const retried=retry(root,id,{discardDraft:true});assert.match(retried.revision.feedback,/sourceUserExcerpt=/);assert.equal(retried.revision.previousDraft.events[0].citations[0].quote,'先查、已有流程');
 assert.equal(hash(fs.readFileSync(oldCandidate)),oldHash);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 let reviewed=0;await drain(root,{author,generate:async({batch,revision})=>{assert.match(revision.feedback,/events\[0\]\.citations\[0\]\.quote/);const fixed=structuredClone(revision.previousDraft);fixed.events[0].citations[0].quote=batch.messages[0].text;return fixed;},review:async()=>{reviewed++;return allow();}});
 assert.equal(reviewed,1);assert.equal(status(root).pending.length,0);assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);assert.equal(hash(fs.readFileSync(oldCandidate)),oldHash);
 const history=fs.readdirSync(path.join(dir,'retries'));assert.equal(history.length,1);assert.equal(readJson(path.join(dir,'retries',history[0],'retry.json')).status.error,'citation is not literal human evidence');
});

test('memory evidence feedback identifies every missing or nonboolean field without filling or coercing it',()=>{
 const b=batch(),d=noOp();d.events=[{incident:'synthetic-booleans',citations:[{seq:1,quote:'先查已有流程'}],memory:{type:'shi',arousal:'弱',direction:'中',text:'他要求先查已有流程，我回复已检查',evidence:{hasOutcome:'false',confirmed:null}}}];
 const before=json(d);assert.throws(()=>validateDraft(b,d),e=>e.message.includes('events[0].memory.evidence.hasOutcome received "false"')&&e.message.includes('events[0].memory.evidence.confirmed received null')&&e.message.includes('events[0].memory.evidence.corrected received missing')&&e.message.includes('do not omit, coerce or default'));
 assert.equal(json(d),before);d.events[0].memory.evidence={hasOutcome:false,confirmed:false,corrected:false};assert.equal(validateDraft(b,d),d);
});

test('formal retry refreshes a missing corrected flag and still requires a newly generated draft and independent review',async()=>{
 const {root,id,dir}=fixture(),d=noOp();d.events=[{incident:'synthetic-missing-corrected',citations:[{seq:1,quote:'先查已有流程'}],memory:{type:'shi',arousal:'弱',direction:'中',text:'他要求先查已有流程，我回复已检查',evidence:{hasOutcome:false,confirmed:false}}}];
 const candidate=path.join(dir,'attempts/old-attempt/candidate.json');save(candidate,d);const oldHash=hash(fs.readFileSync(candidate));
 save(path.join(dir,'status.json'),{state:'PAUSED',attempts:3,nextAt:0,error:'invalid memory evidence',lastAttempt:'old-attempt'});
 const r=retry(root,id,{discardDraft:true});assert.match(r.revision.feedback,/events\[0\]\.memory.evidence.corrected received missing/);assert.equal(Object.hasOwn(r.revision.previousDraft.events[0].memory.evidence,'corrected'),false);
 let generated=0,reviewed=0;await drain(root,{author,generate:async({revision})=>{generated++;const next=structuredClone(revision.previousDraft);next.events[0].memory.evidence.corrected=false;return next;},review:async()=>{reviewed++;return allow();}});
 assert.equal(generated,1);assert.equal(reviewed,1);assert.equal(status(root).pending.length,0);assert.equal(hash(fs.readFileSync(candidate)),oldHash);
});

test('outcome eligibility and precise feedback follow completed host turns, not sent replies',()=>{
 const b={...batch(),closedTurns:[{seq:4,reason:'cancelled'}]},d=noOp();d.events=[{incident:'synthetic-outcome',citations:[{seq:1,quote:'先查已有流程'}],memory:{type:'shi',arousal:'弱',direction:'中',text:'要求先查已有流程，助手已回复',evidence:{hasOutcome:true,confirmed:false,corrected:false}}}];
 assert.deepEqual(outcomeEligibility(b).allowedHumanSeqs,[]);assert.throws(()=>validateDraft(b,d),/events\[0\]\.memory.evidence.hasOutcome: set false/);
 d.events[0].memory.evidence.hasOutcome=false;assert.equal(validateDraft(b,d),d);
 b.closedTurns=[{seq:0,reason:'completed'}];assert.deepEqual(outcomeEligibility(b).allowedHumanSeqs,[]);
 b.closedTurns.push({seq:4,reason:'completed'});assert.deepEqual(outcomeEligibility(b).allowedHumanSeqs,[1]);d.events[0].memory.evidence.hasOutcome=true;assert.equal(validateDraft(b,d),d);
 d.events[0].citations[0].quote='先查\n已有流程';assert.throws(()=>validateDraft(b,d),/events\[0\]\.citations\[0\]\.quote.*single-line/);
});

test('relative time rejection identifies the exact field and word without altering original quotations',()=>{
 const b=batch();b.messages[0].text='让我查最近油价';
 const d=noOp();d.events=[{incident:'synthetic-time',citations:[{seq:1,quote:b.messages[0].text}],memory:{type:'shi',arousal:'弱',direction:'中',text:'让我查最近油价',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];
 for(const word of ['最近','刚才','刚刚','2小时前']){d.events[0].memory.text='他说“'+word+'”';assert.doesNotThrow(()=>validateDraft(b,d));d.events[0].memory.text='他说'+word;assert.throws(()=>validateDraft(b,d),e=>e.message.includes('events[0].memory.text')&&e.message.includes(JSON.stringify(word))&&e.message.includes('verbatim citations'));}
 d.events[0].memory.text='让我查油价调整';assert.equal(validateDraft(b,d),d);assert.equal(d.events[0].citations[0].quote,'让我查最近油价');
});

test('precise relative-time feedback repairs expression before independent review without advancing failed watermarks',async()=>{
 const {root,id,sessionId,dir}=fixture(),d=noOp();d.events=[{incident:'synthetic-time',citations:[{seq:1,quote:'先查已有流程'}],memory:{type:'shi',arousal:'弱',direction:'中',text:'刚才要求先查已有流程',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];
 let reviewed=0;await drain(root,{author,generate:async()=>d,review:async()=>{reviewed++;return allow();}});
 assert.equal(reviewed,0);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 const nextAt=status(root).pending[0].nextAt;
 await drain(root,{author,now:()=>nextAt+1,generate:async({revision})=>{assert.match(revision.feedback,/events\[0\]\.memory.text.*刚才/);return {...d,events:[{...d.events[0],memory:{...d.events[0].memory,text:'要求先查已有流程'}}]};},review:async()=>{reviewed++;return allow();}});
 assert.equal(reviewed,1);assert.equal(status(root).pending.length,0);assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);
});
function save(f,value){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof value==='string'?value:json(value));}
function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'queue-recovery-'));
  for(const [rel,value]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','库/底片/会话清单.jsonl':'','_状态/适应层.md':'# 适应层\n','_状态/关系.json':{_meta:{schema:1,rev:0},state:{affection:20,stage:'熟人',branch:null,pending:null,pendingPhase:null,pendingAttempts:0,pendingClose:null},dynamics:{decay:1,approach:1,revive:1,persistence:1},trail:[],milestones:[]}}))save(path.join(root,rel),value);
  const sessionsRoot=path.join(root,'sessions');fs.mkdirSync(sessionsRoot);initialize(root,{personaPresets:['gentle'],workspaceRoot:root,sessionsRoot});
  const sessionId='session-'+randomUUID(),time=Date.now();
  const events=[{type:'session',version:4,id:sessionId,createdAt:time,cwd:root,agentPreset:'gentle',delegationDepth:0},
    {type:'turn/start',seq:0,time,data:{turn:1}},
    {type:'user/message',seq:1,time:time+1,data:{source:{kind:'user'},content:[{type:'text',text:'先查已有流程'}]}},
    {type:'assistant/message',seq:2,time:time+2,data:{message:{content:[{type:'text',text:'我已检查已有流程'}]}}},
    {type:'turn/end',seq:3,time:time+3,data:{reason:{kind:'completed'}}}];
  const source=path.join(sessionsRoot,projectKey(root),sessionId,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(source),{recursive:true});
  fs.writeFileSync(source,zstdCompressSync(Buffer.from(events.map(JSON.stringify).join('\n')+'\n')));
  const id=discover(root).jobs[0],dir=path.join(root,'_状态/运行时/jobs',id);
  return {root,sessionId,id,dir};
}

test('bad review JSON retries independent review without regenerating a validated draft or advancing history',async()=>{
 const {root,id,dir,sessionId}=fixture();let generated=0,reviewed=0;
 const options={author,generate:async()=>{generated++;return noOp();},review:async()=>{reviewed++;return parseMaintenanceOutput('{}{}','review');}};
 await drain(root,options);const first=status(root).pending[0],audit=path.join(dir,'attempts',first.lastAttempt,'candidate.json'),original=fs.readFileSync(audit);
 assert.equal(first.errorCode,'REVIEW_FORMAT');assert.equal(first.revision,null);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 await drain(root,{...options,now:()=>first.nextAt+1,review:async({formatFeedback})=>{reviewed++;assert.match(formatFeedback,/one valid JSON/);return allow();}});
 assert.equal(generated,1);assert.equal(reviewed,2);assert.equal(status(root).pending.length,0);assert.deepEqual(fs.readFileSync(audit),original);
 assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);
});

test('review format has its own bounded retries even on the final business attempt',async()=>{
 const {root,id,dir,sessionId}=fixture();let generated=0,reviewed=0;
 const generate=async()=>{
   if(++generated<=2)return parseMaintenanceOutput('{','generation');
   return noOp();
 };
 const review=async()=>{reviewed++;return {accept:false,reason:'合成审稿未定位字段'};};
 async function run(reviewer=review){
   const job=status(root).pending[0];
   await drain(root,{author,generate,review:reviewer,now:()=>Math.max(Date.now(),job.nextAt??0)+1});
   return readJson(path.join(dir,'status.json'));
 }
 await run();assert.equal((await run()).attempts,2);
 for(let count=1;count<=3;count++){
   const job=await run();
   assert.equal(job.state,count===3?'PAUSED':'PENDING');
   assert.equal(job.attempts,2);assert.equal(job.reviewFormatFailures,count);
   assert.equal(job.errorCode,'REVIEW_FORMAT');assert.equal(generated,3);
   assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 }
 await run();assert.equal(reviewed,3);
 const next=retry(root,id);assert.ok(next.reviewRetry);
 const done=await run(allow);assert.equal(done.state,'DONE');assert.equal(done.reviewFormatFailures,0);
 assert.equal(generated,3);assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);
});

test('ungrounded rejecting review never commits or rewrites a valid draft; a grounded rejection still regenerates',async()=>{
 const {root,sessionId}=fixture();let generations=0,reviews=0;
 const generate=async()=>{generations++;return noOp();};
 await drain(root,{author,generate,review:async input=>{reviews++;return validateGroundedVerdict({accept:false,reason:'unsupported accusation'},{batch:input.batch,draft:input.draft});}});
 let pending=status(root).pending[0];assert.equal(pending.errorCode,'REVIEW_FORMAT');assert.equal(pending.revision,null);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 await drain(root,{author,generate,now:()=>pending.nextAt+1,review:async input=>{reviews++;return validateGroundedVerdict({accept:false,reason:'synthetic grounded rejection',findings:[{path:'review',reason:'synthetic semantic test'}]},input);}});
 pending=status(root).pending[0];assert.equal(pending.errorCode,'REVISION');assert.equal(generations,1);assert.equal(reviews,2);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
 await drain(root,{author,generate,now:()=>pending.nextAt+1,review:allow});assert.equal(generations,2);assert.equal(status(root).pending.length,0);
});
test('semantic rejection regenerates from feedback, and explicit retry bypasses a good draft cache',async()=>{
 for(const explicit of [false,true]){
  const {root,id}=fixture();let generated=0;
  await drain(root,{author,generate:async()=>{generated++;return noOp();},review:async()=>explicit?{accept:'true',reason:'bad format'}:{accept:false,reason:'synthetic semantic issue',findings:[{path:'review',reason:'synthetic semantic issue'}]}});
  const first=status(root).pending[0];if(explicit)retry(root,id,{discardDraft:true});
  await drain(root,{author,now:()=>first.nextAt+1,generate:async({revision})=>{generated++;if(!explicit)assert.equal(revision.feedback,'synthetic semantic issue');return noOp();},review:allow});
  assert.equal(generated,2);assert.equal(status(root).pending.length,0);
 }
});
test('validated draft cache expires when the semantic snapshot changes',async()=>{
 for(const external of [false,true]){
  const {root}=fixture();let generated=0,persona='synthetic-persona-v1';
  const generate=async()=>{generated++;return noOp();},cacheContext=()=>persona;
  await drain(root,{author,generate,cacheContext,review:async()=>({accept:true,reason:''})});const first=status(root).pending[0];
  if(external)persona='synthetic-persona-or-policy-v2';else fs.appendFileSync(path.join(root,'_状态/适应层.md'),'\n合成的新适应规则');
  await drain(root,{author,now:()=>first.nextAt+1,generate,cacheContext,review:allow});assert.equal(generated,2);assert.equal(status(root).pending.length,0);
 }
});

test('null-memory event rejects misplaced attitude with a useful field path',()=>{
  const d=noOp();d.events=[{incident:'repeat-work',citations:[{seq:1,quote:'先查已有流程'}],memory:null,attitude:'same'}];
  assert.throws(()=>validateDraft(batch(),d),/events\[0\].*attitude.*inside memory/);
  delete d.events[0].attitude;assert.equal(validateDraft(batch(),d),d);
});

test('missing relation citations produces a precise revision and preserves the cursor until repaired',async()=>{
  const {root,id,sessionId,dir}=fixture(),d=noOp();delete d.relation.citations;
  assert.throws(()=>validateDraft(batch(),d),/invalid array at relation\.citations.*use \[\]/);
  for(const key of ['events','patterns','observations']){
    const missing=noOp();delete missing[key];assert.throws(()=>validateDraft(batch(),missing),new RegExp('invalid array at '+key));
  }
  let reviewed=0;
  await drain(root,{author,generate:async()=>d,review:async()=>{reviewed++;return allow();}});
  const paused=status(root).pending[0];assert.match(paused.revision.feedback,/relation\.citations/);assert.equal(reviewed,0);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
  assert.equal(readJson(path.join(dir,'attempts',paused.lastAttempt,'candidate.json')).relation.citations,undefined);
  await drain(root,{author,now:()=>paused.nextAt+1,generate:async({revision})=>{
    assert.match(revision.feedback,/relation\.citations/);const repaired=structuredClone(revision.previousDraft);repaired.relation.citations=[];return repaired;
  },review:allow});
  const state=readJson(path.join(root,'_状态/运行时/state.json'));assert.equal(state.cursors[sessionId].throughSeq,3);assert.ok(state.receipts[id]);assert.equal(status(root).pending.length,0);
});

test('observation projection preserves candidate facts but exposes no trial eligibility',()=>{
  const r=refs(rule()),snapshot={entries:[],reflections:r,relation:null,state:{relationEffects:{}}},original=json(r);
  const input=JSON.parse(modelInput({batch:batch(),snapshot,persona:'合成风格'}));
  assert.deepEqual(input.observationEligibility.eligible,[]);
  assert.equal(input.reflections.patterns['check-workflow'].status,'candidate');
  assert.match(input.observationEligibility.ineligible[0].reason,/observation has no trial/);
  const d=noOp();d.observations=[observation()];
  assert.throws(()=>validateObservations(batch(),d,r),/observations\[0\].*status=candidate/);
  assert.equal(json(r),original);
});

test('eligible pairs require a later independent user and the actual published version',()=>{
  const b=batch(),r=refs(rule('trial'));assert.equal(observationEligibility(b,r).eligible[0].pairs.length,1);
  const d=noOp();d.observations=[observation()];validateObservations(b,d,r);
  for(const variant of [
    {b,r:refs({...rule('trial'),status:'suspended'})},
    {b,r:refs({...rule('trial'),support:[{sessionId:b.sessionId}]})},
    {b,r:refs({...rule('trial'),trialAt:30})},
    {b:{...b,views:[]},r},
    {b:{...b,views:[{seq:2,commitId:'a'.repeat(64),trials:[{key:'check-workflow',version:2}]}]},r}
  ]){assert.deepEqual(observationEligibility(variant.b,variant.r).eligible,[]);assert.throws(()=>validateObservations(variant.b,d,variant.r));}
});

test('invalid candidate observations are revised before semantic review without advancing a cursor',async()=>{
  const {root,sessionId,id,dir}=fixture();
  commit(root,{key:'candidate-fixture',changes:{'_状态/运行时/reflections.json':json(refs(rule()))}});
  const frozen=fs.readFileSync(path.join(dir,'evidence.json')),d=noOp();d.observations=[{...observation(),assistantSeq:2}];let reviewed=0;
  await drain(root,{author,generate:async()=>d,review:async()=>{reviewed++;return allow();}});
  const j=status(root).pending[0];assert.equal(reviewed,0);assert.equal(j.state,'REVISING');assert.match(j.revision.feedback,/observation has no trial/);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
  assert.deepEqual(readJson(path.join(dir,'attempts',j.lastAttempt,'candidate.json')),d);
  await drain(root,{author,now:()=>j.nextAt+1,generate:async({revision})=>{assert.match(revision.feedback,/status=candidate/);return noOp();},review:allow});
  assert.equal(status(root).pending.length,0);assert.deepEqual(fs.readFileSync(path.join(dir,'evidence.json')),frozen);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId].throughSeq,3);
});

test('a cached semantic acceptance cannot bypass current observation gates',async()=>{
  const {root,dir}=fixture();commit(root,{key:'candidate-fixture',changes:{'_状态/运行时/reflections.json':json(refs(rule()))}});
  const b=verifyBatch(readJson(path.join(dir,'evidence.json')),config(root)),d=noOp();d.observations=[{...observation(),assistantSeq:2}];
  save(path.join(dir,'accepted.json'),{prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(d)),draft:d,verdict:{accept:true,reason:'old semantic acceptance'}});
  await drain(root,{author,generate:async()=>{throw Error('must inspect cache first');},review:async()=>{throw Error('invalid cache must not reach review');}});
  const j=status(root).pending[0];assert.equal(j.state,'REVISING');assert.match(j.revision.feedback,/observation has no trial/);assert.deepEqual(j.revision.previousDraft,d);
  assert.equal(readJson(path.join(dir,'accepted.json')).verdict.accept,true,'old evidence remains forensic, not silently deleted');
});

test('a post-review machine failure supplies its own feedback and formal retry keeps history',async()=>{
  const {root,id,dir}=fixture();commit(root,{key:'candidate-fixture',changes:{'_状态/运行时/reflections.json':json(refs(rule()))}});
  const d=noOp();d.patterns=[{key:'check-workflow',scope:'changed scope',rule:'changed rule',polarity:'support',incident:'new-incident',citations:[{seq:1,quote:'先查已有流程'}]}];
  await drain(root,{author,generate:async()=>d,review:allow});
  const j=status(root).pending[0];assert.equal(j.state,'REVISING');assert.match(j.error,/pattern text revision/);assert.equal(j.revision.feedback,j.error);assert.notEqual(j.revision.feedback,'语义核对通过');
  assert.equal(readJson(path.join(dir,'accepted.json')).verdict.accept,true);
  retry(root,id,{discardDraft:true});assert.equal(fs.readdirSync(path.join(dir,'retries')).length,1);
  await drain(root,{author,generate:async({revision})=>{assert.match(revision.feedback,/pattern text revision/);return noOp();},review:allow});
  assert.equal(status(root).pending.length,0);assert.equal(Object.keys(readJson(path.join(root,'_状态/运行时/state.json')).receipts).length,1);
  assert.ok(fs.existsSync(path.join(dir,'attempts',j.lastAttempt,'review.json')));
  assert.equal(retry(root,id).alreadyCompleted,true);
});
test('a pre-snapshot eligible pair cannot also submit same-key pattern evidence in the draft',()=>{
  const b=batch(),r=refs(rule('trial')),original=json(r),d=noOp();
  assert.equal(observationEligibility(b,r).eligible.length,1);
  assert.equal(observationEligibility(b,r).draftConstraints.sameKeyPatternAndObservation,'mutually-exclusive');
  const projected=JSON.parse(modelInput({batch:b,snapshot:{entries:[],reflections:r,relation:null,state:{relationEffects:{}}},persona:''}));
  assert.equal(projected.observationEligibility.draftConstraints.sameKeyPatternAndObservation,'mutually-exclusive','the draft receives the constraint in its actual model input');
  d.observations=[observation()];
  for(const polarity of ['support','counter']){
    d.patterns=[{key:'check-workflow',scope:rule().scope,rule:rule().rule,polarity,incident:'new-evidence',citations:[{seq:1,quote:'先查已有流程'}]}];
    validateDraft(b,d);
    assert.throws(()=>validateObservations(b,d,r),/observations\[0\].*conflicts with patterns\[0\]/);
    d.observations[0].result='fail';
    assert.throws(()=>validateObservations(b,d,r),/conflicts with patterns\[0\]/,'failure evidence is not silently deleted or converted to pass');
    d.observations[0].result='pass';
    assert.throws(()=>reflect(b,d,r),polarity==='support'?/holdout must be a later independent session/:/observation has no trial/);
  }
  assert.equal(json(r),original,'failed previews cannot mutate reflections');
  d.patterns=[];validateObservations(b,d,r);
  assert.equal(reflect(b,d,r).patterns['check-workflow'].observations.length,1,'a later independent observation remains legal');
});
test('a counter for another key and a genuine failure observation retain both failures',()=>{
  const b=batch(),r=refs(rule('trial'));r.patterns['other-rule']={...rule('trial'),key:'other-rule'};
  const d=noOp();d.patterns=[{key:'other-rule',scope:rule().scope,rule:rule().rule,polarity:'counter',incident:'different-failure',citations:[{seq:1,quote:'先查已有流程'}]}];d.observations=[{...observation(),result:'fail'}];
  validateDraft(b,d);validateObservations(b,d,r);const next=reflect(b,d,r);
  assert.equal(next.patterns['other-rule'].status,'suspended');assert.equal(next.patterns['other-rule'].counter.length,1);
  assert.equal(next.patterns['check-workflow'].status,'suspended');assert.equal(next.patterns['check-workflow'].observations[0].result,'fail');
});
test('mixed same-key evidence fails before semantic review and formal retry preserves its audit',async()=>{
  const {root,id,sessionId,dir}=fixture(),d=noOp();
  d.patterns=[{key:'check-workflow',scope:rule().scope,rule:rule().rule,polarity:'support',incident:'new-workflow-use',citations:[{seq:1,quote:'先查已有流程'}]}];d.observations=[{...observation(),assistantSeq:2}];
  let reviewed=0;await drain(root,{author,generate:async()=>d,review:async()=>{reviewed++;return allow();}});
  const paused=status(root).pending[0],evidence=fs.readFileSync(path.join(dir,'evidence.json'));
  assert.equal(reviewed,0);assert.match(paused.revision.feedback,/conflicts with patterns\[0\]/);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
  retry(root,id,{discardDraft:true});
  await drain(root,{author,generate:async({revision})=>{assert.match(revision.feedback,/conflicts with patterns/);return {...d,observations:[]};},review:allow});
  assert.equal(status(root).pending.length,0);assert.ok(fs.existsSync(path.join(dir,'attempts',paused.lastAttempt,'candidate.json')));assert.equal(fs.readdirSync(path.join(dir,'retries')).length,1);
  assert.deepEqual(fs.readFileSync(path.join(dir,'evidence.json')),evidence);
});

import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {zstdCompressSync}from'node:zlib';
import {initialize,discover,drain,status,pending,retry}from'../tools/runtime/scheduler.mjs';
import {grantQQOwner}from'../tools/runtime/workspace-registry.mjs';
import {config,hash,json,readJson}from'../tools/runtime/storage.mjs';
import {readSource,capture,verifyBatch}from'../tools/runtime/source.mjs';
import {repairQQEvidence,validateSupplement}from'../tools/runtime/qq-evidence-repair.mjs';
import {projectKey}from'../tools/film-connect.mjs';
import {DRAFT_SYSTEM,REVIEW_SYSTEM}from'../tools/runtime/prompts.mjs';
import {collectQQOwnerEvidence}from'../tools/runtime/qq-owner.mjs';
import {doctor}from'../tools/runtime/diagnostics.mjs';
const sid='session-aaaaaaaa-1111-4111-8111-111111111111',author='test-synthetic/qq-repair';
const noOp=()=>({schema:1,review:'synthetic no-change review',events:[],patterns:[],observations:[],relation:{delta:0,why:'no relationship credit',citations:[]}});
const allow=async()=>({accept:true,reason:'synthetic verified evidence'});
function save(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==='string'?value:json(value));}
function fixture({merged=false}={}){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'qq-proof-')),root=path.join(base,'library'),bridge=path.join(base,'bridge'),cwd=path.join(bridge,'state/agents'),sessions=path.join(base,'sessions');fs.mkdirSync(cwd,{recursive:true});
 for(const [p,v]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','库/底片/会话清单.jsonl':'','_状态/适应层.md':'# adaptation\n','_状态/关系.json':'{}','_状态/STATUS.md':'synthetic'}))save(path.join(root,p),v);
 initialize(root,{personaPresets:['jingyu'],sessionsRoot:sessions});const c=config(root);
 const m1={messageId:'m1',userId:'42',isOwner:true,text:'first original',time:1000},m2={messageId:'m2',userId:'42',isOwner:true,text:'second original',time:2000};
 const gate={libraryId:c.libraryId,ownerHash:hash('42'),roleHash:hash('role')};
 save(path.join(bridge,'config.json'),{ownerQQ:42,personaRuntime:{enabled:true,...gate}});save(path.join(bridge,'roles/role.md'),'role');save(path.join(bridge,'state/current-role.json'),{role:'role'});save(path.join(bridge,'state/sessions.json'),{sessions:{'private:42':sid}});
 const manifest={schema:1,...gate,sessions:{[sid]:{key:'private:42',cwd,preset:'qq-chat-v2',ownerHash:gate.ownerHash,roleHash:gate.roleHash,includeHistory:true}},messageSessions:{m1:sid,m2:sid},messageFacts:{m1:{time:1000,textHash:hash(m1.text)},m2:{time:2000,textHash:hash(m2.text)}}};
 const mf=path.join(bridge,'state/owner-persona-sessions.json');save(mf,manifest);
 const packet=messages=>({source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({messages})}]});
 const events=[{type:'session',version:4,id:sid,cwd,agentPreset:'qq-chat-v2',createdAt:Date.now()-1000},{type:'user/message',seq:1,time:3000,data:packet(merged?[m1,m2]:[m1])},...(!merged?[{type:'user/message',seq:3,time:4000,data:packet([m2])}]:[]),{type:'turn/end',seq:4,time:5000,data:{reason:{kind:'completed'}}}];
 const source=path.join(sessions,projectKey(cwd),sid,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,zstdCompressSync(Buffer.from(events.map(JSON.stringify).join('\n')+'\n')));
 grantQQOwner(root,{bridgeRoot:bridge,reason:'synthetic fixture authorization'});
 const full=capture(readSource(source,config(root)),config(root));
 const old={...full,transport:{kind:'qq-owner-private',audience:'owner-private',group:false},messages:[{...full.messages[0],text:m1.text}],humanCount:1};
 const job=path.join(root,'_状态/运行时/jobs',old.id);save(path.join(job,'evidence.json'),old);save(path.join(job,'status.json'),{state:'PENDING',attempts:0,nextAt:0});
 const late=()=>save(mf,manifest),early=()=>{const m=structuredClone(manifest);delete m.messageSessions.m2;delete m.messageFacts.m2;save(mf,m);};
 return {root,bridge,source,mf,manifest,full,old,job,late,early};
}
test('frozen authorization is stable under unrelated registration but rejects revocation and text/time changes',()=>{
 const f=fixture(),b=f.full;assert.equal(verifyBatch(b,config(f.root)).humanCount,2);
 const doc=structuredClone(f.manifest);doc.messageSessions.extra=sid;doc.messageFacts.extra={time:9000,textHash:hash('unrelated')};save(f.mf,doc);assert.equal(verifyBatch(b,config(f.root)).humanCount,2);
 doc.messageFacts.m1.time=999;save(f.mf,doc);assert.throws(()=>verifyBatch(b,config(f.root)),/authorization changed/);
 f.early();assert.throws(()=>verifyBatch(b,config(f.root)),/authorization changed/);
});
test('unregistered in-range owner speech defers capture and never becomes an empty completed batch',()=>{
 const f=fixture();f.early();assert.throws(()=>capture(readSource(f.source,config(f.root)),config(f.root)),/registration pending/);
 fs.unlinkSync(path.join(f.job,'evidence.json'));fs.unlinkSync(path.join(f.job,'status.json'));fs.rmdirSync(f.job);const d=discover(f.root);assert.equal(d.jobs.length,0);assert.ok(d.issues.some(i=>i.code==='RETRY'));assert.equal(Object.keys(readJson(path.join(f.root,'_状态/运行时/state.json')).receipts).length,0);
});
test('legacy pending revision preserves old evidence and cannot reuse cached acceptance after a crash',async()=>{
 const f=fixture(),raw=fs.readFileSync(path.join(f.job,'evidence.json'));
 save(path.join(f.job,'status.json'),{state:'PAUSED',attempts:3,nextAt:0});save(path.join(f.job,'accepted.json'),{draft:noOp(),verdict:{accept:true,reason:'old'}});
 assert.equal(repairQQEvidence(f.root).plans.length,1);repairQQEvidence(f.root,{apply:true,author,reason:'synthetic repair'});
 assert.deepEqual(fs.readFileSync(path.join(f.job,'evidence.json')),raw);
 save(path.join(f.job,'status.json'),{state:'PAUSED',attempts:3,nextAt:0}); // crash before status reset
 assert.equal(pending(f.root)[0].status.attempts,0);let generated=0;
 await drain(f.root,{author,generate:async({batch,revision})=>{generated++;assert.equal(batch.humanCount,2);assert.equal(revision,null);return noOp();},review:allow});
 assert.equal(generated,1);assert.equal(status(f.root).pending.length,0);assert.deepEqual(fs.readFileSync(path.join(f.job,'evidence.json')),raw);assert.equal(repairQQEvidence(f.root).plans.length,0);
});
test('committed missing speech gets one supplementary receipt without moving cursors or rewriting its base',async()=>{
 const f=fixture();f.early();await drain(f.root,{author,generate:async()=>noOp(),review:allow});
 const before=readJson(path.join(f.root,'_状态/运行时/state.json')),receipt=json(before.receipts[f.old.id]),cursor=json(before.cursors),watermarks=json(before.watermarks);assert.ok(before.receipts[f.old.id]);
 f.late();const applied=repairQQEvidence(f.root,{apply:true,author,reason:'synthetic backfill'});assert.equal(applied.plans[0].kind,'supplement');assert.equal(applied.plans[0].humanCount,1);assert.equal(repairQQEvidence(f.root).plans.length,0);
 let called=0;await drain(f.root,{author,generate:async({batch})=>{called++;assert.deepEqual(batch.messages.filter(m=>m.role==='user').map(m=>m.seq),[3]);assert.equal(batch.sessionId,sid);return noOp();},review:allow});assert.equal(called,1);
 const after=readJson(path.join(f.root,'_状态/运行时/state.json'));assert.equal(json(after.receipts[f.old.id]),receipt);assert.equal(json(after.cursors),cursor);assert.equal(json(after.watermarks),watermarks);assert.equal(Object.keys(after.receipts).length,2);assert.equal(repairQQEvidence(f.root).plans.length,0);
 const supplemental=readJson(path.join(f.root,'_状态/运行时/jobs',applied.plans[0].id,'evidence.json'));assert.throws(()=>validateSupplement(after,{...supplemental,id:'ev-'+'f'.repeat(64)}),/overlaps/);
});
test('a legacy merged seq is rejected instead of guessing which text was previously reviewed',()=>{
 const f=fixture({merged:true});assert.throws(()=>repairQQEvidence(f.root),/row changed or merged/);assert.equal(fs.existsSync(path.join(f.job,'evidence-revision.json')),false);
});
test('both maintenance roles distinguish actual replies from invented user actions',()=>{
 for(const s of [DRAFT_SYSTEM,REVIEW_SYSTEM]){assert.match(s,/已实际发出的助手答复可以/);assert.match(s,/不等于用户已经喝水/);assert.match(s,/不能再以/);}
});

test('a later range freezes only its new messages while prefix deduplication remains intact',()=>{
 const f=fixture(),s=readSource(f.source,config(f.root)),scope=s.classification.transport;
 const range={fromSeq:2,throughSeq:4},e=collectQQOwnerEvidence(s.events,range,scope,{freeze:true});
 assert.deepEqual(Object.keys(e.bindings),[hash('m2')]);assert.deepEqual(e.messages.map(m=>m.seq),[3]);
 const changed=structuredClone(scope);changed.messageFacts.m1.time=999;
 assert.deepEqual(collectQQOwnerEvidence(s.events,range,changed,{bindings:e.bindings}).messages,e.messages);
});

test('supplement enqueue is idempotent after evidence is committed but status is missing',async()=>{
 const f=fixture();f.early();await drain(f.root,{author,generate:async()=>noOp(),review:allow});f.late();
 const r=repairQQEvidence(f.root,{apply:true,author,reason:'synthetic repair'}),dir=path.join(f.root,'_状态/运行时/jobs',r.plans[0].id);
 fs.unlinkSync(path.join(dir,'status.json'));assert.equal(repairQQEvidence(f.root).plans.length,0);
 await drain(f.root,{author,generate:async()=>noOp(),review:allow});assert.equal(status(f.root).pending.length,0);
 assert.equal(Object.keys(readJson(path.join(f.root,'_状态/运行时/state.json')).receipts).length,2);
});

test('doctor recognizes valid supplements and crash revisions but still rejects corrupt bindings',async()=>{
 const f=fixture();f.early();await drain(f.root,{author,generate:async()=>noOp(),review:allow});f.late();
 const result=repairQQEvidence(f.root,{apply:true,author,reason:'synthetic repair'}),file=path.join(f.root,'_状态/运行时/jobs',result.plans[0].id,'evidence.json'),original=fs.readFileSync(file),q=()=>doctor(f.root,{deep:true}).checks.find(x=>x.id==='queue');
 assert.equal(q().status,'pending');assert.deepEqual(q().evidence.blocked,[]);assert.deepEqual(fs.readFileSync(file),original);
 const bad=JSON.parse(original);bad.repair.baseReceiptHash='f'.repeat(64);save(file,bad);assert.equal(q().status,'error');save(file,original.toString());
 const g=fixture();repairQQEvidence(g.root,{apply:true,author,reason:'synthetic repair'});save(path.join(g.job,'status.json'),{state:'PAUSED',attempts:3});
 const before=fs.readFileSync(path.join(g.job,'status.json')),r=doctor(g.root,{deep:true}).checks.find(x=>x.id==='queue');
 assert.equal(r.status,'pending');assert.equal(r.evidence.counts.PENDING,1);assert.deepEqual(fs.readFileSync(path.join(g.job,'status.json')),before);
});

test('formal retry retains current evidence revision feedback while preserving old drafts',async()=>{
 const f=fixture();repairQQEvidence(f.root,{apply:true,author,reason:'synthetic repair'});
 const statusFile=path.join(f.job,'status.json'),initial=readJson(statusFile),token='synthetic-failed',candidate=noOp();
 save(path.join(f.job,'attempts',token,'candidate.json'),candidate);save(statusFile,{...initial,state:'PAUSED',attempts:3,lastAttempt:token,error:'synthetic semantic feedback'});
 retry(f.root,f.old.id,{discardDraft:true});const effective=pending(f.root)[0].status;
 assert.equal(effective.evidenceRevision,initial.evidenceRevision);assert.equal(effective.revision.feedback,'synthetic semantic feedback');assert.deepEqual(effective.revision.previousDraft,candidate);
 await drain(f.root,{author,generate:async({revision})=>{assert.equal(revision.feedback,'synthetic semantic feedback');return noOp();},review:allow});
 assert.equal(status(f.root).pending.length,0);assert.deepEqual(readJson(path.join(f.job,'attempts',token,'candidate.json')),candidate);
});

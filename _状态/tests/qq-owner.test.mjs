import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {createHash}from'node:crypto';
import {qqOwnerScope,qqOwnerBindingStatus,collectQQOwnerEvidence,qqOwnerRoutingMessages}from'../tools/runtime/qq-owner.mjs';
import {classifySession}from'../tools/runtime/source-provenance.mjs';
import {initialize,discover,drain}from'../tools/runtime/scheduler.mjs';
import {grantQQOwner,refreshQQOwnerRole}from'../tools/runtime/workspace-registry.mjs';
import {config}from'../tools/runtime/storage.mjs';
import {projectKey}from'../tools/film-connect.mjs';
import {zstdCompressSync}from'node:zlib';
import {readSource,capture,verifyBatch}from'../tools/runtime/source.mjs';
import {applyAdapter}from'../tools/runtime/dsh-adapter.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const base=fs.mkdtempSync(path.join(os.tmpdir(),'qq-owner-test-'));let serial=0;
const id='session-aaaaaaaa-1111-4111-8111-111111111111',other='session-bbbbbbbb-1111-4111-8111-111111111111';
function save(root,p,v){const f=path.join(root,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof v==='string'?v:JSON.stringify(v));}
function fixture(){
 const root=path.join(base,String(++serial)),cwd=path.join(root,'state/agents'),libraryId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';fs.mkdirSync(cwd,{recursive:true});
 const gate={kind:'qq-owner-private',bridgeRoot:root,libraryId,ownerHash:hash('42'),roleHash:hash('synthetic role')};
 save(root,'config.json',{ownerQQ:42,personaRuntime:{enabled:true,...gate}});save(root,'state/current-role.json',{role:'role'});save(root,'roles/role.md','synthetic role');
 save(root,'state/sessions.json',{sessions:{'private:42':id,'group:8':other}});
 const human={messageId:'m1',seq:1,userId:'42',isOwner:true,isSelf:false,text:'原话，保留条件',time:1000};
 save(root,'state/social-v2.json',{conversations:{'private:42':{recentMessages:[human],unread:[human]}}});
 save(root,'state/owner-persona-sessions.json',{schema:1,libraryId,ownerHash:gate.ownerHash,roleHash:gate.roleHash,sessions:{[id]:{key:'private:42',cwd,preset:'qq-chat-v2',ownerHash:gate.ownerHash,roleHash:gate.roleHash,includeHistory:true}},messageSessions:{m1:id},messageFacts:{m1:{time:1000,textHash:hash(human.text)}}});
 const header={id,cwd,agentPreset:'qq-chat-v2'},identity={libraryId,workspaceRoot:cwd,personaPresets:['qq-chat-v2'],workspaces:[{id:'qq-owner',enabled:true,workspaceRoot:cwd,personaPresets:['qq-chat-v2'],sourceGate:gate}]};
 return {root,cwd,gate,header,identity,human};
}
test('only manifest-authenticated owner private sessions qualify, even with shared cwd and preset',()=>{
 const f=fixture();assert.equal(classifySession(f.header,f.identity).kind,'main');
 assert.equal(classifySession({...f.header,id:other},f.identity).kind,'foreign');
 assert.equal(classifySession({...f.header,parentSession:'parent'},f.identity).kind,'auxiliary');
});
test('owner or role changes, forged group manifest rows, and missing binding fail closed',()=>{
 const f=fixture(),manifest=path.join(f.root,'state/owner-persona-sessions.json');
 const d=JSON.parse(fs.readFileSync(manifest));d.sessions[other]={...d.sessions[id],key:'group:8'};save(f.root,'state/owner-persona-sessions.json',d);
 assert.equal(classifySession({...f.header,id:other},f.identity).kind,'foreign');
 save(f.root,'roles/role.md','changed');assert.equal(classifySession(f.header,f.identity).kind,'foreign');save(f.root,'roles/role.md','synthetic role');
 const c=JSON.parse(fs.readFileSync(path.join(f.root,'config.json')));c.ownerQQ=43;save(f.root,'config.json',c);assert.equal(classifySession(f.header,f.identity).kind,'foreign');
 fs.unlinkSync(manifest);assert.equal(classifySession(f.header,f.identity).kind,'foreign');
});
test('a prepared bridge role revision is reported as drift, without silently widening the owner grant',()=>{
 const f=fixture();assert.equal(qqOwnerBindingStatus(f.gate,f.identity.libraryId).ready,true);
 const next=hash('synthetic role v2'),cfg=JSON.parse(fs.readFileSync(path.join(f.root,'config.json'))),m=JSON.parse(fs.readFileSync(path.join(f.root,'state/owner-persona-sessions.json')));
 save(f.root,'roles/role.md','synthetic role v2');cfg.personaRuntime.roleHash=next;m.roleHash=next;for(const row of Object.values(m.sessions))row.roleHash=next;
 save(f.root,'config.json',cfg);save(f.root,'state/owner-persona-sessions.json',m);
 assert.equal(qqOwnerBindingStatus(f.gate,f.identity.libraryId).code,'QQ_OWNER_ROLE_DRIFT');assert.equal(classifySession(f.header,f.identity).kind,'foreign');
 assert.equal(qqOwnerBindingStatus({...f.gate,roleHash:next},f.identity.libraryId).ready,true);
});

test('explicit same-persona role refresh keeps all business watermarks and raw identity scopes intact',()=>{
 const f=fixture(),library=path.join(f.root,'library'),sessions=path.join(f.root,'sources');
 for(const [p,s]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','_状态/适应层.md':'# 适应层\n','_状态/关系.json':'{}','库/底片/会话清单.jsonl':''}))save(library,p,s);
 initialize(library,{personaPresets:['jingyu'],sessionsRoot:sessions});let c=config(library),cfg=JSON.parse(fs.readFileSync(path.join(f.root,'config.json'))),m=JSON.parse(fs.readFileSync(path.join(f.root,'state/owner-persona-sessions.json')));cfg.personaRuntime.libraryId=c.libraryId;m.libraryId=c.libraryId;save(f.root,'config.json',cfg);save(f.root,'state/owner-persona-sessions.json',m);
 grantQQOwner(library,{bridgeRoot:f.root,reason:'synthetic initial owner grant'});c=config(library);const old=c.workspaces.find(w=>w.id==='qq-owner').sourceGate.roleHash;
 const state=fs.readFileSync(path.join(library,'_状态/运行时/state.json')),next=hash('synthetic role v2');save(f.root,'roles/role.md','synthetic role v2');cfg.personaRuntime.roleHash=next;m.roleHash=next;for(const row of Object.values(m.sessions))row.roleHash=next;save(f.root,'config.json',cfg);save(f.root,'state/owner-persona-sessions.json',m);
 assert.ok(discover(library).issues.some(i=>i.code==='QQ_OWNER_ROLE_DRIFT'));
 assert.throws(()=>refreshQQOwnerRole(library,{bridgeRoot:f.root,oldRoleHash:old,newRoleHash:next}),/authorization/);
 const r=refreshQQOwnerRole(library,{bridgeRoot:f.root,oldRoleHash:old,newRoleHash:next,reason:'explicit same persona, updated card',author:'synthetic-test/current'});assert.equal(r.changed,true);assert.equal(r.groupAccess,false);assert.deepEqual(fs.readFileSync(path.join(library,'_状态/运行时/state.json')),state);
 const granted=config(library).workspaces.find(w=>w.id==='qq-owner');assert.equal(granted.sourceGate.roleHash,next);assert.equal(granted.roleRevisions[0].oldRoleHash,old);assert.equal(qqOwnerBindingStatus(granted.sourceGate,c.libraryId).ready,true);
 assert.equal(refreshQQOwnerRole(library,{bridgeRoot:f.root,oldRoleHash:old,newRoleHash:next,reason:'same verified request',author:'synthetic-test/current'}).changed,false);
});
test('real owner speech is extracted and deduplicated; automatic prompts and self/group messages are excluded',()=>{
 const f=fixture(),scope=qqOwnerScope(f.header,f.gate,f.identity.libraryId);
 const packet=rows=>'【角色与自动唤醒：继续 T-9999】\n【本次消息快照】\n'+JSON.stringify({messages:rows})+'\n以上消息已提供';
 const event=(seq,text)=>({type:'user/message',seq,time:2000,data:{source:{kind:'user'},content:[{type:'text',text}]}});
 const a=event(1,packet([f.human,{...f.human,messageId:'bad',isSelf:true},{...f.human,messageId:'group',userId:'43'}]));
 const events=[a,event(2,packet([f.human])),event(3,'【管理员】这是自动提示，没有结构化入站证据')];
 const all=collectQQOwnerEvidence(events,{fromSeq:0,throughSeq:3},scope);
 assert.equal(all.humanCount,1);assert.equal(all.messages[0].text,f.human.text);assert.equal(all.messages[0].time,1000);assert.equal(all.messages[0].transportTimeApproximate,false);
 assert.equal(collectQQOwnerEvidence(events,{fromSeq:2,throughSeq:3},scope).humanCount,0);
 const routed=qqOwnerRoutingMessages([{id:'input',...a.data}],scope);assert.equal(routed[0].content[0].text,f.human.text);assert.doesNotMatch(routed[0].content[0].text,/T-9999/);
});
test('only successful same-private transport reads/sends become evidence; templates and tokens never do',()=>{
 const f=fixture(),scope=qqOwnerScope(f.header,f.gate,f.identity.libraryId);
 const call=(seq,callId,name,args)=>({type:'tool/call',seq,time:2000,data:{callId,name,arguments:JSON.stringify(args)}});
 const result=(seq,callId,body,isError=false)=>({type:'tool/result',seq,time:2000,data:{message:{toolCallId:callId,isError,content:[{type:'text',text:JSON.stringify(body)}]}}});
 const events=[call(1,'read','mcp__snowluma__qq_get_unread_messages',{key:'private:42',token:'secret'}),result(2,'read',{ok:true,key:'private:42',messages:[f.human]}),call(3,'send','mcp__snowluma__qq_send_message',{key:'private:42',messages:[{text:'实际发送的答复'}],token:'secret'}),result(4,'send',{ok:true,key:'private:42',sent:1,failed:0}),call(5,'group','mcp__snowluma__qq_send_message',{key:'group:8',messages:[{text:'群聊不可导入'}]}),result(6,'group',{ok:true,key:'group:8',sent:1,failed:0}),call(7,'fail','mcp__snowluma__qq_send_message',{key:'private:42',messages:['失败不可导入']}),result(8,'fail',{ok:false,key:'private:42',sent:0,failed:1})];
 const e=collectQQOwnerEvidence(events,{fromSeq:0,throughSeq:8},scope);assert.equal(e.humanCount,1);assert.equal(e.assistantCount,1);assert.equal(e.messages[1].text,'实际发送的答复');assert.doesNotMatch(JSON.stringify(e),/secret|群聊不可导入|失败不可导入/);
});
test('message ownership survives owner session rotation and prevents replay in the next session',()=>{
 const f=fixture();save(f.root,'state/sessions.json',{sessions:{'private:42':other}});const d=JSON.parse(fs.readFileSync(path.join(f.root,'state/owner-persona-sessions.json')));d.sessions[other]={...d.sessions[id],includeHistory:false};save(f.root,'state/owner-persona-sessions.json',d);
 const scope=qqOwnerScope({...f.header,id:other},f.gate,f.identity.libraryId),event={type:'user/message',seq:1,time:2000,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({messages:[f.human]})}]}};
 assert.equal(collectQQOwnerEvidence([event],{fromSeq:0,throughSeq:1},scope).humanCount,0);
});
test('private reply string and JSON-array forms are recorded only after exact-target send success',()=>{
 const f=fixture(),scope=qqOwnerScope(f.header,f.gate,f.identity.libraryId),events=[];
 for(const [i,arg]of ['单条字符串',JSON.stringify(['JSON数组字符串'])].entries()){
  events.push({type:'tool/call',seq:i*2,time:2000,data:{callId:'s'+i,name:'mcp__snowluma__qq_send_message',arguments:JSON.stringify({key:'private:42',messages:arg})}},{type:'tool/result',seq:i*2+1,time:2000,data:{message:{toolCallId:'s'+i,isError:false,content:[{type:'text',text:JSON.stringify({ok:true,key:'private:42',sent:1,failed:0})}]}}});
 }
 const e=collectQQOwnerEvidence(events,{fromSeq:0,throughSeq:5},scope);assert.deepEqual(e.messages.map(m=>m.text),['单条字符串','JSON数组字符串']);
});
test('owner history follows real discover/review/commit and injection paths while group access stays closed',async()=>{
 const f=fixture(),library=path.join(f.root,'library'),sessions=path.join(f.root,'sources');
 for(const [p,s]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'shared-memory-marker','库/PROTOCOL.md':'synthetic protocol','库/表达纪律.md':'synthetic discipline','_状态/适应层.md':'# 适应层\n','_状态/关系.json':'{}','_状态/STATUS.md':'# synthetic facts'}))save(library,p,s);
 initialize(library,{personaPresets:['jingyu'],sessionsRoot:sessions});const c=config(library);
 const cfg=JSON.parse(fs.readFileSync(path.join(f.root,'config.json')));cfg.personaRuntime.libraryId=c.libraryId;save(f.root,'config.json',cfg);
 const manifest=JSON.parse(fs.readFileSync(path.join(f.root,'state/owner-persona-sessions.json')));manifest.libraryId=c.libraryId;save(f.root,'state/owner-persona-sessions.json',manifest);
 const packet='【角色卡和自动唤醒，不是真人】\n【本次消息快照】\n'+JSON.stringify({messages:[f.human]});
 const events=[{type:'user/message',seq:1,time:2000,data:{source:{kind:'user'},content:[{type:'text',text:packet}]}},{type:'turn/end',seq:2,time:2001,data:{reason:{kind:'completed'}}}];
 const source=(sessionId)=>{const h={type:'session',version:4,id:sessionId,cwd:f.cwd,agentPreset:'qq-chat-v2',createdAt:Date.now()-30000};const file=path.join(sessions,projectKey(f.cwd),sessionId,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from([h,...events].map(JSON.stringify).join('\n')+'\n')));return {h,file};};
 const owner=source(id),group=source(other),raw=fs.readFileSync(owner.file);
 grantQQOwner(library,{bridgeRoot:f.root,reason:'synthetic owner-private history authorization'});
 const discovery=discover(library);assert.deepEqual(discovery.issues,[]);assert.equal(discovery.jobs.length,1);
 const batch=JSON.parse(fs.readFileSync(path.join(library,'_状态/运行时/jobs',discovery.jobs[0],'evidence.json')));
 assert.equal(batch.sessionId,id);assert.equal(batch.transport.kind,'qq-owner-private');assert.equal(batch.transport.group,false);assert.equal(batch.humanCount,1);assert.equal(batch.messages[0].text,f.human.text);assert.equal(verifyBatch(batch,config(library)).corroboration.facts.length,0);
 const noOp={schema:1,review:'synthetic review',events:[],patterns:[],observations:[],relation:{delta:0,why:'no relationship delta',citations:[]}};
 assert.equal((await drain(library,{generate:async()=>noOp,review:async()=>({accept:true,reason:'synthetic independent review'}),author:'synthetic-test/current'})).length,1);
 assert.deepEqual(fs.readFileSync(owner.file),raw);assert.equal(discover(library).jobs.length,0);
 const hooks=new Map(),ctx={on:(n,fn)=>hooks.set(n,fn),agents:{list:()=>[]}};
 const adapter=applyAdapter(ctx,{root:library,backgroundDelayMs:60000,createUserMessage:m=>m});
 try{
  const inject=async h=>hooks.get('agent/pre-step')({agent:{id:h.id,sessionId:h.id,session:{id:h.id,header:h}},messages:[],signal:new AbortController().signal},async()=>({kind:'continue',messages:[]}));
  const accepted=await inject(owner.h);assert.ok(accepted.messages.some(m=>m.source?.kind==='persona-runtime'));const injected=accepted.messages.at(-1);assert.match(injected.content[0].text,/synthetic protocol/);assert.match(injected.content[0].text,/synthetic discipline/);assert.equal(injected.source.personaRules.mode,'loaded');assert.equal(injected.source.personaRules.disciplineHash,hash('synthetic discipline')); 
  const moods=async h=>(await inject(h)).messages.flatMap(m=>m.content[0].text.split(/\r?\n/u)).filter(row=>row.startsWith('【此刻状态】'));
  assert.deepEqual(await moods(owner.h),[]);
  save(library,'库/①人格.md','## 你的波动光谱\n性情温和。');
  const neutral=await moods(owner.h);assert.equal(neutral.length,1);assert.doesNotMatch(neutral[0],/尾巴/u);
  save(library,'库/①人格.md','# ① 人格层 · 指针\n');
  save(library,'库/②模糊/派生.json',{personaFile:'cards/persona.md'});
  save(library,'cards/persona.md','## 你的波动光谱\n有一条鲸尾。');
  assert.match((await moods(owner.h))[0],/尾巴/u);
  assert.equal((await inject(group.h)).messages.length,0);
 }finally{await hooks.get('dispose')();}
});

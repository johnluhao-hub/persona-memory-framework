import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {hash,json,config,atomic} from '../tools/runtime/storage.mjs';
import {initialize,discover,drain,status,retry} from '../tools/runtime/scheduler.mjs';
import {projectKey} from '../tools/film-connect.mjs';
import {classifySession,citationCatalog,literalQuoteSources} from '../tools/runtime/source-provenance.mjs';
import {collectQQChannelEvidence,qqChannelScope,groupProjection} from '../tools/runtime/qq-channel.mjs';
import {readSource,verifyBatch} from '../tools/runtime/source.mjs';
import {validateDraft} from '../tools/runtime/domain.mjs';
import {GROUP_MACHINE_REASON,assertPreferenceConsistency,needsIndependentReview} from '../tools/runtime/maintenance-output.mjs';
import {anchoredEntry} from '../tools/runtime/fuzzy-anchors.mjs';
import {boundQQSurface,canConcludeQQ} from '../tools/runtime/qq-foreground.mjs';
import {recallQQ} from '../tools/runtime/qq-recall.mjs';
import {defaultRelation} from '../tools/relation.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {connectQQChannels,initializeQQAnchorReading} from '../tools/connect-qq-channels.mjs';
import {reconstructionStatus,setReconstruction} from '../tools/runtime/reconstruction-jobs.mjs';
import {published} from '../tools/runtime/transaction.mjs';
import {contextReport} from '../tools/runtime/context-inspection.mjs';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {CODE_FILES} from '../tools/runtime/code-manifest.mjs';
import {buildRelease} from '../tools/runtime/deployment.mjs';
import {fileURLToPath} from 'node:url';
import {flushSources} from '../tools/runtime/durability.mjs';
const base=fs.mkdtempSync(path.join(os.tmpdir(),'qq-channel-'));let serial=0;
const sid='session-aaaaaaaa-1111-4111-8111-111111111111',foreign='session-bbbbbbbb-1111-4111-8111-111111111111',key='group:8';
const save=(r,p,v)=>{const f=path.join(r,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof v==='string'?v:json(v));};

async function waitQueued(check){const end=Date.now()+25000;while(!check()){if(Date.now()>end)throw Error('queued continuation did not run within 25s');await new Promise(r=>setTimeout(r,100));}}
function queuedHarness(f,handler){
 const hooks={},agent={id:sid,session:{header:f.header}},rows=[...f.events,{type:'request/header',seq:2,time:Date.now()+3000,data:{header:{config:{provider:'synthetic',model:'test-model'}}}}];
 const write=()=>fs.writeFileSync(f.file,zstdCompressSync(Buffer.from([f.header,...rows].map(JSON.stringify).join('\n')+'\n')));write();
 const ctx={on(n,fn){(hooks[n]??=[]).push(fn);},agents:{list:()=>[]},sessions:{flush:async()=>true},logger:()=>({warn(){}}),llm:{prepareCall:async config=>({config,async *stream(options){const value=await handler(options,{hooks,agent});yield {type:'text-delta',text:typeof value==='string'?value:JSON.stringify(value)};yield {type:'finish',reason:{kind:'stop'}};}})}};
 const adapter=applyAdapter(ctx,{root:f.library,createUserMessage:m=>m,backgroundDelayMs:30*60*1000});return {hooks,agent,adapter,rows,write};
}

function trustDraft(group,fields={}){
  const actor=group?'小明':'他',a={schema:2,event:actor+'说喜欢苹果。',attitude:'我听着开心。',details:[],warm:actor+'喜欢苹果。',keywords:{event:'喜欢苹果',attitude:'开心'},...fields};
  return {...queuedNoOp(),events:[{incident:'apples',citations:[{seq:0,quote:'我喜欢苹果。'}],memory:{type:'shi',arousal:'弱',direction:'亮',text:a.event+a.attitude+a.details.join(''),anchors:a,evidence:{hasOutcome:false,confirmed:false,corrected:false}}}]};
}
test('every retained fact is grounded, including actions hidden in impressions and cold keywords',()=>{
  const f=fixture(),messages=collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},qqChannelScope(f.header,f.gate,f.c.libraryId),{freeze:true}).messages;
  for(const group of [false,true]){
    const b=group?{transport:{kind:'qq-channel',group:true},messages}:{messages:[{role:'user',seq:0,text:'我喜欢苹果。',time:100}]};
    Object.assign(b,{libraryId:f.c.libraryId,sessionId:sid});
    const subject=group?'小明':'他',check=d=>{validateDraft(b,d,{newAdmission:true,ownerLibrary:!group});return needsIndependentReview(b,d);};
    assert.equal(check(trustDraft(group)),false);
    for(const x of [{attitude:'我亲手把照片贴进了相册。'},{warm:subject+'最讨厌苹果。'},{warm:subject+'不喜欢苹果。'},
      {keywords:{event:'喜欢苹果',attitude:'我贴了照片'}},{keywords:{event:'厌恶苹果',attitude:'开心'}},
      {details:['后来又买了三箱。']},{event:subject+'说喜欢苹果，还买了三箱。'},{warm:subject+'去果园了。'}])
      assert.equal(check(trustDraft(group,x)),true,JSON.stringify(x));
  }
  for(const text of ['如果我喜欢苹果。','“我喜欢苹果。”是他说的。','我喜欢苹果。才怪。','我喜欢苹果。其实是玩笑。']){
    const b={messages:[{role:'user',seq:0,text,time:100}]};
    assert.ok(needsIndependentReview(b,trustDraft(false)));
    assert.doesNotThrow(()=>assertPreferenceConsistency(b,trustDraft(false,{warm:'他不喜欢苹果。'})));
  }
});
test('a mistaken accepting reviewer cannot publish a direct same-object polarity reversal',async()=>{
  const f=fixture(),id=discover(f.library).jobs[0];let calls=0;
  const res=await drain(f.library,{author:'synthetic/trust',generatedDraftSchema:3,
    generate:async()=>trustDraft(true,{warm:'小明最讨厌苹果。'}),review:async()=>{calls++;return {accept:true,reason:'synthetic erroneous acceptance'}}});
  assert.equal(calls,1);assert.deepEqual(res,[]);
  assert.equal(fs.existsSync(path.join(f.library,'_状态/运行时/jobs',id,'accepted.json')),false);
  const job=status(f.library).pending[0];assert.equal(job.state,'REVISING');assert.match(job.error,/anchors\.warm.*preference/);
  assert.equal(fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl'),'utf8'),'');
  assert.ok(!JSON.parse(fs.readFileSync(path.join(f.library,'_状态/运行时/state.json'))).receipts[id]);
});
test('the cited member clock wins over the surrounding packet when a different member spoke first',async()=>{
  const f=fixture(),id=discover(f.library).jobs[0];
  const b=JSON.parse(fs.readFileSync(path.join(f.library,'_状态/运行时/jobs',id,'evidence.json')));
  const {speakers}=b.messages[0],second=speakers[1].time;
  assert.ok(second>b.messages[0].time);
  const d=trustDraft(true,{event:'小红说不喜欢苹果。',warm:'小红不喜欢苹果。',keywords:{event:'不喜欢苹果',attitude:'开心'}});
  d.events[0].citations=[{seq:0,quote:'我不喜欢苹果。'}];
  const result=await drain(f.library,{author:'synthetic/trust',generatedDraftSchema:3,generate:async()=>d,review:async()=>({accept:true,reason:'verified'})});
  assert.deepEqual(result,[id]);
  assert.equal(Date.parse(JSON.parse(fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl'))).occurredAt),second);
});

const queuedNoOp=()=>({schema:3,review:'合成无事审阅',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}});

test('QQ queued revision and following range bypass scan interval even after a concurrent idle event',async()=>{
 const f=fixture();let generations=0,reviews=0;
 const h=queuedHarness(f,async(options,{hooks,agent})=>{if(options.system.includes('独立的语义复核')){reviews++;return {accept:true,reason:'合成独立复核'};}generations++;if(generations===1){hooks['agent/status'][0]({agent,status:'idle'});return '{broken';}return queuedNoOp();});
 try{
  await h.adapter.maintain(h.agent);assert.equal(status(f.library).pending[0].state,'REVISING');assert.equal(generations,1);
  const m={messageId:'m3',userId:'12',sender:'小明',text:'我又说了一句话。',time:Date.now()+4000};
  const scope=f.manifest.scopes[key];scope.messageFacts.m3={userId:m.userId,sender:m.sender,time:m.time,textHash:hash(m.text)};scope.messageSessions.m3=sid;save(f.bridge,'state/channel-persona-sessions.json',f.manifest);
  h.rows.push({type:'user/message',seq:3,time:m.time,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({key,messages:[m]})}]}},{type:'turn/end',seq:4,time:m.time+1,data:{reason:{kind:'completed'}}});h.write();discover(f.library);
  assert.equal(status(f.library).pending.length,2);assert.equal(status(f.library).pending.filter(j=>j.blockedBy).length,1);
  await waitQueued(()=>status(f.library).pending.length===0);assert.equal(generations,3);assert.equal(reviews,0);
  const calls=generations+reviews;h.hooks['agent/status'][0]({agent:h.agent,status:'idle'});await new Promise(r=>setTimeout(r,100));assert.equal(generations+reviews,calls,'empty-queue idle still uses the ordinary scan interval');
 }finally{await h.hooks.dispose[0]();}
});

test('QQ fast queue continuation still pauses at three failures and never skips or resets the head',async()=>{
 const f=fixture();let calls=0;const h=queuedHarness(f,async()=>{calls++;return '{broken';});
 try{const raw=fs.readFileSync(f.file);await h.adapter.maintain(h.agent);await waitQueued(()=>status(f.library).pending[0]?.state==='PAUSED');const q=status(f.library).pending[0];assert.equal(q.attempts,3);assert.equal(calls,3);await h.adapter.maintain(h.agent);assert.equal(calls,3);assert.equal(status(f.library).pending[0].id,q.id);assert.deepEqual(fs.readFileSync(f.file),raw);}finally{await h.hooks.dispose[0]();}
});
function fixture(){
  const root=path.join(base,String(++serial)),bridge=path.join(root,'bridge'),cwd=path.join(bridge,'agents'),library=path.join(root,'library'),sessions=path.join(root,'sources');fs.mkdirSync(cwd,{recursive:true});
  for(const [p,v]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'group-only-memory','_状态/适应层.md':'# adaptation\n','_状态/关系.json':defaultRelation(),'库/底片/会话清单.jsonl':''}))save(library,p,v);
  save(library,'库/PROTOCOL.md','SHARED READING PROTOCOL');save(library,'库/表达纪律.md','SHARED EXPRESSION DISCIPLINE');
  const c=initialize(library,{personaPresets:['qq-chat-v2'],workspaceRoot:cwd,sessionsRoot:sessions}),roleHash=hash('public persona');
  const gate={kind:'qq-channel',key,bridgeRoot:bridge,libraryId:c.libraryId,roleHash};
  save(library,'_状态/runtime-config.json',{...c,qqChannel:{key}});
  save(library,'_状态/运行时/workspaces.json',{schema:1,libraryId:c.libraryId,revision:1,workspaces:[{id:'primary',workspaceRoot:cwd,factRoot:library,projectId:null,enabled:true,personaPresets:c.personaPresets,installedAt:c.installedAt,sourceGate:gate}]});
  save(bridge,'config.json',{ownerQQ:42,allow:{groups:['8']},personaRuntime:{enabled:true,channelMemory:{enabled:true,scopes:{[key]:{libraryId:c.libraryId,roleHash,root:library}}}}});
  save(bridge,'roles/public.md','public persona');save(bridge,'state/current-role.json',{role:'public'});
  const rows=[{messageId:'m1',userId:'12',sender:'小明',text:'我喜欢苹果。',time:Date.now()+1000},{messageId:'m2',userId:'13',sender:'小红',text:'我不喜欢苹果。',time:Date.now()+1001}];
  const manifest={schema:1,scopes:{[key]:{libraryId:c.libraryId,roleHash,sessions:{[sid]:{key,cwd,preset:'qq-chat-v2'}},messageFacts:Object.fromEntries(rows.map(m=>[m.messageId,{userId:m.userId,sender:m.sender,time:m.time,textHash:hash(m.text)}])),messageSessions:{m1:sid,m2:sid}}}};
  save(bridge,'state/channel-persona-sessions.json',manifest);
  const header={type:'session',version:4,id:sid,cwd,agentPreset:'qq-chat-v2',createdAt:Date.now()+1000};
  const events=[{type:'user/message',seq:0,time:Date.now()+1000,data:{source:{kind:'user'},content:[{type:'text',text:'system token SECRET\n【本次消息快照】\n'+JSON.stringify({key,messages:rows.map(({time,...m})=>({...m,at:'10:00',ago:'3s'}))})}]}},{type:'turn/end',seq:1,time:Date.now()+2000,data:{reason:{kind:'completed'}}}];
  const file=path.join(sessions,projectKey(cwd),sid,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from([header,...events].map(JSON.stringify).join('\n')+'\n')));
  return {root,bridge,library,cwd,header,events,rows,manifest,gate,file,c:config(library)};
}
test('channel scope uses an exact independent library, role and session grant',()=>{
  const f=fixture();assert.equal(classifySession(f.header,f.c).kind,'main');
  for(const h of [{...f.header,id:foreign},{...f.header,agentPreset:'other'},{...f.header,parentSession:sid}])assert.notEqual(classifySession(h,f.c).kind,'main');
  assert.equal(qqChannelScope(f.header,{...f.gate,libraryId:'other'},f.c.libraryId),null);
  assert.equal(qqChannelScope(f.header,{...f.gate,key:'private:42'},f.c.libraryId),null);
  const cfg=JSON.parse(fs.readFileSync(path.join(f.bridge,'config.json')));
  save(f.bridge,'config.json',{...cfg,deny:{groups:['8']}});assert.equal(classifySession(f.header,f.c).kind,'foreign');
  save(f.bridge,'config.json',{...cfg,allow:{groups:[]}});assert.equal(classifySession(f.header,f.c).kind,'foreign');
  save(f.bridge,'config.json',cfg);
  save(f.bridge,'roles/public.md','changed persona');assert.equal(classifySession(f.header,f.c).kind,'foreign');
});
test('multiple speakers, opposite attitudes, literal text and original times remain distinct',()=>{
  const f=fixture(),scope=qqChannelScope(f.header,f.gate,f.c.libraryId),e=collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},scope,{freeze:true});
  assert.equal(e.humanCount,1);assert.deepEqual(e.messages[0].speakers.map(p=>p.speakerId),['12','13']);assert.match(e.messages[0].text,/小明.*喜欢苹果/);assert.match(e.messages[0].text,/小红.*不喜欢苹果/);assert.doesNotMatch(JSON.stringify(e),/SECRET/);
  assert.deepEqual(collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},scope,{bindings:e.bindings}).messages,e.messages);
});
test('unregistered replay, changed speaker and changed original text cannot become channel evidence',()=>{
  const f=fixture(),scope=qqChannelScope(f.header,f.gate,f.c.libraryId);
  const changed=structuredClone(scope);changed.messageFacts.m1.userId='99';assert.throws(()=>collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},changed,{freeze:true}),/registration/);
  const rotated={...scope,sessionId:foreign};assert.equal(collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},rotated).humanCount,0);
  const bound=collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},scope,{freeze:true});scope.messageFacts.m1.time++;assert.throws(()=>collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},scope,{bindings:bound.bindings}),/binding|source/);
});
test('group scheduler admits an empty draft without calling review; raw bytes stay identical',async()=>{
  const f=fixture(),before=fs.readFileSync(f.file),d=discover(f.library);assert.deepEqual(d.issues,[]);assert.equal(d.jobs.length,1);
  const batch=JSON.parse(fs.readFileSync(path.join(f.library,'_状态/运行时/jobs',d.jobs[0],'evidence.json')));assert.equal(batch.transport.kind,'qq-channel');assert.equal(batch.transport.group,true);assert.equal(verifyBatch(batch,f.c).corroboration.facts.length,0);
  const draft={schema:2,review:'两位不同群友的意见分别保留，当前无须新增长期概括',events:[],patterns:[],observations:[],relation:{delta:0,why:'群聊不改变主人关系',citations:[]}};let generated=0,reviewed=0;
  const result=await drain(f.library,{generate:async()=>{generated++;return draft;},review:async()=>{reviewed++;return {accept:true,reason:'synthetic independent review'};},author:'synthetic/test'});
  assert.deepEqual(result,[batch.id]);assert.equal(generated,1);assert.equal(reviewed,0);assert.deepEqual(fs.readFileSync(f.file),before);
  assert.throws(()=>validateDraft(batch,{...draft,relation:{...draft.relation,delta:1}}),/cannot change/);
});
test('group routing ignores subjective first person and checks factual fields, member identity and whole-batch quote ambiguity',()=>{
  const f=fixture(),messages=collectQQChannelEvidence(f.events,{fromSeq:0,throughSeq:1},qqChannelScope(f.header,f.gate,f.c.libraryId),{freeze:true}).messages;
  const batch={messages,transport:{kind:'qq-channel',group:true}},anchors={event:'小明谈起苹果。',attitude:'我听着开心。',details:[],warm:'小明谈苹果。',keywords:{event:'苹果',attitude:'我开心'}};
  const memory={anchors:trustDraft(true).events[0].memory.anchors,evidence:{hasOutcome:false,confirmed:false,corrected:false}};
  const event={memory,citations:[{seq:0,quote:'我喜欢苹果。'}]},draft={events:[event]};
  const risk=(b=batch,e=event,identity)=>needsIndependentReview(b,{events:[e]},identity);
  assert.equal(risk(),false);assert.equal(risk(batch,{...event,memory:{...memory,anchors}}),true);
  for(const replacement of [{event:'我答应了。'},{details:['我去过果园。']},{warm:'我接话。'},{keywords:{event:'我问苹果'}}])
    assert.ok(risk(batch,{...event,memory:{...memory,anchors:{...anchors,...replacement}}}));
  for(const flag of ['hasOutcome','confirmed','corrected'])assert.ok(risk(batch,{...event,memory:{...memory,evidence:{...memory.evidence,[flag]:true}}}));
  for(const attitude of ['same','changed'])assert.ok(risk(batch,{...event,memory:{...memory,attitude}}));
  assert.ok(risk(batch,{...event,citations:[...event.citations,{seq:0,quote:'不喜欢苹果'}]}));
  const echo={...messages[0],seq:4,text:'我喜欢苹果。',speakers:[{speakerId:'13',speakerName:'小红',text:'我喜欢苹果。'}]};
  assert.ok(risk({...batch,messages:[...messages,echo]}));
  const named=structuredClone(batch);named.messages[0].speakers[1].speakerName='银翼（群友）';
  assert.ok(risk(named,event,{personaText:'# 角色卡：银翼'}));
  assert.ok(risk(named,event,{personaPresets:['银翼']}));
  named.messages[0].speakers[1].speakerName='dEePsEeK-2';assert.ok(risk(named));
  assert.equal(needsIndependentReview(named,{events:[{memory:null}]}),false);
  for(const transport of [undefined,{kind:'qq-channel',group:false},{kind:'qq-owner-private'}])assert.ok(needsIndependentReview({...batch,transport},draft));
});
test('a low-risk nonempty group draft seals its anchors and commits a normal receipt without a reviewer',async()=>{
  const f=fixture(),id=discover(f.library).jobs[0],draft=queuedNoOp();
  const anchors={schema:2,event:'小明说喜欢苹果。',attitude:'我听着开心。',details:[],warm:'小明喜欢苹果。',keywords:{event:'喜欢苹果',attitude:'开心'}};
  draft.events=[{incident:'apples',citations:[{seq:0,quote:'我喜欢苹果。'}],memory:{type:'shi',arousal:'弱',direction:'亮',text:anchors.event+anchors.attitude,anchors,evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];
  const result=await drain(f.library,{author:'synthetic/test',generate:async()=>draft,review:async()=>assert.fail('unexpected review')});
  assert.deepEqual(result,[id]);
  const load=rel=>JSON.parse(fs.readFileSync(path.join(f.library,rel),'utf8'));
  const accepted=load('_状态/运行时/jobs/'+id+'/accepted.json'),state=load('_状态/运行时/state.json');
  assert.equal(accepted.verdict.reason,GROUP_MACHINE_REASON);assert.equal(state.receipts[id].draftHash,accepted.draftHash);
  assert.equal(anchoredEntry(load('库/②模糊/条目.jsonl'),{libraryId:f.c.libraryId}).kind,'anchor-keywords');
});
test('explicit group source recovery projects the same source-bound note across generation failures',async()=>{
  const f=fixture(),id=discover(f.library).jobs[0],dir=path.join(f.library,'_状态/运行时/jobs',id);
  const evidence=JSON.parse(fs.readFileSync(path.join(dir,'evidence.json'),'utf8'));
  const fail=()=>{throw Object.assign(Error('synthetic malformed generation'),{code:'REVISION'});};
  const author='synthetic/source-only',review=async()=>{throw Error('invalid generations cannot reach review');};
  for(let i=0;i<3;i++){
    const job=status(f.library).pending[0];
    await drain(f.library,{author,now:()=>Math.max(Date.now(),job.nextAt)+1,generate:fail,review});
  }
  const paused=status(f.library).pending[0];
  assert.equal(paused.state,'PAUSED');
  const sourceNote={attempt:paused.lastAttempt,evidenceHash:hash(json(evidence)),text:'核对当前来源 u0.s1 的实际发言者。'};
  const reopened=retry(f.library,id,{discardDraft:true,sourceNote});
  assert.equal(reopened.revision.sourceGroundedRegeneration,true);
  assert.equal(reopened.revision.sourceCheckNote,sourceNote.text);
  await drain(f.library,{author,generate:fail,review});
  const revision=status(f.library).pending[0].revision;
  assert.equal(revision.sourceGroundedRegeneration,true);
  assert.equal(revision.sourceCheckNote,sourceNote.text);
  assert.equal(revision.evidenceHash,sourceNote.evidenceHash);
});
test('recall projects scoped human evidence without transport tokens, and rejects foreign key/cursor',()=>{
  const f=fixture(),r=recallQQ(f.library,{key,sessionId:sid,query:'苹果'});assert.equal(r.matches.length,1);assert.doesNotMatch(JSON.stringify(r),/SECRET/);assert.equal(r.memory,'group-only-memory');
  assert.throws(()=>recallQQ(f.library,{key:'group:9',sessionId:sid,query:'苹果'}),/scope/);
  assert.throws(()=>recallQQ(f.library,{key,sessionId:sid,query:'苹果',cursor:Buffer.from(JSON.stringify({binding:{libraryId:'foreign'},offset:0})).toString('base64url')}),/cursor/);
});
test('Chinese recall ranks meaningful words and model numbers and pages across new arrivals',()=>{
  const f=fixture();
  function append(text,userId='12',sender='小明'){
    const seq=f.events.at(-1).seq+1,time=f.events.at(-1).time+500,messageId='test-'+seq;
    const m={messageId,userId,sender,text,time};
    const scope=f.manifest.scopes[key];
    scope.messageFacts[messageId]={userId:m.userId,sender:m.sender,time,textHash:hash(text)};
    scope.messageSessions[messageId]=sid;
    save(f.bridge,'state/channel-persona-sessions.json',f.manifest);
    f.events.push({type:'user/message',seq,time,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({key,messages:[m]})}]}},
      {type:'turn/end',seq:seq+1,time:time+1,data:{reason:{kind:'completed'}}});
    fs.writeFileSync(f.file,zstdCompressSync(Buffer.from([f.header,...f.events].map(JSON.stringify).join('\n')+'\n')));
    return seq;
  }
  const exact=append('抽屉里的充电器是青石 65W。'),partial=append('还带了一个备用充电器。');
  append('上次提到的是雨伞。');
  const ask=(query,opts={})=>recallQQ(f.library,{key,sessionId:sid,query,...opts});
  assert.deepEqual(ask('上次提到的充电器是哪款').matches.map(m=>m.seq),[partial,exact]);
  assert.deepEqual(ask('充电器 65W').matches.map(m=>m.seq),[exact,partial]);
  assert.equal(ask('65w').matches[0].seq,exact);
  const query='上次提到的65W充电器是哪款',first=ask(query,{limit:1});
  assert.equal(first.matches[0].seq,exact);
  append('新到的充电器也是 65W。');
  const next=ask(query,{limit:1,cursor:first.nextCursor});
  assert.deepEqual(next.matches.map(m=>m.seq),[partial]);assert.equal(next.complete,true);
  assert.throws(()=>ask('雨伞',{cursor:first.nextCursor}),/cursor/);
  const barbecue=append('烤肉一份 65 元，@556677889 说 12000 元的 65W 设备太贵了。','886677551','小白');
  append('烤肉配烧鸡，[QQ 886677551 小白] 问 QQ号：778899112。','556677889','556677889');
  const page=ask('烤肉价格',{limit:1}),page2=ask('烤肉价格',{limit:1,cursor:page.nextCursor});
  assert.match(page.matches[0].text,/^\[那位群友\] 烤肉配烧鸡，\[小白\]/);
  assert.equal(page2.matches[0].seq,barbecue);assert.match(page2.matches[0].text,/\[小白\].*65 元.*12000 元.*65W/);
  assert.doesNotMatch(JSON.stringify([page,page2])+Buffer.from(page.nextCursor,'base64url'),/group:8|speakerIds|556677889|886677551|778899112|\[QQ /);
  assert.equal(ask('烤肉价').matches.length,2);assert.equal(ask('烧鸡价格').matches.length,1);
});

function fakeSession(turns=8){
  const events=[],nodes=[];const append=(type,data,options={})=>{const seq=events.length,e={seq,type,data,...options};events.push(e);if(options.surfaceOp?.op==='replace'){const start=nodes.indexOf(options.surfaceOp.startSeq),end=nodes.indexOf(options.surfaceOp.endSeq);assert.ok(start>=0&&end>=start);nodes.splice(start,end-start+1,seq);}else if(['user/message','assistant/message','tool/result','system/message'].includes(type))nodes.push(seq);return e;};
  append('system/message',{message:{content:[{type:'text',text:'PERSONA'}]}});append('user/message',{source:{kind:'persona-runtime'},content:[{type:'text',text:'APPROVED MEMORY'}]});
  for(let i=0;i<turns;i++){append('turn/start',{turn:i});append('user/message',{source:{kind:'user'},content:[{type:'text',text:'turn '+i+' '+'.'.repeat(4000)}]});append('assistant/message',{message:{content:[{type:'tool-call',id:'c'+i,name:'read',arguments:'{}'}]}});append('tool/result',{message:{content:[{type:'text',text:'result '+i}]}});append('turn/end',{reason:{kind:'completed'}});}
  append('turn/start',{turn:turns});append('user/message',{source:{kind:'user'},content:[{type:'text',text:'CURRENT'}]});
  return {events,surface:{nodes},eventAt:seq=>events[seq],deriveEventMessage:e=>e.data?.message??e.data,append};
}
test('native surface replacement keeps persona, approved memory, two whole turns and current input',()=>{
  const s=fakeSession(),before=json(s.events),count=s.events.length,r=boundQQSurface(s,{createUserMessage:m=>m});
  assert.ok(r.removed>0);assert.equal(r.retainedCompletedTurns,2);assert.equal(json(s.events.slice(0,count)),before);
  const visible=s.surface.nodes.map(n=>json(s.eventAt(n))).join('');assert.match(visible,/PERSONA/);assert.match(visible,/APPROVED MEMORY/);assert.match(visible,/CURRENT/);assert.match(visible,/turn 7/);assert.match(visible,/turn 6/);assert.doesNotMatch(visible,/turn 5/);
  assert.equal(boundQQSurface(s,{createUserMessage:m=>m}).removed,0);
});
test('oversized complete history is recalled on demand; active turn is never truncated',()=>{
  const s=fakeSession(3);const r=boundQQSurface(s,{createUserMessage:m=>m,limits:{completedTurns:2,completedChars:100}});assert.equal(r.retainedCompletedTurns,0);assert.match(s.surface.nodes.map(n=>json(s.eventAt(n))).join(''),/CURRENT/);
  assert.equal(boundQQSurface({},{}).supported,false);
});
test('successful solitary authenticated close concludes; errors, unread, parallel calls do not',()=>{
  const s=fakeSession(1),call={type:'tool-call',id:'close',name:'mcp__snowluma__qq_mark_read',arguments:'{}'};s.append('assistant/message',{message:{content:[call]}});
  const exec={agent:{session:s},name:call.name,callId:'close',arguments:{key,throughSeq:4},concludeTurn(){}};
  const make=extra=>({isError:false,content:[{type:'text',text:json({ok:true,key,unreadCount:0,readThroughSeq:4,wakeGuaranteed:true,...extra})}]});
  assert.equal(canConcludeQQ(exec,make(),key),true);
  for(const change of [{ok:false},{key:'group:9'},{unreadCount:1},{wakeGuaranteed:false},{readThroughSeq:3}])assert.equal(canConcludeQQ(exec,make(change),key),false);
  assert.equal(canConcludeQQ(exec,{...make(),isError:true},key),false);
  s.append('assistant/message',{message:{content:[call,{...call,id:'other'}]}});assert.equal(canConcludeQQ(exec,make(),key),false);
});
test('actual adapter injects only channel memory and public persona, without owner facts/relationship',async()=>{
  const f=fixture(),hooks={},s=fakeSession(1);s.header=f.header;const agent={id:sid,session:s};
  const ctx={on(name,fn){(hooks[name]??=[]).push(fn);},agents:{list:()=>[]},sessions:{flush:async()=>true},logger:()=>({warn(){}})};
  applyAdapter(ctx,{root:f.library,createUserMessage:m=>m,backgroundDelayMs:900000});
  const result=await hooks['agent/pre-step'][0]({agent,messages:[],signal:new AbortController().signal},async()=>({kind:'accept',messages:[]}));
  assert.match(json(result),/public persona/);assert.match(json(result),/group-only-memory/);assert.doesNotMatch(json(result),/affection|_状态\/STATUS|主人私聊记忆/);
  assert.match(json(result),/SHARED READING PROTOCOL/);
  const observed=contextReport(f.library,{sessionId:sid}).assemblies[0];assert.equal(observed.status,'recorded-current-host');
  assert.equal(observed.assembled.hash,hash(result.messages[0].content[0].text));assert.equal(observed.policyMatchesCurrent,true);
  fs.writeFileSync(path.join(f.library,'库/PROTOCOL.md'),'');
  const degraded=await hooks['agent/pre-step'][0]({agent,messages:[],signal:new AbortController().signal},async()=>({kind:'accept',messages:[]}));
  assert.match(json(degraded),/陌生人／事实模式/);assert.doesNotMatch(json(degraded),/group-only-memory/);
  assert.equal(contextReport(f.library,{sessionId:sid}).assemblies[0].policy.mode,'stranger');
  await hooks.dispose[0]();
});
test('operator onboarding preserves owner data and source bytes, freezes legacy recall and does not backfill maintenance',()=>{
  const f=fixture(),owner=path.join(f.root,'owner');
  for(const [p,v]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'OWNER PRIVATE SECRET','库/PROTOCOL.md':'protocol','库/表达纪律.md':'discipline','_状态/适应层.md':'# adaptation\n','_状态/关系.json':defaultRelation(),'库/底片/会话清单.jsonl':''}))save(owner,p,v);
  const oc=initialize(owner,{personaPresets:['jingyu'],sessionsRoot:f.c.sessionsRoot}),ownerBefore=fs.readFileSync(path.join(owner,'库/②模糊/②模糊.md')),rawBefore=fs.readFileSync(f.file);
  save(f.bridge,'state/sessions.json',{sessions:{[key]:sid}});save(f.bridge,'state/channel-persona-sessions.json',{schema:1,scopes:{}});
  save(f.bridge,'config.json',{ownerQQ:42,sessionCwd:f.cwd,allow:{groups:['8'],private:['42']},personaRuntime:{enabled:true,libraryId:oc.libraryId,roleHash:f.gate.roleHash}});
  const r=connectQQChannels(owner,{bridgeRoot:f.bridge,reason:'synthetic explicit authorization',author:'synthetic/current'});assert.equal(r.connected,1);
  const child=r.roots[0],cc=config(child);assert.notEqual(cc.libraryId,oc.libraryId);assert.equal(discover(child).jobs.length,0);
  assert.equal(reconstructionStatus(child).enabled,true);assert.equal(reconstructionStatus(child).automatic,false);assert.equal(published(child).view.items.length,0);
  const recall=recallQQ(child,{key,sessionId:sid,query:'苹果'});assert.equal(recall.matches.length,1);assert.doesNotMatch(json(recall),/OWNER PRIVATE SECRET|SECRET/);assert.equal(recall.matches[0].timeBasis,'dsh-delivery');
  assert.deepEqual(fs.readFileSync(f.file),rawBefore);assert.deepEqual(fs.readFileSync(path.join(owner,'库/②模糊/②模糊.md')),ownerBefore);
  assert.equal(connectQQChannels(owner,{bridgeRoot:f.bridge,reason:'same authorization',author:'synthetic/current'}).connected,1);
});

test('existing QQ anchors gain time-tier reading without rewriting source entries or enabling legacy model work',async()=>{
  const f=fixture();discover(f.library);
  const draft={schema:2,review:'合成群聊资料',events:[{incident:'小明谈苹果',citations:[{seq:0,quote:'我喜欢苹果。'}],memory:{type:'shi',arousal:'弱',direction:'中',text:'小明说他喜欢苹果。',anchors:{schema:1,event:'小明说他喜欢苹果。',attitude:'',details:[]},evidence:{hasOutcome:false,confirmed:false,corrected:false}}}],patterns:[],observations:[],relation:{delta:0,why:'无主人关系变化',citations:[]}};
  await drain(f.library,{generate:async()=>draft,review:async()=>({accept:true,reason:'synthetic gate'}),author:'synthetic/test'});
  const before=fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl')),raw=fs.readFileSync(f.file);
  assert.equal(reconstructionStatus(f.library).automatic,false);assert.equal(doctor(f.library).checks.find(c=>c.id==='reconstruction').status,'warn');
  initializeQQAnchorReading(f.library,{author:'synthetic/test',reason:'explicit migration'});
  assert.deepEqual(fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl')),before);assert.deepEqual(fs.readFileSync(f.file),raw);
  for(const [days,tier]of [[0,'hot'],[3,'warm'],[8,'cold']]){const b=published(f.library,{now:Date.now()+days*86400000+60000});assert.equal(b.view.schema,3);assert.equal(b.viewRender.reconstruction[0].effectiveTier,tier);assert.equal(b.viewRender.reconstruction[0].method,'anchor-prefix');}
  assert.equal(reconstructionStatus(f.library).automatic,false);
  setReconstruction(f.library,{enabled:false,automatic:false,author:'synthetic/test',reason:'explicit disable'});
  assert.equal(initializeQQAnchorReading(f.library,{author:'synthetic/test',reason:'repeat'}).unchanged,true);assert.equal(reconstructionStatus(f.library).enabled,false);
});

test('shared-code diagnostics verify the registered parent and reject an altered child grant',()=>{
  const f=fixture(),owner=path.join(f.root,'owner'),project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  fs.mkdirSync(owner,{recursive:true});const oc=initialize(owner,{personaPresets:['jingyu'],sessionsRoot:f.c.sessionsRoot});
  for(const rel of CODE_FILES)save(owner,'_状态/tools/'+rel,fs.readFileSync(path.join(project,'_状态/tools',rel),'utf8'));
  const registry={schema:1,ownerLibraryId:oc.libraryId,libraries:[{root:f.library,libraryId:f.c.libraryId,scopeHash:hash(key)}]};save(owner,'_状态/运行时/qq-channels.json',registry);
  const release=buildRelease(owner,path.join(f.root,'dsh-persona-runtime'));
  save(f.library,'_状态/运行时/adapter-loaded.json',{at:new Date().toISOString(),libraryId:f.c.libraryId,root:f.library,codeRoot:owner,moduleUrl:release.moduleUrl,pid:process.pid,instanceId:'synthetic'});
  assert.equal(fs.existsSync(path.join(f.library,'_状态/tools')),false);
  assert.equal(contextReport(f.library).current.deployment.sourceMatchesLoaded,true);assert.equal(doctor(f.library).checks.find(c=>c.id==='deployment').status,'ok');
  registry.libraries[0].scopeHash=hash('group:9');save(owner,'_状态/运行时/qq-channels.json',registry);
  assert.equal(contextReport(f.library).current.deployment.sourceMatchesLoaded,false);assert.equal(doctor(f.library).checks.find(c=>c.id==='deployment').status,'error');
});

test('durability retains per-source failure causes and never treats interrupted or missing-listener work as durable',async()=>{
  const owners=[{id:'one',session:{}},{id:'two',session:{}}],signal=new AbortController().signal;
  const missing=await flushSources(owners,{signal,flush:async s=>s===owners[0].session?false:true});assert.equal(missing[0].code,'FLUSH_LISTENER_MISSING');assert.equal(missing[1].ok,true);
  const failed=await flushSources(owners,{signal,flush:async()=>{throw Object.assign(Error('disk synthetic failure'),{code:'EIO'});}});assert.equal(failed[0].code,'EIO');assert.equal(failed[0].error,'disk synthetic failure');
  const abort=new AbortController();await assert.rejects(flushSources(owners,{signal:abort.signal,flush:async()=>{abort.abort();return false;}}),/abort/i);
});

test('adapter flush failure keeps evidence, blocks model work and reports subsequent actual recovery',async()=>{
  const f=fixture(),hooks={},agent={id:sid,session:{header:f.header}},raw=fs.readFileSync(f.file);let healthy=false,calls=0;
  const ctx={on(n,fn){(hooks[n]??=[]).push(fn);},agents:{list:()=>[]},sessions:{flush:async()=>healthy},logger:()=>({warn(){}}),llm:{prepareCall(){calls++;throw Error('no route, no model');}}};
  const adapter=applyAdapter(ctx,{root:f.library,createUserMessage:m=>m,backgroundDelayMs:900000});
  try{
    await adapter.maintain(agent);let d=doctor(f.library);assert.equal(d.checks.find(c=>c.id==='durability').status,'warn');assert.equal(d.checks.find(c=>c.id==='adapter-message').evidence.code,'FLUSH_FAILED');assert.equal(calls,0);
    const prior=fs.readFileSync(path.join(f.library,'_状态/运行时/adapter-error.json'));healthy=true;await adapter.maintain(agent);
    d=doctor(f.library);assert.equal(d.checks.find(c=>c.id==='durability').status,'ok');assert.equal(d.checks.find(c=>c.id==='adapter-message').status,'notice');assert.deepEqual(fs.readFileSync(path.join(f.library,'_状态/运行时/adapter-error.json')),prior);assert.deepEqual(fs.readFileSync(f.file),raw);assert.equal(calls,0);
  }finally{await hooks.dispose[0]();}
});

test('Cordis effect cleanup closes runtime resources and makes repeated disposal and later wake inert',async()=>{
 const f=fixture(),hooks={},effects=[],agent={id:sid,session:{header:f.header}};let calls=0;
 const ctx={effect(start){const stop=start();effects.push(stop);return stop;},on(n,fn){(hooks[n]??=[]).push(fn);},agents:{list:()=>[]},sessions:{flush:async()=>{calls++;return true;}},logger:()=>({warn(){}})};
 const adapter=applyAdapter(ctx,{root:f.library,createUserMessage:m=>m,backgroundDelayMs:900000});
 await adapter.maintain(agent);assert.equal(calls,1);assert.equal(hooks.dispose,undefined);assert.equal(effects.length,1);
 await Promise.all([effects[0](),effects[0]()]);save(f.library,'_状态/运行时/wake.json',{synthetic:true});await adapter.maintain(agent);assert.equal(calls,1);
});

test('B2 uses the named section and preserves custom persona wording',async()=>{
  const {dailyStateStyle,dailyStateLine}=await import('../tools/runtime/runtime-policy-view.mjs');
  const title='## 你的波动光谱';
  assert.equal(dailyStateStyle('提到 '+title,'jingyu'),null);
  assert.equal(dailyStateStyle('\x60\x60\x60md\n'+title+'\n\x60\x60\x60','custom'),null);
  assert.equal(dailyStateStyle(title,'jingyu'),'whale');
  assert.equal(dailyStateStyle(title+'\n有条漂亮的鲸尾','custom'),'whale');
  assert.equal(dailyStateStyle(title+'\n没有鲸尾','custom'),'neutral');
  const lines=new Set(Array.from({length:90},(_,i)=>dailyStateLine('custom',
    {dailyState:{timezone:'UTC'}},null,Date.UTC(2031,0,i+1))));
  assert.equal(lines.size,3);
  for(const line of lines){assert.match(line,/^【此刻状态】[^\n]+$/u);assert.doesNotMatch(line,/尾巴|鲸尾|主人/u);}
});

test('B2 daily state is stable within a day, recovers after four hours and stays out of group prompts',async()=>{
  const {dailyStateLine}=await import('../tools/runtime/runtime-policy-view.mjs');
  const hour=3600000, first=Date.parse('2030-03-01T09:00:00+08:00');
  const baseline={dailyState:{timezone:'Asia/Shanghai',signal:null}};
  const line=(at,view=baseline)=>dailyStateLine('synthetic-daily-state',view,null,at,'whale');
  const mornings=Array.from({length:64},(_,index)=>first+index*24*hour);
  assert.ok(new Set(mornings.map(at=>line(at))).size>1);
  for(const at of mornings)assert.equal(line(at),line(at+12*hour));

  const at=mornings.find(t=>line(t).includes('心情轻快'));
  assert.ok(Number.isFinite(at));
  const experience={pool:[{entryId:'ev-synthetic',sourceSession:'synthetic',direction:'亮',occurredAt:at,
    granularity:{timezone:'Asia/Shanghai'}}]};
  assert.match(line(at+hour,experience),/^【此刻状态】[^\r\n]*精神格外好[^\r\n]*$/u);
  assert.equal(line(at+4*hour,experience),line(at+4*hour));

  const group=queuedHarness(fixture(),()=>assert.fail('pre-step called a model'));
  try{
    const result=await group.hooks['agent/pre-step'][0]({agent:group.agent,messages:[],signal:new AbortController().signal},
      async()=>({kind:'accept',messages:[]}));
    const text=result.messages.at(-1).content[0].text;
    assert.match(text,/group-only-memory/);
    assert.doesNotMatch(text,/【此刻状态】/u);
  }finally{await group.hooks.dispose[0]();}
});

test('owner routine admission distinguishes subjective impressions from consequential facts',()=>{
  const anchors={schema:2,event:'他告诉我阳台的番茄红了。',warm:'番茄红了，我喜欢。',details:[],attitude:'我听着开心。',keywords:{event:'番茄',attitude:'开心'}};
  const memory={anchors,evidence:{hasOutcome:false,confirmed:false,corrected:false}};
  const base=trustDraft(false);
  for(const batch of [{},{transport:{kind:'qq-owner-private'}}]){
    const review=d=>needsIndependentReview({...batch,messages:[{seq:0,role:'user',time:100,text:'我喜欢苹果。'}]},d);
    assert.ok(review({...base,events:[{memory}]}));
    assert.equal(review(base),false);assert.equal(review(queuedNoOp()),false);
    for(const key of ['patterns','observations','aboutYou'])assert.ok(review({...base,[key]:[{}]}));
    assert.ok(review({...base,relation:{delta:-1}}));
    const changed=m=>review({...base,events:[{...base.events[0],memory:{...base.events[0].memory,...m}}]});
    assert.equal(changed({evidence:{...memory.evidence,hasOutcome:true}}),false);
    for(const key of ['confirmed','corrected'])assert.ok(changed({evidence:{...memory.evidence,hasOutcome:true,[key]:true}}));
    for(const attitude of ['same','changed'])assert.ok(changed({attitude}));
    for(const action of ['我答应替他预订。','我们交付了图纸。','承诺交付图纸。'])assert.ok(changed({anchors:{...anchors,event:action}}));
  }
});

test('Both impression fields route actions to review and bounded evidence remains discoverable',async()=>{
const results={};
for(const isGroup of [true,false]){
 const f=fixture(),id=discover(f.library).jobs[0];
 const batch=JSON.parse(fs.readFileSync(path.join(f.library,'_状态/运行时/jobs',id,'evidence.json')));
 if(!isGroup){batch.transport={kind:'qq-owner-private'};batch.messages=[{seq:0,role:'user',text:'我喜欢苹果。',time:Date.now()}]}
 const sample=(at,k)=>{const draft=queuedNoOp(),a={schema:2,event:isGroup?'小明说喜欢苹果。':'他说喜欢苹果。',attitude:at,details:[],warm:isGroup?'小明喜欢苹果。':'他喜欢苹果。',keywords:{event:'喜欢苹果',attitude:k}};
 draft.events=[{incident:'apples',citations:[{seq:0,quote:'我喜欢苹果。'}],memory:{type:'shi',arousal:'弱',direction:'亮',text:a.event+a.attitude,anchors:a,evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];
 return draft;};
 const cases=[['我听着开心。','开心','subjective'],['我已经把照片发出去了。','我已发出照片','assistant-action'],['我答应替他预订。','我答应了','promise'],['我听着开心。','我已发出照片','cold-action'],['我把照片发了。','开心','action'],['我先前把日子算岔了。','感慨','correction']];
 for(const [at,k,what]of cases){const draft=sample(at,k);validateDraft(batch,draft,{newAdmission:true,ownerLibrary:!isGroup});assert.equal(needsIndependentReview(batch,draft),what!=='subjective',what);}
 if(isGroup){
 let called=0;const queue=await drain(f.library,{author:'synthetic/audit',generate:async()=>sample(cases[1][0],cases[1][1]),review:async()=>{called++;return {accept:false,reason:'No supporting send event.',findings:[{path:'events[0].memory.anchors.attitude',reason:'No assistant message about sending a photo.'}]}}});
 results.actionProbe={accepted:queue.includes(id),reviewCalls:called,displayed:(published(f.library)?.files?.['库/②模糊/②模糊.md']??'').includes('我已经把照片发出去了')};
 }
}
const f=fixture(),events=[],sc=f.manifest.scopes[key],scanCache=new Map();
for(let n=0;n<2;n++){
 const m={messageId:'synthetic'+n,userId:'12',sender:'小明',text:'果园散步'.repeat(1300),time:Date.now()+1000+n};
 sc.messageSessions[m.messageId]=sid;sc.messageFacts[m.messageId]={userId:m.userId,sender:m.sender,time:m.time,textHash:hash(m.text)};
 events.push({type:'user/message',seq:2*n,time:m.time,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({key,messages:[m]})}]}},{type:'turn/end',seq:2*n+1,time:m.time+1,data:{reason:{kind:'completed'}}});
}
save(f.bridge,'state/channel-persona-sessions.json',f.manifest);fs.writeFileSync(f.file,zstdCompressSync(Buffer.from([f.header,...events].map(JSON.stringify).join('\n')+'\n')));
const a=discover(f.library,{scanCache});assert.equal(a.partialSources,1);assert.ok(doctor(f.library).checks.some(c=>c.id==='discovery-tail'&&c.status==='warn'));let signed=0;const done=await drain(f.library,{author:()=>{signed++;return 'synthetic/audit';},generate:async()=>queuedNoOp(),review:async()=>({accept:true,reason:'合成测试'})}),b=discover(f.library,{scanCache}),d=discover(f.library);
assert.equal(signed,1);assert.equal(b.partialSources,0);results.scanCache={initial:a.jobs.length,firstIssues:a.issues.map(x=>x.code),commits:done.length,warmScan:b.scanned,warmSkipped:b.skipped,warmJobs:b.jobs.length,coldJobs:d.jobs.length};

results.sizes=[];
for(const len of [2850,3200]){
 const g=fixture(),m={messageId:'fixture'+len,userId:'12',sender:'小明',text:'果园散步'.repeat(len),time:Date.now()+1000},scope=g.manifest.scopes[key];
 scope.messageSessions[m.messageId]=sid;scope.messageFacts[m.messageId]={userId:m.userId,sender:m.sender,time:m.time,textHash:hash(m.text)};
 save(g.bridge,'state/channel-persona-sessions.json',g.manifest);
 const events=[{type:'user/message',seq:0,time:m.time,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({key,messages:[m]})}]}},{type:'turn/end',seq:1,time:m.time+1,data:{reason:{kind:'completed'}}}];
 fs.writeFileSync(g.file,zstdCompressSync(Buffer.from([g.header,...events].map(JSON.stringify).join('\n')+'\n')));
 const found=discover(g.library),checks=doctor(g.library).checks;
 results.sizes.push({len,jobs:found.jobs.length,issues:found.issues.map(e=>e.code),flagged:checks.some(c=>c.id==='discovery'&&c.status==='warn')});
}

assert.deepEqual(results.actionProbe,{accepted:false,reviewCalls:1,displayed:false});
assert.deepEqual(results.scanCache,{initial:1,firstIssues:[],commits:1,warmScan:1,warmSkipped:0,warmJobs:1,coldJobs:1});
assert.deepEqual(results.sizes,[{len:2850,jobs:1,issues:[],flagged:false},{len:3200,jobs:0,issues:['PARTITION'],flagged:true}]);
});

test('QQ finishes a partial scan on the same source without needing an extra message',async()=>{
 const f=fixture();let generations=0;
 const h=queuedHarness(f,async()=>{generations++;return queuedNoOp();});
 try{
  const scope=f.manifest.scopes[key];
  for(let n=0;n<2;n++){
   const m={messageId:'extra'+n,userId:'12',sender:'小明',text:'果园散步'.repeat(1300),time:Date.now()+4000+n*2};
   scope.messageSessions[m.messageId]=sid;scope.messageFacts[m.messageId]={userId:m.userId,sender:m.sender,time:m.time,textHash:hash(m.text)};
   h.rows.push({type:'user/message',seq:3+n*2,time:m.time,data:{source:{kind:'user'},content:[{type:'text',text:'【本次消息快照】\n'+JSON.stringify({key,messages:[m]})}]}},{type:'turn/end',seq:4+n*2,time:m.time+1,data:{reason:{kind:'completed'}}});
  }
  save(f.bridge,'state/channel-persona-sessions.json',f.manifest);h.write();
  await h.adapter.maintain(h.agent);assert.equal(generations,1);
  await waitQueued(()=>generations>=2&&status(f.library).pending.length===0);
  assert.equal(generations,2);assert.equal(status(f.library).discovery.partialSources,0);
 }finally{await h.hooks.dispose[0]();}
});

test('Windows status snapshot retry is bounded and does not overwrite a concurrent update',{skip:process.platform!=='win32'},t=>{
 const f=path.join(base,'maintenance-state.json'),move=fs.renameSync;let calls=0,mode='once';
 t.mock.method(fs,'renameSync',(from,to)=>{
   calls++;if(mode==='concurrent')fs.writeFileSync(to,'newer');
   if(mode!=='once'||calls===1)throw Object.assign(Error('transient'),{code:'EPERM'});return move(from,to);
 });
 atomic(f,'first');assert.equal(calls,2);assert.equal(fs.readFileSync(f,'utf8'),'first');
 mode='busy';calls=0;assert.throws(()=>atomic(f,'second'),{code:'EPERM'});assert.equal(calls,4);
 calls=0;assert.throws(()=>atomic(path.join(base,'ledger.json'),'value'),{code:'EPERM'});assert.equal(calls,1);
 mode='concurrent';calls=0;assert.throws(()=>atomic(f,'third'),{code:'EPERM'});assert.equal(calls,1);assert.equal(fs.readFileSync(f,'utf8'),'newer');
});


test('multiple messages allow ordinary free impressions but cannot hide a single-quote preference reversal',()=>{
  const text='外面刚下过雨，窗台上的薄荷又冒了两片新叶。',q='我喜欢苹果。';
  for(const transport of [undefined,{kind:'qq-owner-private'},{kind:'qq-channel',group:true}]){
    const group=!!transport?.group,subject=group?'小明':'他',message=(seq,t)=>({seq,text:t,time:100+seq,role:'user',...(group?{speakers:[{text:t,speakerName:subject,speakerId:'12',time:100+seq}]}:{})});
    const b={libraryId:'synthetic-routes',sessionId:sid,transport,messages:[message(0,text),message(2,q)]};
    const d=trustDraft(group,{event:subject+'说雨后薄荷冒了两片新叶。',warm:subject+'的薄荷冒了新叶。',attitude:'隔着窗子仿佛也闻到了那点清凉。',keywords:{event:'薄荷新叶',attitude:'一丝清凉'}});
    d.events[0].citations[0].quote=text;
    d.events[0].incident='窗台薄荷';
    const more=trustDraft(group,{attitude:'这让我想起了秋天。',keywords:{event:'喜欢苹果',attitude:'秋意'}}).events[0];
    more.citations[0].seq=2;d.events.push(more);
    validateDraft(b,d,{ownerLibrary:!group,newAdmission:true});
    assert.equal(needsIndependentReview(b,d),false);
    assert.doesNotThrow(()=>assertPreferenceConsistency(b,d));
    more.memory.anchors.warm=subject+'不喜欢苹果。';
    assert.ok(needsIndependentReview(b,d));
    assert.throws(()=>assertPreferenceConsistency(b,d),/events\[1\].*anchors.warm.*preference/);
    more.citations[0].quote='我喜欢苹果';
    assert.throws(()=>assertPreferenceConsistency(b,d),/anchors.warm.*preference/);
    b.messages[1]=message(2,'如果我喜欢苹果。');
    assert.doesNotThrow(()=>assertPreferenceConsistency(b,d));
  }
});
test('group reversal is bound to the specific selected member in an aggregate',()=>{
  const q='我喜欢苹果。',b={transport:{kind:'qq-channel',group:true},messages:[{seq:0,role:'user',text:[q,q,q].join('\n'),speakers:['小明','小红','小明'].map((speakerName,i)=>({speakerId:String(12+i%2),speakerName,text:q}))}]};
  const d=trustDraft(true,{warm:'小明不喜欢苹果。'});
  assert.doesNotThrow(()=>assertPreferenceConsistency(b,d));
  d.events[0].citations[0].quoteRef='u0.s2.0.0';
  assert.throws(()=>assertPreferenceConsistency(b,d),/preference/);
});

test('card spectrum uses the actual phase, ordinary prose, quiet evidence and local clock',async()=>{
 const {dailyStateStyle,dailyStateLine,recentMood,memoryHeaderAt}=await import('../tools/runtime/runtime-policy-view.mjs');
 const title='## 你的波动光谱\n',structured=dailyStateStyle(title+'- **平素**：捧着茶看云。\n### 高涨\n想和你看看晚霞。\n低落：先安静一会儿。\n## 其他\n无关下节');
 const now=Date.parse('2026-01-01T16:02:00Z');
 assert.equal(memoryHeaderAt(now,'Asia/Shanghai').at(-1),'> 视图时刻：2026-01-02 00:02 (Asia/Shanghai)');
 const line=(style,tone)=>dailyStateLine('card',{dailyState:{signal:{tone,at:now},timezone:'Asia/Shanghai'}},null,now,style);
 assert.equal(line(structured,'bright'),'【此刻状态】想和你看看晚霞。');
 assert.equal(line(structured,'steady'),'【此刻状态】捧着茶看云。');
 assert.equal(line(structured,'quiet'),'【此刻状态】先安静一会儿。');
 const plain=dailyStateStyle(title+'平时从容自在。看到画稿时会更有分享欲。事情绕进去时话会短些。\n## 其他\n无关下节','custom');
 assert.match(line(plain,'steady'),/从容自在/);assert.match(line(plain,'bright'),/分享欲/);assert.match(line(plain,'quiet'),/话会短些/);
 const prose=dailyStateStyle(title+'有空就去翻翻诗集。\n~~~\n藏在示例\n~~~\n## 其他\n无关下节','custom');
 assert.match(line(prose,'quiet'),/诗集/);assert.doesNotMatch(line(prose,'quiet'),/无关|示例/);
 assert.equal(dailyStateStyle('~~~md\n'+title+'示例未闭合'),null);
 for(const arousal of ['弱','中','强']){
  const e={entryId:'ev-synthetic',sourceSession:'one',arousal,direction:'淡',occurredAt:now};
  assert.equal(recentMood([e],now).tone,'quiet');assert.equal(recentMood([e],now+4*3600000),null);
  assert.equal(recentMood([e],now-1),null);
 }
});

function configureBots(f,botMemberIds){
  save(f.library,'_状态/runtime-config.json',{...f.c,qqChannel:{key,botMemberIds}});
  return config(f.library);
}
test('bot-only group advances a verified cursor without a model, memory, remention or profile',async()=>{
  const f=fixture(),before=fs.readFileSync(f.file),identity=configureBots(f,['12',13,'13']);
  const d=discover(f.library);assert.deepEqual(d.issues,[]);assert.equal(d.jobs.length,1);
  const efile=path.join(f.library,'_状态/运行时/jobs',d.jobs[0],'evidence.json'),frozen=fs.readFileSync(efile),b=JSON.parse(frozen);
  assert.deepEqual(b.transport.botMemberIds,['12','13']);assert.equal(b.humanCount,0);
  const checked=verifyBatch(b,identity);assert.equal(checked.humanCount,0);
  const row={id:'old',sourceSession:b.sessionId,sourceRange:{fromSeq:b.fromSeq,throughSeq:b.throughSeq,prefixHash:b.prefixHash}};
  const old=[row,{...row,id:'mixed',repeats:1},{...row,id:'other',sourceSession:foreign}];
  assert.deepEqual(Object.keys(groupProjection(f.library,identity,old).contextPins),['old']);
  assert.equal(groupProjection(f.library,f.c,old).contextPins,undefined);
  assert.equal(checked.messages[0].role,'context');assert.match(checked.messages[0].text,/喜欢苹果/);
  assert.equal(citationCatalog(checked).rows.length,0);assert.equal(Object.keys(b.transport.bindings).length,2);
  const calls=[];const stop=async()=>{calls.push(1);throw Error('model not allowed for bots');};
  const done=await drain(f.library,{author:'synthetic/test',generate:stop,review:stop,generatedDraftSchema:3});
  assert.deepEqual(done,[b.id]);assert.deepEqual(calls,[]);assert.equal(status(f.library).pending.length,0);
  assert.equal(fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl'),'utf8'),'');
  assert.deepEqual(discover(f.library).jobs,[]);assert.deepEqual(fs.readFileSync(f.file),before);assert.deepEqual(fs.readFileSync(efile),frozen);
});
test('mixed bot context retains speaker indices, suppresses bot quotes and rechecks old pending jobs',async()=>{
  const f=fixture(),d=discover(f.library),efile=path.join(f.library,'_状态/运行时/jobs',d.jobs[0],'evidence.json'),old=fs.readFileSync(efile);
  const b=JSON.parse(old),identity=configureBots(f,['12']),effective=verifyBatch(b,identity),m=effective.messages[0];
  assert.equal(effective.humanCount,1);assert.equal(m.speakers.length,2);
  assert.equal(m.speakers[0].contextOnly,true);assert.equal(m.time,m.speakers[1].time);
  assert.doesNotMatch(m.text,/小明/);assert.match(m.speakers[0].text,/喜欢苹果/);
  assert.deepEqual(literalQuoteSources(m,{group:true}).map(s=>s.speakerId),['13']);
  const rows=citationCatalog(effective).rows;assert.equal(rows.length,1);assert.match(rows[0].quoteRef,/^u0\.s1\./);
  assert.throws(()=>validateDraft(effective,trustDraft(true)),/literal human evidence/);
  const human=verifyBatch(b,configureBots(f,['13']));validateDraft(human,trustDraft(true));
  assert.equal(needsIndependentReview(human,trustDraft(true)),true);
  configureBots(f,['12','13']);let calls=0;
  assert.deepEqual(await drain(f.library,{author:'synthetic/test',generate:async()=>{calls++;return queuedNoOp();},review:async()=>{calls++;throw Error('unexpected bot review');}}),[b.id]);
  assert.equal(calls,0);assert.deepEqual(fs.readFileSync(efile),old);
});
test('group bot policy is scoped, rejects malformed ids, cannot change between model and commit',async()=>{
  const f=fixture();
  assert.throws(()=>classifySession(f.header,configureBots(f,['12','misconfigured'])),/botMemberIds/);
  configureBots(f,['13']);const d=discover(f.library);
  const result=await drain(f.library,{author:'synthetic/test',generate:async()=>trustDraft(true),review:async()=>{
    configureBots(f,['12','13']);return {accept:true,reason:'synthetic policy race'};
  }});
  assert.deepEqual(result,[]);assert.equal(d.jobs.length,1);assert.equal(status(f.library).pending.length,1);
  assert.match(status(f.library).pending[0].error,/bot policy changed/);
  assert.equal(fs.readFileSync(path.join(f.library,'库/②模糊/条目.jsonl'),'utf8'),'');
});

test('dated group cards are verified per citation and rendered without mutating authored time or quotes',async()=>{
  const {eventTimeIssues}=await import('../tools/runtime/source-provenance.mjs');
  const {generationRepairGuide}=await import('../tools/runtime/maintenance-output.mjs');
  const {projectGroupWording,displayDatedCards}=await import('../tools/runtime/qq-channel.mjs');
  const f=fixture(),b=JSON.parse(fs.readFileSync(path.join(f.library,'_状态/运行时/jobs',discover(f.library).jobs[0],'evidence.json')));
  const name='从今天起学画画',m=b.messages[0];m.speakers[0].speakerName=name;m.text=m.text.replace('小明',name);
  const d=trustDraft(true,{event:'群友'+name+'说喜欢苹果。',warm:name+'喜欢苹果。',keywords:{event:'苹果',attitude:'开心'}});
  const event=d.events[0],before=json(d);
  validateDraft(b,d,{newAdmission:true,ownerLibrary:false});
  assert.deepEqual(eventTimeIssues(b,event,'memory'),[]);assert.deepEqual(generationRepairGuide(d,b).filter(x=>x.code==='TIMELESS_MEMORY_REQUIRED'),[]);
  assert.equal(json(d),before);
  const item=projectGroupWording({text:event.memory.text},{12:name});
  assert.match(item.text,/群友「从今天起学画画」说/);assert.equal(json(d),before);
  assert.equal(displayDatedCards('小红和'+name+'说话。'+name+'也在。',[name]),'小红和「'+name+'」说话。「'+name+'」也在。');
  assert.equal(displayDatedCards('群友「'+name+'」说话。',[name]),'群友「'+name+'」说话。');
  const check=(s,ctx=b,citations=event.citations)=>eventTimeIssues(ctx,{memory:{text:s},citations},'memory');
  for(const s of ['群友'+name+'今天吃苹果。','群友从今天起说。','今天说喜欢苹果。','群友'+name+'说昨晚下雨。']){
    assert.equal(check(s).length,1);
  }
  assert.equal(check('群友'+name+'说。',b,[{seq:0,quote:'我不喜欢苹果。'}]).length,1);
  assert.equal(check('群友'+name+'说。',{...b,transport:{kind:'qq-owner-private'}}).length,1);
  assert.equal(check('群友'+name+'说。',b,[{seq:0,quote:'苹果。'}]).length,1);
  m.speakers[0].contextOnly=true;assert.equal(check('群友'+name+'说。').length,1);
  assert.equal(displayDatedCards('群友今天说话。',['今天']),'群友今天说话。');
  assert.equal(displayDatedCards('群友明天再聊说。',['明天再聊']),'群友「明天再聊」说。');
});

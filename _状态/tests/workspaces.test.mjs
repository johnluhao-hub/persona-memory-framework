import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {zstdCompressSync} from 'node:zlib';
import {initialize,discover,drain,status} from '../tools/runtime/scheduler.mjs';
import {changeWorkspace} from '../tools/runtime/workspace-registry.mjs';
import {config,json,readJson,hash} from '../tools/runtime/storage.mjs';
import {classifySession} from '../tools/runtime/source-provenance.mjs';
import {WORKSPACES,workspaceBindings} from '../tools/runtime/workspaces.mjs';
import {recover,published} from '../tools/runtime/transaction.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {projectKey} from '../tools/film-connect.mjs';
import {resolveAndBind,packetFor,loadProjects,projectFactRoot} from '../tools/task-context.mjs';
import {readRuntimeFacts,inspectFactContext,readFactState,factStatePath} from '../tools/runtime/fact-context.mjs';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {defaultRelation} from '../tools/relation.mjs';

const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'multi workspace 中文 ')),sourceHeaders=new Map();
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');let serial=0;
const save=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof v==='string'?v:json(v));};
const sid=n=>'session-'+String(n).padStart(8,'0')+'-2222-4222-8222-222222222222';
function facts(root,mark){
  save(path.join(root,'_状态/STATUS.md'),'# '+mark+'\n');
  save(path.join(root,'_状态/01-任务/T-0001-'+mark+'.md'),'# T-0001 · '+mark+'\n<!-- handoff:begin -->\nupdated: '+new Date().toISOString()+'\nauthor: synthetic-model/current\n状态：'+mark+'\ndepends: []\n<!-- handoff:end -->\n');
}
function fixture(copy=false,validRelation=false){
  const base=path.join(TEMP,String(++serial)),root=path.join(base,'人格库'),a=path.join(base,'项目 A'),b=path.join(base,'项目 B'),sessions=path.join(base,'sources');
  for(const p of [root,a,b,sessions])fs.mkdirSync(p,{recursive:true});
  for(const [p,v]of Object.entries({'库/PROTOCOL.md':'synthetic protocol','库/表达纪律.md':'synthetic discipline','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'shared-persona-memory','_状态/适应层.md':'# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n','库/底片/会话清单.jsonl':''}))save(path.join(root,p),v);
  facts(root,'HOME_ONLY');facts(a,'ALPHA_ONLY');facts(b,'BETA_ONLY');
  if(validRelation)save(path.join(root,'_状态/关系.json'),defaultRelation());
  initialize(root,{personaPresets:['gentle'],sessionsRoot:sessions});
  if(copy)fs.cpSync(path.join(ROOT,'_状态/tools'),path.join(root,'_状态/tools'),{recursive:true});
  return {root,a,b,sessions};
}
const add=(f,id,cwd)=>changeWorkspace(f.root,{id,workspaceRoot:cwd,factRoot:cwd,projectId:id,name:id});
const op=(f,action,id)=>changeWorkspace(f.root,{action,id});
function turn(start=0,text='一起核对了那件事'){
  const time=Date.now();return [{type:'turn/start',seq:start,time,data:{turn:1}},
    {type:'user/message',seq:start+1,time:time+1,data:{source:{kind:'user'},content:[{type:'text',text}]}},
    {type:'assistant/message',seq:start+2,time:time+2,data:{message:{content:[{type:'text',text:'我们把那件事弄清了。'}]}}},
    {type:'turn/end',seq:start+3,time:time+3,data:{reason:{kind:'completed'}}}];
}
function source(f,cwd,id,rows=turn(),extra={}){
  const file=path.join(f.sessions,projectKey(cwd),id,'session.v4.jsonl.zstd');
  if(!sourceHeaders.has(file))sourceHeaders.set(file,{type:'session',version:4,id,cwd,agentPreset:'gentle',delegationDepth:0,createdAt:Date.now()});
  const header={...sourceHeaders.get(file),...extra};
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from([header,...rows].map(JSON.stringify).join('\n')+'\n')));return file;
}
const noOp=()=>({schema:1,review:'合成证据审阅',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系增量',citations:[]}});
const allow=async()=>({accept:true,reason:'synthetic evidence review'});
function memory(batch){const d=noOp(),m=batch.messages.find(m=>m.role==='user');d.events=[{incident:'synthetic-'+batch.workspaceId,citations:[{seq:m.seq,quote:m.text}],memory:{type:'shi',arousal:'中',direction:'亮',text:'一起核对了'+batch.workspaceId+'那件事',evidence:{hasOutcome:true,confirmed:false,corrected:false}}}];return d;}
function liveMemory(batch){const d=memory(batch);d.schema=3;for(const e of d.events){e.memory.text+='。';e.memory.anchors={schema:2,event:e.memory.text,attitude:'',details:[],warm:e.memory.text,keywords:{event:'核对'+batch.workspaceId+'那件事',attitude:''}};}return d;}
const options={author:'dsh-test/synthetic-executor',generate:async({batch})=>memory(batch),review:allow,maxJobs:10};
const state=f=>readJson(path.join(f.root,'_状态/运行时/state.json'));
const entries=f=>fs.readFileSync(path.join(f.root,'库/②模糊/条目.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
function reviewWorkspaceFixture(input){
  assert.ok(input.draft&&input.data.evidence);
  return {accept:true,reason:'synthetic workspace review'};
}
function harness(f,agents,{failId}={}){
  const events=new Map(),flushed=[],inputs=[];
  const ctx={on:(n,fn)=>events.set(n,fn),sessions:{flush:async s=>{flushed.push(s.header.cwd);return s.header.id!==failId;}},agents:{list:()=>agents},llm:{prepareCall:async route=>({config:route,async *stream(o){const input=JSON.parse(o.messages[0].content[0].text);inputs.push(input);const draft=o.system.includes('独立的语义复核')?reviewWorkspaceFixture(input):liveMemory(input.evidence);yield {type:'text-delta',text:JSON.stringify(draft)};yield {type:'finish',reason:{kind:'stop'}};}})}};
  const adapter=applyAdapter(ctx,{root:f.root,backgroundDelayMs:60000,createUserMessage:m=>m});
  const inject=async(agent,text='谢谢')=>events.get('agent/pre-step')({agent,messages:text?[{id:'user-'+text,source:{kind:'user'},content:[{type:'text',text}]}]:[],signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
  return {adapter,events,flushed,inputs,inject,dispose:()=>events.get('dispose')()};
}
function agent(cwd,id){return {id,session:{header:{id,cwd,agentPreset:'gentle'}}};}
function routedSource(f,cwd,id){const rows=[{type:'request/header',seq:0,time:Date.now(),data:{header:{config:{provider:'synthetic',model:'test-model'}}}},...turn(1)];return source(f,cwd,id,rows);}

test('MW1 legacy identity/config and queued evidence survive registration; historical tails start at the cutoff',async()=>{
  const f=fixture(),id=sid(1);source(f,f.root,id);const job=discover(f.root).jobs[0];
  const original=fs.readFileSync(path.join(f.root,'_状态/运行时/jobs',job,'evidence.json'));
  const cfg=fs.readFileSync(path.join(f.root,'_状态/runtime-config.json')),library=config(f.root).libraryId;
  const bRows=turn();source(f,f.b,sid(2),bRows);add(f,'beta',f.b);
  assert.equal(config(f.root).libraryId,library);assert.deepEqual(fs.readFileSync(path.join(f.root,'_状态/runtime-config.json')),cfg);
  assert.deepEqual(fs.readFileSync(path.join(f.root,'_状态/运行时/jobs',job,'evidence.json')),original);
  assert.equal(state(f).cursors[sid(2)].throughSeq,3);assert.equal(discover(f.root).jobs.length,1);
  source(f,f.b,sid(2),[...bRows,...turn(4)]);
  // Keep the installed prefix byte-for-byte; append only genuinely new events.
  assert.equal(discover(f.root).jobs.length,2);assert.equal(status(f.root).pending.find(j=>j.sessionId===sid(2)).fromSeq,4);
  await drain(f.root,options);assert.equal(state(f).receipts[job].sessionId,id);assert.equal(state(f).cursors[sid(2)].throughSeq,7);
});

test('MW2 A and B feed one memory ledger; replay produces no second effect',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);source(f,f.a,sid(3));source(f,f.b,sid(4));
  assert.equal(discover(f.root).jobs.length,2);assert.equal((await drain(f.root,options)).length,2);
  assert.deepEqual(entries(f).map(e=>e.sourceWorkspace).sort(),['alpha','beta']);
  assert.ok(entries(f).every(e=>e.sourcePlatform==='dsh'));assert.equal(state(f).sourceOwners[sid(3)].workspaceId,'alpha');
  assert.equal(discover(f.root).jobs.length,0);assert.equal((await drain(f.root,options)).length,0);assert.equal(entries(f).length,2);
});

test('MW3 external fact roots isolate same task numbers; an explicit project overrides the workspace default',()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);
  for(const project of ['alpha','beta']){
    const sessionId='synthetic-'+project;resolveAndBind(f.root,{sessionId,text:'开始 T-0001',defaultProjectId:project});
    const packet=packetFor(f.root,{sessionId});assert.equal(packet.projectId,project);assert.equal(packet.ok,true);
    assert.match(JSON.stringify(packet),new RegExp(project==='alpha'?'ALPHA_ONLY':'BETA_ONLY'));
    assert.doesNotMatch(JSON.stringify(packet),new RegExp(project==='alpha'?'BETA_ONLY':'ALPHA_ONLY'));
  }
  const explicit=resolveAndBind(f.root,{sessionId:'synthetic-switch',text:'beta 的 T-0001',defaultProjectId:'alpha'});assert.equal(explicit.binding.projectId,'beta');
});

test('MW4 actual pre-step A→B→A injects the same persona publication and only the matching facts',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);const a=agent(f.a,sid(5)),b=agent(f.b,sid(6)),h=harness(f,[]);
  try{const casual=await h.inject(a);assert.doesNotMatch(casual.messages[0].content[0].text,/ALPHA_ONLY|BETA_ONLY|显式传 --root/);
    const x=await h.inject(a,''),y=await h.inject(b,''),z=await h.inject(a,'');
    assert.equal(x.messages[0].source.commitId,y.messages[0].source.commitId);assert.equal(x.messages[0].source.commitId,z.messages[0].source.commitId);
    for(const [r,yes,no]of [[x,'ALPHA_ONLY','BETA_ONLY'],[y,'BETA_ONLY','ALPHA_ONLY'],[z,'ALPHA_ONLY','BETA_ONLY']]){
      const text=r.messages[0].content[0].text;assert.match(text,/shared-persona-memory/);assert.match(text,new RegExp(yes));assert.doesNotMatch(text,new RegExp(no));
      assert.doesNotMatch(text,/人格协议：|显式传 --root|source refs/);
    }
    assert.equal(h.inputs.length,0);
  }finally{await h.dispose();}
});

test('MW5 real adapter maintain finds both workspace source paths, flushes both and publishes both experiences',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);const a=agent(f.a,sid(7)),b=agent(f.b,sid(8));routedSource(f,f.a,a.id);routedSource(f,f.b,b.id);const h=harness(f,[a,b]);
  try{await h.adapter.maintain(a);await h.adapter.maintain(b);assert.equal(entries(f).length,2);assert.ok(h.flushed.includes(f.a)&&h.flushed.includes(f.b));
    assert.deepEqual([...new Set(h.inputs.map(i=>i.evidence?.workspaceId??i.data?.evidence?.workspaceId))].sort(),['alpha','beta']);assert.equal(status(f.root).pending.length,0);
  }finally{await h.dispose();}
});

test('MW6 concurrent independent claims merge into the same library without losing either memory',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);source(f,f.a,sid(9));source(f,f.b,sid(10));discover(f.root);
  let count=0,release;const gate=new Promise(r=>release=r);const generate=async({batch})=>{if(++count===2)release();await gate;return memory(batch);};
  const results=await Promise.all([drain(f.root,{...options,generate,maxJobs:1}),drain(f.root,{...options,generate,maxJobs:1})]);
  assert.equal(results.flat().length,2);assert.equal(entries(f).length,2);assert.equal(Object.keys(state(f).receipts).length,2);
});

test('MW7 disabling a workspace preserves its pending evidence, stops injection, and does not block another workspace',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);source(f,f.a,sid(11));source(f,f.b,sid(12));discover(f.root);
  const first=status(f.root).pending.find(j=>j.workspaceId==='alpha'),file=path.join(f.root,'_状态/运行时/jobs',first.id,'evidence.json'),before=fs.readFileSync(file);op(f,'disable','alpha');
  assert.equal(status(f.root).pending.find(j=>j.id===first.id).blockedBy,'WORKSPACE_DISABLED');
  assert.equal((await drain(f.root,options)).length,1);assert.equal(entries(f)[0].sourceWorkspace,'beta');assert.deepEqual(fs.readFileSync(file),before);
  const h=harness(f,[]);try{assert.equal((await h.inject(agent(f.a,sid(11)))).messages.length,0);}finally{await h.dispose();}
  op(f,'enable','alpha');assert.equal((await drain(f.root,options)).length,1);assert.equal(entries(f).length,2);
});

test('MW8 duplicate DSH session IDs across workspaces are reported and cannot consume another cursor',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);source(f,f.a,sid(13));discover(f.root);source(f,f.b,sid(13));
  const result=discover(f.root);assert.ok(result.issues.some(i=>i.code==='SESSION_ID_CONFLICT'));
  assert.equal(status(f.root).pending[0].blockedBy,'SESSION_ID_CONFLICT');let calls=0;
  assert.equal((await drain(f.root,{...options,generate:async()=>{calls++;return noOp();}})).length,0);assert.equal(calls,0);assert.equal(entries(f).length,0);
});

test('MW9 unregistered roots, different presets, child agents and inherited sessions stay outside persona collection',()=>{
  const f=fixture();add(f,'alpha',f.a);source(f,f.b,sid(14));source(f,f.a,sid(15),turn(),{agentPreset:'other'});source(f,f.a,sid(16),turn(),{delegationDepth:1});source(f,f.a,sid(17),turn(),{isSeeded:true});
  assert.equal(discover(f.root).jobs.length,0);assert.equal(classifySession({cwd:path.join(f.a,'child'),agentPreset:'gentle'},config(f.root)).kind,'foreign');
});

test('MW10 invalid grants and partial sources fail before changing the registry or state',()=>{
  const f=fixture(),before=fs.readFileSync(path.join(f.root,'_状态/运行时/state.json'));
  assert.throws(()=>changeWorkspace(f.root,{id:'bad',workspaceRoot:f.a,projectId:'bad',personaPresets:['other']}),/existing persona/);
  const file=source(f,f.b,sid(18));assert.ok(path.resolve(file).startsWith(path.resolve(TEMP)+path.sep));fs.truncateSync(file,fs.statSync(file).size-1);assert.throws(()=>add(f,'beta',f.b),/incomplete/);
  assert.equal(fs.existsSync(path.join(f.root,WORKSPACES)),false);assert.deepEqual(fs.readFileSync(path.join(f.root,'_状态/运行时/state.json')),before);
});

test('MW11 registry and cutoff recover together after a real rename EBUSY; the old grant stays visible until recovery',()=>{
  const f=fixture();source(f,f.b,sid(19));const rename=fs.renameSync,target=path.join(f.root,WORKSPACES);let intercepted=0;
  fs.renameSync=function(a,b){if(path.resolve(b)===path.resolve(target)){intercepted++;throw Object.assign(Error('synthetic EBUSY registry publish'),{code:'EBUSY'});}return rename.call(this,a,b);};
  try{assert.throws(()=>add(f,'beta',f.b),/EBUSY/);}finally{fs.renameSync=rename;}
  assert.equal(intercepted,1);assert.equal(config(f.root).workspaceRevision,'legacy');recover(f.root);
  assert.equal(workspaceBindings(config(f.root)).find(w=>w.id==='beta').enabled,true);assert.equal(state(f).cursors[sid(19)].throughSeq,3);assert.equal(discover(f.root).jobs.length,0);
});

test('MW12 relocation preserves workspace identity/history, requires a disabled clean workspace, and handles new sessions at the new path',async()=>{
  const f=fixture();add(f,'beta',f.b);source(f,f.b,sid(20));discover(f.root);await drain(f.root,options);const memories=entries(f),library=config(f.root).libraryId;
  assert.throws(()=>changeWorkspace(f.root,{action:'relocate',id:'beta',workspaceRoot:f.a}),/disabled/);
  op(f,'disable','beta');changeWorkspace(f.root,{action:'relocate',id:'beta',workspaceRoot:f.a,factRoot:f.a});assert.equal(workspaceBindings(config(f.root)).find(w=>w.id==='beta').enabled,false);
  op(f,'enable','beta');source(f,f.a,sid(21));assert.equal(discover(f.root).jobs.length,1);await drain(f.root,options);
  assert.equal(config(f.root).libraryId,library);assert.equal(state(f).sourceOwners[sid(20)].workspaceId,'beta');assert.equal(entries(f)[0].id,memories[0].id);assert.equal(entries(f)[0].text,memories[0].text);
  assert.equal(projectFactRoot(f.root,loadProjects(f.root).find(p=>p.projectId==='beta')),f.a);
});

test('MW13 missing project facts give a local fallback rather than another projects facts',async()=>{
  const f=fixture();add(f,'beta',f.b);const moved=f.b+' moved';assert.ok(path.resolve(moved).startsWith(path.resolve(TEMP)+path.sep));fs.renameSync(f.b,moved);
  const h=harness(f,[]);try{const result=await h.inject(agent(f.b,sid(22)));const text=result.messages[0].content[0].text;assert.match(text,/索引不可用/);assert.ok(text.includes(f.b));assert.doesNotMatch(text,/HOME_ONLY|ALPHA_ONLY/);}finally{await h.dispose();}
});

test('MW14 a failed flush defers that workspace while a durable independent workspace completes',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);const a=agent(f.a,sid(23)),b=agent(f.b,sid(24));routedSource(f,f.a,a.id);routedSource(f,f.b,b.id);const h=harness(f,[a,b],{failId:a.id});
  try{await h.adapter.maintain(b);assert.equal(entries(f).length,1);assert.equal(entries(f)[0].sourceWorkspace,'beta');assert.ok(status(f.root).discovery.issues.some(i=>i.code==='FLUSH'));}finally{await h.dispose();}
});

test('MW15 public copied CLI registers and inspects a spaced external path; routed film indexing sees both authorized workspaces',()=>{
  const f=fixture(true);const run=args=>spawnSync(process.execPath,[path.join(f.root,'_状态/tools/persona-runtime.mjs'),...args],{cwd:f.root,encoding:'utf8',windowsHide:true,timeout:60000});
  const addResult=run(['workspace','add','beta','--cwd',f.b,'--facts',f.b,'--project','beta']);assert.equal(addResult.status,0,addResult.stderr);
  const list=run(['workspace','list']);assert.equal(JSON.parse(list.stdout).workspaces.length,2);
  source(f,f.root,sid(25));source(f,f.b,sid(26));source(f,f.b,sid(27),turn(),{agentPreset:'other'});
  const film=spawnSync(process.execPath,[path.join(f.root,'_状态/tools/film-connect.mjs')],{cwd:f.root,encoding:'utf8',windowsHide:true,timeout:60000});assert.equal(film.status,0,film.stderr);assert.match(film.stdout,/本次接入 2 个会话/);
  assert.equal(fs.readFileSync(path.join(f.root,'库/底片/会话清单.jsonl'),'utf8').trim().split('\n').length,2);
  const invalid=run(['workspace','add','bad','--cwd']);assert.notEqual(invalid.status,0);assert.equal(run(['workspace','disable','beta']).status,0);
});

test('MW16 an unreadable source directory is reported while an independent workspace advances',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);source(f,f.a,sid(28));source(f,f.b,sid(29));
  const denied=path.join(f.sessions,projectKey(f.a)),read=fs.readdirSync;
  fs.readdirSync=function(p,...args){if(path.resolve(p)===path.resolve(denied))throw Object.assign(Error('synthetic EACCES source directory'),{code:'EACCES'});return read.call(this,p,...args);};
  try{const d=discover(f.root);assert.ok(d.issues.some(i=>i.code==='SOURCE_DIRECTORY'&&i.workspaceId==='alpha'));assert.equal((await drain(f.root,options)).length,1);assert.equal(entries(f)[0].sourceWorkspace,'beta');}finally{fs.readdirSync=read;}
});

test('MW17 a missing stat or invalid source does not hide a durable independent session',async()=>{
  const f=fixture();add(f,'alpha',f.a);add(f,'beta',f.b);const bad=source(f,f.a,sid(30));source(f,f.b,sid(31));
  fs.writeFileSync(bad,Buffer.from('synthetic broken compressed source'));const d=discover(f.root);
  assert.ok(d.issues.some(i=>i.file===bad));assert.equal(d.jobs.length,1);assert.equal((await drain(f.root,options)).length,1);assert.equal(entries(f)[0].sourceWorkspace,'beta');
});

test('MW18 a legacy custom workspace keeps facts at its original library root',async()=>{
  const base=path.join(TEMP,'custom-legacy-'+(++serial)),root=path.join(base,'人格库'),cwd=path.join(base,'旧工作区');
  fs.mkdirSync(cwd,{recursive:true});fs.mkdirSync(root,{recursive:true});
  for(const [p,v]of Object.entries({'库/PROTOCOL.md':'synthetic protocol','库/表达纪律.md':'synthetic discipline','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'shared-persona-memory','_状态/适应层.md':'# 适应层\n','库/底片/会话清单.jsonl':'','_状态/关系.json':'{}'}))save(path.join(root,p),v);
  facts(root,'LEGACY_LIBRARY_FACTS');facts(cwd,'UNRELATED_WORKSPACE_FACTS');initialize(root,{personaPresets:['gentle'],workspaceRoot:cwd,sessionsRoot:path.join(base,'sources')});
  assert.equal(workspaceBindings(config(root))[0].factRoot,root);const h=harness({root},[]);
  try{const r=await h.inject(agent(cwd,sid(32)),'');assert.match(r.messages[0].content[0].text,/LEGACY_LIBRARY_FACTS/);assert.doesNotMatch(r.messages[0].content[0].text,/UNRELATED_WORKSPACE_FACTS/);}finally{await h.dispose();}
});

function emptyProject(f){const cwd=path.join(path.dirname(f.root),'plain chat');fs.mkdirSync(cwd);add(f,'plain',cwd);return cwd;}
function moveFixture(from,to){for(const p of [from,to])assert.ok(path.resolve(p).startsWith(path.resolve(TEMP)+path.sep));fs.renameSync(from,to);}
const factRead=(f,cwd)=>readRuntimeFacts(f.root,config(f.root).libraryId,cwd);
const factCheck=(f,cwd)=>doctor(f.root).checks.find(c=>c.evidence?.factRoot===cwd);

test('MW19 uninitialized project injects repeatedly without false errors, repeated diagnostic writes or publications',async()=>{
  const f=fixture(false,true),cwd=emptyProject(f),h=harness(f,[]),a=agent(cwd,sid(33));
  const pointer=fs.readFileSync(path.join(f.root,'_状态/运行时/current.json'));let diagnostic;
  try{for(let n=0;n<3;n++){
    const r=await h.inject(a),text=r.messages[0].content[0].text;
    assert.doesNotMatch(text,/工作事实索引未初始化|显式传 --root/);assert.match(text,/shared-persona-memory/);assert.equal(r.messages[0].source.personaRules.mode,'loaded');
    assert.doesNotMatch(text,/plain chat[\\/]_状态[\\/]STATUS.md|HOME_ONLY|ALPHA_ONLY|BETA_ONLY/);
    const file=factStatePath(f.root,cwd),observed={text:fs.readFileSync(file,'utf8'),mtime:fs.statSync(file).mtimeMs};
    if(diagnostic)assert.deepEqual(observed,diagnostic);diagnostic=observed;
  }assert.match((await h.inject(a,'')).messages[0].content[0].text,/工作事实索引未初始化/);assert.equal(h.inputs.length,0);}finally{await h.dispose();}
  assert.equal(fs.existsSync(path.join(f.root,'_状态/运行时/adapter-error.json')),false);
  assert.deepEqual(fs.readFileSync(path.join(f.root,'_状态/运行时/current.json')),pointer);assert.deepEqual(fs.readdirSync(cwd),[]);
  assert.equal(factCheck(f,cwd).status,'notice');
});

test('MW20 observed layout loss survives reload and does not become an uninitialized chat',async()=>{
  const f=fixture();add(f,'beta',f.b);let h=harness(f,[]);
  try{await h.inject(agent(f.b,sid(34)));}finally{await h.dispose();}
  moveFixture(path.join(f.b,'_状态'),path.join(f.b,'saved-facts'));
  h=harness(f,[]);try{const r=await h.inject(agent(f.b,sid(34)));assert.match(r.messages[0].content[0].text,/索引不可用/);assert.match(r.messages[0].content[0].text,/shared-persona-memory/);}finally{await h.dispose();}
  const record=readFactState(f.root,config(f.root).libraryId,f.b);assert.equal(record.code,'FACT_INDEX_MISSING');assert.equal(record.initialized,true);assert.equal(factCheck(f,f.b).status,'warn');
  moveFixture(path.join(f.b,'saved-facts'),path.join(f.b,'_状态'));
  assert.equal(factRead(f,f.b).mode,'ready');assert.equal(factCheck(f,f.b).status,'ok');
  assert.equal(readFactState(f.root,config(f.root).libraryId,f.b).lastError.code,'FACT_INDEX_MISSING');
});

test('MW21 partial layout loss is visible even when the task index still exists',()=>{
  const f=fixture();save(path.join(f.b,'_状态/02-决策日志/DECISIONS.md'),'# empty decisions\n');factRead(f,f.b);
  moveFixture(path.join(f.b,'_状态/02-决策日志/DECISIONS.md'),path.join(f.b,'saved-decisions.md'));
  assert.equal(factRead(f,f.b).code,'FACT_INDEX_MISSING');
});

test('MW22 permission failures are errors rather than absent optional facts',()=>{
  const f=fixture(),cwd=emptyProject(f),original=fs.readdirSync;
  fs.readdirSync=function(p,...args){if(path.resolve(p)===cwd)throw Object.assign(Error('synthetic EACCES'),{code:'EACCES'});return original.call(this,p,...args);};
  try{const r=factRead(f,cwd);assert.equal(r.mode,'error');assert.equal(r.code,'EACCES');assert.match(r.text,/索引不可用/);}finally{fs.readdirSync=original;}
  assert.equal(factRead(f,cwd).mode,'uninitialized');
});

test('MW23 a file in place of a fact directory and a linked fact root remain errors',()=>{
  const f=fixture(),cwd=emptyProject(f);save(path.join(cwd,'_状态'),'not a directory');
  assert.equal(factRead(f,cwd).code,'FACT_INDEX_STRUCTURE');
  const link=path.join(path.dirname(f.root),'linked facts');fs.symlinkSync(f.b,link,process.platform==='win32'?'junction':'dir');
  assert.equal(inspectFactContext(link).mode,'error');
});

test('MW24 malformed existing task records do not pass as an empty index',()=>{
  const f=fixture();save(path.join(f.b,'_状态/01-任务/T-0001-BETA_ONLY.md'),'# legacy malformed task');
  const r=factRead(f,f.b);assert.equal(r.mode,'error');assert.equal(r.code,'FACT_INDEX_INVALID');assert.match(r.message,/missing current handoff/);
});

test('MW25 doctor rechecks current roots and retains an old unscoped fact warning without treating it as current failure',()=>{
  const f=fixture(),cwd=emptyProject(f),file=path.join(f.root,'_状态/运行时/adapter-error.json');
  save(file,{at:'2026-11-03T00:00:00Z',code:'Error',error:'not a fact workspace; verify the library root'});
  const bytes=fs.readFileSync(file),before=fs.readdirSync(path.join(f.root,'_状态/运行时'));
  const report=doctor(f.root);assert.equal(report.checks.find(c=>c.id==='adapter-message').status,'notice');assert.equal(factCheck(f,cwd).status,'notice');
  assert.deepEqual(fs.readFileSync(file),bytes);assert.deepEqual(fs.readdirSync(path.join(f.root,'_状态/运行时')),before);
  assert.equal(fs.existsSync(factStatePath(f.root,cwd)),false);
  save(file,{at:'2026-11-03T00:00:00Z',code:'OTHER',error:'not a fact workspace; verify the library root'});
  assert.equal(doctor(f.root).checks.find(c=>c.id==='adapter-message').status,'warn');
});

test('MW26 current fact faults keep the legacy warning actionable and cannot be hidden by another healthy project',()=>{
  const f=fixture();add(f,'beta',f.b);factRead(f,f.b);moveFixture(path.join(f.b,'_状态'),path.join(f.b,'saved-facts'));
  save(path.join(f.root,'_状态/运行时/adapter-error.json'),{code:'Error',error:'not a fact workspace; verify the library root'});
  const report=doctor(f.root);assert.equal(report.checks.find(c=>c.id==='adapter-message').status,'warn');assert.equal(factCheck(f,f.b).status,'warn');
});

test('MW27 observations from another library are rejected without overwriting them',()=>{
  const f=fixture();add(f,'beta',f.b);factRead(f,f.b);const file=factStatePath(f.root,f.b),r=readJson(file);
  save(file,{...r,libraryId:'foreign-library-123456'});const before=fs.readFileSync(file);
  assert.throws(()=>factRead(f,f.b),/identity/);assert.equal(factCheck(f,f.b).status,'warn');assert.deepEqual(fs.readFileSync(file),before);
});

test('MW28 a plain chat can acquire a real fact index without registry changes or a host restart',()=>{
  const f=fixture(),cwd=emptyProject(f);assert.equal(factRead(f,cwd).mode,'uninitialized');
  facts(cwd,'NEW_PROJECT_FACTS');const r=factRead(f,cwd);assert.equal(r.mode,'ready');assert.match(r.text,/NEW_PROJECT_FACTS/);
  assert.equal(readFactState(f.root,config(f.root).libraryId,cwd).initialized,true);
});

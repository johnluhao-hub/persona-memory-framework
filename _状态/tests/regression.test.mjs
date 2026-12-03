import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {zstdCompressSync} from 'node:zlib';

const TOOLS=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../tools');
const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'personality-regression-'));
let serial=0;
const ID='session-aaaaaaaa-1111-4111-8111-111111111111';
const today=()=>new Date().toLocaleDateString('en-CA');
function save(p,value){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof value==='string'?value:JSON.stringify(value,null,2)+'\n');}
function entry(id,text=id){return {id,type:'shi',arousal:'中',createdAt:'2026-10-16T12:00:00+08:00',lastSeen:'2026-10-16T12:00:00+08:00',lastPickedAt:null,selectedCount:0,mentions:[],evidence:{hasOutcome:true,confirmed:true,corrected:false},direction:'中',directionTrail:['中'],text};}
function fixture(){
 const root=path.join(TEMP,String(++serial));
 fs.cpSync(TOOLS,path.join(root,'_状态/tools'),{recursive:true});
 save(path.join(root,'_状态/关系.json'),{_meta:{schema:1,rev:8,lastKey:null,lastSettledDay:null,updatedAt:null,updatedBy:null,settled:[{day:'2026-10-01',note:'fixture has a prior review'}]},state:{affection:93.8,stage:'挚友/恋人',branch:'恋人',pending:null,pendingPhase:null,pendingAttempts:0,pendingClose:null},dynamics:{decay:.05,approach:1,revive:1,persistence:1},trail:[],milestones:[]});
 save(path.join(root,'库/②模糊/条目.jsonl'),['a','b','c'].map(x=>JSON.stringify(entry(x))).join('\n')+'\n');
 save(path.join(root,'_状态/适应层.md'),'# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n');
 save(path.join(root,'_状态/.distill.json'),{schema:1,reviewed:[]});
 save(path.join(root,'_状态/.ctx-checkpoint.json'),{schema:1,checkpoints:[]});
 save(path.join(root,'库/底片/会话清单.jsonl'),'');
 return root;
}
function run(root,name,args=[],extra={}){
 const r=spawnSync(process.execPath,[path.join(root,'_状态/tools',name+'.mjs'),...args],{cwd:root,encoding:'utf8',env:{...process.env,TZ:'Asia/Shanghai',DSH_SESSION_ID:'session-bbbbbbbb-2222-4222-8222-222222222222',...extra},timeout:20000});
 return {code:r.status,out:r.stdout??'',err:r.stderr??'',error:r.error};
}
function child(root,name,args=[],extra={}){
 return new Promise(resolve=>{
  const c=spawn(process.execPath,[path.join(root,'_状态/tools',name+'.mjs'),...args],{cwd:root,env:{...process.env,TZ:'Asia/Shanghai',DSH_SESSION_ID:'session-bbbbbbbb-2222-4222-8222-222222222222',...extra},stdio:['ignore','pipe','pipe']});
  let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d);c.on('close',code=>resolve({code,out,err}));
 });
}
const readRel=r=>JSON.parse(fs.readFileSync(path.join(r,'_状态/关系.json'),'utf8'));
const readEntries=r=>fs.readFileSync(path.join(r,'库/②模糊/条目.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const moduleAt=(r,n)=>import(pathToFileURL(path.join(r,'_状态/tools',n+'.mjs')).href);
function snapshot(root,count=10){return {id:ID,path:path.join(root,'source.zstd'),format:'v4',eventCount:count,firstTime:new Date(Date.now()-60000).toISOString(),lastTime:new Date(Date.now()+count).toISOString(),ingestedAt:new Date().toISOString()};}
function compressed(file,rows){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from(rows.map(x=>typeof x==='string'?x:JSON.stringify(x)).join('\n')+'\n')));}

test('portable session audit follows the target user home and explicit sessions override',()=>{
 const root=fixture(),home=path.join(root,'other user home'),sid='session-portable-default';
 save(path.join(home,'.dsh/sessions/project',sid,'session.v4.jsonl.zstd'),'synthetic-mtime-only');
 const invoke=env=>spawnSync(process.execPath,[path.join(root,'_状态/tools/time-audit.mjs'),'--session'],{cwd:root,encoding:'utf8',windowsHide:true,env:{...process.env,USERPROFILE:home,DSH_SESSION_ID:sid,DSH_SESSIONS_ROOT:'',...env}});
 const first=invoke({});assert.equal(first.status,0,first.stderr);assert.ok(first.stdout.includes(sid.slice(0,20)));
 const sessions=path.join(root,'custom sessions'),other='session-portable-override';save(path.join(sessions,'project',other,'session.v4.jsonl.zstd'),'synthetic-mtime-only');
 const second=invoke({DSH_SESSIONS_ROOT:sessions,DSH_SESSION_ID:other});assert.equal(second.status,0,second.stderr);assert.ok(second.stdout.includes(other.slice(0,20)));assert.ok(!second.stdout.includes(sid.slice(0,20)));
});

test('all source files parse and existing focused selftests pass',()=>{
 for(const name of fs.readdirSync(TOOLS).filter(x=>x.endsWith('.mjs'))){const r=spawnSync(process.execPath,['--check',path.join(TOOLS,name)],{encoding:'utf8'});assert.equal(r.status,0,name+' '+r.stderr);}
 const root=fixture();
 for(const n of ['relation','memory-select','memory-distill','signature-audit']){const r=run(root,n,['--selftest']);assert.equal(r.code,0,n+' '+r.out+r.err);}
 const r=run(root,'relation',['--check']);assert.equal(r.code,0,r.out+r.err);
});

test('16 real concurrent writers preserve every relation event',async()=>{
 const root=fixture(),rel=readRel(root);rel.state.affection=20;rel.state.stage='熟人';rel.state.branch=null;save(path.join(root,'_状态/关系.json'),rel);
 const jobs=await Promise.all(Array.from({length:16},(_,i)=>child(root,'relation',['--update','--delta','1','--why','independent '+i,'--key','test-'+i])));
 for(const j of jobs)assert.equal(j.code,0,j.out+j.err);
 const after=readRel(root);assert.equal(after.state.affection,36);assert.equal(after._meta.rev,24);assert.equal(after.trail.length,16);
 assert.equal(new Set(after.trail.map(e=>e.why)).size,16);
 assert.ok(!fs.existsSync(path.join(root,'_状态/关系.json.lock')));
});

test('locks release after sync and async exceptions and never steal existing locks',async()=>{
 const root=fixture(),m=await moduleAt(root,'file-lock'),f=path.join(root,'lock-target');
 assert.equal(m.withFileLock(f,()=>7),7);
 assert.throws(()=>m.withFileLock(f,()=>{throw Error('original');}),/original/);
 await assert.rejects(m.withFileLock(f,async()=>{throw Error('async original');}),/async original/);
 assert.ok(!fs.existsSync(f+'.lock'));
 save(f+'.lock','');assert.throws(()=>m.withFileLock(f,()=>1,{timeoutMs:20,pollMs:5}),/超时|timeout/);assert.equal(fs.readFileSync(f+'.lock','utf8'),'');
});

test('numeric affection cannot confirm family; explicit confirmation can',()=>{
 const root=fixture();let r=run(root,'relation',['--update','--delta','2','--why','普通关系事件']);assert.equal(r.code,0,r.out+r.err);assert.notEqual(readRel(root).state.stage,'家人');
 r=run(root,'relation',['--event','身份确认','--branch','家人','--why','用户明确确认家人身份']);assert.equal(r.code,0,r.out+r.err);assert.equal(readRel(root).state.stage,'家人');
 assert.equal(run(root,'relation',['--check']).code,0);
 const before=fs.readFileSync(path.join(root,'_状态/关系.json'),'utf8');r=run(root,'relation',['--event','bad','--branch','非法','--why','test']);assert.notEqual(r.code,0);assert.equal(fs.readFileSync(path.join(root,'_状态/关系.json'),'utf8'),before);
});

function relationFixture(affection, branch = null) {
  const root = fixture(), rel = readRel(root);
  Object.assign(rel.state, {affection, branch, stage: affection >= 80 ? '挚友/恋人' : '好友'});
  save(path.join(root, '_状态/关系.json'), rel);
  return root;
}

test('explicit relationship branches require the score for their route and an event with a source', () => {
  for (const [from, to, threshold] of [
    [null, '家人', 80], [null, '挚友', 80], ['恋人', '挚友', 80],
    ['挚友', '恋人', 88], ['挚友', '家人', 95], ['恋人', '家人', 95],
  ]) {
    for (const score of [threshold - 0.01, threshold]) {
      const root = relationFixture(score, from), file = path.join(root, '_状态/关系.json');
      const before = fs.readFileSync(file);
      const result = run(root, 'relation', ['--event', '身份确认', '--branch', to, '--why', '合成出处']);
      if (score < threshold) {
        assert.notEqual(result.code, 0);
        assert.ok(result.err.includes('≥ ' + threshold), result.err);
        assert.deepEqual(fs.readFileSync(file), before);
        assert.ok(!fs.readdirSync(path.dirname(file)).some(n => n.startsWith('关系.json.bak-')));
      } else {
        assert.equal(result.code, 0, result.out + result.err);
        assert.equal(readRel(root).state.branch, to);
        assert.equal(readRel(root).state.affection, score);
      }
    }
  }

  const root = relationFixture(80), file = path.join(root, '_状态/关系.json');
  const before = fs.readFileSync(file);
  for (const args of [
    ['--event', '确认', '--why', '--branch', '家人'],
    ['--event', '--branch', '家人', '--why', '合成出处'],
    ['--event', '确认', '--why', '合成出处', '--branch'],
  ]) {
    assert.notEqual(run(root, 'relation', args).code, 0);
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('staged relationship events preserve a confirmed family through affection loss, later events and refused exits', async () => {
  const root = relationFixture(80), file = path.join(root, '_状态/关系.json');
  for (const name of ['库/PROTOCOL.md', '库/表达纪律.md', '库/②模糊/②模糊.md']) save(path.join(root, name), 'synthetic');
  const {initialize} = await moduleAt(root, 'runtime/scheduler');
  initialize(root, {workspaceRoot: root, personaPresets: ['synthetic'], sessionsRoot: path.join(root, 'sessions')});
  const cmd = args => run(root, 'relation', args);
  const pointer = path.join(root, '_状态/运行时/current.json');
  const event = (name, branch) => ['--event', name, '--why', '合成出处', ...(branch ? ['--branch', branch] : [])];
  const ok = args => { const r = cmd(args); assert.equal(r.code, 0, r.out + r.err); };
  const refuse = (args, reason) => {
    const old = fs.readFileSync(file), previousPointer = fs.readFileSync(pointer);
    const r = cmd(args);
    assert.notEqual(r.code, 0);
    assert.match(r.out + r.err, reason);
    assert.deepEqual(fs.readFileSync(file), old);
    assert.deepEqual(fs.readFileSync(pointer), previousPointer);
  };

  refuse(event('恋人确认', '恋人'), /≥ 88/);
  ok(event('初次成家', '家人'));
  const original = readRel(root).state.familyConfirmed;
  assert.equal(original.event, '初次成家');
  ok(['--update', '--delta', '-79', '--why', '独立合成事件']);
  assert.equal(readRel(root).state.affection, 1);
  ok(event('家人日常'));
  ok(event('家人纪念日', '家人'));
  const rel = readRel(root);
  assert.equal(rel.state.stage, '家人');
  assert.deepEqual(rel.state.familyConfirmed, original);
  assert.deepEqual(rel.milestones.filter(m => m.kind === 'event').map(m => m.name), ['初次成家', '家人日常', '家人纪念日']);
  for (const branch of ['恋人', '挚友']) refuse(event('改换身份', branch), /不可逆/);
  ok(['--check']);
});

test('restore advances current revision and keeps a pre-restore recovery copy',()=>{
 const root=fixture(),rel=readRel(root);rel._meta.rev=30;save(path.join(root,'_状态/关系.json'),rel);
 const old=structuredClone(rel);old._meta.rev=2;old.state.affection=90;save(path.join(root,'_状态/关系.json.bak-20260101'),old);
 const r=run(root,'relation',['--restore','20260101']);assert.equal(r.code,0,r.out+r.err);assert.equal(readRel(root)._meta.rev,31);
 assert.ok(fs.readdirSync(path.join(root,'_状态')).some(n=>n.startsWith('关系.json.bak-')));
});

test('workspace selection recognizes actual DSH project keys and rejects unrelated roots',async()=>{
 const root=fixture(),sessions=path.join(root,'sessions');fs.mkdirSync(sessions,{recursive:true});
 const previous=process.env.DSH_SESSIONS_ROOT;process.env.DSH_SESSIONS_ROOT=sessions;let film;try{film=await moduleAt(root,'film-connect');}finally{if(previous===undefined)delete process.env.DSH_SESSIONS_ROOT;else process.env.DSH_SESSIONS_ROOT=previous;}
 assert.equal(film.projectKey('F:\\demo示例'),'--F-demo~793A~4F8B--');
 compressed(path.join(sessions,'--unrelated--',ID,'session.v4.jsonl.zstd'),[{type:'event',seq:1,time:Date.now()}]);
 assert.deepEqual(film.listSessions('F:\\demo示例'),[]);
 compressed(path.join(sessions,'--F-demo~793A~4F8B--',ID,'session.v4.jsonl.zstd'),[{type:'event',seq:1,time:Date.now()}]);
 assert.equal(film.listSessions('F:\\demo示例').length,1);
 assert.deepEqual(film.listSessions('Z:\\unknown'),[]);
});

test('corrupt and regressed sources cannot replace last valid film cache',async()=>{
 const root=fixture(),film=await moduleAt(root,'film-connect'),file=path.join(root,'bad.zstd');save(file,Buffer.from([0x28,0xb5,0x2f,0xfd,1,2,3]).toString('binary'));
 let r=film.ingest({id:ID,path:file,format:'v4',bytes:7,mtime:Date.now()});assert.equal(r.ok,false);
 compressed(file,[{seq:1,type:'event',time:Date.now()},'not JSON']);r=film.ingest({id:ID,path:file,mtime:Date.now()});assert.equal(r.ok,false);
 compressed(file,[{seq:1,type:'event',time:Date.now()}]);r=film.ingest({id:ID,path:file,mtime:Date.now()},false,{eventCount:2});assert.equal(r.ok,false);
});

test('film CLI preserves old cache on bad source and supports same-mtime size changes',async()=>{
 const root=fixture(),film=await moduleAt(root,'film-connect'),sessions=path.join(root,'sessions'),file=path.join(sessions,film.projectKey(root),ID,'session.v4.jsonl.zstd');
 compressed(file,[{seq:1,type:'event',time:Date.now()}]);let r=run(root,'film-connect',[],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,0,r.out+r.err);
 const idx=path.join(root,'库/底片/会话清单.jsonl'),cache=path.join(root,'库/底片/events',ID+'.jsonl'),beforeIndex=fs.readFileSync(idx,'utf8'),beforeCache=fs.readFileSync(cache,'utf8');
 r=run(root,'film-connect',[],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,0,r.out+r.err);assert.equal(fs.readFileSync(idx,'utf8'),beforeIndex);
 const st=fs.statSync(file);compressed(file,[{seq:1,type:'event',time:Date.now()},{seq:2,type:'event',time:Date.now()+1}]);fs.utimesSync(file,st.atime,st.mtime);
 r=run(root,'film-connect',[],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,0,r.out+r.err);assert.notEqual(fs.readFileSync(idx,'utf8'),beforeIndex);
 const validIndex=fs.readFileSync(idx,'utf8'),validCache=fs.readFileSync(cache,'utf8');fs.writeFileSync(file,Buffer.from([0x28,0xb5,0x2f,0xfd,1,2,3]));
 r=run(root,'film-connect',['--all'],{DSH_SESSIONS_ROOT:sessions});assert.notEqual(r.code,0);assert.equal(fs.readFileSync(idx,'utf8'),validIndex);assert.equal(fs.readFileSync(cache,'utf8'),validCache);assert.notEqual(validCache,beforeCache);
});

test('production random seeds vary while explicit seed zero remains reproducible',async()=>{
 const root=fixture(),m=await moduleAt(root,'memory-select');
 const seq=r=>Array.from({length:8},()=>r());assert.deepEqual(seq(m.makeRng(0)),seq(m.makeRng(0)));
 assert.ok(new Set(Array.from({length:8},()=>JSON.stringify(seq(m.makeRng())))).size>1);
 const seeded=m.makeSeededRng();assert.deepEqual(seq(seeded.rng),seq(m.makeRng(seeded.seed)));
});

test('fresh traffic cannot reduce every old item probability to zero, including K=1',async()=>{
 const root=fixture(),m=await moduleAt(root,'memory-select'),now=Date.now();
 const pool=Array.from({length:11},(_,i)=>({...entry('fresh'+i),createdAt:new Date(now).toISOString(),lastSeen:new Date(now).toISOString()}));pool.push({...entry('old'),createdAt:'2020-01-01T00:00:00+08:00',lastSeen:'2020-01-01T00:00:00+08:00'});
 for(const k of [1,11])assert.ok(Array.from({length:300},(_,i)=>m.selectMemories(pool,k,now,{rng:m.makeRng(i)})).some(xs=>xs.some(x=>x.entry.id==='old')));
});

test('time rendering uses calendar day and occurrence, preview leaves metadata unchanged',async()=>{
 const root=fixture(),m=await moduleAt(root,'render-2');
 assert.equal(m.timeWord('2026-10-17T23:55:00+08:00',Date.parse('2026-10-18T00:05:00+08:00')),'昨天');
 const e=entry('event','事件原文');e.createdAt=new Date(Date.now()-86400000).toISOString();e.lastSeen=new Date().toISOString();save(path.join(root,'库/②模糊/条目.jsonl'),JSON.stringify(e)+'\n');
 const before=fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8'),r=run(root,'render-2',['--seed','0']);assert.equal(r.code,0,r.out+r.err);assert.match(r.out,/昨天，事件原文/);assert.equal(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8'),before);
});

test('review watermark reopens grown sessions and rejects invented sources',async()=>{
 const root=fixture(),idx=path.join(root,'库/底片/会话清单.jsonl');save(idx,JSON.stringify(snapshot(root,10))+'\n');
 let r=run(root,'memory-distill',['--review','aaaaaaaa','--note','已审十条']);assert.equal(r.code,0,r.out+r.err);
 const m=await moduleAt(root,'memory-distill');assert.equal(m.pending(m.loadEntries(),m.loadSessions(),null,m.readReviewed()).length,0);
 fs.appendFileSync(idx,JSON.stringify(snapshot(root,11))+'\n');assert.equal(m.pending(m.loadEntries(),m.loadSessions(),null,m.readReviewed()).length,1);
 const before=fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8');r=run(root,'memory-distill',['--append','--type','shi','--direction','中','--text','test','--source','unknown-source']);assert.notEqual(r.code,0);assert.equal(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8'),before);
});

test('legacy sourceSession without coverage is not evidence that the tail was reviewed',async()=>{
 const root=fixture(),m=await moduleAt(root,'memory-distill');assert.equal(m.pending([{sourceSession:ID}],[snapshot(root,1000)],null,[{session:'aaaaaaaa'}]).length,1);
});

test('adapt requires three distinct existing sources and writes the actual target',()=>{
 const root=fixture();assert.notEqual(run(root,'adapt',['--add','测试倾向','--from','② a']).code,0);
 assert.notEqual(run(root,'adapt',['--add','测试倾向','--evidence','② a;② a;② a']).code,0);
 assert.notEqual(run(root,'adapt',['--add','测试倾向','--from','reflection 2099-01-01']).code,0);
 let r=run(root,'adapt',['--add','测试倾向','--evidence','② a;② b;② c']);assert.equal(r.code,0,r.out+r.err);assert.match(fs.readFileSync(path.join(root,'_状态/适应层.md'),'utf8'),/测试倾向/);assert.equal(run(root,'adapt',['--check']).code,0);
 r=run(root,'adapt',['--remove','1']);assert.equal(r.code,0,r.out+r.err);assert.doesNotMatch(fs.readFileSync(path.join(root,'_状态/适应层.md'),'utf8'),/测试倾向/);
});

test('common phrases are candidates only; explicit IDs support idempotent mention metadata',()=>{
 const root=fixture(),data=path.join(root,'库/②模糊/条目.jsonl'),claims=path.join(root,'_状态/记忆声明.jsonl');save(data,JSON.stringify(entry('a','这件事的结果是他换了工作'))+'\n');
 const c={ts:new Date().toISOString(),stamp:'10-18 16:00',recall:true,from:'②',attitude:'none',source:'库/②模糊/②模糊.md',utterance:'这件事的结果是构建通过，日志已经保存',provenance:'declared'};save(claims,JSON.stringify(c)+'\n');
 let r=run(root,'memory-claim',['--apply','--write']);assert.equal(r.code,0,r.out+r.err);assert.equal(readEntries(root)[0].mentions.length,0);
 c.entryId='a';c.utterance='他换了工作的事情';save(claims,JSON.stringify(c)+'\n');r=run(root,'memory-claim',['--apply','--write']);assert.equal(r.code,0,r.out+r.err);assert.equal(readEntries(root)[0].mentions.length,1);assert.equal(run(root,'memory-claim',['--apply','--write']).code,0);assert.equal(readEntries(root)[0].mentions.length,1);
});

test('auditors preserve unknown coverage instead of claiming global proof',()=>{
 const root=fixture();save(path.join(root,'_状态/tools/probe.cjs'),"const cp=require('node:child_process'); // static probe, never run\n");
 const r=run(root,'ethics-audit',['--json']);assert.equal(r.code,0,r.out+r.err);const report=JSON.parse(r.out);assert.equal(report.status,'not_checked');assert.ok(report.not_checked.length>0);assert.ok(report.warnings.length>0);
 const empty=path.join(root,'date-only');save(path.join(empty,'STATUS.md'),'# 状态\n更新于：2026-10-18\n');const time=run(root,'time-audit',['--root',empty,'--quiet']);assert.notEqual(time.code,0);assert.match(time.out,/not_checked|不完整|未覆盖/);
});

test('checkpoint corruption remains intact and cannot be silently rebuilt',()=>{
 const root=fixture(),home=path.join(root,'home'),sessions=path.join(home,'.dsh/sessions');compressed(path.join(sessions,'project',ID,'session.v4.jsonl.zstd'),[{type:'assistant/message',seq:1,time:Date.now(),data:{contextWindow:1000000,usage:{totalTokens:400000,inputTokens:400000,outputTokens:0,cacheReadTokens:0}}}]);
 const state=path.join(root,'_状态/.ctx-checkpoint.json');save(state,'{broken');const r=run(root,'ctx',['--session',ID,'--mark'],{USERPROFILE:home,DSH_SESSIONS_ROOT:sessions});assert.notEqual(r.code,0);assert.equal(fs.readFileSync(state,'utf8'),'{broken');
});

test('same-day settlement does not hide subsequently grown evidence',()=>{
 const root=fixture(),idx=path.join(root,'库/底片/会话清单.jsonl');save(idx,JSON.stringify(snapshot(root,10))+'\n');let r=run(root,'relation',['--settle','--note','此刻已审，无关系事件']);assert.equal(r.code,0,r.out+r.err);
 fs.appendFileSync(idx,JSON.stringify(snapshot(root,11))+'\n');r=run(root,'relation',['--opening']);assert.notEqual(r.code,0,r.out+r.err);assert.match(r.out,/新增|未审|未结|复核|覆盖/);
});

test('partial review coverage remains pending and records later review reasons',async()=>{
 const root=fixture();save(path.join(root,'库/底片/会话清单.jsonl'),JSON.stringify(snapshot(root,10))+'\n');
 let r=run(root,'memory-distill',['--review','aaaaaaaa','--through-events','5','--note','只审前五条']);assert.equal(r.code,0,r.out+r.err);
 const m=await moduleAt(root,'memory-distill');assert.equal(m.pending([],m.loadSessions(),null,m.readReviewed()).length,1);
 r=run(root,'memory-distill',['--review','aaaaaaaa','--through-events','10','--note','随后审完十条']);assert.equal(r.code,0,r.out+r.err);assert.equal(m.pending([],m.loadSessions(),null,m.readReviewed()).length,0);
 assert.deepEqual(m.readReviewed().map(x=>x.note),['只审前五条','随后审完十条']);
});

test('append with a broken review ledger reports partial completion without rewriting it',()=>{
 const root=fixture(),ledger=path.join(root,'_状态/.distill.json');save(path.join(root,'库/底片/会话清单.jsonl'),JSON.stringify(snapshot(root,10))+'\n');save(ledger,'{broken');
 const r=run(root,'memory-distill',['--append','--type','shi','--direction','中','--text','一次真实记录','--source','aaaaaaaa']);assert.notEqual(r.code,0);assert.match(r.out+r.err,/部分完成/);assert.equal(readEntries(root).length,4);assert.equal(fs.readFileSync(ledger,'utf8'),'{broken');
});

test('append and render writers cooperate on the same memory data lock',async()=>{
 const root=fixture();save(path.join(root,'库/底片/会话清单.jsonl'),JSON.stringify(snapshot(root,10))+'\n');
 const jobs=await Promise.all([
  ...Array.from({length:12},(_,i)=>child(root,'render-2',['--out','out-'+i+'.md','--seed','0'])),
  ...Array.from({length:4},(_,i)=>child(root,'memory-distill',['--append','--type','shi','--direction','中','--text','追加'+i,'--id','new-'+i,'--source','aaaaaaaa']))
 ]);for(const r of jobs)assert.equal(r.code,0,r.out+r.err);
 const entries=readEntries(root);assert.equal(entries.length,7);for(const id of ['a','b','c'])assert.equal(entries.find(e=>e.id===id).selectedCount,12);
});

test('concurrent checkpoint writers preserve every session watermark',async()=>{
 const root=fixture(),home=path.join(root,'home'),sessions=path.join(home,'.dsh/sessions');
 const ids=Array.from({length:5},(_,i)=>'session-c000000'+i+'-1111-4111-8111-111111111111');
 for(const id of ids)compressed(path.join(sessions,'project',id,'session.v4.jsonl.zstd'),[{type:'assistant/message',seq:1,time:Date.now(),data:{contextWindow:1000000,usage:{totalTokens:400000,inputTokens:400000,outputTokens:0,cacheReadTokens:0}}}]);
 const jobs=await Promise.all(ids.map((id,i)=>child(root,'ctx',['--session',id,'--mark','--note','checkpoint-'+i],{USERPROFILE:home,DSH_SESSIONS_ROOT:sessions})));for(const r of jobs)assert.equal(r.code,0,r.out+r.err);
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'_状态/.ctx-checkpoint.json'),'utf8')).checkpoints.length,5);
});

test('claim backfill rejects a sole foreign workspace and reads its exact project key',async()=>{
 const root=fixture(),sessions=path.join(root,'sessions'),film=await moduleAt(root,'film-connect');
 const event={type:'assistant/message',time:Date.now(),data:{turn:1,message:{content:[{type:'tool-call',name:'read',arguments:JSON.stringify({file_path:path.join(root,'库/②模糊/条目.jsonl')})},{type:'text',text:'这是查库之后的真实输出'}]}}};
 compressed(path.join(sessions,'--unrelated--',ID,'session.v4.jsonl.zstd'),[event]);
 let r=run(root,'memory-claim',['--backfill','--write'],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,3,r.out+r.err);assert.ok(!fs.existsSync(path.join(root,'_状态/记忆声明.jsonl')));
 compressed(path.join(sessions,film.projectKey(root),ID,'session.v4.jsonl.zstd'),[event]);
 r=run(root,'memory-claim',['--backfill','--write'],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,0,r.out+r.err);
 const claims=fs.readFileSync(path.join(root,'_状态/记忆声明.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(claims.length,1);assert.equal(claims[0].provenance,'replay');
});

test('claim backfill reports incomplete frames and cannot turn partial text into a claim',async()=>{
 const root=fixture(),sessions=path.join(root,'sessions'),film=await moduleAt(root,'film-connect'),file=path.join(sessions,film.projectKey(root),ID,'session.v4.jsonl.zstd');
 const event={type:'assistant/message',time:Date.now(),data:{turn:1,message:{content:[{type:'tool-call',name:'read',arguments:JSON.stringify({file_path:path.join(root,'库/②模糊/条目.jsonl')})},{type:'text',text:'这段不能被当成完整正文'}]}}};
 compressed(file,[event]);fs.appendFileSync(file,Buffer.from([0x28,0xb5,0x2f,0xfd,1,2,3]));
 const r=run(root,'memory-claim',['--backfill','--write'],{DSH_SESSIONS_ROOT:sessions});assert.equal(r.code,1,r.out+r.err);assert.match(r.out,/解码未完成/);assert.ok(!fs.existsSync(path.join(root,'_状态/记忆声明.jsonl')));
});

test('transient Windows permission conflicts retry lock acquisition and run the mutation once',async()=>{
 const root=fixture(),m=await moduleAt(root,'file-lock'),f=path.join(root,'permission-race'),original=fs.openSync;
 let attempts=0,mutations=0;
 fs.openSync=function(p,flags,...args){if(p===f+'.lock'&&flags==='wx'&&attempts++<2)throw Object.assign(Error('synthetic sharing conflict'),{code:attempts===1?'EPERM':'EACCES'});return original.call(this,p,flags,...args);};
 try{assert.equal(m.withFileLock(f,()=>{mutations++;return 7;},{timeoutMs:100,pollMs:1}),7);}
 finally{fs.openSync=original;}
 assert.equal(attempts,3);assert.equal(mutations,1);assert.ok(!fs.existsSync(f+'.lock'));
});

test('persistent permission rejection times out without stealing the lock; other errors remain immediate',async()=>{
 const root=fixture(),m=await moduleAt(root,'file-lock'),f=path.join(root,'persistent-permission'),original=fs.openSync;save(f+'.lock','');let mutations=0;
 fs.openSync=function(p,flags,...args){if(p===f+'.lock'&&flags==='wx')throw Object.assign(Error('synthetic permission denied'),{code:'EPERM'});return original.call(this,p,flags,...args);};
 try{assert.throws(()=>m.withFileLock(f,()=>{mutations++;},{timeoutMs:15,pollMs:1}),/code=EPERM.*synthetic permission denied/);}
 finally{fs.openSync=original;}
 assert.equal(mutations,0);assert.equal(fs.readFileSync(f+'.lock','utf8'),'');
 const fatal=Object.assign(Error('synthetic missing parent'),{code:'ENOENT'});let attempts=0;
 fs.openSync=function(p,flags,...args){if(p===f+'.lock'&&flags==='wx'){attempts++;throw fatal;}return original.call(this,p,flags,...args);};
 try{assert.throws(()=>m.withFileLock(f,()=>{mutations++;}),e=>e===fatal);}
 finally{fs.openSync=original;}
 assert.equal(attempts,1);assert.equal(mutations,0);
});

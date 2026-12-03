import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {recentFacts,readFact,taskPacket,checkHandoff,writerIdentity} from '../tools/handoff.mjs';

const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'fact-handoff-test-'));
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');let serial=0;
const tasks='_状态/01-任务/',decisions='_状态/02-决策日志/DECISIONS.md';
function fixture(){const p=path.join(TEMP,String(++serial));fs.mkdirSync(p);return p;}
function save(root,file,text){const p=path.join(root,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);return p;}
function task(day='2026-10-20',deps=[],body='目标：synthetic current work'){
  return '# T-0001 · synthetic\n<!-- handoff:begin -->\nupdated: '+day+'T09:10:00+08:00\nauthor: test-model/current\n状态：已验证\n'+(deps.length?'depends:\n'+deps.map(d=>'- `'+d+'` — required fact').join('\n'):'depends: []')+'\n\n## 当前摘要\n'+body+'\n<!-- handoff:end -->\n\n## 原文历史\n状态：未实施\nupdated: 2020-01-01T00:00:00Z\n';
}
const clock={now:new Date('2026-10-20T02:00:00Z')};
test('opening selects today, while concrete work reaches a much older task with no fuzzy memory',()=>{
  const root=fixture();save(root,tasks+'T-0001-old.md',task('2020-01-01'));
  save(root,decisions,'# decisions\n## D-001 · current\n**日期：** 2026-10-20\nprecise result\n');
  const r=recentFacts(root,clock);assert.equal(r.day,'2026-10-20');assert.equal(r.entries.length,1);
  const packet=taskPacket(root,'T-0001');assert.equal(packet.kind,'work-facts');assert.match(packet.sources[0].text,/synthetic current/);assert.doesNotMatch(packet.sources[0].text,/未实施/);
  assert.equal(fs.existsSync(path.join(root,'库')),false);
});
test('empty today falls back to the last recorded day and never fabricates yesterday',()=>{
  const root=fixture();save(root,tasks+'T-0001-old.md',task('2026-08-07'));
  const r=recentFacts(root,clock);assert.equal(r.day,'2026-08-07');assert.equal(r.fallback,true);
});
test('mtime and dates mentioned in prose or examples do not become update dates',()=>{
  const root=fixture(),f=save(root,decisions,'# decisions\n## D-001 · unknown\nThe event was 2026-10-20.\n```md\nupdated: 2026-10-20T09:10:00+08:00\n## D-002 · example\n```\n');
  fs.utimesSync(f,new Date(),new Date());const r=recentFacts(root,clock);assert.equal(r.day,null);assert.equal(r.undated.length,1);
});
test('explicit offset is converted to configured local day',()=>{
  const root=fixture();save(root,tasks+'T-0001-zone.md',task().replace('2026-10-20T09:10:00+08:00','2026-10-19T18:00:00Z'));
  assert.equal(recentFacts(root,clock).day,'2026-10-20');assert.equal(recentFacts(root,{...clock,timezone:'America/Los_Angeles'}).day,'2026-10-19');
});
test('invalid and future dates are visible issues, never eligible days',()=>{
  const root=fixture();save(root,tasks+'T-0001-bad.md',task('2026-02-30'));
  save(root,decisions,'## D-001 · future\n**日期：** 2027-01-01\n');
  const r=recentFacts(root,clock);assert.equal(r.day,null);assert.equal(r.issues.length,2);
});
test('recent records page explicitly and reject a stale index cursor',()=>{
  const root=fixture();save(root,decisions,Array.from({length:4},(_,i)=>'## D-00'+i+' · entry\n**日期：** 2026-10-20\n').join('\n'));
  const a=recentFacts(root,{...clock,limit:2}),b=recentFacts(root,{...clock,limit:2,cursor:a.nextCursor});
  assert.equal(a.complete,false);assert.equal(b.complete,true);assert.notEqual(a.entries[0].ref,b.entries[0].ref);
  fs.appendFileSync(path.join(root,decisions),'changed');assert.throws(()=>recentFacts(root,{...clock,cursor:a.nextCursor}),/changed/);
});
test('source pages preserve full text without silently claiming completion',()=>{
  const root=fixture(),file=save(root,decisions,'## D-001 · long\n'+'事实'.repeat(50));let cursor,text='';
  do{const p=readFact(root,decisions+'#D-001',{limit:17,cursor});text+=p.text;cursor=p.nextCursor;if(cursor)assert.equal(p.complete,false);}while(cursor);
  assert.equal(text,fs.readFileSync(file,'utf8'));
});
test('source change invalidates both continuation and expected hash',()=>{
  const root=fixture();save(root,decisions,'## D-001 · long\nabcdef');
  const a=readFact(root,decisions+'#D-001',{limit:5});fs.appendFileSync(path.join(root,decisions),'changed');
  assert.throws(()=>readFact(root,a.ref,{cursor:a.nextCursor}),/stale/);assert.throws(()=>readFact(root,a.ref,{expectedHash:a.sha256}),/hash changed/);
});
test('precise headings reject missing, duplicate and example-only matches',()=>{
  const root=fixture();save(root,decisions,'## D-001 · a\nfirst\n## D-001 · a\nsecond\n```md\n## D-002\n```');
  assert.throws(()=>readFact(root,decisions+'#D-001'),/ambiguous/);assert.throws(()=>readFact(root,decisions+'#D-002'),/missing/);
});
test('relative navigation rejects traversal, drive paths and junction escapes',()=>{
  const root=fixture();for(const ref of ['../outside.md','C:/secret.md','a\\b.md','/absolute.md'])assert.throws(()=>readFact(root,ref));
  const outside=fixture();save(outside,'secret.md','synthetic secret');fs.symlinkSync(outside,path.join(root,'linked'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>readFact(root,'linked/secret.md'),/symlink\/junction/);
});
test('shared dependencies deduplicate, preserving both reasons',()=>{
  const root=fixture(),shared=decisions+'#D-001';save(root,decisions,'## D-001 · exact\nnecessary fact');
  save(root,tasks+'T-0001-a.md',task('2026-10-20',[shared,tasks+'T-0002-b.md#handoff']));
  save(root,tasks+'T-0002-b.md',task('2026-10-19',[shared]));
  const p=taskPacket(root,'T-0001');assert.equal(p.sources.length,3);assert.equal(p.edges.length,3);
});
test('cycles, broken dependencies and duplicate list items are hard failures',()=>{
  const root=fixture(),a=tasks+'T-0001-a.md',b=tasks+'T-0002-b.md';save(root,a,task('2026-10-20',[b+'#handoff']));save(root,b,task('2026-10-19',[a+'#handoff']));
  assert.throws(()=>taskPacket(root,'T-0001'),/cycle/);
  save(root,b,task('2026-10-19',[decisions+'#D-001']));assert.throws(()=>taskPacket(root,'T-0001'),/ENOENT/);
  save(root,a,task('2026-10-20',[b+'#handoff',b+'#handoff']));assert.throws(()=>taskPacket(root,'T-0001'),/duplicate dependency/);
});
test('work packets refuse personal layers, whole histories and imprecise dependency files',()=>{
  const root=fixture(),file=tasks+'T-0001-a.md';
  for(const ref of ['库/②模糊/②模糊.md',tasks+'T-0002-b.md',decisions]){save(root,file,task('2026-10-20',[ref]));assert.throws(()=>taskPacket(root,'T-0001'));}
});
test('format checker reports old tasks explicitly, and all reader operations leave originals unchanged',()=>{
  const root=fixture(),file=tasks+'T-0001-a.md',original=task();save(root,file,original);
  assert.equal(checkHandoff(root).ok,true);recentFacts(root,clock);taskPacket(root,'T-0001');readFact(root,file);
  assert.equal(fs.readFileSync(path.join(root,file),'utf8'),original);
  save(root,file,'# historical task');assert.equal(checkHandoff(root).ok,false);
});
test('writers use the executing platform ID and unknown platforms never borrow DSH identity',()=>{
  const env={DSH_SESSION_ID:'fish-session',CODEX_THREAD_ID:'codex-session'};
  assert.equal(writerIdentity({platform:'codex',model:'gpt6',env}).author,'codex-gpt6/codex-session');
  assert.equal(writerIdentity({platform:'dsh',model:'flash',env}).author,'dsh-flash/fish-session');
  assert.throws(()=>writerIdentity({platform:'zcode',model:'glm',env}),/unavailable/);
  assert.equal(writerIdentity({platform:'zcode',model:'glm',session:'actual-service-id',env}).author,'zcode-glm/actual-service-id');
});
test('CLI facts are identical across independent process environments',()=>{
  const root=fixture();save(root,tasks+'T-0001-a.md',task());
  const run=platform=>spawnSync(process.execPath,[path.join(ROOT,'_状态/tools/handoff.mjs'),'task','T-0001','--root',root],{encoding:'utf8',env:{...process.env,DSH_SESSION_ID:platform,CODEX_THREAD_ID:platform},windowsHide:true});
  const a=run('first'),b=run('second');assert.equal(a.status,0,a.stderr);assert.equal(a.stdout,b.stdout);
});
test('emoji and non-BMP characters survive individual one-character pages',()=>{
  const root=fixture(),text='## D-001 · unicode\n😀𠮷🧑‍💻';save(root,decisions,text);let cursor,result='';
  do{const p=readFact(root,decisions+'#D-001',{limit:1,cursor});assert.equal(Array.from(p.text).length,1);assert.equal(p.text.isWellFormed(),true);result+=p.text;cursor=p.nextCursor;}while(cursor);
  assert.equal(result,text);
});
test('a fence with trailing content does not unmask a fake current block',()=>{
  const root=fixture();save(root,tasks+'T-0001-a.md','# task\n```md\n```still example\n'+task()+'\n```');
  assert.equal(checkHandoff(root).ok,false);assert.throws(()=>taskPacket(root,'T-0001'),/current handoff/);
});
test('dependency aliases of the same exact source section read once',()=>{
  const root=fixture();save(root,decisions,'## D-001 · exact\nnecessary fact');save(root,tasks+'T-0001-a.md',task('2026-10-20',[decisions+'#D-001',decisions+'#D-001 · exact']));
  const p=taskPacket(root,'T-0001');assert.equal(p.sources.length,2);assert.equal(p.edges.length,2);
  assert.equal(p.edges[0].sourceRef,p.edges[1].sourceRef);for(const e of p.edges)assert.ok(p.sources.some(s=>s.ref===e.sourceRef));
});
test('midnight rollover timestamps and duplicate dependency headers fail explicitly',()=>{
  const root=fixture(),file=tasks+'T-0001-a.md';save(root,file,task().replace('09:10:00','24:00:00'));assert.equal(recentFacts(root,clock).issues.length,1);
  save(root,file,task().replace('depends: []','depends: []\ndepends: []'));assert.equal(checkHandoff(root).ok,false);
});
test('a later timestamp on the same calendar day cannot masquerade as an existing update',()=>{
  const root=fixture();save(root,tasks+'T-0001-future.md',task().replace('09:10:00','20:10:00'));
  const r=recentFacts(root,clock);assert.equal(r.day,null);assert.equal(r.issues.length,1);
});
test('legacy tasks missing a current block are reported as a structural issue in the opening index',()=>{
  const root=fixture();save(root,tasks+'T-0001-legacy.md','# legacy\nupdated: 2026-10-20T09:10:00+08:00');
  const r=recentFacts(root,clock);assert.equal(r.day,null);assert.match(r.issues[0].error,/missing current/);
});

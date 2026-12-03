import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync,constants} from 'node:zlib';
import {decodeFrames} from '../tools/runtime/dsh-codec.mjs';
import {initialize,discover,drain} from '../tools/runtime/scheduler.mjs';
import {config,hash,json,readJson} from '../tools/runtime/storage.mjs';
import {readSource} from '../tools/runtime/source.mjs';
import {syncFilm} from '../tools/runtime/film-sync.mjs';
import {recover,published,commit} from '../tools/runtime/transaction.mjs';
import {latest,SOURCE,INDEX} from '../tools/runtime/session-index.mjs';
import {applyAdapter,loadPersonaRules} from '../tools/runtime/dsh-adapter.mjs';
import {defaultRelation} from '../tools/relation.mjs';
import {projectKey} from '../tools/film-connect.mjs';
import {contextDigest,transportContext} from '../tools/runtime/context-transport.mjs';
import {capture} from '../tools/runtime/source.mjs';
import {contextReport} from '../tools/runtime/context-inspection.mjs';
import {publicationReport,renderPublicationReport} from '../tools/runtime/publication-audit.mjs';
import {recordOp} from '../tools/runtime/oplog.mjs';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const save=(f,v)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof v==='string'?v:json(v));};
const id=n=>'session-'+String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'persona-wiring-'));
  for(const [p,v]of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'MEMORY_MARKER','_状态/适应层.md':'ADAPT_MARKER','_状态/关系.json':defaultRelation(),'库/PROTOCOL.md':'PROTOCOL_BODY','库/表达纪律.md':'DISCIPLINE_BODY',[SOURCE]:'','_状态/STATUS.md':'FACTS_MARKER'}))save(path.join(root,p),v);
  initialize(root,{personaPresets:['gentle'],sessionsRoot:path.join(root,'sessions')});return root;
}
function source(root,n,rows=[],extra={}){
  const h={type:'session',version:4,id:id(n),cwd:root,agentPreset:'gentle',createdAt:Date.now()+1000,...extra};
  const file=path.join(config(root).sessionsRoot,projectKey(root),h.id,'session.v4.jsonl.zstd');
  const write=events=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from([h,...events].map(JSON.stringify).join('\n')+'\n')));};
  write(rows);return {file,h,write};
}
const turn=(seq=0)=>[{type:'user/message',seq,time:Date.now()+2000+seq,data:{source:{kind:'user'},content:[{type:'text',text:'一起核对了合成事实'}]}},{type:'turn/end',seq:seq+1,time:Date.now()+2001+seq,data:{reason:{kind:'completed'}}}];
const bytes=(root,p)=>fs.readFileSync(path.join(root,p));
const rows=root=>bytes(root,SOURCE).toString().trim().split('\n').filter(Boolean).map(JSON.parse);
const state=root=>bytes(root,'_状态/运行时/state.json');
const noOp={schema:1,review:'synthetic technical review',events:[],patterns:[],observations:[],relation:{delta:0,why:'no relationship delta',citations:[]}};

const pubId=root=>readJson(path.join(root,'_状态/运行时/current.json')).id;
const commitFile=(root,id)=>path.join(root,'_状态/运行时/commits',id+'.json');
const receiptFile=(root,id)=>path.join(root,'_状态/运行时/oplog',id+'.json');
// Recreate the historical full-plan format only in a synthetic library.
function historicFilm(root,row,key){
  const before=bytes(root,SOURCE),after=Buffer.concat([before,Buffer.from(JSON.stringify(row)+'\n')]);
  const parent=pubId(root),old=getBundle(parent);
  function getBundle(id){return readJson(path.join(root,'_状态/运行时/published',id+'.json'));}
  const afterHash=hash(after),id=hash(key),meta=old.view?{mode:'inherit',parent}:{mode:'none',reason:'legacy empty view',parent};
  const p={schema:1,id,key,inputHash:hash(json([[SOURCE,afterHash]])),at:new Date().toISOString(),status:'DONE',
    changes:[{path:SOURCE,beforeHash:hash(before),afterHash,after:after.toString('base64')}],context:old.files,rules:old.rules,view:old.view,viewMeta:meta};
  const bundle={...old,commitId:id,viewMeta:meta},bid=hash(json(bundle));
  fs.writeFileSync(path.join(root,SOURCE),after);save(commitFile(root,id),p);recordOp(root,p);
  save(path.join(root,'_状态/运行时/published',bid+'.json'),bundle);save(path.join(root,'_状态/运行时/current.json'),{schema:1,id:bid});
  return id;
}
const treeHashes=root=>Object.fromEntries(fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>{const f=path.join(e.parentPath,e.name);return [path.relative(root,f),hash(fs.readFileSync(f))];}));

test('PA1 publication distinguishes source events, file metadata and unchanged scans without writing',()=>{
  const root=fixture(),s=source(root,401,turn()),start=pubId(root);discover(root);
  for(let n=0;n<5;n++)discover(root);assert.equal(pubId(root),start);
  const stat=fs.statSync(s.file);fs.utimesSync(s.file,stat.atime,new Date(stat.mtimeMs+5000));discover(root);
  assert.equal(pubId(root),start);
  const history=fixture(),[first,updated]=rows(root);
  historicFilm(history,first,'film-sync:historical-first');
  let r=publicationReport(history,{limit:1});assert.equal(r.entries[0].transaction.film.kind,'first-capture');assert.equal(r.entries[0].kind,'same-context-with-effects');
  historicFilm(history,updated,'film-sync:historical-update');
  r=publicationReport(history,{limit:1});assert.equal(r.entries[0].transaction.film.kind,'file-metadata-only');assert.equal(r.entries[0].comparison.filesEqual,true);
  const before=treeHashes(history),a=publicationReport(history,{limit:2});assert.equal(a.status,'attributed');assert.deepEqual(treeHashes(history),before);
  assert.equal(a.entries.length,2);assert.ok(a.nextBundleId);assert.match(renderPublicationReport(a),/不能按 parent 变化认定空转/);
});
test('PA2 appended source events can leave the persona body unchanged',()=>{
  const root=fixture(),first=turn(),s=source(root,402,first),start=pubId(root);discover(root);s.write([...first,...turn(2)]);discover(root);
  assert.equal(pubId(root),start);
  const history=fixture();for(const [i,row] of rows(root).entries())historicFilm(history,row,'film-sync:historical-events-'+i);
  const r=publicationReport(history,{limit:1});assert.deepEqual(r.issues,[]);assert.equal(r.entries[0].transaction.film.kind,'recorded-source-change');
  assert.equal(r.entries[0].kind,'same-context-with-effects');assert.equal(r.entries[0].transaction.family,'film-sync');
});
test('PA3 real context differences and zero-effect candidates are separate; neither proves a loop',()=>{
  const root=fixture();commit(root,{key:'audit-context',changes:{'_状态/适应层.md':'changed synthetic context'}});
  assert.equal(publicationReport(root,{limit:1}).entries[0].kind,'context-or-view-change');
  commit(root,{key:'audit-empty',changes:{}});const r=publicationReport(root,{limit:1});
  assert.equal(r.entries[0].kind,'no-effect-publication-candidate');assert.match(r.entries[0].note,/单条记录不能证明循环/);assert.equal(r.status,'attributed');
});
test('PA4 exact repeated manifest rows are only candidates and expose no dialogue text',()=>{
  const root=fixture();source(root,404,turn());discover(root);const row=rows(root)[0];row.ingestedAt=new Date(Date.now()+1000).toISOString();
  historicFilm(root,row,'audit-duplicate-row');
  const r=publicationReport(root,{limit:1});assert.equal(r.entries[0].transaction.film.kind,'duplicate-record-candidate');assert.equal(r.entries[0].kind,'same-context-with-effects');
  assert.equal(JSON.stringify(r).includes('一起核对了合成事实'),false);
});
test('PA5 an archived plan retains receipt evidence but cannot establish detailed film attribution',()=>{
  const root=fixture();source(root,405,turn());discover(root);historicFilm(root,rows(root)[0],'film-sync:historical-archive');const id=published(root).commitId;
  fs.renameSync(commitFile(root,id),commitFile(root,id)+'.archived');const r=publicationReport(root,{limit:1});
  assert.equal(r.entries[0].transaction.level,'receipt-only');assert.equal(r.entries[0].transaction.film,null);assert.equal(r.status,'pending');assert.match(r.conclusion,/瘦收据/);
});
test('PA6 missing or unfinished transaction evidence stays unresolved',()=>{
  for(const mode of ['missing','unfinished']){
    const root=fixture();commit(root,{key:'audit-unresolved',changes:{}});const id=published(root).commitId;
    fs.renameSync(receiptFile(root,id),receiptFile(root,id)+'.saved');
    if(mode==='missing')fs.renameSync(commitFile(root,id),commitFile(root,id)+'.saved');
    else{const p=readJson(commitFile(root,id));p.status='PREPARED';save(commitFile(root,id),p);}
    const r=publicationReport(root,{limit:1});assert.equal(r.entries[0].kind,'transaction-unresolved');assert.equal(r.status,'pending');assert.match(r.entries[0].note,/无法判断/);
  }
});
test('PA7 corrupt parent bytes and foreign receipts never fall back to healthy evidence',()=>{
  for(const mode of ['parent','receipt']){
    const root=fixture();commit(root,{key:'audit-bad-evidence',changes:{}});const b=published(root);
    if(mode==='parent')fs.appendFileSync(path.join(root,'_状态/运行时/published',b.viewMeta.parent+'.json'),' ');
    else{const rec=readJson(receiptFile(root,b.commitId));rec.libraryId='different-library';save(receiptFile(root,b.commitId),rec);}
    const before=treeHashes(root),r=publicationReport(root,{limit:1});assert.equal(r.status,'warning');assert.equal(r.issues.length,1);assert.equal(r.entries.length,0);assert.deepEqual(treeHashes(root),before);
  }
});
test('PA8 a plan with altered post-image or payload cannot explain a publication',()=>{
  for(const mode of ['post-image','context']){
    const root=fixture();commit(root,{key:'audit-plan',changes:{'_状态/适应层.md':'synthetic change'}});const id=published(root).commitId,p=readJson(commitFile(root,id));
    if(mode==='post-image')p.changes[0].after=Buffer.from('not the original').toString('base64');else p.context['_状态/适应层.md']='mismatch';save(commitFile(root,id),p);
    const r=publicationReport(root,{limit:1});assert.equal(r.status,'warning');assert.match(r.issues[0].error,/post-image hash mismatch|payload disagree/);
  }
});
test('PA9 missing prefix and malformed evidence report uncertainty without leaking source excerpts',()=>{
  const root=fixture();source(root,409,turn());discover(root);historicFilm(root,rows(root)[0],'film-sync:historical-bad-prefix');const id=published(root).commitId,p=readJson(commitFile(root,id));
  p.changes.find(c=>c.path===SOURCE).beforeHash='f'.repeat(64);save(commitFile(root,id),p);
  assert.match(publicationReport(root,{limit:1}).issues[0].error,/not a prefix/);
  save(receiptFile(root,id),'private original dialogue invalid JSON');const r=publicationReport(root,{limit:1});assert.match(r.issues[0].error,/invalid JSON evidence/);assert.equal(JSON.stringify(r).includes('private original'),false);
});
test('PA10 pagination, explicit bundle selection and bounds do not guess timeline order',()=>{
  const root=fixture();for(let n=0;n<4;n++)commit(root,{key:'audit-page-'+n,changes:{}});
  const a=publicationReport(root,{limit:2}),b=publicationReport(root,{bundleId:a.nextBundleId,limit:2});
  assert.equal(a.entries.length,2);assert.equal(b.entries.length,2);assert.equal(a.entries[1].comparison.parentId,b.entries[0].id);
  for(const limit of [0,21,1.5,'bad'])assert.throws(()=>publicationReport(root,{limit}),/limit/);
  assert.throws(()=>publicationReport(root,{bundleId:'../bad'}),/full bundle hash/);
});
test('PA11 doctor exposes bounded attribution and remains read-only',()=>{
  const root=fixture();commit(root,{key:'audit-doctor',changes:{}});const before=treeHashes(root),d=doctor(root);
  const c=d.checks.find(x=>x.id==='publication-activity');assert.ok(c);assert.equal(c.status,'notice');assert.equal(c.evidence.entries.length,1);assert.deepEqual(treeHashes(root),before);
});
test('PA12 concurrent pointer movement is pending rather than an attributed stable report',()=>{
  const root=fixture();commit(root,{key:'audit-race',changes:{}});const b=published(root),original=fs.readFileSync;let moved=false;
  try{
    fs.readFileSync=function(f,...args){const data=original.call(this,f,...args);if(!moved&&String(f)===commitFile(root,b.commitId)){moved=true;save(path.join(root,'_状态/运行时/current.json'),{id:b.viewMeta.parent});}return data;};
    const r=publicationReport(root,{limit:1});assert.equal(moved,true);assert.equal(r.snapshot,'changed');assert.equal(r.status,'pending');
  }finally{fs.readFileSync=original;}
});
test('PA13 CLI JSON/text entrypoints operate on a synthetic copied library and reject bad flags',()=>{
  const root=fixture();commit(root,{key:'audit-cli',changes:{}});
  fs.cpSync(fileURLToPath(new URL('../tools/',import.meta.url)),path.join(root,'_状态/tools'),{recursive:true});
  const cli=path.join(root,'_状态/tools/persona-runtime.mjs'),before=treeHashes(root);
  for(const flags of [[],['--text']]){const p=spawnSync(process.execPath,[cli,'publication','--limit','1',...flags],{encoding:'utf8'});assert.equal(p.status,0,p.stderr);if(flags.length)assert.match(p.stdout,/重复发布候选/);else assert.equal(JSON.parse(p.stdout).entries.length,1);}
  const invalid=spawnSync(process.execPath,[cli,'publication','--unexpected'],{encoding:'utf8'});assert.equal(invalid.status,1);assert.deepEqual(treeHashes(root),before);
});
test('PA14 changed non-file metadata with identical source hash is unresolved rather than a file timestamp explanation',()=>{
  const root=fixture();source(root,414,turn());discover(root);const row=rows(root)[0];row.valid=false;
  historicFilm(root,row,'audit-inconsistent-metadata');
  const r=publicationReport(root,{limit:1});assert.equal(r.entries[0].transaction.film.kind,'record-metadata-unresolved');assert.equal(r.status,'pending');
});

test('context identity ignores receipt-only commit changes but retains policy, facts, memory and trial changes',()=>{
  const message={content:[{type:'text',text:'version '+ 'a'.repeat(64)+'\n完整人格/记忆/关系/协议'}],source:{kind:'persona-runtime',commitId:'a'.repeat(64),trials:[{key:'rule',version:1}],personaRules:{protocolHash:'policy-v1'}}};
  const newer=structuredClone(message);newer.source.commitId='b'.repeat(64);newer.content[0].text=newer.content[0].text.replaceAll('a'.repeat(64),'b'.repeat(64));
  assert.equal(contextDigest(newer),contextDigest(message));
  for(const edit of [m=>m.content[0].text+='\nnew memory',m=>m.source.trials[0].version++,m=>m.source.personaRules.protocolHash='policy-v2']){
    const changed=structuredClone(newer);edit(changed);assert.notEqual(contextDigest(changed),contextDigest(message));
  }
});

test('tiny unchanged-view receipts stay out of human evidence and retain trial delivery provenance',()=>{
  const root=fixture(),time=Date.now()+3000;
  const events=[{type:'user/message',seq:0,time,data:{source:{kind:'user'},content:[{type:'text',text:'合成的新任务'}]}},
    {type:'user/message',seq:1,time:time+1,data:{source:{kind:'persona-runtime-view',commitId:'a'.repeat(64),trials:[{key:'rule',version:1}]},content:[{type:'text',text:'[沿用当前完整人格快照]'}]}},
    {type:'assistant/message',seq:2,time:time+2,data:{message:{content:[{type:'text',text:'合成的实际答复'}]}}},
    {type:'turn/end',seq:3,time:time+3,data:{reason:{kind:'completed'}}}];
  const s=source(root,91,events),batch=capture(readSource(s.file,config(root)),config(root),null);
  assert.equal(batch.humanCount,1);assert.equal(batch.messages.length,2);assert.equal(batch.views.length,1);assert.equal(batch.views[0].seq,1);assert.equal(batch.views[0].trials[0].key,'rule');
});

test('old persona surface entries alone are retired; user and tool records remain identical',()=>{
  const message=()=>({role:'user',content:[{type:'text',text:'complete memory and policy'}],source:{kind:'persona-runtime',commitId:'a'.repeat(64),trials:[]}});
  const events=[{seq:0,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'真实原话不可改'}]}},
    {seq:1,type:'user/message',data:message()},{seq:2,type:'tool/result',data:{message:{content:'original tool output'}}},{seq:3,type:'user/message',data:message()}];
  const original=json(events),nodes=[0,1,2,3],session={surface:{nodes},eventAt:seq=>events[seq],deriveEventMessage:e=>e.data,
    append(type,data,options){const seq=events.length;events.push({seq,type,data,...options});const i=nodes.indexOf(options.surfaceOp.startSeq);assert.ok(i>=0);nodes[i]=seq;}};
  const result=transportContext(session,message(),{createUserMessage:m=>m});assert.equal(result.retired,1);assert.equal(result.messages.length,0);
  assert.equal(json(events.slice(0,4)),original);assert.equal(nodes.includes(0),true);assert.equal(nodes.includes(2),true);assert.equal(nodes.includes(3),true);
});

test('discover automatically appends film, catches up the index, and is idempotent without moving business cursors',()=>{
  const root=fixture(),initial=turn(),s=source(root,1,initial),raw=fs.readFileSync(s.file),beforeState=state(root),before=published(root),cache=new Map();
  const first=discover(root,{scanCache:cache});assert.deepEqual(first.issues,[]);assert.equal(first.film.appended,1);
  const manifest=bytes(root,SOURCE),index=readJson(path.join(root,INDEX));assert.equal(index.sessions[0].adopted.eventCount,3);assert.equal(index.source.prefix.bytes,manifest.length);
  assert.deepEqual(state(root),beforeState);assert.deepEqual(published(root).files,before.files);assert.deepEqual(fs.readFileSync(s.file),raw);
  assert.equal(discover(root,{scanCache:cache}).scanned,0);assert.equal(discover(root).film.appended,0);assert.deepEqual(bytes(root,SOURCE),manifest);
  s.write([...initial,...turn(2)]);assert.equal(discover(root).film.appended,1);assert.equal(rows(root).length,2);assert.deepEqual(bytes(root,SOURCE).subarray(0,manifest.length),manifest);
  assert.equal(latest(root).sessions[0].adopted.eventCount,5);assert.deepEqual(state(root),beforeState);
});
test('header-only sessions can enter film; foreign, auxiliary and unregistered sources remain excluded',()=>{
  const root=fixture();source(root,2);source(root,3,turn(),{agentPreset:'other'});source(root,4,turn(),{parentSession:id(2)});source(root,5,turn(),{cwd:os.tmpdir()});
  const r=discover(root);assert.equal(r.film.appended,1);assert.deepEqual(rows(root).map(r=>r.id),[id(2)]);
});
test('flush failures and incomplete compressed tails do not enter film or block healthy sources',()=>{
  const root=fixture(),s=source(root,7,turn()),bad=source(root,8,turn());source(root,6,turn());
  fs.appendFileSync(bad.file,Buffer.from([0x28,0xb5]));
  const r=discover(root,{excludedSessionIds:new Set([s.h.id])});assert.equal(r.film.appended,1);assert.ok(r.issues.some(i=>i.code==='FLUSH'));assert.ok(r.issues.some(i=>i.code==='RETRY'));assert.deepEqual(rows(root).map(r=>r.id),[id(6)]);
});
test('processed and queued prefixes cannot be silently replaced while advancing film',async()=>{
  const root=fixture(),s=source(root,9,turn());discover(root);
  await drain(root,{author:'synthetic-test/current',generate:async()=>noOp,review:async()=>({accept:true,reason:'synthetic independent review'})});
  const manifest=bytes(root,SOURCE),beforeState=state(root),changed=turn();changed[0].data.content[0].text='篡改旧原话';s.write(changed);
  const r=discover(root);assert.equal(r.film.appended,0);assert.ok(r.issues.some(i=>/prefix changed/.test(i.reason)));assert.deepEqual(bytes(root,SOURCE),manifest);assert.deepEqual(state(root),beforeState);
});
test('film refuses path conflicts, shrinking logs and partial manifests without rewriting old records',()=>{
  const root=fixture(),s=source(root,10,turn());discover(root);const manifest=bytes(root,SOURCE),read=()=>readSource(s.file,config(root));
  const moved=read();moved.file=path.join(root,'elsewhere',path.basename(s.file));assert.equal(syncFilm(root,[moved]).issues[0].code,'FILM_PATH_CONFLICT');
  s.write([]);assert.equal(syncFilm(root,[read()]).issues[0].code,'FILM_REGRESSION');assert.deepEqual(bytes(root,SOURCE),manifest);
  fs.appendFileSync(path.join(root,SOURCE),'partial');assert.equal(syncFilm(root,[read()]).issues[0].code,'FILM_PARTIAL');assert.deepEqual(bytes(root,SOURCE),Buffer.concat([manifest,Buffer.from('partial')]));
});
test('missing manifest can initialize; missing derived metadata repairs without duplicate snapshots',()=>{
  const root=fixture(),s=source(root,11,turn());fs.unlinkSync(path.join(root,SOURCE));assert.equal(discover(root).film.appended,1);
  const manifest=bytes(root,SOURCE),cache='库/底片/events/'+s.h.id+'.jsonl';fs.unlinkSync(path.join(root,cache));
  const r=syncFilm(root,[readSource(s.file,config(root))]);assert.equal(r.appended,0);assert.equal(r.caches,1);assert.deepEqual(bytes(root,SOURCE),manifest);
});
for(const phase of ['prepared','after-write-0','before-done'])test('interrupted film transaction recovers once at '+phase,()=>{
  const root=fixture(),s=source(root,12,turn()),beforeState=state(root),read=()=>readSource(s.file,config(root));
  assert.throws(()=>syncFilm(root,[read()],{fault:p=>{if(p===phase)throw Error('synthetic interruption');}}),/synthetic interruption/);
  recover(root);const r=syncFilm(root,[read()]);assert.equal(r.appended,0);assert.equal(rows(root).length,1);assert.deepEqual(state(root),beforeState);
});
test('film failures invalidate discovery cache so repaired storage is retried without a source change',()=>{
  const root=fixture();source(root,13,turn());const cache=new Map();fs.writeFileSync(path.join(root,SOURCE),'partial');
  assert.ok(discover(root,{scanCache:cache}).issues.some(i=>i.code==='FILM_PARTIAL'));assert.equal(cache.size,0);
  fs.writeFileSync(path.join(root,SOURCE),'');assert.equal(discover(root,{scanCache:cache}).film.appended,1);
});
test('unreviewed film prefixes are protected even before any completed turn or business cursor exists',()=>{
  const root=fixture(),initial=turn().slice(0,1),s=source(root,14,initial);assert.equal(discover(root).film.appended,1);
  const before=bytes(root,SOURCE),read=()=>readSource(s.file,config(root));assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[s.h.id],undefined);
  const changed=structuredClone(initial);changed[0].data.content[0].text='改写未审过的原话';s.write(changed);
  assert.equal(syncFilm(root,[read()]).issues[0].code,'FILM_PREFIX_CHANGED');assert.deepEqual(bytes(root,SOURCE),before);
  s.write([...initial,...turn(2)]);assert.equal(discover(root).film.appended,1);assert.equal(rows(root).length,2);
});
test('legacy rows without raw hashes receive a new anchor while their original bytes remain untouched',()=>{
  const root=fixture(),s=source(root,17,turn()),seed=fixture(),old=source(seed,17,turn());discover(seed);
  const records=rows(seed);records[0].path=s.file.replace(/\\/g,'/');delete records[0].prefixHash;save(path.join(root,SOURCE),records.map(JSON.stringify).join('\n')+'\n');
  const before=bytes(root,SOURCE);assert.equal(syncFilm(root,[readSource(s.file,config(root))]).appended,1);assert.deepEqual(bytes(root,SOURCE).subarray(0,before.length),before);assert.match(rows(root).at(-1).prefixHash,/^[a-f0-9]{64}$/);
});
test('policy requirement uses published relationship, loading full discipline for lover, pending and unknown states',()=>{
  const root=fixture();for(const state of [{stage:'恋人',branch:null},{stage:'挚友',branch:'恋人'},{stage:'熟人',pending:{}},{stage:'熟人',pendingPhase:'offered'},null]){
    const r=loadPersonaRules(root,json({state}));assert.equal(r.ok,true);assert.equal(r.discipline.text,'DISCIPLINE_BODY');assert.equal(r.metadata.disciplineRequired,true);
  }
  fs.unlinkSync(path.join(root,'库/表达纪律.md'));const r=loadPersonaRules(root,json({state:{stage:'熟人'}}));assert.equal(r.ok,true);assert.equal(r.metadata.disciplineRequired,false);
});
async function harness(root){
  const hooks=new Map(),ctx={on:(n,f)=>hooks.set(n,f),agents:{list:()=>[]}};
  applyAdapter(ctx,{root,backgroundDelayMs:60000,createUserMessage:m=>m});
  return {inject:async(header={id:id(15),cwd:root,agentPreset:'gentle'})=>hooks.get('agent/pre-step')({agent:{id:header.id,session:{header}},messages:[],signal:new AbortController().signal},async()=>({kind:'continue',messages:[]})),dispose:()=>hooks.get('dispose')()};
}
test('actual daily pre-step loads complete policies and hashes, rereads edits, and excludes other personas',async()=>{
  const root=fixture(),relation=defaultRelation();relation.state.stage='挚友/恋人';relation.state.branch='恋人';commit(root,{key:'synthetic-lover',changes:{'_状态/关系.json':json(relation)}});
  const h=await harness(root);try{
    const first=(await h.inject()).messages.at(-1);assert.match(first.content[0].text,/PROTOCOL_BODY/);assert.match(first.content[0].text,/DISCIPLINE_BODY/);assert.match(first.content[0].text,/MEMORY_MARKER/);
    assert.equal(first.source.personaRules.protocolHash,hash('PROTOCOL_BODY'));assert.equal(first.source.personaRules.disciplineHash,hash('DISCIPLINE_BODY'));
    const observed=contextReport(root,{sessionId:id(15)}).assemblies[0];assert.equal(observed.status,'recorded-current-host');assert.equal(observed.assembled.hash,hash(first.content[0].text));assert.equal(observed.policy.mode,'loaded');
    save(path.join(root,'库/PROTOCOL.md'),'PROTOCOL_UPDATED');assert.match((await h.inject()).messages.at(-1).content[0].text,/PROTOCOL_UPDATED/);
    assert.equal((await h.inject({id:id(16),cwd:root,agentPreset:'other'})).messages.length,0);
  }finally{await h.dispose();}
});
for(const missing of ['库/PROTOCOL.md','库/表达纪律.md'])test('missing required '+missing+' makes actual injection facts-only without stale memory, relationship or trials',async()=>{
  const root=fixture(),relation=defaultRelation();relation.state.stage='恋人';relation.state.branch='恋人';commit(root,{key:'synthetic-lover',changes:{'_状态/关系.json':json(relation)}});fs.unlinkSync(path.join(root,missing));
  const h=await harness(root);try{
    const m=(await h.inject()).messages.at(-1);assert.match(m.content[0].text,/陌生人／事实模式/);assert.ok(m.content[0].text.includes(path.join(root,'_状态/STATUS.md')));assert.doesNotMatch(m.content[0].text,/MEMORY_MARKER|ADAPT_MARKER|"affection"/);assert.deepEqual(m.source.trials,[]);assert.equal(m.source.personaRules.mode,'stranger');assert.equal(readJson(path.join(root,'_状态/运行时/adapter-error.json')).code,'PROTOCOL_UNAVAILABLE');
    const observed=contextReport(root,{sessionId:id(15)}).assemblies[0];assert.equal(observed.policy.mode,'stranger');assert.equal(observed.trialCount,0);assert.equal(observed.assembled.hash,hash(m.content[0].text));
  }finally{await h.dispose();}
});
test('an unavailable assembly diagnostic cannot prevent a valid foreground persona context',async()=>{
  const root=fixture();save(path.join(root,'_状态/运行时/context-assemblies'),'synthetic occupied path');
  const h=await harness(root);try{
    const m=(await h.inject()).messages.at(-1);assert.match(m.content[0].text,/MEMORY_MARKER/);assert.equal(m.source.personaRules.mode,'loaded');
    assert.equal(readJson(path.join(root,'_状态/运行时/adapter-error.json')).code,'CONTEXT_OBSERVATION');
  }finally{await h.dispose();}
});

test('codec requires exact frame boundaries, including partial magic tails and magic bytes inside raw blocks',()=>{
  for(const size of [0,20,400,80000,200000]){
    const payload=Buffer.alloc(size,65),frame=zstdCompressSync(payload,{params:{[constants.ZSTD_c_checksumFlag]:1}});
    assert.deepEqual(Buffer.from(decodeFrames(frame).text),payload);assert.equal(decodeFrames(Buffer.concat([frame,frame])).frames,2);
    for(const tail of [Buffer.from([40]),Buffer.from([40,181]),Buffer.from([40,181,47]),Buffer.from('garbage'),frame.subarray(0,-1)])assert.equal(decodeFrames(Buffer.concat([frame,tail])).complete,false);
  }
  // Single-segment raw block with magic bytes as data, not a new frame.
  const raw=Buffer.from([40,181,47,253,32,4,33,0,0,40,181,47,253]);assert.equal(decodeFrames(raw).complete,true);assert.equal(decodeFrames(raw).frames,1);
});

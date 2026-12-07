import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {CODE_FILES} from '../tools/runtime/code-manifest.mjs';
import {buildRelease} from '../tools/runtime/deployment.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {config,hash,json} from '../tools/runtime/storage.mjs';
import {defaultRelation} from '../tools/relation.mjs';
import {zstdCompressSync} from 'node:zlib';
import {projectKey} from '../tools/film-connect.mjs';
import {sourceOpen,sourceRefs,sourceSearch,sourceSessionId,sourceRecoveryHint} from '../tools/runtime/source-access.mjs';
import {decodeFrames} from '../tools/runtime/dsh-codec.mjs';
import {createBudgetObservation,budgetReport} from '../tools/runtime/budget-observation.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {observeUsage,usageReport} from '../tools/runtime/usage-ledger.mjs';
import {patchWidgetSource} from '../../平台适配/DSH/install-usage-accounting.mjs';
import {modelInput as maintenanceInput} from '../tools/runtime/prompts.mjs';
import {status} from '../tools/runtime/scheduler.mjs';
import {commit,published} from '../tools/runtime/transaction.mjs';
import {createAssemblyObserver,contextReport,renderContextReport} from '../tools/runtime/context-inspection.mjs';
import {transportContext} from '../tools/runtime/context-transport.mjs';

test('stream ledger records final cumulative usage once, preserves unknown usage and counts reasoning only inside output',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'usage-ledger-')),emitted=[];
  const chunks=[{type:'usage',usage:{inputTokens:10,cacheReadTokens:20,outputTokens:1}},{type:'usage',usage:{inputTokens:10,cacheReadTokens:20,outputTokens:4,reasoningTokens:3,totalTokens:34}},{type:'finish',reason:{kind:'stop'}}];
  async function* stream(){yield* chunks;}
  const actual=[];for await(const c of observeUsage(stream(),{root,provider:'deepseek-official',model:'deepseek-flash',kind:'generation',emit:r=>emitted.push(r)}))actual.push(c);
  assert.deepEqual(actual,chunks);assert.equal(emitted.length,1);assert.equal(emitted[0].usage.outputTokens,4);
  for await(const c of observeUsage((async function*(){yield {type:'finish',reason:{kind:'error'}};})(),{root,provider:'deepseek-official',model:'deepseek-flash',kind:'compaction',emit:r=>emitted.push(r)})){}
  const report=usageReport(root);assert.equal(report.records,2);assert.equal(report.unknownUsage,1);assert.equal(Object.values(report.byKind)[0].usage.totalTokens,34);assert.equal(emitted.length,1);
  assert.doesNotMatch(JSON.stringify(report),/prompt|secret-value/);
});

test('a failed stream keeps reported usage, propagates the failure and never invents missing tokens',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'usage-failure-'));
  async function* bad(){yield {type:'usage',usage:{inputTokens:17,outputTokens:2,cacheReadTokens:0}};throw Error('synthetic failure');}
  await assert.rejects(async()=>{for await(const c of observeUsage(bad(),{root,provider:'deepseek-official',model:'deepseek-flash',kind:'review'})){}},/synthetic failure/);
  const report=usageReport(root);assert.equal(report.records,1);assert.equal(report.unknownUsage,0);assert.equal(Object.values(report.byKind)[0].usage.inputTokens,17);
});

test('widget counts auxiliary calls once without double-counting conversation events or changing old entries',()=>{
  const source='const value={\n        tokens: Math.round(Number(ev.tokens) || 0),\n};\n    // 会话销毁时清理残留聚合，避免内存泄漏';
  const patched=patchWidgetSource(source),start=patched.indexOf('// persona-runtime auxiliary usage accounting v1'),end=patched.indexOf('    // 会话销毁时');
  let listener;const ledger={events:[{model:'old',cost:7,tokens:123}]},old=json(ledger.events[0]);
  new Function('ctx','disposers','readUsageLedger','priceFor','isPeakTime','appendUsageEvent',patched.slice(start,end))(
    {on:(name,f)=>{assert.equal(name,'persona-runtime/usage');listener=f;}},[],()=>ledger,()=>({miss:[1,2],hit:[.02,.04],out:[4,8]}),()=>false,e=>ledger.events.push(e));
  const r={schema:1,id:'unique',provider:'deepseek-official',model:'deepseek-flash',kind:'generation',startedAt:1,finishedAt:2,usage:{inputTokens:1000000,cacheReadTokens:1000000,outputTokens:1000000,reasoningTokens:500000}};
  listener(r);listener(r);listener({...r,id:'conversation',kind:'conversation'});listener({...r,id:'unknown-provider',provider:'other'});
  assert.equal(ledger.events.length,2);assert.equal(ledger.events[1].cost,5.02);assert.equal(ledger.events[1].tokens,3000000);assert.equal(json(ledger.events[0]),old);
  assert.equal(patchWidgetSource(patched),patched);
});

test('maintenance semantic projection retains old text/citations/trials and full current evidence while removing transport bookkeeping',()=>{
  const entry={id:'old',text:'旧记忆正文和当时态度',direction:'亮',incidentId:'g',citations:[{seq:4,quote:'旧原话'}],sourceRange:{prefixHash:'x'.repeat(10000)},author:'historical-author',attitudeVersion:2,revisionOf:'v1'};
  const snapshot={entries:[entry],relation:null,state:{relationEffects:{}},reflections:{schema:1,events:{old:{id:'old',groupId:'g',sessionId:'old-session',batchId:'old-batch',citations:[{seq:4,quote:'旧原话'}]}},patterns:{trial:{key:'trial',status:'candidate',version:1}}}};
  const batch={messages:[{seq:50,role:'user',time:1,text:'本批真人完整原话'}],views:[]},before=json(snapshot);
  const input=JSON.parse(maintenanceInput({batch,snapshot,persona:'当前人格',historyRequest:{scope:'memory',query:'旧原话',reason:'核对旧态度',userSeqs:[50]},revision:{previousDraft:{patterns:[{key:'trial'}]}}}));
  assert.equal(input.existingMemories[0].text,entry.text);assert.deepEqual(input.existingMemories[0].citations,entry.citations);assert.equal(input.existingMemories[0].attitudeVersion,2);assert.equal(input.existingMemories[0].sourceRange,undefined);
  assert.deepEqual(input.evidence,batch);assert.equal(input.reflections.patterns.trial.status,'candidate');assert.equal(input.reflections.patterns.trial.version,1);assert.equal(input.reflections.patterns.trial.historyProjection.independentSupport,0);assert.deepEqual(input.reflections.events.old.citations,[{seq:4}]);assert.equal(input.existingMemories[0].citations[0].quote,snapshot.reflections.events.old.citations[0].quote);assert.equal(json(snapshot),before);
  assert.ok(JSON.stringify(input).indexOf('existingMemories')<JSON.stringify(input).indexOf('evidence'));
});
import {projectRelation,relationHistory,RELATION_CHARS} from '../tools/runtime/relation-view.mjs';
import {modelInput} from '../tools/runtime/prompts.mjs';
import {maintenanceRoute,verifyMaintenanceRoute,STRICT_MAINTENANCE_JSON} from '../tools/runtime/maintenance-policy.mjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const save=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==='string'?value:json(value));};
function fixture({deploy=true}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'persona-observe-'));
  for(const [rel,value] of Object.entries({'库/PROTOCOL.md':'synthetic protocol','库/表达纪律.md':'synthetic discipline','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','库/底片/会话清单.jsonl':'','_状态/适应层.md':'# 适应层\n','_状态/关系.json':defaultRelation()}))save(path.join(root,rel),value);
  fs.mkdirSync(path.join(root,'sessions'));
  initialize(root,{personaPresets:['gentle'],sessionsRoot:path.join(root,'sessions')});
  if(deploy){
    for(const rel of CODE_FILES){const to=path.join(root,'_状态/tools',rel);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(path.join(ROOT,'_状态/tools',rel),to);}
    const release=buildRelease(root,path.join(root,'profile/node_modules/dsh-persona-runtime'));
    save(path.join(root,'_状态/运行时/adapter-loaded.json'),{at:new Date().toISOString(),pid:123,root,libraryId:config(root).libraryId,instanceId:'synthetic-mount',moduleUrl:release.moduleUrl});
  }
  return root;
}
function tree(root){
  const result={};
  function walk(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())walk(p);else result[path.relative(root,p)]={sha:hash(fs.readFileSync(p)),mtime:fs.statSync(p).mtimeMs};}}
  walk(root);return result;
}
const inspect=(root,options={})=>doctor(root,{pidAlive:()=>true,...options});
const check=(report,id)=>report.checks.find(c=>c.id===id);
const SID='session-11111111-1111-4111-8111-111111111111';
function rawFixture(){
  const root=fixture({deploy:false}),c=config(root),header={type:'session',version:4,id:SID,cwd:root,agentPreset:'gentle',origin:'main'};
  const events=[header,{type:'user/message',seq:0,data:{source:{kind:'user'},content:[{type:'text',text:'中文😀原话\n"引号"'.repeat(20)}]}},{type:'assistant/message',seq:1,data:{message:{content:[{type:'text',text:'答复'}]}}},{type:'turn/end',seq:2,data:{}},{type:'compaction/summary',seq:3,data:{summary:[{type:'text',text:'派生摘要'}],shadowedRange:{start:0,end:2},shadowedSeqs:[0,1,2]}}];
  const file=path.join(c.sessionsRoot,projectKey(root),SID,'session.v4.jsonl.zstd');
  // Compressed buffers are written directly, without JSON serialization.
  const flush=()=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from(events.map(e=>JSON.stringify(e)).join('\n')+'\n')));};
  flush();return {root,c,events,file,flush};
}
test('doctor leaves a disabled library untouched and reports unknown readiness',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'persona-disabled-')),before=tree(root),r=inspect(root);
  assert.equal(r.overall,'pending');assert.equal(r.ok,false);assert.deepEqual(tree(root),before);
});
test('doctor verifies installed bytes and watermarks without writing or claiming behavior success',()=>{
  const root=fixture(),before=tree(root),r=inspect(root,{deep:true});
  assert.equal(r.counts.error,0,JSON.stringify(r.checks));assert.equal(check(r,'deployment').status,'ok');assert.equal(check(r,'watermarks').status,'ok');
  assert.equal(check(r,'behavior').status,'pending');assert.equal(r.ok,false);assert.deepEqual(tree(root),before);
});
test('doctor distinguishes a paused support/observation collision and preserves all job evidence',()=>{
  const root=fixture(),id='ev-'+'a'.repeat(64),dir=path.join(root,'_状态/运行时/jobs',id);
  save(path.join(dir,'evidence.json'),{id,libraryId:config(root).libraryId,sessionId:'session-synthetic',fromSeq:0,throughSeq:3});
  save(path.join(dir,'status.json'),{state:'PAUSED',attempts:3,error:'holdout must be a later independent session',revision:{previousDraft:{patterns:[{key:'check-work',polarity:'support'}],observations:[{key:'check-work'}]}}});
  const before=tree(root),r=inspect(root),q=check(r,'queue');
  assert.equal(q.status,'warn');assert.deepEqual(q.evidence.details[0].supportObservationCollisions,['check-work']);assert.deepEqual(tree(root),before);
});
test('doctor reports immutable code corruption and publication corruption independently',()=>{
  const root=fixture(),loaded=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/adapter-loaded.json')));
  const moduleFile=fileURLToPath(loaded.moduleUrl);fs.appendFileSync(moduleFile,'\n// synthetic tamper\n');
  const pointer=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/current.json')));fs.appendFileSync(path.join(root,'_状态/运行时/published',pointer.id+'.json'),' ');
  const before=tree(root),r=inspect(root);assert.equal(check(r,'deployment').status,'error');assert.equal(check(r,'publication').status,'error');assert.deepEqual(tree(root),before);
});
test('doctor distinguishes missing legacy receipt bindings from contradictory existing hashes',()=>{
  const root=fixture(),id='ev-'+'c'.repeat(64),rt=path.join(root,'_状态/运行时'),draft={schema:1,review:'synthetic legacy'},draftHash=hash(json(draft));
  save(path.join(rt,'jobs',id,'evidence.json'),{id,libraryId:config(root).libraryId,sessionId:'session-legacy',fromSeq:0,throughSeq:3});
  save(path.join(rt,'jobs',id,'status.json'),{state:'DONE'});
  save(path.join(rt,'jobs',id,'accepted.json'),{draft,draftHash,prefixHash:'d'.repeat(64),evidenceHash:'e'.repeat(64),verdict:{accept:true,reason:'synthetic'}});
  const stateFile=path.join(rt,'state.json'),state=JSON.parse(fs.readFileSync(stateFile));state.receipts[id]={draftHash};save(stateFile,state);
  const before=tree(root),r=inspect(root,{deep:true});
  assert.equal(check(r,'queue').status,'ok');assert.equal(check(r,'receipt-bindings').status,'pending');assert.deepEqual(tree(root),before);
  state.receipts[id].draftHash='f'.repeat(64);save(stateFile,state);assert.equal(check(inspect(root,{deep:true}),'queue').status,'error');
});
test('doctor does not recover PREPARED plans and does not turn coverage notices into crashes',()=>{
  const root=fixture();save(path.join(root,'_状态/运行时/commits','b'.repeat(64)+'.json'),{status:'PREPARED',id:'b'.repeat(64),key:'synthetic-plan'});
  save(path.join(root,'_状态/运行时/adapter-error.json'),{at:new Date().toISOString(),code:'COVERAGE',error:'6 candidates have no representative'});
  const before=tree(root),r=inspect(root);assert.equal(check(r,'recovery').status,'warn');assert.equal(check(r,'adapter-message').status,'notice');assert.deepEqual(tree(root),before);
});
test('doctor treats an unmounted runtime as pending, and detects concurrent state changes',()=>{
  const root=fixture({deploy:false});assert.equal(check(inspect(root),'deployment').status,'pending');
  const mounted=fixture(),state=path.join(mounted,'_状态/运行时/state.json');
  const r=doctor(mounted,{pidAlive:()=>{fs.appendFileSync(state,' ');return true;}});
  assert.equal(check(r,'snapshot').status,'pending');assert.equal(check(r,'watermarks').status,'pending');assert.equal(r.ok,false);
});
test('the doctor CLI inspects a copied library without creating recovery effects',()=>{
  const root=fixture();fs.cpSync(path.join(ROOT,'_状态/tools'),path.join(root,'_状态/tools'),{recursive:true});
  const before=tree(root),run=spawnSync(process.execPath,[path.join(root,'_状态/tools/persona-runtime.mjs'),'doctor','--deep'],{encoding:'utf8',windowsHide:true});
  assert.equal(run.status,0,run.stderr);assert.equal(JSON.parse(run.stdout).mode,'read-only');assert.deepEqual(tree(root),before);
});
test('source recovery follows real summary metadata and pages exact original JSONL without writes',()=>{
  const f=rawFixture(),before=tree(f.root),reference='log:'+SID+'#summary=3',refs=sourceRefs(f.root,SID);
  assert.equal(refs.refs[0].rangeRef,'log:'+SID+'#seq=0-2');assert.equal(refs.refs[0].rawRef,reference);
  let page=sourceOpen(f.root,reference,{limit:17}),text=page.text,count=1;
  while(!page.complete){page=sourceOpen(f.root,reference,{limit:17,cursor:page.nextCursor});text+=page.text;assert.ok(++count<200);}
  assert.equal(text,f.events.slice(1,4).map(e=>JSON.stringify(e)).join('\n')+'\n');assert.equal(hash(text),page.textHash);
  assert.equal(text.includes('派生摘要'),false);assert.equal(page.kind,'original-jsonl');assert.deepEqual(tree(f.root),before);
});
test('source cursors reject changed prefixes but allow later appends beyond the pinned range',()=>{
  const f=rawFixture(),reference='log:'+SID+'#seq=0-2',first=sourceOpen(f.root,reference,{limit:40});
  f.events.push({type:'turn/end',seq:4,data:{}});f.flush();assert.doesNotThrow(()=>sourceOpen(f.root,reference,{cursor:first.nextCursor}));
  f.events[1].data.content[0].text='changed';f.flush();assert.throws(()=>sourceOpen(f.root,reference,{cursor:first.nextCursor}),/stale or foreign/);
  const other=rawFixture();assert.throws(()=>sourceOpen(other.root,reference,{cursor:first.nextCursor}),/stale or foreign/);
});
test('summary recovery includes inserted sequences outside its range and rejects a missing original',()=>{
  const f=rawFixture();f.events[4].seq=5;f.events[4].data.shadowedSeqs=[0,1,2,4];f.events.splice(4,0,{type:'user/message',seq:4,data:{source:{kind:'user'},content:[{type:'text',text:'later insertion'}]}});
  f.flush();const reference='log:'+SID+'#summary=5',page=sourceOpen(f.root,reference);
  assert.equal(page.eventCount,4);assert.ok(page.text.includes('later insertion'));assert.equal(page.compaction.shadowedRange.end,2);
  f.events.splice(2,1);f.flush();assert.throws(()=>sourceOpen(f.root,reference),/some shadowed original events are absent/);
});
test('source lookup fails closed for inherited/foreign sources, missing ranges, duplicates and unsupported metadata',()=>{
  const f=rawFixture(),r='log:'+SID+'#seq=0-2';
  assert.throws(()=>sourceOpen(f.root,'../../secret'),/expected log/);
  assert.throws(()=>sourceOpen(f.root,'log:'+SID+'#seq=0-99'),/endpoints are absent/);
  f.events[4].data.shadowedRange.end=8;f.flush();assert.equal(sourceRefs(f.root,SID).refs[0].status,'unsupported');assert.throws(()=>sourceOpen(f.root,'log:'+SID+'#summary=3'),/shadowedRange/);
  for(const header of [{origin:'subagent'},{origin:'unknown'},{isSeeded:true},{agentPreset:'other'},{cwd:path.join(f.root,'other')}]){
    Object.assign(f.events[0],{cwd:f.root,agentPreset:'gentle',origin:'main',isSeeded:false},header);f.flush();assert.throws(()=>sourceOpen(f.root,r),/verified main/);
  }
  const primary={id:'primary',workspaceRoot:f.root,factRoot:f.root,personaPresets:['gentle'],projectId:null,enabled:true,installedAt:new Date().toISOString()};
  const other=path.join(f.root,'other');fs.mkdirSync(other);
  save(path.join(f.root,'_状态/运行时/workspaces.json'),{schema:1,libraryId:f.c.libraryId,revision:1,workspaces:[primary,{...primary,id:'other',workspaceRoot:other,factRoot:other}]});
  const duplicate=path.join(f.c.sessionsRoot,projectKey(other),SID,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(duplicate),{recursive:true});fs.copyFileSync(f.file,duplicate);
  assert.throws(()=>sourceOpen(f.root,r),/duplicate session/);
});
test('literal source search labels excerpts, preserves event type, and supports quoted/newline queries',()=>{
  const f=rawFixture(),before=tree(f.root),q=sourceSearch(f.root,SID,'\n"引号"');
  assert.equal(q.matches.length,1);assert.equal(q.matches[0].type,'user/message');assert.equal(q.matches[0].excerptOnly,true);
  assert.equal(sourceSearch(f.root,SID,'派生摘要').matches[0].type,'compaction/summary');assert.deepEqual(tree(f.root),before);
});
test('source locating modes preserve literal evidence, event types and default exact behavior',()=>{
  const f=rawFixture();f.events[1].data.content[0].text='原始记录：ＤＳＨ ６２，８２９；保存指针😀';f.flush();
  const before=tree(f.root);
  assert.equal(sourceSearch(f.root,SID,'dsh 62829').matches.length,0);
  const hit=sourceSearch(f.root,SID,'dsh 62829',{match:'normalized'}).matches[0];
  assert.equal(hit.matchKind,'normalized');assert.equal(hit.eventHash,hash(JSON.stringify(f.events[1])));assert.equal(hit.sourceKind,'user');
  assert.equal(hit.excerpt,f.events[1].data.content[0].text);assert.equal(hit.type,'user/message');
  assert.equal(sourceSearch(f.root,SID,'门牌',{match:'normalized'}).matches.length,0);
  const near=sourceSearch(f.root,SID,'门牌',{match:'near'}).matches[0];assert.equal(near.matchKind,'near');assert.ok(near.excerpt.includes('指针'));assert.ok(!near.excerpt.includes('门牌'));
  assert.equal(sourceSearch(f.root,SID,'指针',{match:'near'}).matches[0].matchKind,'exact');
  assert.throws(()=>sourceSearch(f.root,SID,'指针',{match:'fuzzy'}),/match must/);
  assert.deepEqual(tree(f.root),before);
});

test('normalized snippets map offsets back to unchanged original text',()=>{
  const f=rawFixture(),original='前言😀'.repeat(70)+'ＤＳＨ ６２，８２９'+ '尾😀'.repeat(200);f.events[1].data.content[0].text=original;f.flush();
  const hit=sourceSearch(f.root,SID,'dsh 62829',{match:'normalized'}).matches[0];
  assert.ok(hit.excerpt.includes('ＤＳＨ ６２，８２９'));assert.ok(original.includes(hit.excerpt));
  assert.doesNotMatch(hit.excerpt,/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  f.events[1].data.source.kind='persona-runtime';f.flush();assert.equal(sourceSearch(f.root,SID,'dsh 62829',{match:'normalized'}).matches[0].sourceKind,'persona-runtime');
});

test('search cursors bind locating mode and synonym revisions; invalid tables fail explicitly',()=>{
  const f=rawFixture();f.events[1].data.content[0].text='指针';f.events.push({type:'user/message',seq:4,data:{source:{kind:'user'},content:[{type:'text',text:'指针'}]}});f.flush();
  const first=sourceSearch(f.root,SID,'门牌',{match:'near',limit:1});assert.equal(first.complete,false);
  assert.throws(()=>sourceSearch(f.root,SID,'门牌',{match:'normalized',cursor:first.nextCursor}),/stale or foreign/);
  save(path.join(f.root,'_状态/source-search-synonyms.json'),{schema:1,groups:[['门牌','指针']]});
  assert.throws(()=>sourceSearch(f.root,SID,'门牌',{match:'near',cursor:first.nextCursor}),/stale or foreign/);
  assert.equal(sourceSearch(f.root,SID,'门牌',{match:'near'}).synonyms.origin,'library-file');
  save(path.join(f.root,'_状态/source-search-synonyms.json'),{schema:1,groups:[['x']]});
  assert.throws(()=>sourceSearch(f.root,SID,'门牌',{match:'near'}),/invalid synonym/);
  assert.equal(sourceSearch(f.root,SID,'指针').matches.length,2);
});

test('assembly receipts distinguish retained original context from the newly considered publication without storing text',async()=>{
  const root=fixture(),c=config(root),old='a'.repeat(64),next='b'.repeat(64),secret='private synthetic context',loaded=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/adapter-loaded.json')));
  const msg=commitId=>({content:[{type:'text',text:secret+' '+commitId}],source:{kind:'persona-runtime',commitId}}),event={seq:1,type:'user/message',data:msg(old)};
  const session={surface:{nodes:[1]},eventAt:()=>event,deriveEventMessage:e=>e.data,append(){throw Error('unchanged context must not append');}};
  const nextMsg=msg(next),transport=transportContext(session,nextMsg,{createUserMessage:m=>m});assert.equal(transport.unchanged,true);assert.equal(transport.activeCommitId,old);
  let time=Date.now(),writes=0;const observer=createAssemblyObserver(root,{now:()=>time,persist:(file,text)=>{writes++;save(file,text);}});
  const args={sessionId:SID,header:{id:SID,cwd:root,agentPreset:'gentle'},bundle:{commitId:next,rules:[]},rules:{ok:true,metadata:{mode:'loaded',protocolHash:hash('policy'),disciplineRequired:false,disciplineHash:null}},context:nextMsg.content[0].text,transport,factRoot:root,binding:null,instanceId:loaded.instanceId,moduleUrl:loaded.moduleUrl};
  await observer(args);time+=100;assert.equal((await observer(args)).written,false);assert.equal(writes,1);
  time+=60000;assert.equal((await observer(args)).written,true);
  const before=tree(root),report=contextReport(root,{sessionId:SID});assert.deepEqual(tree(root),before);
  assert.equal(report.current.deployment.sourceMatchesLoaded,true);assert.equal(report.assemblies[0].status,'recorded-current-host');
  assert.equal(report.assemblies[0].publicationCommitId,next);assert.equal(report.assemblies[0].transport.activeCommitId,old);assert.equal(report.assemblies[0].modelAdoption,'not_checked');
  assert.doesNotMatch(JSON.stringify(report),/private synthetic context/);assert.match(renderContextReport(report),/沿用可见快照/);
  assert.equal(c.libraryId,report.current.libraryId);
});

test('context inspector reports absent, stale and damaged receipts without fallback writes or leaking arbitrary fields',()=>{
  const root=fixture(),before=tree(root),report=contextReport(root,{sessionId:SID});assert.equal(report.assemblies[0].status,'not_observed');assert.deepEqual(tree(root),before);
  const rel='_状态/运行时/context-assemblies/'+hash(SID)+'.json';save(path.join(root,rel),{schema:1,kind:'context-assembly',libraryId:'foreign',sessionId:SID,privateText:'DO_NOT_RENDER'});
  const bad=contextReport(root,{sessionId:SID});assert.equal(bad.status,'warn');assert.doesNotMatch(JSON.stringify(bad),/DO_NOT_RENDER/);
  save(path.join(root,rel),{schema:1,kind:'context-assembly',libraryId:config(root).libraryId,sessionId:SID,grantHash:'old'});
  assert.equal(contextReport(root,{sessionId:SID}).assemblies[0].status,'stale-grants');
  assert.throws(()=>contextReport(root,{sessionId:'../bad'}),/full session/);
  assert.throws(()=>contextReport(root,{limit:0}),/limit/);
  const html=renderContextReport({...report,issues:[{code:'TEST',reason:'<script>alert(1)</script>'}]},{html:true});assert.ok(html.includes('&lt;script&gt;'));assert.ok(!html.includes('<script>'));
});

test('concurrent assembly observations preserve write order while diagnostic I/O yields to the event loop',async()=>{
  const root=fixture({deploy:false}),order=[];
  const observer=createAssemblyObserver(root,{persist:async(file,text)=>{await new Promise(resolve=>setTimeout(resolve,20));order.push(JSON.parse(text).assembled.hash);save(file,text);}});
  const args={sessionId:SID,header:{id:SID,cwd:root,agentPreset:'gentle'},bundle:{commitId:'a'.repeat(64)},rules:{ok:true,metadata:{mode:'loaded'}},context:'first',transport:{unchanged:false,surfaceSupported:false,messages:[],retired:0},factRoot:root,instanceId:'test',moduleUrl:'file:///synthetic'};
  let ticked=false;setTimeout(()=>{ticked=true;},0);
  const first=observer(args),second=observer({...args,context:'second'});await Promise.all([first,second]);
  assert.equal(ticked,true);assert.deepEqual(order,[hash('first'),hash('second')]);
  const file=path.join(root,'_状态/运行时/context-assemblies',hash(SID)+'.json');assert.equal(JSON.parse(fs.readFileSync(file)).assembled.hash,hash('second'));
  await assert.rejects(observer({...args,header:{...args.header,id:'session-22222222-1111-4111-8111-111111111111'}}),/identities disagree/);
});

test('copied CLI exposes bounded locating modes and a read-only human inspection view',()=>{
  const f=rawFixture(),tools=path.join(f.root,'_状态/tools');
  fs.cpSync(path.join(ROOT,'_状态/tools'),tools,{recursive:true});
  f.events[1].data.content[0].text='ＤＳＨ';f.flush();
  const before=tree(f.root),cli=path.join(tools,'persona-runtime.mjs');
  const run=args=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',windowsHide:true,timeout:15000});
  const search=run(['source','search','dsh','--session',SID,'--match','normalized']);assert.equal(search.status,0,search.stderr);assert.equal(JSON.parse(search.stdout).matches[0].matchKind,'normalized');
  const report=run(['inspect','--session',SID,'--text']);assert.equal(report.status,0,report.stderr);assert.match(report.stdout,/只读生效视图/);assert.match(report.stdout,/not_observed/);
  assert.notEqual(run(['source','open','log:'+SID+'#seq=0','--match','near']).status,0);
  assert.deepEqual(tree(f.root),before);
});

test('source IDs normalize full bare UUIDs while rejecting short IDs and path-like values',()=>{
  const f=rawFixture(),bare=SID.slice(8);
  assert.equal(sourceSessionId(bare),SID);assert.equal(sourceSessionId(SID.toUpperCase()),SID);
  assert.deepEqual(sourceRefs(f.root,bare),sourceRefs(f.root,SID));
  assert.deepEqual(sourceSearch(f.root,bare,'原话'),sourceSearch(f.root,SID,'原话'));
  for(const invalid of ['11111111','session-'+bare+'-suffix','../'+bare,'',null])assert.throws(()=>sourceSessionId(invalid),/full session UUID/);
});
test('the exact injected recovery command runs successfully and an uncompacted session is explicit',()=>{
  const f=rawFixture();f.events.pop();f.flush();
  fs.cpSync(path.join(ROOT,'_状态/tools'),path.join(f.root,'_状态/tools'),{recursive:true});
  const hint=sourceRecoveryHint(f.root,SID.slice(8)),match=/node "([^"]+)" source refs (session-[a-f0-9-]{36})/.exec(hint);
  assert.ok(match,hint);assert.match(hint,/未压缩时返回空列表属正常/);
  const before=tree(f.root),run=spawnSync(process.execPath,[match[1],'source','refs',match[2]],{encoding:'utf8',windowsHide:true});
  assert.equal(run.status,0,run.stderr);assert.deepEqual(JSON.parse(run.stdout).refs,[]);assert.equal(JSON.parse(run.stdout).complete,true);assert.deepEqual(tree(f.root),before);
  assert.match(sourceRecoveryHint(f.root,'short-id'),/完整UUID未核实/);
});
test('bounded raw decoding rejects expansion over the limit, including multiple frames',()=>{
  const bytes=zstdCompressSync(Buffer.from('中'.repeat(10000)));
  assert.throws(()=>decodeFrames(bytes,{maxDecodedBytes:200}),/byte limit/);
  const small=zstdCompressSync(Buffer.from('12345'));assert.throws(()=>decodeFrames(Buffer.concat([small,small]),{maxDecodedBytes:9}),/byte limit/);
  assert.equal(decodeFrames(bytes).text.length,10000);
});
test('budget metrics distinguish bytes, characters and provider tokens without retaining reasoning',()=>{
  let clock=1000;const o=createBudgetObservation({route:{maxTokens:6000,apiKey:'must-not-appear'},timeoutMs:90000,clock:()=>clock});
  o.observe({type:'reasoning-delta',text:'中\uD83D'});o.observe({type:'reasoning-delta',text:'\uDE00'});
  o.observe({type:'usage',usage:{outputTokens:6000,reasoningTokens:5999,secret:'must-not-appear'}});
  o.observe({type:'finish',reason:{kind:'max-tokens'}});clock+=123;
  const r=o.finish();assert.equal(r.outcome,'max-tokens');assert.equal(r.reasoningOnly,true);assert.deepEqual(r.reasoning,{chars:3,utf8Bytes:7});assert.equal(r.elapsedMs,123);
  assert.equal(JSON.stringify(r).includes('must-not-appear'),false);assert.equal(JSON.stringify(r).includes('中'),false);assert.equal(r.usage.inputTokens,undefined);
  assert.equal(createBudgetObservation().finish({signal:{aborted:true,reason:new DOMException('timeout','TimeoutError')}}).outcome,'timeout');
  assert.equal(createBudgetObservation().finish({signal:{aborted:true,reason:new DOMException('cancel','AbortError')}}).outcome,'cancelled');
});
async function observedHarness(mode){
  const f=rawFixture();f.events[0].createdAt=Date.now();f.events[3].data.reason={kind:'completed'};
  f.events.push({type:'request/header',seq:4,data:{header:{config:{provider:'deepseek-official',model:'test',reasoningEffort:'high'}}}});f.flush();
  const events=new Map(),routes=[];let calls=0;
  const ctx={on:(n,fn)=>events.set(n,fn),sessions:{flush:async()=>true},llm:{prepareCall:async route=>{
    routes.push(route);if(mode==='prepare-error')throw Error('synthetic prepare failure');
    return {config:mode==='policy-mismatch'?{...route,reasoningEffort:'high'}:route,async *stream(options){
      calls++;assert.deepEqual(options.tools,[]);yield {type:'reasoning-delta',text:'synthetic secret reasoning'};
      if(mode==='max-tokens'){yield {type:'finish',reason:{kind:'max-tokens'}};return;}
      const {seq,quoteRef}=JSON.parse(options.messages[0].content[0].text).citationCatalog?.rows?.[0]??{};
      const value=options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic review'}:{schema:3,review:'synthetic observation',aboutYou:[{key:'source-checking',trait:'习惯核对来源。',incident:'模拟核对',polarity:'support',citations:[{seq,quoteRef}]}],events:[],patterns:[],observations:[],relation:{delta:0,why:'no relation evidence',citations:[]}};
      yield {type:'text-delta',text:mode==='invalid-json'?'{invalid':JSON.stringify(value)};
      yield {type:'usage',usage:{inputTokens:100,outputTokens:20,reasoningTokens:10}};
      yield {type:'finish',reason:{kind:'stop'}};
    }};
  }}};
  const agent={id:SID,session:{header:{cwd:f.root,agentPreset:'gentle'},surface:{nodes:f.events.filter(e=>Number.isInteger(e.seq)).map(e=>e.seq)},eventAt:seq=>f.events.find(e=>e.seq===seq)}};
  const adapter=applyAdapter(ctx,{root:f.root,backgroundDelayMs:600000,createUserMessage:m=>({...m,role:'user'})});
  let injected;
  try{
    const decision=await events.get('agent/pre-step')({agent,signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
    injected=decision.messages.at(-1).content[0].text;
    await adapter.maintain(agent);
  }finally{await events.get('dispose')();}
  return {...f,calls,routes,injected};
}
test('adapter persists generation and review metrics on real call paths while preserving routing and commits',async()=>{
  const f=await observedHarness('success'),before=tree(f.root),r=budgetReport(f.root);
  assert.equal(f.calls,2);assert.equal(f.routes[0].maxTokens,6000);assert.equal(f.routes[0].reasoningEffort,'off');
  assert.ok(r.records.every(x=>x.effectiveRoute.reasoningEffort==='off'));
  assert.ok(f.injected.includes('source refs '+SID));assert.match(f.injected,/未压缩时返回空列表属正常/);
  assert.equal(status(f.root).pending.length,0);assert.equal(r.observedRecords,2);assert.ok(r.records.every(x=>x.outcome==='complete-json'&&x.jsonValid));
  assert.ok(r.records.every(x=>x.reasoning.chars>0));assert.equal(JSON.stringify(r).includes('synthetic secret reasoning'),false);assert.deepEqual(tree(f.root),before);
});
test('max-token, invalid JSON and preparation failure remain uncommitted with separate observations',async()=>{
  for(const [mode,outcome] of [['max-tokens','max-tokens'],['invalid-json','invalid-json'],['prepare-error','stream-error']]){
    const f=await observedHarness(mode),r=budgetReport(f.root),state=JSON.parse(fs.readFileSync(path.join(f.root,'_状态/运行时/state.json')));
    assert.equal(r.records[0].outcome,outcome);assert.equal(state.cursors[SID],undefined);assert.equal(status(f.root).pending.length,1);
    assert.equal(status(f.root).pending[0].attempts,1);assert.equal(r.records[0].jsonValid,false);
  }
});
test('budget report labels legacy unknown reasoning and remains read-only with bounded output',()=>{
  const root=fixture({deploy:false}),dir=path.join(root,'_状态/运行时/jobs','ev-'+'d'.repeat(64),'attempts','synthetic');
  save(path.join(dir,'generation-output.json'),{text:'中',finish:{kind:'max-tokens'}});
  const before=tree(root),r=budgetReport(root,{limit:1});
  assert.equal(r.status,'pending');assert.equal(r.records[0].outcome,'legacy-max-tokens');assert.equal(r.records[0].reasoning,null);assert.equal(r.records[0].jsonValid,null);assert.equal(r.records[0].text.utf8Bytes,3);assert.deepEqual(tree(root),before);
  assert.throws(()=>budgetReport(root,{limit:101}),/1-100/);
});
function largeRelation(count=100){
  return {...defaultRelation(),trail:Array.from({length:count},(_,i)=>({at:i,why:'原始记录😀'+i,delta:0})),milestones:Array.from({length:count},(_,i)=>({at:i,kind:'stage',why:'原始转折'+i}))};
}
test('relationship projection preserves state and source, bounds history, and keeps latest plus oldest milestone',()=>{
  const source=largeRelation(2000),before=json(source),r=projectRelation(source);
  assert.ok(r.text.length<=RELATION_CHARS);assert.equal(r.meta.mode,'bounded');assert.deepEqual(r.value.state,source.state);assert.deepEqual(r.value.dynamics,source.dynamics);
  assert.ok(r.meta.indices.milestones.includes(0));assert.ok(r.meta.indices.milestones.includes(1999));assert.ok(r.meta.indices.trail.includes(1999));
  assert.equal(r.meta.omitted.milestones,1992);assert.equal(r.meta.omitted.trail,1992);assert.equal(json(source),before);
  assert.deepEqual(projectRelation(source,{historyLimit:1}).meta.indices.milestones,[1999],'one slot belongs to the latest record');
  const small=defaultRelation(),complete=projectRelation(small);assert.equal(complete.meta.mode,'complete');assert.deepEqual(complete.value,small);
});
test('oversized relationship records remain in full source and oversized core cannot become a fabricated partial state',()=>{
  const source=largeRelation(12);source.milestones.at(-1).why='中'.repeat(30000);const before=json(source),r=projectRelation(source);
  assert.ok(r.text.length<=RELATION_CHARS);assert.ok(r.meta.excludedByBudget>0);assert.ok(!r.meta.indices.milestones.includes(11));assert.equal(json(source),before);
  source.state.extra='x'.repeat(20000);assert.throws(()=>projectRelation(source),/no partial state was fabricated/);
  assert.throws(()=>projectRelation(r.value),/projections cannot become write inputs/);
});
test('published relationship views are bounded without changing same-generation original bundle or library',()=>{
  const root=fixture({deploy:false}),source=largeRelation();
  commit(root,{key:'large-relationship',changes:{'_状态/关系.json':json(source)}});
  const before=tree(root),r=published(root),p=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/current.json')));
  assert.equal(r.relationProjection.mode,'bounded');assert.equal(r.relationProjection.sourceRef.bundleId,p.id);
  assert.equal(check(inspect(root),'relationship').status,'notice');
  assert.ok(r.files['_状态/关系.json'].length<=RELATION_CHARS);assert.deepEqual(tree(root),before);
  const full=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/published',p.id+'.json')));
  assert.equal(JSON.parse(full.files['_状态/关系.json']).milestones.length,100);
  const input=JSON.parse(modelInput({batch:{messages:[],views:[]},snapshot:{relation:source,entries:[],reflections:{patterns:{}},state:{relationEffects:{}}},persona:'',historyRequest:{scope:'relation',query:'关系历史',reason:'验证原发布投影'}}));
  assert.equal(input.relationProjection.mode,'bounded');assert.equal(input.relation.milestones.length,8);assert.equal(input.relationProjection.sourceHash,r.relationProjection.sourceHash);
});
test('relationship history recovers large original fields with Unicode pages pinned to bundle and library',()=>{
  const root=fixture({deploy:false}),source=largeRelation(12);source.milestones[0].why='原文😀'.repeat(1200);
  commit(root,{key:'original-history',changes:{'_状态/关系.json':json(source)}});
  const view=published(root),bundleId=view.relationProjection.sourceRef.bundleId,sourceHash=view.relationProjection.sourceHash,before=tree(root);
  const first=relationHistory(root,'milestones',{bundleId,sourceHash,limit:173});let page=first,text=page.text;
  while(!page.complete){page=relationHistory(root,'milestones',{cursor:page.nextCursor,limit:173});text+=page.text;}
  const restored=text.trimEnd().split('\n').map(JSON.parse);assert.deepEqual(restored.map(x=>x.record),source.milestones);assert.equal(hash(text),first.textHash);assert.deepEqual(tree(root),before);
  commit(root,{key:'later-history',changes:{'_状态/关系.json':json(largeRelation(20))}});
  assert.doesNotThrow(()=>relationHistory(root,'milestones',{cursor:first.nextCursor}));
  const current=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/current.json'))).id;
  assert.throws(()=>relationHistory(root,'milestones',{bundleId:current,cursor:first.nextCursor}),/mismatched relationship cursor/);
  assert.throws(()=>relationHistory(root,'milestones',{bundleId:current,sourceHash}),/source hash does not match/);
  const other=fixture({deploy:false});fs.copyFileSync(path.join(root,'_状态/运行时/published',bundleId+'.json'),path.join(other,'_状态/运行时/published',bundleId+'.json'));
  assert.throws(()=>relationHistory(other,'milestones',{bundleId,cursor:first.nextCursor}),/foreign or mismatched/);
});
test('relationship history rejects corrupt bundles and oversized invalid publication fallback stays bounded',()=>{
  const root=fixture({deploy:false});commit(root,{key:'bad-relationship',changes:{'_状态/关系.json':'x'.repeat(20000)}});
  const view=published(root);assert.equal(view.relationProjection.mode,'unavailable');assert.ok(view.relationViewError);assert.ok(view.files['_状态/关系.json'].length<=RELATION_CHARS);
  assert.equal(check(inspect(root),'relationship').status,'warn');
  const p=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/current.json'))).id,file=path.join(root,'_状态/运行时/published',p+'.json');fs.appendFileSync(file,' ');
  assert.throws(()=>relationHistory(root,'milestones',{bundleId:p}),/bundle hash mismatch/);
});
test('adapter presents only the current relationship while the original history remains available',async()=>{
  const root=fixture({deploy:false});commit(root,{key:'bounded-admission',changes:{'_状态/关系.json':json(largeRelation())}});
  const events=new Map(),ctx={on:(n,fn)=>events.set(n,fn)},agent={id:SID,session:{header:{cwd:root,agentPreset:'gentle'}}};
  applyAdapter(ctx,{root,backgroundDelayMs:600000,createUserMessage:m=>({...m,role:'user'})});
  try{
    const result=await events.get('agent/pre-step')({agent,signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
    const text=result.messages.at(-1).content[0].text;assert.match(text,/彼此还陌生/);assert.doesNotMatch(text,/关系历史投影|relation history milestones|原始记录|原始转折|"affection"|_projection/);assert.equal(JSON.parse(published(root).files['_状态/关系.json'])._projection.total.milestones,100);assert.ok(text.length<20000);
  }finally{await events.get('dispose')();}
});
test('maintenance policy disables only the verified route and never mutates main-chat configuration',()=>{
  const original={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high',maxTokens:12345,temperature:0.7},before=json(original),route=maintenanceRoute(original);
  assert.equal(route.reasoningEffort,'off');assert.equal(route.maxTokens,6000);assert.equal(route.temperature,0.7);assert.equal(json(original),before);verifyMaintenanceRoute(route,{...route});
  for(const provider of ['other','deepseek-proxy-legacy'])assert.equal(maintenanceRoute({...original,provider}).reasoningEffort,'high');
  assert.throws(()=>verifyMaintenanceRoute(route,{...route,reasoningEffort:'high'}),/requested bounded reasoning mode/);
  assert.throws(()=>verifyMaintenanceRoute(route,{...route,model:'different'}),/changed model/);
  assert.match(STRICT_MAINTENANCE_JSON,/严格JSON/);assert.match(STRICT_MAINTENANCE_JSON,/每项只含path、reason/);
});
test('SDK policy mismatch stops before streaming, stays uncommitted, and records the actual effective route',async()=>{
  const f=await observedHarness('policy-mismatch'),r=budgetReport(f.root),state=JSON.parse(fs.readFileSync(path.join(f.root,'_状态/运行时/state.json')));
  assert.equal(f.calls,0);assert.equal(state.cursors[SID],undefined);assert.equal(status(f.root).pending[0].attempts,1);
  assert.equal(r.records[0].effectiveRoute.reasoningEffort,'high');assert.equal(r.records[0].jsonValid,false);
});

test('v0.9.1 published complete relationships normalize only oversized original whitespace without source writes',()=>{
  const source=defaultRelation(),compact=JSON.stringify(source);
  const cases=[compact+' '.repeat(20000),'\n'.repeat(20000)+compact,json(source).replaceAll('\n',' '.repeat(500)+'\n')];
  for(const [index,raw] of cases.entries()){
    const root=fixture({deploy:false});commit(root,{key:'oversized-format-'+index,changes:{'_状态/关系.json':raw}});
    assert.ok(raw.length>RELATION_CHARS);const before=tree(root),view=published(root),text=view.files['_状态/关系.json'];
    assert.ok(text.length<=RELATION_CHARS,'served raw formatting cannot bypass the display budget');
    assert.equal(view.relationProjection.mode,'complete');assert.deepEqual(JSON.parse(text),source);
    assert.equal(view.relationProjection.sourceHash,hash(JSON.stringify(source)));
    const bundleId=view.relationProjection.sourceRef.bundleId,full=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/published',bundleId+'.json')));
    assert.equal(full.files['_状态/关系.json'],raw);assert.equal(fs.readFileSync(path.join(root,'_状态/关系.json'),'utf8'),raw);
    assert.equal(relationHistory(root,'trail',{bundleId,sourceHash:view.relationProjection.sourceHash}).complete,true);
    assert.equal(check(inspect(root),'relationship').status,'ok');assert.deepEqual(tree(root),before);
  }
});

test('v0.9.1 complete relationship text within budget remains byte-for-byte unchanged',()=>{
  const root=fixture({deploy:false}),raw='\n'+JSON.stringify(defaultRelation(),null,'\t')+'\n  ';
  assert.ok(raw.length<RELATION_CHARS);commit(root,{key:'small-original-format',changes:{'_状态/关系.json':raw}});
  const before=tree(root),view=published(root);assert.equal(view.files['_状态/关系.json'],raw);
  assert.equal(view.relationProjection.mode,'complete');assert.deepEqual(tree(root),before);
});

test('v0.9.1 null publication is explicitly unavailable while optional maintenance input remains none',()=>{
  const root=fixture({deploy:false}),raw='\n null \t\n';commit(root,{key:'null-relationship-source',changes:{'_状态/关系.json':raw}});
  const before=tree(root),view=published(root),display=JSON.parse(view.files['_状态/关系.json']);
  assert.equal(view.relationProjection.mode,'unavailable');assert.ok(view.relationViewError);
  assert.equal(display.state,null);assert.equal(display._projection.mode,'unavailable');assert.equal(display.dynamics,undefined);
  assert.equal(check(inspect(root),'relationship').status,'warn');
  const bundleId=view.relationProjection.sourceRef.bundleId,full=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/published',bundleId+'.json')));
  assert.equal(full.files['_状态/关系.json'],raw);assert.deepEqual(tree(root),before);
  assert.equal(projectRelation(null).meta.mode,'none');
  const input=JSON.parse(modelInput({batch:{messages:[],views:[]},snapshot:{relation:null,entries:[],reflections:{patterns:{}},state:{relationEffects:{}}},persona:''}));
  assert.equal(input.relation,null);assert.equal(input.relationProjection.mode,'none');
});

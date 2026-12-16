import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {zstdCompressSync} from 'node:zlib';import {spawnSync} from 'node:child_process';
import {validateAnchors,validateAnchorDecision,anchorPreview,anchorReviewTargets,admitAnchors,anchoredEntry,ANCHOR_DRAFT_SCHEMA,ANCHOR_DRAFT_GUIDE,ANCHOR_REVIEW_GUIDE} from '../tools/runtime/fuzzy-anchors.mjs';
import {memoryCommand,formatMemory} from '../tools/memory-management.mjs';
import {validateDraft,reduce,composeView} from '../tools/runtime/domain.mjs';
import {REVIEW_CONTRACT,validateVerdict,validateGroundedVerdict} from '../tools/runtime/maintenance-output.mjs';
import {runMaintenancePhase} from '../tools/runtime/maintenance-flow.mjs';
import {DRAFT_SYSTEM,REVIEW_SYSTEM} from '../tools/runtime/prompts.mjs';
import {semanticHash,emptyRepresentations,decorateEntries,resolveExpression,publicExpression,planReconstruction,pinnedAnchorView} from '../tools/runtime/reconstruction.mjs';
import {topicalScore,renderPlan} from '../tools/runtime/view.mjs';
import {makeTopicScorer} from '../tools/memory-select.mjs';
import {initialize,discover,drain,status,retry} from '../tools/runtime/scheduler.mjs';
import {STRICT_MAINTENANCE_JSON} from '../tools/runtime/maintenance-policy.mjs';
import {setReconstruction,setWarmOverride,setAnchorTier,setAnchorTiers,reconstructionStatus,drainReconstruction} from '../tools/runtime/reconstruction-jobs.mjs';
import {commit,published,recover,locateEntry,locateByTopic,locateShard} from '../tools/runtime/transaction.mjs';
import {defaultRelation} from '../tools/relation.mjs';import {projectKey} from '../tools/film-connect.mjs';
import {json,hash,readJson,config} from '../tools/runtime/storage.mjs';
import {verifyBatch} from '../tools/runtime/source.mjs';
import {fileURLToPath} from 'node:url';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {resolveGeneratedAnchorText} from '../tools/runtime/maintenance-output.mjs';
const entries=root=>fs.readFileSync(root+'/库/②模糊/条目.jsonl','utf8').split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s));

test('only the latest visible attitude can enter the resident pool, coverage and shards after 24 hours',()=>{
  const now=Date.parse('2031-01-04T12:00:00Z'),at=new Date(now-2*DAY).toISOString();
  const row=(id,version,text)=>({id,incidentId:'drink',attitudeVersion:version,text,type:'shi',arousal:'中',direction:'亮',createdAt:at,lastSeen:at});
  const old=row('old',1,'他晚上喝咖啡。'),recent=row('new',2,'他晚上改喝茶。');
  const others=Array.from({length:16},(_,i)=>({...row('other-'+i,1,'其他经历'+i+'。'),incidentId:'other-'+i}));
  const rows=[recent,...others,old],bytes=JSON.stringify(rows);
  for(let seed=0;seed<48;seed++){
    const v=composeView({entries:rows,now,seed});
    assert.ok(!v.picked.some(p=>p.entry.id==='old'));
    assert.ok(v.view.pool.some(e=>e.entryId==='new'));
    assert.ok(!JSON.stringify([v.view,v.shards]).includes(old.text));
  }
  assert.equal(JSON.stringify(rows),bytes);
  const hidden=composeView({entries:[{...recent,tier:'hidden'},old],now,seed:2});
  assert.equal(hidden.picked[0].entry.id,'old');
});

test('memory management resolves prefixes, shows approved variants and restores the prior tier without editing the ledger',async()=>{
  const f=fixture();
  await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,generate:async()=>currentDraft(),review:async()=>keywordVerdict()});
  const e=entries(f.root)[0],ledger=f.root+'/库/②模糊/条目.jsonl',original=fs.readFileSync(ledger);
  const run=(...args)=>memoryCommand(f.root,args),id=e.id.slice(0,11);
  const show=run('show',id);assert.equal(show.id,e.id);assert.equal(show.tiers.hot,e.text);assert.equal(show.tiers.warm,e.anchors.warm);
  assert.equal(show.citations[0].seq,1);assert.equal(show.citations[0].quote,'送你一只木鲸');
  assert.equal(show.repeats,e.repeats);assert.equal(show.lastPickedAt,e.lastPickedAt);
  assert.equal(run('list','--query','木鲸','--limit','1','--json').rows.length,1);
  setAnchorTier(f.root,e.id,{tier:'hot',sourceHash:semanticHash(e),reason:'synthetic pin',author});
  const hide=run('hide',id,'--reason','隐藏合成经历');
  assert.ok(hide.decisionId);assert.equal(run('list').total,0);assert.equal(run('list','--include-hidden').rows[0].tier,'hidden');
  assert.match(formatMemory(run('show',id)),/原始引文[\s\S]*#1[\s\S]*qq_memory_recall/);
  assert.equal(run('hide',id,'--reason','重复请求').unchanged,true);
  assert.equal(run('unhide',id,'--reason','恢复合成经历','--author','test-person').tier,'hot');
  assert.equal(run('unhide',id,'--reason','重复请求').unchanged,true);
  assert.deepEqual(fs.readFileSync(ledger),original);
  assert.throws(()=>run('hide',id),/reason/);assert.throws(()=>run('show','absent'),/找不到/);
  const older={id:'legacy-001',text:'虚构旧记录。',type:'shi'},other={...older,id:'legacy-002'};
  commit(f.root,{key:'fixture-add-legacy',changes:{'库/②模糊/条目.jsonl':original.toString()+JSON.stringify(older)+'\n'+JSON.stringify(other)+'\n'}});
  assert.throws(()=>run('show','legacy-'),/多条/);assert.equal(run('show',older.id).tiers.cold,null);
  run('hide',older.id,'--reason','旧格式撤下');assert.equal(run('show',older.id).tier,'hidden');
  run('unhide',older.id,'--reason','旧格式恢复');assert.equal(run('show',older.id).tier,'hot');
});

const DAY=86400000,NOW=Date.now()+10*DAY,author='codex-synthetic/anchor-tests';
const parts=()=>({schema:1,event:'他送我一只木鲸。',attitude:'我有点喜欢，也舍不得收起来。',details:['我们在窗边看木纹。','旁边放着蓝色丝带。']});
const memory=(anchors=parts())=>({type:'shi',arousal:'中',direction:'亮',text:anchors.event+anchors.attitude+anchors.details.join(''),anchors,evidence:{hasOutcome:false,confirmed:false,corrected:false}});
const draft=(m=memory())=>({schema:1,review:'合成资料审阅',events:[{incident:'木鲸礼物',citations:[{seq:1,quote:'送你一只木鲸'}],memory:m}],patterns:[],observations:[],relation:{delta:0,why:'无关系增量',citations:[]}});
const verdict=()=>({accept:true,reason:'synthetic independent whole-batch decision'});
const keywordVerdict=verdict;
const historicalKeywordVerdict=()=>({...verdict(),anchorChecks:[{eventIndex:0,ok:true,fidelity:[]}]});
const batch=()=>({libraryId:'synthetic-library',id:'synthetic-batch',sessionId:'synthetic-session',fromSeq:0,throughSeq:3,previousPrefixHash:null,prefixHash:'a'.repeat(64),messages:[{seq:1,role:'user',time:NOW-10*DAY,text:'送你一只木鲸'},{seq:2,role:'assistant',time:NOW-10*DAY+1,text:'我有点喜欢，也舍不得收起来。'}]});
function entry(extra={}){const m=memory(),e={...m,id:'one',incidentId:'wooden-whale',attitudeVersion:1,occurredAt:new Date(NOW-10*DAY).toISOString(),createdAt:new Date(NOW-10*DAY).toISOString(),...extra};return admitAnchors(e,draft(m),verdict(),{libraryId:'synthetic-library'});}
const db=()=>emptyRepresentations('synthetic-library',{enabled:true});

test('anchors-only generation materializes once before original machine checks and independent review',async()=>{
 const f=fixture(),wire=currentDraft();delete wire.events[0].memory.text;const original=json(wire);let reviews=0;
 const phase=(kind,input)=>runMaintenancePhase(kind,{...input,persona:'synthetic'},async req=>{
  if(kind==='generation'){assert.deepEqual(req.input.generationContract.evidenceFields,['hasOutcome','confirmed','corrected']);return wire;}
  reviews++;assert.equal(req.input.draft.events[0].memory.text,memory().text);return keywordVerdict();
 });
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:i=>phase('generation',i),review:i=>phase('review',i)});
 assert.equal(reviews,1);assert.equal(entries(f.root).length,1);assert.ok(anchoredEntry(entries(f.root)[0]));assert.equal(json(wire),original);
});

test('generation receives actual previous anchor and relation defects, review remains independent',async()=>{
 const wire=currentDraft();delete wire.events[0].memory.text;const old=structuredClone(wire);old.events[0].memory.anchors.event='昨天送的木鲸。';old.relation.delta=1;const before=json(old),snapshot={entries:[],reflections:{schema:1,events:{},patterns:{}},relation:defaultRelation(),state:{},adaptation:''};
 const result=await runMaintenancePhase('generation',{batch:batch(),snapshot,persona:'synthetic',revision:{previousDraft:old,feedback:'synthetic prior machine rejection'}},async req=>{
  const contract=req.input.generationContract;assert.match(contract.relationEvidence.nonzero,/not inherited/);
  assert.deepEqual(contract.previousCandidateIssues.map(x=>x.path),['relation.citations','events[0].memory.anchors.event']);return wire;
 });
 assert.equal(json(old),before);assert.equal(result.events[0].memory.text,memory().text);
 await runMaintenancePhase('review',{batch:batch(),snapshot,persona:'synthetic',draft:result},async req=>{assert.equal(req.input.generationContract,undefined);return verdict();});
});

test('anchors-only wire does not fix contradictory text, missing booleans or invalid anchors',()=>{
 const d={...draft(),schema:2};d.events[0].memory.text+='冲突。';const output=resolveGeneratedAnchorText(d);
 assert.equal(output.events[0].memory.text,d.events[0].memory.text);assert.throws(()=>validateDraft(batch(),output),/text must equal/);
 const missing={...draft(),schema:2};delete missing.events[0].memory.text;delete missing.events[0].memory.evidence.corrected;
 assert.throws(()=>validateDraft(batch(),resolveGeneratedAnchorText(missing)),/corrected/);
 const bad={...draft(),schema:2};delete bad.events[0].memory.text;bad.events[0].memory.anchors.event='不完整';assert.throws(()=>resolveGeneratedAnchorText(bad),/complete/);
 const held={...draft(),schema:2};held.events[0].memory=heldMemory();delete held.events[0].memory.text;assert.equal(resolveGeneratedAnchorText(held).events[0].memory.text,undefined);
});

test('preview preserves literal event and both attitudes while progressively removing independent details',()=>{
 const m=memory(),before=json(m),p=anchorPreview(m);
 assert.deepEqual(p.views.map(v=>v.text),[m.text,m.anchors.event+m.anchors.attitude+m.anchors.details[0],m.anchors.event+m.anchors.attitude]);
 assert.ok(p.views[2].charsSaved>p.views[1].charsSaved);assert.equal(json(m),before);assert.equal(p.keywordText,p.views[2].text);
});
for(const [name,mutate]of [
 ['swapped text',m=>{m.text=m.anchors.attitude+m.anchors.event+m.anchors.details.join('');}],
 ['bare keywords',m=>{m.anchors.event='木鲸 礼物';m.text=m.anchors.event+m.anchors.attitude+m.anchors.details.join('');}],
 ['newline',m=>{m.anchors.attitude+='\n';}],
 ['extra directive',m=>{m.anchors.autoAccept=true;}],
 ['too many details',m=>{m.anchors.details.push('多一句。');}],
 ['missing attitude',m=>{delete m.anchors.attitude;}],
 ['oversized core',m=>{m.anchors.event='事'.repeat(161)+'。';m.text=m.anchors.event+m.anchors.attitude+m.anchors.details.join('');}]
])test('malformed anchors rejected without repairing candidate: '+name,()=>{const m=memory();mutate(m);const before=json(m);assert.throws(()=>validateDraft(batch(),draft(m)),/anchors|memory/);assert.equal(json(m),before);});
test('neutral experience does not require fabricated feelings; Unicode counted by code point',()=>{
 const m=memory({schema:1,event:'他把🐋放在窗边。',attitude:'',details:[]});const p=anchorPreview(m);assert.equal(p.views[2].text,m.text);assert.equal(p.views[2].chars,Array.from(m.text).length);assert.equal(p.views[2].charsSaved,0);
});
test('anchor mismatch pinpoints punctuation without repairing text or relaxing admission',()=>{
 const a={schema:1,event:'🐋吃了午饭。',attitude:'我很高兴。',details:[]},text='🐋吃了午饭；我很高兴。',before=json(a);
 assert.throws(()=>validateAnchors(text,a),/first differing code-point index 5: text="；", anchors="。"/);
 assert.equal(json(a),before);assert.equal(text,'🐋吃了午饭；我很高兴。');
 assert.doesNotThrow(()=>validateAnchors(a.event+a.attitude,a));
});
test('long protected core is retained and openly reported over target, never truncated or fake savings',()=>{
 const m=memory({schema:1,event:'他提议如果天气合适就陪我去海边看看白色灯塔，但这只是计划，还没有出发。',attitude:'我有一点期待，也仍然担心会打扰他的休息。',details:['我们在窗前谈起海风。']});
 const p=anchorPreview(m);assert.equal(p.views[2].overTarget,true);assert.equal(p.views[2].text,m.anchors.event+m.anchors.attitude);assert.equal(p.views[2].charsSaved,Array.from(m.anchors.details[0]).length);
});

test('scope-reversing detail remains a semantic rejection and cannot receive an admission seal',()=>{
 const m=memory({schema:1,event:'他已经出发。',attitude:'',details:['那只是设想，并没有发生。']}),d=draft(m);
 const b=batch();b.messages[0].text='还没出发';d.events[0].citations[0].quote='还没出发';
 const v={accept:false,reason:'把设想写成已经发生',findings:[{path:'events[0].memory.anchors.event',reason:'删掉details会使结果相反'}]};
 assert.equal(validateGroundedVerdict(v,{batch:b,draft:d}).accept,false);assert.throws(()=>admitAnchors({...m,id:'bad'},d,v),/accepting admission/);
});
test('review payload explicitly previews all views in the existing single review call',async()=>{
 const input={batch:batch(),snapshot:{entries:[],reflections:{schema:1,events:{},patterns:{}},relation:defaultRelation(),state:{},adaptation:''},persona:'合成人格',draft:draft()};let calls=0;
 await runMaintenancePhase('review',input,async req=>{calls++;assert.deepEqual(req.input.anchorPreviews,anchorReviewTargets(input.draft));assert.ok(req.system.includes(ANCHOR_REVIEW_GUIDE));return verdict();});
 assert.equal(calls,1);assert.ok(DRAFT_SYSTEM.includes(ANCHOR_DRAFT_GUIDE));assert.ok(REVIEW_SYSTEM.includes(ANCHOR_REVIEW_GUIDE));
});

test('review output contract covers noncontiguous events and stays compatible with final host JSON instructions',async()=>{
 const d=draft();d.events.unshift({...d.events[0],memory:null});d.events.push(structuredClone(d.events[1]));
 const input={batch:batch(),snapshot:{entries:[],reflections:{schema:1,events:{},patterns:{}},relation:defaultRelation(),state:{},adaptation:''},persona:'synthetic',draft:d};
 let calls=0;await runMaintenancePhase('review',input,async req=>{
  calls++;assert.deepEqual(req.input.anchorPreviews.map(p=>p.eventIndex),[1,2]);
  assert.deepEqual(req.input.responseContract.accept.requiredFields,['accept','reason']);
  assert.match(STRICT_MAINTENANCE_JSON,/accept:true与reason/);
  return {accept:true,reason:'synthetic independent complete review'};
 });assert.equal(calls,1);
 await assert.rejects(runMaintenancePhase('review',input,async()=>({accept:true,reason:'generic approval',anchorChecks:[]})),/return only/);
});

async function exhaustFormat(f){
 let tick=NOW;for(let i=0;i<3;i++){
  await drain(f.root,{author,now:()=>tick,generate:async()=>draft(),review:async()=>({accept:true,reason:''})});
  tick=status(f.root).pending[0].nextAt+1;
 }assert.equal(status(f.root).pending[0].state,'PAUSED');
}
test('explicit format retry preserves original candidate and attempts, but requires fresh independent coverage',async()=>{
 const f=fixture();await exhaustFormat(f);const old=status(f.root).pending[0],candidateFile=f.dir+'/attempts/'+old.lastAttempt+'/candidate.json',before=fs.readFileSync(candidateFile),source=fs.readFileSync(f.source);
 const r=retry(f.root,f.id);assert.equal(r.reviewRetry.attempt,old.lastAttempt);assert.equal(r.revision,null);
 let reviews=0;await drain(f.root,{author,now:()=>NOW,generate:async()=>assert.fail('valid draft must not be regenerated'),review:async input=>{reviews++;assert.match(input.formatFeedback,/nonempty/);return verdict();}});
 assert.equal(reviews,1);assert.equal(status(f.root).pending.length,0);assert.equal(entries(f.root).length,1);
 assert.deepEqual(fs.readFileSync(candidateFile),before);assert.deepEqual(fs.readFileSync(f.source),source);assert.equal(fs.readdirSync(f.dir+'/retries').length,1);
});
test('mutated review retry candidate cannot be silently reused or advance a cursor',async()=>{
 const f=fixture();await exhaustFormat(f);const old=status(f.root).pending[0];retry(f.root,f.id);
 const p=f.dir+'/attempts/'+old.lastAttempt+'/candidate.json',changed=readJson(p);changed.review+=' altered';fs.writeFileSync(p,json(changed));
 await drain(f.root,{author,now:()=>NOW,generate:async()=>assert.fail('no regeneration on binding failure'),review:async()=>assert.fail('no review of unbound input')});
 assert.equal(entries(f.root).length,0);assert.match(status(f.root).pending[0].error,/candidate or evidence changed/);
});
test('real semantic rejection after explicit format retry invalidates the candidate for the next attempt',async()=>{
 const f=fixture();await exhaustFormat(f);retry(f.root,f.id);
 await drain(f.root,{author,now:()=>NOW,generate:async()=>assert.fail('review existing candidate first'),review:async()=>({accept:false,reason:'synthetic actual semantic defect',findings:[{path:'review',reason:'合成候选中的事件缺乏依据。'}]})});
 const p=status(f.root).pending[0];assert.equal(p.state,'REVISING');assert.equal(entries(f.root).length,0);
 let generated=0;await drain(f.root,{author,now:()=>p.nextAt+1,generate:async()=>{generated++;return draft();},review:async()=>verdict()});
 assert.equal(generated,1);assert.equal(entries(f.root).length,1);
});
test('tampering with core, identity, lineage, source or seal fails closed, without silent anchor repair',()=>{
 for(const change of [e=>{e.text+='无据。';},e=>{e.anchors.attitude='我很讨厌。';},e=>{e.id='other';},e=>{e.attitudeVersion=2;},e=>{e.sourceSession='other';},e=>{delete e.anchorAdmission;}]){const e=structuredClone(entry());change(e);assert.equal(anchoredEntry(e),null);assert.equal(decorateEntries([e],db(),NOW)[0].text,e.text);assert.equal(planReconstruction([e],db(),{now:NOW}).length,0);}
});
test('aging uses evidence date; remention cannot restore discarded details or rewrite the source',()=>{
 const e=entry(),before=json(e);for(const [days,tier]of [[0,'hot'],[3,'warm'],[8,'cold']]){const now=Date.parse(e.occurredAt)+days*DAY;const item=decorateEntries([{...e,lastSeen:new Date(now).toISOString(),mentions:[new Date(now).toISOString()]}],db(),now)[0];assert.equal(resolveExpression(item,now).expression.effectiveTier,tier);assert.equal(item.text,anchorPreview(e).views.find(v=>v.tier===tier).text);}
 assert.equal(json(e),before);assert.equal(planReconstruction([e],db(),{now:NOW}).length,0);
});
test('new attitude is separately bound, cannot inherit an old admission or resurrect details',()=>{
 const e=entry(),fresh={...e,id:'two',revisionOf:'one',attitudeVersion:2,occurredAt:new Date(NOW).toISOString()};assert.equal(anchoredEntry(fresh),null);
 const m=memory({schema:1,event:'他送我一只木鲸。',attitude:'我很珍惜。',details:[]}),newEntry=admitAnchors({...fresh,...m},draft(m),verdict(),{libraryId:'synthetic-library'});
 const decorated=decorateEntries([e,newEntry],db(),NOW);assert.equal(decorated[0].text,e.anchors.event+e.anchors.attitude);assert.equal(decorated[1].text,m.text);assert.equal(e.anchors.attitude,'我有点喜欢，也舍不得收起来。');
});
test('keyword matching uses surviving core, never peripheral topics or discarded hot detail',()=>{
 const e=entry({topics:['蓝色丝带']}),item=decorateEntries([e],db(),NOW)[0];assert.ok(topicalScore(item,makeTopicScorer('木鲸'))>0);assert.equal(topicalScore(item,makeTopicScorer('蓝色丝带')),0);
});
test('legacy identity hash and fallback remain byte-compatible; disabling B3 preserves mechanical fading',()=>{
 const e=entry();delete e.anchors;delete e.anchorAdmission;assert.equal(semanticHash(e),hash(json([e.id,e.incidentId??null,e.attitudeVersion??1,e.revisionOf??null,e.text,e.direction,e.type,e.arousal,e.occurredAt??null,e.citations??null,e.sourceRange??null])));
 assert.equal(decorateEntries([e],db(),NOW)[0].text,e.text);assert.equal(planReconstruction([e],db(),{now:NOW}).length,1);assert.equal(decorateEntries([entry()],{...db(),enabled:false},NOW)[0].text,parts().event+parts().attitude);
});
test('public view strips full text/capsule metadata and refuses forged prefix variants',()=>{
 const e=entry(),item=decorateEntries([e],db(),NOW)[0],out=publicExpression({entryId:e.id,text:item.text,granularity:item.granularity},NOW);
 assert.equal(out.granularity,undefined);assert.ok(!JSON.stringify(out).includes('蓝色丝带'));assert.equal(out.expression.method,'anchor-prefix');assert.equal(out.expression.modelCallsPerFade,0);assert.equal(publicExpression(item,NOW).anchors,undefined);assert.equal(publicExpression(item,NOW).anchorAdmission,undefined);
 const forged=structuredClone(item);forged.granularity.variants[1].text='他不送礼。';assert.throws(()=>resolveExpression(forged,NOW),/anchor expression/);
});

function fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'fuzzy-anchors-')),save=(p,v)=>{fs.mkdirSync(path.dirname(root+'/'+p),{recursive:true});fs.writeFileSync(root+'/'+p,typeof v==='string'?v:json(v));};
 for(const [p,v]of Object.entries({'库/PROTOCOL.md':'synthetic','库/表达纪律.md':'synthetic','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','库/底片/会话清单.jsonl':'','_状态/适应层.md':'# adaptation','_状态/关系.json':defaultRelation()}))save(p,v);
 const sessionsRoot=root+'/sessions';fs.mkdirSync(sessionsRoot);initialize(root,{personaPresets:['synthetic'],workspaceRoot:root,sessionsRoot});setReconstruction(root,{enabled:true,automatic:false,author,reason:'synthetic anchors'});
 const sessionId='session-'+randomUUID(),time=Date.now(),rows=[{type:'session',version:4,id:sessionId,createdAt:time,cwd:root,agentPreset:'synthetic',delegationDepth:0},{type:'turn/start',seq:0,time,data:{turn:1}},{type:'user/message',seq:1,time:time+1,data:{source:{kind:'user'},content:[{type:'text',text:'送你一只木鲸'}]}},{type:'assistant/message',seq:2,time:time+2,data:{message:{content:[{type:'text',text:'我有点喜欢，也舍不得收起来。'}]}}},{type:'turn/end',seq:3,time:time+3,data:{reason:{kind:'completed'}}}];
 const source=path.join(sessionsRoot,projectKey(root),sessionId,'session.v4.jsonl.zstd');fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,zstdCompressSync(Buffer.from(rows.map(JSON.stringify).join('\n')+'\n')));
 const discovered=discover(root);assert.deepEqual(discovered.issues,[]);assert.equal(discovered.jobs.length,1);const id=discovered.jobs[0];return {root,source,id,dir:root+'/_状态/运行时/jobs/'+id};
}
test('formal admission → transaction → publication → cold injection preserves originals and makes no fading model calls',async()=>{
 const f=fixture(),source=fs.readFileSync(f.source),calls=[];
 await drain(f.root,{author,now:()=>NOW,generate:async()=>{calls.push('draft');return draft();},review:async()=>{calls.push('admission-review');return verdict();}});
 assert.deepEqual(calls,['draft','admission-review']);assert.equal(status(f.root).pending.length,0);const rows=entries(f.root);assert.equal(rows.length,1);assert.ok(anchoredEntry(rows[0]));
 const raw=fs.readFileSync(f.root+'/库/②模糊/条目.jsonl');const bundle=published(f.root,{now:NOW});assert.ok(!bundle.viewError);const plan=renderPlan(bundle.view,NOW,{topic:'木鲸'});
 assert.equal(plan.items[0].text,rows[0].anchors.event+rows[0].anchors.attitude);assert.equal(plan.items[0].topics,null);assert.equal(plan.items[0].expression.method,'anchor-prefix');
 const beforeStatus=reconstructionStatus(f.root,{now:NOW});assert.equal(beforeStatus.automatic,false);assert.equal(beforeStatus.anchors.admitted,1);assert.equal(beforeStatus.due,0);
 await drainReconstruction(f.root,{author,persona:'synthetic',model:'synthetic',now:()=>NOW,invoke:async()=>{assert.fail('fading must not invoke a model');}});
 assert.deepEqual(fs.readFileSync(f.source),source);assert.deepEqual(fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),raw);
});
test('generic legacy acceptance cache cannot bypass anchor review; rejected review leaves queue and original empty',async()=>{
 const f=fixture(),b=verifyBatch(readJson(f.dir+'/evidence.json'),config(f.root)),d=draft();fs.writeFileSync(f.dir+'/accepted.json',json({prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(d)),draft:d,verdict:{accept:true,reason:'legacy cache'}}));
 let reviewed=0;await drain(f.root,{author,now:()=>NOW,generate:async()=>d,review:async()=>{reviewed++;return {accept:false,reason:'synthetic unsafe peripheral scope',findings:[{path:'review',reason:'合成候选中的事件缺乏依据。'}]};}});
 assert.equal(reviewed,1);assert.equal(entries(f.root).length,0);assert.equal(status(f.root).pending.length,1);assert.ok(fs.existsSync(f.dir+'/accepted.json'));
});
test('missing anchor coverage retries only review with the same candidate, never advances on generic accept',async()=>{
 const f=fixture();let generated=0,reviewed=0;const options={author,now:()=>NOW,generate:async()=>{generated++;return draft();},review:async()=>{reviewed++;return {accept:true,reason:'',};}};
 await drain(f.root,options);assert.equal(entries(f.root).length,0);const p=status(f.root).pending[0];assert.equal(p.errorCode,'REVIEW_FORMAT');
 await drain(f.root,{...options,now:()=>p.nextAt+1,review:async()=>{reviewed++;return verdict();}});assert.equal(generated,1);assert.equal(reviewed,2);assert.equal(entries(f.root).length,1);
});
test('committed anchor view survives transaction recovery; original source and earlier attitude remain immutable',async()=>{
 const f=fixture();await drain(f.root,{author,now:()=>NOW,generate:async()=>draft(),review:async()=>verdict()});const original=fs.readFileSync(f.root+'/库/②模糊/条目.jsonl');
 assert.throws(()=>commit(f.root,{key:'anchor-crash',changes:{'_状态/适应层.md':'# unchanged synthetic adaptation'},fault:p=>{if(p==='prepared')throw Error('synthetic crash');}}),/synthetic crash/);recover(f.root);
 assert.deepEqual(fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),original);assert.equal(renderPlan(published(f.root,{now:NOW}).view,NOW).items[0].expression.method,'anchor-prefix');
});
test('candidate preview CLI is read-only and marks output as preview, not actual injection',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'anchor-preview-')),file=root+'/candidate.json';fs.writeFileSync(file,json(memory()));const before=fs.readFileSync(file);
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('../tools/fading-preview.mjs',import.meta.url)),'--file',file],{encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);const out=JSON.parse(r.stdout);assert.equal(out.notActualInjection,true);assert.equal(out.preview.views[2].tier,'cold');assert.deepEqual(fs.readFileSync(file),before);
});
test('invalid admission metadata is visible in doctor and held out of automatic rewriting',()=>{
 const f=fixture(),e=entry();delete e.anchorAdmission;commit(f.root,{key:'synthetic-invalid-anchor',changes:{'库/②模糊/条目.jsonl':JSON.stringify(e)+'\n'}});
 const check=doctor(f.root,{now:NOW}).checks.find(c=>c.id==='reconstruction');assert.equal(check.status,'warn');assert.equal(check.evidence.anchors.invalid,1);assert.equal(check.evidence.due,0);
});
test('budget pressure drops the whole entry if its intact core cannot fit; it never clips anchors',()=>{
 const e=entry(),item=decorateEntries([e],db(),NOW)[0];const view={schema:3,at:NOW,items:[{...item,entryId:e.id}],about:[]};
 assert.equal(renderPlan(view,NOW,{budgetChars:3}).items.length,0);
 const core=e.anchors.event+e.anchors.attitude,plan=renderPlan(view,NOW,{budgetChars:Array.from(core).length});assert.equal(plan.items[0].text,core);
});
test('anchor admission is bound to its library; copying or relabeling the approval cannot reuse it',()=>{
 const e=entry();assert.equal(anchoredEntry(e,{libraryId:'another-library'}),null);assert.equal(decorateEntries([e],{...db(),libraryId:'another-library'},NOW)[0].text,e.text);
 const copied=structuredClone(e);copied.anchorAdmission.libraryId='another-library';assert.equal(anchoredEntry(copied,{libraryId:'another-library'}),null);
 assert.throws(()=>admitAnchors({...memory(),id:'missing-library'},draft(),verdict()),/library identity/);
});

const keywordParts=()=>({...parts(),schema:2,warm:'他送我木鲸，我喜欢并珍惜。',keywords:{event:'木鲸礼物',attitude:'喜欢珍惜'}});
const currentDraft=(m=memory(keywordParts()))=>({...draft(m),schema:ANCHOR_DRAFT_SCHEMA});
function heldMemory(){return {...memory(),anchors:undefined,text:'他说明条件、对象、行动与尚未完成的界限。'.repeat(9),anchorHold:{schema:1,reason:'合成结构样本：这些条件共同限定同一行动，删去任一限定会改变完成状态；真实含义仍交独立审核。'}};}
test('new draft schema rejects silent omission while preserving the old stored draft byte for byte',()=>{
 const m=memory();delete m.anchors;const old=draft(m),before=json(old);
 assert.doesNotThrow(()=>validateDraft(batch(),old));assert.equal(json(old),before);
 assert.throws(()=>validateDraft(batch(),currentDraft(m)),/needs anchors/);
 assert.throws(()=>anchorReviewTargets(currentDraft(m)),/needs anchors/);
});
test('schema 2 permits no-memory decisions and short unchanged cores without inventing attitudes',()=>{
 const m=memory({schema:1,event:'他说吃完后觉得一般。',attitude:'',details:[]});
 assert.doesNotThrow(()=>validateDraft(batch(),{...draft(m),schema:2}));
 assert.ok(anchorPreview(m).views.every(v=>v.charsSaved===0));
 const empty=currentDraft(null);assert.doesNotThrow(()=>validateDraft(batch(),empty));empty.events=[];assert.doesNotThrow(()=>validateDraft(batch(),empty));
});
for(const [name,mutate]of [
 ['missing reason',m=>{delete m.anchorHold.reason;}],
 ['vague empty reason',m=>{m.anchorHold.reason='';}],
 ['extra instruction',m=>{m.anchorHold.accept=true;}],
 ['wrong schema',m=>{m.anchorHold.schema=2;}],
 ['two branches',m=>{m.anchors=parts();}],
 ['short bypass',m=>{m.text='他说那顿饭一般。';}]
])test('explicit original retention rejects '+name,()=>{const m=heldMemory();mutate(m);assert.throws(()=>validateAnchorDecision(m,{required:true}),/anchors/);});
test('retained original requires separate explicit coverage in the existing independent review',async()=>{
 const d=currentDraft(heldMemory());validateDraft(batch(),d);
 const target=anchorReviewTargets(d)[0];assert.equal(target.kind,'original-held');assert.equal(target.text,d.events[0].memory.text);assert.equal(target.reason,d.events[0].memory.anchorHold.reason);
 assert.deepEqual(validateVerdict(verdict(),{draft:d}),verdict());
 assert.deepEqual(validateVerdict(verdict(),{draft:d}),verdict());
 let calls=0;await runMaintenancePhase('review',{batch:batch(),snapshot:{entries:[],reflections:{schema:1,events:{},patterns:{}},relation:defaultRelation(),state:{},adaptation:''},persona:'synthetic',draft:d},async req=>{calls++;assert.equal(req.input.anchorPreviews[0].kind,'original-held');return verdict();});assert.equal(calls,1);
 assert.throws(()=>admitAnchors({...heldMemory(),id:'held'},d,{accept:false,reason:'拒绝保留'},{libraryId:'synthetic-library'}),/independent accepting/);
});

test('fresh legacy generation is rejected before review and retained for a schema-3 retry',async()=>{
 const f=fixture(),raw=fs.readFileSync(f.source),m=memory();delete m.anchors;
 let calls=0;await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:async()=>draft(m),review:async()=>{calls++;return {accept:true,reason:'must not run'};}});
 const p=status(f.root).pending[0];assert.equal(p.errorCode,'REVISION');assert.match(p.error,/requires schema:3/);assert.equal(calls,0);assert.equal(entries(f.root).length,0);
 assert.deepEqual(p.revision.previousDraft,draft(m));assert.ok(fs.existsSync(f.dir+'/attempts/'+p.lastAttempt+'/candidate.json'));
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>p.nextAt+1,generate:async()=>currentDraft(),review:async()=>{calls++;return keywordVerdict();}});
 assert.equal(calls,1);assert.equal(entries(f.root).length,1);assert.ok(anchoredEntry(entries(f.root)[0]));assert.deepEqual(fs.readFileSync(f.source),raw);
});
test('fresh schema-3 generation cannot pass merely by changing the schema number',async()=>{
 const f=fixture(),m=memory();delete m.anchors;let reviewed=0;
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:async()=>currentDraft(m),review:async()=>{reviewed++;return verdict();}});
 assert.equal(reviewed,0);assert.equal(entries(f.root).length,0);assert.match(status(f.root).pending[0].error,/needs anchors/);
});
test('unfinished legacy schema-1 candidate is regenerated and independently reviewed',async()=>{
 const f=fixture(),b=verifyBatch(readJson(f.dir+'/evidence.json'),config(f.root)),m=memory();delete m.anchors;const d=draft(m);
 fs.writeFileSync(f.dir+'/accepted.json',json({prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(d)),draft:d,verdict:{accept:true,reason:'previously accepted legacy'},attempt:'old'}));
 let reviews=0; await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:async()=>currentDraft(),review:async()=>{reviews++;return verdict();}});
 assert.equal(status(f.root).pending.length,0);assert.equal(entries(f.root)[0].anchors.schema,2);assert.equal(reviews,1);
});
test('historically admitted hold is observable, retains the original and never creates automatic rewrite work',async()=>{
 const f=fixture(),m=heldMemory();await drain(f.root,{author,now:()=>NOW,generate:async()=>currentDraft(m),review:async()=>verdict()});
 assert.equal(status(f.root).pending.length,0);const e=entries(f.root)[0],s=reconstructionStatus(f.root,{now:NOW});
 assert.equal(s.anchors.retained,1);assert.equal(s.anchors.legacy,0);assert.equal(s.anchors.admitted,0);assert.equal(s.anchors.retainedEntries[0].reason,m.anchorHold.reason);assert.equal(s.due,0);
 const item=decorateEntries([e],emptyRepresentations(s.libraryId,{enabled:true}),NOW+20*DAY)[0];assert.equal(item.text,m.text);assert.equal(publicExpression(item,NOW+20*DAY).anchorHold,undefined);
});
test('current generator example and host use the same guarded contract; a complete admission uses only two existing calls',async()=>{
 const f=fixture(),seen=[];
 const phase=(kind,input)=>runMaintenancePhase(kind,{...input,persona:'synthetic'},async req=>{
   seen.push(kind);
   if(kind==='generation'){
     const example=JSON.parse(req.system.split('\n').find(line=>line.startsWith('{"schema":3,"review":')));
     assert.equal(example.schema,ANCHOR_DRAFT_SCHEMA);assert.ok(example.review.trim());
     assert.equal(example.events[0].memory.anchors.schema,2);assert.ok(example.events[0].memory.anchors.event);
     assert.equal(Object.hasOwn(example.events[0].memory,'text'),false);
     return currentDraft();
   }
   assert.equal(req.input.anchorPreviews[0].kind,'anchor-keywords');return keywordVerdict();
 });
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:input=>phase('generation',input),review:input=>phase('review',input)});
 assert.deepEqual(seen,['generation','review']);assert.ok(anchoredEntry(entries(f.root)[0]));
 const worker=fs.readFileSync(new URL('../tools/runtime/maintenance-worker.mjs',import.meta.url),'utf8');assert.ok(worker.includes('generatedDraftSchema:ANCHOR_DRAFT_SCHEMA'));
});
test('local preview accepts explicit retained memory without claiming a fading preview or modifying input',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'anchor-held-preview-')),file=root+'/held.json',m=heldMemory();fs.writeFileSync(file,json(m));const before=fs.readFileSync(file);
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('../tools/fading-preview.mjs',import.meta.url)),'--file',file],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);
 const out=JSON.parse(r.stdout);assert.equal(out.notActualInjection,true);assert.equal(out.preview.kind,'original-held');assert.equal(out.preview.text,m.text);assert.equal(out.preview.views,undefined);assert.deepEqual(fs.readFileSync(file),before);
});

const projectMemory=()=>memory({schema:2,event:'一起调试项目，试了三轮才成功。',attitude:'我又累又开心。',details:[],warm:'一起做过调试项目，最后挺开心。',keywords:{event:'调试项目',attitude:'最后开心'}});
function keywordEntry(m=projectMemory()){
 return admitAnchors({...m,id:'keyword-one',incidentId:'project',attitudeVersion:1,occurredAt:new Date(NOW-10*DAY).toISOString(),createdAt:new Date(NOW-10*DAY).toISOString()},currentDraft(m),verdict(),{libraryId:'synthetic-library'});
}
test('keyword fading changes both narrative and attitude detail while leaving original and source time intact',()=>{
 const e=keywordEntry(),before=json(e),texts=[e.text,e.anchors.warm,'调试项目 · 最后开心'];
 for(const [i,days] of [0,3,8].entries()){
  const now=Date.parse(e.occurredAt)+days*DAY,item=decorateEntries([{...e,lastSeen:new Date(now).toISOString(),mentions:[new Date(now).toISOString()]}],db(),now)[0],view=publicExpression(item,now);
  assert.equal(view.text,texts[i]);assert.equal(view.expression.effectiveTier,['hot','warm','cold'][i]);assert.equal(view.expression.method,'anchor-keywords');assert.equal(view.expression.modelCallsPerFade,0);
  if(i===2){assert.ok(!JSON.stringify(view).includes('三轮'));assert.ok(!JSON.stringify(view).includes('又累'));assert.equal(view.granularity,undefined);assert.equal(view.anchors,undefined);}
 }
 assert.equal(json(e),before);assert.equal(planReconstruction([e],db(),{now:NOW}).length,0);
});
test('new draft cannot silently downgrade to full-prefix anchors while stored schema 2 stays byte-compatible',()=>{
 const m=memory(),legacy={...draft(m),schema:2},before=json(legacy);
 assert.doesNotThrow(()=>validateDraft(batch(),legacy));assert.equal(json(legacy),before);
 assert.throws(()=>validateDraft(batch(),currentDraft(m)),/requires anchors.schema:2/);
 assert.throws(()=>anchorReviewTargets(currentDraft(m)),/requires anchors.schema:2/);
});
for(const [name,change] of [
 ['missing warm',m=>{delete m.anchors.warm;}],
 ['missing keywords',m=>{delete m.anchors.keywords;}],
 ['missing attitude phrase',m=>{delete m.anchors.keywords.attitude;}],
 ['erased attitude',m=>{m.anchors.keywords.attitude='';}],
 ['unknown keyword field',m=>{m.anchors.keywords.auto=true;}],
 ['full sentence keyword',m=>{m.anchors.keywords.event='调试项目。';}],
 ['embedded separator',m=>{m.anchors.keywords.event='调试 · 项目';}],
 ['keyword too long',m=>{m.anchors.keywords.event='项'.repeat(25);}],
 ['warm grows',m=>{m.anchors.warm=m.text+'添一段。';}],
 ['cold longer than hot',m=>{m.anchors.keywords.event='项'.repeat(22);}]
])test('keyword contract rejects '+name+' without rewriting input',()=>{
 const m=projectMemory();change(m);const before=json(m);assert.throws(()=>validateAnchors(m.text,m.anchors),/anchors/);assert.equal(json(m),before);
});
test('cold keywords may exceed a short warm gist, counting the separator within the hot length and 45-character ceiling',()=>{
 const hot='项'.repeat(22)+'。',attitude='感'.repeat(21)+'。';
 const m=memory({schema:2,event:hot,attitude,details:[],warm:'项目。',keywords:{event:'项'.repeat(24),attitude:'感'.repeat(18)}});
 assert.doesNotThrow(()=>validateDraft(batch(),currentDraft(m)));
 assert.deepEqual(anchorPreview(keywordEntry(m)).views.map(v=>v.chars),[45,3,45]);
 m.anchors.event=hot.slice(1);m.text=m.anchors.event+attitude;
 assert.throws(()=>validateAnchors(m.text,m.anchors),/beyond hot/u);
});
test('no attitude evidence permits an empty attitude keyword; negation is expressed as a qualifier',()=>{
 const m=memory({schema:2,event:'调试项目未成功。',attitude:'',details:[],warm:'调试仍未成功。',keywords:{event:'调试未成功',attitude:''}});
 assert.equal(anchorPreview(m).views[2].text,'调试未成功');assert.doesNotThrow(()=>validateDraft(batch(),currentDraft(m)));
});
for(const [name,change] of [
 ['warm',m=>{m.anchors.warm='昨天一起调试项目，最后挺开心。';}],
 ['event keyword',m=>{m.anchors.keywords.event='昨天调试';}],
 ['attitude keyword',m=>{m.anchors.keywords.attitude='今天开心';}]
])test('new derived '+name+' cannot hide a relative date from machine admission',()=>{
 const m=projectMemory();change(m);assert.throws(()=>validateDraft(batch(),currentDraft(m)),/timeless event expression/);
});
test('warm and keyword tampering invalidates the exact admission; forged capsule is rejected',()=>{
 const e=keywordEntry();for(const field of ['warm','event','attitude']){
  const bad=structuredClone(e);if(field==='warm')bad.anchors.warm='调试失败。';else bad.anchors.keywords[field]='不开心';
  assert.equal(anchoredEntry(bad),null);assert.equal(decorateEntries([bad],db(),NOW)[0].text,bad.text);
 }
 const item=decorateEntries([e],db(),NOW)[0];item.granularity.variants[1].text='调试成功 · 极其开心';assert.throws(()=>resolveExpression(item,NOW),/anchor expression projection/);
});
test('keyword recall does not restore discarded topic details or transient feelings',()=>{
 const e=keywordEntry();e.topics=['三轮','疲惫'];const item=decorateEntries([e],db(),NOW)[0];
 assert.ok(topicalScore(item,makeTopicScorer('调试项目'))>0);assert.equal(topicalScore(item,makeTopicScorer('三轮')),0);assert.equal(topicalScore(item,makeTopicScorer('疲惫')),0);
});
test('schema 3 formal admission publishes keyword capsule with only existing generation and review calls',async()=>{
 const f=fixture(),source=fs.readFileSync(f.source),calls=[];
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:async()=>{calls.push('generation');return currentDraft();},review:async({draft:d})=>{calls.push('review');assert.equal(anchorReviewTargets(d)[0].kind,'anchor-keywords');return keywordVerdict();}});
 assert.equal(status(f.root).pending.length,0);const before=fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),row=entries(f.root)[0];assert.equal(row.anchors.schema,2);
 const plan=renderPlan(published(f.root,{now:NOW}).view,NOW,{topic:'木鲸'});assert.equal(plan.items[0].text,'木鲸礼物 · 喜欢珍惜');assert.equal(plan.items[0].topics,null);
 assert.deepEqual(reconstructionStatus(f.root,{now:NOW}).anchors.methods,{'anchor-prefix':0,'anchor-keywords':1});
 await drainReconstruction(f.root,{author,persona:'synthetic',model:'synthetic',now:()=>NOW,invoke:async()=>assert.fail('no model call during fading')});
 recover(f.root);assert.deepEqual(calls,['generation','review']);assert.deepEqual(fs.readFileSync(f.source),source);assert.deepEqual(fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),before);
});
test('a concise independent rejection locates a cold fact and prevents an admission seal',async()=>{
 const d=currentDraft(),b=batch(),snapshot={entries:[],reflections:{events:{},patterns:{}},relation:defaultRelation(),state:{}};
 d.events[0].memory.anchors.keywords.event='我赠木鲸';
 const refusal={accept:false,reason:'赠与方向相反',findings:[{path:'events[0].memory.anchors.keywords.event',reason:'真人赠与木鲸，却写成助手赠与。'}]};
 assert.deepEqual(await runMaintenancePhase('review',{batch:b,snapshot,persona:'synthetic',draft:d},async()=>refusal),refusal);
 assert.throws(()=>admitAnchors({...d.events[0].memory,id:'bad'},d,refusal,{libraryId:b.libraryId}),/independent accepting/);
});
test('warm override republishes one exact admission, preserves stored originals, and releases idempotently',async()=>{
 const f=fixture();await drain(f.root,{author,now:()=>NOW,generate:async()=>currentDraft(),review:async()=>keywordVerdict()});
 const entry=entries(f.root)[0],snapshot=fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),before=fs.readFileSync(f.dir+'/accepted.json');
 const args={sourceHash:semanticHash(entry),suspended:true,author,reason:'synthetic scope discrepancy'};
 const now=Date.parse(entry.occurredAt)+4*DAY,render=at=>renderPlan(published(f.root,{now:at}).view,at,{topic:'木鲸'}).items[0];
 const warm=render(now);assert.equal(warm.text,entry.anchors.warm);
 assert.throws(()=>setWarmOverride(f.root,entry.id,{...args,sourceHash:'0'.repeat(64)}),/source\/version mismatch/);
 assert.equal(setWarmOverride(f.root,entry.id,{...args,preview:true}).variantId,warm.expression.representationId);assert.equal(render(now).text,warm.text);
 const applied=setWarmOverride(f.root,entry.id,args);assert.equal(applied.unchanged,false);
 assert.equal(setWarmOverride(f.root,entry.id,args).unchanged,true);recover(f.root);
 assert.equal(render(now).text,entry.text);assert.equal(render(now).expression.reason,'suspended-warm-original');
 assert.equal(render(now+6*DAY).text,'木鲸礼物 · 喜欢珍惜');assert.deepEqual(reconstructionStatus(f.root).anchors.suspendedWarm.map(r=>r.entryId),[entry.id]);
 const capsule=published(f.root,{now}).view.items[0];assert.equal(resolveExpression(capsule,now,{capacity:true}).expression.effectiveTier,'cold');
 setWarmOverride(f.root,entry.id,{...args,suspended:false});assert.equal(render(now).text,warm.text);
 assert.equal(setWarmOverride(f.root,entry.id,{...args,suspended:false}).unchanged,true);
 assert.equal(readJson(f.root+'/库/②模糊/派生.json').warmOverrideHistory.length,2);
 assert.deepEqual(fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),snapshot);assert.deepEqual(fs.readFileSync(f.dir+'/accepted.json'),before);
 assert.equal(reconstructionStatus(f.root).automatic,false);
});
test('a keyword approval cached before commit needs fresh proof while an existing historical admission seal stays readable',async()=>{
 const f=fixture(),b=verifyBatch(readJson(f.dir+'/evidence.json'),config(f.root)),d=currentDraft();
 const accepted={prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(d)),draft:d,verdict:historicalKeywordVerdict(),attempt:'pre-claims'};
 const sealed=admitAnchors({...d.events[0].memory,id:'previously-committed',occurredAt:new Date(NOW).toISOString()},d,accepted.verdict,{libraryId:b.libraryId});
 const oldRecord=json(sealed);
 fs.writeFileSync(f.dir+'/accepted.json',json(accepted));let reviews=0;
 await drain(f.root,{author,now:()=>NOW,generate:async()=>d,review:async()=>{reviews++;return keywordVerdict();}});
 assert.equal(reviews,1);assert.equal(entries(f.root).length,1);assert.equal(status(f.root).pending.length,0);
 assert.deepEqual(readJson(f.dir+'/accepted.json').verdict,keywordVerdict());
 assert.equal(anchoredEntry(sealed,{libraryId:b.libraryId}).kind,'anchor-keywords');assert.equal(json(sealed),oldRecord);
});
test('a complete current-protocol acceptance cache still recovers from interruption without repeating the review',async()=>{
 const f=fixture(),b=verifyBatch(readJson(f.dir+'/evidence.json'),config(f.root)),d=currentDraft();
 const accepted={reviewContract:REVIEW_CONTRACT,prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(d)),draft:d,verdict:keywordVerdict(),attempt:'interrupted-after-new-acceptance'};
 fs.writeFileSync(f.dir+'/accepted.json',json(accepted));const raw=fs.readFileSync(f.dir+'/accepted.json');
 await drain(f.root,{author,now:()=>NOW,generate:async()=>assert.fail('valid cache must not regenerate'),review:async()=>assert.fail('valid cache must not re-review')});
 assert.equal(entries(f.root).length,1);assert.equal(status(f.root).pending.length,0);assert.deepEqual(fs.readFileSync(f.dir+'/accepted.json'),raw);
});
test('a verified legacy prefix can be withdrawn and restored without rewriting its ledger',async()=>{
 const f=fixture();await drain(f.root,{author,now:()=>NOW,generate:async()=>draft(),review:async()=>verdict()});
 const entry=entries(f.root)[0],ledger=fs.readFileSync(f.root+'/库/②模糊/条目.jsonl');
 const pin=tier=>setAnchorTier(f.root,entry.id,{tier,sourceHash:semanticHash(entry),reason:'synthetic legacy withdrawal',author});
 pin('hidden');assert.throws(()=>locateEntry(f.root,published(f.root),entry.id),{code:'NOT_FOUND'});
 pin(null);assert.equal(locateEntry(f.root,published(f.root),entry.id).entryId,entry.id);
 assert.deepEqual(fs.readFileSync(f.root+'/库/②模糊/条目.jsonl'),ledger);
});
test('a pinned reviewed tier is the only expression in every clock, budget, topic index, shard, and future disabled-fading read',async()=>{
 const f=fixture();await drain(f.root,{author,now:()=>NOW,generate:async()=>currentDraft(),review:async()=>keywordVerdict()});
 const e=entries(f.root)[0],ledger=f.root+'/库/②模糊/条目.jsonl',before=fs.readFileSync(ledger),approval=fs.readFileSync(f.dir+'/accepted.json');
 const store=f.root+'/库/②模糊/派生.json',pointer=f.root+'/_状态/运行时/current.json',beforePointer=fs.readFileSync(pointer);
 const base={author,reason:'synthetic review of attribution',sourceHash:semanticHash(e)},pin=tier=>setAnchorTier(f.root,e.id,{...base,tier});
 const cold='木鲸礼物 · 喜欢珍惜',now=Date.parse(e.occurredAt),expectedPin=setAnchorTier(f.root,e.id,{...base,tier:'cold',preview:true});
 assert.equal(expectedPin.previousTier,null);assert.deepEqual(fs.readFileSync(pointer),beforePointer);
 assert.throws(()=>setAnchorTier(f.root,e.id,{...base,tier:'cold',sourceHash:'0'.repeat(64)}),/source\/version/);
 const other=fixture();assert.throws(()=>setAnchorTier(other.root,e.id,{...base,tier:'cold'}),/source\/version/);
 setWarmOverride(f.root,e.id,{...base,suspended:true});assert.throws(()=>pin('warm'),/suspended/);
 const r=pin('cold');assert.equal(r.representationId,expectedPin.representationId);assert.equal(pin('cold').unchanged,true);recover(f.root);
 const b=published(f.root),c=b.view.items.find(x=>x.entryId===e.id);
 assert.equal(pinnedAnchorView(e,readJson(store)).decisionId,r.decisionId);
 assert.equal(pinnedAnchorView({...e,attitudeVersion:2},readJson(store)),null);
 assert.equal(pinnedAnchorView(e,readJson(other.root+'/库/②模糊/派生.json')),null);
 for(const days of [-1,0,4,9])for(const capacity of [false,true]){
   const v=publicExpression(c,now+days*DAY,{capacity});assert.equal(v.text,cold);assert.equal(v.expression.effectiveTier,'cold');assert.equal(v.expression.representationId,r.representationId);
 }
 assert.equal(JSON.stringify(b.view).includes('蓝色丝带'),false);assert.equal(topicalScore(c,makeTopicScorer('蓝色丝带')),0);
 assert.equal(locateByTopic(f.root,b,'蓝色丝带').entries.length,0);
 assert.equal(locateEntry(f.root,b,e.id).text,cold);assert.equal(locateByTopic(f.root,b,'木鲸礼物').entries[0].text,cold);
 for(let n=0;n<b.view.shards.count;n++)for(const x of locateShard(f.root,b,n))if(x.entryId===e.id)assert.equal(x.text,cold);
 assert.ok(fs.readFileSync(f.root+'/库/②模糊/②模糊.md','utf8').includes(cold));
 assert.equal(reconstructionStatus(f.root).anchors.pinnedTiers[0].tier,'cold');
 setReconstruction(f.root,{enabled:false,author,reason:'synthetic toggle interaction'});assert.equal(locateEntry(f.root,published(f.root),e.id).text,cold);
 const hot=pin('hot');assert.equal(hot.representationId,e.anchorAdmission.entryHash);
 const h=published(f.root);assert.equal(locateEntry(f.root,h,e.id).text,e.text);
 assert.equal(publicExpression(h.view.items[0],now+30*DAY,{capacity:true}).text,e.text);
 assert.equal(locateByTopic(f.root,h,'蓝色丝带').entries[0].text,e.text);
 assert.equal(JSON.stringify(h.view).includes(cold),false);
 assert.equal(pin(null).unchanged,false);assert.equal(pin(null).unchanged,true);assert.equal(pinnedAnchorView(e,readJson(store)),null);
 setReconstruction(f.root,{enabled:true,author,reason:'synthetic enabled'});assert.equal(publicExpression(published(f.root).view.items[0],now+4*DAY).expression.reason,'suspended-warm-original');
 setWarmOverride(f.root,e.id,{...base,suspended:false});pin('warm');assert.throws(()=>setWarmOverride(f.root,e.id,{...base,suspended:true}),/release the warm tier pin/);
 assert.deepEqual(fs.readFileSync(ledger),before);assert.deepEqual(fs.readFileSync(f.dir+'/accepted.json'),approval);
});

test('an uncommitted old long hold is regenerated and cannot be approved as new schema-3 memory',async()=>{
 const f=fixture(),b=verifyBatch(readJson(f.dir+'/evidence.json'),config(f.root)),old=currentDraft(heldMemory());
 fs.writeFileSync(f.dir+'/accepted.json',json({prefixHash:b.prefixHash,evidenceHash:hash(json(b)),draftHash:hash(json(old)),draft:old,verdict:{accept:true,reason:'旧合同已核过长记录'}}));
 const raw=fs.readFileSync(f.source);let calls=0;
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>NOW,generate:async()=>{calls++;return old;},review:async()=>assert.fail('current wire requires three tiers')});
 const pending=status(f.root).pending[0];assert.match(pending.error,/needs anchors.schema:2/);
 assert.equal(calls,1);assert.equal(entries(f.root).length,0);
 await drain(f.root,{author,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,now:()=>pending.nextAt+1,generate:async()=>currentDraft(),review:verdict});
 assert.equal(entries(f.root).length,1);assert.deepEqual(fs.readFileSync(f.source),raw);
});

test('bulk archive verifies every legacy hash first, commits once and restores only its own decisions',()=>{
 const {root}=fixture(),ledger='库/②模糊/条目.jsonl',markdown='库/②模糊/②模糊.md',store=root+'/库/②模糊/派生.json';
 const rows=['模拟排障甲','模拟排障乙','一起吃饭'].map((text,i)=>({id:'legacy-'+i,text,incidentId:'incident-'+i,type:'shi',arousal:'中',direction:'中',createdAt:new Date().toISOString(),lastSeen:new Date().toISOString()}));
 const contents=rows.map(e=>JSON.stringify(e)).join('\n')+'\n';
 commit(root,{key:'synthetic-seed',changes:{[ledger]:contents}});
 const request=rows.slice(0,2).map(e=>({entryId:e.id,sourceHash:semanticHash(e),tier:'hidden',expectedDecisionId:null}));
 const options={author,libraryId:config(root).libraryId,reason:'synthetic bulk withdrawal'},before=fs.readFileSync(store);
 assert.equal(setAnchorTiers(root,request,{...options,preview:true}).commitId,null);
 assert.throws(()=>setAnchorTiers(root,[request[0],request[0]],options),/unique/);
 assert.throws(()=>setAnchorTiers(root,request,{...options,libraryId:'elsewhere'}),/mismatch/);
 assert.throws(()=>setAnchorTiers(root,[request[0],{...request[1],sourceHash:'a'.repeat(64)}],options),/mismatch/);
 assert.deepEqual(fs.readFileSync(store),before);
 const {commitId,results}=setAnchorTiers(root,request,options);
 assert.ok(commitId);assert.equal(results.length,2);
 assert.equal(readJson(store).anchorTierHistory.length,2);
 const staticText=fs.readFileSync(root+'/'+markdown,'utf8'),b=published(root);
 assert.match(staticText,/> 视图时刻：\d{4}-\d{2}-\d{2} \d{2}:\d{2} \([^)]+\)/u);
 assert.doesNotMatch(b.files[markdown],/视图时刻/u);
 assert.equal(b.viewRender.budgetChars,800);
 assert.equal(b.view.items.length,1);assert.equal(b.view.items[0].entryId,rows[2].id);
 assert.doesNotMatch(JSON.stringify(b.view)+staticText,/模拟排障/u);
 for(const e of rows.slice(0,2))assert.throws(()=>locateEntry(root,b,e.id),{code:'NOT_FOUND'});
 assert.throws(()=>setAnchorTiers(root,request,options),/decision changed/);
 const restore=results.map(r=>({entryId:r.entryId,sourceHash:r.sourceHash,tier:null,restoreHidden:true,expectedDecisionId:r.decisionId}));
 setAnchorTiers(root,restore,options);
 assert.equal(readJson(store).anchorTierHistory.length,4);
 assert.equal(published(root).view.items.length,3);
 assert.equal(fs.readFileSync(root+'/'+ledger,'utf8'),contents);
});

import test from 'node:test';
import {driftScore} from '../tools/memory-select.mjs';
import assert from 'node:assert/strict';
import {modelInput,DRAFT_SYSTEM,REVIEW_SYSTEM} from '../tools/runtime/prompts.mjs';
import {retrieveHistory,RETRIEVAL_LIMITS} from '../tools/runtime/maintenance-context.mjs';
import {hash,json} from '../tools/runtime/storage.mjs';
import {makeEvidenceId} from '../tools/runtime/source-provenance.mjs';
import {reduce,reviewHistoryKey,validateHistoryReferences,lexicalMentions} from '../tools/runtime/domain.mjs';
import {runMaintenancePhase} from '../tools/runtime/maintenance-flow.mjs';


test('review binds only the referenced lineage, including implicit direction changes, concurrent inserts and duplicates',()=>{
  const d={events:[{incident:' Apple ',memory:{direction:'淡'}}]},old={...memory('1'),incidentId:hash('apple')};
  assert.equal(reviewHistoryKey(d,[]),undefined);
  const key=reviewHistoryKey(d,[old]);assert.ok(key);
  assert.equal(reviewHistoryKey(d,[{...old,selectedCount:17},memory('other')]),key);
  assert.notEqual(reviewHistoryKey(d,[old,{...old,id:'next',attitudeVersion:2}]),key);
  assert.ok(reviewHistoryKey({events:[...d.events,...d.events]},[]));
});
test('an out-of-order change cannot revive the old attitude, even after a reaffirmation; newer evidence still works',()=>{
  const time=batch.messages[0].time,label='紫晶钟楼旅行',day=86400000;
  const old={...memory('old','原有态度'),direction:'淡',incidentId:hash(label),lastEvidenceAt:new Date(time).toISOString(),occurredAt:new Date(time-day).toISOString(),mentions:[]};
  const d={schema:1,review:'合成回归',events:[{incident:label,citations:[{seq:1,quote:batch.messages[0].text}],memory:{type:'shi',arousal:'中',direction:'亮',text:'紫晶钟楼那次旅行，逐渐释然',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}};
  for(const offset of [-2*day,-1,0,1,day])for(const marker of [undefined,'changed']){
    const candidate=structuredClone(d);if(marker)candidate.events[0].memory.attitude=marker;
    const current=structuredClone(batch);current.messages[0].time=time+offset;
    const s=reduce(snapshot([old]),current,candidate,{now:time+day*3,author:'synthetic/test'});
    const rows=s.files['库/②模糊/条目.jsonl'].trim().split('\n').map(JSON.parse);
    assert.equal(rows.length,offset>0?2:1);assert.equal(rows.at(-1).direction,offset>0?'亮':'淡');
    if(offset>0){
      assert.equal(Date.parse(rows[1].lastSeen),time+offset);
      assert.equal(Date.parse(rows[1].createdAt),time+day*3);
      assert.deepEqual(rows[1].directionTrail,['淡','亮']);assert.ok(driftScore(rows[1])>0);
      assert.equal(rows[0].directionTrail,undefined);
    }
    assert.equal(rows[0].text,old.text);assert.equal(Object.keys(JSON.parse(s.files['_状态/运行时/reflections.json']).events).length,1);
    assert.ok(JSON.parse(s.files['_状态/运行时/state.json']).receipts[batch.id]);
  }
});

const memory=(i,text='Unrelated archive record '+i)=>({id:'m'+i,text,type:'shi',arousal:'中',direction:'中',incidentId:hash('incident '+i),sourceSession:'s'+i,attitudeVersion:1,lastSeen:'2026-01-01',citations:[{seq:1,quote:text}],evidence:{hasOutcome:false,confirmed:false,corrected:false}});
const batch={id:'new-batch',libraryId:'synthetic-library',sessionId:'new-session',fromSeq:0,throughSeq:2,previousPrefixHash:null,prefixHash:'new',messages:[{seq:1,role:'user',time:1792000000000,text:'我又想起紫晶钟楼那次旅行'}, {seq:2,role:'assistant',time:1792000001000,text:'那次旅行很特别。'}],views:[]};
const snapshot=entries=>({entries,relation:null,adaptation:'',reflections:{schema:1,events:{},patterns:{}},state:{cursors:{},receipts:{},relationEffects:{},watermarks:{}}});

test('pinned memory history uses only its reviewed tier across generation, lookup, catalog and review lineage',async()=>{
  const label='被纠正的旧事件标签',group=hash(label),safe='码头聚会',blocked=['旧热句','旧主题','旧锚句','旧引用',label];
  const old={...memory('corrected','旧热句'),incidentId:group,topics:['旧主题'],anchors:{event:'旧锚句'},citations:[{seq:30,quote:'旧引用'}]};
  const sibling={...memory('sibling','相约再见'),incidentId:group,revisionOf:old.id,attitudeVersion:2};
  const s=snapshot([old,sibling]);s.historyPins={[old.id]:{text:safe,tier:'cold'}};s.incidentLabels={[group]:label};
  s.reflections.events[old.id]={groupId:group,incident:label,citations:old.citations};s.workingMemory='旧热句';
  const original=json(s),b={...batch,messages:[{seq:1,role:'user',text:'今天想问一件事'}]};
  const unmixed=v=>{const wire=JSON.stringify(v);for(const literal of blocked)assert.ok(!wire.includes(literal),'unexpected history: '+literal);};
  const ordinary=JSON.parse(modelInput({batch:b,snapshot:s,persona:'p'}));
  unmixed(ordinary);assert.ok(ordinary.workingMemory.text.includes(safe));assert.deepEqual(ordinary.evidence,b);
  const lookup={scope:'memory',query:safe,reason:'定位旧经历',userSeqs:[1]};
  const found=JSON.parse(modelInput({batch:b,snapshot:s,persona:'p',historyRequest:lookup}));
  unmixed(found);assert.deepEqual(found.existingMemories.map(e=>e.text),[safe,sibling.text]);
  assert.deepEqual(found.existingMemories[0].citations,[{seq:30}]);assert.equal(found.existingMemories[0].reviewedTier,'cold');
  assert.equal(found.incidentCatalog.rows[0].reviewedDescription,safe);
  const draft={events:[{incident:label,citations:[{seq:1,quote:b.messages[0].text}],memory:null}],patterns:[],observations:[],relation:{delta:0}};
  const expanded=JSON.parse(modelInput({batch:b,snapshot:s,persona:'p',draft}));
  unmixed(expanded);assert.deepEqual(expanded.reviewHistoryExpansion.entries.map(e=>e.text),[safe,sibling.text]);
  const output=await runMaintenancePhase('generation',{batch:b,snapshot:s,persona:'p'},async req=>{
    unmixed(req.input);
    if(!req.pass)return {historyRequest:lookup};
    return {events:[{incidentRef:req.input.incidentCatalog.rows[0].ref,citations:[{seq:1,quote:b.messages[0].text}],memory:null}]};
  });
  assert.equal(output.events[0].incident,label);assert.equal(json(s),original);
});

test('withdrawing a memory also removes its old working text, evidence quotes, and incident label from maintenance lookups',()=>{
  const stale='错误自述旧稿',label='错归的旧事件标签',group=hash(label);
  const old={...memory('hidden',stale),incidentId:group},other=memory('keep','群里讲过的另一件事');
  const s=snapshot([old,other]);s.historyPins={[old.id]:{tier:'hidden',text:null}};
  s.reflections.events[old.id]={groupId:group,incident:label,citations:old.citations};
  s.workingMemory=stale;s.incidentLabels={[group]:label};
  const src=json(s);
  for(const extra of [{},{historyRequest:{scope:'memory',query:'旧稿',reason:'synthetic',userSeqs:[1]}},
    {draft:{events:[{incident:label,citations:[],memory:null}],patterns:[],observations:[],relation:{delta:0}}}]){
    const input=JSON.parse(modelInput({batch,snapshot:s,persona:'p',...extra}));
    assert.ok(!json(input).includes(stale));assert.ok(!json(input).includes(label));
    assert.ok(input.workingMemory.text.includes(other.text));
  }
  assert.equal(json(s),src);
});

test('ordinary delta maintenance carries the published fuzzy view, not the archive or unrelated rule history',()=>{
 const s=snapshot(Array.from({length:500},(_,i)=>memory(i)));s.workingMemory='- 一起看过潮汐，心里还留着喜悦 [亮]\n';s.workingMemoryCommit='a'.repeat(64);
 s.reflections.events={old:{groupId:s.entries[0].incidentId,sessionId:'archive',citations:[{seq:100,quote:'ARCHIVE QUOTE MUST NOT TRAVEL'}]}};
 s.reflections.patterns.old={key:'old',scope:'unrelated code task',rule:'old rule',support:[],counter:[],observations:[],status:'candidate'};
 s.relation={state:{affection:20,stage:'熟人'},dynamics:{decay:1},trail:[{why:'HISTORICAL RELATION EVENT'}],milestones:[]};const before=json(s),b={...batch,messages:[{seq:1,role:'user',text:'我去吃饭了'}]},d=JSON.parse(modelInput({batch:b,snapshot:s,persona:'full persona'}));
 assert.equal(d.workingMemory.text,s.workingMemory);assert.deepEqual(d.existingMemories,[]);assert.deepEqual(d.reflections.events,{});assert.deepEqual(d.reflections.patterns,{});assert.deepEqual(d.incidentCatalog.rows,[]);assert.equal(d.relation.trail,undefined);assert.deepEqual(d.relation.state,s.relation.state);assert.ok(!JSON.stringify(d).includes('ARCHIVE QUOTE'));assert.equal(json(s),before);
});

test('explicit semantic lookup expands remote complete attitude lineage and preserves all current evidence',async()=>{
 const label='银湾旅行',old={...memory('old','银湾看潮汐，喜悦留在心底'),incidentId:hash(label)},changed={...old,id:'old-v2',attitudeVersion:2,revisionOf:old.id,text:'银湾潮汐之行，喜悦里也有些遗憾',direction:'淡'},s=snapshot([old,changed,...Array.from({length:30},(_,i)=>memory(i))]);s.incidentLabels={[old.incidentId]:label};
 const b={...batch,messages:[{seq:1,role:'user',text:'还记得那片海滩等海水慢慢涨上来的那回吗？'}]},before=json(s),seen=[];
 const d=await runMaintenancePhase('generation',{batch:b,snapshot:s,persona:'完整人格'},async req=>{seen.push(req);assert.deepEqual(req.input.evidence,b);assert.equal(req.input.personaStyleData,'完整人格');if(!req.pass){assert.equal(req.input.existingMemories.length,0);return {historyRequest:{scope:'memory',query:'海滩 海水 涨潮 潮汐',reason:'需定位这次重提的旧事',userSeqs:[1]}};}assert.deepEqual(req.input.existingMemories.map(x=>x.text),[old.text,changed.text]);const ref=req.input.incidentCatalog.rows.find(r=>r.incident===label).ref;return {schema:1,review:'重提旧事',events:[{incidentRef:ref,citations:[{seq:1,quote:b.messages[0].text}],memory:null}],patterns:[],observations:[],relation:{delta:0,why:'无变化',citations:[]}};});
 assert.equal(seen.length,2);assert.equal(d.events[0].incident,label);assert.equal(json(s),before);
});

test('lookup is bounded, cannot import foreign evidence, and missing context never becomes an accepted empty draft',async()=>{
 const s=snapshot([]),i={batch,snapshot:s,persona:'p'};let calls=0;
 await assert.rejects(runMaintenancePhase('generation',i,async()=>{calls++;return {historyRequest:{scope:'memory',query:'missing',reason:'explicit missing context',userSeqs:[1]}};}),e=>e.code==='CONTEXT_LIMIT');assert.equal(calls,1);
 await assert.rejects(runMaintenancePhase('generation',i,async()=>({historyRequest:{scope:'memory',query:'x',reason:'wrong source',userSeqs:[999]}})),e=>e.code==='CONTEXT_LIMIT');
 const old=memory('a','紫晶钟楼'),ss=snapshot([old]);calls=0;
 await assert.rejects(runMaintenancePhase('generation',{...i,snapshot:ss},async()=>{calls++;return {historyRequest:{scope:'memory',query:'紫晶钟楼',reason:'bounded lookup',userSeqs:[1]}};}),e=>e.code==='CONTEXT_LIMIT');assert.equal(calls,2);
 await assert.rejects(runMaintenancePhase('review',{...i,draft:{events:[]}},async()=>({defer:'无法确认旧事主体'})),e=>e.code==='CONTEXT_LIMIT');
});

test('explicit locating terms supplement rather than replace current contextual search evidence',()=>{
 const s=snapshot([memory('old','远行时见到了海水漫上沙岸')]),b={...batch,messages:[{seq:1,role:'user',text:'海边涨潮那回呢？'},{seq:2,role:'assistant',text:'海水漫过沙滩时还很冷。'}]},before=json(s);
 assert.equal(JSON.parse(modelInput({batch:b,snapshot:s,persona:'p'})).existingMemories.length,0);
 const d=JSON.parse(modelInput({batch:b,snapshot:s,persona:'p',historyRequest:{scope:'memory',query:'涨潮 温暖 冷',reason:'核对旧事',userSeqs:[1]}}));
 assert.equal(d.existingMemories[0].text,s.entries[0].text);assert.equal(json(s),before);
});

test('review can request old rule evidence and a valid semantic rejection still rejects',async()=>{
 const s=snapshot([]),p={key:'check-files',scope:'核验文件',rule:'先核验原始文件',status:'candidate',version:1,support:[{sessionId:'old',groupId:'old',citations:[{seq:8,quote:'旧证据原话'}]}],counter:[],observations:[]};s.reflections.patterns[p.key]=p;
 const d={events:[{memory:{text:'他完成了核验'}}]},before=json(s);let calls=0;
 const v=await runMaintenancePhase('review',{batch,snapshot:s,persona:'p',draft:d},async req=>{calls++;if(!req.pass)return {historyRequest:{scope:'rules',query:'核验文件 check-files',reason:'需要检查旧规则定义',userSeqs:[1]}};assert.equal(req.input.data.reflections.patterns[p.key].rule,p.rule);return {accept:false,reason:'当前证据没有完成核验',findings:[{path:'events[0].memory.text',reason:'当前是旅行话题，未说完成核验'}]};});
 assert.equal(calls,2);assert.equal(v.accept,false);assert.equal(json(s),before);
});

test('relationship history is supplied only on an anchored explicit request',()=>{
 const s=snapshot([]);s.relation={state:{affection:20,stage:'熟人'},dynamics:{decay:1},trail:[{why:'old meaningful interaction'}],milestones:[]};
 const plain=JSON.parse(modelInput({batch,snapshot:s,persona:'p'})),expanded=JSON.parse(modelInput({batch,snapshot:s,persona:'p',historyRequest:{scope:'relation',query:'old interaction',reason:'核对重提关系事件',userSeqs:[1]}}));
 assert.equal(plain.relation.trail,undefined);assert.deepEqual(expanded.relation.trail,s.relation.trail);assert.deepEqual(plain.evidence,expanded.evidence);assert.deepEqual(plain.relation.state,expanded.relation.state);
});
test('irrelevant ledger growth stays bounded while an old relevant memory and exact persona/evidence survive',()=>{
 const target=memory('target','一起去紫晶钟楼旅行，记得当时的欢喜'),sizes=[];
 for(const n of [100,1000,10000]){
  const s=snapshot([target,...Array.from({length:n},(_,i)=>memory(i))]),before=json(s);
  for(let i=0;i<n;i++){s.reflections.events['e'+i]={groupId:hash('unused '+i),sessionId:'s'+i,citations:[{seq:1,quote:'Unrelated historical data'}]};s.state.relationEffects[hash('unused '+i)]={delta:1};}
  const full=json(s),input=JSON.parse(modelInput({batch,snapshot:s,persona:'完整人格，不删改',historyRequest:{scope:'memory',query:'紫晶钟楼',reason:'重提旧事',userSeqs:[1]}}));
  assert.equal(input.personaStyleData,'完整人格，不删改');assert.deepEqual(input.evidence,batch);assert.ok(input.existingMemories.some(e=>e.text===target.text));
  assert.ok(input.existingMemories.length<=RETRIEVAL_LIMITS.memoryRows);assert.ok(Object.keys(input.reflections.events).length<=24);assert.equal(Object.keys(input.priorRelationEffects).length,0);
  assert.equal(json(s),full);assert.ok(before.length>0);sizes.push(JSON.stringify(input).length);
 }
 assert.ok(Math.max(...sizes)<18000);assert.ok(Math.max(...sizes)-Math.min(...sizes)<2000,'no linear payload growth');
});
test('selected incident carries every attitude version without changing original directions or citations',()=>{
 const a=memory('a','紫晶钟楼旅行，当时很失落'),b={...memory('b','紫晶钟楼旅行，后来释然'),incidentId:a.incidentId,attitudeVersion:2,revisionOf:a.id,direction:'亮'};
 const entries=[a,...Array.from({length:100},(_,i)=>memory(i)),b],before=json(entries),p=retrieveHistory(entries,{events:{},patterns:{}},batch);
 assert.deepEqual(p.entries.filter(e=>e.incidentId===a.incidentId),[a,b]);assert.equal(json(entries),before);
});
test('review expands an exact incident missed by initial retrieval and preserves relation dedup effects',()=>{
 const label='rare dormant event',old={...memory('old','Quiet dormant keepsake'),incidentId:hash(label)},s=snapshot([old,...Array.from({length:100},(_,i)=>memory(i))]);s.incidentLabels={[old.incidentId]:label};s.state.relationEffects[old.incidentId]={delta:1};
 const initial=JSON.parse(modelInput({batch,snapshot:s,persona:'p'}));assert.ok(!initial.existingMemories.some(e=>e.text===old.text));
 const draft={events:[{incident:label,citations:[{seq:1,quote:batch.messages[0].text}],memory:null}],patterns:[],observations:[],relation:{delta:1,incident:label}};
 const expanded=JSON.parse(modelInput({batch,snapshot:s,persona:'p',draft,includeCitationCatalog:false}));
 assert.ok(expanded.reviewHistoryExpansion.entries.some(e=>e.text===old.text));assert.deepEqual(expanded.reviewHistoryExpansion.priorRelationEffects[old.incidentId],{delta:1});assert.equal(expanded.reviewHistoryExpansion.meta.draftExpansion,true);
 assert.deepEqual(expanded.existingMemories,initial.existingMemories,'review expansion preserves generation memory prefix');
 const unchanged=JSON.parse(modelInput({batch,snapshot:s,persona:'p',includeCitationCatalog:false}));const {reviewHistoryExpansion,...stable}=expanded;assert.deepEqual(stable,unchanged,'all pre-draft fields remain byte-stable');
});
test('exact original evidence identity finds history even if a draft renames its incident',()=>{
 const old=memory('old','Quiet dormant keepsake'),s=snapshot([old,...Array.from({length:100},(_,i)=>memory(i))]),id=makeEvidenceId(batch.libraryId,batch.sessionId,[1]);
 s.reflections.events[id]={groupId:old.incidentId,sessionId:batch.sessionId,citations:[{seq:1,quote:'prior literal'}]};
 const p=retrieveHistory(s.entries,s.reflections,batch,{draft:{events:[{incident:'incorrect-new-label',citations:[{seq:1,quote:batch.messages[0].text}]}]}});
 assert.ok(p.entries.some(e=>e.id===old.id));assert.ok(p.reflections.events[id]);
});
test('required lineage over budget blocks explicitly instead of silently dropping older attitudes',()=>{
 const label='many attitudes',entries=Array.from({length:40},(_,i)=>({...memory(i),incidentId:hash(label),attitudeVersion:i+1}));
 assert.throws(()=>retrieveHistory(entries,{events:{},patterns:{}},batch,{draft:{events:[{incident:label}]}}),e=>e.code==='CONTEXT_LIMIT');
});
test('same/changed cannot silently fork old memory identity by paraphrasing its label',()=>{
 const old={...memory('old'),incidentId:hash('紫晶钟楼之旅')};
 for(const attitude of ['same','changed']){
  assert.throws(()=>validateHistoryReferences({events:[{incident:'紫晶钟楼旅行',memory:{attitude}}]},[old]),/exact incident label/);
  assert.doesNotThrow(()=>validateHistoryReferences({events:[{incident:'紫晶钟楼之旅',memory:{attitude}}]},[old]));
 }
 assert.doesNotThrow(()=>validateHistoryReferences({events:[{incident:'新事件',memory:{text:'真实新经历'}}]},[old]));
});
test('invalid previous candidate schema can still reach generation repair without widening evidence',()=>{
 const s=snapshot([memory('a')]);
 for(const previousDraft of [{events:{},patterns:'invalid',observations:null},{events:[null,{incident:'x',citations:[null,{seq:1.5}]}],patterns:[null],observations:{}}]){
  const revision={previousDraft,feedback:'invalid draft schema'},input=JSON.parse(modelInput({batch,snapshot:s,persona:'p',revision}));
  assert.deepEqual(input.revision,revision);assert.deepEqual(input.evidence,batch);
 }
});
test('required rules retain definitions, counterevidence totals and full-source observation eligibility',()=>{
 const s=snapshot([]);for(let i=0;i<100;i++)s.reflections.patterns['rule-'+i]={key:'rule-'+i,scope:'Unrelated work',rule:'Unrelated behavior',status:'candidate',version:1,support:[],counter:[],observations:[]};
 const p=s.reflections.patterns['rule-0'];p.status='trial';p.trialAt=0;p.trialBatch='old';p.support=Array.from({length:100},(_,i)=>({sessionId:i===0?batch.sessionId:'old'+i,groupId:'g'+i,citations:[{seq:1,quote:'Long historical support'.repeat(30)}]}));p.counter=[{sessionId:'counter',groupId:'counter',citations:[{seq:1,quote:'Real counterevidence'}]}];
 const b={...batch,views:[{seq:1.5,commitId:'a'.repeat(64),trials:[{key:'rule-0',version:1}]}]},input=JSON.parse(modelInput({batch:b,snapshot:s,persona:'p'}));
 assert.equal(input.reflections.patterns['rule-0'].rule,p.rule);assert.equal(input.reflections.patterns['rule-0'].historyProjection.counterTotal,1);assert.equal(input.reflections.patterns['rule-0'].historyProjection.supportTotal,100);
 assert.ok(!input.observationEligibility.eligible.some(r=>r.key==='rule-0'));assert.match(input.observationEligibility.ineligible.find(r=>r.key==='rule-0').reason,/independent session/);
 assert.ok(input.historyRetrieval.patterns.omitted>0);
});
test('incremental input still commits against full history: remention reuses, changed attitude appends',()=>{
 const label='紫晶钟楼旅行',old={...memory('old','紫晶钟楼旅行，当时有些失落'),incidentId:hash(label),direction:'淡',lastSeen:'2026-01-01',mentions:[]},s=snapshot([old,...Array.from({length:40},(_,i)=>memory(i))]);
 const d={schema:1,review:'合成回归',events:[{incident:label,citations:[{seq:1,quote:batch.messages[0].text}],memory:{type:'shi',arousal:'中',direction:'淡',text:'紫晶钟楼那次旅行的失落',attitude:'same',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}],patterns:[],observations:[],relation:{delta:0,why:'无新增关系依据',citations:[]}};
 JSON.parse(modelInput({batch,snapshot:s,persona:'p',draft:d}));const before=json(s);
 const a=reduce(s,batch,d,{now:1792000002000,author:'synthetic/test'}),rows=raw=>raw.trim().split('\n').map(JSON.parse);
 assert.equal(rows(a.files['库/②模糊/条目.jsonl']).length,s.entries.length);
 d.events[0].memory={...d.events[0].memory,attitude:'changed',direction:'亮',text:'紫晶钟楼旅行，失落后逐渐释然'};
 const b=reduce(s,batch,d,{now:1792000002000,author:'synthetic/test'}),after=rows(b.files['库/②模糊/条目.jsonl']);assert.equal(after.length,s.entries.length+1);assert.equal(after[0].text,old.text);assert.equal(after[0].direction,'淡');assert.equal(after.at(-1).revisionOf,old.id);assert.equal(json(s),before);
});

test('local mentions use only original human evidence, current or recent picks, and a six-hour gap',()=>{
  assert.match(DRAFT_SYSTEM,/同场记录/);
  assert.doesNotMatch(REVIEW_SYSTEM,/同场记录/);
  const time=batch.messages[0].time, hour=3600000;
  const old={...memory('old'),incident:'紫晶钟楼旅行',createdAt:time-48*hour,lastEvidenceAt:time-6*hour,lastPickedAt:time-8*24*hour};
  const latest={...old,id:'latest',attitudeVersion:2};
  const state={...snapshot([old,latest]),publishedIds:['latest']};
  const result=lexicalMentions(state,batch);
  assert.deepEqual(result.map(h=>[h.entryId,h.seq]),[['latest',1]]);
  assert.deepEqual(lexicalMentions({...state,publishedIds:[]},batch),[]);
  assert.deepEqual(lexicalMentions({...state,historyPins:{latest:{tier:'hidden'}}},batch),[]);
  assert.deepEqual(lexicalMentions({...state,entries:[{...latest,lastEvidenceAt:time-6*hour+1}]},batch),[]);
  assert.deepEqual(lexicalMentions(state,{...batch,messages:batch.messages.map(m=>({...m,role:'assistant'}))}),[]);
  assert.deepEqual(lexicalMentions(state,batch,new Set([old.incidentId])),[]);
  const recent={...latest,lastPickedAt:time-7*24*hour};
  assert.equal(lexicalMentions({...state,publishedIds:[],entries:[recent]},batch).length,1);
  const group={...batch,transport:{group:true},messages:[{...batch.messages[0],speakers:[{speakerId:'member',text:'[引用 紫晶钟楼旅行] 好的'}],text:'[引用 紫晶钟楼旅行] 好的'}]};
  assert.deepEqual(lexicalMentions(state,group),[]);
  const noisy={...old,incident:'截图 发图 聊天 讨论 今天 昨天 他说 群友'};
  assert.deepEqual(lexicalMentions({...state,entries:[noisy],publishedIds:[old.id]},{...batch,messages:[{...batch.messages[0],text:noisy.incident}]}),[]);
  const tagged={...recent,incident:undefined,topics:['moonspire']};
  assert.equal(lexicalMentions({...state,entries:[tagged]},{...batch,messages:[{...batch.messages[0],text:'还记得 Moonspire 吗'}]}).length,1);
  latest.lastSeen=time+hour; // A delayed original can strengthen the trace without winding lastSeen back.
  const rows=Array.from({length:5},(_,i)=>({...recent,id:'e'+i,incidentId:'episode'+i}));
  assert.equal(lexicalMentions({...state,entries:rows},batch).length,3);
  const d={schema:1,review:'已看过原文',relation:{delta:0,why:'无变化',citations:[]},events:[],patterns:[],observations:[]};
  const next=reduce(state,batch,d,{now:time,author:'test'});
  const changed=next.files['库/②模糊/条目.jsonl'].trim().split('\n').map(JSON.parse);
  assert.equal(changed[1].repeats,1);
  assert.equal(Date.parse(changed[1].lastSeen),time+hour);
  assert.deepEqual(changed[1].mentionBatches,[batch.id]);
  assert.equal(changed[0].repeats,undefined);
});

test('owner working memory supplies a reusable incident ref without loading unrelated archives',async()=>{
  const old={...memory(7),incident:'incident 7'},other={...memory(8),incident:'incident 8'};
  const s=snapshot([old,other]);s.publishedIds=[old.id];s.incidentLabels={[old.incidentId]:old.incident,[other.incidentId]:other.incident};
  const plain={...batch,messages:[{seq:1,role:'user',text:'我改了通勤方式。'}]};
  const result=await runMaintenancePhase('generation',{batch:plain,snapshot:s,persona:'p'},async request=>{
    assert.deepEqual(request.input.incidentCatalog.rows.map(x=>x.incident),[old.incident]);assert.deepEqual(request.input.existingMemories,[]);
    return {events:[{incidentRef:request.input.incidentCatalog.rows[0].ref,memory:null}]};
  });
  assert.equal(result.events[0].incident,old.incident);
  const scoped={...s,ownerLibrary:false,reflections:{...s.reflections,aboutYou:{secret:{trait:'owner-only-privacy',status:'active',support:[],counter:[]}}}};
  const group=JSON.parse(modelInput({batch:{...plain,transport:{kind:'qq-channel',group:true}},snapshot:scoped,persona:'p'}));
  assert.equal(group.ownerProfileAllowed,false);
  assert.deepEqual(group.incidentCatalog.rows.map(x=>x.incident),[old.incident]);
  assert.deepEqual(group.reflections.aboutYou,{});
  assert.doesNotMatch(JSON.stringify(group),/owner-only-privacy/);
  assert.match(DRAFT_SYSTEM,/近 7 天.*incidentRef.*same.*changed/u);
});

test('explicit two-character recall finds a unique core, even for a split noun, without counting noise',()=>{
  const time=batch.messages[0].time,first=time-24*3600000;
  const old={...memory('meal'),incident:'河堤边新店晚餐约定及后续开销的讨论',lastSeen:first,createdAt:first,lastEvidenceAt:first};
  const query=(term,text,duplicate=false)=>{
    const one={...old,anchors:{keywords:{event:term}}},rows=duplicate?[one,{...one,id:'second',incidentId:'other'}]:[one];
    return lexicalMentions({...snapshot(rows),publishedIds:rows.map(x=>x.id)},{...batch,messages:[{seq:1,role:'user',time,text}]});
  };
  for(const word of ['烤肉','相亲','烧鸡','酒馆','战棋']){
    const recalled='还记得上次那个'+word+'吗';
    assert.deepEqual(query('晚餐 '+word+' 账单 预算',recalled).map(x=>x.entryId),[old.id],word);
    assert.equal(query(word,recalled,true).length,0,word);
    assert.equal(query(word,'我也喜欢'+word).length,0);
    assert.equal(query(word,'那个'+word+'看着不错').length,0);
  }
  for(const word of ['今天','昨天','聊天','那个','感觉','事情','问题','价格','之前','记得','安排'])
    assert.equal(query(word,'还记得上次那个'+word+'吗').length,0,word);
  assert.equal(query('烤肉 预算','烤肉预算变了').length,1);
});

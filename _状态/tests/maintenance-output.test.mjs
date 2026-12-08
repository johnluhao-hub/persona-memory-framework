import test from 'node:test';
import assert from 'node:assert/strict';
import {citationCatalog,resolveCitationRefs,parseMaintenanceOutput,validateVerdict,incidentCatalog,resolveIncidentRefs,validateGroundedVerdict,reviewEvidenceGuide,generationRepairGuide,resolveGeneratedAnchorText} from '../tools/runtime/maintenance-output.mjs';
import {validateDraft} from '../tools/runtime/domain.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {hash,json} from '../tools/runtime/storage.mjs';
import {makeEvidenceId,eventIdentity} from '../tools/runtime/source-provenance.mjs';
import {incidentLabels,projectHistory} from '../tools/runtime/maintenance-context.mjs';
import {DRAFT_SYSTEM,REVIEW_SYSTEM} from '../tools/runtime/prompts.mjs';
const batch=()=>({libraryId:'synthetic',sessionId:'synthetic',messages:[{seq:1,role:'user',text:'甲，乙\r\n保留错子\n'+ '龙😀'.repeat(200)},{seq:2,role:'assistant',text:'不是用户证据'}]});
const draft=()=>({schema:1,review:'合成校验',events:[{incident:'合成事件',citations:[{seq:1,quoteRef:'u1.1.0'}],memory:null}],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}});

test('only an authenticated group quoteRef resolves an ambiguous member line through review and admission',async()=>{
 const speakers=['送我[回复: 原话]拿来','送我','有人让他送我，还说拿来。','独有原话'].map((text,i)=>({speakerId:String(i),speakerName:'成员'+i,text}));
 const msg={seq:42,role:'user',speakers,text:speakers.map(r=>r.text).join('\n')};
 const b={...batch(),transport:{kind:'qq-channel',group:true},messages:[msg,{...msg,seq:43}]};
 const wire=(...rows)=>({...draft(),events:rows.map(c=>({incident:'发言',memory:null,citations:[c]}))});
 const refs=citationCatalog(b).rows.filter(r=>r.seq===42);
 const ref=i=>({seq:42,quoteRef:refs[i].quoteRef}),plain={seq:42,quote:'送我'};
 const d=resolveCitationRefs(b,wire(ref(0),ref(2))),e=d.events;
 assert.deepEqual(e.map(x=>x.citations[0]),[ref(0),ref(2)].map(c=>({...c,quote:'送我'})));
 assert.doesNotThrow(()=>validateDraft(b,d));
 const actualNames=reviewEvidenceGuide(b,d).events.map(x=>x.citationSpeakers[0].matches.map(s=>s.speakerName));
 assert.deepEqual(actualNames,[['成员0'],['成员1']]);
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 await runMaintenancePhase('review',{batch:b,draft:d,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'},async({system,input})=>{
   assert.match(system,/events\[\]\.citations 每项只有 \{seq,quote\}/);
   assert.deepEqual(input.draft.events.map(event=>event.citations),[[plain],[plain]]);
   assert.deepEqual(input.reviewEvidenceGuide.events.map(event=>event.citationSpeakers[0].matches.map(m=>m.speakerName)),actualNames);
   return {accept:true,reason:'两组引用均对应各自真实成员行。'};
 });
 assert.ok(d.events.every(event=>event.citations[0].quoteRef));
 assert.notEqual(eventIdentity(b,e[0].citations).id,eventIdentity(b,e[1].citations).id);
 const ordinary=resolveCitationRefs(b,wire(plain));
 assert.deepEqual(ordinary.events[0].citations,[plain]);
 assert.deepEqual(reviewEvidenceGuide(b,ordinary).events[0].citationSpeakers[0].matches.map(s=>s.speakerName),['成员0','成员1','成员2']);
 assert.deepEqual(eventIdentity(b,[plain]).memberLines,['42.s0.p0.l0','42.s1.l0','42.s2.l0']);
 assert.throws(()=>validateDraft(b,resolveCitationRefs(b,wire(ref(0),ref(1)))),/duplicate event.*42.s0.l0/);
 const reloaded=JSON.parse(JSON.stringify(d));assert.doesNotThrow(()=>validateDraft(b,reloaded));
 for(const bad of [{...plain,quoteRef:'u42.s7.0.0'},{...plain,quoteRef:ref(3).quoteRef},{...ref(0),seq:43,quote:'送我'}]){
   assert.throws(()=>validateDraft(b,wire(bad)),/invalid retained group citation.*events\[0\].citations\[0\].quoteRef/);
   assert.throws(()=>eventIdentity(b,[bad]),/invalid retained group citation/);
 }
 assert.throws(()=>resolveCitationRefs(b,wire({...ref(0),quote:'送我'})),/reference form permits exactly seq and quoteRef/);
 assert.deepEqual(resolveCitationRefs(b,wire(ref(4))).events[0].citations,[{seq:42,quote:'独有原话'}]);
 const owner=batch(),first=citationCatalog(owner).rows[0],c=resolveCitationRefs(owner,wire({seq:first.seq,quoteRef:first.quoteRef})).events[0].citations;
 assert.deepEqual(c,[{seq:first.seq,quote:first.quote}]);assert.equal(eventIdentity(owner,c).id,makeEvidenceId(owner.libraryId,owner.sessionId,[first.seq]));
 assert.throws(()=>validateDraft(owner,wire({...c[0],quoteRef:first.quoteRef})),/invalid retained group citation/);
 const previousDraft=wire({...plain,quoteRef:'u42.s7.0.0'});
 const repair={batch:b,revision:{previousDraft,feedback:'bad reference'},snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'合成人格'};
 const corrected=await runMaintenancePhase('generation',repair,async({input})=>{
   assert.deepEqual(input.generationContract.previousCitationSpeakers,[]);
   return wire(ref(0));
 });
 assert.doesNotThrow(()=>validateDraft(b,corrected));
 assert.throws(()=>reviewEvidenceGuide(b,previousDraft),/invalid retained group citation/);
});

test('catalog and submitted citations use quoteRef consistently, rejecting ref rather than silently renaming it',()=>{
 const b=batch(),catalog=citationCatalog(b),row=catalog.rows[0];assert.equal(typeof row.quoteRef,'string');assert.equal(Object.hasOwn(row,'ref'),false);
 const d=draft();d.events[0].citations=[{seq:row.seq,quoteRef:row.quoteRef}];assert.doesNotThrow(()=>validateDraft(b,resolveCitationRefs(b,d)));
 d.events[0].citations=[{seq:row.seq,ref:row.quoteRef}];const before=json(d);assert.throws(()=>resolveCitationRefs(b,d),e=>e.code==='REVISION'&&e.message.includes('events[0].citations[0].ref'));assert.equal(json(d),before);
 d.events[0].citations=[{seq:row.seq,quote:row.quote,ref:row.quoteRef}];assert.throws(()=>validateDraft(b,d),/unknown draft fields at events\[0\]\.citations\[0\]/);
});

test('partial group catalog rejects every shortened or unlisted reference and locates each original speaker without substituting a neighboring entry',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const group=(seq,count)=>{
   const speakers=Array.from({length:count},(_,i)=>({speakerId:String(i+10),speakerName:'合成',text:'行'+seq+'-'+i+'甲'.repeat(410)}));
   return {seq,role:'user',speakers,text:speakers.map(s=>s.text).join('\n')};
 };
 const b={...batch(),transport:{kind:'qq-channel'},messages:[group(10,20),group(20,1),{seq:30,role:'assistant',text:'不是用户证据'}]};
 const catalog=citationCatalog(b),listed=catalog.rows[0];
 const omitted=b.messages[0].speakers.findIndex((_,i)=>!catalog.rows.some(r=>r.quoteRef==='u10.s'+i+'.0.0'));
 assert.ok(omitted>0);assert.equal(catalog.rows.some(r=>r.seq===20),false);
 const wire=draft();
 wire.events[0].citations=[{seq:10,quoteRef:listed.quoteRef.slice(0,-2)},{seq:10,quoteRef:'u10.s'+omitted+'.0.0'}];
 wire.patterns=[{citations:[{seq:20,quoteRef:'u20.s0.0.0'}]}];
 wire.relation.citations=[{seq:30,quoteRef:listed.quoteRef}];
 const evidence=json(b),original=json(wire);
 const base={batch:b,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'};
 await assert.rejects(runMaintenancePhase('generation',base,async({input})=>{
   assert.equal(input.generationContract.citationFields.preferredForm,'literal');
   assert.deepEqual(input.citationCatalog.rows,catalog.rows);
   return wire;
 }),e=>{
   assert.equal(e.code,'REVISION');assert.equal(e.issue,'GENERATION_CITATION_REFERENCE');
   const lines=e.message.split('\n');
   assert.ok(lines[0].includes('events[0].citations[0].quoteRef (seq=10 speakerRow=s0)')&&lines[0].includes(listed.quoteRef));
   assert.ok(lines[1].includes('events[0].citations[1].quoteRef (seq=10 speakerRow=s'+omitted+')')&&lines[1].includes('no quoteRef is listed')&&!lines[1].includes(listed.quoteRef));
   assert.ok(lines[2].includes('patterns[0].citations[0].quoteRef (seq=20 speakerRow=s0)')&&lines[2].includes('use {seq,quote}'));
   assert.ok(lines[3].includes('relation.citations[0].quoteRef (seq=30)')&&lines[3].includes('no current user row'));
   assert.ok(!e.message.includes('甲甲'));return true;
 });
 assert.equal(json(wire),original);assert.equal(json(b),evidence);
 const literal=draft();literal.events[0].citations=[{seq:20,quote:'行20-0甲'}];
 validateDraft(b,resolveCitationRefs(b,literal));
 literal.events[0].citations[0].quote+='假';
 assert.throws(()=>validateDraft(b,resolveCitationRefs(b,literal)),/citation is not literal/);
});

test('generation contract supplies reminder and citation fields plus retained rejection context',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const previous={...draft(),observations:[{result:'not-assessed'}]},revision={previousDraft:previous,feedback:'JSON parse failed',semanticFeedback:{reason:'主体错归'}};let input;
 const empty={schema:3,review:'合成无事审阅',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}};
 await runMaintenancePhase('generation',{batch:batch(),snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic',revision},async request=>{input=request.input;return empty;});
 assert.ok(input.generationContract.observationFields.required.includes('reminded'));assert.deepEqual(input.generationContract.citationFields.reference,['seq','quoteRef']);assert.equal(input.revision.semanticFeedback.reason,'主体错归');assert.ok(input.generationContract.previousCandidateIssues.some(x=>x.path==='observations[0].reminded'));assert.equal(Object.hasOwn(previous.observations[0],'reminded'),false);
});

test('generation and independent review distinguish proposed actions from completed outcomes and preserve actor, recipient and object',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const candidate={schema:3,review:'合成无事审阅',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}};
 const base={batch:batch(),snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'};
 await runMaintenancePhase('generation',base,async({input})=>{
   assert.match(input.generationContract.sourceMeaning,/计划、意向、建议、估计或玩笑/);assert.match(input.generationContract.sourceMeaning,/接受者/);
   return candidate;
 });
 await runMaintenancePhase('review',{...base,draft:candidate},async({input})=>{
   assert.match(input.responseContract.sourceMeaning,/承诺和结果/);assert.match(input.responseContract.sourceMeaning,/说话人/);
   return {accept:true,reason:'合成空候选'};
 });
});

test('nonzero relationship feedback names its own required evidence without filling it or forcing zero',()=>{
 const b=batch(),d=resolveCitationRefs(b,draft());d.relation={delta:1,why:'合成关系变化候选',incident:'合成事件',citations:[]};const before=json(d);
 assert.throws(()=>validateDraft(b,d),e=>/empty citations at relation.citations/.test(e.message)&&/not inherited/.test(e.message));
 const guide=generationRepairGuide(d);assert.equal(guide.length,1);assert.equal(guide[0].path,'relation.citations');assert.equal(guide[0].delta,1);assert.equal(json(d),before);
 d.relation.citations=[{seq:1,quoteRef:'u1.1.0'}];assert.doesNotThrow(()=>validateDraft(b,resolveCitationRefs(b,d)));
 d.relation.citations=[{seq:2,quote:'不是用户证据'}];assert.throws(()=>validateDraft(b,d),/not literal human evidence/);
 d.relation.citations=[{seq:1,quote:'保留错字'}];assert.throws(()=>validateDraft(b,d),/not literal human evidence/);
 const zero=resolveCitationRefs(b,draft());assert.deepEqual(generationRepairGuide(zero),[]);assert.doesNotThrow(()=>validateDraft(b,zero));
 assert.match(DRAFT_SYSTEM,/上例relation仅展示delta=0/);
});

test('date-word diagnostics name every authored anchor field and leave original quoted evidence untouched',()=>{
 const b={libraryId:'synthetic',sessionId:'synthetic',messages:[{seq:1,role:'user',text:'它把昨天当今天，我说这不对。'}]};
 const d={...draft(),schema:2,events:[{incident:'日期误读讨论',citations:[{seq:1,quote:b.messages[0].text}],memory:{type:'shi',arousal:'弱',direction:'中',anchors:{schema:1,event:'他指出把“昨天”当“今天”的日期误读。',attitude:'我刚刚赞同纠正。',details:['我们最近讨论过它。']},evidence:{hasOutcome:false,confirmed:false,corrected:false}}}]};
 const before=json(d),issues=generationRepairGuide(d);assert.deepEqual(issues.map(x=>x.path),['events[0].memory.anchors.attitude','events[0].memory.anchors.details[0]']);assert.deepEqual(issues[0].terms,['刚刚']);
 const materialized=resolveGeneratedAnchorText(d);assert.throws(()=>validateDraft(b,materialized),e=>e.message.includes('authoringFields=')&&e.message.includes('anchors.details[0]')&&e.message.includes('anchors.attitude'));
 assert.equal(json(d),before);assert.equal(d.events[0].citations[0].quote,b.messages[0].text);
 const fixed=structuredClone(d);fixed.events[0].memory.anchors={schema:1,event:'他指出模型误解了相对日期。',attitude:'我赞同纠正。',details:['我们讨论了这种误读。']};
 assert.deepEqual(generationRepairGuide(fixed),[]);assert.doesNotThrow(()=>validateDraft(b,resolveGeneratedAnchorText(fixed)));
 assert.equal(fixed.events[0].citations[0].quote,b.messages[0].text,'relative words remain legal and verbatim in evidence');
 const legacy=structuredClone(materialized);delete legacy.events[0].memory.anchors;legacy.schema=1;assert.throws(()=>validateDraft(b,legacy),/timeless event expression/);
});

test('daily result guidance is shared, but no keyword rule automatically accepts a meal draft',()=>{
 for(const prompt of [DRAFT_SYSTEM,REVIEW_SYSTEM]){assert.match(prompt,/完成结果包括日常生活/);assert.match(prompt,/不凭“吃完”等关键词放行/);assert.match(prompt,/confirmed不因hasOutcome=true就自动为true/);}
 const x={draft:draft()},before=json(x.draft);
 assert.equal(validateGroundedVerdict({accept:true,reason:'合成独立复核：只确认吃完与负面评价'},{...x,requireComparison:true}).accept,true);
 assert.equal(json(x.draft),before,'a review validator never changes flags or semantics');
});

test('citation references preserve literal punctuation, original typos, Unicode and source bytes',()=>{
 const b=batch(),original=JSON.stringify(b),wire=draft(),before=JSON.stringify(wire),c=citationCatalog(b);
 assert.equal(c.omitted,0);assert.ok(c.rows.every(r=>r.seq===1&&r.quote.length<=480&&!/[\r\n]/.test(r.quote)&&b.messages[0].text.includes(r.quote)));
 assert.equal(c.rows.filter(r=>r.quoteRef.startsWith('u1.2.')).map(r=>r.quote).join(''),'龙😀'.repeat(200));
 const d=resolveCitationRefs(b,wire);assert.deepEqual(d.events[0].citations,[{seq:1,quote:'保留错子'}]);validateDraft(b,d);
 assert.equal(JSON.stringify(b),original);assert.equal(JSON.stringify(wire),before);
 assert.ok(citationCatalog(b,{budget:1}).omitted>0);assert.equal(citationCatalog(b,{budget:1}).rows.length,0);
});
test('references cannot cross users, invent evidence, override a quote or relax the internal schema',()=>{
 const b=batch();for(const cite of [{seq:2,quoteRef:'u1.1.0'},{seq:1,quoteRef:'u2.0.0'},{seq:1,quoteRef:'u1.1.0',quote:'伪造'},{seq:1,quoteRef:'u1.1.0',extra:true}]){
  const d=draft();d.events[0].citations=[cite];assert.throws(()=>resolveCitationRefs(b,d),e=>e.code==='REVISION');
 }
 const d=draft();d.events[0].citations=[{seq:1,quote:'甲、乙'}];const resolved=resolveCitationRefs(b,d);assert.equal(resolved.events[0].citations[0].quote,'甲、乙');assert.throws(()=>validateDraft(b,resolved),/citation is not literal/);
 assert.throws(()=>validateDraft(b,draft()),/unknown draft fields/);
});

test('channel catalog resolves only one original speaker, preserving duplicate names and literal label-like text',()=>{
 const speakers=[{speakerId:'11',speakerName:'同名',text:'甲，乙\n保留错子。'},{speakerId:'22',speakerName:'同名',text:'原话本来含[QQ 11 同名]。'},{speakerId:'33',speakerName:'今天',text:'龙😀'.repeat(200)}];
 const b={...batch(),transport:{kind:'qq-channel'},messages:[{seq:1,role:'user',speakers,text:speakers.map(s=>'[QQ '+s.speakerId+' '+s.speakerName+'] '+s.text).join('\n')}]},before=json(b),c=citationCatalog(b);
 assert.ok(c.rows.length>=5);assert.equal(new Set(c.rows.map(r=>r.quoteRef)).size,c.rows.length);
 for(const row of c.rows){assert.ok(speakers.find(s=>s.speakerId===row.speakerId).text.includes(row.quote));const wire=draft();wire.events[0].citations=[{seq:row.seq,quoteRef:row.quoteRef}];assert.doesNotThrow(()=>validateDraft(b,resolveCitationRefs(b,wire)));}
 assert.deepEqual(c.rows.filter(r=>r.speakerId==='33').map(r=>r.quote).join(''),speakers[2].text);
 assert.ok(c.rows.some(r=>r.quote==='原话本来含[QQ 11 同名]。'),'do not strip source text by regex');
 const old=draft();old.events[0].citations=[{seq:1,quoteRef:'u1.0.0'}];assert.throws(()=>resolveCitationRefs(b,old),/invalid citation reference/);
 const bad=draft();bad.events[0].citations=[{seq:1,quote:'[QQ 11 同名] 甲，乙'}];const candidate=json(bad);assert.throws(()=>validateDraft(b,bad),e=>/sourceSpeakerExamples/.test(e.message)&&!/sourceUserExcerpt/.test(e.message));assert.equal(json(bad),candidate);
 bad.events[0].citations[0].quote='甲，乙\n保留错子。';assert.throws(()=>validateDraft(b,bad),e=>e.message.includes('sourceLineExamples=["甲，乙","保留错子。"'));
 assert.equal(json(b),before);assert.equal(citationCatalog(b,{budget:1}).rows.length,0);
 assert.equal(citationCatalog({...b,messages:[{...b.messages[0],speakers:[]}]}).rows.length,0);
});


test('group repair and independent review receive the same literal citation matches even if historical feedback names a different participant',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const speakers=[{speakerId:'11',speakerName:'DeepSeek',text:'这项我来。收到。'},{speakerId:'22',speakerName:'deepseek',text:'收到。'}];
 const b={...batch(),transport:{kind:'qq-channel'},messages:[{seq:1,role:'user',speakers,text:speakers.map(s=>'[QQ '+s.speakerId+' '+s.speakerName+'] '+s.text).join('\n')}]};
 const d=draft();d.events[0].citations=[{seq:1,quote:'这项我来。'},{seq:1,quote:'收到。'}];
 const before=json({b,d}),input={batch:b,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'};
 const revision={previousDraft:d,semanticFeedback:{reason:'声称该 seq 都由 22 发出'}};
 const phases=[];let repair,review;
 await runMaintenancePhase('generation',{...input,revision},async req=>{phases.push(req.system);repair=req.input;return d;});
 const accepted={accept:true,reason:'合成独立复核通过'};
 assert.deepEqual(await runMaintenancePhase('review',{...input,draft:d},async req=>{phases.push(req.system);review=req.input;return accepted;}),accepted);
 for(const system of phases){
   assert.match(system,/role="user"[^。]*其他群成员/u);
   assert.match(system,/DeepSeek、deepseek、龙娘/u);
   assert.match(system,/只有 role="assistant" 的消息可证明当前助手/u);
 }
 const citations=review.reviewEvidenceGuide.events[0].citationSpeakers;
 assert.deepEqual(citations.map(c=>c.matches.map(s=>[s.speakerRef,s.speakerId])),[[['u1.s0','11']],[['u1.s0','11'],['u1.s1','22']]]);
 assert.deepEqual(repair.generationContract.previousCitationSpeakers,[{eventIndex:0,citations}]);
 assert.equal(repair.revision.semanticFeedback.reason,revision.semanticFeedback.reason);
 assert.match(repair.generationContract.groupSpeakerRule,/旧拒稿是待核实/);
 assert.deepEqual(review.responseContract.reject.findingFields,['path','reason']);
 assert.match(review.responseContract.groupSubjects,/第三人称明确写某位群友/);
 assert.equal(json({b,d}),before);
});

test('QQ event windows distinguish current assistant speech from member turns in order, with bounded current-source excerpts',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const messages=Array.from({length:48},(_,n)=>{
   const seq=n+1;
   if(seq%2===0)return {seq,role:'assistant',text:'助手第'+seq+'句：'+'确切原话😀'.repeat(35)};
   const speakers=[{speakerId:'31',speakerName:'甲',text:'这份演示是谁画的？'},{speakerId:'42',speakerName:'乙',text:'我转发的。'}];
   return {seq,role:'user',speakers,text:speakers.map(s=>'[QQ '+s.speakerId+' '+s.speakerName+'] '+s.text).join('\n')};
 });
 const b={...batch(),transport:{kind:'qq-channel'},messages},d=draft();
 d.events=[5,39].map(seq=>({incident:'合成事件'+seq,citations:[{seq,quote:'我转发的。'}],memory:null}));
 const args={batch:b,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'仅历史或角色说明里的文字'};
 let fresh,repair,review;
 await runMaintenancePhase('generation',args,async req=>{fresh=req.input.generationContract;return d;});
 await runMaintenancePhase('generation',{...args,revision:{previousDraft:d}},async req=>{repair=req.input.generationContract;return d;});
 const reply={accept:true,reason:'合成独立复核'};
 assert.deepEqual(await runMaintenancePhase('review',{...args,draft:d},async req=>{review=req.input;return reply;}),reply);
 const guide=review.reviewEvidenceGuide.groupAttribution;
 assert.deepEqual(repair.groupAttribution,guide);
 assert.deepEqual(guide.events.map(e=>e.seqs),[[3,4,5,6,7],[37,38,39,40,41]]);
 assert.deepEqual(guide.rows.filter(r=>r.role==='assistant').map(r=>r.seq),[4,6,38,40]);
 for(const row of guide.rows){
   if(row.role==='user'){assert.equal(row.speakerRows,2);assert.ok(!('excerpt' in row));continue;}
   assert.ok(row.truncated&&row.excerpt.length<=72&&messages[row.seq-1].text.startsWith(row.excerpt));
 }
 assert.ok(!JSON.stringify(guide).includes(args.persona));
 assert.equal(fresh.groupAttribution.rows.filter(r=>r.role==='assistant').length,6);
 assert.equal(fresh.groupAttribution.batch.omittedAssistantTurns,18);
 assert.equal(fresh.groupAttribution.rows.filter(r=>r.role==='user').length,8);
 assert.equal(review.responseContract.groupAttributionRule,fresh.groupAttributionRule);
 assert.match(fresh.groupAttributionRule,/冷关键词/);assert.match(fresh.groupAttributionRule,/转述/);
 assert.deepEqual(review.responseContract.accept.requiredFields,['accept','reason']);
});

test('nickname time words receive identity guidance without exempting time wording or altering old memory',()=>{
 const b={...batch(),transport:{kind:'qq-channel',group:true},messages:[{seq:1,role:'user',text:'[QQ 11 今天] 我做完训练了。',speakers:[{speakerId:'11',speakerName:'今天',text:'我做完训练了。'}]}]};
 const d=draft();d.schema=2;d.events[0].citations=[{seq:1,quote:'我做完训练了。'}];
 d.events[0].memory={type:'shi',arousal:'弱',direction:'中',text:'群友今天说做完了训练。',anchors:{schema:1,event:'群友今天说做完了训练。',attitude:'',details:[]},evidence:{hasOutcome:false,confirmed:false,corrected:false}};
 const before=json(d);assert.throws(()=>validateDraft(b,d),/timeless event expression/);assert.equal(json(d),before);
 d.events[0].memory.text=d.events[0].memory.anchors.event='群友QQ11说做完了训练。';assert.throws(()=>validateDraft(b,d),/events\[0\].memory.text 含群成员帐号/);
 d.events[0].memory.text=d.events[0].memory.anchors.event='群友「今天」说做完了训练。';assert.doesNotThrow(()=>validateDraft(b,d));
 d.events[0].memory.text=d.events[0].memory.anchors.event='群友「今天」说今天做完了训练。';assert.throws(()=>validateDraft(b,d),/timeless event/);
});
test('malformed generation and review outputs have separate repair paths, without guessing JSON',()=>{
 assert.deepEqual(parseMaintenanceOutput('```json\n{"a":1}\n```','generation'),{a:1});
 for(const raw of ['{}{}','{"a":','解释\n{}']){
  assert.throws(()=>parseMaintenanceOutput(raw,'generation'),e=>e.code==='REVISION');
  assert.throws(()=>parseMaintenanceOutput(raw,'review'),e=>e.code==='REVIEW_FORMAT');
 }
 for(const v of [{accept:'true',reason:'x'},{accept:true},{accept:true,reason:''},null])assert.throws(()=>validateVerdict(v),e=>e.code==='REVIEW_FORMAT');
 assert.equal(validateVerdict({accept:false,reason:'有真实语义问题',findings:[{path:'review',reason:'草稿把计划记作结果'}]},{draft:draft()}).accept,false);
});

test('generation identifies the still-open event without disclosing or changing source strings',()=>{
 const sensitive='synthetic private text "},{]\\ and [ punctuation';
 const event={incident:sensitive,citations:[],memory:{evidence:{confirmed:false}}};
 const row=JSON.stringify(event);
 const prefix='{"review":'+JSON.stringify('"events":[{')+',"events":[';
 const last=prefix+row+','+row.slice(0,-1)+'],"patterns":[]}';
 const next=prefix+row.slice(0,-1)+','+row+'],"patterns":[]}';
 for(const [raw,index,marker] of [[last,1,'closing the events array'],[next,0,'introduces the next event']]){
   assert.throws(()=>parseMaintenanceOutput(raw,'generation'),error=>error.code==='REVISION'&&error.issue==='GENERATION_EVENT_CLOSURE'&&error.message.includes('events['+index+']')&&error.message.includes(marker)&&!error.message.includes('synthetic private text'));
   assert.throws(()=>parseMaintenanceOutput(raw,'review'),error=>error.code==='REVIEW_FORMAT'&&error.issue===undefined);
 }
 for(const malformed of ['{"events":[{"memory":{"x":1]}','{"other":[{"events":[{"memory":null]}]}','{"events":[],"patterns":[{"x":2]}']){
   assert.throws(()=>parseMaintenanceOutput(malformed,'generation'),error=>error.code==='REVISION'&&error.issue===undefined);
 }
 assert.deepEqual(parseMaintenanceOutput(prefix+row+','+row+'],"patterns":[]}','generation').events,[event,event]);
});

test('an archived generic JSON error gets closure guidance on fresh generation with the same evidence',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const b=batch(),d=draft(),base={batch:b,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'};
 const feedback="generation response is not one valid JSON object: Expected ',' or '}' after property value in JSON at position 987";
 for(const revision of [null,{previousDraft:null,feedback}]){
   const before=json(b);
   const out=await runMaintenancePhase('generation',{...base,revision},async({input})=>{
     assert.match(input.generationContract.eventSerialization,/结束本事件/);
     assert.match(input.generationContract.eventSerialization,/memory、citations、incident/);
     assert.equal(input.generationContract.citationFields.preferredForm,'either');
     if(revision){assert.equal(input.revision.feedback,feedback);assert.ok(input.generationContract.jsonSyntaxRetry.includes('"incident":"甲"},{"memory":'));}
     else assert.equal(input.generationContract.jsonSyntaxRetry,undefined);
     return d;
   });
   assert.equal(out.events.length,1);assert.equal(json(b),before);
 }
});
test('system draft example is strict JSON, ends each event with its scalar identity, and distinguishes fresh extraction from revision',()=>{
 const line=DRAFT_SYSTEM.split('\n').find(s=>s.startsWith('{"schema":3,"review":'));
 const example=parseMaintenanceOutput(line,'generation');
 assert.deepEqual(example.events.map(Object.keys),[['memory','citations','incident'],['memory','citations','incident']]);
 assert.equal(example.events[1].memory,null);
 const b={libraryId:'synthetic',sessionId:'sample',messages:[{seq:12,role:'user',text:'我们一起调试项目。'},{seq:18,role:'user',text:'把文件名改一下。'}]};
 validateDraft(b,resolveGeneratedAnchorText(example));
 assert.deepEqual(example.patterns,[]);assert.deepEqual(example.observations,[]);assert.deepEqual(example.relation.citations,[]);
 const nonzero=JSON.parse(DRAFT_SYSTEM.match(/上例relation[^\n]*?例如 (\{.*?\]\})。/u)[1]);
 validateDraft({...b,messages:[{seq:7,role:'user',text:'这次我愿意信任你。'},...b.messages]},{...resolveGeneratedAnchorText(example),relation:nonzero});
 assert.match(DRAFT_SYSTEM,/sourceGroundedRegeneration 为 true，或本次没有提供 previousDraft，须从本批固定原文重新提取/);
 assert.match(DRAFT_SYSTEM,/只有普通修订分支实际提供 previousDraft/);
 assert.doesNotMatch(DRAFT_SYSTEM,/revision若存在，须根据其中反馈修订/);
});
test('the new reviewer wire rejects prior protocol fields without authorizing a verdict',()=>{
 for(const raw of [{accept:true,reason:'理由',anchorChecks:[]},{accept:false,reason:'理由',findings:[{path:'review',reason:'事实错归',comparison:{}}]}]){
   assert.throws(()=>validateVerdict(raw,{draft:draft()}),e=>e.code==='REVIEW_FORMAT');
 }
});
test('old incident references copy only verified labels while keeping semantic and lineage gates',()=>{
 const label='紫晶钟楼之旅',id=hash(label.toLowerCase()),rows=[{id:'original',incidentId:id,incident:label}],original=json(rows),catalog=incidentCatalog(rows);
 const wire={events:[{incidentRef:'old0',citations:[{seq:1,quote:'原话'}],memory:{attitude:'changed',text:'新态度'}}],patterns:[],relation:{delta:0}},before=json(wire),resolved=resolveIncidentRefs(wire,catalog);
 assert.equal(resolved.events[0].incident,label);assert.equal(resolved.events[0].incidentRef,undefined);assert.equal(resolved.events[0].memory.text,'新态度');assert.equal(json(wire),before);assert.equal(json(rows),original);
 for(const event of [{incidentRef:'unknown'},{incidentRef:'old0',incident:'假标签'}])assert.throws(()=>resolveIncidentRefs({events:[event]},catalog),e=>e.code==='REVISION');
 assert.equal(incidentCatalog([{incidentId:id,incident:'同义改名'}]).rows.length,0);
 assert.equal(incidentCatalog(rows,{}, {},{budget:1}).rows.length,0);
 const altered=structuredClone(catalog);altered.rows[0].incident='篡改';assert.throws(()=>resolveIncidentRefs(wire,altered),e=>e.code==='REVISION');
});

test('an empty incident catalog offers no old reference; the rejected field and bounded-lookup alternative remain explicit',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const d=draft();delete d.events[0].incident;d.events[0].incidentRef='old0';
 const before=json(d),base={batch:batch(),snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{relationEffects:{}}},persona:'synthetic'};
 await assert.rejects(runMaintenancePhase('generation',base,async({input})=>{
   assert.equal(input.incidentCatalog.rows.length,0);assert.match(input.generationContract.incidentIdentity,/historyRequest/);return d;
 }),e=>e.code==='REVISION'&&e.issue==='GENERATION_INCIDENT_REFERENCE'&&e.message.includes('events[0].incidentRef')&&e.message.includes('zero incidentRef'));
 assert.equal(json(d),before);
});

test('a rejection locates its concrete field without a second copy of source and draft',()=>{
 const d=draft(),v={accept:false,reason:'归属错误',findings:[{path:'events[0].incident',reason:'把群员的建议写成助手做过的事'}]};
 assert.deepEqual(validateVerdict(v,{draft:d}),v);
 for(const findings of [[],[{path:'events[19].incident',reason:'某件事'}],[{path:'review',reason:''}]]){
   assert.throws(()=>validateVerdict({...v,findings},{draft:d}),e=>e.code==='REVIEW_FORMAT');
 }
});
test('review guide points to surrounding source turns without inventing evidence or changing narration',()=>{
 const b={messages:Array.from({length:8},(_,i)=>({seq:10+i,role:i%2?'assistant':'user',text:'original '+i}))},d={events:[{citations:[{seq:14,quote:'original 4'}]}]},original=json({b,d}),g=reviewEvidenceGuide(b,d);
 assert.deepEqual(g.events[0].contextSeqs,[12,13,14,15,16]);assert.match(g.narrator,/我 refers to assistant/);assert.equal(json({b,d}),original);
 const changed={events:[{citations:d.events[0].citations,memory:{attitude:'changed'}}]},guide=reviewEvidenceGuide(b,changed);
 assert.equal(guide.events[0].attitude.owner,'current persona, not user');assert.deepEqual(guide.events[0].attitude.currentAssistantSeqs,[11,13,15,17]);assert.match(guide.events[0].attitude.rule,/No automatic acceptance/);assert.equal(g.events[0].attitude,undefined);
});

test('historical incident labels are recovered only from matching accepted evidence and hashes',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'incident-preimage-')),label='Synthetic Stable Incident',group=hash(label.toLowerCase()),sessionId='session-test',libraryId='synthetic-library',id=makeEvidenceId(libraryId,sessionId,[1]),d={events:[{incident:label,citations:[{seq:1,quote:'原话'}]}]},draftHash=hash(json(d));
 const file=path.join(root,'_状态/运行时/jobs/batch/accepted.json');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,json({draft:d,draftHash,verdict:{accept:true}}));
 const state={identity:{libraryId},receipts:{batch:{sessionId,draftHash},legacy:{}}},r={events:{[id]:{sessionId,groupId:group,batchId:'batch'}}};
 const original=fs.readFileSync(file);assert.equal(incidentLabels(root,state,r)[group],label);assert.deepEqual(fs.readFileSync(file),original);
 assert.equal(incidentLabels(root,{...state,receipts:{batch:{sessionId,draftHash:'wrong'}}},r)[group],undefined);
 assert.equal(incidentLabels(root,state,{events:{[id]:{sessionId,groupId:'wrong',batchId:'batch'}}})[group],undefined);
 assert.equal(incidentLabels(root,{identity:{libraryId},receipts:{}},{events:{x:{groupId:group,incident:label}}})[group],label);
});

test('large history projection preserves every memory text and attitude lineage, all pattern gates and original sources',()=>{
 const entries=Array.from({length:250},(_,i)=>({id:'memory-'+i,text:'合成的经历与当时态度'+i,incidentId:'group-'+i,attitudeVersion:2,revisionOf:'old-'+i,direction:'亮',occurredAt:'2026-10-20',lastSeen:'2026-10-21',citations:[{seq:i,quote:'原文'.repeat(240)}]}));
 const r={events:Object.fromEntries(entries.map((e,i)=>['event-'+i,{groupId:e.incidentId,sessionId:'old-session-'+i,citations:e.citations}])),patterns:{trial:{key:'trial',scope:'合成任务',rule:'合成行为',status:'trial',version:3,trialAt:10,support:[{sessionId:'source',groupId:'past',citations:[{seq:1,quote:'旧支持原话'}]}],counter:[],observations:[{sessionId:'other',result:'fail',scenario:'in-scope',quote:'旧行为原话',reason:'旧原因'}]}}},b={sessionId:'new-session',messages:[{seq:200,role:'user',text:'合成的新任务'}]},original=json({entries,r,b});
 const p=projectHistory(entries,r,b);assert.equal(p.meta.mode,'bounded-history');assert.deepEqual(p.entries.map(e=>[e.text,e.direction,e.attitudeVersion]),entries.map(e=>[e.text,e.direction,e.attitudeVersion]));assert.equal(new Set(p.entries.map(e=>e.id)).size,entries.length);assert.ok(p.entries.every(e=>e.revisionOf!==e.id));
 assert.ok(p.meta.events.omitted>0);assert.ok(p.meta.memoryQuotes.included<=8);assert.equal(p.reflections.patterns.trial.rule,r.patterns.trial.rule);assert.equal(p.reflections.patterns.trial.version,3);assert.equal(p.reflections.patterns.trial.observations[0].result,'fail');assert.equal(typeof p.reflections.patterns.trial.support[0].sessionId,'string');assert.equal(json({entries,r,b}),original);
 for(const e of p.historicalEvidence)for(const cite of e.citations)assert.ok(entries.some(x=>x.citations.some(c=>c.seq===cite.seq&&c.quote===cite.quote)));
 const different=projectHistory(entries,r,{...b,messages:[{seq:201,role:'user',text:'当时态度249'}]});assert.deepEqual(different.entries,p.entries,'query-dependent evidence must not break the stable memory prefix');
});

test('group citations and catalog references use only the member’s own words, without joining around a reply',()=>{
 const group={...batch(),transport:{kind:'qq-channel',group:true}};
 const speakers=[{speakerId:'1',speakerName:'甲',text:'前句[引用 乙：[图片]那个约定]后句'},{speakerId:'2',speakerName:'乙',text:'我另有意见'}];
 group.messages=[{seq:1,role:'user',text:speakers.map(s=>s.text).join('\n'),speakers},{seq:2,role:'assistant',text:'只在助手话里'}];
 const d=draft();const cite=(seq,quote)=>{d.events[0].citations=[{seq,quote}];return ()=>validateDraft(group,d);};
 for(const bad of ['那个约定','前句后句','前句[引用','后句我另有意见',' 前句'])assert.throws(cite(1,bad),/literal human evidence/);
 assert.throws(cite(2,'只在助手话里'),/literal human evidence/);
 for(const q of ['前句','后句','我另有意见'])assert.doesNotThrow(cite(1,q));
 const catalog=citationCatalog(group);
 assert.deepEqual(catalog.rows.map(row=>row.quote),['前句','后句','我另有意见']);
 for(const row of catalog.rows){d.events[0].citations=[{seq:1,quoteRef:row.quoteRef}];assert.doesNotThrow(()=>validateDraft(group,resolveCitationRefs(group,d)));}
 const missing=structuredClone(group);delete missing.messages[0].speakers;
 assert.deepEqual(citationCatalog(missing).rows,[]);
 d.events[0].citations=[{seq:1,quote:'前句'}];assert.throws(()=>validateDraft(missing,d),/literal human evidence/);
});
test('a real group event and a newly expressed first-person impression travel through the ordinary admission contract',async()=>{
 const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
 const speakers=[{speakerId:'3',speakerName:'木槿',text:'我折了纸船，想让它漂起来。'}];
 const b={...batch(),transport:{kind:'qq-channel',group:true},messages:[{seq:1,role:'user',text:speakers[0].text,speakers}]};
 const wire={...draft(),schema:3,events:[{incident:'折纸船',citations:[{seq:1,quote:'我折了纸船'}],memory:{type:'shi',arousal:'弱',direction:'亮',evidence:{hasOutcome:false,confirmed:false,corrected:false},anchors:{schema:2,event:'群友木槿折了一只纸船。',attitude:'我挺喜欢这点童心。',details:[],warm:'木槿折了纸船，我喜欢这点童心。',keywords:{event:'木槿折纸船',attitude:'喜欢童心'}}}}]};
 const args={batch:b,snapshot:{entries:[],reflections:{events:{},patterns:{}},relation:null,state:{}},persona:'珍视游戏和童心。'},calls=[];
 const d=await runMaintenancePhase('generation',args,async request=>{calls.push(request.kind);assert.match(request.system,/15～50/);return wire;});
 validateDraft(b,d);
 const v=await runMaintenancePhase('review',{...args,draft:d},async request=>{
   calls.push(request.kind);assert.deepEqual(request.input.anchorPreviews[0].views.map(x=>x.tier),['hot','warm','cold']);
   assert.match(request.system,/无需事先在助手回复里逐字出现/);
   assert.deepEqual(request.input.data.evidence.messages,b.messages);
   assert.deepEqual(request.input.responseContract.accept.requiredFields,['accept','reason']);
   return {accept:true,reason:'折船人归属正确，喜欢童心是人格自己的印象。'};
 });
 assert.equal(v.accept,true);assert.deepEqual(calls,['generation','review']);
 for(const changes of [{relation:{...wire.relation,delta:1}},{patterns:[{}]},{observations:[{}]}]){
  assert.throws(()=>validateDraft(b,{...d,...changes}),/cannot change owner relationship/);
 }
});

test('group narratives block account numbers field by field, with an exception for actual quoted speech',async()=>{
 const {assertGroupNarratives,batchMemberNames}=await import('../tools/runtime/qq-channel.mjs');
 const id='23456789',b={transport:{kind:'qq-channel',group:true},messages:[{role:'user',speakers:[{speakerId:id,speakerName:id,text:'原句号码是'+id},{speakerId:'44',speakerName:'今天休息',text:'好'}]}]};
 assert.deepEqual(batchMemberNames(b,{[id]:'微风'}),{[id]:'群友 微风','44':'群友「今天休息」'});
 assert.equal(batchMemberNames(b)[id],'那位群友');
 for(const [field,mem] of [['text',{text:id}],['event',{anchors:{event:'群友<'+id+'>'}}],['attitude',{anchors:{attitude:id}}],['details',{anchors:{details:[id]}}],['warm',{anchors:{warm:id}}],['keywords.event',{anchors:{keywords:{event:id}}}],['keywords.attitude',{anchors:{keywords:{attitude:id}}}]]){
  assert.throws(()=>assertGroupNarratives(mem,b,{},'memory'),e=>e.message.includes(field)&&e.message.includes('群成员帐号'));
 }
 for(const text of ['群友说「原句号码是'+id+'」。','我记得那本书花了12000元。','型号 AX10000。'])assert.doesNotThrow(()=>assertGroupNarratives({text},b,{},'memory'));
 for(const text of ['空降的陌生号码 87654321','“编出来的'+id+'”','「原句号码是'+id])assert.throws(()=>assertGroupNarratives({text},b,{},'memory'),/群成员帐号/);
 assert.doesNotThrow(()=>assertGroupNarratives({text:id},{...b,transport:{kind:'qq-owner-private'}},{},'memory'));
});
test('group projections use the latest usable scoped card, preserve ledger and hide identifying metadata',async()=>{
 const {groupDirectory,projectGroupWording}=await import('../tools/runtime/qq-channel.mjs');
 const {publicExpression}=await import('../tools/runtime/reconstruction.mjs');
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'group-cards-'));
 try{
  const id='34567890',cfg={libraryId:'fixture',qqChannel:{key:'group:1'}};
  for(const [n,card,time,audience] of [['a','旧名',1,'group:1'],['b','明天再聊',3,'group:1'],['c',id,4,'group:1'],['d','别群卡',9,'group:2'],['e','较早卡',2,'group:1']]){
   const dir=path.join(root,'_状态/运行时/jobs',n);fs.mkdirSync(dir,{recursive:true});
   fs.writeFileSync(path.join(dir,'evidence.json'),JSON.stringify({libraryId:'fixture',transport:{group:true,audience},messages:[{speakers:[{speakerId:id,speakerName:card,time}]}]}));
  }
  const names=groupDirectory(root,cfg),entry={id:'entry',text:'发言人<'+id+'>和'+id+'说好，密码还是765432。',topics:[id]};
  assert.equal(names[id],'明天再聊');assert.equal(groupDirectory(root,{libraryId:'other'}),null);
  const item=publicExpression(projectGroupWording(entry,names),Date.now());
  assert.equal(item.text,'群友「明天再聊」和群友「明天再聊」说好，密码还是765432。');
  assert.equal(item.groupLabels,undefined);assert.ok(!JSON.stringify(item).includes(id));assert.ok(entry.text.includes(id));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

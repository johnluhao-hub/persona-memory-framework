import {assertGroupNarratives,projectGroupWording} from './qq-channel.mjs';
import {assertBehaviorAssessment,canPromote,memoryAdmissionIssue} from './maintenance-contract.mjs';
import {validateSupplement} from './qq-evidence-repair.mjs';
import {eventIdentity,groupQuoteLines,literalQuoteSources,eventTimeIssues} from './source-provenance.mjs';
import {hash,json} from './storage.mjs';
import {applyUpdate,validateRelation,defaultRelation} from '../relation.mjs';
import {selectBudgeted,makeSeededRng,localIso,toMs,eventWords,isEventWord,CHAR_BUDGET,MENTION_CAP} from '../memory-select.mjs';
import {isAboutYou} from '../render-2.mjs';

import {buildView,buildShards,renderView} from './view.mjs';
import {recentMood} from './runtime-policy-view.mjs';
import {validateAnchorDecision,admitAnchors,ANCHOR_DRAFT_SCHEMA} from './fuzzy-anchors.mjs';
import {decorateEntries} from './reconstruction.mjs';

function text(v,label,max=300){if(typeof v!=='string'||!v.trim()||v.length>max||/[\r\n\x00-\x08]/.test(v))throw Error('invalid '+label);return v.trim();}
function keys(obj,allowed,at='draft'){
  if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error('unknown draft fields at '+at+': expected object');
  const extra=Object.keys(obj).filter(k=>!allowed.includes(k));
  if(extra.length)throw Error('unknown draft fields at '+at+': '+extra.join(', ')+'; allowed: '+allowed.join(', ')
    +(/^events\[\d+\]$/.test(at)&&extra.includes('attitude')?'; attitude belongs inside memory; when memory is null omit attitude':'')
    +(extra.includes('ref')&&/citations\[\d+\]$/.test(at)?'; submit {seq,quoteRef} from citationCatalog or {seq,quote}; ref is not a submitted citation field':''));
}
function list(v,max=8,at='draft array'){if(!Array.isArray(v)||v.length>max)throw Error('invalid array at '+at+': required array with at most '+max+' items; use [] when empty');return v;}
function citations(batch,cites,at='citations'){
  const rows=list(cites,12,at);if(!rows.length)throw Error('empty citations at '+at+(at==='relation.citations'?'; nonzero relation.delta requires at least one literal current-user citation in relation.citations itself; events[].citations are not inherited. Use a current citationCatalog quoteRef or exact quote supporting the claimed change; do not force delta=0 or invent evidence to bypass review.':''));
  return rows.map((c,i)=>{
    keys(c,typeof c?.quote==='string'?['seq','quote','quoteRef']:['seq','quote'],at+'['+i+']');const m=batch.messages.find(m=>m.seq===c.seq&&m.role==='user');let q;
    try{text(c.quote,'quote at '+at+'['+i+'].quote; use a literal single-line substring of 1-500 characters',500);q=c.quote;}
    catch(error){
      if(m&&typeof c.quote==='string'&&/[\r\n]/.test(c.quote))error.message+='; quoteContainsLineBreak=true; copy a contiguous substring from ONE original line, not the whole multiline message; do not join lines or replace newline with spaces; sourceLineExamples='+JSON.stringify(literalQuoteSources(m,{group:batch.transport?.group===true}).flatMap(s=>s.text.split(/\r?\n/)).filter(s=>s.trim()).slice(0,3).map(s=>s.slice(0,180)));
      throw error;
    }
    const sources=literalQuoteSources(m,{group:batch.transport?.group===true});
    if(!sources.some(source=>source.text.includes(q))){
      // Diagnostic only: never repair a quote or accept normalized punctuation.
      // A concrete source excerpt prevents revisions from copying a false
      // "already fixed" claim out of their own previous review text.
      let detail='seq is not a user message';
      if(m){
        const anchor=q.slice(0,12),start=Math.max(0,m.text.indexOf(anchor));
        const excerpt=m.text.slice(start,start+180);
        detail='quote must be an exact substring of that user text; submittedQuote='+JSON.stringify(q)+'; sourceUserExcerpt='+JSON.stringify(excerpt)+'; sourceExcerptComplete='+(start===0&&excerpt.length===m.text.length)+'; copy a single-line literal substring from evidence.messages, preserving punctuation, whitespace and original typos; do not normalize comma/dunhao or claim fixed without changing submitted JSON';
      }
      if(Array.isArray(m?.speakers))detail='quote must be an exact single-speaker substring of evidence.messages[].speakers[].text; submittedQuote='+JSON.stringify(q)+'; sourceSpeakerExamples='+JSON.stringify(sources.slice(0,3).map(s=>({speakerId:s.speakerId,speakerName:s.speakerName,text:s.text.slice(0,180),complete:s.text.length<=180})))+'; reply/forward headers and transport speaker labels are not the member’s own words; use the current citationCatalog quoteRef or copy only the actual speaker text. Do not join speakers, normalize punctuation or strip a label from stored evidence; examples may be partial, read the full speakers array';
      throw Error('citation is not literal human evidence at '+at+'['+i+'].quote: seq='+String(c.seq)+'; '+detail+'; allowed user seqs='+JSON.stringify(batch.messages.filter(x=>x.role==='user').map(x=>x.seq).slice(0,24)));
    }
    if(Object.hasOwn(c,'quoteRef'))groupQuoteLines(batch,c,at+'['+i+']');
    return c;
  });
}
export function validateDraft(batch,d,{newAdmission=false,ownerLibrary=true,reflections,groupNames}={}){
  keys(d,['schema','review','events','patterns','observations','aboutYou','relation']);
  if(![1,2,ANCHOR_DRAFT_SCHEMA].includes(d.schema))throw Error('draft schema mismatch');text(d.review,'review',1000);
  if(batch.transport?.kind==='qq-channel'&&(d.relation?.delta!==0||d.patterns?.length!==0||d.observations?.length!==0))throw Error('QQ channel memory cannot change owner relationship or adaptation rules');
  const seen=new Set(),usedLines=new Set();
  for(const [i,e] of list(d.events,5,'events').entries()){
    keys(e,['incident','citations','memory'],'events['+i+']');text(e.incident,'incident',100);
    citations(batch,e.citations,'events['+i+'].citations');
    const {id,physicalLines}=eventIdentity(batch,e.citations);
    const repeated=physicalLines.find(line=>usedLines.has(line));
    if(seen.has(id)||repeated)throw Error('duplicate event at events['+i+']: '+(repeated?'already cited member line '+repeated:'same set of human seqs')+'; merge the same utterance or use genuinely different member lines for separate topics. For ambiguous excerpts quote enough original words to locate the actual line.');
    seen.add(id);for(const line of physicalLines)usedLines.add(line);
    if(e.memory!==null){
      if(newAdmission&&batch.transport?.group===true)evidenceClock(batch,e.citations);
      const m=e.memory;keys(m,['type','arousal','direction','text','evidence','attitude','topics','anchors','anchorHold'],'events['+i+'].memory');
      for(const [key,allowed] of Object.entries({type:['ren','shi','tai'],arousal:['弱','中','强'],direction:['亮','中','淡']}))if(!allowed.includes(m[key]))throw Error('invalid memory category at events['+i+'].memory.'+key+': received '+JSON.stringify(m[key])+'; allowed '+JSON.stringify(allowed)+'; correct this field from the actual evidence, never guess an alias or rewrite old memory');
      // 同一 incident 的新态度是独立版本，不是新事件；这个标记只声明「这次是不是新态度」，
      // 不改变摘要正文本身。省缺时由 domain 按方向差异推断。
      if(m.attitude!==undefined&&!['same','changed'].includes(m.attitude))throw Error('invalid attitude marker');
      // 新证据的**显式可选**多主题关联：模型/受控生成明确说了这条属于哪几条线才写，没写就是 unknown。
      // 不回填旧条目、不从正文猜、也不复制成多条经历。
      if(m.topics!==undefined){list(m.topics,3,'events['+i+'].memory.topics');m.topics=m.topics.map(t=>text(t,'memory topic',40));}
      text(m.text,'memory',250);
      assertGroupNarratives(m,batch,groupNames,'events['+i+'].memory');
      if(newAdmission&&m.anchors?.schema!==2)throw Error('events['+i+'].memory needs anchors.schema:2 for a new short memory; summarize the recognizable event and the persona’s impression, keeping subject, conditions and negation. Exact detail stays in the source.');
      validateAnchorDecision(m,{required:[2,3].includes(d.schema),keywordRequired:d.schema===ANCHOR_DRAFT_SCHEMA,path:'events['+i+'].memory'});
      const detail=memoryAdmissionIssue(m.text);if(detail)throw Error('events['+i+'].memory.text: low-resolution admission rejected '+detail+'; preserve the recognizable event and the persona’s own impression, leave implementation details in source/③; do not invent feelings or delete a real experience to bypass review');
      const timeIssues=eventTimeIssues(batch,e,'events['+i+'].memory');
      if(timeIssues.length)throw Error('memory must use timeless event expression at '+timeIssues[0].path+': contains '+JSON.stringify(timeIssues[0].terms[0])+'; authoringFields='+JSON.stringify(timeIssues)+'; use date-independent wording outside quotations. Preserve the actual event, speaker and verbatim citations.');
      if(/<!--|-->|^about-him-/.test(m.text))throw Error('invalid markup at events['+i+'].memory.text');
      keys(m.evidence,['hasOutcome','confirmed','corrected'],'events['+i+'].memory.evidence');
      const invalidEvidence=['hasOutcome','confirmed','corrected'].filter(k=>typeof m.evidence[k]!=='boolean');
      if(invalidEvidence.length)throw Error('invalid memory evidence: '+invalidEvidence.map(k=>'events['+i+'].memory.evidence.'+k+' received '+(m.evidence[k]===undefined?'missing':JSON.stringify(m.evidence[k]).slice(0,120))).join('; ')+'; all three fields require explicit JSON booleans true or false, judged from the fixed evidence; do not omit, coerce or default them');
      if(m.evidence.hasOutcome&&batch.closedTurns&&!batch.closedTurns.some(t=>t.seq>Math.max(...e.citations.map(c=>c.seq))&&t.reason==='completed'))throw Error('an unfinished or interrupted turn cannot prove a task outcome at events['+i+'].memory.evidence.hasOutcome: set false; no completed turn/end after the cited user seqs in this fixed batch; a sent assistant reply is not a completed host turn; preserve the actual interaction without claiming completed outcome');
    }
  }
  for(const [i,p] of list(d.patterns,5,'patterns').entries()){
    keys(p,['key','scope','rule','polarity','incident','citations']);
    if(!/^[a-z0-9-]{3,80}$/.test(p.key)||!['support','counter'].includes(p.polarity))throw Error('invalid pattern');
    text(p.scope,'scope',150);text(p.rule,'rule',180);text(p.incident,'incident',100);citations(batch,p.citations,'patterns['+i+'].citations');
  }
  const impressions=list(d.aboutYou===undefined?[]:d.aboutYou,5,'aboutYou');
  if(impressions.length&&(!ownerLibrary||batch.transport?.kind==='qq-channel'||batch.transport?.group))throw Error('aboutYou must be [] outside the owner library');
  const canonicalTraits=new Map();
  for(const [i,p] of impressions.entries()){
    const at='aboutYou['+i+']';
    keys(p,['key','trait','polarity','incident','citations'],at);
    if(typeof p.key!=='string'||p.key.length>80||!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(p.key))throw Error('invalid '+at+'.key');
    if(!['support','counter'].includes(p.polarity))throw Error('invalid '+at+'.polarity');
    const trait=text(p.trait,at+'.trait',80);
    if([...p.trait].length>40||/<!--|-->/.test(p.trait))throw Error('invalid '+at+'.trait: use one natural sentence of at most 40 characters');
    const canonical=canonicalTraits.get(p.key)??reflections?.aboutYou?.[p.key]?.trait;
    if(canonical&&canonical!==trait)throw Error(at+'.trait: reuse the existing conclusion for this key: '+canonical+'; use polarity counter with the original trait verbatim when this habit ends; a new lasting habit uses a new key and polarity support');
    canonicalTraits.set(p.key,trait);
    text(p.incident,at+'.incident',100);
    citations(batch,p.citations,at+'.citations');
  }
  for(const [i,o] of list(d.observations,5,'observations').entries()){
    const at='observations['+i+']';
    keys(o,['key','result','scenario','userSeq','assistantSeq','quote','reason','reminded','expectedBehavior'],at);
    const invalid=[];
    for(const [key,allowed] of Object.entries({result:['pass','fail','not-assessed'],scenario:['in-scope','out-of-scope']}))if(!allowed.includes(o[key]))invalid.push(at+'.'+key+' received '+(o[key]===undefined?'missing':JSON.stringify(o[key]).slice(0,120))+'; allowed '+JSON.stringify(allowed));
    if(typeof o.reminded!=='boolean')invalid.push(at+'.reminded received '+(o.reminded===undefined?'missing':JSON.stringify(o.reminded).slice(0,120))+'; required explicit JSON boolean true or false from actual reminder evidence, including not-assessed observations; do not omit, coerce or default');
    if(invalid.length)throw Error('invalid behavior observation: '+invalid.join('; '));
    const u=batch.messages.find(m=>m.seq===o.userSeq&&m.role==='user'),a=batch.messages.find(m=>m.seq===o.assistantSeq&&m.role==='assistant');
    if(!u||!a||o.assistantSeq<=o.userSeq||!a.text.includes(text(o.quote,'behavior quote',500)))throw Error('behavior requires actual subsequent assistant response');text(o.reason,'observation reason',500);assertBehaviorAssessment(o);
  }
  keys(d.relation,['delta','why','citations','incident'],'relation');text(d.relation.why,'relation review',500);
  if(!Number.isFinite(d.relation.delta)||Math.abs(d.relation.delta)>2)throw Error('automatic delta exceeds ±2; keep as review candidate');
  if(d.relation.delta!==0){citations(batch,d.relation.citations,'relation.citations');text(d.relation.incident,'relation incident',100);}else list(d.relation.citations,8,'relation.citations');
  return d;
}
export function outcomeEligibility(batch){
  const known=Array.isArray(batch.closedTurns),completedTurnSeqs=(batch.closedTurns??[]).filter(t=>t.reason==='completed').map(t=>t.seq);
  return {known,completedTurnSeqs,allowedHumanSeqs:known?batch.messages.filter(m=>m.role==='user'&&completedTurnSeqs.some(seq=>seq>m.seq)).map(m=>m.seq):[],rule:known?'hasOutcome can be true only when every cited user seq is allowed AND the evidence supports an outcome; an actual sent reply alone is insufficient. Otherwise use false without deleting the real interaction.':'Legacy batch lacks turn metadata; do not invent completion evidence.'};
}
function eventId(batch,event,previous){
  const {id,legacyId}=eventIdentity(batch,event.citations);
  const prior=previous?.[legacyId];
  return id!==legacyId&&prior?.citations&&eventIdentity(batch,prior.citations).id===id?legacyId:id;
}
// Incident labels merge repeated recounts. Sessions are an additional conservative
// independence bound, except for distinct, dated QQ owner conversations below.
const groupId=(b,e)=>hash(e.incident.trim().toLowerCase());
const msOf=v=>{try{return toMs(v)??-Infinity;}catch{return -Infinity;}};
function observationReason(batch,reflections,o){
  const rule=reflections?.patterns?.[o.key];
  if(!rule||!['trial','active'].includes(rule.status))return 'observation has no trial (status='+(rule?.status??'missing')+'); omit this observation';
  if((rule.support??[]).some(s=>s.sessionId===batch.sessionId)||rule.trialBatch===batch.id)return 'holdout must be a later independent session';
  const user=batch.messages.find(m=>m.seq===o.userSeq&&m.role==='user');
  if(!user||!Number.isFinite(user.time)||user.time<=rule.trialAt)return 'holdout predates the trial';
  if(user.transportTimeApproximate===true)return 'QQ original message time unavailable; not an independent behavior observation';
  if(!batch.views?.some(v=>v.seq>o.userSeq&&v.seq<o.assistantSeq&&/^[a-f0-9]{64}$/.test(v.commitId)&&v.trials.some(t=>t.key===rule.key&&t.version===rule.version)))return 'holdout did not receive the published trial rule';
  return null;
}
// A read-only projection of the same gates enforced at commit time.
// Candidate/support data remains visible for pattern reuse, but is not a trial.
export function observationEligibility(batch,reflections){
  const eligible=[],ineligible=[];
  const users=(batch.messages??[]).filter(m=>m.role==='user'),assistants=(batch.messages??[]).filter(m=>m.role==='assistant');
  for(const [key,rule] of Object.entries(reflections?.patterns??{})){
    const pairs=[];let reason='no later user/assistant pair received this published trial';
    for(const user of users)for(const assistant of assistants){
      if(assistant.seq<=user.seq)continue;
      const failure=observationReason(batch,reflections,{key,userSeq:user.seq,assistantSeq:assistant.seq});
      if(failure)reason=failure;else pairs.push({userSeq:user.seq,assistantSeq:assistant.seq});
    }
    if(pairs.length)eligible.push({key,version:rule.version,pairs});
    else ineligible.push({key,status:rule.status,reason});
  }
  return {eligible,ineligible,draftConstraints:{sameKeyPatternAndObservation:'mutually-exclusive',reason:'Eligibility uses the prior snapshot. Same-key support adds this session as a source; counter suspends the rule before observations.'}};
}
export function validateObservations(batch,draft,reflections){
  for(const [i,o] of draft.observations.entries()){
    assertBehaviorAssessment(o);
    const p=(draft.patterns??[]).findIndex(p=>p.key===o.key);
    if(p>=0)throw Error('observations['+i+'] ('+o.key+'): conflicts with patterns['+p+'] ('+draft.patterns[p].polarity+'); the same draft cannot submit pattern evidence and an independent observation for the same key; choose the evidence-supported branch, never remove real counterevidence merely to pass');
    const reason=observationReason(batch,reflections,o);
    if(reason)throw Error('observations['+i+'] ('+o.key+'): '+reason);
  }
  return draft;
}
// 'same'/'changed' explicitly claims an existing attitude lineage. A paraphrased
// label would hash to a new incident and silently fork that lineage. Check the
// original full ledger, never the retrieved subset, and require model repair.
export function validateHistoryReferences(draft,entries){
  const groups=new Set(entries.map(e=>e.incidentId).filter(Boolean));
  for(const [i,e] of draft.events.entries())if(e.memory?.attitude&& !groups.has(hash(e.incident.trim().toLowerCase())))throw Error('events['+i+'].incident: memory.attitude='+e.memory.attitude+' claims an existing memory but this exact incident label is not in the full ledger; reuse the verified original incident string without paraphrasing when restating the same experience. For a genuinely new experience omit attitude. Do not drop a real attitude change to pass.');
  return draft;
}

// Bind only the incident histories this decision can change. Unrelated picks,
// ranking counters and unrelated commits do not invalidate a completed review.
export function reviewHistoryKey(draft,entries){
  const wanted=new Set();let duplicate=false;
  for(const e of draft.events)if(e.memory){
    const key=groupId(null,e);
    if(wanted.has(key))duplicate=true;
    wanted.add(key);
  }
  if(!wanted.size)return undefined;
  const rows=entries.filter(e=>wanted.has(e.incidentId)).map(e=>
    [e.incidentId,e.id,e.attitudeVersion,e.direction,e.occurredAt,e.lastEvidenceAt,e.text]);
  return rows.length||duplicate?hash(json([duplicate,rows])):undefined;
}

// An outer QQ packet starts at its first member. A cited statement has its
// own clock. Never resolve repeated words by arbitrarily taking one speaker.
function memberTime(message,ref){
  const index=/^\.s(\d+)$/u.exec(ref??'')?.[1];
  return index===undefined?undefined:message.speakers?.[Number(index)]?.time;
}
function evidenceClock(batch,citations,{allowUndated=false}={}){
  const group=batch.transport?.group===true;
  const times=citations.map(c=>{
    const m=batch.messages.find(x=>x.seq===c.seq&&x.role==='user');
    if(!group)return m.time;
    const members=new Set(groupQuoteLines(batch,c).map(r=>r.speakerRef));
    if(members.size!==1)throw Error('ambiguous group evidence time: use an exact unique member quote or quoteRef');
    const time=memberTime(m,[...members][0].slice(('u'+c.seq).length));
    // An old packet may predate per-member timestamps. Only a single
    // speaker row can safely inherit its envelope clock.
    return time??(m.speakers?.length===1?m.time:undefined);
  });
  if(!times.length||!times.every(Number.isFinite)){
    if(allowUndated)return null;
    throw Error('evidence time missing');
  }
  // Use the latest cited observation, independent of citation array order.
  return Math.max(...times);
}
function latestVersion(rows){return rows.reduce((a,b)=>((a.attitudeVersion??1)>=(b.attitudeVersion??1)?a:b));}
// A real restatement advances mention metadata at the evidence's own time. Replaying
// an older range (same evidence, earlier clock) must not move anything: the entry
// already knows a later moment than that.
function mention(entry,{time,at,batchId}){
  const known=entry.lastEvidenceAt?msOf(entry.lastEvidenceAt):Math.max(msOf(entry.lastSeen),msOf(entry.mentions?.at(-1)));
  if(time<=known)return false;
  entry.mentions=[...(entry.mentions??[]),localIso(time)].slice(-MENTION_CAP);
  entry.lastSeen=at;
  entry.lastEvidenceAt=localIso(time);
  entry.repeats=(entry.repeats??0)+1;
  entry.mentionBatches=[...(entry.mentionBatches??[]),batchId];
  return true;
}
// A lone two-character cue needs an explicit look-back, an informative
// noun in the event title and one eligible referent. Do not promote generic
// recall words or an arbitrary substring of an unrelated long label.
const recallNoise=/^(?:记得|上次|上回|之前|那场|那天|那回|刚才|前天|周末|安排|价格|味道|时间|地方|情况|最近|怎么|什么|还有|知道|那个|关于|那家|那件|以前|当时|上周|东西|这件|事情|感觉|一下|喜欢|说起|过去|朋友|一起|一下子|有个|一点|真的|好像|开始|最后|结果|故事)$/u;
function shortRecall(text){
  const m=/(?:还记得|记不记得|上次|上回|之前那|那回|刚才那)\s*(?:上次|那次|之前)?\s*(?:那[个家顿场次件局]|的|个)?\s*([\p{Script=Han}]{2})(?:吗|呢|呀|啊|吧|嘛|来着)?\s*$/u.exec(text);
  return m&&isEventWord(m[1])&&!recallNoise.test(m[1])?m[1]:null;
}
// Return evidence-bound matches without mutating the ledger (also used by offline replay).
export function lexicalMentions(snapshot,batch,exclude=new Set()) {
  const hour=3600000, published=new Set(snapshot.publishedIds??[]);
  const messages=batch.messages.filter(m=>m.role==='user'&&Number.isFinite(m.time)).flatMap(m=>
    literalQuoteSources(m,{group:batch.transport?.group===true}).flatMap(source=>
      source.text.split(/[。！？!?\n]/u).filter(Boolean).map(text=>({
        seq:m.seq,time:memberTime(m,source.speakerRefPart)??m.time,words:eventWords(text),short:shortRecall(text),explicit:/还记得|记不记得|记一晚|上次|上回|那回|刚才那|之前那|那次|那场|那局/.test(text),recalls:/还记得|记不记得|记一晚|上次|上回|那回|刚才那|之前那|那个|那(?:个|次|场|局)?\s*[\da-z]/i.test(text)
      }))));
  if(!messages.length)return [];
  const latest=new Map();
  for(const entry of snapshot.entries){
    const key=entry.incidentId??entry.id;
    if(key && !isAboutYou(entry) && !exclude.has(key)){
      const prior=latest.get(key);
      if(!prior || (entry.attitudeVersion??1)>(prior.attitudeVersion??1))latest.set(key,entry);
    }
  }
  const hits=[];
  for(const [key,entry] of latest){
    if(entry.tier==='hidden'||snapshot.historyPins?.[entry.id]?.tier==='hidden'||entry.mentionBatches?.includes(batch.id))continue;
    const evidence=msOf(entry.lastEvidenceAt??entry.createdAt),picked=msOf(entry.lastPickedAt);
    if(!Number.isFinite(evidence))continue;
    const known=entry.lastEvidenceAt?evidence:Math.max(msOf(entry.lastSeen),msOf(entry.mentions?.at(-1)));
    const eligible=messages.filter(m=>m.time>known && m.time-evidence>=6*hour && (published.has(entry.id)||(picked<=m.time && picked>=m.time-168*hour)));
    if(!eligible.length)continue;
    const label=entry.incident??snapshot.incidentLabels?.[key]??snapshot.reflections?.events?.[entry.id]?.incident??'';
    const title=entry.anchors?.keywords?.event??'';
    const heading=title.trim()||label,core=eventWords(heading),topic=eventWords((entry.topics??[]).join(' '));
    if(!core.size&&!topic.size&&!heading)continue;
    // A distinctive mixed identifier in the factual anchor can identify a recalled
    // episode even when its short keyword title omits the number (e.g. 十K / 10k).
    const codes=[...eventWords(entry.anchors?.event)].filter(w=>/[a-z]/.test(w)&&/\d/.test(w));
    let best=null;
    for(const m of eligible){
      const matched=[...core].filter(w=>m.words.has(w));
      const topicHits=[...topic].filter(w=>m.words.has(w)&&!core.has(w));
      const recalledCode=m.recalls && codes.some(w=>m.words.has(w));
      const direct=matched.length>=2 && matched.length/core.size>=0.60;
      const topical=topicHits.length>=2 && topicHits.length/topic.size>=0.80 && (matched.length>0 || (!core.size&&m.recalls));
      const names=core.size?matched:topicHits;
      const specific=names.filter(w=>w.length>=2&&(w.length>=3||m.explicit)&&!recallNoise.test(w));
      const compact=m.short&&heading.includes(m.short)?m.short:null;
      const named=m.recalls&&((specific.length>0&&names.length/(core.size||topic.size)>=0.5)||compact);
      const single=named&&!direct&&!topical&&!recalledCode&&specific.length<=1?(compact??specific[0]):null;
      if(!direct&&!topical&&!named&&!recalledCode)continue;
      const score=(recalledCode?8:0)+matched.length*2+topicHits.length+matched.length/Math.max(core.size,1);
      if(!best||score>best.score)best={key,entryId:entry.id,seq:m.seq,time:m.time,score,...(single?{single}:{})};
    }
    if(best)hits.push(best);
  }
  return hits.filter(h=>!h.single||!hits.some(o=>o!==h&&o.seq===h.seq&&o.single===h.single))
    .map(({single,...hit})=>hit).sort((a,b)=>b.score-a.score||a.seq-b.seq||String(a.entryId).localeCompare(String(b.entryId))).slice(0,3);
}

export const initialReflections=()=>({schema:1,events:{},patterns:{},aboutYou:{}});
export function reflect(batch,draft,previous=initialReflections(),{now=Date.now()}={}){
  const r=structuredClone(previous);
  for(const e of draft.events){const id=eventId(batch,e,r.events);r.events[id]??={id,sessionId:batch.sessionId,groupId:groupId(batch,e),incident:e.incident,citations:e.citations,batchId:batch.id};}
  for(const p of draft.patterns){
    let rule=r.patterns[p.key];
    if(!rule)rule=r.patterns[p.key]={key:p.key,version:1,scope:p.scope,rule:p.rule,status:'candidate',support:[],counter:[],observations:[],createdBatch:batch.id};
    if(rule.rule!==p.rule||rule.scope!==p.scope)throw Error('pattern text revision requires a new version/key');
    const e=supportEvidence(batch,p);
    const arr=p.polarity==='support'?rule.support:rule.counter;
    if(!arr.some(x=>x.groupId===e.groupId&&x.sessionId===e.sessionId))arr.push(e);
    if(p.polarity==='counter'&&['trial','active'].includes(rule.status)){rule.status='suspended';rule.suspendedBy=batch.id;}
    if(rule.status==='candidate'&&independent(rule.support)>=3&&!rule.counter.length){rule.status='trial';rule.trialBatch=batch.id;rule.trialAt=now;}
  }
  for(const o of draft.observations){
    validateObservations(batch,{observations:[o]},r);
    const rule=r.patterns[o.key];
    if(rule.observations.some(x=>x.batchId===batch.id))continue;
    rule.observations.push({...o,batchId:batch.id,sessionId:batch.sessionId});
    if(o.result==='fail'){rule.status='suspended';rule.suspendedBy=batch.id;continue;}
    if(o.result==='not-assessed')continue;
    if(canPromote(rule))rule.status='active';
  }
  const profiles=draft.aboutYou??[];
  for(const p of profiles){
    r.aboutYou??={};
    if(!Object.hasOwn(r.aboutYou,p.key))r.aboutYou[p.key]={trait:p.trait.trim(),status:'candidate',support:[],counter:[]};
    const evidence=r.aboutYou[p.key][p.polarity],group=groupId(batch,p);
    if(!evidence.some(e=>e.batchId===batch.id&&e.groupId===group&&json(e.citations)===json(p.citations))){
      evidence.push({...supportEvidence(batch,p),incident:p.incident,trait:p.trait});
    }
  }
  for(const key of new Set(profiles.map(p=>p.key))){
    const p=r.aboutYou[key];
    if(p.status==='candidate'&&!p.counter.length&&independent(p.support)>=3){p.status='active';p.activeBatch=batch.id;}
    if(p.status==='active'&&independent(p.counter)>=2){p.status='retired';p.retiredBatch=batch.id;}
  }
  return r;
}
// A dated owner-private quote can open another source within the same QQ
// session. The transport is host evidence, never a field supplied by a draft.
// Undated legacy rows and approximate delivery times share the base source.
function supportEvidence(batch,item){
  const at=evidenceClock(batch,item.citations,{allowUndated:true});
  const precisePrivate=at!==null&&batch.transport?.kind==='qq-owner-private'&&!batch.transport.group&&
    item.citations.every(c=>{
      const m=batch.messages.find(x=>x.seq===c.seq&&x.role==='user');
      return m&&m.transportTimeApproximate!==true&&m.timeBasis!=='dsh-delivery';
    });
  return {sessionId:batch.sessionId,groupId:groupId(batch,item),batchId:batch.id,
    evidenceAt:at===null?null:localIso(at),...(precisePrivate?{transportKind:'qq-owner-private'}:{}),citations:item.citations};
}
const calendarDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const separated=(a,b)=>a.day!==b.day&&b.time-a.time>=12*3600000;
export function independent(rows){
  const sessions=new Map();
  for(const r of rows){
    const time=r.transportKind==='qq-owner-private'?msOf(r.evidenceAt):-Infinity;
    if(!sessions.has(r.sessionId))sessions.set(r.sessionId,new Map());
    const incidents=sessions.get(r.sessionId);
    // A later retelling of the same incident cannot create an extra day.
    if(!incidents.has(r.groupId)||time<incidents.get(r.groupId))incidents.set(r.groupId,time);
  }
  const calendars=[];
  for(const incidents of sessions.values()){
    const ordered=[...incidents].sort((a,b)=>a[1]-b[1]);
    const windows=[];let anchor=null;
    for(const [group,time] of ordered){
      const row={group,time,day:Number.isFinite(time)?calendarDay.format(time):null};
      if(!windows.length||(anchor&&separated(anchor,row))){
        windows.push([]);anchor=null;
      }
      windows.at(-1).push(row);
      if(!anchor&&row.day)anchor=row; // undated history shares only the first source
    }
    calendars.push(windows);
  }
  // Split at gaps that cannot conflict under any choice. Only a shared
  // incident can connect two such segments, including across sessions.
  const links=new Map(),parts=new Set();
  for(const windows of calendars){
    let segment=null;
    for(const window of windows){
      if(!segment||separated(segment.at(-1).at(-1),window[0])){
        segment=[];parts.add(segment);
      }
      segment.push(window);
      for(const {group} of window){
        if(!links.has(group))links.set(group,[]);
        links.get(group).push(segment);
      }
    }
  }
  let count=0;
  for(const start of parts){
    const component=[start];parts.delete(start);
    for(const segment of component)for(const window of segment)for(const {group} of window){
      for(const other of links.get(group)??[])if(parts.delete(other))component.push(other);
      links.delete(group);
    }
    // With no competing session, the earliest record of each window
    // already yields the maximum number of independent incidents.
    count+=component.length===1?start.length:matchSources(component);
  }
  return count;
}
function matchSources(calendars){

  // A window is mutually exclusive: same day or less than 12 hours from
  // its first record. A maximum matching is an upper bound, because an
  // alternate incident in one window may be too close to the next one.
  let best=0,upper=null;
  const pending=[new Set()];
  while(pending.length){
    const blocked=pending.pop(),matched=new Map();
    function match(window,seen){
      for(const row of window){
        if(blocked.has(row)||seen.has(row.group))continue;
        seen.add(row.group);
        const prior=matched.get(row.group);
        if(!prior||match(prior.window,seen)){matched.set(row.group,{window,row});return true;}
      }
      return false;
    }
    for(const windows of calendars)for(const window of windows)match(window,new Set());
    upper??=matched.size;
    if(matched.size<=best)continue;
    const picked=new Map([...matched.values()].map(({window,row})=>[window,row]));
    let conflict=null,valid=0;
    for(const windows of calendars){
      let previous=null;
      for(const window of windows){
        const row=picked.get(window);if(!row)continue;
        if(previous?.row.day&&!separated(previous.row,row)){
          conflict??={previous,window,row};continue;
        }
        previous={window,row};valid++;
      }
    }
    best=Math.max(best,valid);
    if(best===upper)return best;
    if(!conflict)continue;
    // Every valid solution must omit one of these two incompatible sets.
    // Explore the alternative only when the original matching violates time.
    const {previous,window,row}=conflict;
    pending.push(new Set([...blocked,...window.filter(r=>r.time<=row.time)]),
      new Set([...blocked,...previous.window.filter(r=>r.time>=previous.row.time)]));
  }
  return best;
}

export function adaptation(original,reflections){
  const begin='<!-- runtime-adapt:begin -->',end='<!-- runtime-adapt:end -->';
  const rules=Object.values(reflections.patterns).filter(p=>['trial','active'].includes(p.status));
  const base=original.replace(/\n?<!-- runtime-adapt:begin -->[\s\S]*?<!-- runtime-adapt:end -->\n?/g,'\n');
  const existing=base.split(/\r?\n/).filter(l=>l.startsWith('- ')).length;
  if(existing+rules.length>15)throw Error('adaptation capacity exceeded');
  return base.trimEnd()+'\n\n'+begin+'\n'+rules.map(p=>`- [${p.status==='trial'?'试用':'生效'}] ${p.scope}：${p.rule} —— 来自 reflection ${p.key}@${p.version}`).join('\n')+'\n'+end+'\n';
}
/**
 * 由条目合成一份发布视图 —— `reduce` 与「非批次提交的重建」共用同一条路径。
 *
 * 为什么抽出来：视图的输入只有三样 —— 条目、当前时钟、选择种子。
 * 旧 CLI 改的是条目，不是视图；给它另写一份选择逻辑，等于让同一个发布代
 * 有两条可能分叉的算法，而两边都自称「这就是这一代」。
 *
 * `countPicks` 的取舍：一次真实的维护提交（reduce）算「选过」，
 * 要推进 selectedCount / lastPickedAt；一次为了修视图而做的重建不算 ——
 * 没有新的证据把哪条记忆又想起来一次，凭空推进就是把「被选」记成假的。
 *
 * @param {{entries:object[], now:number, seed:number, countPicks?:boolean, diagnostics?:object}} input
 * @returns {{view:object, shards:{meta:object,payloads:string[]}, selection:object, picked:object[]}}
 */
export function activeTraits(reflections){
  return Object.values(reflections?.aboutYou??{}).filter(p=>p.status==='active').map(p=>p.trait);
}
export function residentCandidates(decorated){
  const latest=new Map();
  for(const entry of decorated){
    if(!entry||entry.tier==='hidden'||isAboutYou(entry))continue;
    const key=entry.incidentId||entry.id||entry,prior=latest.get(key);
    if(!prior||(entry.attitudeVersion??1)>(prior.attitudeVersion??1))latest.set(key,entry);
  }
  return [...latest.values()];
}
export function composeView({entries,now,seed,countPicks=false,diagnostics=null,granularity=null,libraryId,traits=[],ownerLibrary=false,groupNames=null,contextPins=null}){
  const decorated=decorateEntries(entries,granularity,now,libraryId).map(e=>contextPins?.[e?.id]?null:projectGroupWording(e,groupNames));
  const manual=decorated.filter(e=>e&&isAboutYou(e)).map(e=>e.text);
  const about=[...new Set([...manual,...traits].map(t=>t.trim()))].map(text=>({text}));
  const pool=residentCandidates(decorated);
  const selection=selectBudgeted({entries:pool,about,k:CHAR_BUDGET.events,budgetChars:CHAR_BUDGET.total,now,rng:makeSeededRng(seed).rng});
  const picked=selection.picked;
  if(countPicks){
    const iso=localIso(now);
    // Projection copies may change the displayed wording. Selection metadata
    // belongs to the original row and must also be reflected in the new view.
    const source=new Map(decorated.map((entry,i)=>[entry,entries[i]]));
    for(const {entry} of picked){
      const original=source.get(entry);
      original.selectedCount=(original.selectedCount??0)+1;
      original.lastPickedAt=iso;
      entry.selectedCount=original.selectedCount;
      entry.lastPickedAt=iso;
    }
  }
  const shards=buildShards(pool,{now});
  const view=buildView({picked,about,now,pool,diagnostics:{...(diagnostics??selection.diagnostics),seed},shards:shards.meta});
  if(ownerLibrary)view.dailyState={timezone:granularity?.timezone,signal:recentMood(pool,now)};
  return {view,shards,selection,picked};
}

export function followsRange(previous,batch){
  return Number.isSafeInteger(batch.throughSeq)&&batch.throughSeq>=batch.fromSeq&&batch.fromSeq===(previous?.throughSeq??-1)+1&&batch.previousPrefixHash===(previous?.prefixHash??null);
}
// These ranges already have full business receipts. Keep the contiguous cursor
// behind the gap until the missing original batch actually passes review.
export function receiptsAhead(state){
  return Object.entries(state.receipts).filter(([,r])=>r.committedAhead&&r.throughSeq>(state.cursors[r.sessionId]?.throughSeq??-1)).map(([id,r])=>({...r,id}));
}
export function reduce(snapshot,batch,draft,{now=Date.now(),author,verdict=null,predecessor=null}={}){
  validateDraft(batch,draft,{ownerLibrary:snapshot.ownerLibrary,reflections:snapshot.reflections,groupNames:snapshot.groupNames});validateHistoryReferences(draft,snapshot.entries);if(!author)throw Error('missing maintenance author');
  const state=structuredClone(snapshot.state),before=state.cursors[batch.sessionId]??{throughSeq:-1,prefixHash:null};
  state.sourceOwners??={};
  const owner=state.sourceOwners[batch.sessionId];
  if(owner&&owner.workspaceId!==(batch.workspaceId??'primary'))throw Error('SESSION_ID_CONFLICT: source owner changed');
  state.sourceOwners[batch.sessionId]={workspaceId:batch.workspaceId??'primary',platform:batch.platform??'dsh'};
  const supplement=validateSupplement(state,batch);
  const ahead=!supplement&&!followsRange(before,batch);
  if(ahead&&(!predecessor||batch.fromSeq<=before.throughSeq||!followsRange(predecessor,batch)))throw Object.assign(Error('STALE source range'),{code:'STALE'});
  if(supplement&&draft.relation.delta!==0)throw Error('historical supplement cannot add relationship credit');
  const entries=snapshot.entries.map(e=>structuredClone(e)),iso=localIso(now);
  const reflections=reflect(batch,draft,snapshot.reflections,{now});
  for(const e of draft.events){
    if(!e.memory)continue;
    const id=eventId(batch,e,snapshot.reflections?.events),incident=groupId(batch,e);
    const time=evidenceClock(batch,e.citations);
    if(entries.some(x=>x.id===id))continue;                      // 同一范围重放：这条证据就是那一批
    const evidenceAt=localIso(time),{attitude,topics,...memory}=e.memory;
    const versions=entries.filter(x=>x.incidentId===incident);
    const base={createdAt:iso,lastSeen:evidenceAt,lastPickedAt:null,selectedCount:0,mentions:[evidenceAt],repeats:0,lastEvidenceAt:evidenceAt,directionTrail:[memory.direction],occurredAt:evidenceAt,sourceSession:batch.sessionId,sourceWorkspace:batch.workspaceId??'primary',sourceProject:batch.projectId??null,sourcePlatform:batch.platform??'dsh',sourceRange:{fromSeq:batch.fromSeq,throughSeq:batch.throughSeq,prefixHash:batch.prefixHash},incidentId:incident,citations:e.citations,topics:Array.isArray(topics)&&topics.length?topics:null,author};
    if(!versions.length){entries.push(admitAnchors({id,...memory,...base,attitudeVersion:1},draft,verdict,{libraryId:batch.libraryId}));continue;}
    // A historical supplement is no new mention or current change of attitude.
    // Its added evidence remains in the separate receipt/reflection event.
    if(supplement)continue;
    // 真实重提：推进最新版本的提及元数据，不碰正文、方向和历史时刻。
    const latest=latestVersion(versions);
    // Older evidence stays in reflection history and the receipt. It cannot promote an obsolete revision.
    if(!mention(latest,{time,at:localIso(Math.max(time,msOf(latest.lastSeen))),batchId:batch.id}))continue;
    // 同事件的新态度独立存档：不覆盖、不合成旧版本，正文与方向都保留原文。
    // 模型显式声明优先；省缺时只在方向发生变化时判为新态度，避免措辞微调刷出版本。
    const changed=attitude==='changed'||(attitude===undefined&&latest.direction!==memory.direction);
    if(!changed)continue;
    entries.push(admitAnchors({id,...memory,...base,attitudeVersion:(latest.attitudeVersion??1)+1,revisionOf:latest.id,directionTrail:[...(latest.directionTrail??[latest.direction]),memory.direction]},draft,verdict,{libraryId:batch.libraryId}));
  }
  if(!supplement){
    const handled=new Set(draft.events.filter(e=>e.memory).map(e=>groupId(batch,e)));
    const byId=new Map(entries.map(e=>[e.id,e]));
    for(const hit of lexicalMentions(snapshot,batch,handled)){
      const entry=byId.get(hit.entryId);
      mention(entry,{time:hit.time,at:localIso(Math.max(hit.time,msOf(entry.lastSeen))),batchId:batch.id});
    }
  }
  const relation=structuredClone(snapshot.relation??defaultRelation());
  state.relationEffects??={};
  const relationKey=draft.relation.delta===0?null:hash(draft.relation.incident.trim().toLowerCase());
  if(relationKey && !state.relationEffects[relationKey]){
    applyUpdate(relation,{delta:draft.relation.delta,why:draft.relation.why,at:now,src:author});
    const citedTimes=draft.relation.citations.map(c=>batch.messages.find(m=>m.seq===c.seq&&m.role==='user')?.time).filter(Number.isFinite);
    if(citedTimes.length)relation.trail.at(-1).evidenceAt=localIso(Math.max(...citedTimes));
    const errs=validateRelation(relation);if(errs.length)throw Error(errs.join('; '));
    relation._meta={...relation._meta,rev:(relation._meta?.rev??0)+1,updatedAt:iso,updatedBy:author,lastKey:batch.id};
    state.relationEffects[relationKey]={batchId:batch.id,delta:draft.relation.delta};
  }
  if(!supplement&&!ahead){
    let cursor={throughSeq:batch.throughSeq,prefixHash:batch.prefixHash,commitKey:batch.id,checkpointTokens:batch.checkpointTokens??before.checkpointTokens??null};
    for(const receipt of receiptsAhead(state).filter(r=>r.sessionId===batch.sessionId).sort((a,b)=>a.fromSeq-b.fromSeq)){
      if(receipt.fromSeq>cursor.throughSeq+1)break;
      if(!followsRange(cursor,receipt))throw Object.assign(Error('STALE reviewed tail range'),{code:'STALE'});
      cursor={throughSeq:receipt.throughSeq,prefixHash:receipt.prefixHash,commitKey:receipt.id,checkpointTokens:receipt.checkpointTokens??cursor.checkpointTokens};
    }
    state.cursors[batch.sessionId]=cursor;
    for(const name of ['memory','relation','reflection','view']){state.watermarks[name]??={};state.watermarks[name][batch.sessionId]=cursor;}
  }
  // 收据要能离开作业目录活下去：来源范围、哈希与计数都写进来。
  // 作业目录被归档后 receipt() 仍答得出来源范围，不再是一串 null。
  state.receipts[batch.id]={review:draft.review,relation:draft.relation.why,at:iso,author,draftHash:hash(json(draft)),sessionId:batch.sessionId,fromSeq:batch.fromSeq,throughSeq:batch.throughSeq,prefixHash:batch.prefixHash,evidenceHash:hash(json(batch)),events:Array.isArray(draft.events)?draft.events.length:null,relationDelta:draft.relation.delta,...(supplement?{repair:batch.repair}:{})};
  if(ahead)Object.assign(state.receipts[batch.id],{committedAhead:true,previousPrefixHash:batch.previousPrefixHash,checkpointTokens:batch.checkpointTokens??null});
  // 选择与字符预算在同一次提交里完成。被预算丢掉的条目**不算被选中**——
  // 不进正文的条目不该推进 lastPickedAt，否则「被选过」会被预算写成假的。
  //
  // 视图合成走 composeView，与「非批次提交的重建」共用同一条路径：
  // 分片覆盖的是**整个 pool**，不只是 view.pool 那 60 条或 coverage 的代表 ——
  // 没进代表的旧线要能被同代定位回来，否则「超过 60 条后旧项目仍可定位」只是句空话。
  const seed=parseInt(hash(batch.id).slice(0,8),16);
  const ownerLibrary=snapshot.ownerLibrary!==false&&batch.transport?.kind!=='qq-channel'&&!batch.transport?.group;
  const traits=ownerLibrary?activeTraits(reflections):[];
  const {view,shards,selection,picked}=composeView({entries,now,seed,countPicks:true,granularity:snapshot.representations,libraryId:batch.libraryId,traits,ownerLibrary,groupNames:snapshot.groupNames,contextPins:snapshot.contextPins});
  state.lastSelection={batchId:batch.id,at:iso,seed,ids:picked.map(p=>p.entry.id??null),diagnostics:selection.diagnostics};
  return {files:{'库/②模糊/条目.jsonl':entries.map(e=>JSON.stringify(e)).join('\n')+(entries.length?'\n':''),'库/②模糊/②模糊.md':renderView(view,now),'_状态/适应层.md':adaptation(snapshot.adaptation,reflections),'_状态/关系.json':json(relation),'_状态/运行时/reflections.json':json(reflections),'_状态/运行时/state.json':json(state)},view,shards,cursor:state.cursors[batch.sessionId]};
}

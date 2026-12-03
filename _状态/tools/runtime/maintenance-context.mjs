import fs from 'node:fs';
import path from 'node:path';
import {hash,json} from './storage.mjs';
import {makeEvidenceId,eventIdentity} from './source-provenance.mjs';
import {independent} from './domain.mjs';
import {effectiveObservation} from './maintenance-contract.mjs';
function assessedRule(p){const {observationCorrections,correctionEvents,...body}=p;return {...body,...(p.observations?{observations:p.observations.map(o=>effectiveObservation(p,o))}:{}),...(observationCorrections?{assessmentCorrectionCount:observationCorrections.length}:{})};}

// Recover only the preimage of an already stored incident hash. No historical
// memory or decision is rewritten, and no text is inferred from the digest.
const acceptedCache=new Map();
export function incidentLabels(root,state,reflections){
  const labels={};
  const add=(group,label)=>{if(typeof label==='string'&&label.trim()&&label.length<=100&&hash(label.trim().toLowerCase())===group)labels[group]??=label;};
  for(const e of Object.values(reflections.events??{}))add(e.groupId,e.incident);
  if(!state.identity?.libraryId)return labels;
  for(const [batchId,receipt] of Object.entries(state.receipts??{})){
    if(typeof receipt?.sessionId!=='string'||!receipt.sessionId)continue;
    const file=path.join(root,'_状态/运行时/jobs',batchId,'accepted.json');
    let a;
    try{
      const st=fs.statSync(file),stamp=st.size+':'+st.mtimeMs,cached=acceptedCache.get(file);
      if(cached?.stamp===stamp)a=cached.value;
      else{
        const value=JSON.parse(fs.readFileSync(file,'utf8'));
        a=value.verdict?.accept===true&&value.draftHash===hash(json(value.draft))?{draftHash:value.draftHash,events:value.draft.events??[]}:null;
        acceptedCache.set(file,{stamp,value:a});
      }
    }catch{continue;}
    if(!a||(receipt.draftHash&&receipt.draftHash!==a.draftHash))continue;
    for(const e of a.events){
      if(!Array.isArray(e.citations)||!e.citations.length||e.citations.some(c=>!Number.isSafeInteger(c.seq)||c.seq<0))continue;
      const id=makeEvidenceId(state.identity.libraryId,receipt.sessionId,e.citations.map(c=>c.seq)),old=reflections.events?.[id];
      if(!old||old.sessionId!==receipt.sessionId||(old.batchId&&old.batchId!==batchId))continue;
      add(old.groupId,e.incident);
    }
  }
  return labels;
}

function words(s){const out=new Set(),c=String(s??'').toLowerCase();for(const w of c.match(/[a-z0-9_]{2,}/g)??[])out.add(w);for(const h of c.match(/[\u3400-\u9fff]+/g)??[])for(let i=0;i+1<h.length;i++)out.add(h.slice(i,i+2));return out;}
const seqs=cites=>(cites??[]).map(c=>({seq:c.seq}));

export const RETRIEVAL_LIMITS=Object.freeze({memoryChars:16000,memoryRows:32,relatedGroups:8,recentGroups:4,eventChars:6000,eventRows:24,patternChars:12000,patternRows:12,effectChars:3000});
const size=value=>JSON.stringify(value).length;
const contextLimit=what=>{throw Object.assign(Error('required maintenance context exceeds '+what+'; explicit partition required, no partial lineage or unreviewed commit'),{code:'CONTEXT_LIMIT'});};
const core=e=>{const {createdAt,repeats,...rest}=e;return {...rest,citations:seqs(e.citations)};};
// Local retrieval only: scanning a growing ledger does not call a model. This
// subset is NEVER a write snapshot. Exact draft identities expand the independent
// review; the reducer and observation gates continue to use the complete source.
export function retrieveHistory(entries,reflections,batch,{labels={},draft=null,relationEffects={},demand=false,lookup=null}={}){
  const L=RETRIEVAL_LIMITS,groups=new Map(),required=new Set(),requiredEvents=new Set();
  // A failed candidate is intentionally carried into repair. Do not let its
  // invalid arrays/seqs break retrieval before the model can repair the schema.
  const objects=value=>Array.isArray(value)?value.filter(x=>x&&typeof x==='object'&&!Array.isArray(x)):[];
  const draftEvents=objects(draft?.events),draftPatterns=objects(draft?.patterns),draftObservations=objects(draft?.observations);
  // Review is an append-only expansion of the generation retrieval. Reranking
  // every old row from a stochastic draft destroys the reusable input prefix.
  const primary=draft?retrieveHistory(entries,reflections,batch,{labels,relationEffects,demand,lookup}):null;
  const current=(batch.messages??[]).map(m=>m.text??'').join('\n');
  const revisit=!!draft&&(draftEvents.some(e=>e.memory?.attitude)||/(还记得|又想起|那次|那件|重提|以前那|之前那|remember|recall)/i.test(current));
  // The explicit query adds locating terms; it must not erase useful names,
  // objects or surrounding replies from the current evidence.
  const query=words(current+'\n'+(lookup?.query??'')+'\n'+JSON.stringify(draft??{}));
  const groupOf=(e,i)=>e.incidentId??'row:'+i;
  for(const [i,entry] of entries.entries()){
    const key=groupOf(entry,i),e={...entry,...(labels[entry.incidentId]?{incident:labels[entry.incidentId]}:{})};
    let g=groups.get(key);if(!g)groups.set(key,g={key,rows:[],tokens:new Set(),last:'',index:i,session:false});
    g.rows.push(e);g.last=[g.last,e.lastSeen??e.occurredAt??''].sort().at(-1);g.session||=!!batch.sessionId&&e.sourceSession===batch.sessionId;
    for(const w of words([e.text,e.incident,...(e.topics??[]),...(e.citations??[]).map(c=>c.quote)].join(' ')))g.tokens.add(w);
    if(e.incident&&e.incident.length>=4&&current.toLowerCase().includes(e.incident.toLowerCase()))required.add(key);
  }
  for(const e of [...draftEvents,...draftPatterns,...(draft?.relation?.delta?[draft.relation]:[])]){
    if(typeof e.incident==='string')required.add(hash(e.incident.trim().toLowerCase()));
    if(batch.libraryId&&batch.sessionId&&Array.isArray(e.citations)&&e.citations.length&&e.citations.every(c=>Number.isSafeInteger(c?.seq)&&c.seq>=0)){
      let ids;
      try{const {id,legacyId}=eventIdentity(batch,e.citations);ids=[id,legacyId];}
      catch(error){
        if(error.code!=='INVALID_GROUP_QUOTE_REF')throw error;
        // A rejected draft may seed a repair lookup by its seqs; it grants no member attribution.
        ids=[makeEvidenceId(batch.libraryId,batch.sessionId,e.citations.map(c=>c.seq))];
      }
      for(const key of new Set(ids)){
        requiredEvents.add(key);
        if(reflections.events?.[key]?.groupId)required.add(reflections.events[key].groupId);
      }
    }
  }
  // IDF downweights words shared by almost every old memory. CJK segments are
  // tokenized separately so punctuation cannot invent cross-sentence bigrams.
  const df=new Map();for(const g of groups.values())for(const w of g.tokens)if(query.has(w))df.set(w,(df.get(w)??0)+1);
  const score=tokens=>{let n=0;for(const w of tokens)if(query.has(w))n+=Math.log(1+(groups.size+1)/(1+(df.get(w)??0)));return n/Math.sqrt(Math.max(1,tokens.size)/40);};
  const ranked=[...groups.values()].map(g=>({...g,score:score(g.tokens)})).sort((a,b)=>b.score-a.score||b.last.localeCompare(a.last)||a.index-b.index);
  const picked=new Set();let used=0,rows=0;
  const add=(g,must=false)=>{if(!g||picked.has(g.key))return true;const chars=size(g.rows.map(core));if(rows+g.rows.length>L.memoryRows||used+chars>L.memoryChars){if(must)contextLimit('memory lineage budget');return false;}picked.add(g.key);used+=chars;rows+=g.rows.length;return true;};
  if(primary)for(const key of primary.selectedGroups)add(groups.get(key),true);
  for(const key of required)add(groups.get(key),true);
  if(demand){if(lookup&&lookup.scope==='memory'){let added=0;for(const g of ranked)if(g.score>0&&!picked.has(g.key)&&add(g)&&++added>=4)break;}}
  else if(primary){if(revisit){let added=0;for(const g of ranked.slice(0,L.relatedGroups))if(g.score>0&&!picked.has(g.key)&&add(g)&&++added>=4)break;}}
  else if(groups.size<=L.relatedGroups+L.recentGroups)for(const g of groups.values())add(g);
  else{
    let count=0;for(const g of ranked)if(g.score>0&&!picked.has(g.key)&&add(g)&&++count>=L.relatedGroups)break;
    const recent=[...groups.values()].sort((a,b)=>Number(b.session)-Number(a.session)||b.last.localeCompare(a.last)||b.index-a.index);
    let n=0;for(const g of recent)if(!picked.has(g.key)&&add(g)&&++n>=L.recentGroups)break;
  }
  // Every version travels as a unit. Keep the original generation rows first;
  // append review-only groups in source order, never rewrite the stable prefix.
  const priorGroups=new Set(primary?.selectedGroups??[]);
  const selected=[...(primary?.entries??[]),...entries.flatMap((e,i)=>picked.has(groupOf(e,i))&&!priorGroups.has(groupOf(e,i))?[{...e,...(labels[e.incidentId]?{incident:labels[e.incidentId]}:{})}]:[])];
  const eventRows=Object.entries(reflections.events??{}).map(([id,e],i)=>({id,e:{...e,...(labels[e.groupId]?{incident:labels[e.groupId]}:{})},i}));
  const events=new Map();let eventChars=0;
  const addEvent=({id,e},must=false)=>{if(events.has(id))return;const value={...e,citations:seqs(e.citations)},chars=size([id,value]);if(events.size>=L.eventRows||eventChars+chars>L.eventChars){if(must)contextLimit('event budget');return;}events.set(id,value);eventChars+=chars;};
  for(const row of eventRows)if(requiredEvents.has(row.id))addEvent(row,true);
  if(primary)for(const [id,e] of Object.entries(primary.reflections.events))addEvent({id,e});
  const smallEvents=eventRows.length<=L.eventRows&&size(eventRows.map(r=>[r.id,r.e]))<=L.eventChars;
  if(demand){for(const row of eventRows)if(picked.has(row.e.groupId)||required.has(row.e.groupId))addEvent(row);}
  else if(smallEvents)for(const {id,e} of eventRows)events.set(id,e);
  else for(const row of eventRows.map(r=>({...r,score:(picked.has(r.e.groupId)?100:0)+(required.has(r.e.groupId)?200:0)+score(words([r.e.incident,...(r.e.citations??[]).map(c=>c.quote)].join(' ')))})).sort((a,b)=>b.score-a.score||b.i-a.i))if(row.score>0&&(!primary||revisit||required.has(row.e.groupId)))addEvent(row);

  const rules=Object.entries(reflections.patterns??{}),requiredRules=new Set([...draftPatterns.map(p=>p.key),...draftObservations.map(o=>o.key),...(batch.views??[]).flatMap(v=>(v.trials??[]).map(t=>t.key))]);
  const patterns={};let patternChars=0;
  function compactRule(p){
    p=assessedRule(p);
    if((!demand||lookup?.scope==='rules')&&size(p)<=2400)return p;
    const result={...p};
    for(const key of ['support','counter','observations'])if(p[key])result[key]=(demand&&!lookup?[]:p[key].slice(-4)).map(({quote,reason,citations,...v})=>({...v,...(citations?{citations:seqs(citations)}:{})}));
    result.historyProjection={supportTotal:p.support?.length??0,counterTotal:p.counter?.length??0,observationTotal:p.observations?.length??0,independentSupport:independent(p.support??[]),currentSessionIsSupport:(p.support??[]).some(s=>s.sessionId===batch.sessionId),note:'Recent evidence subset; full counts and current status computed locally. Omitted evidence remains in source.'};return result;
  }
  const addRule=([key,p],must=false)=>{if(Object.hasOwn(patterns,key))return;const value=compactRule(p),chars=size([key,value]);if(Object.keys(patterns).length>=L.patternRows||patternChars+chars>L.patternChars){if(must)contextLimit('required rule budget');return;}patterns[key]=value;patternChars+=chars;};
  for(const r of rules)if(requiredRules.has(r[0]))addRule(r,true);
  if(demand){if(lookup?.scope==='rules')for(const r of rules.map(r=>({r,score:score(words(r[0]+' '+r[1].scope+' '+r[1].rule))})).sort((a,b)=>b.score-a.score||a.r[0].localeCompare(b.r[0])))if(r.score>0)addRule(r.r);}
  else if(rules.length<=L.patternRows)for(const r of rules)addRule(r);
  else for(const r of rules.map(r=>({r,score:score(words(r[0]+' '+r[1].scope+' '+r[1].rule))})).sort((a,b)=>b.score-a.score||a.r[0].localeCompare(b.r[0])))if(r.score>0)addRule(r.r);
  const effects={};let effectChars=0;for(const key of new Set([...required,...picked]))if(Object.hasOwn(relationEffects,key)){const chars=size([key,relationEffects[key]]);if(effectChars+chars>L.effectChars){if(required.has(key))contextLimit('relation effect budget');continue;}effects[key]=relationEffects[key];effectChars+=chars;}
  return {entries:selected,selectedGroups:[...picked],reflections:{...reflections,events:Object.fromEntries(eventRows.filter(r=>events.has(r.id)).map(r=>[r.id,events.get(r.id)])),patterns},relationEffects:effects,
    meta:{mode:demand?'layered-on-demand':'local-incremental',memory:{mode:selected.length===entries.length?'complete':'bounded',total:entries.length,included:selected.length,omitted:entries.length-selected.length,groups:picked.size,coreChars:used,budget:L.memoryChars},events:{total:eventRows.length,included:events.size,omitted:eventRows.length-events.size},patterns:{total:rules.length,included:Object.keys(patterns).length,omitted:rules.length-Object.keys(patterns).length},relationEffects:{total:Object.keys(relationEffects).length,included:Object.keys(effects).length},draftExpansion:!!draft,limits:L,note:demand?'Ordinary batches carry only short working memory and current evidence. Archive access requires an exact identity, an actually injected trial rule, or a bounded explicit lookup. Complete selected attitude lineages and full local commit checks remain mandatory. Omitted is not absent.':'Local lexical retrieval + recent anchors + complete selected attitude lineages. Draft identities expand review. Unselected is not absent. Full ledger remains authoritative for deduplication, observation gates and commit; no source record is deleted or rewritten.'}};
}

// Working memory is a small read view, never the archival ledger or a write input.
export function workingMemory(snapshot){
  if(typeof snapshot.workingMemory==='string'){
    if(snapshot.workingMemory.length>1800)contextLimit('published working memory');
    return {text:snapshot.workingMemory,source:'same-generation published fuzzy memory',commitId:snapshot.workingMemoryCommit??null};
  }
  // Legacy snapshots/replay fixtures have no publication: whole original rows,
  // newest first, with an explicit bound; no sentence slicing or new assertions.
  const rows=[];let used=0;for(const e of [...snapshot.entries].reverse()){if(typeof e.text!=='string')continue;if(used+e.text.length>800)continue;rows.push(e.text);used+=e.text.length;if(rows.length===8)break;}
  return {text:rows.join('\n'),source:'bounded recent fuzzy memory fallback; archive not loaded'};
}
// Current evidence is never projected here. Only repeated historical evidence is
// bounded; every selected memory keeps its exact text, attitude and version chain.
export function projectHistory(entries,reflections,batch,labels={},forceCompact=false){
  const memories=entries.map(e=>({...e,...(labels[e.incidentId]?{incident:labels[e.incidentId]}:{})}));
  const allEvents=Object.entries(reflections.events??{}).map(([id,e])=>[id,{...e,...(labels[e.groupId]?{incident:labels[e.groupId]}:{})}]);
  if(!forceCompact&&JSON.stringify([memories,reflections]).length<=24000)return {entries:memories,reflections:{...reflections,events:Object.fromEntries(allEvents)},meta:{mode:'semantic',events:{total:allEvents.length,included:allEvents.length,omitted:0},note:'Full small history; source ledger unchanged.'}};
  const target=words((batch.messages??[]).filter(m=>m.role==='user').map(m=>m.text).join('\n'));
  const ranked=memories.map((e,i)=>({i,e,score:[...words(e.text+' '+(e.incident??''))].filter(w=>target.has(w)).length})).sort((a,b)=>b.score-a.score||String(b.e.lastSeen??'').localeCompare(String(a.e.lastSeen??''))||a.i-b.i);
  const keepQuotes=new Set(),scores=new Map();let quoteChars=0;
  for(const {i,e,score} of ranked){scores.set(e.incidentId,Math.max(scores.get(e.incidentId)??0,score));const size=JSON.stringify(e.citations??[]).length;if(keepQuotes.size<8&&quoteChars+size<=4000){keepQuotes.add(i);quoteChars+=size;}}
  // Stable memory cores precede query-dependent evidence. Mixing a different
  // quote selection into every old row destroys the provider's reusable prefix.
  const compact=memories.map(e=>{const {createdAt,repeats,...rest}=e;return {...rest,citations:seqs(e.citations)};});
  const historicalEvidence=memories.filter((_,i)=>keepQuotes.has(i)).map(e=>({id:e.id,citations:e.citations}));
  const candidates=allEvents.map(([id,e],i)=>({id,e,i,score:(scores.get(e.groupId)??0)+(e.sessionId===batch.sessionId?10:0)})).sort((a,b)=>b.score-a.score||b.i-a.i);
  const selected=new Set();let used=0;
  for(const {id,e} of candidates){const value={...e,citations:seqs(e.citations)},size=JSON.stringify([id,value]).length;if(used+size<=12000){selected.add(id);used+=size;}}
  const events=Object.fromEntries(allEvents.filter(([id])=>selected.has(id)).map(([id,e])=>[id,{...e,citations:seqs(e.citations)}]));
  const patterns=Object.fromEntries(Object.entries(reflections.patterns??{}).map(([key,value])=>{const p=assessedRule(value);return [key,{...p,
    ...(p.support?{support:p.support.map(e=>({...e,citations:seqs(e.citations)}))}:{}),
    ...(p.counter?{counter:p.counter.map(e=>({...e,citations:seqs(e.citations)}))}:{}),
    ...(p.observations?{observations:p.observations.map(({quote,reason,...e})=>e)}:{})}];}));
  // Identity interning is one-to-one, seeded in source order, before selection.
  // Full identities stay in the host snapshot; aliases never enter a draft or DB.
  const maps={memory:new Map(),incident:new Map(),session:new Map(),batch:new Map()};
  const ref=(kind,value)=>{if(typeof value!=='string')return value;const m=maps[kind];if(!m.has(value))m.set(value,kind[0]+m.size);return m.get(value);};
  for(const e of memories){ref('memory',e.id);ref('memory',e.revisionOf);ref('incident',e.incidentId);ref('session',e.sourceSession);}
  for(const [id,e] of allEvents){ref('memory',id);ref('incident',e.groupId);ref('session',e.sessionId);}
  const internRow=e=>({...e,...(e.id!==undefined?{id:ref('memory',e.id)}:{}),...(e.revisionOf!==undefined?{revisionOf:ref('memory',e.revisionOf)}:{}),...(e.incidentId!==undefined?{incidentId:ref('incident',e.incidentId)}:{}),...(e.groupId!==undefined?{groupId:ref('incident',e.groupId)}:{}),...(e.sourceSession!==undefined?{sourceSession:ref('session',e.sourceSession)}:{}),...(e.sessionId!==undefined?{sessionId:ref('session',e.sessionId)}:{}),...(e.batchId!==undefined?{batchId:ref('batch',e.batchId)}:{})});
  const projectedPatterns=Object.fromEntries(Object.entries(patterns).map(([key,p])=>[key,{...p,...(p.support?{support:p.support.map(internRow)}:{}),...(p.counter?{counter:p.counter.map(internRow)}:{}),...(p.observations?{observations:p.observations.map(internRow)}:{}),...(p.trialBatch?{trialBatch:ref('batch',p.trialBatch)}:{}),...(p.createdBatch?{createdBatch:ref('batch',p.createdBatch)}:{}),...(p.suspendedBy?{suspendedBy:ref('batch',p.suspendedBy)}:{})}]));
  const currentSession=ref('session',batch.sessionId),currentBatch=ref('batch',batch.id);
  return {entries:compact.map(internRow),reflections:{...reflections,events:Object.fromEntries(Object.entries(events).map(([id,e])=>[ref('memory',id),internRow(e)])),patterns:projectedPatterns},historicalEvidence:historicalEvidence.map(internRow),meta:{mode:'bounded-history',events:{total:allEvents.length,included:selected.size,omitted:allEvents.length-selected.size,budget:12000},memoryQuotes:{total:memories.length,included:keepQuotes.size,omitted:memories.length-keepQuotes.size},references:{mode:'one-to-one payload aliases',currentSession,currentBatch,sourceMapHash:hash(json(Object.fromEntries(Object.entries(maps).map(([k,m])=>[k,[...m]]))))},patterns:'All keys, definitions, statuses, source identities and outcomes retained; historical quotations/reasons omitted.',note:'Read-time history projection only. Historical evidence is separate from stable memory cores. IDs are local aliases, not new incident labels. Omitted evidence still exists; do not infer absence. Current evidence is complete. Machine validation/reduction use the original full snapshot.'}};
}

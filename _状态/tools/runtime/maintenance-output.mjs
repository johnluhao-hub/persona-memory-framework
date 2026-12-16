import {validateAnchors} from './fuzzy-anchors.mjs';
import {hash} from './storage.mjs';
import {citationCatalog,groupQuoteLines,literalQuoteSources,eventTimeIssues} from './source-provenance.mjs';
export {citationCatalog};

// Only machine-generated categories and field locations enter a staged retry.
// Raw candidate wording and unverified reviewer accusations stay in the audit.
export function stagedGenerationIssue(error){
  const message=error.message??'';
  const stage=error.groupStage??message.match(/^event-(?:plan|[1-5])\b/u)?.[0]??'event-plan';
  const location=message.match(/(?:plan\.events|events|claims|bindings|citations|anchors|memory|plan)(?:\[\d{1,3}\]|\.[A-Za-z]{1,24})+/u)?.[0]??stage;
  const singleClaim=/give each assertion its own claim with no terminal punctuation/iu;
  const choices=[
    [singleClaim,'同一 field 可以重复提交多项 claim。一项只写一个主体的一条谓语，首条来源取该动作或表态的实际执行者，其他人的动作要另起一项。保留改变结论的条件与主句在同一项。句末标点由宿主补，body 不写句末标点。'],
    [/memory\.text|provide content only through claims/iu,'有 claims 时省略 event.memory.text；正文仅由 claims[].body 生成，原本暖冷文本也不要重复写入 anchors。'],
    [/unknown.*(?:source ref|row)|ref.*not.*directory/iu,'逐项从当前 sourceIndex 逐字选择 ref；助手用 a 加序号，成员使用 u 加序号和 .s 行号，不能只看序号猜身份。'],
    [/one valid JSON|invalid JSON/iu,'每次只输出当前阶段的一个合法 JSON 对象，逐层闭合。'],
    [/literal|single-line|own words|exact.*quote|forward header/iu,'从该事件约定的原行逐字摘引一个完整单行片段，保留标点、写明 ref，排除转述头。'],
    [/row ref|rows|eventEvidenceRange|outside|absent from this fixed event/iu,'核对计划的真实行及本事件引用范围。缺的必要原行使用有界补查。'],
    [/subject|actor|speaker|one assertion/iu,'每项只写一个谓语，首条来源的真实发言人决定主体。不同主体各自绑定。'],
    [/keyword|characters|shorten|exceeds/iu,'分别核对生成后各档的字数上限，压缩有据的谓语，保留原意与主体。'],
    [/bool|arousal|direction|attitude|evidence/iu,'核对事件字段类型、允许取值和依据。态度、条件、证据布尔值按原文分别判断。'],
  ];
  let rule=choices.find(([pattern])=>pattern.test(message))?.[1]??'对照 stageContract 的必填字段、结构和逐句约束，重新检查本阶段的输出。';
  const facts=error.groupClauseFacts;
  if(singleClaim.test(message)&&Number.isSafeInteger(facts?.count)&&facts.count>=0&&facts.count<=251){
    rule+=' 本项检测到 '+facts.count+' 段。';
    // Never extract purported refs or model prose from an exception string.
    // Only the host's fixed-row and literal-excerpt checks generate this list.
    for(const row of (Array.isArray(facts.checked)?facts.checked:[]).slice(0,8)){
      if(!Number.isSafeInteger(row?.index)||row.index<0||row.index>=8||typeof row.ref!=='string'||!/^(?:a\d{1,16}|u\d{1,16}\.s\d{1,8})$/u.test(row.ref))continue;
      rule+=(row.index===0?' 首源坐标 ':' 补证坐标 sources['+row.index+'] ')+row.ref+'。';
    }
  }
  return {stage:stage.replace(/-repair$/u,''),location,rule};
}
// Concrete feedback from the previous candidate, never a repaired candidate or
// an inferred relationship decision. The normal gates and review still decide.
export function generationRepairGuide(previousDraft,batch){
  const issues=[],relation=previousDraft?.relation;
  if(Number.isFinite(relation?.delta)&&relation.delta!==0&&(!Array.isArray(relation.citations)||!relation.citations.length))issues.push({path:'relation.citations',code:'NONZERO_RELATION_REQUIRES_EVIDENCE',delta:relation.delta,rule:'Supply at least one literal current-user citation supporting this relationship change. Event citations are not inherited. Use a current citationCatalog quoteRef or exact quote. Do not force delta=0 merely to pass; determine delta from evidence and preserve the original review standard.'});
  for(const [i,event] of (Array.isArray(previousDraft?.events)?previousDraft.events:[]).entries())for(const issue of eventTimeIssues(batch,event,'events['+i+'].memory'))issues.push({...issue,code:'TIMELESS_MEMORY_REQUIRED',rule:'Rewrite this narrative field while preserving the event meaning, actor, negation and attitude. For discussion ABOUT date wording, describe the mistaken interpretation of a relative date, without repeating the unquoted relative-time token. Preserve citations.quote and original messages verbatim. Do not drop the event just to pass.'});
  for(const [i,o] of (Array.isArray(previousDraft?.observations)?previousDraft.observations:[]).entries())if(o&&typeof o==='object'&&typeof o.reminded!=='boolean')issues.push({path:'observations['+i+'].reminded',code:'EXPLICIT_REMINDER_BOOLEAN_REQUIRED',rule:'Supply an explicit JSON boolean true or false from actual reminder evidence, even for not-assessed. Never coerce, default or erase real counterevidence to pass.'});
  return issues;
}
// Wire conveniences only: source records and the strict internal draft schema stay unchanged.
export function resolveGeneratedAnchorText(wire){
  const draft=structuredClone(wire);
  if(![2,3].includes(draft?.schema)||!Array.isArray(draft.events))return draft;
  for(const event of draft.events){
    const memory=event?.memory,anchors=memory?.anchors;
    // Never replace an explicitly supplied text, including null or bad text.
    // This is a single-representation wire form, not repair of contradictory prose.
    if(!memory||Object.hasOwn(memory,'text')||!anchors)continue;
    if(![1,2].includes(anchors.schema)||typeof anchors.event!=='string'||typeof anchors.attitude!=='string'||!Array.isArray(anchors.details)||anchors.details.some(d=>typeof d!=='string'))throw Object.assign(Error('invalid anchors-only draft; event/attitude/details must use the strict anchor schema'),{code:'REVISION'});
    const text=anchors.event+anchors.attitude+anchors.details.join('');
    try{validateAnchors(text,anchors);}catch(error){throw Object.assign(error,{code:'REVISION'});}
    memory.text=text;
  }
  return draft;
}
export function incidentCatalog(entries,reflections={},labels={},{budget=6000}={}){
  const candidates=new Map();
  function add(id,label,hasMemory){if(typeof label!=='string'||!label.trim()||label.length>100||hash(label.trim().toLowerCase())!==id)return;const prior=candidates.get(id);if(prior)prior.hasMemory||=hasMemory;else candidates.set(id,{incidentId:id,incident:label,hasMemory});}
  for(const e of entries??[])add(e.incidentId,labels[e.incidentId]??e.incident,true);
  for(const e of Object.values(reflections.events??{}))add(e.groupId,labels[e.groupId]??e.incident,false);
  const rows=[];let used=0,omitted=0;
  for(const e of candidates.values()){const row={ref:'old'+rows.length,...e},size=JSON.stringify(row).length;if(used+size>budget){omitted++;continue;}rows.push(row);used+=size;}
  return {rows,omitted,rule:'For the SAME old experience, output incidentRef instead of incident. The host copies the verified original label exactly. New experiences use incident and omit attitude. A reference is not proof of sameness; independent semantic review remains required.'};
}
export function resolveIncidentRefs(wire,catalog){
  const draft=structuredClone(wire),rows=new Map((catalog?.rows??[]).map(r=>[r.ref,r]));
  function resolve(row,at){
    if(!row||typeof row!=='object'||!Object.hasOwn(row,'incidentRef'))return;
    const source=rows.get(row.incidentRef);
    if(Object.hasOwn(row,'incident')||!source||typeof source.incident!=='string'||hash(source.incident.trim().toLowerCase())!==source.incidentId){
      const guide=rows.size?'use exactly one verified incidentRef from this request incidentCatalog only for the same old experience':'incidentCatalog.rows is empty; this request offers zero incidentRef values. For a new experience use incident with its evidence-grounded label; if identity genuinely needs older evidence, request bounded history';
      throw Object.assign(Error('invalid incident reference at '+at+'.incidentRef; '+guide+'; never invent a reference or rename an old experience'),{code:'REVISION',issue:'GENERATION_INCIDENT_REFERENCE'});
    }
    row.incident=source.incident;delete row.incidentRef;
  }
  for(const name of ['events','patterns','aboutYou'])if(Array.isArray(draft?.[name]))for(const [i,row] of draft[name].entries())resolve(row,name+'['+i+']');
  resolve(draft?.relation,'relation');return draft;
}
export function resolveCitationRefs(batch,wire){
  const draft=structuredClone(wire),catalog=new Map(citationCatalog(batch).rows.map(r=>[r.quoteRef,r])),issues=[];
  function diagnose(c,path,reason){
    const seq=Number.isSafeInteger(c.seq)&&c.seq>=0?c.seq:null;
    const message=batch.messages?.find(m=>m.seq===seq&&m.role==='user');
    let options=[...catalog.values()].filter(row=>row.seq===seq);
    const submitted=Object.hasOwn(c,'quoteRef')?c.quoteRef:c.ref;
    // A speaker component can locate the requested row for diagnostics only.
    // It never resolves an identifier or authorizes a different speaker's quote.
    const member=typeof submitted==='string'&&submitted.match(/^u(\d+)\.s(0|[1-9]\d*)(?:\.|$)/u);
    const sameMember=Array.isArray(message?.speakers)&&member&&member[1]===String(seq);
    if(sameMember)options=options.filter(r=>r.quoteRef.startsWith('u'+seq+'.s'+member[2]+'.'));
    const source=sameMember?'seq='+seq+' speakerRow=s'+member[2]:'seq='+(seq??'<invalid>');
    let detail='no current user row at this seq; select a genuine current user row and its exact quote';
    if(message){
      const literal=Array.isArray(message.speakers)?'copy a single-line literal from the intended evidence.messages[].speakers[].text (exclude transport labels)':'copy a single-line literal from the current evidence.messages[].text';
      detail=options.length?'listed quoteRef options for this row (copy only if the actual quote supports the claim): '+options.slice(0,6).map(r=>r.quoteRef).join(', ')+(options.length>6?' (more in citationCatalog.rows)':'')+'; or '+literal:'no quoteRef is listed for this row; use {seq,quote} and '+literal;
    }
    issues.push(path+' ('+source+'): '+reason+'; '+detail+'.');
  }
  function resolve(cites,at){
    if(!Array.isArray(cites))return;
    for(const [i,c] of cites.entries()){
      if(c&&typeof c==='object'&&Object.hasOwn(c,'ref')){diagnose(c,at+'['+i+'].ref','ref is not an accepted field');continue;}
      if(!c||typeof c!=='object'||!Object.hasOwn(c,'quoteRef'))continue;
      const row=catalog.get(c.quoteRef);
      if(Object.keys(c).some(k=>!['seq','quoteRef'].includes(k))||!row||row.seq!==c.seq){
        diagnose(c,at+'['+i+'].quoteRef',!row?'submitted identifier is not in this request catalog':row.seq!==c.seq?'submitted identifier belongs to a different seq':'reference form permits exactly seq and quoteRef');
        continue;
      }
      const resolved={seq:row.seq,quote:row.quote};
      if(batch.transport?.group===true&&new Set(groupQuoteLines(batch,resolved).map(r=>r.physicalLine)).size>1)resolved.quoteRef=row.quoteRef;
      cites[i]=resolved;
    }
  }
  for(const name of ['events','patterns','aboutYou'])if(Array.isArray(draft?.[name]))for(const [i,row] of draft[name].entries())resolve(row?.citations,name+'['+i+'].citations');
  resolve(draft?.relation?.citations,'relation.citations');
  if(issues.length)throw Object.assign(Error('invalid citation reference(s): '+issues.join('\n')+'\nUse the complete printed identifier or an exact current-user {seq,quote}; never construct or shorten a quoteRef.'),{code:'REVISION',issue:'GENERATION_CITATION_REFERENCE'});
  return draft;
}

// Inspect only a prefix already rejected by JSON.parse. Quoted text is a single
// token, so delimiters and escaped quotes inside an original citation stay data.
function openEventAtError(raw,error){
  const position=error.message.match(/\bposition (\d+)/u)?.[1];
  if(position===undefined)return null;
  const at=Number(position),found=raw[at];
  if(found!==']'&&found!=='{')return null;
  const stack=[];
  let index=null,last=null,previous=null;
  for(const [token] of raw.slice(0,at).matchAll(/"(?:\\[\s\S]|[^"\\])*"|[[\]{},:]/gu)){
    if(token==='['||token==='{'){
      if(stack.length===1&&stack[0]==='{'&&token==='['&&last===':'&&previous==='"events"')index=0;
      stack.push(token);
    }else if(token===']'||token==='}'){
      if(stack.length===2)index=null;
      stack.pop();
    }else if(token===','&&stack.length===2&&index!==null)index++;
    previous=last;last=token;
  }
  if(index===null||stack.join('')!=='{[{'||(found==='{'&&last!==','))return null;
  return {index,at,found};
}

export function parseMaintenanceOutput(text,kind){
  const raw=text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
  try{return JSON.parse(raw);}
  catch(error){
    const event=kind==='generation'?openEventAtError(raw,error):null;
    if(event){
      const next=event.found===']'?'closing the events array with "]"':'the comma that introduces the next event object';
      throw Object.assign(Error('generation response is not one valid JSON object: events['+event.index+'] is still open at position '+event.at+'. Close this event with "}" before '+next+'. Regenerate the complete JSON object from the fixed evidence.'),{code:'REVISION',issue:'GENERATION_EVENT_CLOSURE'});
    }
    throw Object.assign(Error(kind+' response is not one valid JSON object: '+error.message+'; output exactly one complete JSON object, without commentary or a second object'),{code:kind==='review'?'REVIEW_FORMAT':'REVISION'});
  }
}

export const REVIEW_CONTRACT='risk-routed-tiers-v3';

export const GROUP_MACHINE_REASON='Group draft admitted by machine checks; no independent review required.';

export const MAIN_MACHINE_REASON='Main library routine draft admitted by machine checks; no independent review required.';

// Treat a possible action or correction in either impression as a reason to ask for review.
function impressionNeedsReview(a){
  return [a?.attitude,a?.keywords?.attitude].some(t=>t&&(
    /亲手|贴(?:了|进|上|好)|陪[他她你]|替[他她你](?:做|办|问|写|去|买|记|说|跑)|约[他她你]|一起(?:去|逛|散步)|答应|承诺|约好|交付|保证替|算岔|算错|看错|理解错|搞错|讲错|误解了|发(?:了|过|给|出|送|完)|已经把|办好了|帮忙|订票|预订|预约|下单|提交|寄出|做完|写完|改完|传完|完成了|删掉|记错|改口|纠正|弄错|认错|更正|说错|答错|\b(?:promised|delivered|sent|booked)\b/iu.test(t)||
    /(?:我|咱|本鱼|本鲸|本人|助手|\b(?:I|we)\b).{0,32}(?:帮|替|给他|给她|已经|曾经|过了|发出|发给|发送|寄出|预约|预订|下单|提交|完成|处理|做完|做了|去了|去过|写了|查了|改了|说过|看过|陪他|帮他|帮她|回复|提醒|送了|传了|删了|加了|交了)/iu.test(t)));
}
// A citation belongs to its own seq (and, in an aggregate, its own member).
// A snippet of a conditional or a quotation cannot establish a polarity.
function preference(t){
  const x=/^(?:最|很|特别|非常|真的)?(喜欢|喜爱|不喜欢|讨厌|厌恶|反感|爱吃|不爱吃|偏爱|更喜欢)([\p{L}\p{N}]{1,24})[。！!]?$/u.exec(t);
  if(!x||/如果|除非|其实|才怪|不过|但是|还是|并非|之前|以后|从前|[吗呢谁么]/u.test(x[2]))return null;
  return {object:x[2],positive:['喜欢','喜爱','爱吃','偏爱','更喜欢'].includes(x[1])};
}
function preferenceSource(batch,c){
  if(typeof c?.quote!=='string'||!c.quote.trim().startsWith('我'))return null;
  const fact=preference(c.quote.trim().slice(1));if(!fact)return null;
  const group=batch.transport?.group===true,m=batch.messages?.find(row=>row.seq===c.seq&&row.role==='user');
  if(!m)return {uncertain:true};
  let utterance=m.text,subject='他';
  if(group){
    const rows=groupQuoteLines(batch,c);
    if(rows.length!==1)return {uncertain:true};
    const row=rows[0],speaker=m.speakers[Number(row.speakerRef.split('.s')[1])];
    subject=row.speakerName;utterance=speaker?.text;
    if(!subject||speaker?.speakerId!==row.speakerId)return {uncertain:true};
  }
  const words=t=>t?.trim().replace(/[。！!]$/u,'');
  return words(utterance)===words(c.quote)?{subject,fact}:{uncertain:true};
}
function preferenceClaims(a,subject){
  return [['event',a.event],['warm',a.warm],['keywords.event',a.keywords.event],...a.details.map((d,k)=>['details['+k+']',d])].map(([key,t])=>{
    const wording=t.startsWith(subject)?t.slice(subject.length).replace(/^说/u,''):t;
    return {key,text:t,expressed:preference(wording)};
  });
}
// Review uncertainty or an added deed. Free impressions are never selected
// from a dictionary. Only a proven reversal survives as a hard rejection.
function evidenceRisk(batch,{memory:m,citations}){
  const a=m.anchors;
  if(!m.evidence||a?.schema!==2||!a.keywords||!citations?.length||impressionNeedsReview(a))return true;
  if(citations.length!==1)return false;
  const source=preferenceSource(batch,citations[0]);
  if(!source)return false;
  if(source.uncertain)return true;
  const {subject,fact}=source;
  return preferenceClaims(a,subject).some(({expressed,text})=>
    (expressed&&(expressed.object!==fact.object||expressed.positive!==fact.positive))||
    !text.includes(fact.object)||/买|售|签收|送达|已经|后来|交付|订购|拿到|去了|还[有要]|另外|[，,、]还/u.test(text.replace(fact.object,'')));
}
export function assertPreferenceConsistency(batch,draft){
  for(const [i,e] of draft.events.entries()){
    const a=e.memory?.anchors;
    if(a?.schema!==2||e.citations?.length!==1)continue;
    const source=preferenceSource(batch,e.citations[0]);if(!source||source.uncertain)continue;
    const {subject,fact}=source;
    for(const {key,expressed} of preferenceClaims(a,subject)){
      if(expressed&&expressed.object===fact.object&&expressed.positive!==fact.positive)
        throw Object.assign(Error('events['+i+'].memory.anchors.'+key+': preference contradicts the complete human statement; preserve the original speaker and polarity or omit the unsupported claim'),{code:'REVISION'});
    }
  }
}


function mainNeedsReview(batch,draft){
  if(draft.schema!==3||draft.relation?.delta!==0||draft.patterns?.length||draft.observations?.length||draft.aboutYou?.length)return true;
  return draft.events.some(({memory:m,citations})=>{
    if(!m)return false;
    if(m.attitude==='same'||m.attitude==='changed'||!m.evidence||m.evidence.confirmed===true||m.evidence.corrected===true)return true;
    const a=m.anchors;if(evidenceRisk(batch,{memory:m,citations}))return true;
    const facts=[a.event,...a.details,a.warm,a.keywords.event].join('\n');
    // Uncertain first-person factual agency is routed to review. The user's own quoted speech is distinct.
    const narration=facts.replace(/“[^”\n]*”|「[^」\n]*」|‘[^’\n]*’|"[^"\n]*"/gu,'').replace(/(他|她|用户|主人)(?:曾经|刚刚|又)?(?:告诉|提醒|询问|问|送给|送|给)我/gu,'$1').replace(/(他|她|用户|主人)(?:跟|对|向)我(?=[说讲提聊])/gu,'$1');
    const agency=narration.replace(/(?:我|咱)(?:觉得|听着|看着|挺喜欢|很喜欢|喜欢|印象里|有点好奇)/gu,'');
    if(/我|咱|助手|本人|本鱼|本鲸|\b(?:I|we|assistant)\b/iu.test(agency))return true;
    return /答应|承诺|保证替|约好|替(?:他|她|你)|帮(?:他|她|你).{0,12}(?:提交|完成|发送|订好|做好|交付)|交付|承接|promis(?:e|ed)|deliver(?:ed)?/iu.test([narration,a.attitude,a.keywords.attitude].join('\n'));
  });
}

// Routing after validation. Group admission retains its own speaker checks.
export function needsIndependentReview(batch,draft,{personaText='',personaPresets=[]}={}){
  if(!batch.transport||batch.transport.kind==='qq-owner-private')return mainNeedsReview(batch,draft);
  if(batch.transport.kind!=='qq-channel'||batch.transport.group!==true)return true;
  const memories=draft.events.filter(e=>e.memory);
  if(!memories.length)return false;
  // A real member's quote is necessary, but a bot's nearby story may still
  // be misattributed. Keep independent semantic review for this mixed case.
  if(batch.messages.some(m=>m.contextOnly||m.speakers?.some(s=>s.contextOnly)))return true;
  const aliases=['deepseek',...personaPresets,
    personaText.match(/^#\s*(?:角色卡\s*[:：]\s*)?([^\n（(｜|:：]+)/mu)?.[1],
    personaText.match(/(?:你是|你的名字是)\s*([\p{L}\p{N}_-]+)/u)?.[1]];
  const names=aliases.filter(a=>a?.trim()).map(a=>a.trim().toLowerCase());
  const messages=batch.messages.filter(m=>m.role==='user');
  if(messages.some(m=>m.speakers?.some(s=>names.some(name=>s.speakerName?.toLowerCase().includes(name)))))return true;
  const sources=messages.flatMap(m=>literalQuoteSources(m,{group:true}));
  for(const {memory,citations} of memories){
    const a=memory.anchors,flags=memory.evidence;
    if(evidenceRisk(batch,{memory,citations}))return true;
    if(flags.hasOutcome||flags.confirmed||flags.corrected||memory.attitude==='same'||memory.attitude==='changed')return true;
    const facts=(a?[a.event,...a.details,a.warm,a.keywords?.event]:[memory.text]).filter(Boolean).join('\n');
    const narration=facts.replace(/“[^”\n]*”|「[^」\n]*」|‘[^’\n]*’|"[^"\n]*"/gu,'');
    if(/我|咱|本鱼|本鲸|本人|\b(?:I|me|my|we|our|us)\b/iu.test(narration))return true;
    const speakers=new Set();
    for(const s of sources){
      // Check the whole batch: the same words may occur under a different seq.
      if(narration.includes(s.speakerId)||(s.speakerName&&narration.includes(s.speakerName))||citations.some(c=>s.text.includes(c.quote)))speakers.add(s.speakerId);
      if(speakers.size>1)return true;
    }
    if(/另一(?:位|名|个)|两(?:人|位群友)|互相|一问一答/u.test(narration)&&new Set(sources.map(s=>s.speakerId)).size>1)return true;
  }
  return false;
}

function reviewFormat(message){
  throw Object.assign(Error('invalid independent review: '+message),{code:'REVIEW_FORMAT'});
}
export function validateVerdict(verdict,{draft}={}){
  if(!verdict||Array.isArray(verdict)||typeof verdict!=='object'||typeof verdict.accept!=='boolean'||
    typeof verdict.reason!=='string'||!verdict.reason.trim()||verdict.reason.length>4000)reviewFormat('accept must be boolean and reason a nonempty string');
  const keys=verdict.accept?['accept','reason']:['accept','reason','findings'];
  if(Object.keys(verdict).some(k=>!keys.includes(k)))reviewFormat('return only '+keys.join(', '));
  if(verdict.accept)return {accept:true,reason:verdict.reason};
  if(!Array.isArray(verdict.findings)||!verdict.findings.length)reviewFormat('findings must locate at least one actual defect');
  const findings=verdict.findings.map((f,i)=>{
    if(!f||typeof f.path!=='string'||f.path.length>180||!/^(?:review|events|patterns|observations|aboutYou|relation)(?:\[\d+\]|\.[A-Za-z][A-Za-z0-9]*)*$/.test(f.path)||
       typeof f.reason!=='string'||!f.reason.trim()||f.reason.length>1000||Object.keys(f).some(k=>!['path','reason'].includes(k)))reviewFormat('findings['+i+'] requires a draft field path and concrete reason');
    if(draft){
      let value=draft;
      for(const key of f.path.replace(/\[(\d+)\]/g,'.$1').split('.')){
        if(!value||typeof value!=='object'||!Object.hasOwn(value,key))reviewFormat('findings['+i+'].path is absent from draft: '+f.path);
        value=value[key];
      }
    }
    return {path:f.path,reason:f.reason};
  });
  return {accept:false,reason:verdict.reason,findings};
}
export const validateGroundedVerdict=validateVerdict;

export function groupCitationSpeakers(batch,citations,{previousDraft=false}={}){
  if(!Array.isArray(citations))return [];
  return citations.flatMap((citation,citationIndex)=>{
    if(typeof citation?.quote!=='string'||!citation.quote)return [];
    const m=batch.messages?.find(row=>row.seq===citation.seq&&row.role==='user');
    if(!Array.isArray(m?.speakers))return [];
    const matches=new Map();
    let lines;
    try{lines=groupQuoteLines(batch,citation);}
    catch(error){if(previousDraft&&error.code==='INVALID_GROUP_QUOTE_REF')return [];throw error;}
    for(const {speakerRef,speakerId,speakerName} of lines)matches.set(speakerRef,{speakerRef,speakerId,speakerName});
    return [{citationIndex,seq:citation.seq,quote:citation.quote,...(citation.quoteRef?{quoteRef:citation.quoteRef}:{}),matches:[...matches.values()]}];
  });
}

function surroundingRows(rows,cited){
  const indices=new Set();
  for(const [n,m] of rows.entries())if(cited.has(m.seq))for(let j=Math.max(0,n-2);j<=Math.min(rows.length-1,n+2);j++)indices.add(j);
  return [...indices].sort((a,b)=>a-b).map(i=>rows[i]);
}

function sampleRows(rows,limit){
  if(rows.length<=limit)return rows;
  return Array.from({length:limit},(_,i)=>rows[Math.floor(i*(rows.length-1)/Math.max(1,limit-1))]);
}

// A bounded navigation index into this batch only. An event's adjacent rows
// establish their order, never that the adjacent assistant actually said a claim.
export function groupAttributionGuide(batch,events){
  const messages=batch.messages??[],shown=new Set();
  function window(rows,cited){
    const members=rows.filter(m=>m.role==='user'),assistants=rows.filter(m=>m.role==='assistant');
    const anchors=sampleRows(members.filter(m=>cited.has(m.seq)),12);
    const other=sampleRows(members.filter(m=>!cited.has(m.seq)),Math.max(0,8-anchors.length));
    const own=sampleRows(assistants,6),selected=[...anchors,...other,...own].sort((a,b)=>a.seq-b.seq);
    for(const m of selected)shown.add(m);
    return {seqs:selected.map(m=>m.seq),omittedMemberTurns:members.length-anchors.length-other.length,omittedAssistantTurns:assistants.length-own.length};
  }
  const scopes=Array.isArray(events)?events.slice(0,5).map((event,eventIndex)=>{
    const cited=new Set((Array.isArray(event?.citations)?event.citations:[]).map(c=>c?.seq));
    return {eventIndex,...window(surroundingRows(messages,cited),cited)};
  }):[];
  const coverage=scopes.length?{events:scopes}:{batch:window(messages,new Set())};
  const rows=[...shown].sort((a,b)=>a.seq-b.seq).map(m=>{
    if(m.role==='user')return {seq:m.seq,role:m.role,speakerRows:m.speakers?.length??0};
    if(typeof m.text!=='string')return {seq:m.seq,role:m.role};
    const excerpt=m.text.slice(0,72).replace(/[\uD800-\uDBFF]$/u,'');
    return {seq:m.seq,role:m.role,excerpt,...(excerpt.length<m.text.length?{truncated:true}:{})};
  });
  return {rows,...coverage};
}

export function reviewEvidenceGuide(batch,draft){
  const rows=batch.messages??[],groups=[];
  for(const [i,e] of (draft.events??[]).entries()){
    const cited=new Set((e.citations??[]).map(c=>c.seq)),context=surroundingRows(rows,cited);
    const citationSpeakers=groupCitationSpeakers(batch,e.citations);
    groups.push({path:'events['+i+']',citationSeqs:[...cited],...(citationSpeakers.length?{citationSpeakers}:{}),contextSeqs:context.slice(0,40).map(m=>m.seq),omittedContextSeqs:Math.max(0,context.length-40),...(e.memory?.attitude?{attitude:{owner:'current persona, not user',mode:e.memory.attitude,currentAssistantSeqs:rows.filter(m=>m.role==='assistant').map(m=>m.seq),rule:'Check the original attitude lineage and distinguish actual spoken words from a newly expressed subjective impression. A changed persona attitude does not require the user to adopt or confirm that feeling. confirmed=true still requires explicit user confirmation of the event. changed appends a new version; old stored text/direction is never overwritten. No automatic acceptance: the same event and a genuine change must be supported.'}}:{})});
  }
  const qq=batch.transport?.kind==='qq-channel';
  return {narrator:qq?'memory.text is narrated by the current persona; each human is separately identified by speakers[].speakerId/name. Never merge group members or call them the private owner.':'memory.text is narrated by the current persona. Outside explicitly attributed quotes, 我 refers to assistant/current persona; 他/主人 refers to user. Inside evidence.messages, role identifies the original speaker; resolve 我 there within that message, not globally.',...(qq?{groupAttribution:groupAttributionGuide(batch,draft.events)}:{}),events:groups,rule:'Read these surrounding messages in the complete evidence before rejecting coreference, quantities or speaker attribution. These are navigation pointers, not new evidence or an automatic verdict.'};
}

export const REVIEW_MACHINE_CHECKS=Object.freeze({schema:'passed',literalCurrentHumanQuotes:'passed',singleLineAndLength:'passed',timelessNewMemoryText:'passed',completedTurnEligibility:'passed',independentObservationEligibility:'passed',meaningAndAttribution:'pending independent review'});

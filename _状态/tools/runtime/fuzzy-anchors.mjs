// Event/attitude anchors for short-lived fuzzy recall. No model calls or source I/O.
// Admission reviews all three expressions once. Fading selects approved text;
// it neither rewrites history nor calls a model. Legacy prefixes stay readable.
import {hash,json} from './storage.mjs';

export const ANCHOR_VERSION=1;
// Stored schema-1/2 drafts remain readable. New drafts require keyword views.
export const ANCHOR_DRAFT_SCHEMA=3;
export const isAnchorMethod=method=>['anchor-prefix','anchor-keywords'].includes(method);
const count=s=>Array.from(s).length;
const fail=message=>{throw Error('invalid fuzzy anchors: '+message);};
function sentence(s,at,{empty=false}={}){
  if(empty&&s==='')return;
  if(typeof s!=='string'||!s.trim()||s!==s.trim()||/[\r\n\x00-\x1f]/u.test(s)||!/[。！？]$/u.test(s))fail(at+' must be a complete, single-line sentence ending in 。！？');
}
export function validateAnchors(text,a){
  if(!a||Array.isArray(a)||![1,2].includes(a.schema)||Object.keys(a).some(k=>!(a.schema===2?['schema','event','attitude','details','warm','keywords']:['schema','event','attitude','details']).includes(k)))fail('schema/fields');
  sentence(a.event,'event');sentence(a.attitude,'attitude',{empty:true});
  if(!Array.isArray(a.details)||a.details.length>2)fail('details must contain at most two independent peripheral sentences');
  a.details.forEach((s,i)=>sentence(s,'details['+i+']'));
  const core=a.event+a.attitude;
  if(a.schema===1&&count(core)>160)fail('event + attitude exceeds 160 characters; shorten only safely, or explicitly submit anchorHold with the inseparable meaning for independent review');
  const assembled=core+a.details.join('');
  if(assembled!==text){
    const actual=Array.from(typeof text==='string'?text:''),expected=Array.from(assembled);let at=0;
    while(at<actual.length&&at<expected.length&&actual[at]===expected[at])at++;
    fail('text must equal event + attitude + details, verbatim and in order; first differing code-point index '+at+': text='+JSON.stringify(actual[at]??'<end>')+', anchors='+JSON.stringify(expected[at]??'<end>')+'. Preserve the intended meaning and make both representations identical, including punctuation; independent semantic review is still required');
  }
  if(a.schema===2){
    sentence(a.warm,'warm');
    const k=a.keywords;
    if(!k||typeof k!=='object'||Array.isArray(k)||Object.keys(k).some(x=>!['event','attitude'].includes(x)))fail('keywords needs event and attitude phrases');
    for(const [key,max,empty] of [['event',24,false],['attitude',18,true]]){
      const s=k[key];
      if(empty&&s==='')continue;
      if(typeof s!=='string'||!s.trim()||s!==s.trim()||count(s)>max||/[\r\n\x00-\x1f。！？!?；;·]/u.test(s)||/<!--|-->/u.test(s))fail('keywords.'+key+' must be a short single-line phrase of at most '+max+' characters, without sentence punctuation or a separator');
    }
    if((a.attitude==='')!==(k.attitude===''))fail('keywords.attitude must be empty exactly when the hot attitude is empty; do not invent or silently erase the attitude');
    if(/<!--|-->/u.test(a.warm))fail('warm cannot contain markup');
    const cold=[k.event,k.attitude].filter(Boolean).join(' · ');
    if(count(a.warm)>80||count(a.warm)>count(text))fail('warm must fit 80 characters and must not grow beyond hot');
    if(count(cold)>45||count(cold)>count(text))fail('cold keywords must fit 45 characters and must not grow beyond hot');
  }
  return a;
}
export function validateAnchorDecision(memory,{required=false,keywordRequired=false,path='memory'}={}){
  const anchored=memory.anchors!==undefined,held=memory.anchorHold!==undefined;
  if(anchored&&held)fail(path+' must choose anchors OR anchorHold, never both');
  if(!anchored&&!held){if(required)fail(path+' needs anchors; omission is not a retention decision. Use complete event/attitude sentences, details:[] when no safely removable detail exists; only an inseparable core over 160 characters may use anchorHold');return;}
  if(anchored){validateAnchors(memory.text,memory.anchors);if(keywordRequired&&memory.anchors.schema!==2)fail(path+' requires anchors.schema:2 with reviewed warm and cold keywords; legacy prefixes are read-only compatibility, not new generation');return;}
  const h=memory.anchorHold;
  if(!h||Array.isArray(h)||h.schema!==1||Object.keys(h).some(k=>!['schema','reason'].includes(k))||typeof h.reason!=='string'||h.reason!==h.reason.trim()||count(h.reason)<8||count(h.reason)>240||/[\r\n\x00-\x1f]/u.test(h.reason))fail(path+'.anchorHold needs {schema:1,reason:8-240 single-line characters describing the specific inseparable meaning}');
  if(typeof memory.text!=='string'||count(memory.text)<=160)fail(path+'.anchorHold cannot bypass anchors for a short memory; retain the complete sentence as event, attitude:"", details:[] when no safe split is needed');
}
export function anchorPreview(memory){
  const a=validateAnchors(memory.text,memory.anchors),core=a.event+a.attitude;
  const keyword=a.schema===2,warm=keyword?a.warm:core+(a.details[0]??''),cold=keyword?[a.keywords.event,a.keywords.attitude].filter(Boolean).join(' · '):core;
  return {schema:a.schema,kind:keyword?'anchor-keywords':'anchor-prefix',event:a.event,attitude:a.attitude,keywordText:cold,
    views:[['hot',memory.text,250],['warm',warm,80],['cold',cold,45]].map(([tier,text,targetChars])=>({tier,text,chars:count(text),targetChars,overTarget:count(text)>targetChars,charsSaved:count(memory.text)-count(text)})),
    rule:keyword?'Event and attitude become coarser: hot hook, warm gist, cold event keywords and the persona’s own impression. Transient feelings, causes and details may fade. Preserve necessary actor, negation, conditions and action status; never invent a positive ending or resolve an unresolved conflict. Historical attitude versions remain separate. Preview is not actual injection.':'Legacy approval: event and attitude stay verbatim; only independent peripheral sentences disappear. No automatic keyword backfill.'};
}
export function eventEvidenceRange(event,batch){
  const cited=(event.citations??[]).map(c=>c.seq).filter(seq=>Number.isSafeInteger(seq)&&batch.messages?.some(m=>m.seq===seq&&m.role==='user'));
  if(!cited.length)return null;
  const first=Math.min(...cited),last=Math.max(...cited);
  const nextUser=batch.messages.find(m=>m.role==='user'&&m.seq>last);
  const lastMessage=batch.messages.findLast(m=>m.seq>=last&&(!nextUser||m.seq<nextUser.seq));
  return {fromSeq:first,throughSeq:lastMessage?.seq??last};
}
export function anchorReviewTargets(draft,{batch}={}){
  return (draft.events??[]).flatMap((e,i)=>{
    if(!e.memory)return [];
    validateAnchorDecision(e.memory,{required:[2,3].includes(draft.schema),keywordRequired:draft.schema===3,path:'events['+i+'].memory'});
    if(e.memory.anchors){
      const preview=anchorPreview(e.memory);
      return [{eventIndex:i,path:'events['+i+'].memory.anchors',...preview,
        ...(batch&&e.memory.anchors.schema===2?{eventEvidenceRange:eventEvidenceRange(e,batch)}:{})}];
    }
    if(e.memory.anchorHold)return [{eventIndex:i,path:'events['+i+'].memory.anchorHold',kind:'original-held',text:e.memory.text,reason:e.memory.anchorHold.reason,rule:'Independently verify both the original meaning and the specific reason why its inseparable core cannot fit 160 characters. Acceptance retains the original, does not approve fading or automatic rewriting.'}];
    return [];
  });
}
function identity(e,libraryId){
  return hash(json([libraryId,e.id,e.incidentId??null,e.attitudeVersion??1,e.revisionOf??null,e.text,e.anchors,e.direction,e.type,e.arousal,e.occurredAt??null,e.sourceSession??null,e.citations??null,e.sourceRange??null]));
}
export function admitAnchors(entry,draft,verdict,{libraryId}={}){
  if(!entry.anchors&&!entry.anchorHold)return entry;
  if(verdict?.accept!==true)throw Error('fuzzy anchors require an independent accepting admission review');
  if(typeof libraryId!=='string'||!libraryId.trim())throw Error('fuzzy anchors require the admitted library identity');
  validateAnchorDecision(entry);
  if(entry.anchorHold)return entry; // No permission to fade or automatically rewrite.
  return {...entry,anchorAdmission:{schema:ANCHOR_VERSION,libraryId,entryHash:identity(entry,libraryId),draftHash:hash(json(draft)),reviewHash:hash(json(verdict))}};
}
export function anchoredEntry(e,{libraryId}={}){
  if(!e.anchors)return null;
  try{
    const a=e.anchorAdmission;
    if(a?.schema!==ANCHOR_VERSION||typeof a.libraryId!=='string'||!a.libraryId.trim()||libraryId!==undefined&&libraryId!==a.libraryId||a.entryHash!==identity(e,a.libraryId)||![a.draftHash,a.reviewHash].every(h=>/^[a-f0-9]{64}$/.test(h??'')))return null;
    return anchorPreview(e);
  }catch{return null;}
}
export function anchorVariants(e,sourceHash,libraryId){
  const preview=anchoredEntry(e,{libraryId});if(!preview)return null;
  return {method:preview.kind,keywordText:preview.keywordText,variants:preview.views.filter(v=>v.tier!=='hot').map(v=>({
    id:hash(json([preview.kind,ANCHOR_VERSION,sourceHash,e.anchorAdmission,v.tier,v.text])),tier:v.tier,text:v.text,action:v.charsSaved?'REWRITE':'NO_CHANGE',method:preview.kind,targetChars:v.targetChars,overTarget:v.overTarget
  }))};
}

export const ANCHOR_DRAFT_GUIDE=`新草稿 schema:3。每个非空 memory 写 anchors:{"schema":2,"event":"简短事件句。","attitude":"人格自己的短评。","details":[],"warm":"更短的概述。","keywords":{"event":"事件短语","attitude":"态度短语"}}。热档以15～50字为目标，写一件事和当时的主观印象；多人对话也尽量在50字内收住，只取可辨认的事件，不逐轮复述；细节、逐字原话及例外条件留底片按需查证。事件中实际保留的主体、条件、否定、计划或结果不得写反。态度依①自由生成，避免反复使用“心里有底”等套话；无需寻找同义助手发言。没有想留下的感受时两处态度都写空串。不得虚构谁曾说过某话、做过某事或有某种感受。event、非空 attitude、details 各句及 warm 均以。！？结尾，details 最多2句。省略 memory.text，由宿主逐字拼接 event + attitude + details；若提交 text 必须完全一致。温档≤80字且不长于热档。冷档用短语，可概括，keywords.event 为1～24字、attitude 为0～18字，不带句末标点；以“ · ”连接后总长≤45字且不长于热档。温档很短时，冷档短语可以比温档多几个字。新记忆一律写三档，重要但复杂的经历也只留能够辨认的钩子。无值得留下的事件可审过无事。旧记忆不回填。`;
export const ANCHOR_REVIEW_GUIDE=`核对热、温、冷三个实际视图。事实只核保留下来的含义、说话人与行动归属；可忘记精确措辞、数量、前因后果，仅保留话题。不能把群友说法写成主人或助手所为、把有条件的行为写成无条件的承诺、把计划写成已完成。态度和关键词中的态度是①对该事的主观印象，允许自由表达，不能仅因历史助手没有说出这句短评而拒绝。若写“我说过/答应过/做过”，仍作为事实核实。旧 anchor-prefix 仍保留原核心，original-held 核对不可拆理由。对整稿给一个结论即可。`;

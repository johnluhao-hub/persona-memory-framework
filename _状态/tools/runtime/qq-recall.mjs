import fs from 'node:fs';
import {config,hash} from './storage.mjs';
import {sourceFiles} from './workspaces.mjs';
import {projectKey} from '../film-connect.mjs';
import {readSource} from './source.mjs';
import {collectQQOwnerEvidence} from './qq-owner.mjs';
import {collectQQChannelEvidence,recallProjection} from './qq-channel.mjs';
import {published} from './transaction.mjs';
import {classifySession} from './source-provenance.mjs';
const text=b=>(b??[]).filter(x=>x.type==='text').map(x=>x.text??'').join('\n');
const parse=v=>{try{return JSON.parse(v);}catch{return null;}};

// Keep model numbers and compound nouns intact when removing conversational framing.
const framing=/还记不记得|还记得|麻烦帮我|能不能|我想问|帮我查(?:一下)?|请问|前几天|之前|上次|那天|当时|刚才|提到过?的?|说过的?|说的|聊过的?|讨论过的?|具体是|用的是|说的是|是什么|是哪(?:一)?[个款种台]|哪(?:一)?[个款种台]|什么型号|什么牌子|多少瓦|有没有|支持|[吗呢呀？?，,、。！!]/gu;
const wordsZh=new Intl.Segmenter('zh',{granularity:'word'});
function queryTerms(query){
  const terms=new Map();
  const clean=query.normalize('NFKC').toLowerCase().replace(framing,' ');
  for(const [word] of clean.matchAll(/[a-z0-9]+(?:[.+_-][a-z0-9]+)*|[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)){
    if(['的','是','了','我','一下','型号','帮忙'].includes(word))continue;
    terms.set(word,3);
    if(word.length>=3&&/^[\p{Script=Han}]+$/u.test(word)){
      let single='';
      for(const {segment,isWordLike} of wordsZh.segment(word)){
        // ICU may split a two-character noun (烧鸡、战棋) into two singletons.
        const term=segment.length===1?single+segment:segment;
        if(isWordLike&&term.length>=2&&!terms.has(term))terms.set(term,1);
        single=isWordLike&&segment.length===1?segment:'';
      }
    }
  }
  return terms;
}
// Rank is a property of this row and query. The last three keys uniquely order equal scores.
function compare(a,b){
  return b.score-a.score||b.time-a.time||b.seq-a.seq||(a.sessionId<b.sessionId?-1:a.sessionId>b.sessionId?1:0);
}

// Callers authenticate the live conversation token. This second boundary checks
// the library/session grants and projects only original human words or sent replies.
// Raw envelopes, credentials, system prompts and internal thoughts never leave here.
export function recallQQ(root,{key,sessionId,query,cursor,limit=6}={}){
  if(typeof query!=='string'||!query.trim()||query.length>160||!Number.isSafeInteger(limit)||limit<1||limit>10)throw Error('invalid bounded recall query');
  const c=config(root);if(!c)throw Error('memory library unavailable');
  const issues=[],files=sourceFiles(c,projectKey,{issues});if(issues.length)throw Error('memory source listing incomplete');
  const current=files.find(r=>r.id===sessionId);if(!current)throw Error('conversation source not registered');
  const limits={maxCompressedBytes:64*1024*1024,maxDecodedBytes:128*1024*1024};
  const active=readSource(current.file,c,limits),scope=active.classification.transport;
  if(active.classification.kind!=='main'||scope?.key!==key)throw Error('conversation memory scope rejected');
  const binding={scopeHash:hash(JSON.stringify([c.libraryId,key])),queryHash:hash(query)};
  let after=null;
  if(cursor){
    const v=parse(Buffer.from(String(cursor),'base64url').toString()),a=v?.after;
    if(JSON.stringify(v?.binding)!==JSON.stringify(binding)||!a||!Number.isSafeInteger(a.score)||a.score<1||
      !Number.isFinite(a.time)||!Number.isSafeInteger(a.seq)||a.seq<0||typeof a.sessionId!=='string'||!a.sessionId)
      throw Error('foreign or invalid recall cursor; restart the search');
    after=a;
  }
  const words=queryTerms(query),matches=[],errors=[];
  const authorized=new Set(scope.sessionIds??[sessionId,...Object.values(scope.messageSessions??{})]);
  let checked=0;
  for(const row of files.sort((a,b)=>fs.statSync(b.file).mtimeMs-fs.statSync(a.file).mtimeMs)){
    if(!authorized.has(row.id))continue;
    const source=row.id===sessionId?active:readSource(row.file,c,limits),s=source.classification.transport;
    if(source.classification.kind!=='main'||s?.key!==key)continue;
    checked++;
    const view=structuredClone(s);
    // Explicitly frozen, pre-integration source is available for recall only.
    // It is not retroactively queued, approved, or counted as a new memory event.
    if(s.kind==='qq-channel'&&s.legacy){
      if(hash(source.prefix(s.legacy.throughSeq))!==s.legacy.prefixHash)throw Error('historical source prefix changed');
      for(const e of source.events){
        if(e.seq>s.legacy.throughSeq)break;
        if(e.type!=='user/message'||e.data?.source?.kind!=='user')continue;
        const raw=text(e.data.content),marker='【本次消息快照】\n',at=raw.lastIndexOf(marker);if(at<0)continue;
        const p=parse(raw.slice(at+marker.length).split('\n')[0]);if(p?.key&&p.key!==key)continue;
        for(const m of [...(p?.messages??[]),...(p?.recent??[])]){
          if(m?.isSelf||m?.messageId==null||!/^\d+$/.test(String(m.userId))||typeof m.text!=='string')continue;
          if(!s.group&&String(m.userId)!==key.slice(8))continue;
          const id=String(m.messageId);if(view.messageFacts[id])continue;
          view.messageSessions[id]=source.header.id;view.messageFacts[id]={userId:String(m.userId),sender:String(m.sender??''),time:Number.isFinite(m.time)?m.time:e.time,...(!Number.isFinite(m.time)?{timeBasis:'dsh-delivery'}:{}),textHash:hash(m.text)};
        }
      }
    }
    const collect=s.kind==='qq-channel'?collectQQChannelEvidence:collectQQOwnerEvidence;
    const projection=recallProjection(view);
    const evidence=collect(source.events,{fromSeq:0,throughSeq:Number.MAX_SAFE_INTEGER},view);
    for(const m of evidence.messages){
      const shown=projection.message(m),body=shown.normalize('NFKC').toLowerCase();
      let score=0,first=Infinity;
      for(const [term,weight] of words){
        const pos=body.indexOf(term);
        if(pos>=0){score+=weight;first=Math.min(first,pos);}
      }
      if(!score)continue;
      const start=Math.max(0,Math.min(first,shown.length)-100),end=Math.min(shown.length,start+700);
      matches.push({score,sessionId:source.header.id,seq:m.seq,time:m.time,timeBasis:m.timeBasis??'dsh-delivery',role:m.role,text:shown.slice(start,end),excerpt:start>0||end<shown.length});
    }
  }
  const remaining=matches.filter(row=>!after||compare(row,after)>0).sort(compare);
  const rows=remaining.slice(0,limit),complete=remaining.length<=limit;
  let nextCursor=null;
  if(!complete){
    const {score,time,seq,sessionId}=rows.at(-1);
    nextCursor=Buffer.from(JSON.stringify({binding,after:{score,time,seq,sessionId}})).toString('base64url');
  }
  const bundle=published(root,{topic:query});
  const now=config(root);if(JSON.stringify(now)!==JSON.stringify(c)||classifySession(active.header,now).transport?.key!==key)throw Error('conversation grant changed during recall');
  return {ok:true,scope:scope.group?'group':'private',kind:'scoped-source-recall',memory:!after?recallProjection(scope).clean(bundle?.files?.['库/②模糊/②模糊.md']??''):undefined,matches:rows,complete,nextCursor,checkedSessions:checked,issues:errors,notice:'本会话原话/已发送答复的只读检索；节选不是全文，不代表新经历或已审记忆。不同群、其他私聊与主人的私聊互不共享。'};
}

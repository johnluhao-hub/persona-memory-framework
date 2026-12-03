import fs from 'node:fs';
import {config,hash} from './storage.mjs';
import {sourceFiles} from './workspaces.mjs';
import {projectKey} from '../film-connect.mjs';
import {readSource} from './source.mjs';
import {collectQQOwnerEvidence} from './qq-owner.mjs';
import {collectQQChannelEvidence} from './qq-channel.mjs';
import {published} from './transaction.mjs';
import {classifySession} from './source-provenance.mjs';
const text=b=>(b??[]).filter(x=>x.type==='text').map(x=>x.text??'').join('\n');
const parse=v=>{try{return JSON.parse(v);}catch{return null;}};

// Callers authenticate the live conversation token. This second boundary checks
// the library/session grants and projects only original human words or sent replies.
// Raw envelopes, credentials, system prompts and internal thoughts never leave here.
export function recallQQ(root,{key,sessionId,query,cursor,limit=6}={}){
  if(typeof query!=='string'||!query.trim()||query.length>160||!Number.isSafeInteger(limit)||limit<1||limit>10)throw Error('invalid bounded recall query');
  const c=config(root);if(!c)throw Error('memory library unavailable');
  const issues=[],files=sourceFiles(c,projectKey,{issues});if(issues.length)throw Error('memory source listing incomplete');
  const current=files.find(r=>r.id===sessionId);if(!current)throw Error('conversation source not registered');
  const active=readSource(current.file,c),scope=active.classification.transport;
  if(active.classification.kind!=='main'||scope?.key!==key)throw Error('conversation memory scope rejected');
  const queryHash=hash(query),binding={libraryId:c.libraryId,key,queryHash};let offset=0;
  if(cursor){const v=parse(Buffer.from(String(cursor),'base64url').toString());if(!v||JSON.stringify(v.binding)!==JSON.stringify(binding)||!Number.isSafeInteger(v.offset)||v.offset<0)throw Error('foreign or invalid recall cursor');offset=v.offset;}
  const words=query.toLocaleLowerCase().split(/\s+/).filter(Boolean),matches=[],errors=[];
  const authorized=new Set(scope.sessionIds??[sessionId,...Object.values(scope.messageSessions??{})]);
  let checked=0;
  for(const row of files.sort((a,b)=>fs.statSync(b.file).mtimeMs-fs.statSync(a.file).mtimeMs)){
    if(!authorized.has(row.id))continue;
    const source=readSource(row.file,c,{maxCompressedBytes:64*1024*1024,maxDecodedBytes:128*1024*1024}),s=source.classification.transport;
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
    const evidence=collect(source.events,{fromSeq:0,throughSeq:Number.MAX_SAFE_INTEGER},view);
    for(const m of evidence.messages){
      if(!words.some(w=>m.text.toLocaleLowerCase().includes(w)))continue;
      const needle=words.find(w=>m.text.toLocaleLowerCase().includes(w)),start=Math.max(0,m.text.toLocaleLowerCase().indexOf(needle)-100),end=Math.min(m.text.length,start+700);
      matches.push({sessionId:source.header.id,seq:m.seq,time:m.time,timeBasis:m.timeBasis??'dsh-delivery',role:m.role,text:m.text.slice(start,end),excerpt:start>0||end<m.text.length,...(m.speakers?{speakerIds:[...new Set(m.speakers.map(p=>p.speakerId))]}:{})});
    }
  }
  matches.sort((a,b)=>b.time-a.time||b.seq-a.seq);
  const rows=matches.slice(offset,offset+limit),next=offset+rows.length;
  const bundle=published(root,{topic:query});
  const now=config(root);if(JSON.stringify(now)!==JSON.stringify(c)||classifySession(active.header,now).transport?.key!==key)throw Error('conversation grant changed during recall');
  return {ok:true,key,kind:'scoped-source-recall',memory:offset===0?(bundle?.files?.['库/②模糊/②模糊.md']??''):undefined,matches:rows,complete:next>=matches.length,nextCursor:next<matches.length?Buffer.from(JSON.stringify({binding,offset:next})).toString('base64url'):null,checkedSessions:checked,issues:errors,notice:'本会话原话/已发送答复的只读检索；节选不是全文，不代表新经历或已审记忆。不同群、其他私聊与主人的私聊互不共享。'};
}

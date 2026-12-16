// DeepSeek draft reviewed and simplified: built-in SHA-256 and real path semantics.
import path from 'node:path';
import {createHash} from 'node:crypto';
import {workspaceFor} from './workspaces.mjs';
import {qqOwnerScope} from './qq-owner.mjs';
import {qqChannelScope,groupBotIds,displayDatedCards} from './qq-channel.mjs';
import {timelessMemoryIssues} from '../time-word.mjs';
const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const str=v=>typeof v==='string' && v.trim().length>0;
const windows=p=>/^[a-z]:[\\/]/i.test(p)||/^[/\\]{2}/.test(p);
function normalized(p){
  if(!str(p))return null;
  const impl=windows(p)?path.win32:path.posix;
  if(!impl.isAbsolute(p))return null;
  const value=impl.normalize(p).replace(/[\\/]+$/,'');
  return windows(p)?value.toLowerCase():value;
}
export function classifySession(header,identity){
  if(!object(header))return {kind:'uncertain',reason:'会话头缺失'};
  if(header.origin==='subagent'||header.parentSession||header.parentSessionId||header.delegationDepth>0||header.isSeeded===true)return {kind:'auxiliary',reason:'子任务或含继承前缀的来源'};
  if(header.delegationDepth!==undefined&&(!Number.isSafeInteger(header.delegationDepth)||header.delegationDepth<0))return {kind:'uncertain',reason:'invalid delegationDepth'};
  if(!object(identity)||!str(identity.libraryId)||!normalized(identity.workspaceRoot)||!Array.isArray(identity.personaPresets)||!identity.personaPresets.length)return {kind:'uncertain',reason:'identity 缺失'};
  if(!normalized(header.cwd)||!str(header.agentPreset))return {kind:'uncertain',reason:'缺 cwd 或 agentPreset'};
  const workspace=workspaceFor(identity,header.cwd);
  if(!workspace||!workspace.personaPresets.includes(header.agentPreset))return {kind:'foreign',reason:'工作区未登记/已停用，或人格不同'};
  const transport=workspace.sourceGate?(workspace.sourceGate.kind==='qq-channel'?qqChannelScope:qqOwnerScope)(header,workspace.sourceGate,identity.libraryId):null;
  if(transport?.group)transport.botMemberIds=groupBotIds(identity,transport);
  if(workspace.sourceGate&&!transport)return {kind:'foreign',reason:'QQ owner 私聊来源校验未通过'};
  if(header.origin && !['main','user','interactive'].includes(header.origin))return {kind:'uncertain',reason:'未知 origin'};
  return {kind:'main',reason:'工作区与人格一致，无委派标记',workspaceId:workspace.id,projectId:workspace.projectId??null,installedAt:workspace.installedAt,...(transport?{transport,historyAuthorized:transport.historyAuthorized}: {})};
}
export function spokenText(event){
  const blocks=event?.type==='user/message'?event.data?.content:event?.type==='assistant/message'?event.data?.message?.content:null;
  if(!Array.isArray(blocks))return null;
  const text=blocks.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n');
  return text||null;
}
export function collectEvidence(events,options){
  if(!object(options))throw Error('collectEvidence requires range');
  const {fromSeq,throughSeq}=options;
  if(!Number.isSafeInteger(fromSeq)||fromSeq<0)throw Error('invalid fromSeq');
  if(!Number.isSafeInteger(throughSeq)||throughSeq<fromSeq)throw Error('invalid throughSeq');
  if(!Array.isArray(events))throw Error('events 必须是数组');
  const seen=new Set(),messages=[];let prev=-1;
  for(const e of events){
    if(!object(e))throw Error('事件必须是对象');
    if(e.seq===undefined){if(e.type!=='session/head'&&e.type!=='session')throw Error('事件缺 seq');continue;}
    if(!Number.isSafeInteger(e.seq)||e.seq<0)throw Error('seq 必须为非负整数');
    if(seen.has(e.seq))throw Error('重复 seq');
    if(e.seq<prev)throw Error('seq order regression');seen.add(e.seq);prev=e.seq;
    if(e.seq<fromSeq||e.seq>throughSeq)continue;
    if(e.type==='user/message'&&e.data?.source?.kind!=='user')continue;
    if(e.type==='assistant/message'&&e.data?.interrupted)continue;
    const text=spokenText(e);if(text===null)continue;
    messages.push({seq:e.seq,time:e.time,role:e.type==='user/message'?'user':'assistant',text});
  }
  return {messages,humanCount:messages.filter(m=>m.role==='user').length,assistantCount:messages.filter(m=>m.role==='assistant').length};
}
// Generated transport labels never become citation sources. An explicit speakers
// array fails closed; ordinary-user reference numbering remains unchanged.
export function humanQuoteSources(message){
  if(message?.role!=='user'||typeof message.text!=='string')return [];
  if(!Array.isArray(message.speakers))return [{text:message.text,refPart:''}];
  return message.speakers.flatMap((speaker,index)=>!speaker?.contextOnly&&typeof speaker?.text==='string'&&message.text.includes(speaker.text)?[{text:speaker.text,refPart:'.s'+index,speakerId:speaker.speakerId,speakerName:speaker.speakerName}]:[]);
}
// A reply/forward header quotes someone else's words. Keep disjoint runs of
// the actual speaker's own text; deleting a header must never join two quotes.
function speakerRuns(text){
  const runs=[];
  const open=/\[(?:引用|回复|转发消息)(?=\s|[:：\]])/gu;
  let cursor=0,startLine=0,match;
  while((match=open.exec(text))){
    runs.push({text:text.slice(cursor,match.index),startLine});
    let at=match.index+1,depth=1;
    while(at<text.length&&depth){
      if(text[at]==='[')depth++;
      if(text[at]===']')depth--;
      at++;
    }
    startLine+=text.slice(cursor,at).split(/\r\n|\r|\n/).length-1;
    cursor=at;
    open.lastIndex=at;
  }
  return [...runs,{text:text.slice(cursor),startLine}];
}
// A missing group speaker directory cannot authorize quoting a transport line.
export function literalQuoteSources(message,{group=false}={}){
  if(group&&!Array.isArray(message?.speakers))return [];
  return humanQuoteSources(message).flatMap(source=>{
    if(!source.refPart)return [source];
    if(typeof source.speakerId!=='string'||!source.speakerId.trim())return [];
    const runs=speakerRuns(source.text);
    return runs.flatMap(({text,startLine},i)=>text.trim()?[{...source,text,startLine,
      speakerRefPart:source.refPart,refPart:runs.length===1?source.refPart:source.refPart+'.p'+i}]:[]);
  });
}
export function citationCatalog(batch,{budget=6000}={}){
  const rows=[];let used=0,omitted=0;
  for(const m of batch.messages??[]){
    if(m.role!=='user'||!Number.isInteger(m.seq)||typeof m.text!=='string')continue;
    for(const source of literalQuoteSources(m,{group:batch.transport?.group===true}))for(const [lineIndex,line] of source.text.split(/\r\n|\r|\n/).entries()){
      let offset=0,chunk=0;
      while(offset<line.length){
        let end=Math.min(offset+480,line.length);
        if(end<line.length&&/[\uD800-\uDBFF]/.test(line[end-1]))end--;
        const quote=line.slice(offset,end),row={quoteRef:'u'+m.seq+source.refPart+'.'+lineIndex+'.'+chunk,seq:m.seq,quote,...(source.refPart?{speakerId:source.speakerId,speakerName:source.speakerName}:{})};
        if(quote.trim()){const size=JSON.stringify(row).length;if(used+size<=budget){rows.push(row);used+=size;}else omitted++;}
        offset=end;chunk++;
      }
    }
  }
  return {rows,omitted,rule:'Only an exact quoteRef printed in rows for the same seq is valid. Copy the complete identifier, including all suffixes. For a partial catalog prefer {seq,quote} from a single line of current user evidence; QQ quotes must come from the intended speakers[].text. Never infer a ref from a seq, speaker index or neighboring row, combine quoteRef with quote, or rename it to ref.'};
}

export function makeEvidenceId(libraryId,sessionId,userSeqs){
  if(!str(libraryId))throw Error('invalid libraryId');
  if(!str(sessionId)||!sessionId.replace(/^session-/i,''))throw Error('invalid sessionId');
  if(!Array.isArray(userSeqs))throw Error('invalid userSeqs');
  if(userSeqs.some(n=>!Number.isSafeInteger(n)||n<0))throw Error('userSeqs 必须为非负整数');
  const payload=JSON.stringify([libraryId,sessionId.replace(/^session-/i,'').toLowerCase(),[...new Set(userSeqs)].sort((a,b)=>a-b)]);
  return 'ev-'+createHash('sha256').update(payload).digest('hex');
}

// An aggregate packet can contain several conversations. Resolve quotes against
// the immutable member rows, so changing quote length cannot create a new event.
export function groupQuoteLines(batch,{seq,quote,quoteRef},at='citation'){
  const message=batch.messages?.find(m=>m.seq===seq);
  const matches=[];
  if(Array.isArray(message?.speakers)&&typeof quote==='string'&&quote){
    for(const source of literalQuoteSources(message))for(const [i,line] of source.text.split(/\r\n|\r|\n/).entries()){
      if(!line.includes(quote))continue;
      matches.push({memberLine:seq+source.refPart+'.l'+i,physicalLine:seq+source.speakerRefPart+'.l'+(source.startLine+i),
        refPrefix:'u'+seq+source.refPart+'.'+i+'.',speakerRef:'u'+seq+source.speakerRefPart,speakerId:source.speakerId,speakerName:source.speakerName});
    }
  }
  if(quoteRef===undefined)return matches;
  const catalogRow=batch.transport?.group===true&&citationCatalog(batch).rows.find(r=>r.quoteRef===quoteRef);
  if(!catalogRow||catalogRow.seq!==seq||catalogRow.quote!==quote||new Set(matches.map(r=>r.physicalLine)).size<2){
    throw Object.assign(Error('invalid retained group citation at '+at+'.quoteRef: require the current catalog reference for this exact seq and quote on an ambiguous member line'),{code:'INVALID_GROUP_QUOTE_REF'});
  }
  return matches.filter(row=>quoteRef.startsWith(row.refPrefix));
}

// This projection is local to the time-word diagnostic. It grants no new
// citation, never changes the candidate, and excludes ambiguous speaker rows.
export function eventTimeIssues(batch,event,prefix){
  if(batch?.transport?.kind!=='qq-channel'||batch.transport.group!==true||!Array.isArray(event?.citations))
    return timelessMemoryIssues(event?.memory,prefix);
  const names=[];
  for(const citation of event.citations){
    if(!citation||typeof citation.quote!=='string')continue;
    // A previous malformed draft may also be inspected for feedback. An
    // invalid quoteRef must not throw here or earn a name exemption.
    let rows;try{rows=groupQuoteLines(batch,citation);}catch{continue;}
    if(rows.length&&new Set(rows.map(r=>r.speakerId)).size===1)names.push(...rows.map(r=>r.speakerName));
  }
  return timelessMemoryIssues(event.memory,prefix,text=>displayDatedCards(text,names));
}


export function eventIdentity(batch,citations){
  const legacyId=makeEvidenceId(batch.libraryId,batch.sessionId,citations.map(c=>c.seq));
  const lines=new Set(),physicalLines=new Set();
  for(const c of citations)for(const row of groupQuoteLines(batch,c)){
    // The persisted hash uses quote segments; duplicate detection uses the original physical line.
    lines.add(row.memberLine);
    physicalLines.add(row.physicalLine);
  }
  const memberLines=[...lines].sort();
  const id=memberLines.length?'ev-'+createHash('sha256').update(JSON.stringify([legacyId,memberLines])).digest('hex'):legacyId;
  return {id,legacyId,memberLines,physicalLines:[...physicalLines].sort()};
}

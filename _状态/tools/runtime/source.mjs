import fs from 'node:fs';
import {decodeFrames,splitCompleteLines} from './dsh-codec.mjs';
import {classifySession,collectEvidence,makeEvidenceId} from './source-provenance.mjs';
import {hash} from './storage.mjs';
import {collectQQOwnerEvidence} from './qq-owner.mjs';
import {collectQQChannelEvidence,groupContext} from './qq-channel.mjs';

const evidenceOf=(source,range,{freeze=false}={})=>source.classification.transport?.kind==='qq-owner-private'
  ?collectQQOwnerEvidence(source.events,range,source.classification.transport,{freeze,bindings:range.transport?.bindings??null})
  :source.classification.transport?.kind==='qq-channel'?collectQQChannelEvidence(source.events,range,source.classification.transport,{freeze,bindings:range.transport?.bindings??null,botMemberIds:freeze?source.classification.transport.botMemberIds:range.transport?.botMemberIds??[]}):collectEvidence(source.events,range);
const selectRepair=(e,b)=>{if(!b.repair)return e;const keep=new Set(b.repair.addedUserSeqs);const messages=e.messages.filter(m=>m.role!=='user'||keep.has(m.seq));return {...e,messages,humanCount:messages.filter(m=>m.role==='user').length};};
export function rebindQQBatch(batch,identity){
 const source=readSource(batch.sourcePath,identity);
 if(source.classification.kind!=='main'||source.classification.transport?.kind!=='qq-owner-private'||source.header.id!==batch.sessionId||hash(source.prefix(batch.throughSeq))!==batch.prefixHash)throw Error('QQ repair source identity/prefix mismatch');
 const e=evidenceOf(source,{fromSeq:batch.fromSeq,throughSeq:batch.throughSeq},{freeze:true});
 return {...batch,transport:{kind:'qq-owner-private',audience:'owner-private',group:false,bindings:e.bindings},messages:e.messages,humanCount:e.humanCount};
}

// One maintenance slice may not exceed this many characters of human/assistant text.
// The scheduler enforced the same number before, but as a whole-source rejection.
export const EVIDENCE_BUDGET=200000;

export function readSource(file,identity,{maxCompressedBytes,maxDecodedBytes}={}){
  const before=fs.statSync(file);
  if(maxCompressedBytes!==undefined&&before.size>maxCompressedBytes)throw Object.assign(Error('compressed source exceeds byte limit'),{code:'SOURCE_LIMIT'});
  const bytes=fs.readFileSync(file),after=fs.statSync(file);
  if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||bytes.length!==after.size)throw Object.assign(Error('source changed during capture'),{code:'RETRY'});
  const d=decodeFrames(bytes,{maxDecodedBytes}),split=splitCompleteLines(d.text);
  if(!d.complete||split.incomplete)throw Object.assign(Error('incomplete source; wait for durable tail'),{code:'RETRY'});
  const lines=split.lines,events=lines.map(JSON.parse),header=events[0];
  if(header?.type!=='session'||header.version!==4||!/^session-[a-f0-9-]{36}$/.test(header.id))throw Error('unsupported source header');
  const classification=classifySession(header,identity);
  collectEvidence(events,{fromSeq:0,throughSeq:Number.MAX_SAFE_INTEGER});
  const ends=events.filter(e=>e.type==='turn/end');
  let throughSeq=ends.at(-1)?.seq??-1,boundary='turn/end';
  const usage=events.findLast(e=>Number.isFinite(e.data?.usage?.totalTokens))?.data.usage.totalTokens??null;
  const lastStep=events.findLast(e=>e.type==='step/end')?.seq??-1;
  if(usage!==null&&usage>=(identity.checkpointAtTokens??350000)&&lastStep>throughSeq){throughSeq=lastStep;boundary='step/end';}
  const prefix=seq=>lines.filter((_,i)=>i===0||events[i].seq<=seq).join('\n')+'\n';
  return {header,events,rawLines:lines,classification,throughSeq,boundary,usage,prefix,file,fileSnapshot:{bytes:after.size,mtimeMs:after.mtimeMs,frames:d.frames}};
}
export function capture(source,identity,previous,{maxEvidenceChars=EVIDENCE_BUDGET}={}){
  if(source.classification.kind!=='main')return null;
  const fromSeq=(previous?.throughSeq??-1)+1;
  if(previous && hash(source.prefix(previous.throughSeq))!==previous.prefixHash)throw Error('source prefix changed or regressed');
  let throughSeq=source.throughSeq,boundary=source.boundary;
  if(throughSeq<fromSeq)return null;
  if(source.boundary==='step/end'&&previous?.checkpointTokens!=null&&source.usage<previous.checkpointTokens+100000)return null;
  let evidence=evidenceOf(source,{fromSeq,throughSeq},{freeze:true});
  // A backlog larger than the maintenance budget used to be rejected as a whole, so
  // that source could never advance again. Cut a contiguous prefix at the latest
  // completed turn that fits: the remainder stays queued for the next round.
  if(JSON.stringify(evidence.messages).length>maxEvidenceChars){
    throughSeq=partitionThrough(source,fromSeq,throughSeq,maxEvidenceChars);
    boundary='turn/end';
    evidence=evidenceOf(source,{fromSeq,throughSeq},{freeze:true});
  }
  const sid=source.header.id;
  const views=source.events.filter(e=>e.seq>=fromSeq&&e.seq<=throughSeq&&e.type==='user/message'&&['persona-runtime','persona-runtime-view'].includes(e.data?.source?.kind)).map(e=>({seq:e.seq,commitId:e.data.source.commitId,trials:e.data.source.trials??[]}));
  const closedTurns=source.events.filter(e=>e.seq>=fromSeq&&e.seq<=throughSeq&&e.type==='turn/end').map(e=>({seq:e.seq,reason:e.data?.reason?.kind??'unknown'}));
  return {schema:1,id:makeEvidenceId(identity.libraryId,sid,[fromSeq,throughSeq]),libraryId:identity.libraryId,sessionId:sid,workspaceId:source.classification.workspaceId??'primary',projectId:source.classification.projectId??null,platform:source.header.platform==='codex'?'codex':'dsh',...(source.classification.transport?{transport:{kind:source.classification.transport.kind,audience:source.classification.transport.kind==='qq-channel'?source.classification.transport.key:'owner-private',group:source.classification.transport.group===true,...(source.classification.transport.botMemberIds?.length?{botMemberIds:source.classification.transport.botMemberIds}:{}),bindings:evidence.bindings}}:{}),fromSeq,throughSeq,prefixHash:hash(source.prefix(throughSeq)),previousPrefixHash:previous?.prefixHash??null,sourcePath:source.file,boundary,checkpointTokens:boundary==='step/end'?source.usage:previous?.checkpointTokens??null,closedTurns,messages:evidence.messages,views,humanCount:evidence.humanCount,capturedAt:new Date().toISOString()};
}

// Messages grow monotonically with throughSeq, so binary-search the latest completed
// turn whose evidence still fits. A single oversized turn has no smaller boundary:
// report it instead of truncating its text or silently dropping the source.
function partitionThrough(source,fromSeq,throughSeq,limit){
  const ends=source.events.filter(e=>e.seq>=fromSeq&&e.seq<=throughSeq&&e.type==='turn/end'&&e.data?.reason?.kind==='completed').map(e=>e.seq).sort((a,b)=>a-b);
  let lo=0,hi=ends.length-1,best=null;
  while(lo<=hi){
    const mid=(lo+hi)>>1,seq=ends[mid];
    const size=JSON.stringify(evidenceOf(source,{fromSeq,throughSeq:seq}).messages).length;
    if(size<=limit){best=seq;lo=mid+1;}else hi=mid-1;
  }
  if(best===null)throw Object.assign(Error('evidence range exceeds partition limit at a single completed turn ('+fromSeq+'-'+throughSeq+'); manual partition required'),{code:'PARTITION'});
  return best;
}

// Tool output corroborates facts only. It never enters messages/humanCount or
// becomes a valid human citation. Keep a bounded excerpt plus the full hash.
export function corroboration(source,fromSeq,throughSeq){
  if(source.classification.transport)return {schema:1,fromSeq,throughSeq,prefixHash:hash(source.prefix(throughSeq)),results:0,facts:[],omittedResults:source.events.filter(e=>e.type==='tool/result'&&e.seq>=fromSeq&&e.seq<=throughSeq).length,note:'QQ transport envelopes and tokens excluded; authenticated original messages are projected in evidence.messages'};
  const calls=new Map(source.events.filter(e=>e.type==='tool/call').map(e=>[e.data?.callId,e]));
  let remaining=100000;
  const results=source.events.filter(e=>e.seq>=fromSeq&&e.seq<=throughSeq&&e.type==='tool/result');
  const facts=[];
  for(const e of results){
    const m=e.data?.message,call=calls.get(m?.toolCallId??m?.source?.callId);
    const raw=m?.content?.filter(b=>b.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n')??'';
    // Head and tail preserve both context and command/test summaries.
    const limit=Math.max(0,Math.min(10000,remaining)),half=Math.floor((limit-20)/2),text=raw.length<=limit?raw:limit>=80?raw.slice(0,half)+'\n[excerpt omitted]\n'+raw.slice(-half):'';
    remaining-=text.length;
    if(facts.length<200&&text)facts.push({seq:e.seq,time:e.time,role:'tool',callSeq:call?.seq??null,tool:call?.data?.name??null,isError:m?.isError===true,text,fullTextHash:hash(raw),truncated:text!==raw});
  }
  return {schema:1,fromSeq,throughSeq,prefixHash:hash(source.prefix(throughSeq)),results:results.length,facts,omittedResults:results.length-facts.length};
}

export function verifyBatch(batch,identity){
  const source=readSource(batch.sourcePath,identity);
  if(batch.workspaceId&&batch.workspaceId!==source.classification.workspaceId)throw Object.assign(Error('source workspace identity changed'),{code:'REJECTED'});
  if(source.classification.kind!=='main'||source.header.id!==batch.sessionId||hash(source.prefix(batch.throughSeq))!==batch.prefixHash)throw Object.assign(Error('queued evidence no longer matches source'),{code:'REJECTED'});
  const evidence=selectRepair(evidenceOf(source,batch),batch);
  if(JSON.stringify(evidence.messages)!==JSON.stringify(batch.messages)||evidence.humanCount!==batch.humanCount)throw Object.assign(Error('queued human evidence differs from frozen source'),{code:'REJECTED'});
  // Verify the frozen representation first. Tighten pending (including legacy)
  // evidence with today's policy without mutating or promoting any frozen rows.
  const scope=source.classification.transport;
  const bots=scope?.group?[...new Set([...(scope.botMemberIds??[]),...(batch.transport?.botMemberIds??[])])].sort():[];
  const effective=bots.length?groupContext({...batch,transport:{...batch.transport,botMemberIds:bots}},bots):batch;
  return {...effective,corroboration:corroboration(source,batch.fromSeq,batch.throughSeq)};
}

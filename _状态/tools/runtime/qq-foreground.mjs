// Native v4 read-surface projection only. Original events remain append-only.
const text=m=>(m?.content??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('\n');
const parsed=v=>{try{return typeof v==='string'?JSON.parse(v):v;}catch{return null;}};
export const QQ_FOREGROUND_LIMITS=Object.freeze({completedTurns:2,completedChars:32000});

export function boundQQSurface(session,{createUserMessage,limits=QQ_FOREGROUND_LIMITS}={}){
  if(!Array.isArray(session?.surface?.nodes)||typeof session.eventAt!=='function'||typeof session.deriveEventMessage!=='function'||typeof session.append!=='function')return {supported:false,removed:0};
  const nodes=[...session.surface.nodes],ends=[];let last=nodes.reduce((n,seq)=>Math.max(n,seq),-1);
  while(session.eventAt(last+1)!==undefined)last++;
  // Public eventAt, never private host fields. Scan only until the recent turn boundaries.
  for(let seq=last;seq>=0&&ends.length<=limits.completedTurns;seq--){const e=session.eventAt(seq);if(e?.type==='turn/end')ends.push(seq);}
  if(!ends.length)return {supported:true,removed:0};
  const rows=nodes.map(seq=>({seq,event:session.eventAt(seq)}));
  const pinned=rows.filter(r=>r.event?.type==='system/message'||r.event?.data?.source?.kind==='persona-runtime');
  const keep=new Set(pinned.map(r=>r.seq));
  let through=ends[limits.completedTurns]??-1,chars=0,retained=0;
  // Choose complete turns within the budget; never cut a tool/result pair or the active turn.
  for(let i=0;i<Math.min(limits.completedTurns,ends.length);i++){
    const size=rows.filter(r=>r.seq>(ends[i+1]??-1)&&r.seq<=ends[i]&&!keep.has(r.seq)).reduce((n,r)=>n+JSON.stringify(session.deriveEventMessage(r.event)??'').length,0);
    if(chars+size>limits.completedChars){through=ends[i];break;}
    chars+=size;retained++;
  }
  const obsolete=rows.filter(r=>r.seq<=through&&!keep.has(r.seq));
  if(!obsolete.length)return {supported:true,removed:0};
  const obsoleteSet=new Set(obsolete.map(r=>r.seq)),ranges=[];let range=[];
  for(const r of rows){if(obsoleteSet.has(r.seq))range.push(r.seq);else if(range.length){ranges.push(range);range=[];}}if(range.length)ranges.push(range);
  let removed=0;
  for(const seqs of ranges){
    if(seqs.length===1&&session.eventAt(seqs[0])?.data?.source?.kind==='qq-history-window')continue;
    const message=createUserMessage({source:{kind:'qq-history-window',form:'notice',summary:'Older QQ turns retained in immutable source; retrieve on demand.'},content:[{type:'text',text:'【QQ上下文窗口】较早的完整回合已从常驻输入移出，原始记录完整保留；这不表示遗忘或已全部审入记忆。当前人格、已发布②和近期对话继续有效。明确重提、纠正、矛盾或缺少旧细节时用 qq_memory_recall 按主题检索本会话原话；不要猜测缺失内容。'}]});
    session.append('user/message',message,{surfaceOp:{op:'replace',startSeq:seqs[0],endSeq:seqs.at(-1)},sourceEventSeqs:seqs});removed+=seqs.length;
  }
  return {supported:true,removed,retainedCompletedTurns:retained,retainedCompletedChars:chars,throughSeq:through};
}

export function canConcludeQQ(exec,result,key){
  if(exec?.name!=='mcp__snowluma__qq_mark_read'||result?.isError||exec.signal?.aborted||typeof exec.concludeTurn!=='function')return false;
  const args=parsed(exec.arguments),body=parsed(text(result));
  if(args?.key!==key||!Number.isSafeInteger(args.throughSeq)||body?.ok!==true||body.key!==key||body.unreadCount!==0||body.wakeGuaranteed!==true||!Number.isSafeInteger(body.readThroughSeq)||body.readThroughSeq<args.throughSeq)return false;
  // Other parallel calls may fail or need a model response. Optimize only a solitary close.
  const session=exec.agent?.session;
  if(!Array.isArray(session?.surface?.nodes))return false;
  const latest=[...session.surface.nodes].reverse().map(seq=>session.eventAt(seq)).find(e=>e?.type==='assistant/message');
  const calls=(latest?.data?.message?.content??[]).filter(b=>b.type==='tool-call');
  return calls.length===1&&calls[0].id===exec.callId&&calls[0].name===exec.name;
}

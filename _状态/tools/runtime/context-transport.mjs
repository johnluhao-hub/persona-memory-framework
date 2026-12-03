import {hash} from './storage.mjs';

const FULL='persona-runtime',RETIRED='persona-runtime-retired';
const textOf=m=>(m?.content??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('\n');
// A receipt/cursor-only publication is not a new model-visible state. Policy,
// trial, scope and fact changes remain part of the digest.
export function contextDigest(message){
  const s=message.source??{},text=textOf(message),commit=s.commitId;
  return hash(JSON.stringify({text:typeof commit==='string'&&commit?text.replaceAll(commit,'<published-commit>'):text,
    trials:s.trials??[],personaRules:s.personaRules??null,workspaceId:s.workspaceId??null,factIndexVersion:s.factIndexVersion??null}));
}
export function visiblePersonaContexts(session){
  if(!Array.isArray(session?.surface?.nodes)||typeof session.eventAt!=='function'||typeof session.deriveEventMessage!=='function')return null;
  return [...session.surface.nodes].map(seq=>({seq,event:session.eventAt(seq)}))
    .filter(x=>x.event?.type==='user/message'&&x.event.data?.source?.kind===FULL)
    .map(x=>({...x,message:session.deriveEventMessage(x.event)}));
}
/** Append native v4 surface replacements; never change an existing event/file.
 * The built-in reader can replay these even without this plugin installed.
 */
export function transportContext(session,message,{createUserMessage}={}){
  const visible=visiblePersonaContexts(session);
  // Minimal synthetic/older hosts lack a public surface. Keep full context there;
  // never silently omit policy because a private SDK seam was guessed.
  if(visible===null)return {messages:[message],retired:0,unchanged:false,surfaceSupported:false,activeCommitId:message.source?.commitId??null,activeTextHash:hash(textOf(message))};
  const last=visible.at(-1),unchanged=!!last&&contextDigest(last.message)===contextDigest(message);
  const obsolete=unchanged?visible.slice(0,-1):visible;
  let retired=0;
  for(const old of obsolete){
    const replacement=createUserMessage({content:[{type:'text',text:'[旧人格快照已替代，原文仍保留在记录中]'}],
      source:{kind:RETIRED,form:'notice',summary:'Superseded persona context; original event retained.'}});
    session.append('user/message',replacement,{surfaceOp:{op:'replace',startSeq:old.seq,endSeq:old.seq},sourceEventSeqs:[old.seq]});retired++;
  }
  if(!unchanged)return {messages:[message],retired,unchanged,surfaceSupported:true,activeCommitId:message.source?.commitId??null,activeTextHash:hash(textOf(message))};
  // Eligibility requires proof between the human input and assistant reply.
  // A tiny delivery receipt preserves that gate without resending the policy.
  const receipt=(message.source.trials??[]).length?[createUserMessage({content:[{type:'text',text:'[人格与记忆沿用当前完整快照]'}],
    source:{...message.source,kind:'persona-runtime-view',form:'notice',summary:'Current complete persona context remains in this request.'}})]:[];
  return {messages:receipt,retired,unchanged,surfaceSupported:true,activeCommitId:last.message.source?.commitId??null,activeTextHash:hash(textOf(last.message))};
}

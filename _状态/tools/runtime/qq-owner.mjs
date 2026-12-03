import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const digest=s=>createHash('sha256').update(s).digest('hex');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
export function qqOwnerBindingStatus(gate,libraryId){
  try{
    const root=fs.realpathSync(gate.bridgeRoot),cfg=read(path.join(root,'config.json')),settings=cfg.personaRuntime,role=read(path.join(root,'state/current-role.json')).role;
    if(gate.kind!=='qq-owner-private'||gate.libraryId!==libraryId||settings?.enabled!==true||settings.libraryId!==libraryId||digest(String(cfg.ownerQQ))!==gate.ownerHash||settings.ownerHash!==gate.ownerHash)throw Error('QQ owner/library identity no longer matches the authorized grant');
    if(typeof role!=='string'||/[\\/]/.test(role))throw Error('QQ role name is invalid');
    const currentRoleHash=digest(fs.readFileSync(path.join(root,'roles',role+'.md'))),manifest=read(path.join(root,'state/owner-persona-sessions.json'));
    if(settings.roleHash!==currentRoleHash||manifest.roleHash!==currentRoleHash||manifest.libraryId!==libraryId||manifest.ownerHash!==gate.ownerHash)throw Error('QQ bridge role/binding requires explicit same-persona rebinding');
    if(gate.roleHash!==currentRoleHash)return {ready:false,code:'QQ_OWNER_ROLE_DRIFT',reason:'Bridge role and authenticated manifest are current, but the runtime grant still pins an older role hash; owner-private memory is excluded until explicit same-persona grant refresh',currentRoleHash,grantedRoleHash:gate.roleHash};
    return {ready:true,currentRoleHash,registeredSessions:Object.keys(manifest.sessions??{}).length};
  }catch(error){return {ready:false,code:'QQ_OWNER_BINDING',reason:error.message};}
}
export function qqOwnerScope(header,gate,libraryId){
  try{
    if(gate?.kind!=='qq-owner-private'||gate.libraryId!==libraryId||!path.isAbsolute(gate.bridgeRoot))return null;
    const root=fs.realpathSync(gate.bridgeRoot),cfg=read(path.join(root,'config.json'));
    const owner=String(cfg.ownerQQ??'');if(!/^\d+$/.test(owner)||digest(owner)!==gate.ownerHash)return null;
    const settings=cfg.personaRuntime;
    if(settings?.enabled!==true||settings.libraryId!==libraryId)return null;
    const role=read(path.join(root,'state/current-role.json')).role;
    if(typeof role!=='string'||/[\\/]/.test(role))return null;
    const roleBytes=fs.readFileSync(path.join(root,'roles',role+'.md'));if(digest(roleBytes)!==gate.roleHash)return null;
    const manifest=read(path.join(root,'state/owner-persona-sessions.json'));
    if(manifest.schema!==1||manifest.libraryId!==libraryId||manifest.ownerHash!==gate.ownerHash||manifest.roleHash!==gate.roleHash)return null;
    const row=manifest.sessions?.[header.id];
    if(!row||row.ownerHash!==gate.ownerHash||row.roleHash!==gate.roleHash||row.key!=='private:'+owner||row.preset!==header.agentPreset||!same(row.cwd,header.cwd))return null;
    if(!manifest.messageSessions||typeof manifest.messageSessions!=='object')return null;
    return {kind:'qq-owner-private',ownerId:owner,key:row.key,sessionId:header.id,personaText:roleBytes.toString('utf8'),messageSessions:manifest.messageSessions,messageFacts:manifest.messageFacts??{},historyAuthorized:row.includeHistory===true};
  }catch{return null;}
}

const getTools=new Set(['mcp__snowluma__qq_get_unread_messages','mcp__snowluma__qq_get_recent_messages','mcp__snowluma__qq_wait_for_messages']);
const sendTools=new Set(['mcp__snowluma__qq_send_message','mcp__snowluma__qq_send_burst']);
const parsed=s=>{try{return typeof s==='string'?JSON.parse(s):s;}catch{return null;}};
const textBlocks=content=>(content??[]).filter(b=>b.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n');
export function qqOwnerRoutingMessages(messages,scope){
  const rows=(messages??[]).map((m,seq)=>({type:'user/message',seq,time:0,data:m}));
  return collectQQOwnerEvidence(rows,{fromSeq:0,throughSeq:rows.length},scope).messages.map(m=>({...messages[m.seq],content:[{type:'text',text:m.text}]}));
}
// Transport records are verified owner messages, not arbitrary tool output.
// Scan the whole immutable prefix for deduplication, then project the requested range.
export function collectQQOwnerEvidence(events,{fromSeq,throughSeq},scope,{freeze=false,bindings=null}={}){
  const proof={};
  if(bindings){
    const live=new Map(Object.entries(scope.messageSessions).filter(([,sid])=>sid===scope.sessionId).map(([id])=>[digest(id),scope.messageFacts?.[id]]));
    for(const [id,fact]of Object.entries(bindings))if(!live.has(id)||JSON.stringify(live.get(id))!==JSON.stringify(fact))throw Object.assign(Error("QQ frozen message authorization changed"),{code:"REJECTED"});
  }
  const calls=new Map(),seen=new Set(),messages=[];
  const inRange=e=>e.seq>=fromSeq&&e.seq<=throughSeq;
  function human(e,rows){
    const texts=[],times=[];let approximate=false;
    for(const m of rows??[]){
      if(!m||m.isSelf===true||m.isOwner!==true||String(m.userId??'')!==scope.ownerId||m.messageId==null)continue;
      const id=String(m.messageId);if(!id||seen.has(id))continue;
      if(bindings&&!Object.hasOwn(bindings,digest(id)))continue;
      if(!scope.messageSessions[id]&&freeze)throw Object.assign(Error('QQ owner message registration pending; evidence capture deferred'),{code:'RETRY'});
      if(scope.messageSessions[id]!==scope.sessionId)continue;
      // Never use quoted/forwarded expansions (`plain`/`tail`) as new owner speech.
      const text=typeof m.text==='string'?m.text:'';if(!text.trim())continue;
      const fact=scope.messageFacts?.[id];
      if(freeze&&(!(Number.isFinite(fact?.time)||(fact?.time===null&&fact?.timeBasis==='dsh-delivery'))||fact?.textHash!==digest(text)))throw Object.assign(Error('QQ owner message facts missing or changed; evidence capture deferred'),{code:'RETRY'});
      if(fact?.textHash&&fact.textHash!==digest(text))continue;
      if(inRange(e))proof[digest(id)]=fact;
      if(Number.isFinite(fact?.time))times.push(fact.time);else approximate=true;
      seen.add(id);texts.push(text);
    }
    if(texts.length&&inRange(e))messages.push({seq:e.seq,time:approximate?e.time:Math.min(...times),timeBasis:approximate?'dsh-delivery':'qq-message',transportTimeApproximate:approximate,role:'user',text:texts.join('\n')});
  }
  for(const e of events){
    if(!Number.isSafeInteger(e.seq)||e.seq>throughSeq)continue;
    if(e.type==='tool/call'){calls.set(e.data?.callId,e);continue;}
    if(e.type==='user/message'&&e.data?.source?.kind==='user'){
      const text=textBlocks(e.data.content),marker='【本次消息快照】\n',at=text.lastIndexOf(marker);
      if(at>=0){const packet=parsed(text.slice(at+marker.length).split('\n')[0]);if(packet&&Array.isArray(packet.messages))human(e,packet.messages);}
      continue;
    }
    if(e.type!=='tool/result'||e.data?.message?.isError===true)continue;
    const call=calls.get(e.data?.message?.toolCallId),args=parsed(call?.data?.arguments),result=parsed(textBlocks(e.data?.message?.content));
    if(!call||result?.key!==scope.key||result.ok!==true)continue;
    const privateSend=call.data.name==='mcp__snowluma__qq_send_private_message'&&String(args?.userId??'')===scope.ownerId;
    if(args?.key!==scope.key&&!privateSend)continue;
    if(getTools.has(call.data.name))human(e,result.messages??result.newMessages??[]);
    if((sendTools.has(call.data.name)||privateSend)&&inRange(e)){
      const decoded=typeof args.messages==='string'?parsed(args.messages):null;
      const value=privateSend?args.message:typeof decoded==='string'||Array.isArray(decoded)?decoded:args.messages;
      const rows=Array.isArray(value)?value:typeof value==='string'?[value]:[],sent=Number(result.sent),failed=Number(result.failed??0);
      if(!rows.length||sent!==rows.length||failed!==0)continue;
      const text=rows.map(m=>typeof m==='string'?m:typeof m?.text==='string'?m.text:'').filter(Boolean).join('\n');
      if(text)messages.push({seq:e.seq,time:e.time,role:'assistant',text});
    }
  }
  if(bindings&&JSON.stringify(Object.keys(proof).sort())!==JSON.stringify(Object.keys(bindings).sort()))throw Object.assign(Error('QQ frozen message bindings do not match raw prefix'),{code:'REJECTED'});
  return {messages,humanCount:messages.filter(m=>m.role==='user').length,assistantCount:messages.filter(m=>m.role==='assistant').length,...(freeze?{bindings:proof}:{})};
}

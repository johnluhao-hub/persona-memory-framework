import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {atomic,json,readJson,hash} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';

// One explicitly provisioned campaign directory, shared across libraries, transports and days.
// This is not an OS firewall: code which bypasses this entry point is not covered.
const block=m=>Object.assign(Error('model spending blocked: '+m),{code:'MODEL_BUDGET_BLOCKED'});
const int=n=>Number.isSafeInteger(n)&&n>=0;
const read=root=>{const s=readJson(path.join(root,'ledger.json'),null);if(!s||s.schema!==1||!Array.isArray(s.calls)||!int(s.maxCalls)||!int(s.maxMicros)||!s.campaignId||typeof s.enabled!=='boolean'||new Set(s.calls.map(c=>c.requestId)).size!==s.calls.length||new Set(s.calls.map(c=>c.ticket)).size!==s.calls.length||s.calls.some(c=>!c.requestId||!c.ticket||!int(c.reserveMicros)||!['reserved','unknown','settled'].includes(c.status)||c.status==='settled'&&!int(c.actualMicros)))throw block('missing or invalid campaign ledger');return s;};
const save=(root,s)=>atomic(path.join(root,'ledger.json'),json(s));
export function initializeSpendGate(root,{campaignId,maxCalls=12,maxCny=.5,enabled=false,author,reason}={}){
 if(!campaignId||!author||!reason||!int(maxCalls)||maxCalls<1||!Number.isFinite(maxCny)||maxCny<=0||!int(Math.round(maxCny*1e6))||Math.round(maxCny*1e6)<1||typeof enabled!=='boolean')throw block('invalid campaign authorization');
 fs.mkdirSync(root,{recursive:true});return withLibraryLock(root,()=>{if(fs.existsSync(path.join(root,'ledger.json')))throw block('campaign already exists; never reset spent budget');const s={schema:1,campaignId,enabled,maxCalls,maxMicros:Math.round(maxCny*1e6),author,reason,at:new Date().toISOString(),calls:[],halted:null};save(root,s);return spendStatus(root);});
}
export function spendStatus(root){const s=read(root),used=s.calls.reduce((n,c)=>n+(c.status==='settled'?c.actualMicros:c.reserveMicros),0);return {campaignId:s.campaignId,enabled:s.enabled,halted:s.halted,calls:s.calls.length,maxCalls:s.maxCalls,committedCny:used/1e6,maxCny:s.maxMicros/1e6,unknown:s.calls.filter(c=>c.status!=='settled').length};}
export function setSpendGateEnabled(root,{enabled,author,reason}={}){
 if(typeof enabled!=='boolean'||!author||!reason)throw block('explicit enable/pause authorization required');
 return withLibraryLock(root,()=>{const s=read(root);if(enabled&&s.halted)throw block('halted ledger requires investigation, not an enable reset');s.history??=[];s.history.push({at:new Date().toISOString(),author,reason,from:s.enabled,to:enabled});s.enabled=enabled;save(root,s);return spendStatus(root);});
}
export function reserveSpend(root,{requestId,campaignId,provider,model,kind,system,input,maxOutputTokens,inputTokenCeiling}={}){
 if(!fs.existsSync(root))throw block('campaign not provisioned');
 if(provider!=='deepseek-official'||model!=='deepseek-flash'||!requestId||!kind||typeof system!=='string'||!int(maxOutputTokens)||maxOutputTokens<1||maxOutputTokens>9000||!int(inputTokenCeiling))throw block('unpriced or unbounded request');
 // Conservative byte bound plus protocol overhead. No prompt/token contents are persisted here.
 const bytes=Buffer.byteLength(json({system,input}));if(inputTokenCeiling<bytes+1024)throw block('input ceiling below conservative request bound');
 const reserveMicros=2*inputTokenCeiling+8*maxOutputTokens; // Peak-price ceiling, all input assumed uncached.
 if(!int(reserveMicros))throw block('invalid monetary ceiling');
 return withLibraryLock(root,()=>{const s=read(root);if(!s.enabled||s.halted)throw block('campaign disabled or halted');if(s.campaignId!==campaignId)throw block('wrong campaign');
  if(s.calls.some(c=>c.requestId===requestId))throw block('request already dispatched or reserved; no silent duplicate');
  const used=s.calls.reduce((n,c)=>n+(c.status==='settled'?c.actualMicros:c.reserveMicros),0);
  if(s.calls.length>=s.maxCalls||used+reserveMicros>s.maxMicros)throw block('campaign call or money limit');
  const ticket=randomUUID();s.calls.push({ticket,requestId,kind,provider,model,requestHash:hash(json({system,input,maxOutputTokens,inputTokenCeiling})),maxOutputTokens,inputTokenCeiling,reserveMicros,status:'reserved',at:new Date().toISOString()});save(root,s);return ticket;});
}
export function settleSpend(root,ticket,{usage=null,error=null}={}){
 return withLibraryLock(root,()=>{const s=read(root),c=s.calls.find(c=>c.ticket===ticket);if(!c||c.status==='settled')throw block('unknown or already settled ticket');
  // Normalized usage is uncached input + cache read + cache write, output includes reasoning.
  if(!usage||!['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens'].every(k=>int(usage[k]))){c.status='unknown';c.error=error??'provider usage unavailable';save(root,s);return spendStatus(root);}
  const input=usage.inputTokens+usage.cacheReadTokens+usage.cacheWriteTokens;
  const actualMicros=usage.inputTokens*2+usage.cacheReadTokens*.04+usage.cacheWriteTokens*2+usage.outputTokens*8;
  c.usage=usage;c.actualMicros=Math.ceil(actualMicros);c.status='settled';c.error=error;c.finishedAt=new Date().toISOString();
  if(input>c.inputTokenCeiling||usage.outputTokens>c.maxOutputTokens||c.actualMicros>c.reserveMicros)s.halted='provider usage exceeded reserved upper bound';
  save(root,s);return spendStatus(root);});
}
export function normalizeProviderUsage(u){
 if(!u)return null;
 if(int(u.prompt_tokens)&&int(u.completion_tokens)){const hit=u.prompt_cache_hit_tokens??u.prompt_tokens_details?.cached_tokens??0;if(!int(hit)||hit>u.prompt_tokens)return null;return {inputTokens:u.prompt_tokens-hit,cacheReadTokens:hit,cacheWriteTokens:0,outputTokens:u.completion_tokens};}
 if(['inputTokens','outputTokens'].every(k=>int(u[k])))return {inputTokens:u.inputTokens,cacheReadTokens:u.cacheReadTokens??0,cacheWriteTokens:u.cacheWriteTokens??0,outputTokens:u.outputTokens};
 return null;
}
export async function budgetedModelCall({gateRoot,campaignId,requestId,provider='deepseek-official',model='deepseek-flash',kind,system,input,maxOutputTokens,inputTokenCeiling,transport}){
 if(typeof transport!=='function')throw block('transport required');
 const ticket=reserveSpend(gateRoot,{requestId,campaignId,provider,model,kind,system,input,maxOutputTokens,inputTokenCeiling});
 let result,error;try{result=await transport();return result;}catch(e){error=e;throw e;}finally{settleSpend(gateRoot,ticket,{usage:normalizeProviderUsage(result?.usage??error?.usage),error:error?String(error.code??error.name??'transport-failed'):null});}
}

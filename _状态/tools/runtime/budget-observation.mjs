import fs from 'node:fs';
import path from 'node:path';
import {config,inside} from './storage.mjs';
const TOKEN_KEYS=['inputTokens','outputTokens','totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens'];
const safeUsage=u=>Object.fromEntries(TOKEN_KEYS.filter(k=>Number.isFinite(u?.[k])&&u[k]>=0).map(k=>[k,u[k]]));
function counter(){
  let chars=0,bytes=0,tail='';
  return {add(text){if(typeof text!=='string')return;chars+=text.length;let whole=tail+text;tail='';if(/[\uD800-\uDBFF]$/.test(whole)){tail=whole.at(-1);whole=whole.slice(0,-1);}bytes+=Buffer.byteLength(whole);},value(){return {chars,utf8Bytes:bytes+Buffer.byteLength(tail)};}};
}
export function createBudgetObservation({route={},timeoutMs,clock=()=>Date.now()}={}){
  const started=clock(),text=counter(),reasoning=counter();let finishKind=null,usage=null,chunks=0,toolChunks=0,effectiveRoute=null;
  return {
    prepared(c){effectiveRoute={provider:c.provider??null,model:c.model??null,reasoningEffort:c.reasoningEffort??null,maxTokens:c.maxTokens??null,temperature:c.temperature??null};},
    observe(chunk){
      chunks++;
      if(chunk.type==='text-delta')text.add(chunk.text);
      if(chunk.type==='reasoning-delta')reasoning.add(chunk.text);
      if(chunk.type==='tool-call-delta')toolChunks++;
      if(chunk.type==='usage')usage=safeUsage(chunk.usage);
      if(chunk.type==='finish')finishKind=typeof chunk.reason?.kind==='string'?chunk.reason.kind.slice(0,80):null;
    },
    finish({error,signal,jsonValid=false}={}){
      const output=text.value(),thinking=reasoning.value(),reason=signal?.aborted?signal.reason:error;
      const timeout=reason?.name==='TimeoutError',cancelled=signal?.aborted&&!timeout||reason?.name==='AbortError'||finishKind==='aborted';
      let outcome=jsonValid?'complete-json':timeout?'timeout':cancelled?'cancelled':finishKind==='max-tokens'?'max-tokens':/output budget exceeded/.test(error?.message??'')?'output-limit':error&&finishKind===null?'stream-error':finishKind==='error'?'provider-error':finishKind!=='stop'?'incomplete':output.chars?'invalid-json':'empty-output';
      return {schema:1,kind:'maintenance-budget',observed:true,startedAt:new Date(started).toISOString(),elapsedMs:Math.max(0,clock()-started),
        route:{provider:route.provider??null,model:route.model??null,reasoningEffort:route.reasoningEffort??null,temperature:route.temperature??null},limits:{maxTokens:route.maxTokens??null,timeoutMs:timeoutMs??null,outputChars:100000},
        chunks,toolChunks,effectiveRoute,text:output,reasoning:thinking,reasoningOnly:thinking.chars>0&&output.chars===0,usage,finishKind,jsonValid,outcome,
        errorCode:typeof error?.code==='string'?error.code.slice(0,80):error?.name??null,
        note:'Stream metrics only; bytes and characters are not tokens. Absent provider usage remains unknown. No prompt, reasoning text or credentials are stored here.'};
    }
  };
}
function read(file,max=2*1024*1024){
  if(!fs.existsSync(file))return null;if(fs.statSync(file).size>max)throw Error('budget audit file exceeds bounded size');return JSON.parse(fs.readFileSync(file,'utf8'));
}
export function budgetReport(root,{limit=20,readAudit=read}={}){
  limit=Number(limit);if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('budget limit must be 1-100');
  const c=config(root);if(!c)return {schema:1,mode:'read-only',status:'pending',reason:'runtime is not enabled',records:[]};
  const dir=inside(root,'_状态/运行时/jobs'),rows=[],issues=[],legacy=[];
  let attempts=0;
  for(const id of fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>/^ev-[a-f0-9]{64}$/.test(n)):[]){
    const base=inside(root,'_状态/运行时/jobs/'+id+'/attempts');
    if(!fs.existsSync(base))continue;
    for(const name of fs.readdirSync(base)){
      const attempt=inside(root,'_状态/运行时/jobs/'+id+'/attempts/'+name);
      if(!fs.statSync(attempt).isDirectory())continue;
      if(++attempts>10000)throw Error('budget inspection exceeds 10000 attempts');
      for(const phase of ['generation','review']){
        const file=inside(root,'_状态/运行时/jobs/'+id+'/attempts/'+name+'/'+phase+'-budget.json'),old=inside(root,'_状态/运行时/jobs/'+id+'/attempts/'+name+'/'+phase+'-output.json');
        if(fs.existsSync(file))rows.push({file,id,attempt:name,phase,mtime:fs.statSync(file).mtimeMs,legacy:false});
        else if(fs.existsSync(old))legacy.push({file:old,id,attempt:name,phase,mtime:fs.statSync(old).mtimeMs,legacy:true});
      }
    }
  }
  const all=[...rows,...legacy].sort((a,b)=>b.mtime-a.mtime||a.file.localeCompare(b.file)),records=[];
  for(const row of all.slice(0,limit)){
    try{
      const value=readAudit(row.file);
      if(!row.legacy){
        if(value?.schema!==1||value.kind!=='maintenance-budget'||value.observed!==true||typeof value.outcome!=='string')throw Error('invalid budget observation');
        // Return a whitelist even if a diagnostic file was edited to contain arbitrary content.
        const numeric=v=>Number.isFinite(v)&&v>=0?v:null;
        records.push({jobId:row.id,attempt:row.attempt,phase:row.phase,observed:true,outcome:value.outcome,finishKind:value.finishKind,jsonValid:value.jsonValid===true,reasoningOnly:value.reasoningOnly===true,
          elapsedMs:numeric(value.elapsedMs),effectiveRoute:value.effectiveRoute?{provider:typeof value.effectiveRoute.provider==='string'?value.effectiveRoute.provider:null,model:typeof value.effectiveRoute.model==='string'?value.effectiveRoute.model:null,reasoningEffort:typeof value.effectiveRoute.reasoningEffort==='string'?value.effectiveRoute.reasoningEffort:null,maxTokens:numeric(value.effectiveRoute.maxTokens)}:null,limits:{maxTokens:numeric(value.limits?.maxTokens),timeoutMs:numeric(value.limits?.timeoutMs)},text:{chars:numeric(value.text?.chars),utf8Bytes:numeric(value.text?.utf8Bytes)},reasoning:{chars:numeric(value.reasoning?.chars),utf8Bytes:numeric(value.reasoning?.utf8Bytes)},usage:value.usage?safeUsage(value.usage):null,evidencePath:row.file});
      }else{
        const text=typeof value?.text==='string'?value.text:'',finishKind=value?.finish?.kind??null;
        records.push({jobId:row.id,attempt:row.attempt,phase:row.phase,observed:false,outcome:finishKind==='max-tokens'?'legacy-max-tokens':'legacy-unobserved',finishKind,jsonValid:null,reasoningOnly:null,elapsedMs:null,limits:null,text:{chars:text.length,utf8Bytes:Buffer.byteLength(text)},reasoning:null,usage:null,evidencePath:row.file});
      }
    }catch(error){issues.push({jobId:row.id,attempt:row.attempt,phase:row.phase,evidencePath:row.file,reason:error.message});}
  }
  return {schema:1,mode:'read-only',libraryId:c.libraryId,status:issues.length?'warn':rows.length?'observed':'pending',scope:'background maintenance only',total:all.length,observedRecords:rows.length,legacyRecords:legacy.length,complete:all.length<=limit,records,issues,note:'Latest records by diagnostic file mtime; this is a bounded observation window, not a behavioral pass or a full history verdict.'};
}

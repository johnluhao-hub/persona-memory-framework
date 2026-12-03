import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {inside,json} from './storage.mjs';
const KEYS=['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','totalTokens','reasoningTokens'];
const safeUsage=u=>Object.fromEntries(KEYS.filter(k=>Number.isSafeInteger(u?.[k])&&u[k]>=0).map(k=>[k,u[k]]));
export function writeUsage(root,record){
  const file=inside(root,'_状态/运行时/usage/'+record.id+'.json');fs.mkdirSync(path.dirname(file),{recursive:true});
  try{fs.writeFileSync(file,json(record),{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
}
// One final cumulative provider usage per stream. Prompts/reasoning/credentials
// are never written. A broken/aborted stream may have unknown usage, not zero.
export async function* observeUsage(stream,{root,provider,model,kind,sessionId,emit=()=>{},report=()=>{},now=()=>Date.now()}={}){
  const id=randomUUID(),startedAt=now();let usage=null,finish=null,error=null;
  try{for await(const c of stream){if(c.type==='usage')usage=safeUsage(c.usage);if(c.type==='finish')finish=c.reason?.kind??null;yield c;}}
  catch(e){error=e?.code??e?.name??'ERROR';throw e;}
  finally{
    const record={schema:1,id,startedAt,finishedAt:now(),provider,model,kind,sessionId:sessionId??null,usage,finish,error};
    try{writeUsage(root,record);if(usage)emit(record);}catch(e){report(e);}
  }
}
export function usageReport(root,{day}={}){
  if(day!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('usage day must be YYYY-MM-DD (Asia/Shanghai)');
  const dir=inside(root,'_状态/运行时/usage'),byKind={},issues=[];let records=0,unknownUsage=0;
  for(const name of fs.existsSync(dir)?fs.readdirSync(dir):[]){
    if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
    try{const r=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
      if(day&&new Date(r.startedAt+28800000).toISOString().slice(0,10)!==day)continue;
      records++;if(!r.usage){unknownUsage++;continue;}
      const key=r.kind+' / '+r.provider+' / '+r.model,total=byKind[key]??={calls:0,usage:Object.fromEntries(KEYS.map(k=>[k,0]))};total.calls++;
      for(const k of KEYS)total.usage[k]+=r.usage[k]??0;
    }catch(e){issues.push({file:name,reason:e.message});}
  }
  return {schema:1,mode:'read-only',scope:'model streams observed since this feature was installed',day:day??null,timezone:'Asia/Shanghai',records,unknownUsage,byKind,issues,note:'Provider token counters; reasoning is included in outputTokens. No historical backfill or balance correction.'};
}

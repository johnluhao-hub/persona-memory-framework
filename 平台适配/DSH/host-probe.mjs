// Loaded by the real DSH host, never by the installer's ordinary Node process.
// No model calls, session reads/flushes, message injection, or library initialization.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
export const name='persona-runtime-host-probe';
export const inject=['sessions','llm','agents','agentPresets'];
const hash=b=>createHash('sha256').update(b).digest('hex');
const stat=(p,physicalFs)=>{const s=physicalFs.statSync(p);return {path:p,size:s.size,mtimeMs:s.mtimeMs};};

// Report only selected identity facts. Never dump argv, execArgv or environment:
// those may contain credentials unrelated to this diagnostic.
export function inspectHostProcess(profile,runtime=process){
  const argv=runtime.argv??[],index=argv.findIndex((a,i)=>i>0&&typeof a==='string'&&path.isAbsolute(a)&&path.resolve(a).toLowerCase()===path.resolve(profile).toLowerCase());
  const entry=typeof argv[1]==='string'&&path.isAbsolute(argv[1])?argv[1]:null;
  return {pid:runtime.pid,ppid:runtime.ppid,execPath:runtime.execPath,electronVersion:runtime.versions?.electron??null,nodeVersion:runtime.versions?.node??null,processType:runtime.type??null,entryPath:entry,runAsNode:runtime.env?.ELECTRON_RUN_AS_NODE==='1',profileArgumentIndex:index<0?null:index,checks:{electronRuntime:!!runtime.versions?.electron,profileArgument:index>=0}};
}

export async function inspectCapabilities(ctx,loadSdk){
  const {sdk,sdkUrl,sdkVersion}=await loadSdk();
  if(typeof sdk.createUserMessage!=='function')throw Error('SDK createUserMessage is unavailable');
  const methods={sessionsFlush:typeof ctx.sessions?.flush==='function',llmPrepareCall:typeof ctx.llm?.prepareCall==='function',agentsList:typeof ctx.agents?.list==='function',presetsList:typeof ctx.agentPresets?.list==='function',eventsOn:typeof ctx.on==='function',eventsEmit:typeof ctx.emit==='function'};
  if(Object.values(methods).some(v=>!v))throw Error('Required host APIs missing: '+Object.keys(methods).filter(k=>!methods[k]).join(', '));
  const sample=sdk.createUserMessage({content:[{type:'text',text:'persona-runtime capability probe; never injected'}],source:{kind:'persona-runtime-probe'}});
  if(sample.role!=='user'||typeof sample.id!=='string'||!sample.id||sample.source?.kind!=='persona-runtime-probe'||sample.content?.[0]?.text!=='persona-runtime capability probe; never injected'||!Object.isFrozen(sample))throw Error('SDK message contract differs');
  const rows=await ctx.agentPresets.list();
  if(!Array.isArray(rows)||rows.some(r=>typeof r?.id!=='string'))throw Error('Preset registry contract differs');
  return {sdkUrl,sdkVersion,methods,messageContract:'passed',presets:rows.map(r=>({id:r.id,available:!r.broken})),modelCalls:0};
}

export async function apply(ctx,options){
  const {root,profile,nonce,requestFile}=options??{};
  if(typeof root!=='string'||typeof profile!=='string'||typeof nonce!=='string'||typeof requestFile!=='string')throw Error('Incomplete host probe request');
  if(!path.isAbsolute(root)||!path.isAbsolute(profile)||!/^[0-9a-f-]{36}$/.test(nonce)||path.resolve(requestFile)!==path.join(root,'_状态/运行时/installation/desktop-probe',nonce,'request.json'))throw Error('Invalid host probe request path');
  const request=JSON.parse(fs.readFileSync(requestFile,'utf8'));
  if(request.root!==root||request.profile!==profile||request.nonce!==nonce||request.probeHash!==hash(fs.readFileSync(fileURLToPath(import.meta.url))))throw Error('Host probe request binding mismatch');
  const attemptId=Date.now()+'-'+process.pid+'-'+randomUUID();
  const receipt={schema:1,root,profile,nonce,probeHash:request.probeHash,at:new Date().toISOString(),attemptId,pid:process.pid,modelCalls:0,status:'failed',stage:'host-identity',hostProcess:inspectHostProcess(profile)};
  try{
    // The official Desktop launcher supplies its actual profile as an argument.
    // Do not bless a probe imported outside the requested host/profile.
    const failed=Object.entries(receipt.hostProcess.checks).filter(([,ok])=>!ok).map(([key])=>key);
    if(failed.length)throw Object.assign(Error('Probe must run inside the requested Electron Desktop profile; failed checks: '+failed.join(', ')),{code:'HOST_CONTEXT_MISMATCH'});
    receipt.stage='sdk-capabilities';
    const result=await inspectCapabilities(ctx,async()=>{
      const sdkUrl=import.meta.resolve('@deepseek-ai/dsh-llm');
      const sdk=await import('@deepseek-ai/dsh-llm');
      const modulePath=fileURLToPath(sdkUrl),manifest=path.resolve(path.dirname(modulePath),'../package.json');
      const meta=JSON.parse(fs.readFileSync(manifest,'utf8'));
      if(meta.name!=='@deepseek-ai/dsh-llm'||typeof meta.version!=='string')throw Error('Unrecognized SDK package metadata');
      return {sdk,sdkUrl,sdkVersion:meta.version};
    });
    const sdkPath=fileURLToPath(result.sdkUrl),asar=sdkPath.match(/^.*?\.asar(?=[\\/])/i)?.[0];
    // Electron's normal fs reports virtual ASAR directory stats (including a
    // synthetic mtime). Match the outside installer using physical archive stats.
    // Do not toggle the host-wide process.noAsar flag.
    receipt.stage='physical-host-identity';
    const physicalFs=createRequire(import.meta.url)('original-fs');
    Object.assign(receipt,result,{status:'passed',electron:process.versions.electron,node:process.versions.node,executable:stat(process.execPath,physicalFs),sdkContainer:stat(asar??sdkPath,physicalFs)});
    receipt.stage='complete';
  }catch(error){receipt.errorCode=error.code??'HOST_PROBE_FAILED';receipt.error=String(error.message).slice(0,2000);}
  const dir=path.dirname(requestFile),attempts=path.join(dir,'attempts'),file=path.join(dir,'result.json'),temp=file+'.'+randomUUID()+'.tmp',text=JSON.stringify(receipt,null,2)+'\n';
  fs.mkdirSync(attempts,{recursive:true});fs.writeFileSync(path.join(attempts,attemptId+'.json'),text,{flag:'wx'});
  fs.writeFileSync(temp,text,{flag:'wx'});fs.renameSync(temp,file);
  // Report failure without calling the model or pretending the main adapter loaded.
  if(receipt.status!=='passed')throw Error('Persona host probe failed: '+receipt.error);
}

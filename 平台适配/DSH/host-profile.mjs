import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {atomic,hash,json,runtimeDir} from '../../_状态/tools/runtime/storage.mjs';
const source=fileURLToPath(new URL('./host-probe.mjs',import.meta.url));
const BEGIN='# persona-runtime-probe:begin',END='# persona-runtime-probe:end';
const pattern=/# persona-runtime-probe:begin[\s\S]*?# persona-runtime-probe:end/g;
const read=p=>JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
const requestPath=root=>path.join(runtimeDir(root),'installation','desktop-probe','current.json');
export const defaultProfile=desktop=>path.join(process.env.DSH_HOME||path.join(os.homedir(),'.dsh'),'profiles',desktop?'desktop':'web');
export function stripProbeBlock(text){return text.replace(pattern,'').replace(/\n{3,}$/,'\n\n');}

export function probeStatus(root,profile,{now=Date.now(),alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}}}={}){
  let diagnostic=null;
  try{
    const current=read(requestPath(root));
    if(typeof current.nonce!=='string'||!/^[0-9a-f-]{36}$/.test(current.nonce))throw Error('invalid probe nonce');
    const dir=path.join(runtimeDir(root),'installation','desktop-probe',current.nonce),request=read(path.join(dir,'request.json')),result=read(path.join(dir,'result.json'));
    if(!same(request.root,root)||!same(request.profile,profile)||result.root!==request.root||result.profile!==request.profile||result.nonce!==current.nonce||request.nonce!==current.nonce||request.probeHash!==hash(fs.readFileSync(source))||result.probeHash!==request.probeHash)throw Error('probe belongs to different code, profile or library');
    diagnostic={code:result.errorCode??null,stage:result.stage??null,attemptId:result.attemptId??null,hostProcess:result.hostProcess??null};
    if(result.status!=='passed')throw Error(result.error||'host probe did not pass');
    const age=now-Date.parse(result.at);if(!Number.isFinite(age)||age<0||age>24*3600*1000||!alive(result.pid))throw Error('probe is stale or its host is no longer running; repeat --probe in the current Desktop host');
    for(const item of [result.executable,result.sdkContainer]){if(!item||typeof item.path!=='string')throw Error('host identity missing');const s=fs.statSync(item.path);if(s.size!==item.size||s.mtimeMs!==item.mtimeMs)throw Error('host/SDK installation changed since probe');}
    if(!result.electron||typeof result.sdkVersion!=='string'||typeof result.sdkUrl!=='string'||!result.sdkUrl.startsWith('file:')||result.messageContract!=='passed'||!Array.isArray(result.presets)||result.presets.some(p=>typeof p.id!=='string'||typeof p.available!=='boolean')||result.modelCalls!==0||!['sessionsFlush','llmPrepareCall','agentsList','presetsList','eventsOn','eventsEmit'].every(k=>result.methods?.[k]===true))throw Error('incomplete host capability result');
    return {status:'passed',result,request};
  }catch(e){return {status:'pending',reason:e.code==='ENOENT'?'No complete host probe receipt; run installer --desktop --probe, then reload the Desktop profile':e.message,...(diagnostic?{diagnostic}:{})};}
}

export function inspectProfile({root,profile,desktop=false}){
  profile=path.resolve(profile);const patch=path.join(profile,'cordis.patch.yml');
  const sdkFile=path.join(profile,'node_modules/@deepseek-ai/dsh-llm/package.json'),sdkPresent=fs.existsSync(sdkFile);
  let sdkVersion=null;try{sdkVersion=read(sdkFile).version??null;}catch{}
  const profileExists=fs.existsSync(patch),probe=desktop&&profileExists?probeStatus(root,profile):null;
  // Web installation retains its actual import check; optional package metadata
  // is not proof of a missing SDK. Desktop always needs its own host receipt.
  return {profile,mode:desktop?'desktop':'web',profileExists,filesPresent:profileExists&&sdkPresent,sdkVersion:probe?.result?.sdkVersion??sdkVersion,
    sdkStatus:desktop?(probe?.status==='passed'?'host-verified':'host-probe-required'):(sdkPresent?'profile-files-found':'profile-sdk-missing'),
    readyForInstallation:profileExists&&(desktop?probe?.status==='passed':sdkPresent),hostLoaded:'not-checked',...(probe?{probe:{status:probe.status,reason:probe.reason,pid:probe.result?.pid,presets:probe.result?.presets,...(probe.diagnostic?{diagnostic:probe.diagnostic}:{})}}:{})};
}

export function checkManagedProfile(root,profile){
  const patch=path.join(profile,'cordis.patch.yml');if(!fs.existsSync(patch))throw Error('DSH profile patch missing; initialize the actual host profile first: '+profile);
  const prior=fs.readFileSync(patch,'utf8'),dest=path.join(profile,'node_modules/dsh-persona-runtime');
  for(const name of ['persona-runtime','persona-runtime-probe']){
    if(prior.split('# '+name+':begin').length!==prior.split('# '+name+':end').length||prior.split('# '+name+':begin').length>2)throw Error('ambiguous managed profile markers: '+name);
    const block=prior.match(new RegExp('# '+name+':begin[\\s\\S]*?# '+name+':end'))?.[0];
    if(prior.includes('# '+name+':begin')&&!block)throw Error('managed profile markers are out of order: '+name);
    if(block){const encoded=block.match(/^\s+root:\s*(".*")\s*$/m)?.[1];if(!encoded||!same(JSON.parse(encoded),root))throw Error('this DSH profile already serves another library root; do not overwrite its binding');}
  }
  const unmanaged=prior.replace(/# persona-runtime:begin[\s\S]*?# persona-runtime:end/g,'').replace(pattern,'');
  if(/\bid:\s*["']?persona-runtime/.test(unmanaged))throw Error('unmanaged persona-runtime entry exists; inspect it before installing');
  if(fs.existsSync(dest)&&!fs.existsSync(path.join(dest,'managed-by-persona-runtime')))throw Error('existing unmanaged package; refusing overwrite');
  return {prior,patch,dest};
}

export function installProbe(root,profile){
  const {prior,patch,dest}=checkManagedProfile(root,profile),nonce=randomUUID(),code=fs.readFileSync(source),probeHash=hash(code),file=path.join(dest,'host-probe-'+probeHash+'.mjs');
  const packageFile=path.join(dest,'package.json'),existingPackage=fs.existsSync(packageFile)?fs.readFileSync(packageFile):null;
  if(existingPackage){const meta=JSON.parse(existingPackage.toString('utf8').replace(/^\uFEFF/,''));if(meta.name!=='dsh-persona-runtime'||typeof meta.version!=='string'||!meta.version.trim())throw Error('Managed probe package must declare dsh-persona-runtime and a nonempty version; inspect existing package.json before retrying');}
  const dir=path.join(runtimeDir(root),'installation','desktop-probe',nonce),requestFile=path.join(dir,'request.json');
  fs.mkdirSync(dir,{recursive:true});atomic(path.join(dir,'cordis.patch.before.yml'),prior);fs.mkdirSync(dest,{recursive:true});atomic(path.join(dest,'managed-by-persona-runtime'),'local runtime adapter\n');
  // The official request extension resolves file-URL plugins via their nearest
  // package.json. Establish this identity BEFORE activating the probe entry.
  if(existingPackage)atomic(path.join(dir,'package.before.json'),existingPackage);
  else {fs.writeFileSync(packageFile,json({name:'dsh-persona-runtime',version:'0.2.0',type:'module'}),{flag:'wx'});}
  if(fs.existsSync(file)&&hash(fs.readFileSync(file))!==probeHash)throw Error('immutable host probe modified');if(!fs.existsSync(file))atomic(file,code);
  const request={schema:1,nonce,root,profile,probeHash,at:new Date().toISOString()};atomic(requestFile,json(request));atomic(requestPath(root),json({nonce}));
  const block=[BEGIN,'- insert:','    - id: persona-runtime-probe-'+nonce,'      name: '+JSON.stringify(pathToFileURL(file).href),'      config:','        root: '+JSON.stringify(root),'        profile: '+JSON.stringify(profile),'        nonce: '+JSON.stringify(nonce),'        requestFile: '+JSON.stringify(requestFile),END].join('\n');
  const next=stripProbeBlock(prior).trimEnd()+'\n\n'+block+'\n';if(hash(fs.readFileSync(patch))!==hash(prior))throw Error('profile changed during probe preparation; patch not overwritten');atomic(patch,next);
  return {probeInstalled:true,root,profile,requestFile,resultFile:path.join(dir,'result.json'),attemptsDir:path.join(dir,'attempts'),packageFile,modelCalls:0,libraryInitialized:false,next:'Reload the actual Desktop profile, inspect result.json; only a passed current host probe permits installation. No window was restarted by this command.'};
}

export function removeProbe(root,profile){
  const {prior,patch}=checkManagedProfile(root,profile),next=stripProbeBlock(prior);if(next===prior)return {removed:false,reason:'no probe block'};
  const backup=path.join(runtimeDir(root),'installation','probe-removal-'+randomUUID()+'.yml');atomic(backup,prior);if(hash(fs.readFileSync(patch))!==hash(prior))throw Error('profile changed; probe not removed');atomic(patch,next);return {removed:true,backup,receiptsRetained:true};
}

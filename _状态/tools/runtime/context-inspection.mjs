// Derived, bounded assembly receipts. They are diagnostics, never a memory,
// publication, approval or proof that the model followed the supplied context.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {config,hash,json,inside} from './storage.mjs';
import {classifySession} from './source-provenance.mjs';
import {workspaceFor} from './workspaces.mjs';
import {sourceSessionId} from './source-access.mjs';
import {CODE_FILES} from './code-manifest.mjs';
import {codeSourceRoot} from './code-source.mjs';
const HEX=/^[a-f0-9]{64}$/;
const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
const receiptRel=sid=>'_状态/运行时/context-assemblies/'+hash(sid)+'.json';
const safe=s=>typeof s==='string'?s.slice(0,300):null;

async function persistDiagnostic(file,text){
  await fs.promises.mkdir(path.dirname(file),{recursive:true});
  const temp=file+'.'+randomUUID()+'.tmp';
  try{await fs.promises.writeFile(temp,text,{flag:'wx'});await fs.promises.rename(temp,file);}
  finally{await fs.promises.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
export function createAssemblyObserver(root,{now=()=>Date.now(),persist=persistDiagnostic}={}){
  const seen=new Map(),pending=new Map();
  return async function observe({sessionId,header,bundle,rules,context,transport,factRoot,binding,instanceId,moduleUrl}){
    const sid=sourceSessionId(sessionId),c=config(root);
    if(header.id!==undefined&&sourceSessionId(header.id)!==sid)fail('CONTEXT_SCOPE','agent/session header identities disagree');
    if(!c||classifySession(header,c).kind!=='main')fail('CONTEXT_SCOPE','assembly source is not an authorized main session');
    const w=workspaceFor(c,header.cwd),time=now();
    const value={schema:1,kind:'context-assembly',libraryId:c.libraryId,sessionId:sid,grantHash:hash(json(c)),
      instanceId,moduleUrl,recordedAt:new Date(time).toISOString(),preset:safe(header.agentPreset),workspaceId:w.id,
      factRoot,publicationCommitId:bundle.commitId,policy:{...rules.metadata},trialCount:rules.ok?(bundle.rules??[]).length:0,
      taskScope:binding?{status:safe(binding.status),projectId:safe(binding.projectId),tasks:(binding.taskSet??[]).slice(0,20).map(safe),basis:safe(binding.basis)}:null,
      assembled:{hash:hash(context),chars:context.length,utf8Bytes:Buffer.byteLength(context)},
      memory:{viewSchema:bundle.view?.schema??null,expressions:bundle.viewRender?.reconstruction??[],omittedByBudget:bundle.viewRender?.omittedByBudget??null},
      transport:{action:transport.unchanged?'retained':'new',surfaceSupported:transport.surfaceSupported===true,
        addedMessages:transport.messages.length,retired:transport.retired,
        activeCommitId:transport.activeCommitId??null,activeTextHash:transport.activeTextHash??null},
      stage:'pre-step-return',modelAdoption:'not_checked'};
    const {recordedAt,...identity}=value,digest=hash(json(identity));
    // No fsync for every tool step. A changed assembly/host is recorded at once;
    // identical observations are checkpointed at most once per minute.
    const write=(pending.get(sid)??Promise.resolve()).catch(()=>{}).then(async()=>{
      const prior=seen.get(sid);
      if(prior?.digest===digest&&time>=prior.at&&time-prior.at<60000)return {written:false};
      await persist(inside(root,receiptRel(sid)),json(value));seen.set(sid,{digest,at:time});return {written:true};
    });
    pending.set(sid,write);
    try{return await write;}finally{if(pending.get(sid)===write)pending.delete(sid);}
  };
}

export function contextReport(root,{sessionId,limit=20,now=Date.now()}={}){
  if(!Number.isInteger(Number(limit))||Number(limit)<1||Number(limit)>100)fail('CONTEXT_ARGUMENT','limit must be 1-100');
  const sid=sessionId===undefined?null:sourceSessionId(sessionId),watched=new Map(),issues=[];
  const read=(rel,maximum=1024*1024)=>{
    const file=inside(root,rel);
    if(!fs.existsSync(file)){watched.set(file,null);return null;}
    const stat=fs.statSync(file);if(stat.size>maximum)fail('CONTEXT_LIMIT','diagnostic file exceeds bounded byte limit');
    const bytes=fs.readFileSync(file);watched.set(file,hash(bytes));return JSON.parse(bytes.toString('utf8'));
  };
  read('_状态/runtime-config.json');read('_状态/运行时/workspaces.json');
  const c=config(root);
  if(!c)return {schema:1,mode:'read-only',status:'disabled',current:null,assemblies:[],issues:[],modelAdoption:'not_checked'};
  const grantHash=hash(json(c)),pointer=read('_状态/运行时/current.json'),loaded=read('_状态/运行时/adapter-loaded.json');
  let publication=null;
  if(pointer){try{
    if(!HEX.test(pointer.id??''))throw Error('Invalid published pointer.');
    const rel='_状态/运行时/published/'+pointer.id+'.json',bundle=read(rel,16*1024*1024);
    if(!bundle||watched.get(inside(root,rel))!==pointer.id)throw Error('Published bundle hash mismatch.');
    publication={id:pointer.id,commitId:safe(bundle.commitId),verified:true};
  }catch(error){issues.push({code:'CONTEXT_PUBLICATION',reason:error.message});}}
  let sourceVersion=null,sourceRoot=null;
  try{sourceRoot=codeSourceRoot(root,loaded??{},file=>{const bytes=fs.readFileSync(file);watched.set(file,hash(bytes));return JSON.parse(bytes);});sourceVersion=hash(json(Object.fromEntries(CODE_FILES.map(rel=>{const file=inside(sourceRoot,'_状态/tools/'+rel),bytes=fs.readFileSync(file),digest=hash(bytes);watched.set(file,digest);return [rel,digest];}))));}
  catch{issues.push({code:'CONTEXT_SOURCE_CODE',reason:'Working code closure is incomplete or unreadable.'});}
  let loadedVersion=null,hostPresent=false,loadedBytesVerified=false;
  if(loaded?.libraryId===c.libraryId&&path.resolve(loaded.root??'')===path.resolve(root)){
    if(Number.isSafeInteger(loaded.pid)&&loaded.pid>0){try{process.kill(loaded.pid,0);hostPresent=true;}catch{}}
    try{
      const moduleFile=fileURLToPath(loaded.moduleUrl),release=path.resolve(path.dirname(moduleFile),'../../..');
      const version=path.basename(release);
      if(!HEX.test(version)||!moduleFile.endsWith(path.join('_状态','tools','runtime','dsh-adapter.mjs'))||path.basename(path.dirname(release))!=='releases')throw Error('invalid loaded module path');
      loadedVersion=version;
      const manifestFile=path.join(release,'CODE.json'),manifestBytes=fs.readFileSync(manifestFile),manifest=JSON.parse(manifestBytes);
      watched.set(manifestFile,hash(manifestBytes));
      if(manifest.version!==version||hash(json(manifest.files))!==version)throw Error('invalid loaded code manifest');
      if(!manifest.files||typeof manifest.files!=='object'||Array.isArray(manifest.files)||Object.keys(manifest.files).length>1000||!Object.keys(manifest.files).length)throw Error('invalid manifest file set');
      loadedBytesVerified=Object.entries(manifest.files).every(([rel,digest])=>{
        if(!HEX.test(digest))return false;
        const file=inside(release,'_状态/tools/'+rel),bytes=fs.readFileSync(file);watched.set(file,hash(bytes));return digest===hash(bytes);
      });
      if(!loadedBytesVerified)issues.push({code:'CONTEXT_LOADED_CODE',reason:'Loaded immutable bytes do not match the current code closure.'});
    }catch{issues.push({code:'CONTEXT_LOAD_RECEIPT',reason:'Loaded adapter identity/path could not be verified.'});}
  }
  const policies={};
  for(const rel of ['库/PROTOCOL.md','库/表达纪律.md']){try{const file=inside(root,rel),s=fs.statSync(file);if(s.size>65536)throw Error('oversized policy');const bytes=fs.readFileSync(file);policies[rel]={hash:hash(bytes),bytes:bytes.length};watched.set(file,hash(bytes));}catch{policies[rel]={hash:null,status:'unavailable'};}}
  const current={libraryId:c.libraryId,authorizedPresets:c.personaPresets,workspaceRevision:c.workspaceRevision,policies,
    publication,
    deployment:{loadedVersion,sourceVersion,sourceRoot,loadedBytesVerified,sourceMatchesLoaded:!!sourceVersion&&loadedBytesVerified&&loadedVersion===sourceVersion,hostPresent,pid:loaded?.pid??null,loadedAt:loaded?.at??null},
    workspaces:c.workspaces.map(w=>({id:w.id,enabled:w.enabled,projectId:w.projectId}))};
  const assemblies=[];let files=[];
  if(sid)files=[receiptRel(sid)];
  else{
    const dir=inside(root,'_状态/运行时/context-assemblies');
    if(fs.existsSync(dir)){
      const names=fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n));
      if(names.length>5000)fail('CONTEXT_LIMIT','more than 5000 assembly receipts; specify --session');
      files=names.map(n=>({rel:'_状态/运行时/context-assemblies/'+n,mtime:fs.statSync(inside(root,'_状态/运行时/context-assemblies/'+n)).mtimeMs}))
        .sort((a,b)=>b.mtime-a.mtime||a.rel.localeCompare(b.rel)).map(x=>x.rel);
    }
  }
  const total=files.length;
  for(const rel of files.slice(0,Number(limit))){
    try{
      const r=read(rel);if(!r){if(sid)assemblies.push({sessionId:sid,status:'not_observed'});continue;}
      if(r.schema!==1||r.kind!=='context-assembly'||r.libraryId!==c.libraryId||receiptRel(sourceSessionId(r.sessionId))!==rel||sid&&r.sessionId!==sid)throw Error('Assembly receipt identity mismatch.');
      if(r.grantHash!==grantHash){assemblies.push({sessionId:r.sessionId,status:'stale-grants'});continue;}
      if(!Number.isFinite(Date.parse(r.recordedAt))||!HEX.test(r.assembled?.hash??'')||!Number.isSafeInteger(r.assembled?.chars)||r.assembled.chars<0||!Number.isSafeInteger(r.assembled?.utf8Bytes)||r.assembled.utf8Bytes<0||!['new','retained'].includes(r.transport?.action)||!['loaded','stranger'].includes(r.policy?.mode))throw Error('Invalid assembly receipt metadata.');
      assemblies.push({sessionId:r.sessionId,status:r.instanceId===loaded?.instanceId?'recorded-current-host':'historical-host',recordedAt:r.recordedAt,
        workspaceId:safe(r.workspaceId),preset:safe(r.preset),factRoot:safe(r.factRoot),publicationCommitId:safe(r.publicationCommitId),
        policy:{mode:r.policy.mode,protocolHash:HEX.test(r.policy.protocolHash??'')?r.policy.protocolHash:null,disciplineRequired:r.policy.disciplineRequired===true,disciplineHash:HEX.test(r.policy.disciplineHash??'')?r.policy.disciplineHash:null},
        trialCount:Number.isSafeInteger(r.trialCount)?r.trialCount:null,
        taskScope:r.taskScope?{status:safe(r.taskScope.status),projectId:safe(r.taskScope.projectId),tasks:Array.isArray(r.taskScope.tasks)?r.taskScope.tasks.slice(0,20).map(safe):[],basis:safe(r.taskScope.basis)}:null,
        assembled:{hash:r.assembled.hash,chars:r.assembled.chars,utf8Bytes:r.assembled.utf8Bytes},
        memory:r.memory?{viewSchema:r.memory.viewSchema,expressions:(r.memory.expressions??[]).slice(0,30).map(e=>({sourceEntryId:safe(e.sourceEntryId),representationId:safe(e.representationId),targetTier:safe(e.targetTier),effectiveTier:safe(e.effectiveTier),overdue:e.overdue===true,capacity:e.capacity===true})),omittedByBudget:r.memory.omittedByBudget}:null,
        transport:{action:r.transport.action,surfaceSupported:r.transport.surfaceSupported===true,addedMessages:Number.isSafeInteger(r.transport.addedMessages)?r.transport.addedMessages:null,retired:Number.isSafeInteger(r.transport.retired)?r.transport.retired:null,activeCommitId:safe(r.transport.activeCommitId),activeTextHash:HEX.test(r.transport.activeTextHash??'')?r.transport.activeTextHash:null},
        policyMatchesCurrent:r.policy.mode==='loaded'&&r.policy.protocolHash===policies['库/PROTOCOL.md'].hash&&(!r.policy.disciplineRequired||r.policy.disciplineHash===policies['库/表达纪律.md'].hash),
        stage:'pre-step-return',modelAdoption:'not_checked'});
    }catch(error){issues.push({code:'CONTEXT_RECEIPT',path:rel,reason:error.message});}
  }
  const changed=[...watched].filter(([file,h])=>{try{return(fs.existsSync(file)?hash(fs.readFileSync(file)):null)!==h;}catch{return true;}});
  if(changed.length)issues.push({code:'CONTEXT_CHANGED',reason:'Files changed during this read; results are not a consistent snapshot.'});
  return {schema:1,mode:'read-only',at:new Date(now).toISOString(),status:issues.length?'warn':'available',current,assemblies,total,complete:total<=Number(limit),issues,
    modelAdoption:'not_checked',notice:'Receipts describe framework pre-step assembly, not the complete host system prompt or model behavior. Identical steps persist at most once per minute. No receipt means not observed; no session was awakened.'};
}

export function renderContextReport(report,{html=false}={}){
  const lines=['人格上下文 · 只读生效视图','生成时间：'+(report.at??'未提供'),'状态：'+report.status];
  if(report.current){const c=report.current;lines.push('人格库：'+c.libraryId,'当前发布：'+(c.publication?.id??'未知'),'代码源/实载一致：'+c.deployment.sourceMatchesLoaded,'宿主进程存在：'+c.deployment.hostPresent);}
  if(!report.assemblies.length)lines.push('尚无新版会话装配记录，等待下一次自然回合。');
  for(const a of report.assemblies){lines.push('',a.sessionId+' · '+a.status);if(!a.recordedAt)continue;
    lines.push('记录时间：'+a.recordedAt,'工作区 / 预设：'+a.workspaceId+' / '+a.preset,'装配采用的发布：'+a.publicationCommitId,
      '协议：'+a.policy.mode+'；与当前文件一致：'+a.policyMatchesCurrent,'上下文：'+a.assembled.chars+' 字符 / '+a.assembled.utf8Bytes+' 字节',
      '传输：'+(a.transport.action==='retained'?'沿用可见快照':'新快照')+'；加入消息 '+a.transport.addedMessages,
      '可见快照原发布：'+(a.transport.activeCommitId??'未知'),'上下文 SHA256：'+a.assembled.hash);
    if(a.memory)lines.push('记忆视图schema：'+a.memory.viewSchema+'；已选派生表达 '+a.memory.expressions.filter(e=>e.representationId).length+'；待降档 '+a.memory.expressions.filter(e=>e.overdue).length);
  }
  for(const issue of report.issues)lines.push('待核验：'+issue.code+' '+issue.reason);
  lines.push('','这里只证明框架装配与传输决策；模型是否采用、人格长期效果仍待验证。','这是生成时的快照；重复相同步骤最多每分钟记录一次。');
  const text=lines.join('\n');if(!html)return text;
  const escaped=text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>人格上下文 · 只读生效视图</title><style>body{max-width:1000px;margin:36px auto;padding:0 24px;background:#f5f7fa;color:#253047;font:16px/1.8 system-ui}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:white;padding:28px;border:1px solid #dce2eb;border-radius:12px}</style><pre>'+escaped+'</pre></html>';
}

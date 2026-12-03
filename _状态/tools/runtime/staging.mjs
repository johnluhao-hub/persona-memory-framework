import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {config,digest,readBytes,inside,hash,readJson,json,atomic,runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {commit,recover,writable,published,hasEffect} from './transaction.mjs';
import {readSource} from './source.mjs';
import {settleIndex,settledIndexLine} from './session-index.mjs';
import {REPRESENTATIONS} from './reconstruction.mjs';

const BASE=['库/②模糊/条目.jsonl','库/②模糊/②模糊.md','_状态/适应层.md','_状态/关系.json','_状态/.distill.json','_状态/.ctx-checkpoint.json','_状态/记忆声明.jsonl','库/底片/会话清单.jsonl','_状态/运行时/state.json','_状态/运行时/reflections.json'];
function paths(root){
  const out=new Set([...BASE,REPRESENTATIONS]);
  for(const folder of ['库/底片/events','_状态']){
    if(!fs.existsSync(path.join(root,folder)))continue;
    // Configuration belongs to explicit binding transactions. Copying an enabled
    // config into a legacy stage makes the shim recursively stage itself.
    for(const name of fs.readdirSync(path.join(root,folder))){const p=folder+'/'+name;if(p!=='_状态/runtime-config.json'&&writable(p))out.add(p);}
  }
  return [...out];
}
export function stage(root){
  return withLibraryLock(root,()=>{
    recover(root);
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'persona-stage-')), expected={};
    fs.cpSync(path.join(root,'_状态/tools'),path.join(dir,'_状态/tools'),{recursive:true});
    for(const p of paths(root)){
      const b=readBytes(inside(root,p));expected[p]=digest(b);
      if(b!==null){const dest=path.join(dir,p);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,b);}
    }
    return {dir,expected,sourceRoot:root};
  });
}
export function stagedChanges(s){
  const changes={};
  function inspect(dir){for(const name of fs.readdirSync(dir)){
    const file=path.join(dir,name),p=path.relative(s.dir,file).split(path.sep).join('/');
    if(p==='_状态/tools')continue;
    if(fs.lstatSync(file).isSymbolicLink())throw Error('unexpected staged symlink');
    if(fs.statSync(file).isDirectory())inspect(file);else if(!writable(p))throw Error('untracked legacy output: '+p);
  }}
  inspect(s.dir);
  for(const p of new Set([...paths(s.dir),...Object.keys(s.expected)])){
    const b=readBytes(inside(s.dir,p));
    if(p===REPRESENTATIONS){
      if(digest(b)!==(s.expected[p]??null))throw Error('legacy staging cannot change reviewed representations');
      continue;
    }
    if(b!==null && digest(b)!==(s.expected[p]??null))changes[p]=b;
    if(b===null && s.expected[p]!=null){if(/^_状态\/关系\.json\.bak-/.test(p))changes[p]=null;else throw Error('legacy deletion requires explicit migration: '+p);}
  }
  return changes;
}
export function disposeStage(s){
  const target=path.resolve(s.dir),base=path.resolve(os.tmpdir());
  if(path.dirname(target)!==base || !path.basename(target).startsWith('persona-stage-'))throw Error('unsafe stage cleanup');
  fs.rmSync(target,{recursive:true,force:true});
}
export function runStaged(s,name,args){
  const result=spawnSync(process.execPath,[path.join(s.dir,'_状态/tools',name+'.mjs'),...args],{cwd:s.dir,encoding:'utf8',timeout:60000,windowsHide:true,env:{...process.env,TZ:'Asia/Shanghai',PERSONA_SOURCE_WORKSPACE:s.sourceRoot}});
  if(result.error || result.status!==0)throw Error(result.error?.message||result.stdout+result.stderr);
  return result;
}
// 在源库提交后追平；派生故障不能把成功业务伪装成失败或触发业务重试。
function settleFilmIndex(root,name){
  if(name!=='film-connect')return;
  let result;
  try{result=withLibraryLock(root,()=>settleIndex(root));}
  catch(e){result={written:false,error:e.message};}
  process.stdout.write(settledIndexLine(result)+'\n');
}
const ROUTED=new Set(['relation','memory-distill','render-2','adapt','ctx','film-connect','memory-claim']);
function mutates(name,args){
  if(name==='film-connect')return true;
  if(name==='render-2')return args.includes('--out');
  if(name==='memory-distill')return !args.includes('--no-refresh') || args.some(a=>['--append','--review','--normalize-timestamps'].includes(a));
  if(name==='memory-claim')return args.includes('--add')||args.includes('--write');
  return args.some(a=>['--update','--settle','--pending','--event','--restore','--add','--remove','--mark'].includes(a));
}
// Entry-point bridge: trusted old CLI computes in an isolated copy; only allowlisted
// before/after images enter the same journal as automatic jobs. Import-only calls
// cannot bypass the low-level guard in file-lock.mjs.
export function routeCli(url){
  if(!process.argv[1] || pathToFileURL(path.resolve(process.argv[1])).href!==url)return;
  const file=fileURLToPath(url),root=path.resolve(path.dirname(file),'../..'),name=path.basename(file,'.mjs'),args=process.argv.slice(2);
  if(!ROUTED.has(name)||!config(root))return;
  if(name==='adapt'&&!mutates(name,args)){
    const bundle=published(root);if(!bundle)throw Error('no complete adaptation view');
    process.stdout.write(bundle.files['_状态/适应层.md']+'\n完整发布哈希校验通过；独立事件与行为观察见运行时反思记录。\n');
    process.exit(0);
  }
  if(!mutates(name,args))return;
  if(name==='ctx'&&args.includes('--mark'))throw Error('runtime enabled: ctx mark is replaced by committed per-domain source receipts');
  if(name==='adapt'&&args.some(a=>['--add','--remove'].includes(a)))throw Error('runtime enabled: adaptation uses reflection evidence and rollback commands');
  if(name==='render-2'&&args.includes('--out')){
    const target=args[args.indexOf('--out')+1];
    if(path.resolve(root,target)!==path.join(root,'库/②模糊/②模糊.md'))throw Error('runtime renderer only writes the published memory path');
    args[args.indexOf('--out')+1]='库/②模糊/②模糊.md';
  }
  if(name==='memory-distill'&&!args.includes('--no-refresh'))args.push('--no-refresh');
  if(name==='memory-distill'&&args.some(a=>['--append','--review'].includes(a))){
    const flag=args.includes('--append')?'--source':'--review',ref=args[args.indexOf(flag)+1];
    if(!args.includes(flag)||!ref)throw Error('runtime memory writes require an identifiable source session');
    const normalized=ref.replace(/^session-/,'').toLowerCase();
    const index=fs.readFileSync(path.join(root,'库/底片/会话清单.jsonl'),'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const ids=[...new Set(index.map(r=>r.id).filter(id=>id?.replace(/^session-/,'').startsWith(normalized)))];
    if(ids.length!==1)throw Error('source session is missing or ambiguous');
    const record=index.findLast(r=>r.id===ids[0]);
    if(readSource(record.path,config(root)).classification.kind!=='main')throw Error('memory source belongs to another persona or an auxiliary session');
  }
  const ki=args.indexOf('--runtime-key'),stable=ki>=0?args[ki+1]:(args.includes('--key')?args[args.indexOf('--key')+1]:null);
  if(ki>=0){if(!stable)throw Error('missing --runtime-key');args.splice(ki,2);}
  const commandHash=hash(json({name,args})),key=stable?'manual:'+config(root).libraryId+':'+name+':'+stable:'manual:'+randomUUID();
  let already=false;
  if(stable)withLibraryLock(root,()=>{
    recover(root);
    const request=path.join(runtimeDir(root),'manual',hash(key)+'.json'),old=readJson(request,null);
    if(old&&old.commandHash!==commandHash)throw Error('manual key reused for a different command');
    if(!old)atomic(request,json({key,commandHash,name,args}));
    if(hasEffect(root,key))already=true;
  });
  if(already){process.stdout.write('已完成或恢复该操作：'+hash(key)+'\n');settleFilmIndex(root,name);process.exit(0);}
  for(let attempt=0;attempt<3;attempt++){
    const s=stage(root);
    try{
      const r=runStaged(s,name,args);
      const duplicate=withLibraryLock(root,()=>{
        recover(root);
        if(stable&&hasEffect(root,key))return true;
        const changes=stagedChanges(s),expected={...s.expected};
        for(const p of Object.keys(changes))if(!Object.hasOwn(expected,p))expected[p]=null;
        commit(root,{key,changes,expected});return false;
      });
      if(duplicate)process.stdout.write('该操作已由另一写者提交：'+hash(key)+'\n');
      else{process.stdout.write(r.stdout);process.stderr.write(r.stderr);}
      break;
    }catch(e){if(e.code!=='STALE'||attempt===2)throw e;}
    finally{disposeStage(s);}
  }
  settleFilmIndex(root,name);
  process.exit(0);
}

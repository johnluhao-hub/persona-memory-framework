// 两份独立的库。只把已验证的公共程序从源复制到目标，目标必须已有完整代码。
// 先跑 node sync-runtime.mjs <源库绝对路径> <目标库绝对路径>，核对 changed 和摘要。
// 两边维护空闲且源库离线测试与回放通过后，同一命令追加 --apply <token>。
// 不读取配置、聊天、记忆或运行状态。不会创建目标库或跟随链接。新文件须先审查名单。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';

// Deliberately independent of the supplied trees. Do not import executable code from CLI arguments.
const allowed=Object.freeze([
  "file-lock.mjs",
  "film-connect.mjs",
  "handoff.mjs",
  "memory-select.mjs",
  "relation.mjs",
  "render-2.mjs",
  "runtime/archive.mjs",
  "runtime/budget-observation.mjs",
  "runtime/code-manifest.mjs",
  "runtime/code-source.mjs",
  "runtime/compact-journal.mjs",
  "runtime/context-inspection.mjs",
  "runtime/context-transport.mjs",
  "runtime/deployment.mjs",
  "runtime/diagnostics.mjs",
  "runtime/domain.mjs",
  "runtime/dsh-adapter.mjs",
  "runtime/dsh-codec.mjs",
  "runtime/durability.mjs",
  "runtime/fact-context.mjs",
  "runtime/film-journal.mjs",
  "runtime/film-sync.mjs",
  "runtime/fuzzy-anchors.mjs",
  "runtime/hmr-cooperative.mjs",
  "runtime/lock.mjs",
  "runtime/maintenance-context.mjs",
  "runtime/maintenance-contract.mjs",
  "runtime/maintenance-flow.mjs",
  "runtime/maintenance-output.mjs",
  "runtime/maintenance-policy.mjs",
  "runtime/maintenance-worker.mjs",
  "runtime/model-spend-gate.mjs",
  "runtime/mutex.ps1",
  "runtime/oplog.mjs",
  "runtime/prompts.mjs",
  "runtime/publication-audit.mjs",
  "runtime/qq-channel.mjs",
  "runtime/qq-evidence-repair.mjs",
  "runtime/qq-foreground.mjs",
  "runtime/qq-owner.mjs",
  "runtime/qq-recall.mjs",
  "runtime/reconstruction-jobs.mjs",
  "runtime/reconstruction-proof-review.mjs",
  "runtime/reconstruction-proof-state.mjs",
  "runtime/reconstruction-proof.mjs",
  "runtime/reconstruction-protection.mjs",
  "runtime/reconstruction.mjs",
  "runtime/relation-view.mjs",
  "runtime/review-checkpoints.mjs",
  "runtime/runtime-policy-view.mjs",
  "runtime/scheduler.mjs",
  "runtime/session-index.mjs",
  "runtime/source-access.mjs",
  "runtime/source-match.mjs",
  "runtime/source-provenance.mjs",
  "runtime/source.mjs",
  "runtime/staging.mjs",
  "runtime/storage.mjs",
  "runtime/transaction.mjs",
  "runtime/usage-ledger.mjs",
  "runtime/view.mjs",
  "runtime/workspace-registry.mjs",
  "runtime/workspaces.mjs",
  "task-context.mjs",
  "time-word.mjs"
]);
const digest=b=>createHash('sha256').update(b).digest('hex');
const canonical=f=>process.platform==='win32'?f.toLowerCase():f;
const equal=(x,y)=>canonical(x)===canonical(y);
const fail=msg=>{throw Error(msg);};
function checkPath(f,dir=false){
  for(let s=f;;s=path.dirname(s)){
    const stat=fs.lstatSync(s,{bigint:true});
    if(stat.isSymbolicLink()||((s===f&&!dir)?(!stat.isFile()||stat.nlink!==1n):!stat.isDirectory()))
      fail('unsafe link, shared file or path type: '+s);
    if(path.dirname(s)===s)break;
  }
  if(!equal(fs.realpathSync.native(f),f))fail('noncanonical path: '+f);
}
function tools(root){
  if(!path.isAbsolute(root)||root.split(/[\\/]/u).includes('..'))fail('absolute, non-traversing root required');
  const dir=path.resolve(root,'_状态','tools'),rt=path.join(dir,'runtime');
  checkPath(rt,true);
  const observed=fs.readdirSync(rt).filter(n=>/\.(?:mjs|ps1)$/i.test(n)).map(n=>'runtime/'+n).sort();
  if(JSON.stringify(observed)!==JSON.stringify(allowed.filter(n=>n.startsWith('runtime/'))))fail('unreviewed or missing runtime code');
  return dir;
}
function stamp(file){
  checkPath(file);
  const s=fs.lstatSync(file,{bigint:true});
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
}
function take(dir,n){
  const file=path.join(dir,n),id=stamp(file),bytes=fs.readFileSync(file);
  if(id!==stamp(file))fail('concurrent read: '+file);
  return {file,id,bytes,hash:digest(bytes)};
}
function unchanged(r){
  if(stamp(r.file)!==r.id||digest(fs.readFileSync(r.file))!==r.hash)fail('concurrent change: '+r.file);
}
function inspect(source,target){
  const a=tools(source),b=tools(target);
  const [x,y]=[source,target].map(root=>canonical(path.resolve(root))+path.sep);
  if(x.startsWith(y)||y.startsWith(x))fail('separate non-nested root directories required');
  const pairs=allowed.map(n=>({n,from:take(a,n),to:take(b,n)}));
  const changed=pairs.filter(r=>r.from.hash!==r.to.hash).map(r=>r.n);
  const token=digest(JSON.stringify(pairs.map(({from,to})=>[from.file,from.id,from.hash,to.file,to.id,to.hash])));
  const checksum=side=>digest(JSON.stringify(pairs.map(r=>[r.n,r[side].hash])));
  return {plan:{source:path.resolve(source),target:path.resolve(target),count:pairs.length,changed,
    sourceHash:checksum('from'),targetHash:checksum('to'),token},pairs};
}
export function syncPlan(source,target){return inspect(source,target).plan;}
function replace(to,bytes){
  unchanged(to);
  const tmp=to.file+'.'+randomUUID()+'.tmp';
  const fd=fs.openSync(tmp,'wx');
  try{
    try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    checkPath(tmp);
    if(digest(fs.readFileSync(tmp))!==digest(bytes))fail('staged hash mismatch');
    unchanged(to);fs.renameSync(tmp,to.file);
  }finally{
    if(fs.existsSync(tmp)){checkPath(tmp);fs.unlinkSync(tmp);}
  }
}
export function syncRuntime(source,target,token){
  const {plan,pairs}=inspect(source,target);
  if(!token||token!==plan.token)fail('stale or missing plan token');
  const applied=[];
  try{
    for(const row of pairs){
      const {from,to}=row;
      if(from.hash===to.hash)continue;
      unchanged(from);replace(to,from.bytes);applied.push(row);
    }
    for(const row of pairs)unchanged(row.from);
    const after=syncPlan(source,target);
    if(after.changed.length||after.sourceHash!==plan.sourceHash||after.targetHash!==plan.sourceHash)fail('post-copy verification failed');
    return {changed:plan.changed,count:after.count,verified:after.targetHash};
  }catch(error){
    const failures=[];
    for(const {from,to} of applied.reverse()){
      try{
        const cur=take(path.dirname(to.file),path.basename(to.file));
        if(cur.hash!==from.hash)fail('rollback refused after concurrent write: '+to.file);
        replace(cur,to.bytes);
      }catch(e){failures.push(e);}
    }
    if(failures.length)throw new AggregateError([error,...failures],'copy failed, manual recovery required');
    throw error;
  }
}
if(process.argv[1]&&equal(path.resolve(process.argv[1]),fileURLToPath(import.meta.url))){
  const args=process.argv.slice(2),[source,target,flag,token]=args;
  if(args.length!==2&&!(args.length===4&&flag==='--apply'))fail('usage: node sync-runtime.mjs <source> <target> [--apply <token>]');
  console.log(JSON.stringify(token?syncRuntime(source,target,token):syncPlan(source,target),null,2));
}

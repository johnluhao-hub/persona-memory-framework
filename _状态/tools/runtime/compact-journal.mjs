// Published views contain their complete payload. A parent link is
// historical provenance; it is not needed to read the current view.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash,json,config,inside,runtimeDir,readJson} from './storage.mjs';
import {validOp} from './oplog.mjs';
import {filmPath,FILM_MANIFEST,checkFilmPrefix} from './film-journal.mjs';
import {validateView} from './view.mjs';
import {workspaceBindings} from './workspaces.mjs';
import {CONTEXT_FILES} from './transaction.mjs';
import {withLibraryLock} from './lock.mjs';

const hex=/^[0-9a-f]{64}$/;
const bucket=()=>({files:0,bytes:0});
function add(group,bytes){group.files++;group.bytes+=bytes;}
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
const signature=f=>{
  const st=fs.lstatSync(f,{bigint:true,throwIfNoEntry:false});
  if(st?.isSymbolicLink())throw Error('linked journal evidence: '+f);
  return st?stamp(st):null;
};
function fileTree(dir,visit,watch=()=>{}){
  if(!fs.existsSync(dir))return;
  watch(dir);
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    const f=path.join(dir,entry.name);
    if(entry.isSymbolicLink())throw Error('symbolic reference path requires inspection');
    if(entry.isDirectory())fileTree(f,visit,watch);
    else if(entry.isFile())visit(f);
  }
}

function inspect(root){
  const cfg=config(root),rt=runtimeDir(root),commitDir=path.join(rt,'commits'),pubDir=path.join(rt,'published');
  const totals={commits:bucket(),published:bucket(),shards:bucket(),other:bucket()};
  const reclaimable={commits:bucket(),published:bucket()};
  const problems=new Map(),publicationRefs=new Set(),planRefs=new Set(),targets=new Set(),seen=new Map(),dirs=new Map();
  const rollback=[];
  const candidates=[];
  const bundles=new Map(),plans=new Map(),eligible=new Set(),prefixes=new Map();
  const issue=k=>problems.set(k,(problems.get(k)??0)+1);
  function names(dir){
    const exists=fs.existsSync(dir),list=exists?fs.readdirSync(dir).sort():[];
    dirs.set(dir,exists?list.join('\n'):null);return list;
  }
  function read(file){
    const before=signature(file),raw=fs.readFileSync(file),after=signature(file);
    if(before!==after)issue('changed-while-reading');
    seen.set(file,after);return raw;
  }
  function watch(f){seen.set(f,signature(f));}
  function stable(){
    for(const [file,sign] of seen)if(signature(file)!==sign)throw Error('journal evidence changed: '+file);
    for(const [dir,list] of dirs){
      if((fs.existsSync(dir)?fs.readdirSync(dir).sort().join('\n'):null)!==list)throw Error('journal directory changed: '+dir);
    }
  }
  function refs(text,set){
    for(const m of text.matchAll(/[a-f0-9]{64}/g))if(targets.has(m[0]))set.add(m[0]);
  }
  function searchable(file){return /\.(?:json|jsonl|md|txt|log)$/i.test(file);}
  function scanJob(file){if(searchable(file))refs(read(file).toString('utf8'),publicationRefs);}
  function meta(dir,group,map){
    for(const name of names(dir)){
      const f=path.join(dir,name),s=fs.lstatSync(f);
      if(s.isDirectory()&&!s.isSymbolicLink()){
        fileTree(f,p=>add(dir===pubDir&&name==='shards'?totals.shards:totals.other,fs.statSync(p).size));continue;
      }
      if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1){issue('linked-or-unclassified-journal-entry');continue;}
      const id=name.replace(/\.json$/,'');
      if(!hex.test(id)||name!==id+'.json'){add(totals.other,s.size);issue('unclassified-journal-entry');continue;}
      targets.add(id);map.set(id,{file:f,bytes:s.size,mtime:s.mtimeMs});add(group,s.size);
    }
  }
  // Current materialized film must still contain the exact post-image and
  // the exact older prefix on a JSONL record boundary. Build each prefix
  // inventory once even when thousands of historical plans used that file.
  function filmPrefixes(p){
    if(!prefixes.has(p)){
      const file=inside(root,p),set=new Map();
      if(fs.existsSync(file)){
        const buf=read(file),running=createHash('sha256');set.set(hash(''),0);
        for(let offset=0,end;(end=buf.indexOf(10,offset))!==-1;offset=end+1){
          running.update(buf.subarray(offset,end+1));set.set(running.copy().digest('hex'),end+1);
        }
      }
      prefixes.set(p,set);
    }
    return prefixes.get(p);
  }
  function legacyFilm(p,id){
    if(!p||p.kind||p.schema!==1||p.status!=='DONE'||p.id!==id||!/^film-sync:[0-9a-f]{64}$/.test(p.key)||
      hash(p.key)!==id||!hex.test(p.inputHash??'')||!Array.isArray(p.changes)||!p.changes.length||
      new Set(p.changes.map(c=>c?.path)).size!==p.changes.length||!p.changes.every(c=>filmPath(c.path)))return false;
    const proof=path.join(rt,'oplog',id+'.json');
    if(!fs.existsSync(proof))return false;
    watch(proof);
    const receipt=validOp(root,id,{libraryId:cfg?.libraryId??null});
    if(!receipt||receipt.key!==p.key||receipt.inputHash!==p.inputHash||receipt.at!==p.at||
      !equal(receipt.effects,p.changes.map(({path,afterHash})=>({path,afterHash}))))return false;
    const before=Object.fromEntries(p.changes.map(c=>[c.path,c.beforeHash])),after=p.changes.map(c=>[c.path,c.afterHash]);
    if('film-sync:'+hash(json({before,after}))!==p.key||
      hash(json(after.slice().sort(([a],[b])=>a.localeCompare(b))))!==p.inputHash)return false;
    for(const c of p.changes){
      if(typeof c.after!=='string'||!(c.beforeHash===null||hex.test(c.beforeHash))||!hex.test(c.afterHash))return false;
      const bytes=Buffer.from(c.after,'base64'),prefix=filmPrefixes(c.path);
      if(bytes.toString('base64')!==c.after||hash(bytes)!==c.afterHash||!prefix.has(c.afterHash)||
        c.beforeHash!==null&&(!prefix.has(c.beforeHash)||prefix.get(c.beforeHash)>=bytes.length))return false;
    }
    return true;
  }
  function protectPrepared(p){
    refs(JSON.stringify([p.viewMeta,p.context,p.rules,p.view,p.effects]),planRefs);
    for(const c of p.changes??[]){
      if(typeof c.after==='string'&&!filmPath(c.path))refs(Buffer.from(c.after,'base64').toString('utf8'),planRefs);
    }
  }
  try{
    for(const rel of ['_状态/runtime-config.json','_状态/运行时/workspaces.json','_状态/运行时/commits',
      '_状态/运行时/published','_状态/运行时/oplog','_状态/运行时/current.json','_状态/运行时/state.json',
      '_状态/运行时/film-manifest-prefix.json',FILM_MANIFEST])watch(inside(root,rel));
    meta(commitDir,totals.commits,plans);meta(pubDir,totals.published,bundles);
    const manifest=inside(root,FILM_MANIFEST),marker=path.join(rt,'film-manifest-prefix.json');
    const film=fs.existsSync(manifest)?read(manifest):null;
    if(film?.length&&film.at(-1)!==10)issue('incomplete-current-film-manifest');
    if(fs.existsSync(marker)){read(marker);checkFilmPrefix(root,film);}
    const current=path.join(rt,'current.json');
    const currentId=fs.existsSync(current)?JSON.parse(read(current)).id:null;
    if(!bundles.has(currentId)&&(currentId||bundles.size))issue('unresolved-current-publication');
    if(currentId)publicationRefs.add(currentId);
    if(!cfg&&fs.existsSync(inside(root,'_状态/runtime-config.json')))issue('unresolved-library-identity');
    const owners=new Map(),contents=new Map();
    for(const [id,b] of bundles){
      const raw=read(b.file),v=JSON.parse(raw);
      if(hash(raw)!==id||v.schema!==1||!hex.test(v.commitId??'')||
        CONTEXT_FILES.some(p=>typeof v.files?.[p]!=='string')||!Array.isArray(v.rules)){
        issue('invalid-publication');continue;
      }
      b.owner=v.commitId;targets.add(b.owner);
      b.content=hash(json([v.files,v.rules,v.view??null]));
      if(!owners.has(b.owner))owners.set(b.owner,[]);
      owners.get(b.owner).push(id);
      if(!contents.has(b.content))contents.set(b.content,[]);
      contents.get(b.content).push(id);
    }
    for(const [id,record] of plans){
      const raw=read(record.file),p=JSON.parse(raw);
      const owned=owners.get(id)??[];
      if(p.status!=='DONE'){planRefs.add(id);protectPrepared(p);continue;}
      const film=legacyFilm(p,id);
      if(film){eligible.add(id);record.digest=hash(raw);}
      const at=Date.parse(p.at);
      if(p.schema!==1||p.id!==id||typeof p.key!=='string'||hash(p.key)!==id||!Number.isFinite(at)||owned.length!==1)continue;
      const bundle=owned[0];
      if(hash(json({schema:1,commitId:id,files:p.context,rules:p.rules,view:p.view??null,viewMeta:p.viewMeta??null}))!==bundle)continue;
      const b=bundles.get(bundle);
      b.completedAt=at;
      // A film publication may be reclaimed only with the same proof as its plan.
      b.removable=film||!p.key.startsWith('film-sync:');
    }
    // A retained fallback may have lost its large film plan on a previous
    // pass. Its immutable bundle and same-library DONE receipt still date it.
    for(const b of bundles.values())if(b.owner&&!plans.has(b.owner)){
      const proof=path.join(rt,'oplog',b.owner+'.json');
      watch(proof);
      const op=validOp(root,b.owner,{libraryId:cfg?.libraryId??null}),at=Date.parse(op?.at);
      if(Number.isFinite(at))b.completedAt=at;
      if(owners.get(b.owner).length===1&&op&&/^film-sync:[0-9a-f]{64}$/.test(op.key)&&op.effects.length&&
        new Set(op.effects.map(e=>e.path)).size===op.effects.length&&
        op.effects.every(e=>filmPath(e.path)&&filmPrefixes(e.path).has(e.afterHash))){
        const inputs=op.effects.map(e=>[e.path,e.afterHash]).sort(([a],[b])=>a.localeCompare(b));
        b.removable=op.inputHash===hash(json(inputs));
      }
    }
    const state=path.join(rt,'state.json');
    if(fs.existsSync(state)){
      const receipts=JSON.parse(read(state)).receipts??{};
      for(const [batch,receipt] of Object.entries(receipts)){
        planRefs.add(hash('batch:'+batch));
        refs(JSON.stringify(receipt),planRefs);
      }
    }
    // Real job evidence may name a published bundle or the commit ID that the
    // host presented for it. The slim operation receipt fulfils this second
    // lookup; the complete film plan is independent of the publication.
    for(const jobs of [path.join(rt,'jobs'),path.join(rt,'archive','jobs'),path.join(rt,'reconstruction','jobs')]){
      inside(root,path.relative(root,jobs).split(path.sep).join('/'));
      watch(jobs);fileTree(jobs,scanJob,watch);
    }
    for(const id of planRefs)publicationRefs.add(id);
    const history=[...bundles].filter(([id,b])=>id!==currentId&&b.completedAt!==undefined)
      .sort(([a,x],[b,y])=>y.completedAt-x.completedAt||y.mtime-x.mtime||a.localeCompare(b));
    function verifyFallback(id){
      const v=JSON.parse(read(bundles.get(id).file));
      validateView(v.view);
      const m=v.view?.shards;
      if(!m)return;
      if(m.setId!==hash(m.digests.join('\n')))throw Error('invalid fallback shard directory');
      for(const [index,digest] of m.digests.entries()){
        if(hash(read(path.join(pubDir,'shards',m.setId,index+'.json')))!==digest)throw Error('invalid fallback shard content');
      }
    }
    if(currentId&&bundles.has(currentId))verifyFallback(currentId);
    for(const [id] of history){
      verifyFallback(id);
      publicationRefs.add(id);rollback.push(id);
      if(rollback.length===3)break;
    }
    for(const ids of contents.values()){
      const preserved=ids.some(id=>{const b=bundles.get(id);return !b.removable||publicationRefs.has(id)||publicationRefs.has(b.owner);});
      // Keep an actual copy of every distinct historical payload, even if all
      // its owners are otherwise redundant old transactions.
      if(!preserved)publicationRefs.add(ids[0]);
    }
    stable();
    if(!problems.size){
      function candidate(kind,id,rec,digest){
        add(reclaimable[kind],rec.bytes);
        candidates.push({kind,id,digest,bytes:rec.bytes,stamp:seen.get(rec.file)});
      }
      // A publication is deleted first. A crash can leave extra film plans,
      // which can be independently reverified against the oplog and film.
      for(const [id,b] of bundles)if(b.removable&&!publicationRefs.has(id)&&!publicationRefs.has(b.owner))candidate('published',id,b,id);
      for(const id of eligible)if(!planRefs.has(id))candidate('commits',id,plans.get(id),plans.get(id).digest);
    }
  }catch(error){issue(error?.code??error?.message??'unresolved-evidence');}
  const sum=o=>Object.values(o).reduce((n,x)=>n+x.bytes,0);
  const report={libraryId:cfg?.libraryId??null,mode:'dry-run',totalBytes:sum(totals),totals,reclaimableBytes:sum(reclaimable),reclaimable,
    candidateSetHash:hash(json(candidates.map(({kind,id,digest,bytes})=>[kind,id,digest,bytes]))),
    verified:problems.size===0,rollbackBundles:rollback,issues:Object.fromEntries(problems)};
  return {report,candidates,stable};
}

function applyPreview(root,{report,candidates,stable},checkScope=()=>{}){
  const deleted={published:bucket(),commits:bucket()};
  const deletedIds={published:[],commits:[]};
  try{
    if(!report.verified)throw Error('unverified preview');
    withLibraryLock(root,()=>{
      checkScope();
      stable();
      for(const {kind,id,digest,bytes,stamp} of candidates){
        if(!['commits','published'].includes(kind)||!hex.test(id))throw Error('invalid journal deletion target');
        const f=inside(root,'_状态/运行时/'+kind+'/'+id+'.json');
        const stat=fs.lstatSync(f);
        if(!stat.isFile()||stat.nlink!==1||stat.size!==bytes||signature(f)!==stamp||
          hash(fs.readFileSync(f))!==digest||signature(f)!==stamp)throw Error('candidate changed: '+f);
        fs.unlinkSync(f);add(deleted[kind],bytes);deletedIds[kind].push(id);
      }
    });
  }catch(e){report.verified=false;report.issues.apply=e.message;}
  return {...report,mode:'apply',deleted,deletedIds,deletedBytes:deleted.published.bytes+deleted.commits.bytes};
}

export function compactJournal(root,{apply=false}={}){
  root=fs.realpathSync(root);
  const preview=inspect(root);
  return apply?applyPreview(root,preview):preview.report;
}

export function compactLibraries(root,{apply=false,expectedPreview}={}){
  root=fs.realpathSync(root);
  const main=config(root);
  const registry=readJson(inside(root,'_状态/运行时/qq-channels.json'),null);
  const scope=c=>c&&workspaceBindings(c).some(w=>w.sourceGate?.kind==='qq-channel'&&w.sourceGate.key?.startsWith('group:'))?'group':'main';
  const libraries=[{root,scope:scope(main)}];
  if(registry){
    if(!main?.libraryId||registry.ownerLibraryId!==main.libraryId||!Array.isArray(registry.libraries))throw Error('invalid channel library registry');
    const seen=new Set([main.libraryId]);
    for(const entry of registry.libraries){
      if(!entry.libraryId||seen.has(entry.libraryId)||typeof entry.root!=='string'||!path.isAbsolute(entry.root)||config(entry.root)?.libraryId!==entry.libraryId)throw Error('unverified channel library');
      seen.add(entry.libraryId);const c=config(entry.root);
      if(path.relative(fs.realpathSync(entry.root),path.resolve(entry.root)))throw Error('linked channel library root');
      libraries.push({scope:scope(c)==='group'?'group':'channel',root:entry.root});
    }
  }
  const previews=libraries.map(l=>inspect(l.root));
  if(expectedPreview!==undefined&&(!expectedPreview||expectedPreview.mode!=='dry-run'||!Array.isArray(expectedPreview.libraries)||
    expectedPreview.libraries.length!==previews.length||previews.some(({report},i)=>{
      const old=expectedPreview.libraries[i];
      return !old?.verified||old.libraryId!==report.libraryId||old.scope!==libraries[i].scope||old.candidateSetHash!==report.candidateSetHash;
    })))throw Error('candidate set differs from the supplied dry-run; no files removed');
  let canApply=apply&&previews.every(p=>p.report.verified);
  const results=libraries.map((l,i)=>{
    const preview=previews[i];
    const checkScope=()=>{
      if(!equal(registry,readJson(inside(root,'_状态/运行时/qq-channels.json'),null))||
        (config(l.root)?.libraryId??null)!==preview.report.libraryId)throw Error('library scope changed');
    };
    const result=canApply?applyPreview(l.root,preview,checkScope):preview.report;
    if(!result.verified)canApply=false;
    return {scope:l.scope,...result};
  });
  return {mode:apply?'apply':'dry-run',libraries:results,totalBytes:results.reduce((n,r)=>n+r.totalBytes,0),
    reclaimableBytes:results.reduce((n,r)=>n+r.reclaimableBytes,0),...(apply?{deletedBytes:results.reduce((n,r)=>n+(r.deletedBytes??0),0)}:{})};
}

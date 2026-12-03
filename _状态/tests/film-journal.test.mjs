import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {hash,json,readJson} from '../tools/runtime/storage.mjs';
import {recordOp} from '../tools/runtime/oplog.mjs';
import {commit,recover,CONTEXT_FILES} from '../tools/runtime/transaction.mjs';
import {FILM_MANIFEST as manifest} from '../tools/runtime/film-journal.mjs';
import {compactJournal} from '../tools/runtime/compact-journal.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {doctor} from '../tools/runtime/diagnostics.mjs';
import {defaultRelation} from '../tools/relation.mjs';

const fresh=()=>fs.mkdtempSync(path.join(os.tmpdir(),'film-journal-'));
const rt='_状态/运行时/';
const save=(root,p,data)=>{const f=path.join(root,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,data);return f;};
const read=(root,p)=>fs.readFileSync(path.join(root,p));
const get=(root,p)=>readJson(path.join(root,p));
const journal=id=>rt+'commits/'+id+'.json';
const cache='库/底片/events/session-12345678-1111-4111-8111-111111111111.jsonl';

test('large film index appends only the suffix; the context pointer and old prefix stay intact',()=>{
  const root=fresh(),before=Buffer.from('{"id":"synthetic-index-row"}\n'.repeat(80000));
  const tail=Buffer.from('{"id":"next"}\n'),pointer=Buffer.from(json({id:hash('publication')}));
  save(root,manifest,before);save(root,rt+'current.json',pointer);
  save(root,'_状态/适应层.md','unchanged');const input={key:'test-film-delta',changes:{[manifest]:Buffer.concat([before,tail]),[cache]:'{}\n','_状态/适应层.md':'unchanged'}};
  const id=commit(root,input),file=read(root,journal(id)),p=JSON.parse(file);
  assert.ok(file.length<3000);assert.equal(p.kind,'film-delta');assert.equal(p.context,undefined);
  assert.equal(p.changes[0].data,tail.toString('base64'));assert.equal(p.changes[0].beforeHash,hash(before));
  assert.deepEqual(read(root,rt+'current.json'),pointer);assert.equal(fs.existsSync(path.join(root,rt,'published')),false);
  assert.equal(commit(root,input),id);assert.deepEqual(read(root,manifest),Buffer.concat([before,tail]));
  assert.throws(()=>commit(root,{key:input.key,changes:{[manifest]:'different\n'}}),/different content/);
  const altered=Buffer.from(read(root,manifest));altered[8]^=1;save(root,manifest,altered);
  assert.throws(()=>commit(root,{key:'later-film',changes:{[manifest]:Buffer.concat([altered,tail])}}),/CONFLICT/);
  assert.deepEqual(read(root,manifest),altered);
});

test('interrupted exact partial tail resumes once; a different partial tail or prefix never overwrites files',()=>{
  for(const mode of ['interrupted','different tail','different prefix']){
    const root=fresh(),before='{"n":1}\n',tail='{"n":2}\n';save(root,manifest,before);
    const input={key:'resume-film',changes:{[cache]:'hello\n',[manifest]:before+tail}};
    assert.throws(()=>commit(root,{...input,fault:phase=>{if(phase==='prepared')throw Error('stop before writes');}}),/stop before/);
    const mid=mode==='interrupted'?before+tail.slice(0,4):mode==='different tail'?before+'BAD':before.replace('1','0')+tail.slice(0,4);
    save(root,manifest,mid);
    const rejected=[],ids=recover(root,{rejected});
    if(mode==='interrupted'){
      assert.deepEqual(ids,[hash(input.key)]);assert.equal(read(root,manifest).toString(),before+tail);
      assert.deepEqual(recover(root),[]);assert.equal(commit(root,input),ids[0]);
    }else{
      assert.equal(rejected[0].kind,'conflict');assert.deepEqual(ids,[]);assert.equal(read(root,manifest).toString(),mid);
      assert.equal(fs.existsSync(path.join(root,cache)),false);
    }
  }
});

function oldFilm(root,count=1,views={}){
  const files=Object.fromEntries(CONTEXT_FILES.map(p=>[p,'synthetic context'])),rules=[],view=null;
  const base={schema:1,commitId:hash('old-real-publication'),files,rules,view,viewMeta:{mode:'none',reason:'empty'}};
  const baseId=hash(json(base));save(root,rt+'published/'+baseId+'.json',json(base));
  const session=save(root,'sessions/record.jsonl','{}\n'),items=[];
  let parent=baseId,before=null,body='';
  for(let i=0;i<count;i++){
    body+=JSON.stringify({path:session,n:i})+'\n';
    const bytes=Buffer.from(body),afterHash=hash(bytes),after=[[manifest,afterHash]];
    const key='film-sync:'+hash(json({before:{[manifest]:before},after})),id=hash(key);
    const c={path:manifest,beforeHash:before,afterHash,after:bytes.toString('base64')};
    const p={schema:1,key,id,inputHash:hash(json(after)),status:'DONE',at:new Date(Date.UTC(2026,11,1,0,i)).toISOString(),
      changes:[c],context:files,rules,view:views[i]??view,viewMeta:views[i]?{mode:'explicit'}:{...base.viewMeta,parent}};
    save(root,journal(id),json(p));recordOp(root,p);
    const b={schema:1,commitId:id,files,rules,view:p.view,viewMeta:p.viewMeta},bid=hash(json(b)),bundle=rt+'published/'+bid+'.json';
    save(root,bundle,json(b));items.push({id,bid,baseId,bundle,p,session});before=afterHash;parent=bid;
  }
  save(root,manifest,body);save(root,rt+'current.json',json({id:parent}));
  return {...items[0],items};
}

test('parent provenance does not pin old film plans; keep current, the last three releases and exact job references',()=>{
  const root=fresh(),{items,baseId}=oldFilm(root,7);
  const result=compactJournal(root),pubBytes=xs=>xs.reduce((sum,a)=>sum+read(root,a.bundle).length,0);
  const planBytes=items.reduce((sum,a)=>sum+read(root,journal(a.id)).length,0);
  assert.equal(result.verified,true);
  assert.deepEqual(result.rollbackBundles,items.slice(3,6).reverse().map(x=>x.bid));
  assert.deepEqual(result.reclaimable,{commits:{files:7,bytes:planBytes},published:{files:3,bytes:pubBytes(items.slice(0,3))}});
  assert.equal(result.totalBytes,read(root,rt+'published/'+baseId+'.json').length+pubBytes(items)+planBytes);
  save(root,rt+'jobs/pending/evidence.json',json({views:[{commitId:items[0].id}]}));
  save(root,rt+'archive/jobs/old/evidence.json',json({published:items[1].bid}));
  save(root,rt+'context-assemblies/old.json',json({publication:{id:items[2].bid}}));
  const active=compactJournal(root);
  assert.deepEqual(active.reclaimable,{commits:{files:7,bytes:planBytes},published:{files:1,bytes:pubBytes([items[2]])}});
  save(root,rt+'state.json',json({receipts:{batch:{commitId:items[2].id}}}));
  const linked=compactJournal(root);
  assert.deepEqual(linked.reclaimable,{commits:{files:6,bytes:planBytes-read(root,journal(items[2].id)).length},published:{files:0,bytes:0}});
  assert.deepEqual(compactJournal(root,{apply:true}).deleted,linked.reclaimable);
  assert.equal(compactJournal(root).reclaimableBytes,0);
});

test('unmatched receipts, absent source post-images and interrupted legacy transactions are retained',()=>{
  for(const reason of ['receipt','post-image','prepared']){
    const root=fresh(),a=oldFilm(root);
    if(reason==='receipt')fs.unlinkSync(path.join(root,rt+'oplog/'+a.id+'.json'));
    if(reason==='post-image')save(root,manifest,'{"different":true}\n');
    if(reason==='prepared')save(root,journal(a.id),json({...a.p,status:'PREPARED'}));
    assert.equal(compactJournal(root).reclaimableBytes,0);
  }
});

test('a mismatched current film checkpoint or partial manifest with an otherwise valid old prefix blocks preview',()=>{
  const root=fresh();oldFilm(root,6);
  const source=read(root,manifest);
  fs.appendFileSync(path.join(root,manifest),'partial');
  assert.equal(compactJournal(root).verified,false);
  save(root,manifest,source);save(root,rt+'film-manifest-prefix.json',json({schema:1,bytes:source.length,hash:hash('damaged')}));
  const result=compactJournal(root);assert.equal(result.verified,false);assert.equal(result.reclaimableBytes,0);
});

test('current and historical rollback slots verify their materialized shard bytes',()=>{
  for(const withShards of [3,5]){
    const root=fresh(),digest=hash('[]\n'),setId=hash(digest),shards={schema:1,count:1,setId,digests:[digest]};
    oldFilm(root,6,{[withShards]:{schema:1,items:[],about:[],shards}});
    const bad=compactJournal(root);assert.equal(bad.verified,false);assert.equal(bad.reclaimableBytes,0);
    save(root,rt+'published/shards/'+setId+'/0.json','[]\n');
    assert.equal(compactJournal(root).verified,true);
  }
});

test('PREPARED dependencies retain their exact publication and referenced plan, but not its ancestors',()=>{
  const root=fresh(),{items}=oldFilm(root,7),blocked=items[2];
  save(root,journal(hash('outstanding')),json({schema:1,id:hash('outstanding'),key:'outstanding',status:'PREPARED',
    viewMeta:{parent:blocked.bid},effects:[{operationId:blocked.id}],changes:[]}));
  const r=compactJournal(root);assert.equal(r.verified,true);
  assert.equal(r.reclaimable.commits.files,6);assert.equal(r.reclaimable.published.files,2);
});

test('compact-journal CLI deletes only the previewed files on explicit apply; retry is empty and fallbacks survive',()=>{
  const root=fresh();
  save(root,'_状态/关系.json',json(defaultRelation()));save(root,'_状态/适应层.md','synthetic');
  const ledger='库/②模糊/条目.jsonl';save(root,ledger,'');save(root,CONTEXT_FILES[0],'synthetic');
  initialize(root,{personaPresets:['synthetic'],sessionsRoot:path.join(root,'sessions')});
  const a=oldFilm(root,7),before=compactJournal(root);
  const protectedFiles=[manifest,ledger,rt+'current.json',...before.rollbackBundles.map(id=>rt+'published/'+id+'.json'),
    a.items.at(-1).bundle,...a.items.map(x=>rt+'oplog/'+x.id+'.json')];
  const original=protectedFiles.map(p=>read(root,p));
  fs.cpSync(fileURLToPath(new URL('../tools/',import.meta.url)),path.join(root,'_状态/tools'),{recursive:true});
  const cli=path.join(root,'_状态/tools/persona-runtime.mjs');
  for(const args of [[],['--dry-run'],['--apply','--dry-run'],['--unknown']]){
    const s=spawnSync(process.execPath,[cli,'compact-journal',...args],{encoding:'utf8'});
    assert.equal(s.status,args[0]==='--apply'||args[0]==='--unknown'?1:0,s.stderr);
    if(!s.status)assert.equal(JSON.parse(s.stdout).libraries[0].candidateSetHash,before.candidateSetHash);
    assert.equal(fs.existsSync(path.join(root,journal(a.id))),true);
  }
  const expected={mode:'dry-run',libraries:[{...before,scope:'main'}]},previewFile=save(root,'approved.json',json(expected));
  save(root,'stale.json',json({...expected,libraries:[{...expected.libraries[0],candidateSetHash:hash('stale')}]}));
  const stale=spawnSync(process.execPath,[cli,'compact-journal','--apply','--preview',path.join(root,'stale.json')],{encoding:'utf8'});
  assert.equal(stale.status,1);assert.match(stale.stderr,/candidate set differs/);assert.ok(fs.existsSync(path.join(root,journal(a.id))));
  const s=spawnSync(process.execPath,[cli,'compact-journal','--apply','--preview',previewFile],{encoding:'utf8'});assert.equal(s.status,0,s.stderr);
  const result=JSON.parse(s.stdout).libraries[0];
  assert.deepEqual(result.deleted,before.reclaimable);assert.equal(result.deletedBytes,before.reclaimableBytes);
  assert.ok(result.deleted.commits.files>0&&result.deleted.published.files>0);
  assert.deepEqual(protectedFiles.map(p=>read(root,p)),original);
  const again=compactJournal(root,{apply:true});assert.equal(again.verified,true);assert.equal(again.deletedBytes,0);
  assert.deepEqual(again.rollbackBundles,before.rollbackBundles);
  assert.equal(doctor(root,{deep:true}).counts.error,0);
});

test('interrupted apply reports exactly the removed subset; retry verifies the remainder',()=>{
  const root=fresh();oldFilm(root,7);
  const before=compactJournal(root),unlink=fs.unlinkSync;let count=0,partial;
  try{
    fs.unlinkSync=f=>{
      if(path.dirname(f)===path.join(root,rt,'published')&&++count===2)throw Error('synthetic interruption');
      return unlink(f);
    };
    partial=compactJournal(root,{apply:true});
  }finally{fs.unlinkSync=unlink;}
  assert.equal(partial.verified,false);assert.equal(partial.deleted.published.files,1);
  const resumed=compactJournal(root,{apply:true});assert.equal(resumed.verified,true);
  assert.equal(resumed.deletedBytes+partial.deletedBytes,before.reclaimableBytes);
  assert.deepEqual(compactJournal(root).rollbackBundles,before.rollbackBundles);
});

test('linked targets block the entire apply before any deletion',()=>{
  const root=fresh(),{items}=oldFilm(root,7),file=path.join(root,journal(items[2].id));
  fs.linkSync(file,path.join(root,'preserved-hardlink.json'));
  const r=compactJournal(root,{apply:true});assert.equal(r.verified,false);
  assert.equal(r.deletedBytes,0);assert.ok(items.every(i=>fs.existsSync(path.join(root,journal(i.id)))));
});

test('a new job reference between preview and lock acquisition invalidates the whole set',()=>{
  const root=fresh(),{items}=oldFilm(root,7),exists=fs.existsSync;let injected=false,result;
  try{
    fs.existsSync=f=>{
      const found=exists(f);
      if(!injected&&found&&path.basename(f)==='ready'&&path.basename(path.dirname(f)).startsWith('persona-mutex-')){
        injected=true;save(root,rt+'jobs/new/evidence.json',json({bundle:items[0].bid}));
      }
      return found;
    };
    result=compactJournal(root,{apply:true});
  }finally{fs.existsSync=exists;}
  assert.ok(injected);assert.equal(result.verified,false);assert.equal(result.deletedBytes,0);
  assert.match(result.issues.apply,/journal evidence changed/);
});

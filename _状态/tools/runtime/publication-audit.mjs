// Read-only attribution from immutable bundles and existing commit evidence.
// Identical persona text is not proof of a no-op transaction or a publish loop.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {hash,inside} from './storage.mjs';
import {CONTEXT_FILES,writable} from './transaction.mjs';
import {validateView,validateShards} from './view.mjs';

const HEX=/^[a-f0-9]{64}$/;
const FILM='库/底片/会话清单.jsonl';
const filmCache=p=>/^库\/底片\/events\/session-[a-f0-9-]+\.jsonl$/.test(p);
const canonical=v=>v===undefined?'null':JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const equal=(a,b)=>canonical(a)===canonical(b);
const nullableHash=v=>v===null||HEX.test(v??'');
const bad=m=>{throw Error(m);};

// The manifest plan contains its full post-image. Its beforeHash pins the exact
// old prefix, so no mutable live manifest or raw chat needs to be read.
function filmDelta(change){
  if(!change)return {kind:'cache-only',counts:{},rows:0};
  if(change.after===null)bad('film manifest was deleted');
  const raw=Buffer.from(change.after,'base64');
  if(raw.length&&raw.at(-1)!==10)bad('film post-image has an incomplete line');
  const prior=new Map(),counts={},digest=createHash('sha256');
  let cutoff=change.beforeHash===null||change.beforeHash===hash(Buffer.alloc(0)),offset=0,rows=0,lines=0;
  while(offset<raw.length){
    if(++lines>100000)bad('film attribution row bound exceeded');
    const end=raw.indexOf(10,offset),line=raw.subarray(offset,end+1);offset=end+1;
    const text=line.toString('utf8').trim();let row;
    if(text){try{row=JSON.parse(text);}catch{bad('film post-image contains invalid JSON');}if(typeof row?.id!=='string')bad('film row has no identity');}
    if(!cutoff){
      if(row)prior.set(row.id,row);digest.update(line);
      if(digest.copy().digest('hex')===change.beforeHash)cutoff=true;
      continue;
    }
    if(!row)continue;
    const old=prior.get(row.id);let kind;
    if(!HEX.test(row.prefixHash??'')||!Number.isSafeInteger(row.eventCount)||row.eventCount<0)kind='legacy-unresolved';
    else if(!old)kind='first-capture';
    else if(!HEX.test(old.prefixHash??'')||!Number.isSafeInteger(old.eventCount)||old.eventCount<0)kind='legacy-unresolved';
    else if(row.eventCount!==old.eventCount||row.prefixHash!==old.prefixHash)kind='recorded-source-change';
    else{
      const omit=r=>Object.fromEntries(Object.entries(r).filter(([k])=>k!=='ingestedAt'));
      const metadata=new Set(['ingestedAt','bytes','frames','srcBytes','srcMtimeMs','mtime']);
      const stable=r=>Object.fromEntries(Object.entries(r).filter(([k])=>!metadata.has(k)));
      kind=equal(omit(old),omit(row))?'duplicate-record-candidate':equal(stable(old),stable(row))?'file-metadata-only':'record-metadata-unresolved';
    }
    counts[kind]=(counts[kind]??0)+1;rows++;prior.set(row.id,row);
  }
  if(!cutoff)bad('film beforeHash is not a prefix of the frozen post-image');
  const kinds=Object.keys(counts);return {kind:kinds.length===1?kinds[0]:kinds.length?'mixed':'no-appended-rows',rows,counts};
}

export function publicationReport(root,{bundleId,limit=8}={}){
  limit=Number(limit);if(!Number.isInteger(limit)||limit<1||limit>20)bad('publication limit must be 1-20');
  if(bundleId!==undefined&&!HEX.test(bundleId))bad('publication requires a full bundle hash');
  const watched=new Map(),cache=new Map(),entries=[],issues=[];let consumed=0;
  const signature=s=>[s.size,s.mtimeMs,s.ctimeMs,s.ino].join(':');
  function read(rel,{optional=false,max=32*1024*1024}={}){
    if(cache.has(rel))return cache.get(rel);
    const file=inside(root,rel);let st;
    try{st=fs.statSync(file);}catch(e){if(optional&&e.code==='ENOENT'){watched.set(file,null);cache.set(rel,null);return null;}throw e;}
    if(!st.isFile()||st.size>max||consumed+st.size>128*1024*1024)bad('publication audit read bound exceeded: '+rel);
    const raw=fs.readFileSync(file),after=fs.statSync(file);consumed+=raw.length;
    if(raw.length>max||consumed>128*1024*1024||signature(st)!==signature(after))bad('publication evidence changed during read: '+rel);
    watched.set(file,signature(after));let parsed;try{parsed=JSON.parse(raw.toString('utf8'));}catch{bad('invalid JSON evidence: '+rel);}
    const value={raw,value:parsed};cache.set(rel,value);return value;
  }
  function bundle(id){
    if(!HEX.test(id??''))bad('invalid linked publication hash');
    const {raw,value:b}=read('_状态/运行时/published/'+id+'.json');
    if(hash(raw)!==id)bad('publication bundle hash mismatch: '+id);
    if(b.schema!==1||!HEX.test(b.commitId??'')||!b.files||CONTEXT_FILES.some(p=>typeof b.files[p]!=='string')||!Array.isArray(b.rules))bad('invalid publication envelope: '+id);
    if(b.view!=null){validateView(b.view);validateShards(b.view.shards);}
    if(b.viewMeta!=null){
      const m=b.viewMeta;if(!['explicit','inherit','rebuild','none'].includes(m.mode))bad('invalid publication view mode');
      if(m.mode==='none'?(b.view!==null||typeof m.reason!=='string'||!m.reason.trim()):!b.view)bad('invalid publication view contract');
    }
    return b;
  }
  const libraryId=read('_状态/runtime-config.json',{optional:true,max:2*1024*1024})?.value?.libraryId??null;
  function evidence(b){
    const id=b.commitId,record=read('_状态/运行时/oplog/'+id+'.json',{optional:true,max:2*1024*1024})?.value;
    if(record){
      if(record.schema!==1||record.id!==id||record.commitId!==id||typeof record.key!=='string'||hash(record.key)!==id||!HEX.test(record.inputHash??'')||record.status!=='DONE'||(record.libraryId??null)!==libraryId||!Array.isArray(record.effects)||record.changed!==record.effects.length||record.effects.some(e=>!e||!writable(e.path)||!nullableHash(e.afterHash)))bad('invalid operation receipt: '+id);
      if(new Set(record.effects.map(e=>e.path)).size!==record.effects.length)bad('duplicate receipt effect: '+id);
    }
    const plan=read('_状态/运行时/commits/'+id+'.json',{optional:true,max:64*1024*1024})?.value;
    if(!plan){return record?{level:'receipt-only',family:record.key.split(':')[0],at:record.at,effects:record.effects,film:null}:{level:'missing',family:null,at:null,effects:null,film:null};}
    if(plan.schema!==1||plan.id!==id||typeof plan.key!=='string'||hash(plan.key)!==id||!HEX.test(plan.inputHash??'')||!Array.isArray(plan.changes))bad('invalid commit identity: '+id);
    if(plan.status!=='DONE')return {level:'unfinished',family:plan.key.split(':')[0],at:plan.at,effects:null,film:null};
    if(!equal(plan.context,b.files)||!equal(plan.rules,b.rules)||!equal(plan.view??null,b.view??null)||!equal(plan.viewMeta??null,b.viewMeta??null))bad('commit and publication payload disagree: '+id);
    const seen=new Set();
    for(const c of plan.changes){
      if(!c||!writable(c.path)||seen.has(c.path)||!nullableHash(c.beforeHash)||!nullableHash(c.afterHash)||(c.after!==null&&typeof c.after!=='string'))bad('invalid commit effects: '+id);
      seen.add(c.path);const bytes=c.after===null?null:Buffer.from(c.after,'base64');
      if((bytes===null?null:hash(bytes))!==c.afterHash||(bytes!==null&&bytes.toString('base64')!==c.after))bad('commit post-image hash mismatch: '+id);
    }
    const effects=plan.changes.map(c=>({path:c.path,beforeHash:c.beforeHash,afterHash:c.afterHash}));
    if(record&&(record.inputHash!==plan.inputHash||!equal(record.effects,effects.map(({path,afterHash})=>({path,afterHash})))))bad('commit and operation receipt disagree: '+id);
    const filmOnly=effects.length>0&&effects.every(e=>e.path===FILM||filmCache(e.path));
    return {level:'complete-plan',family:plan.key.split(':')[0],at:plan.at,effects,
      film:filmOnly?filmDelta(plan.changes.find(c=>c.path===FILM)):null};
  }
  let pointer=null,start=bundleId,nextBundleId=null,stopReason='no-publication';
  if(!start){pointer=read('_状态/运行时/current.json',{optional:true,max:4096})?.value;start=pointer?.id;if(start&&!HEX.test(start))bad('invalid current publication pointer');}
  let id=start;const visited=new Set();
  while(id&&entries.length<limit){
    if(visited.has(id)){issues.push({id,error:'publication parent cycle'});stopReason='invalid-evidence';break;}visited.add(id);
    try{
      const b=bundle(id),parentId=b.viewMeta?.parent??null,parent=parentId?bundle(parentId):null;
      if(parent&&(!['inherit','none'].includes(b.viewMeta?.mode)||!equal(b.view??null,parent.view??null)))bad('declared inherited view differs from verified parent');
      const comparison=parent?{parentId,filesEqual:equal(b.files,parent.files),rulesEqual:equal(b.rules,parent.rules),viewEqual:equal(b.view??null,parent.view??null)}:null;
      const tx=evidence(b),same=comparison&&comparison.filesEqual&&comparison.rulesEqual&&comparison.viewEqual;
      let kind='comparison-unavailable';
      if(['missing','unfinished'].includes(tx.level))kind='transaction-unresolved';
      else if(comparison&&!same)kind='context-or-view-change';
      else if(same)kind=tx.effects.length?'same-context-with-effects':'no-effect-publication-candidate';
      entries.push({id,commitId:b.commitId,kind,comparison,transaction:tx,
        note:kind==='no-effect-publication-candidate'?'正文/规则/视图相同且无文件效果；这是重复发布候选，单条记录不能证明循环。':kind==='transaction-unresolved'?'事务证据不足，无法判断这次发布是否有独立文件效果。':same?'人格内容相同，但有独立事务效果；不能按 parent 变化认定空转。':!comparison?'此代没有父链接，未比较上一代；不猜测历史相邻顺序。':null});
      id=parentId;stopReason=id?'limit':'no-parent-link';nextBundleId=id;
    }catch(e){issues.push({id,error:e.message});stopReason='invalid-or-unavailable-evidence';nextBundleId=id;break;}
  }
  const changed=[];
  for(const [file,signatureBefore] of watched){try{const st=fs.statSync(file);if(signatureBefore===null||signature(st)!==signatureBefore)changed.push(file);}catch(e){if(e.code!=='ENOENT'||signatureBefore!==null)changed.push(file);}}
  const counts={};for(const e of entries)counts[e.kind]=(counts[e.kind]??0)+1;
  const incomplete=entries.some(e=>e.transaction.level!=='complete-plan'||Object.keys(e.transaction.film?.counts??{}).some(k=>k.endsWith('-unresolved')));
  const status=changed.length?'pending':issues.length?'warning':incomplete||!entries.length?'pending':'attributed';
  return {schema:1,mode:'read-only',libraryId,startBundleId:start??null,limit,entries,counts,issues,
    status,snapshot:changed.length?'changed':'stable',changedFiles:changed,stopReason,nextBundleId,
    scope:'Only the selected bundle and its verified parent links; not the complete publication timeline.',
    conclusion:changed.length?'读取期间证据变化，不能给出稳定判断。':issues.length?'证据缺失、损坏或超出读取上限；不能认定正常或空转。':!entries.length?'尚无发布可核查。':incomplete?'部分事务仅有瘦收据或证据不足，详细原因待核实；不能认定空转。':'已区分人格视图变化与事务效果；未据此证明存在自动循环。'};
}

export function renderPublicationReport(r){
  const labels={'comparison-unavailable':'无父代对照','transaction-unresolved':'事务凭据待核实','context-or-view-change':'人格内容/视图变化','same-context-with-effects':'人格内容相同，但有事务效果','no-effect-publication-candidate':'无文件效果的重复发布候选'};
  return ['发布原因核查（只读）',r.conclusion,'范围：仅沿已验证的父链接，不是完整发布频率统计。',...r.entries.map(e=>
    e.id+'\n  '+labels[e.kind]+'；提交 '+e.commitId+'；类型 '+(e.transaction.family??'未知')+'；证据 '+e.transaction.level+'；文件效果 '+(e.transaction.effects?.length??'未知')+
    (e.transaction.film?'；底片变化 '+e.transaction.film.kind:'')+(e.note?'\n  '+e.note:'')),
    ...r.issues.map(i=>'证据问题 '+i.id+': '+i.error),r.nextBundleId?'续查 --bundle '+r.nextBundleId:'已到无父链接的一代。'].join('\n');
}

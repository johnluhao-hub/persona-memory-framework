import fs from 'node:fs';
import path from 'node:path';
import {config,hash,json,readJson,atomic,runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {rebindQQBatch,verifyBatch} from './source.mjs';

const same=(a,b)=>json(a)===json(b);
export function queuedEvidence(dir,{read=readJson}={}){
  const original=read(path.join(dir,'evidence.json'),null),revision=read(path.join(dir,'evidence-revision.json'),null);
  if(!revision)return original;
  if(!original||revision.originalHash!==hash(json(original))||revision.revision!==hash(json(revision.batch))||revision.batch.id!==original.id)throw Error('invalid evidence revision binding');
  return revision.batch;
}
export function queuedStatus(dir,{read=readJson}={}){
  const s=read(path.join(dir,'status.json'),null),revision=read(path.join(dir,'evidence-revision.json'),null);
  // The revision file is the commit point. A crash before status reset cannot
  // revive an old accepted draft, lease, revision feedback or exhausted count.
  if(revision&&s?.evidenceRevision!==revision.revision)return {state:'PENDING',attempts:0,nextAt:0,error:null,revision:null,forceGenerate:true,evidenceRevision:revision.revision};
  return s??{state:'PENDING',attempts:0,nextAt:0,recovered:true};
}
export function validateSupplement(state,batch){
  const r=batch.repair;if(!r)return false;
  const base=state.receipts[r.baseId];
  if(r.kind!=='qq-owner-supplement'||!base||hash(json(base))!==r.baseReceiptHash||base.sessionId!==batch.sessionId||base.fromSeq!==batch.fromSeq||base.throughSeq!==batch.throughSeq||base.prefixHash!==batch.prefixHash)throw Error('supplement base receipt mismatch');
  if(!Array.isArray(r.addedUserSeqs)||!r.addedUserSeqs.length||new Set(r.addedUserSeqs).size!==r.addedUserSeqs.length||r.addedUserSeqs.some(n=>!Number.isSafeInteger(n)||n<batch.fromSeq||n>batch.throughSeq))throw Error('invalid supplement message subset');
  if((state.cursors[batch.sessionId]?.throughSeq??-1)<batch.throughSeq)throw Error('supplement cursor precedes committed base');
  for(const [id,receipt]of Object.entries(state.receipts))if(id!==batch.id&&receipt.repair?.baseId===r.baseId&&receipt.repair.addedUserSeqs.some(n=>r.addedUserSeqs.includes(n)))throw Error('supplement overlaps an already reviewed message');
  return true;
}
export function supplementReady(state,batch){try{return validateSupplement(state,batch);}catch{return false;}}

function plan(root){
  const c=config(root);if(!c)throw Error('runtime disabled');
  const base=path.join(runtimeDir(root),'jobs'),state=readJson(path.join(runtimeDir(root),'state.json')),plans=[];
  const ids=fs.readdirSync(base).filter(n=>/^ev-[a-f0-9]{64}$/.test(n));
  const all=ids.map(id=>({id,dir:path.join(base,id),batch:queuedEvidence(path.join(base,id)),status:queuedStatus(path.join(base,id))}));
  for(const j of all){
    const old=j.batch;if(old?.transport?.kind!=='qq-owner-private'||old.repair)continue;
    const receipt=state.receipts[old.id],fresh=rebindQQBatch(old,c);
    // No guessed splitting of legacy newline-aggregated rows. A changed row
    // (including a newly admitted message sharing its seq) needs explicit review.
    if(!old.messages.every(m=>fresh.messages.some(n=>same(m,n))))throw Error('legacy QQ row changed or merged; manual message-level reconciliation required: '+old.id);
    if(!receipt){
      if(old.transport.bindings&&same(old,fresh))continue;
      if(j.status.state==='RUNNING'&&j.status.nextAt>Date.now())throw Error('active QQ maintenance lease; wait before repair');
      plans.push({kind:'revision',id:old.id,expectedBatchHash:hash(json(old)),batch:fresh});continue;
    }
    const reviewed=new Set(old.messages.filter(m=>m.role==='user').map(m=>m.seq));
    for(const other of all)if(other.batch?.repair?.baseId===old.id){
      validateSupplement(state,other.batch);
      for(const m of other.batch.messages.filter(m=>m.role==='user')){
        if(!fresh.messages.some(n=>same(n,m)))throw Error('previous supplement row changed; manual reconciliation required');
        reviewed.add(m.seq);
      }
    }
    const addedUserSeqs=fresh.messages.filter(m=>m.role==='user'&&!reviewed.has(m.seq)).map(m=>m.seq);
    if(!addedUserSeqs.length)continue;
    const repair={kind:'qq-owner-supplement',baseId:old.id,baseReceiptHash:hash(json(receipt)),baseEvidenceHash:hash(json(old)),addedUserSeqs};
    const messages=fresh.messages.filter(m=>m.role!=='user'||addedUserSeqs.includes(m.seq));
    const id='ev-'+hash(json({repair,messages,bindings:fresh.transport.bindings}));
    const batch={...fresh,id,repair,messages,humanCount:addedUserSeqs.length};
    validateSupplement(state,batch);plans.push({kind:'supplement',id,batch});
  }
  return plans;
}
export function repairQQEvidence(root,{apply=false,reason,author}={}){
  return withLibraryLock(root,()=>{
    const plans=plan(root),summary=plans.map(p=>({kind:p.kind,id:p.id,baseId:p.batch.repair?.baseId??null,range:[p.batch.fromSeq,p.batch.throughSeq],humanCount:p.batch.humanCount}));
    if(!apply)return {apply:false,plans:summary};
    if(!reason?.trim()||!author?.trim())throw Error('explicit repair reason and author required');
    const record={at:new Date().toISOString(),author,reason,plans:summary};
    for(const p of plans){
      verifyBatch(p.batch,config(root));
      const dir=path.join(runtimeDir(root),'jobs',p.id);
      if(p.kind==='revision'){
        if(hash(json(queuedEvidence(dir)))!==p.expectedBatchHash)throw Error('QQ evidence changed during repair');
        const original=readJson(path.join(dir,'evidence.json')),revision=hash(json(p.batch));
        const archive=path.join(dir,'evidence-revisions',revision);
        atomic(path.join(archive,'before.json'),json({record,batch:queuedEvidence(dir),status:queuedStatus(dir),artifacts:Object.fromEntries(['accepted.json','draft.json','review.json'].map(n=>[n,readJson(path.join(dir,n),null)]))}));
        atomic(path.join(dir,'evidence-revision.json'),json({schema:1,originalHash:hash(json(original)),revision,batch:p.batch,record}));
        atomic(path.join(dir,'status.json'),json(queuedStatus(dir)));
      }else{
        if(fs.existsSync(path.join(dir,'evidence.json')))throw Error('supplement identity already exists');
        atomic(path.join(dir,'evidence.json'),json(p.batch));
        atomic(path.join(dir,'status.json'),json({state:'PENDING',attempts:0,nextAt:0,forceGenerate:true}));
      }
    }
    atomic(path.join(runtimeDir(root),'qq-evidence-repairs',hash(json(record))+'.json'),json(record));
    if(plans.length)atomic(path.join(runtimeDir(root),'wake.json'),json({at:record.at,reason:'qq-evidence-repair'}));
    return {apply:true,plans:summary};
  });
}

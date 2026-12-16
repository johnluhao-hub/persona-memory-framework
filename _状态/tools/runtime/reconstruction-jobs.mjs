import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {config,hash,json,atomic,readJson,readBytes,digest,inside,runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {commit,recover,storedTraits} from './transaction.mjs';
import {REPRESENTATIONS,POLICY,policyHash,emptyRepresentations,validateRepresentations,planReconstruction,semanticHash,dayKey,chars,validateCandidate,validateReview,decodeCandidate,decodeReview,decodeEvidenceReview,reconstructionInput,reconstructionGenerationInput,reviewInput,REVIEW_PROTOCOL,CANDIDATE_CONTRACT_HASH,makeRepresentation,generationInterruptionProof,GENERATE_SYSTEM,REVIEW_SYSTEM} from './reconstruction.mjs';

import {readProofState,saveProofState,essentialWork,essentialRequest,evidenceInput,pendingReviewRepair,offerReviewRepair,consumeReviewRepair} from './reconstruction-proof-state.mjs';
import {EVIDENCE_REVIEW_SYSTEM,reviewPartCount} from './reconstruction-proof.mjs';
import {invokePartitionedReview} from './reconstruction-proof-review.mjs';
import {verbatimBudget,pinnedAnchorView} from './reconstruction.mjs';
import {reviewWork,reviewFailureKind} from './review-checkpoints.mjs';
import {composeView} from './domain.mjs';
import {isOwnerLibrary} from './workspaces.mjs';
import {groupProjection} from './qq-channel.mjs';
import {renderView} from './view.mjs';

const ENTRY='库/②模糊/条目.jsonl';
// A stricter admission ceiling preserves the historical policy/store hashes.
// Never mix candidates in a model request; the default semantic policy stays immutable; the operational limit is separate.
const REVIEW_BATCH_LIMIT=1;
import {anchoredEntry,anchorVariants} from './fuzzy-anchors.mjs';
const base=root=>path.join(runtimeDir(root),'reconstruction');
const jobDir=(root,id)=>{if(!/^[a-f0-9]{64}$/.test(id))throw Error('invalid reconstruction job id');return path.join(base(root),'jobs',id);};
const entries=root=>(readBytes(inside(root,ENTRY))?.toString('utf8')??'').split(/\r?\n/).filter(Boolean).map(JSON.parse);
const wake=(root,reason)=>atomic(path.join(runtimeDir(root),'wake.json'),json({at:new Date().toISOString(),kind:'reconstruction',reason}));
export function reconstructionStore(root){
  const db=readJson(inside(root,REPRESENTATIONS),null);if(!db)return null;
  validateRepresentations(db);const c=config(root);if(!c||db.libraryId!==c.libraryId)throw Error('reconstruction library mismatch');return db;
}

export function reconstructionDailyLimit(root){
 const record=readJson(path.join(base(root),'budget-policy.json'),null);if(record===null)return POLICY.dailyCalls;
 const cfg=config(root);if(record.schema!==1||record.libraryId!==cfg?.libraryId||!Number.isSafeInteger(record.dailyCalls)||record.dailyCalls<1||record.dailyCalls>32||!Array.isArray(record.history)||!record.history.length||record.history.at(-1).dailyCalls!==record.dailyCalls)throw Error('invalid reconstruction daily budget policy');
 return record.dailyCalls;
}
export function setReconstructionBudget(root,dailyCalls,{author,reason}={}){
 if(!Number.isSafeInteger(dailyCalls)||dailyCalls<1||dailyCalls>32||typeof author!=='string'||!author.trim()||typeof reason!=='string'||!reason.trim())throw Error('daily budget requires integer 1-32, author and reason');
 return withLibraryLock(root,()=>{const cfg=config(root);if(!cfg)throw Error('runtime not initialized');const previous=reconstructionDailyLimit(root),file=path.join(base(root),'budget-policy.json'),old=readJson(file,null);
  if(previous===dailyCalls)return {dailyCalls,unchanged:true};
  const control={at:new Date().toISOString(),author,reason,previous,dailyCalls};atomic(file,json({schema:1,libraryId:cfg.libraryId,dailyCalls,history:[...(old?.history??[]),control]}));
  return {dailyCalls,previous,used:readJson(path.join(base(root),'budget.json'),null),automatic:reconstructionStore(root)?.automatic??false,control};
 });
}
export function setReconstruction(root,{enabled,author,reason,timezone,personaFile,automatic}={}){
  if(typeof enabled!=='boolean'||!author||!reason)throw Error('enabled, author and reason required');
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    const old=reconstructionStore(root),db=structuredClone(old??emptyRepresentations(c.libraryId,{timezone:timezone??POLICY.timezone}));
    if(old&&timezone&&old.timezone!==timezone)throw Error('timezone migration requires explicit review');
    if(personaFile){const text=readBytes(inside(root,personaFile))?.toString('utf8');if(!text?.trim()||chars(text)>16000)throw Error('persona file missing/empty/oversized');}
    if(automatic!==undefined&&typeof automatic!=='boolean')throw Error('automatic must be boolean');
    if(old&&db.enabled===enabled&&(!personaFile||personaFile===db.personaFile)&&(automatic===undefined||automatic===(db.automatic??true)))return {enabled,unchanged:true};
    db.automatic=automatic??db.automatic??true;
    db.personaFile=personaFile??db.personaFile??'库/①人格.md';
    db.enabled=enabled;db.control={at:new Date().toISOString(),author,reason};
    commit(root,{key:'reconstruction-mode:'+randomUUID(),changes:{[REPRESENTATIONS]:json(db)},expected:{[REPRESENTATIONS]:digest(readBytes(inside(root,REPRESENTATIONS)))}});
    wake(root,'mode-change');
    return {enabled,libraryId:c.libraryId,policy:POLICY};
  });
}
export function reconstructionPersona(root){
  const db=reconstructionStore(root);if(!db?.enabled)return null;
  const text=readBytes(inside(root,db.personaFile??'库/①人格.md'))?.toString('utf8');
  if(!text?.trim()||chars(text)>16000)throw Error('reconstruction persona source unavailable/oversized');
  return text;
}
export function stageReconstruction(root,key,{candidate,author,reason,draftModel,model}={}){
  if(!author||!reason||!draftModel||!model)throw Error('manual candidate requires author, reason, draftModel and independent reviewer route');
  return withLibraryLock(root,()=>{
    recover(root);const db=reconstructionStore(root);if(!db)throw Error('configure reconstruction before staging');
    const persona=readBytes(inside(root,db.personaFile??'库/①人格.md'))?.toString('utf8');if(!persona?.trim()||chars(persona)>16000)throw Error('manual candidate persona unavailable/oversized');
    const dir=jobDir(root,key),input=path.join(dir,'input.json'),prior=readJson(path.join(dir,'status.json'),null);
    if(prior?.state==='RUNNING'&&prior.leaseUntil>Date.now())throw Error('manual candidate cannot replace an active lease');
    const planned=planReconstruction(entries(root),{...db,enabled:true},{now:Date.now(),capacityIds:capacityIds(root,entries(root))}).find(j=>j.key===key);
    if(!planned||db.records.some(r=>r.sourceHash===planned.sourceHash&&r.tier===planned.tier))throw Error('manual candidate source/tier is not pending');
    const normalized=decodeCandidate(planned,candidate),job={...planned,personaHash:hash(persona),personaSource:db.personaFile,model,createdAt:new Date().toISOString()};
    if(prior){const revision=randomUUID();atomic(path.join(dir,'retries',revision+'.json'),json({at:new Date().toISOString(),author,reason,input:readJson(input,null),status:prior}));}
    const proposal={schema:1,key,sourceHash:job.sourceHash,personaHash:job.personaHash,policyHash,author,draftModel,reason,at:new Date().toISOString(),candidate:normalized};
    const bytes=json(proposal),candidateHash=hash(bytes);atomic(path.join(dir,'candidates',candidateHash+'.json'),bytes);
    atomic(input,json(job));atomic(path.join(dir,'status.json'),json({state:'PENDING',attempts:0,candidateHash}));wake(root,'manual-candidate');
    return {key,candidateHash,status:'pending-independent-review'};
  });
}
function stagedCandidate(root,job,status){
  if(!status.candidateHash)return null;
  if(!/^[a-f0-9]{64}$/.test(status.candidateHash))throw Error('invalid manual candidate hash');
  const bytes=readBytes(path.join(jobDir(root,job.key),'candidates',status.candidateHash+'.json'));
  if(!bytes||hash(bytes)!==status.candidateHash)throw Error('manual candidate bytes changed');
  const p=JSON.parse(bytes);if(p.key!==job.key||p.sourceHash!==job.sourceHash||p.personaHash!==job.personaHash||p.policyHash!==policyHash||!p.author||!p.draftModel)throw Error('manual candidate binding changed');
  validateCandidate(job,p.candidate);return p;
}

// Explicitly queue one existing planned source for model generation. This does
// not enable collection, provide a draft, reset attempts or bypass daily limits.
export function queueReconstruction(root,key,{author,reason,model}={}){
  if(!author||!reason||!model)throw Error('controlled queue requires author, reason and model');
  return withLibraryLock(root,()=>{
    recover(root);const db=reconstructionStore(root);if(!db?.enabled)throw Error('reconstruction disabled');
    const persona=reconstructionPersona(root),dir=jobDir(root,key);
    if(fs.existsSync(path.join(dir,'input.json'))||fs.existsSync(path.join(dir,'status.json')))throw Error('job already exists; use explicit retry for a retryable job');
    const all=entries(root),planned=planReconstruction(all,db,{now:Date.now(),capacityIds:capacityIds(root,all)}).find(j=>j.key===key);
    if(!planned||db.records.some(r=>r.sourceHash===planned.sourceHash&&r.tier===planned.tier))throw Error('controlled source/tier is not pending');
    const job={...planned,personaHash:hash(persona),personaSource:db.personaFile??'库/①人格.md',model,createdAt:new Date().toISOString(),controlled:{kind:'automatic-candidate',author,reason}};
    atomic(path.join(dir,'input.json'),json(job));atomic(path.join(dir,'status.json'),json({state:'PENDING',attempts:0}));wake(root,'controlled-automatic-candidate');
    return {key,status:'pending-automatic-generation',automatic:db.automatic??true};
  });
}

export function migrateReconstructionReview(root,key,{author,reason}={}){
 if(typeof author!=='string'||!author.trim()||typeof reason!=='string'||!reason.trim())throw Error('review migration author and reason required');
 return withLibraryLock(root,()=>{recover(root);const db=reconstructionStore(root),dir=jobDir(root,key),job=readJson(path.join(dir,'input.json'),null),st=readJson(path.join(dir,'status.json'),null);
  if(!db?.enabled||!job||!st||!['PENDING','STALE'].includes(st.state)||st.attempts!==0||st.candidateHash||st.repairHash||st.rebind||!st.proofHash)throw Error('review migration requires an unattempted pending essential checkpoint');
  const persona=reconstructionPersona(root),current=entries(root).find(e=>e.id===job.sourceEntryId);if(!current||semanticHash(current)!==job.sourceHash||hash(persona)!==job.personaHash)throw Error('review migration source or persona changed');
  if(db.records.some(r=>r.sourceHash===job.sourceHash&&r.tier===job.tier))throw Error('review migration cannot reopen a completed source');
  const state=readProofState(root,job,st,hash(json(config(root))),{reviewMigration:true}),work=essentialWork(job,state);if(!work.ready)throw Error('review migration requires already valid complete essentials');
  const bytes=json(state),proofHash=hash(bytes);if(proofHash===st.proofHash)return {key,unchanged:true,proofHash};
  const record={at:new Date().toISOString(),author,reason,kind:'review-only-essential-rebind',key,fromProofHash:st.proofHash,toProofHash:proofHash,previousStatus:st,sourceHash:job.sourceHash,budget:readJson(path.join(base(root),'budget.json'),null)};
  atomic(path.join(dir,'migrations',randomUUID()+'.json'),json(record));atomic(path.join(dir,'proofs',proofHash+'.json'),bytes);atomic(path.join(dir,'status.json'),json({...st,state:'PENDING',proofHash,error:null,errorKind:null}));
  return {key,migrated:true,fromProofHash:st.proofHash,proofHash,essentialReady:true,budgetUnchanged:true};
 });
}
export function retryReconstruction(root,key,{author,reason}={}){
  if(!author||!reason)throw Error('retry author/reason required');
  return withLibraryLock(root,()=>{
    recover(root);const db=reconstructionStore(root),dir=jobDir(root,key),job=readJson(path.join(dir,'input.json'),null),st=readJson(path.join(dir,'status.json'),null);
    if(!job||!st)throw Error('unknown reconstruction job');
    if(st.state==='RUNNING'&&st.leaseUntil>Date.now())throw Error('reconstruction lease still active');
    if(db.records.some(r=>r.sourceHash===job.sourceHash&&r.tier===job.tier))throw Error('completed/revoked job cannot be silently regenerated');
    if(!['PAUSED','STALE','PENDING'].includes(st.state))throw Error('reconstruction job is not retryable');
    const e=entries(root).find(x=>x.id===job.sourceEntryId);if(!e||semanticHash(e)!==job.sourceHash)throw Error('source changed; current source has a different automatic job key');
    const revision=randomUUID();atomic(path.join(dir,'retries',revision+'.json'),json({at:new Date().toISOString(),author,reason,input:job,status:st}));
    atomic(path.join(dir,'status.json'),json({state:'PENDING',attempts:0,rebind:true,revision,feedback:st.error??null,...st.repairHash?{repairHash:st.repairHash}:{},...st.proofHash?{proofHash:st.proofHash}:{}}));
    wake(root,'explicit-retry');
    return {key,requeued:true,revision};
  });
}
export function requestCapacity(root,ids,{author,reason}={}){
  if(!author||!reason||!Array.isArray(ids)||!ids.length||ids.length>20)throw Error('capacity request requires 1-20 entry ids, author and reason');
  return withLibraryLock(root,()=>{
    const db=reconstructionStore(root);if(!db?.enabled)throw Error('reconstruction disabled');
    const all=entries(root),file=path.join(base(root),'capacity.json'),rows=readJson(file,[]);
    for(const id of ids){const e=all.find(x=>x.id===id);if(!e)throw Error('unknown capacity entry');
      if(!rows.some(r=>r.sourceHash===semanticHash(e)))rows.push({entryId:id,sourceHash:semanticHash(e),author,reason,at:new Date().toISOString()});}
    atomic(file,json(rows));return {requested:ids};
  });
}
export function revokeRepresentation(root,id,{author,reason}={}){
  if(!author||!reason)throw Error('revocation author/reason required');
  return withLibraryLock(root,()=>{recover(root);const db=reconstructionStore(root);if(!db?.records.some(r=>r.id===id))throw Error('unknown representation');
    if(db.revocations.some(r=>r.id===id))return {alreadyRevoked:true,id};
    db.revocations.push({id,author,reason,at:new Date().toISOString()});
    commit(root,{key:'reconstruction-revoke:'+id,changes:{[REPRESENTATIONS]:json(db)},expected:{[REPRESENTATIONS]:digest(readBytes(inside(root,REPRESENTATIONS)))}});return {revoked:true,id};});
}
// The admission seal and original warm text stay intact. Only this exact
// library/entry/version/variant may fall back to its approved original.
export function setWarmOverride(root,entryId,{sourceHash,suspended,author,reason,preview=false}={}){
  if(!/^[a-f0-9]{64}$/.test(sourceHash??'')||typeof suspended!=='boolean'||![author,reason].every(s=>typeof s==='string'&&s.trim()))throw Error('warm override requires source hash, decision, author and reason');
  const apply=()=>{
    const db=reconstructionStore(root),entry=entries(root).find(e=>e.id===entryId);
    if(!db?.enabled||!entry||semanticHash(entry)!==sourceHash)throw Error('warm override source/version mismatch or reconstruction disabled');
    const anchored=anchorVariants(entry,sourceHash,db.libraryId);
    if(anchored?.method!=='anchor-keywords')throw Error('warm override requires a verified keyword admission');
    if(suspended&&pinnedAnchorView(entry,db)?.tier==='warm')throw Error('change or release the warm tier pin before suspending it');
    const variantId=anchored.variants.find(v=>v.tier==='warm').id;
    const history=db.warmOverrideHistory??[],prior=history.findLast(r=>r.variantId===variantId);
    const result={libraryId:db.libraryId,entryId,sourceHash,variantId,suspended,unchanged:(prior?.suspended??false)===suspended,preview};
    if(preview||result.unchanged)return result;
    const body={libraryId:db.libraryId,entryId,sourceHash,variantId,suspended,author,reason,at:new Date().toISOString()};
    const row={...body,id:hash(json(body))};
    db.warmOverrideHistory=[...history,row];
    validateRepresentations(db);
    commit(root,{key:'warm-override:'+randomUUID(),changes:{[REPRESENTATIONS]:json(db)},expected:{[REPRESENTATIONS]:digest(readBytes(inside(root,REPRESENTATIONS)))}});
    return {...result,decisionId:row.id};
  };
  if(preview)return apply();
  return withLibraryLock(root,()=>{recover(root);return apply();});
}
export function setAnchorTier(root,entryId,{sourceHash,tier,author,reason,preview=false,restoreHidden=false}={}){
  return setAnchorTiers(root,[{entryId,sourceHash,tier,restoreHidden}],{author,reason,preview}).results[0];
}
// One audited transaction, with the same per-entry bindings and reversibility
// as pin-tier. Never update the original ledger or a maintenance receipt here.
export function setAnchorTiers(root,requests,{author,reason,preview=false,libraryId}={}){
  if(!Array.isArray(requests)||!requests.length||new Set(requests.map(x=>x?.entryId)).size!==requests.length)
    throw Error('anchor tier batch requires unique entries');
  if(![author,reason].every(s=>typeof s==='string'&&s.trim()))throw Error('anchor tier requires source hash, a valid tier or explicit release, author and reason');
  const apply=()=>{
    const identity=config(root),markdown='库/②模糊/②模糊.md';
    if(!identity||(libraryId!==undefined&&identity.libraryId!==libraryId))throw Error('anchor tier source/version or library mismatch');
    const expected=Object.fromEntries([ENTRY,REPRESENTATIONS,markdown,'_状态/运行时/reflections.json'].map(f=>[f,digest(readBytes(inside(root,f)))]));
    const db=reconstructionStore(root)??emptyRepresentations(identity.libraryId);
    const all=entries(root),byId=new Map(all.map(e=>[e.id,e])),changes=[];
    const results=requests.map(request=>{
      const {entryId,sourceHash,restoreHidden=false,expectedDecisionId}=request;
      let {tier}=request;
      if(!entryId||!/^[a-f0-9]{64}$/.test(sourceHash??'')||![null,'hot','warm','cold','hidden'].includes(tier))
        throw Error('anchor tier requires source hash, a valid tier or explicit release, author and reason');
      const entry=byId.get(entryId);
      if(!entry||semanticHash(entry)!==sourceHash)throw Error('anchor tier source/version or library mismatch');
      const anchored=anchorVariants(entry,sourceHash,db.libraryId),prior=pinnedAnchorView(entry,db);
      if(expectedDecisionId!==undefined&&expectedDecisionId!==(prior?.decisionId??null))throw Error('anchor tier decision changed');
      if(restoreHidden){
        if(tier!==null)throw Error('restore requires release of a hidden tier');
        const history=(db.anchorTierHistory??[]).filter(r=>r.entryId===entryId&&r.sourceHash===sourceHash);
        tier=prior?.tier==='hidden'?history.at(-2)?.tier??null:prior?.tier??null;
      }
      const legacySource=!entry.anchors&&!entry.anchorAdmission;
      const legacyWithdrawal=(legacySource||anchored?.method==='anchor-prefix')&&(tier==='hidden'||tier===null);
      if(anchored?.method!=='anchor-keywords'&&!legacyWithdrawal)throw Error('anchor tier requires a verified keyword admission or a verified legacy admission for withdrawal');
      const representationId=tier===null||tier==='hidden'?null:tier==='hot'?entry.anchorAdmission.entryHash:anchored.variants.find(v=>v.tier===tier).id;
      if(tier==='warm'&&db.warmOverrideHistory?.findLast(r=>r.variantId===representationId)?.suspended)throw Error('requested warm representation is suspended');
      const binding={libraryId:db.libraryId,entryId,sourceHash,admissionHash:entry.anchorAdmission?.entryHash??null,...(legacySource?{legacySource:true}:{}),tier,representationId};
      const result={...binding,previousTier:prior?.tier??null,unchanged:(prior?.tier??null)===tier,preview};
      if(preview||result.unchanged)return result;
      const body={...binding,author,reason,at:new Date().toISOString()},row={...body,id:hash(json(body))};
      changes.push(row);
      return {...result,decisionId:row.id};
    });
    if(!changes.length)return {results,commitId:null};
    db.anchorTierHistory=[...(db.anchorTierHistory??[]),...changes];validateRepresentations(db);
    const key='anchor-tier:'+randomUUID(),now=Date.now(),seed=parseInt(hash(key).slice(0,8),16);
    const {view}=composeView({entries:all,now,seed,granularity:db,libraryId:db.libraryId,traits:storedTraits(root),
      ownerLibrary:isOwnerLibrary(identity),...groupProjection(root,identity,all)});
    const commitId=commit(root,{key,changes:{[REPRESENTATIONS]:json(db),[markdown]:renderView(view,now)},expected});
    return {results,commitId};
  };
  if(preview)return apply();
  return withLibraryLock(root,()=>{recover(root);return apply();});
}

function jobs(root){const dir=path.join(base(root),'jobs');return fs.existsSync(dir)?fs.readdirSync(dir).filter(k=>/^[a-f0-9]{64}$/.test(k)).map(k=>({job:readJson(path.join(dir,k,'input.json'),null),status:readJson(path.join(dir,k,'status.json'),{state:'PENDING',attempts:0})})).filter(x=>x.job):[];}
function capacityIds(root,all){return readJson(path.join(base(root),'capacity.json'),[]).filter(r=>all.some(e=>e.id===r.entryId&&semanticHash(e)===r.sourceHash)).map(r=>r.entryId);}
export function reconstructionStatus(root,{now=Date.now()}={}){
  const db=reconstructionStore(root),list=jobs(root),all=entries(root),due=db?.enabled?planReconstruction(all,db,{now,capacityIds:capacityIds(root,all)}):[];
  const done=new Set(db?.records.map(r=>r.sourceHash+':'+r.tier)??[]);
  const admitted=all.map(e=>anchoredEntry(e,{libraryId:db?.libraryId})).filter(Boolean);
  const suspendedWarm=(db?.warmOverrideHistory??[]).filter((r,i,history)=>r.suspended&&!history.slice(i+1).some(later=>later.variantId===r.variantId)&&all.some(e=>e.id===r.entryId&&semanticHash(e)===r.sourceHash)).map(({entryId,sourceHash,variantId})=>({entryId,sourceHash,variantId}));
  const pinnedTiers=db?.anchorTierHistory?.length?all.flatMap(e=>{
    const pin=pinnedAnchorView(e,db);return pin?[{entryId:e.id,tier:pin.tier,sourceHash:pin.sourceHash,decisionId:pin.decisionId,representationId:pin.representationId}]:[];
  }):[];
  const methods={'anchor-prefix':0,'anchor-keywords':0};for(const view of admitted)methods[view.kind]++;
  return {enabled:db?.enabled??false,automatic:db?(db.automatic??true):false,libraryId:db?.libraryId??null,policy:POLICY,anchors:{admitted:admitted.length,invalid:all.filter(e=>e.anchors&&!anchoredEntry(e,{libraryId:db?.libraryId})).length,legacy:all.filter(e=>!e.anchors&&!e.anchorHold).length,retained:all.filter(e=>e.anchorHold).length,retainedEntries:all.filter(e=>e.anchorHold).slice(0,40).map(e=>({id:e.id,reason:e.anchorHold.reason})),method:'admission-reviewed-views',methods,suspendedWarm,pinnedTiers,modelCallsPerFade:0},dailyCallLimit:reconstructionDailyLimit(root),reviewBatchLimit:REVIEW_BATCH_LIMIT,records:db?.records.length??0,revoked:db?.revocations.length??0,
    due:due.filter(j=>!list.some(x=>x.job.key===j.key&&x.status.state==='UNCHANGED')).length,unchanged:list.filter(x=>x.status.state==='UNCHANGED').map(x=>({key:x.job.key,tier:x.job.tier,reason:x.status.error})),queue:list.filter(x=>x.status.state!=='UNCHANGED'&&!done.has(x.job.sourceHash+':'+x.job.tier)).map(x=>({key:x.job.key,entryId:x.job.sourceEntryId,tier:x.job.tier,...x.status})),
    held:due.filter(j=>done.has(j.sourceHash+':'+j.tier)).map(j=>({entryId:j.sourceEntryId,tier:j.tier,reason:'revoked-expression-held'})),
    nextWakeMs:db?.enabled?1800000:null,budget:readJson(path.join(base(root),'budget.json'),null)};
}
export function reconstructionPlan(root){
  const db=reconstructionStore(root);if(!db)return [];
  const all=entries(root);return planReconstruction(all,{...db,enabled:true},{capacityIds:capacityIds(root,all)}).map(j=>({key:j.key,sourceEntryId:j.sourceEntryId,sourceHash:j.sourceHash,tier:j.tier,reason:j.reason}));
}
const modelJob=reconstructionGenerationInput;
function priorGenerationInterruption(root,job,status){
 if(status.attempts<1||!/^[a-f0-9-]{36}$/.test(status.token??''))return null;
 const dir=path.join(base(root),'attempts',status.token);
 if(['generated.json','candidate-sources.json','accepted.json','proof-review.json','reviewed.json'].some(p=>readJson(path.join(dir,p),null)!==null))return null;
 try{return generationInterruptionProof(job,{claim:readJson(path.join(dir,'claim.json')),request:readJson(path.join(dir,'generation/reconstruction-generation-input.json')),output:readJson(path.join(dir,'generation/reconstruction-generation-output.json')),outcome:readJson(path.join(dir,'outcome.json'))});}catch{return null;}
}
function repairBinding(job,grantHash){return {protocol:2,key:job.key,sourceHash:job.sourceHash,parentHash:hash(job.parentText),personaHash:job.personaHash,model:job.model,grantHash,policyHash,contractHash:CANDIDATE_CONTRACT_HASH,reviewProtocol:REVIEW_PROTOCOL,reviewPromptHash:hash(REVIEW_SYSTEM),reviewBatchLimit:REVIEW_BATCH_LIMIT};}
function priorRepair(root,job,status,grantHash){
  if(!status.repairHash)return null;
  if(!/^[a-f0-9]{64}$/.test(status.repairHash))throw Error('invalid repair checkpoint hash');
  const bytes=readBytes(path.join(jobDir(root,job.key),'repairs',status.repairHash+'.json'));
  if(!bytes||hash(bytes)!==status.repairHash)throw Error('repair checkpoint bytes changed');
  const p=JSON.parse(bytes);
  if(p.schema!==2||json(p.binding)!==json(repairBinding(job,grantHash)))throw Error('repair checkpoint context changed; explicit replan required');
  if(!['revise','review'].includes(p.mode)||!Array.isArray(p.issues))throw Error('invalid repair checkpoint');
  if(p.mode==='review'){
    validateCandidate(job,p.candidate);
    if(!/^[a-f0-9-]{36}$/.test(p.origin?.token??'')||p.origin?.source?.kind!=='model'||!p.origin.source.author||p.origin.source.model!==job.model)throw Error('repair candidate generation origin unavailable');
  }
  return p;
}
function checkpoint(root,item,token,grantHash,{wire,candidate=null,mode='revise',issues=[],review=null,origin=null}={}){
  if(item.manual||item.retained||wire===undefined)return;
  const value={schema:2,binding:repairBinding(item.job,grantHash),attemptToken:token,at:new Date().toISOString(),mode,wire,candidate,issues,review,origin};
  const bytes=json(value),repairHash=hash(bytes),dir=jobDir(root,item.job.key);
  atomic(path.join(dir,'repairs',repairHash+'.json'),bytes);
  withLibraryLock(root,()=>{const f=path.join(dir,'status.json'),st=readJson(f,{});if(st.token===token)atomic(f,json({...st,repairHash}));});
}
function collect(root,db,now,personaHash,model){
  if(db.automatic===false)return;
  const all=entries(root);
  for(const job of planReconstruction(all,db,{now,capacityIds:capacityIds(root,all)})){
    const dir=jobDir(root,job.key),file=path.join(dir,'input.json');
    if(!fs.existsSync(file)){atomic(file,json({...job,personaHash,personaSource:db.personaFile??null,model,createdAt:new Date(now).toISOString()}));atomic(path.join(dir,'status.json'),json({state:'PENDING',attempts:0}));}
  }
}
function publishAccepted(root,accepted,token,{personaHash,grantHash,fault}={}){
  const db=reconstructionStore(root);if(!db?.enabled)throw Error('reconstruction disabled before commit');
  if(hash(json(config(root)))!==grantHash)throw Error('reconstruction library grant changed');
  const current=entries(root),addition=[];
  for(const a of accepted){
    const st=readJson(path.join(jobDir(root,a.job.key),'status.json'),null),e=current.find(x=>x.id===a.job.sourceEntryId);
    if(st?.token!==token||!e||semanticHash(e)!==a.job.sourceHash||a.record.personaHash!==personaHash)throw Error('STALE reconstruction claim/source/persona');
    const parent=a.job.parentId?db.records.find(r=>r.id===a.job.parentId&&!db.revocations.some(v=>v.id===r.id)):null;
    if(a.job.parentId&&!parent)throw Error('reconstruction parent revoked');
    if(a.job.sourceText!==e.text||a.job.parentText!==(parent?.text??e.text))throw Error('STALE reconstruction source/parent text changed');
    const candidate=validateCandidate(a.job,{key:a.job.key,action:a.record.action,text:a.record.text,anchors:a.record.anchors,omitted:a.record.omitted,reason:'revalidate before publication'});
    if(a.record.review?.protocol!==REVIEW_PROTOCOL)throw Error('review protocol changed before publication');
    validateReview(a.job,candidate,a.record.review);
    validateRepresentations({...db,records:db.records.some(r=>r.id===a.record.id)?db.records:[...db.records,a.record]});
    if(a.job.parentId&&!db.records.some(r=>r.id===a.job.parentId&&!db.revocations.some(v=>v.id===r.id)))throw Error('reconstruction parent revoked');
    if(!db.records.some(r=>r.sourceHash===a.record.sourceHash&&r.tier===a.record.tier))addition.push(a.record);
  }
  if(addition.length){
    const expected={[REPRESENTATIONS]:digest(readBytes(inside(root,REPRESENTATIONS))),[ENTRY]:digest(readBytes(inside(root,ENTRY)))};
    db.records.push(...addition);validateRepresentations(db);
    commit(root,{key:'reconstruction:'+token,changes:{[REPRESENTATIONS]:json(db)},expected,fault});
  }
  for(const a of accepted){const file=path.join(jobDir(root,a.job.key),'status.json');atomic(file,json({...readJson(file,{}),state:'DONE',representationId:a.record.id,leaseUntil:0}));}
  return accepted.length;
}
async function runEssentialPhase(root,item,token,{grantHash,invoke,signal,audit,now}){
  const {job,proofState,essential}=item;let interruption=null;
  try{
    for(const side of essential.neededSides){
      signal?.throwIfAborted();let wire=null,error=null;
      try{wire=await invoke({...essentialRequest(essential,side),auditDir:path.join(audit,'essential-'+essential.roundIndex+'-'+side)});}
      catch(e){if(signal?.aborted)throw e;error=e.message;}
      proofState.rounds[essential.roundIndex]??={};
      proofState.rounds[essential.roundIndex][side]={wire,error,origin:{attempt:token,kind:'essential-'+side}};
      saveProofState(root,job,token,grantHash,proofState);
    }
  }catch(e){interruption=e.message;}
  const next=essentialWork(job,proofState);
  withLibraryLock(root,()=>{
    const file=path.join(jobDir(root,job.key),'status.json'),st=readJson(file,{});
    if(st.token!==token)throw Error('STALE essential phase claim');
    atomic(file,json({...st,state:next.exhausted?'PAUSED':'PENDING',leaseUntil:0,error:next.exhausted?next.error:interruption,errorKind:next.exhausted?'ESSENTIAL_UNCERTAIN':null}));
  });
  if(!next.exhausted)wake(root,'essential-phase-ready');
  const outcome={accepted:0,phase:'essentials',essentialReady:next.ready,exhausted:!!next.exhausted,failures:next.exhausted?[{key:job.key,error:next.error}]:interruption?[{key:job.key,error:interruption}]:[]};
  atomic(path.join(audit,'outcome.json'),json(outcome));
  return {...outcome,audit,status:reconstructionStatus(root,{now:now()})};
}

export async function drainReconstruction(root,{persona,model,author,invoke,signal,now=Date.now,getPersona=()=>persona,fault}={}){
  signal?.throwIfAborted();
  if(typeof persona!=='string'||!persona.trim()||!model||!author||typeof invoke!=='function')throw Error('controlled reconstruction executor required');
  const personaHash=hash(persona),token=randomUUID(),grantHash=hash(json(config(root)));
  // A fully reviewed attempt survives interruption without another model call.
  const resumed=withLibraryLock(root,()=>{
    recover(root);const db=reconstructionStore(root);if(!db?.enabled)return 0;
    let count=0;const seen=new Set();
    for(const {job,status} of jobs(root)){
      const existing=db.records.find(r=>r.sourceHash===job.sourceHash&&r.tier===job.tier);
      if(existing&&status.state!=='DONE'){atomic(path.join(jobDir(root,job.key),'status.json'),json({...status,state:'DONE',representationId:existing.id,leaseUntil:0}));continue;}
      if(existing||!status.token||seen.has(status.token)||['DONE','UNCHANGED','PAUSED','STALE'].includes(status.state)||status.state==='RUNNING'&&status.leaseUntil>now())continue;
      seen.add(status.token);const audit=path.join(base(root),'attempts',status.token),claim=readJson(path.join(audit,'claim.json'),null),accepted=readJson(path.join(audit,'accepted.json'),null);
      if(!accepted?.length||claim?.personaHash!==personaHash||claim?.model!==model||claim?.grantHash!==grantHash)continue;
      // A failed sibling retains the shared token after partial publication.
      // Already-published records are not recovery work: replaying them would
      // return early forever and prevent that sibling from being retried.
      const unpublished=accepted.filter(a=>!db.records.some(r=>r.sourceHash===a.record.sourceHash&&r.tier===a.record.tier));
      if(!unpublished.length)continue;
      if(claim.reviewProtocol!==REVIEW_PROTOCOL||claim.reviewPromptHash!==hash(REVIEW_SYSTEM)||claim.candidateContractHash!==CANDIDATE_CONTRACT_HASH||claim.reviewBatchLimit!==REVIEW_BATCH_LIMIT){
        for(const a of unpublished){const f=path.join(jobDir(root,a.job.key),'status.json'),st=readJson(f,{});if(st.token===status.token)atomic(f,json({...st,state:'STALE',error:'review protocol/prompt changed before recovery; explicit review required',leaseUntil:0}));}
        continue;
      }
      try{if(hash(getPersona())!==personaHash)throw Error('persona changed before recovery');count+=publishAccepted(root,unpublished,status.token,{personaHash,grantHash});}
      catch(e){for(const a of unpublished){const f=path.join(jobDir(root,a.job.key),'status.json'),st=readJson(f,{});if(st.token===status.token)atomic(f,json({...st,state:'STALE',error:e.message,leaseUntil:0}));}}
    }
    return count;
  });
  if(resumed)return {accepted:resumed,resumed:true,failures:[],status:reconstructionStatus(root,{now:now()})};
  const claim=withLibraryLock(root,()=>{
    recover(root);const db=reconstructionStore(root);if(!db?.enabled)return {skipped:'disabled'};
    const dailyCallLimit=reconstructionDailyLimit(root),t=now(),day=dayKey(t,db.timezone),bf=path.join(base(root),'budget.json');
    const old=readJson(bf,{day,calls:0,lastAt:0});if(t<old.lastAt||day<old.day)return {skipped:'clock-regressed'};
    collect(root,db,t,personaHash,model);
    const budget=day===old.day?old:{day,calls:0,lastAt:t};
    if(budget.calls>=dailyCallLimit)return {skipped:'daily-budget',budget,dailyCallLimit};
    const current=entries(root),ready=[];let size=0;
    // With isolated calls, an older retry must not consume every daily slot
    // before untouched siblings get their first attempt.
    for(const item of jobs(root).sort((a,b)=>(a.status.attempts??0)-(b.status.attempts??0)||a.job.createdAt.localeCompare(b.job.createdAt)||a.job.key.localeCompare(b.job.key))){
      const {job,status}=item,dir=jobDir(root,job.key);
      if(db.records.some(r=>r.sourceHash===job.sourceHash&&r.tier===job.tier))continue;
      if(['PAUSED','STALE','DONE','UNCHANGED'].includes(status.state)||status.state==='RUNNING'&&status.leaseUntil>t)continue;
      if(db.automatic===false&&!status.candidateHash&&!(job.controlled?.kind==='automatic-candidate'&&typeof job.controlled.author==='string'&&job.controlled.author.trim()&&typeof job.controlled.reason==='string'&&job.controlled.reason.trim()))continue;
      if(status.rebind){
        atomic(path.join(dir,'input-before-'+status.revision+'.json'),json(job));
        // Explicit migration may regenerate under a new context; retain the old
        // checkpoint in retries/ and repairs/, but never feed it across contexts.
        if(status.repairHash){const bytes=readBytes(path.join(dir,'repairs',status.repairHash+'.json'));
          if(bytes&&hash(bytes)===status.repairHash){const p=JSON.parse(bytes),nextJob={...job,personaHash,model};if(json(p.binding)!==json(repairBinding(nextJob,grantHash)))delete status.repairHash;}}
        if(status.proofHash){try{readProofState(root,{...job,personaHash,model},status,grantHash);}catch{delete status.proofHash;}}
        job.personaHash=personaHash;job.model=model;atomic(path.join(dir,'input.json'),json(job));
      }
      const e=current.find(x=>x.id===job.sourceEntryId);
      if(!e||semanticHash(e)!==job.sourceHash||job.personaHash!==personaHash||job.model!==model){atomic(path.join(dir,'status.json'),json({...status,state:'STALE',error:'source/persona/route changed; explicit replan required'}));continue;}
      let repair;try{repair=priorRepair(root,job,status,grantHash);}catch(e){atomic(path.join(dir,'status.json'),json({...status,state:'STALE',error:e.message}));continue;}
      let proofState,essential;
      try{
        proofState=readProofState(root,job,status,grantHash);
        if(status.rebind){proofState.reviewRepair=null;if(essentialWork(job,proofState).exhausted)proofState.rounds=[];}
        essential=essentialWork(job,proofState);
      }catch(e){atomic(path.join(dir,'status.json'),json({...status,state:'STALE',error:e.message}));continue;}
      if(essential.exhausted){atomic(path.join(dir,'status.json'),json({...status,state:'PAUSED',error:essential.error,errorKind:'ESSENTIAL_UNCERTAIN'}));continue;}
      if(status.attempts>=(config(root).maxAttempts??3)&&proofState.reviewRepair?.spent!==false){atomic(path.join(dir,'status.json'),json({...status,state:'PAUSED'}));continue;}
      const phase=essential.ready?'candidate':'essentials';
      const feedback=repair?.issues.length?'按previousCandidate和previousIssues逐项修订；其余约束不变':status.error??status.feedback??null;
      const count=chars(json(essential.ready?modelJob(job,feedback,repair,essential.proof):essential.input));if(count>POLICY.materialChars){atomic(path.join(dir,'status.json'),json({...status,state:'PAUSED',error:'entry material exceeds budget'}));continue;}
      if(size+count>POLICY.materialChars||ready.length>=Math.min(POLICY.batchSize,REVIEW_BATCH_LIMIT))break;
      let manual;try{manual=stagedCandidate(root,job,status);}catch(e){atomic(path.join(dir,'status.json'),json({...status,state:'STALE',error:e.message}));continue;}
      // After two unsuccessful drafts, stop trying to compress. The host may
      // only copy the approved parent byte-for-byte; independent review remains.
      const retentionBudget=verbatimBudget(job,essential.ready?essential.proof:null);
      const interruptionProof=priorGenerationInterruption(root,job,status);
      const retentionReason=retentionBudget.impossible?'verbatim-budget-impossible':interruptionProof?'generation-output-truncated':'bounded-fallback';
      const retained=essential.ready&&!manual&&repair?.mode!=='review'&&(retentionBudget.impossible||interruptionProof||status.attempts>=2)?{key:job.key,action:'NO_CHANGE',text:job.parentText,anchors:[],omitted:[],reason:retentionBudget.impossible?'逐字保护片段的字数下界超过上限，原样保留待独立审核':interruptionProof?'生成输出已截断，逐字保留原表达待独立审核':'两轮未能安全压缩，逐字保留原表达'}:null;
      const next={state:'RUNNING',attempts:status.attempts+(essential.ready?1:0),token,leaseUntil:t+360000,feedback,...status.candidateHash?{candidateHash:status.candidateHash}:{},...status.repairHash?{repairHash:status.repairHash}:{},...status.proofHash?{proofHash:status.proofHash}:{}};
      ready.push({job,status:next,manual,repair,retained,retentionBudget,retentionReason,interruptionProof,phase,proofState,essential});size+=count;
    }
    if(!ready.length)return {skipped:'no-ready-jobs'};
    // Manual proposals still need independent review. Reserve before any call.
    const item=ready[0],knownCandidate=item.manual?.candidate??item.retained??(item.repair?.mode==='review'?item.repair.candidate:null);
    const exactParent=knownCandidate?.text===item.job.parentText;
    const reviewOptions=item.essential.ready?{input:evidenceInput(item.job,knownCandidate??{text:item.job.parentText},item.essential.proof),checkpointDir:path.join(jobDir(root,item.job.key),'review-checkpoints'),binding:item.proofState.binding}:null;
    const reviewParts=reviewOptions?(knownCandidate?reviewWork(reviewOptions).needed:reviewPartCount(reviewOptions.input)):0;
    const calls=item.phase==='essentials'?item.essential.neededSides.length:exactParent?0:reviewParts+(knownCandidate?0:1);if(budget.calls+calls>dailyCallLimit)return {skipped:'daily-budget',budget,dailyCallLimit};
    atomic(bf,json({...budget,calls:budget.calls+calls,lastAt:t}));
    for(const item of ready)atomic(path.join(jobDir(root,item.job.key),'status.json'),json(item.status));
    const audit=path.join(base(root),'attempts',token);atomic(path.join(audit,'claim.json'),json({at:new Date(t).toISOString(),token,keys:ready.map(x=>x.job.key),personaHash,model,grantHash,policyHash,reviewProtocol:REVIEW_PROTOCOL,reviewPromptHash:hash(REVIEW_SYSTEM),reviewBatchLimit:REVIEW_BATCH_LIMIT,candidateContractHash:CANDIDATE_CONTRACT_HASH,materialChars:size,reservedCalls:calls,dailyCallLimit,phase:ready[0].phase}));
    return {ready,audit};
  });
  if(!claim.ready)return claim;
  const {ready,audit}=claim,accepted=[],unchanged=[],failures=[];let committed=0;
  if(ready[0].phase==='essentials')return runEssentialPhase(root,ready[0],token,{grantHash,invoke,signal,audit,now});
  for(const item of ready)item.proofHash=saveProofState(root,item.job,token,grantHash,item.proofState);
  try{
    signal?.throwIfAborted();
    const automaticJobs=ready.filter(x=>!x.manual&&!x.retained&&x.repair?.mode!=='review'),input={binding:{personaHash:hash(persona),policyHash,candidateContractHash:CANDIDATE_CONTRACT_HASH},jobs:automaticJobs.map(x=>modelJob(x.job,x.status.feedback,x.repair,x.essential.proof))};
    const generated=automaticJobs.length?await invoke({kind:'generation',system:GENERATE_SYSTEM,input,auditDir:path.join(audit,'generation')}):{candidates:[]};
    atomic(path.join(audit,'generated.json'),json(generated));
    if(!Array.isArray(generated?.candidates)||generated.candidates.length!==automaticJobs.length||new Set(generated.candidates.map(c=>c.key)).size!==automaticJobs.length)throw Error('reconstruction candidate coverage mismatch');
    const valid=[];
    for(const item of ready){
      const wire=item.repair?.mode==='review'?item.repair.wire:generated.candidates.find(c=>c.key===item.job.key);
      const origin=item.repair?.mode==='review'?item.repair.origin:{token,source:{kind:'model',author,model}};
      const source=item.manual?{kind:'manual',author:item.manual.author,model:item.manual.draftModel,hash:item.status.candidateHash}:item.retained?{kind:'retained',author,model:'host-exact-parent',reason:item.retentionReason,failedAttempts:item.status.attempts-1,...item.retentionReason==='verbatim-budget-impossible'?{budgetProof:item.retentionBudget}:{},...item.retentionReason==='generation-output-truncated'?{interruptionProof:item.interruptionProof}:{}}:item.repair?.mode==='review'?{...origin.source,reusedFrom:item.repair.attemptToken,repairHash:item.status.repairHash,generationToken:origin.token}:origin.source;
      try{const constrainedJob={...item.job,conservativePhrases:reconstructionInput(item.job,null,null,item.essential.proof).conservativePhrases};const candidate=item.manual?.candidate??item.retained??(item.repair?.mode==='review'?item.repair.candidate:decodeCandidate(constrainedJob,wire));
        validateCandidate(constrainedJob,candidate);checkpoint(root,item,token,grantHash,{wire,candidate,mode:'review',origin});if(candidate.text===item.job.parentText){unchanged.push({job:item.job,candidate,source,reason:item.retentionReason??'exact-parent'});continue;}valid.push({...item,candidate,wire,source,origin});
      }catch(e){checkpoint(root,item,token,grantHash,{wire,issues:e.issues??[{gate:'format',reason:e.message}]});failures.push({key:item.job.key,error:e.message,errorKind:e.code??null});}
    }
    atomic(path.join(audit,'candidate-sources.json'),json(valid.map(x=>({key:x.job.key,candidate:x.candidate,source:x.source}))));
    for(const item of valid){
      signal?.throwIfAborted();let reviewed=null;
      try{
        const input=evidenceInput(item.job,item.candidate,item.essential.proof);
        const repair=pendingReviewRepair(item.proofState,item.candidate);
        const repairInput=repair?{actual:'unknown',error:repair.error,parsed:repair.raw}:null;
        const request=repair?consumeReviewRepair(item.proofState,item.candidate):{kind:'evidence-review',system:EVIDENCE_REVIEW_SYSTEM};
        if(repair)item.proofHash=saveProofState(root,item.job,token,grantHash,item.proofState);
        atomic(path.join(audit,'proof-review.json'),json({schema:1,job:item.job,essentials:item.essential.proof,proofHash:item.proofHash,candidateContractHash:CANDIDATE_CONTRACT_HASH,kind:request.kind,repairInput,partitioned:true}));
        reviewed=await invokePartitionedReview({request,input,auditDir:path.join(audit,'review'),invoke,checkpointDir:path.join(jobDir(root,item.job.key),'review-checkpoints'),binding:item.proofState.binding,root});
        atomic(path.join(audit,'reviewed.json'),json(reviewed));
        const review=decodeEvidenceReview(item.job,item.candidate,item.essential.proof,reviewed);
        accepted.push({job:item.job,record:makeRepresentation(item.job,item.candidate,review,{personaHash,author,model,draftProvenance:item.source,now:now()})});
      }catch(e){
        if(signal?.aborted)throw e;
        const semantic=e.code==='RECONSTRUCTION_SEMANTIC_REJECTED';
        const retryReview=e.code==='REVIEW_PART_RETRYABLE'&&offerReviewRepair(item.proofState,item.candidate,{raw:reviewed,error:e.message});
        if(retryReview)saveProofState(root,item.job,token,grantHash,item.proofState);
        checkpoint(root,item,token,grantHash,{wire:item.wire,candidate:item.candidate,mode:semantic?'revise':'review',issues:e.issues??[{gate:'reviewFormat',reason:e.message}],review:e.review??null,origin:item.origin});
        failures.push({key:item.job.key,error:e.message,errorKind:e.code??'INVALID_RECONSTRUCTION_REVIEW',failureKind:reviewFailureKind(e),retryReview});
      }
    }
    atomic(path.join(audit,'accepted.json'),json(accepted));atomic(path.join(audit,'unchanged.json'),json(unchanged));fault?.('reviewed');
    signal?.throwIfAborted();
    withLibraryLock(root,()=>{
      recover(root);if(hash(getPersona())!==personaHash)throw Error('persona changed before commit');
      committed=publishAccepted(root,accepted,token,{personaHash,grantHash,fault});
    });
  }catch(e){for(const item of ready)if(!failures.some(x=>x.key===item.job.key))failures.push({key:item.job.key,error:e.message});}
  withLibraryLock(root,()=>{recover(root);const db=reconstructionStore(root);
    for(const u of unchanged){const file=path.join(jobDir(root,u.job.key),'status.json'),st=readJson(file,{}),entry=entries(root).find(e=>e.id===u.job.sourceEntryId);
     if(st.token!==token)continue;
     if(!entry||semanticHash(entry)!==u.job.sourceHash||hash(getPersona())!==personaHash||config(root)&&hash(json(config(root)))!==grantHash){atomic(file,json({...st,state:'STALE',leaseUntil:0,error:'unchanged source/persona/grant changed'}));continue;}
     atomic(file,json({...st,state:'UNCHANGED',leaseUntil:0,error:u.reason,unchanged:{parentHash:hash(u.job.parentText),candidateHash:hash(u.candidate.text),published:false,compressed:false,at:new Date(now()).toISOString()}}));
    }
    for(const f of failures){
    const file=path.join(jobDir(root,f.key),'status.json'),st=readJson(file,{}),job=ready.find(x=>x.job.key===f.key).job;
    if(st.token!==token)continue;
    const done=db?.records.find(r=>r.sourceHash===job.sourceHash&&r.tier===job.tier);
    atomic(file,json({...st,state:done?'DONE':f.retryReview?'PENDING':st.candidateHash||['INVALID_RECONSTRUCTION_REVIEW','REVIEW_PART_EXHAUSTED','REVIEW_SEMANTIC_UNCERTAIN','REVIEW_CHECKPOINT_INVALID','MODEL_BUDGET_BLOCKED'].includes(f.errorKind)||st.attempts>=(config(root).maxAttempts??3)?'PAUSED':'PENDING',error:f.error,errorKind:f.errorKind??null,failureKind:f.failureKind??null,leaseUntil:0,...(done?{representationId:done.id}:{})}));
  }
    committed=accepted.filter(a=>db?.records.some(r=>r.id===a.record.id)).length;
  });
  const remaining=failures.filter(f=>!accepted.some(a=>a.job.key===f.key&&reconstructionStore(root)?.records.some(r=>r.id===a.record.id)));
  const publishedRows=accepted.filter(a=>reconstructionStore(root)?.records.some(r=>r.id===a.record.id));
  const compression={rewritten:publishedRows.filter(a=>chars(a.record.text)<chars(a.job.parentText)).length,unchanged:publishedRows.filter(a=>a.record.text===a.job.parentText).length,savedChars:publishedRows.reduce((n,a)=>n+chars(a.job.parentText)-chars(a.record.text),0)};
  atomic(path.join(audit,'outcome.json'),json({accepted:committed,unchanged:unchanged.length,compression,failures:remaining,recoveredWarnings:failures.filter(f=>!remaining.includes(f))}));
  return {accepted:committed,unchanged:unchanged.length,compression,failures:remaining,audit,status:reconstructionStatus(root,{now:now()})};
}

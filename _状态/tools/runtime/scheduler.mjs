import {CHAR_BUDGET} from '../memory-select.mjs';
import {groupProjection} from './qq-channel.mjs';
import {queuedEvidence,queuedStatus,supplementReady} from './qq-evidence-repair.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {projectKey} from '../film-connect.mjs';
import {config,configFile,hash,json,atomic,readJson,readBytes,digest,runtimeDir,inside} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {commit,recover,published} from './transaction.mjs';
import {readSource,capture,verifyBatch,EVIDENCE_BUDGET} from './source.mjs';
import {reduce,reviewHistoryKey,validateDraft,validateObservations,validateHistoryReferences,initialReflections,receiptsAhead,followsRange} from './domain.mjs';
import {snapshot as sessionSnapshot,persistIndex as persistSessionIndex} from './session-index.mjs';
import {sourceFiles,duplicateSourceIds,batchEnabled,workspaceBindings,isOwnerLibrary} from './workspaces.mjs';
import {syncFilm} from './film-sync.mjs';
import {GROUP_MACHINE_REASON,MAIN_MACHINE_REASON,needsIndependentReview,assertPreferenceConsistency,REVIEW_CONTRACT,validateVerdict} from './maintenance-output.mjs';
import {incidentLabels} from './maintenance-context.mjs';
import {reconstructionStore} from './reconstruction-jobs.mjs';
import {pinnedAnchorView,REPRESENTATIONS} from './reconstruction.mjs';
import {qqOwnerBindingStatus} from './qq-owner.mjs';

const STATE='_状态/运行时/state.json';
const FILES=[STATE,REPRESENTATIONS,'_状态/运行时/reflections.json','库/②模糊/条目.jsonl','库/②模糊/②模糊.md','_状态/关系.json','_状态/适应层.md'];
export function sources(c){
  return sourceFiles(c,projectKey).map(r=>r.file);
}
export function initialize(root,{personaPresets,workspaceRoot=root,sessionsRoot=process.env.DSH_SESSIONS_ROOT||path.join(process.env.USERPROFILE||os.homedir(),'.dsh/sessions')}={}){
  return withLibraryLock(root,()=>{
    if(fs.existsSync(configFile(root)))throw Error('runtime identity already exists; use status/recover');
    const intentFile=path.join(runtimeDir(root),'initialize.json');
    let intent=readJson(intentFile,null);
    if(!intent){
      if(fs.existsSync(path.join(runtimeDir(root),'state.json'))||fs.existsSync(path.join(runtimeDir(root),'current.json')))throw Error('existing ledger has no initialization identity; restore config, do not reset it');
      if(!Array.isArray(personaPresets)||!personaPresets.length||personaPresets.some(p=>typeof p!=='string'||!p))throw Error('explicit persona presets required');
      const c={schema:1,enabled:true,libraryId:randomUUID(),workspaceRoot:fs.realpathSync(workspaceRoot),personaPresets,sessionsRoot,installedAt:new Date().toISOString(),policyVersion:1,maxAttempts:3};
      const state={schema:1,identity:{libraryId:c.libraryId,personaPresets:[...c.personaPresets].sort()},cursors:{},excludedAtInstall:{},watermarks:{memory:{},relation:{},reflection:{},view:{}},receipts:{},relationEffects:{}};
      // Freeze the installation cutoff ONCE, before any journal effects.
      for(const file of sources(c)){
        const s=readSource(file,c);
        const seq=s.events.filter(e=>Number.isSafeInteger(e.seq)).at(-1)?.seq??-1;
        const cursor={throughSeq:seq,prefixHash:hash(s.prefix(seq)),reason:'excluded-at-install',classification:s.classification.kind};
        state.cursors[s.header.id]=cursor;state.excludedAtInstall[s.header.id]=cursor;
      }
      intent={schema:1,config:c,state};atomic(intentFile,json(intent));
    }
    const {config:c,state}=intent;
    if(intent.schema!==1||state?.identity?.libraryId!==c?.libraryId)throw Error('invalid initialization intent');
    if(personaPresets?.length&&json([...personaPresets].sort())!==json([...c.personaPresets].sort()))throw Error('initialization recovery cannot change persona identity');
    commit(root,{key:'initialize:'+c.libraryId,changes:{[STATE]:json(state),'_状态/运行时/reflections.json':json(initialReflections())}});
    atomic(configFile(root),json(c));return c;
  });
}
const jobDir=(root,id)=>path.join(runtimeDir(root),'jobs',id);
function stateOf(root){return readJson(inside(root,STATE));}
function assertIdentity(root,c){const s=stateOf(root);if(!s.identity||s.identity.libraryId!==c.libraryId||json(s.identity.personaPresets)!==json([...c.personaPresets].sort()))throw Error('library identity changed; use a new library or explicit migration');}
/**
 * 派生索引追平 —— 放在实际会执行的后台/前台路径上，不靠人手工多跑一个命令。
 *
 * 实际宿主从 scheduler 直接调 discover()（adapter 的 maintain → discover），
 * 不经过 persona-runtime 的 CLI 包装；旧版只把 writeIndex 挂在 CLI 后面，
 * 于是「真实后台追不上索引」：会话没变，film-connect 却因为读到落后的缓存又接了一次。
 *
 * 进程内用「清单 size:mtime」去重，同一份清单在一轮里被 discover 多次时只重算一次。
 * 这不是正确性凭据 —— 消费者读索引时仍会自己校验前缀摘要；它只决定「现在要不要重算」。
 * 写入失败只影响快慢：报出来，不回滚 discover，也不冒称已追平。
 */
const indexStamps=new Map();
export function touchSessionIndex(root){
  try{
    const file=path.join(root,'库','底片','会话清单.jsonl');
    const st=fs.statSync(file,{throwIfNoEntry:false});
    if(!st)return {skipped:true,reason:'NO_MANIFEST'};
    const stamp=st.size+':'+Math.round(st.mtimeMs);
    if(indexStamps.get(root)===stamp)return {skipped:true,reason:'UNCHANGED'};
    const snap=sessionSnapshot(root);
    const w=persistSessionIndex(root,snap.data);
    indexStamps.set(root,stamp);
    return {written:true,rows:w.rows,sessions:w.sessions,issues:w.issues,lagBytes:snap.lagBytes,ms:snap.ms};
  }catch(e){return {written:false,error:e.message};}
}

export function discover(root,{scanCache,excludedSessionIds=new Set()}={}){
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    assertIdentity(root,c);
    const state=stateOf(root),issues=[],jobsDir=path.join(runtimeDir(root),'jobs');
    for(const w of workspaceBindings(c).filter(w=>w.enabled&&w.sourceGate?.kind==='qq-owner-private')){const binding=qqOwnerBindingStatus(w.sourceGate,c.libraryId);if(!binding.ready)issues.push({code:binding.code,workspaceId:w.id,reason:binding.reason});}
    // Half-published enqueue: evidence.json is the batch commit point, status.json
    // is the dispatch state. A process killed between those two writes used to leave
    // a directory that runnable() read as undefined.state and threw on — one broken
    // entry blocked every healthy job in the same library. Restore PENDING inside the
    // library lock, and report both repairs and unreadable entries; never are either
    // silently treated as handled.
    if(fs.existsSync(jobsDir))for(const id of fs.readdirSync(jobsDir).filter(n=>/^ev-[a-f0-9]{64}$/.test(n))){
      const dir=path.join(jobsDir,id),batch=queuedEvidence(dir),statusFile=path.join(dir,'status.json');
      if(!batch||typeof batch.id!=='string'){issues.push({file:path.join(dir,'evidence.json'),code:'INCOMPLETE_QUEUE',reason:'evidence.json missing or unreadable; queue entry is neither executable nor reviewed'});continue;}
      if(!fs.existsSync(statusFile)){atomic(statusFile,json({state:'PENDING',attempts:0,nextAt:0,recovered:true}));issues.push({file:statusFile,code:'RECOVERED_QUEUE_STATUS',reason:'status.json missing after evidence.json; restored PENDING (interrupted enqueue)'});}
    }
    const queued=pending(root),jobs=queued.map(j=>j.batch.id),chains=sourceChains(state,queued);
    let scanned=0,skipped=0,partialSources=0;const filmSources=[];
    const rows=sourceFiles(c,projectKey,{issues}),duplicates=duplicateSourceIds(rows);
    for(const [id,conflicts] of duplicates)issues.push({code:'SESSION_ID_CONFLICT',id,files:conflicts.map(r=>r.file),reason:'duplicate source id; none of these sources is queued'});
    for(const {file,id,workspace} of rows){
      if(duplicates.has(id))continue;
      if(excludedSessionIds.has(id)){issues.push({code:'FLUSH',file,reason:'durability flush failed; deferred this source'});continue;}
      let fingerprint;
      try{const stat=fs.statSync(file,{bigint:true});fingerprint=[stat.size,stat.mtimeNs,stat.ctimeNs,stat.ino].join(':');}
      catch(error){issues.push({code:'SOURCE_STAT',file,reason:error.message});continue;}
      const cached=scanCache?.get(file);
      if(cached?.fingerprint===fingerprint&&cached.revision===c.workspaceRevision){skipped++;issues.push(...cached.issues);continue;}
      const fileIssues=[]; let partial=false;
      try{
        const s=readSource(file,c);scanned++;
        if(s.header.id!==id)throw Object.assign(Error('source header session id disagrees with directory'),{code:'IDENTITY'});
        if(s.classification.kind==='uncertain')throw Object.assign(Error(s.classification.reason),{code:'IDENTITY'});
        if(s.classification.kind==='main'&&s.classification.workspaceId!==workspace.id)throw Object.assign(Error('source header and workspace directory disagree'),{code:'IDENTITY'});
        const owner=state.sourceOwners?.[s.header.id]??(state.cursors[s.header.id]?{workspaceId:'primary'}:null);
        const queuedOwner=queued.find(j=>j.batch.sessionId===s.header.id)?.batch.workspaceId;
        if((owner&&owner.workspaceId!==workspace.id)||(queuedOwner&&queuedOwner!==workspace.id))throw Object.assign(Error('session belongs to another registered source'),{code:'SESSION_ID_CONFLICT'});
        if(s.classification.kind==='main'&&!state.cursors[s.header.id]&&!s.classification.historyAuthorized&&(!Number.isFinite(s.header.createdAt)||s.header.createdAt<Date.parse(workspace.installedAt??c.installedAt)))throw Object.assign(Error('previously unseen pre-install/unknown-age session; explicit migration cutoff required'),{code:'HISTORY_CUTOFF'});
        // Queue disjoint tails even behind a paused prefix. Business cursors
        // remain unchanged until each predecessor has actually committed.
        let previous=state.cursors[s.header.id];
        for(const j of chains.get(s.header.id)??[]){
          if(!followsRange(previous,j.batch)||hash(s.prefix(j.batch.throughSeq))!==j.batch.prefixHash)throw Error('queued source ranges have a gap or changed prefix');
          previous=j.batch;
        }
        if(s.classification.kind==='main'){
          const cursor=state.cursors[s.header.id];
          if(cursor&&hash(s.prefix(cursor.throughSeq))!==cursor.prefixHash)throw Error('processed source prefix changed; film snapshot not advanced');
          filmSources.push(s);
        }
        let batch;
        try {batch=capture(s,c,previous,c.qqChannel?{maxEvidenceChars:16000}:{});}
        catch(error){
          // Only an indivisible group turn can use the separate bounded exception.
          if(error.code!=='PARTITION'||s.classification.transport?.kind!=='qq-channel'||s.classification.transport.group!==true)throw error;
          const first=s.events.find(e=>e.seq>(previous?.throughSeq??-1)&&e.seq<=s.throughSeq&&e.type==='turn/end'&&e.data?.reason?.kind==='completed');
          if(!first)throw error;
          batch=capture({...s,throughSeq:first.seq,boundary:'turn/end'},c,previous,{maxEvidenceChars:24000});
        }
        if(!batch)continue;
        partial=batch.throughSeq<s.throughSeq;
        // capture() already slices oversized backlogs at a completed turn; this stays as
        // a hard assertion so a future regression cannot silently queue an unbounded slice.
        if(JSON.stringify(batch.messages).length>EVIDENCE_BUDGET)throw Error('evidence batch exceeds maintenance budget after partition; manual partition required');
        const dest=jobDir(root,batch.id);
        if(!fs.existsSync(path.join(dest,'evidence.json')))atomic(path.join(dest,'evidence.json'),json(batch));
        if(!fs.existsSync(path.join(dest,'status.json')))atomic(path.join(dest,'status.json'),json({state:'PENDING',attempts:0,nextAt:0}));
        jobs.push(batch.id);
      }catch(e){fileIssues.push({file,code:e.code??'SOURCE',reason:e.message});}
      finally{issues.push(...fileIssues);if(partial){partialSources++;scanCache?.delete(file);}else if(!fileIssues.some(i=>i.code==='RETRY'))scanCache?.set(file,{fingerprint,revision:c.workspaceRevision,issues:fileIssues});}
    }
    let film;
    try{film=syncFilm(root,filmSources);issues.push(...film.issues);}
    catch(error){film={appended:0,issues:[{code:'FILM_SYNC',reason:error.message}]};issues.push(...film.issues);}
    if(film.issues.length)for(const s of filmSources)scanCache?.delete(s.file);
    const result={at:new Date().toISOString(),jobs,issues,scanned,skipped,partialSources,film};
    atomic(path.join(runtimeDir(root),'discovery.json'),json(result));
    // 追平派生索引：这一步在业务提交之后，写失败只报告、不回滚，也不影响 jobs。
    result.sessionIndex=touchSessionIndex(root);
    return result;
  });
}

const terminal=s=>['REJECTED','PAUSED'].includes(s.state);
function sourceChains(state,jobs){
  const chains=new Map();
  for(const row of [...jobs,...receiptsAhead(state).map(batch=>({batch}))]){
    if(row.batch.repair)continue;
    const sid=row.batch.sessionId;
    if(!chains.has(sid))chains.set(sid,[]);
    chains.get(sid).push(row);
  }
  for(const rows of chains.values())rows.sort((a,b)=>a.batch.fromSeq-b.batch.fromSeq);
  return chains;
}
// Only exhausted business failures and separately exhausted review-format
// retries may stand aside. Identity, source, storage and in-flight failures
// continue to fence the same source. A missing range never counts as a pause.
export function dispatchOrder(state,jobs,limit){
  const order=new Map();
  for(const [sid,rows] of sourceChains(state,jobs)){
    let previous=state.cursors[sid],blockedBy=null;
    for(const [i,{batch,status}] of rows.entries()){
      if(!followsRange(previous,batch)||rows[i+1]?.batch.fromSeq<=batch.throughSeq)blockedBy??='source-gap';
      if(status){
        order.set(batch.id,{blockedBy,predecessor:previous});
        const isolated=status.state==='PAUSED'&&((status.errorCode==='REVISION'&&status.attempts>=limit)||
          (status.errorCode==='REVIEW_FORMAT'&&status.reviewFormatFailures>=limit))&&status.repairContext?.evidenceHash===hash(json(batch));
        if(!isolated)blockedBy??=batch.id;
      }
      previous=batch;
    }
  }
  return order;
}
export function runnable(root,{now=Date.now()}={}){
  const c=config(root);if(!c)return [];
  const state=stateOf(root);
  const conflicts=new Set(duplicateSourceIds(sourceFiles(c,projectKey,{issues:[]})).keys());
  const jobs=pending(root),order=dispatchOrder(state,jobs,c.maxAttempts);
  return jobs.filter(j=>batchEnabled(c,j.batch)&&!conflicts.has(j.batch.sessionId)&&(j.batch.repair?supplementReady(state,j.batch):!order.get(j.batch.id).blockedBy)&&!terminal(j.status)&&(j.status.attempts<c.maxAttempts||j.status.state==='RUNNING')).map(j=>({...j,readyAt:j.status.nextAt??0})).filter(j=>j.readyAt<=now);
}

function retainedRepairContext(status,batch){
  const evidenceHash=hash(json(batch)),old=status.repairContext;
  return old?.evidenceHash===evidenceHash?structuredClone(old):{evidenceHash,lastValidatedDraft:null,semanticFeedback:null};
}
function operatorFeedback(feedback,context){
  const note=context.operatorSourceNote;
  return note?.evidenceHash===context.evidenceHash?feedback+'\n人工核查提示（以本批原文为准，须重新生成及独立审核）：'+note.text:feedback;
}
function revisionFeedback(status,batch,candidate,feedback,context){
  const previous=status.revision;
  const compatible=!previous?.evidenceHash||previous.evidenceHash===context.evidenceHash;
  const previousDraft=candidate??context.lastValidatedDraft??(compatible?previous?.previousDraft:null)??null;
  const sourceNote=context.operatorSourceNote;
  const freshGroup=batch.transport?.kind==='qq-channel'&&batch.transport.group===true&&
    sourceNote&&sourceNote.evidenceHash===context.evidenceHash;
  return {previousDraft,feedback:operatorFeedback(feedback,context),evidenceHash:context.evidenceHash,semanticFeedback:context.semanticFeedback,
    ...(freshGroup?{sourceGroundedRegeneration:true,sourceCheckNote:sourceNote.text}:{}),
    ...(context.lastValidatedDraft&&hash(json(context.lastValidatedDraft))!==hash(json(previousDraft))?{lastValidatedDraft:context.lastValidatedDraft}:{})};
}

function matchesQueuedEvidence(evidence,batch){
  return !!evidence&&Object.keys(batch).every(key=>json(evidence[key])===json(batch[key]));
}
function archivedRejection(attemptDir,batch,feedback){
  const raw=readJson(path.join(attemptDir,'review.json'),null);
  if(raw?.accept!==false||raw.reason!==feedback.reason)return null;
  if(readJson(path.join(attemptDir,'outcome.json'),null)?.code!=='REVISION')return null;
  const candidate=readJson(path.join(attemptDir,'candidate.json'),null);
  if(!candidate||hash(json(candidate))!==feedback.draftHash)return null;
  if(!matchesQueuedEvidence(readJson(path.join(attemptDir,'evidence.json'),null),batch))return null;
  try{return {findings:validateVerdict(raw,{draft:candidate}).findings};}
  catch(error){if(error.code!=='REVIEW_FORMAT')throw error;return null;}
}

function restoreRejection(attemptsDir,attempt,batch,context){
  const feedback=context.semanticFeedback;
  if(!feedback?.draftHash||!feedback.reason)return null;
  delete feedback.findings;
  const latest=attempt?archivedRejection(path.join(attemptsDir,attempt),batch,feedback):null;
  if(latest?.findings){feedback.findings=latest.findings;return null;}
  if(latest)return null;
  if(!fs.existsSync(attemptsDir))return null;
  // A later malformed generation may have no candidate or review. Locate the
  // most recent archived refusal from the same evidence/candidate and reason.
  const older=fs.readdirSync(attemptsDir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name!==attempt&&/^[a-f0-9-]{36}$/.test(entry.name)).map(entry=>{
    const dir=path.join(attemptsDir,entry.name),outcome=readJson(path.join(dir,'outcome.json'),null);
    return {dir,outcome};
  }).filter(row=>row.outcome?.code==='REVISION').sort((a,b)=>String(b.outcome.at).localeCompare(String(a.outcome.at)));
  for(const row of older){
    const rejection=archivedRejection(row.dir,batch,feedback);
    if(!rejection)continue;
    if(rejection.findings)feedback.findings=rejection.findings;
    break;
  }
  return null;
}

export function retry(root,id,{discardDraft=false,sourceNote=null}={}){
  if(!/^ev-[a-f0-9]{64}$/.test(id??''))throw Error('retry requires full batch ID');
  return withLibraryLock(root,()=>{
    recover(root);const dir=jobDir(root,id),file=path.join(dir,'status.json'),old=readJson(file,null);
    if(stateOf(root).receipts[id])return {alreadyCompleted:true,id};
    if(!old)throw Error('unknown batch');
    if(old.state==='RUNNING'&&old.nextAt>Date.now())throw Error('batch still has an active lease');
    const queued=queuedEvidence(dir),repairContext=retainedRepairContext(old,queued);
    // An operator can point out an issue in the actual source when requesting a
    // fresh draft. The note never becomes new evidence or an accepting verdict.
    if(sourceNote&&(!discardDraft||old.state!=='PAUSED'||!old.lastAttempt||sourceNote.attempt!==old.lastAttempt||
        sourceNote.evidenceHash!==repairContext.evidenceHash||typeof sourceNote.text!=='string'||
        !sourceNote.text.trim()||sourceNote.text.length>1200)){
      throw Error('a regeneration note requires the same paused attempt and evidence, and 1-1200 characters');
    }
    // A recovery cycle retains its original source pointers across automatic
    // generation retries. A new operator retry starts its own cycle.
    if(sourceNote)repairContext.operatorSourceNote={...sourceNote,text:sourceNote.text.trim()};
    else delete repairContext.operatorSourceNote;
    delete repairContext.groupEventGeneration;
    delete repairContext.groupStageFeedback;
    delete repairContext.fidelityFormatFeedback;
    delete repairContext.fidelitySourceFeedback;
    const archive=path.join(dir,'retries',randomUUID());
    const artifacts=Object.fromEntries(['accepted.json','draft.json','review.json'].map(n=>[n,readJson(path.join(dir,n),null)]));
    atomic(path.join(archive,'retry.json'),json({status:old,artifacts,discardDraft,...(sourceNote?{sourceNote}: {})}));
    const attempt=old.lastAttempt??old.reviewRetry?.attempt,attemptDir=path.join(dir,'attempts',attempt??'absent');
    const candidate=readJson(path.join(attemptDir,'candidate.json'),null);
    restoreRejection(path.join(dir,'attempts'),attempt,queued,repairContext);
    const keepForReview=!discardDraft&&candidate&&old.errorCode==='REVIEW_FORMAT'&&matchesQueuedEvidence(readJson(path.join(attemptDir,'evidence.json'),null),queued);
    const diagnosis=old.error;
    const feedback=diagnosis||sourceNote?revisionFeedback(old,queued,candidate,diagnosis??'',repairContext):null;
    // Keep forensic attempts intact while refreshing stale machine diagnostics.
    // Semantic feedback is retained when the old candidate is structurally valid.
    if(feedback?.previousDraft)try{validateDraft(queued,structuredClone(feedback.previousDraft));}
    catch(error){feedback.feedback=operatorFeedback(error.message,repairContext);}
    // Do not delete caches. A durable flag bypasses them until a fresh decision
    // has been accepted; interruption cannot partially discard forensic files.
    // A broken review is not evidence that the candidate is broken. Preserve a
    // hash-bound candidate for a NEW review, with all current machine checks.
    let reviewRetry=null;
    if(keepForReview){
      try{validateDraft(queued,structuredClone(candidate));reviewRetry={attempt,draftHash:hash(json(candidate)),evidenceHash:repairContext.evidenceHash};}catch{/* Invalid candidates require generation. */}
    }
    const next={state:'PENDING',attempts:0,nextAt:0,error:reviewRetry?diagnosis:null,errorCode:reviewRetry?'REVIEW_FORMAT':null,revision:reviewRetry?null:feedback,repairContext,reviewRetry,forceGenerate:discardDraft,cacheEpoch:randomUUID(),retryOf:attempt??'legacy',...(old.evidenceRevision?{evidenceRevision:old.evidenceRevision}:{})};
    atomic(file,json(next));
    atomic(path.join(runtimeDir(root),'wake.json'),json({id,at:new Date().toISOString(),nonce:randomUUID()}));
    return {id,...next};
  });
}
export function pending(root){
  const base=path.join(runtimeDir(root),'jobs');if(!fs.existsSync(base))return [];
  const state=stateOf(root);
  return fs.readdirSync(base).filter(id=>/^ev-[a-f0-9]{64}$/.test(id)).map(id=>({batch:queuedEvidence(path.join(base,id)),status:queuedStatus(path.join(base,id))}))
    // A queue entry is executable only when its evidence was published. A missing
    // or unreadable evidence.json is reported by discover() as INCOMPLETE_QUEUE;
    // here it must not take the whole candidate list down with it.
    .filter(j=>j.batch&&typeof j.batch.id==='string'&&!state.receipts[j.batch.id])
    // A job whose status.json was never written (process died between the two
    // enqueue writes) is PENDING, not a crash. discover() persists the repair.
    .map(j=>({...j,status:j.status??{state:'PENDING',attempts:0,nextAt:0,recovered:true}}))
    .sort((a,b)=>a.batch.capturedAt.localeCompare(b.batch.capturedAt));
}
function snapshot(root){
  const expected=Object.fromEntries(FILES.map(p=>[p,digest(readBytes(inside(root,p)))]));
  const raw=readBytes(inside(root,'库/②模糊/条目.jsonl'))?.toString('utf8')??'';
  const state=stateOf(root),reflections=readJson(inside(root,'_状态/运行时/reflections.json'),initialReflections());
  const entries=raw.split(/\r?\n/).filter(l=>l.trim()).map(JSON.parse);
  const representations=reconstructionStore(root),historyPins={};
  if(representations?.anchorTierHistory?.length)for(const entry of entries){
    const pin=pinnedAnchorView(entry,representations);
    if(pin)historyPins[entry.id]=pin;
  }
  const projection=groupProjection(root,config(root),entries);
  Object.assign(historyPins,projection.contextPins);
  const corrected=Object.keys(historyPins).length?{historyPins,historyPinKey:hash(json(Object.entries(historyPins).map(([id,p])=>[id,p.decisionId])))}:{};
  const working=published(root,{budgetChars:CHAR_BUDGET.total});
  if(corrected.historyPinKey&&working?.view&&!working.viewError){
    const candidates=[...working.view.items,...(working.view.pool??[]),...(working.view.coverage??[])];
    if(candidates.every(row=>!historyPins[row.entryId]||row.granularity?.decisionId===historyPins[row.entryId].decisionId))corrected.workingMemoryPinKey=corrected.historyPinKey;
  }
  return {expected,state,reflections,representations,...projection,publishedIds:working?.view?.items?.map(item=>item.entryId)??[],ownerLibrary:isOwnerLibrary(config(root)),workingMemory:working?.files?.['库/②模糊/②模糊.md']??null,workingMemoryCommit:working?.commitId??null,incidentLabels:incidentLabels(root,state,reflections),entries,relation:readJson(inside(root,'_状态/关系.json'),null),adaptation:readBytes(inside(root,'_状态/适应层.md'))?.toString('utf8')??'# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n',...corrected};
}
export async function drain(root,{generate,review,cacheContext,groupPersona,generatedDraftSchema,author,signal,maxJobs=1,now=Date.now}={}){
  if(typeof generate!=='function'||typeof review!=='function'||!author)throw Error('controlled generator, independent review call and author required');
  const completed=[];
  for(let i=0;i<maxJobs;i++){
    const claim=withLibraryLock(root,()=>{
      recover(root);const c=config(root);if(!c)throw Error('runtime disabled');
      assertIdentity(root,c);
      const j=runnable(root,{now:now()})[0];
      if(!j)return null;
      const token=randomUUID(),status={...j.status,state:'RUNNING',token,lastAttempt:token,attempts:j.status.attempts+(j.status.state==='RUNNING'?0:1),nextAt:now()+180000};
      if(status.revision?.evidenceHash&&status.revision.evidenceHash!==hash(json(j.batch)))status.revision=null;
      if(status.repairContext)status.repairContext=retainedRepairContext(status,j.batch);
      const current=snapshot(root);
      atomic(path.join(jobDir(root,j.batch.id),'status.json'),json(status));
      atomic(path.join(jobDir(root,j.batch.id),'attempts',token,'claim.json'),json({at:new Date(now()).toISOString(),batchId:j.batch.id,prefixHash:j.batch.prefixHash,status,...(current.historyPinKey?{historyPinKey:current.historyPinKey}:{})}));
      return {batch:j.batch,status,token,snapshot:current};
    });
    if(!claim)break;
    const {token}=claim,dir=jobDir(root,claim.batch.id),audit=path.join(dir,'attempts',token);
    const admission={newAdmission:generatedDraftSchema!==undefined,ownerLibrary:claim.snapshot.ownerLibrary,reflections:claim.snapshot.reflections,groupNames:claim.snapshot.groupNames};
    let batch=claim.batch,candidate=null,verdict=null,machineValidated=false,semanticRejected=false;
    try{
      signal?.throwIfAborted();
      if(batch.libraryId!==config(root).libraryId)throw Object.assign(Error('foreign queued library identity'),{code:'REJECTED'});
      batch=verifyBatch(batch,config(root));atomic(path.join(audit,'evidence.json'),json(batch));
      const accepted=readJson(path.join(dir,'accepted.json'),null);
      const pinKey=claim.snapshot.historyPinKey;
      const sameHistory=accepted?.historyPinKey===pinKey;
      const historyFor=d=>reviewHistoryKey(d,claim.snapshot.entries);
      const needsModel=d=>!!historyFor(d)||needsIndependentReview(batch,d,batch.transport?.kind==='qq-channel'&&batch.transport.group===true&&d.events.some(e=>e.memory)
        ?{personaPresets:claim.snapshot.state.identity.personaPresets,personaText:groupPersona?.(batch)??readBytes(inside(root,'库/①人格.md'))?.toString('utf8')??''}:{});
      // A pre-upgrade acceptance is not a review under the current contract.
      // Only pending work is reconsidered. Completed receipts stay immutable.
      let draft=null;
      if(accepted?.reviewContract===REVIEW_CONTRACT&&sameHistory&&!claim.status.forceGenerate&&!claim.status.revision&&!claim.status.reviewRetry&&
        accepted.prefixHash===batch.prefixHash&&accepted.evidenceHash===hash(json(batch))&&accepted.draftHash===hash(json(accepted.draft))&&accepted.verdict?.accept===true){
        try{
          validateDraft(batch,accepted.draft,admission);
          verdict=validateVerdict(accepted.verdict,{draft:accepted.draft});
          if(accepted.incidentHistoryKey===historyFor(accepted.draft)&&
            (![GROUP_MACHINE_REASON,MAIN_MACHINE_REASON].includes(verdict.reason)||!needsModel(accepted.draft)))draft=accepted.draft;
        }catch{/* Revalidate a current candidate and obtain a fresh independent decision. */}
      }
      if(draft){
        candidate=draft;
        try{validateObservations(batch,draft,claim.snapshot.reflections);validateHistoryReferences(draft,claim.snapshot.entries);machineValidated=true;}catch(e){throw Object.assign(e,{code:'REVISION'});}
      }
      if(!draft){
        const empty=batch.humanCount===0;
        // A format/transport failure in review does not invalidate a good draft.
        // Reuse only under the exact evidence, semantic snapshot and retry epoch;
        // all machine checks and a NEW independent review still run below.
        const semanticContext=cacheContext?.({batch,snapshot:claim.snapshot,revision:claim.status.revision})??null;
        const binding=hash(json({evidence:batch,snapshot:claim.snapshot,revision:claim.status.revision??null,epoch:claim.status.cacheEpoch??null,semanticContext}));
        const validated=readJson(path.join(dir,'validated.json'),null);
        const reusable=validated?.binding===binding&&validated.draftHash===hash(json(validated.draft));
        // A legacy cached draft has no binding to its review. Review it again.
        const retryRef=claim.status.reviewRetry;
        let retryCandidate=null;
        if(!claim.status.forceGenerate&&!claim.status.revision&&retryRef){
          if(typeof retryRef.attempt!=='string'||!/^[a-f0-9-]{36}$/.test(retryRef.attempt))throw Object.assign(Error('invalid review retry attempt identity'),{code:'REVIEW_FORMAT'});
          const prior=path.join(dir,'attempts',retryRef.attempt);
          if(readJson(path.join(prior,'claim.json'),null)?.historyPinKey===pinKey){
            retryCandidate=readJson(path.join(prior,'candidate.json'),null);
            if(!retryCandidate||hash(json(retryCandidate))!==retryRef.draftHash||hash(json(claim.batch))!==retryRef.evidenceHash)throw Object.assign(Error('review retry candidate or evidence changed; no cached verdict accepted'),{code:'REVIEW_FORMAT'});
          }
        }
        const sameAcceptedSource=sameHistory&&accepted?.prefixHash===batch.prefixHash&&accepted.evidenceHash===hash(json(batch))&&accepted.draftHash===hash(json(accepted.draft));
        const previousCandidate=sameAcceptedSource&&!claim.status.forceGenerate&&!claim.status.revision&&!retryRef?accepted.draft:null;
        candidate=empty?{schema:1,review:'范围内无真人新消息，只推进机械审阅范围',events:[],patterns:[],observations:[],relation:{delta:0,why:'无真人新证据',citations:[]}}:reusable?validated.draft:retryCandidate??previousCandidate;
        if(!empty&&candidate){
          // A cached pre-upgrade candidate must satisfy today's admission gates.
          // If it cannot, regenerate from the same fixed source.
          try{
            if(generatedDraftSchema!==undefined&&candidate.schema!==generatedDraftSchema)throw Error('legacy candidate');
            validateDraft(batch,candidate,admission);
          }catch{candidate=null;}
        }
        if(candidate&&retryCandidate&&!reusable)atomic(path.join(audit,'generation-reused.json'),json({attempt:retryRef.attempt,draftHash:retryRef.draftHash,reason:'explicit review-format retry; current machine checks and new independent review required'}));
        if(candidate&&reusable)atomic(path.join(audit,'generation-reused.json'),json({attempt:validated.attempt,binding,draftHash:validated.draftHash}));
        const generated=!candidate;
        if(generated)candidate=await generate({batch,snapshot:claim.snapshot,revision:claim.status.revision,signal,auditDir:audit});
        atomic(path.join(audit,'candidate.json'),json(candidate));
        try {
          if(generated&&generatedDraftSchema!==undefined&&candidate?.schema!==generatedDraftSchema)throw Error('new maintenance draft requires schema:'+generatedDraftSchema+' with anchors.schema:2 for every non-null memory; legacy schema is only for previously stored drafts, not new generation');
          validateDraft(batch,candidate,admission);validateObservations(batch,candidate,claim.snapshot.reflections);validateHistoryReferences(candidate,claim.snapshot.entries);machineValidated=true;
        }catch(e){throw Object.assign(e,{code:'REVISION'});}
        atomic(path.join(dir,'validated.json'),json({binding,draftHash:hash(json(candidate)),draft:candidate,attempt:token}));
        signal?.throwIfAborted();
        const formatFeedback=claim.status.errorCode==='REVIEW_FORMAT'&&/^(?:invalid independent review:|review response is not one valid JSON object:)/.test(claim.status.error)?claim.status.error:null;
        if(empty)verdict={accept:true,reason:'mechanical empty-human-range review'};
        else if(needsModel(candidate))verdict=await review({batch,snapshot:claim.snapshot,draft:candidate,signal,auditDir:audit,formatFeedback});
        else verdict={accept:true,reason:batch.transport?.kind==='qq-channel'?GROUP_MACHINE_REASON:MAIN_MACHINE_REASON};
        atomic(path.join(audit,'review.json'),json(verdict));
        verdict=validateVerdict(verdict,{draft:candidate});
        if(!verdict.accept){semanticRejected=true;throw Object.assign(Error('semantic review rejected: '+verdict.reason),{code:'REVISION'});}
        // Never cache an acceptance that contradicts a direct user statement.
        assertPreferenceConsistency(batch,candidate);
        withLibraryLock(root,()=>{
          const status=readJson(path.join(dir,'status.json'));if(status.token!==token)throw Object.assign(Error('lease superseded'),{code:'RETRY'});
          atomic(path.join(dir,'review.json'),json(verdict));atomic(path.join(dir,'draft.json'),json(candidate));
          atomic(path.join(dir,'accepted.json'),json({reviewContract:REVIEW_CONTRACT,incidentHistoryKey:historyFor(candidate),prefixHash:batch.prefixHash,evidenceHash:hash(json(batch)),draftHash:hash(json(candidate)),draft:candidate,verdict,attempt:token,...(pinKey?{historyPinKey:pinKey}:{})}));
          atomic(path.join(dir,'status.json'),json({...status,revision:null,repairContext:null,reviewRetry:null,reviewFormatFailures:0,forceGenerate:false,errorCode:null}));
        });draft=candidate;
      }
      candidate??=draft;
      signal?.throwIfAborted();
      withLibraryLock(root,()=>{
        recover(root);const status=readJson(path.join(dir,'status.json'));if(status.token!==token)throw Object.assign(Error('lease superseded'),{code:'RETRY'});
        const active=config(root);
        if(!batchEnabled(active,batch)||duplicateSourceIds(sourceFiles(active,projectKey,{issues:[]})).has(batch.sessionId))throw Object.assign(Error('workspace disabled or conflicting source appeared during maintenance'),{code:'SCOPE_CHANGED'});
        if(hash(json(queuedEvidence(dir)))!==hash(json(claim.batch)))throw Object.assign(Error('evidence revision superseded this lease'),{code:'RETRY'});
        const rechecked=verifyBatch(claim.batch,active);
        if(json(rechecked.transport?.botMemberIds??[])!==json(batch.transport?.botMemberIds??[]))throw Object.assign(Error('group bot policy changed during maintenance'),{code:'RETRY'});
        const current=snapshot(root);
        if(current.historyPinKey!==pinKey||reviewHistoryKey(draft,current.entries)!==historyFor(draft))throw Object.assign(Error('reviewed memory projection changed before commit; obtain a new independent review'),{code:'RETRY'});
        const currentSource=readSource(batch.sourcePath,config(root));
        if(currentSource.classification.kind!=='main'||hash(currentSource.prefix(batch.throughSeq))!==batch.prefixHash)throw Object.assign(Error('source changed before commit'),{code:'REJECTED'});
        // Reuse the SAME validated semantic decision after a harmless competing
        // commit; source cursor and immutable identities are checked by reduce.
        if(current.state.receipts[batch.id]){atomic(path.join(dir,'status.json'),json({...status,state:'DONE',nextAt:0}));return;}
        let predecessor=null;
        if(!batch.repair&&!followsRange(current.state.cursors[batch.sessionId],batch)){
          const position=dispatchOrder(current.state,pending(root),active.maxAttempts).get(batch.id);
          if(!position||position.blockedBy||!position.predecessor||hash(currentSource.prefix(batch.fromSeq-1))!==batch.previousPrefixHash)
            throw Object.assign(Error('paused predecessor no longer permits this disjoint range'),{code:'RETRY'});
          predecessor=position.predecessor;
        }
        assertPreferenceConsistency(batch,draft);
        let prepared;
        try{prepared=reduce(current,batch,draft,{now:now(),author:typeof author==='function'?author():author,verdict,predecessor});}catch(e){throw Object.assign(e,{code:e.code??'REVISION'});}
        if(!batch.repair&&prepared.cursor?.throughSeq>batch.throughSeq&&hash(currentSource.prefix(prepared.cursor.throughSeq))!==prepared.cursor.prefixHash)
          throw Object.assign(Error('previously settled tail no longer matches the source'),{code:'REJECTED'});
        commit(root,{key:'batch:'+batch.id,changes:prepared.files,expected:current.expected,view:prepared.view,shards:prepared.shards});
        atomic(path.join(dir,'status.json'),json({...status,state:'DONE',nextAt:0,error:null,revision:null,repairContext:null}));
      });completed.push(batch.id);
      atomic(path.join(audit,'outcome.json'),json({state:'DONE',at:new Date(now()).toISOString()}));
    }catch(e){
      atomic(path.join(audit,'outcome.json'),json({code:e.code??e.name,error:e.message,at:new Date(now()).toISOString()}));
      withLibraryLock(root,()=>{
        const status=readJson(path.join(dir,'status.json'));
        const aborted=e.name==='AbortError';
        // A malformed verdict is a reviewer failure after machine admission. Retry
        // the validated draft with separate, bounded review and business budgets.
        const reviewFormat=machineValidated&&e.code==='REVIEW_FORMAT';
        const attempts=aborted||reviewFormat?Math.max(0,status.attempts-1):status.attempts;
        const reviewFormatFailures=(aborted||reviewFormat?status.reviewFormatFailures??0:0)+(reviewFormat?1:0);
        const used=reviewFormat?reviewFormatFailures:attempts;
        const exhausted=!aborted&&used>=config(root).maxAttempts;
        // An accepting semantic verdict must not replace a later machine error.
        const feedback=verdict?.accept!==true&&typeof verdict?.reason==='string'&&verdict.reason.trim()?verdict.reason:e.message;
        const repairContext=retainedRepairContext(status,claim.batch);
        if(machineValidated&&candidate)repairContext.lastValidatedDraft=structuredClone(candidate);
        if(machineValidated&&semanticRejected)repairContext.semanticFeedback={draftHash:hash(json(candidate)),reason:verdict.reason,...(Array.isArray(verdict.findings)?{findings:structuredClone(verdict.findings)}:{})};
        if(status.token===token)atomic(path.join(dir,'status.json'),json({...status,repairContext,state:e.code==='REJECTED'?'REJECTED':exhausted?'PAUSED':e.code==='REVISION'?'REVISING':'PENDING',attempts,reviewFormatFailures,nextAt:now()+Math.min(60000,1000*2**used),error:e.message,errorCode:e.code??e.name,revision:e.code==='REVISION'?revisionFeedback(status,claim.batch,candidate,feedback,repairContext):status.revision??null}));
      });
      if(e.code==='CONFLICT')throw e;
    }
  }
  return completed;
}
export function status(root){
  const c=config(root),jobs=c?pending(root):[],state=c?stateOf(root):null;
  const conflicts=c?new Set(duplicateSourceIds(sourceFiles(c,projectKey,{issues:[]})).keys()):new Set();
  const order=c?dispatchOrder(state,jobs,c.maxAttempts):new Map();
  return {enabled:!!c,libraryId:c?.libraryId,workspaces:c?workspaceBindings(c):[],workspaceRevision:c?.workspaceRevision,published:published(root)?.commitId,pending:jobs.map(j=>({id:j.batch.id,sessionId:j.batch.sessionId,workspaceId:j.batch.workspaceId??'primary',fromSeq:j.batch.fromSeq,throughSeq:j.batch.throughSeq,...j.status,blockedBy:!batchEnabled(c,j.batch)?'WORKSPACE_DISABLED':conflicts.has(j.batch.sessionId)?'SESSION_ID_CONFLICT':j.batch.repair?(supplementReady(state,j.batch)?null:'source-gap'):order.get(j.batch.id).blockedBy})),discovery:readJson(path.join(runtimeDir(root),'discovery.json'),null)};
}

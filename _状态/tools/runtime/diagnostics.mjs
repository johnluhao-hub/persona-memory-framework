import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {config,hash,json,inside,runtimeDir} from './storage.mjs';
import {CODE_FILES} from './code-manifest.mjs';
import {codeSourceRoot} from './code-source.mjs';
import {published} from './transaction.mjs';
import {budgetReport} from './budget-observation.mjs';
import {queuedEvidence,queuedStatus,validateSupplement} from './qq-evidence-repair.mjs';
import {dispatchOrder} from './scheduler.mjs';
import {qqOwnerBindingStatus} from './qq-owner.mjs';
import {REPRESENTATIONS,validateRepresentations} from './reconstruction.mjs';
import {reconstructionStatus} from './reconstruction-jobs.mjs';
import {canPromote,effectiveObservation} from './maintenance-contract.mjs';
import {inspectFactContext,readFactState,factStatePath,isLegacyFactError} from './fact-context.mjs';
import {loadProjects,projectFactRoot} from '../task-context.mjs';
import {publicationReport} from './publication-audit.mjs';

const JOB=/^ev-[a-f0-9]{64}$/;
const short=e=>String(e?.message??e).replace(/[\r\n]+/g,' ').slice(0,400);
// This inspector never enters a write lock, recovers a transaction or calls a model.
export function doctor(root,{deep=false,now=Date.now(),pidAlive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}}}={}){
  const checks=[],watched=new Map(),rt=runtimeDir(root);
  const add=(id,status,summary,evidence={},nextAction=null)=>checks.push({id,status,summary,evidence,nextAction});
  const read=(file,optional=false)=>{
    if(!fs.existsSync(file)){watched.set(file,null);if(optional)return null;throw Error('missing file: '+file);}
    const bytes=fs.readFileSync(file);watched.set(file,hash(bytes));return JSON.parse(bytes.toString('utf8'));
  };
  const result=()=>{
    const unstable=[...watched].filter(([p,h])=>{try{return (fs.existsSync(p)?hash(fs.readFileSync(p)):null)!==h;}catch{return true;}}).map(([p])=>p);
    if(unstable.length){
      for(const c of checks)if(!['config','deployment'].includes(c.id)){c.status='pending';c.summary='Files changed while reading; rerun this read-only inspection.';}
      add('snapshot','pending','Concurrent writes observed; this report cannot certify a consistent snapshot.',{files:unstable});
    }
    const counts=Object.fromEntries(['ok','notice','pending','warn','error'].map(s=>[s,checks.filter(c=>c.status===s).length]));
    const overall=counts.error?'error':counts.warn?'warn':counts.pending?'pending':'ok';
    return {schema:1,mode:'read-only',at:new Date(now).toISOString(),deep,overall,ok:overall==='ok',counts,checks,next:checks.find(c=>['error','warn','pending'].includes(c.status))?.nextAction??null};
  };
  let c,state,pointer,bundle;
  try{
    // Reject a linked config leaf before config() reads it.
    inside(root,'_状态/runtime-config.json');
    read(path.join(root,'_状态/runtime-config.json'),true);c=config(root);
    read(inside(root,'_状态/运行时/workspaces.json'),true);
    if(!c){add('config','pending','Runtime is not enabled; no library was initialized by this command.',{},'Configure this library explicitly before enabling its runtime.');return result();}
    add('config','ok','Library identity and authorized workspace registry are valid.',{libraryId:c.libraryId,workspaceRevision:c.workspaceRevision,workspaces:c.workspaces.map(w=>({id:w.id,enabled:w.enabled,projectId:w.projectId}))});
  }catch(e){add('config','error',short(e),{},'Inspect _状态/runtime-config.json and the workspace registry.');return result();}
  let factRootsHealthy=false;
  try{
    const roots=new Set(c.workspaces.filter(w=>w.enabled).map(w=>path.resolve(w.factRoot)));
    for(const p of loadProjects(root))roots.add(projectFactRoot(root,p));
    factRootsHealthy=true;
    for(const factRoot of roots){
      try{
        read(factStatePath(root,factRoot),true);
        const prior=readFactState(root,c.libraryId,factRoot),current=inspectFactContext(factRoot,{previous:prior,now:new Date(now)});
        if(current.mode==='error')factRootsHealthy=false;
        add('fact-index:'+hash(factRoot).slice(0,12),current.mode==='ready'?'ok':current.mode==='uninitialized'?'notice':'warn',
          current.mode==='ready'?'Current fact index is readable.':current.message,
          {factRoot,mode:current.mode,code:current.code,observedAt:prior?.at??null,lastError:prior?.lastError??null},
          current.mode==='error'?'Inspect the named project sources; do not create empty templates or remove historical diagnostics to hide the issue.':null);
      }catch(e){factRootsHealthy=false;add('fact-index:'+hash(factRoot).slice(0,12),'warn',short(e),{factRoot},'Inspect this fact root and its observation record; no repair was performed.');}
    }
  }catch(e){factRootsHealthy=false;add('fact-index','warn',short(e),{},'Inspect authorized project facts; the read-only inspector did not initialize any files.');}
  for(const w of c.workspaces.filter(w=>w.enabled&&w.sourceGate?.kind==='qq-owner-private')){
    const binding=qqOwnerBindingStatus(w.sourceGate,c.libraryId);
    add('qq-owner-binding',binding.ready?'ok':'error',binding.ready?'Authenticated QQ owner role and runtime grant agree.':binding.reason,{workspaceId:w.id,...binding},binding.ready?null:'Keep foreign sessions excluded; explicitly refresh the same-persona owner grant after checking the bridge role and manifest.');
  }
  try{
    state=read(inside(root,'_状态/运行时/state.json'));
    if(state.identity?.libraryId!==c.libraryId||!state.cursors||!state.receipts||!state.watermarks)throw Error('state identity or required maps do not match the configured library');
    const mismatches=[];
    for(const [sid,cursor] of Object.entries(state.cursors))for(const layer of ['memory','relation','reflection','view']){
      // Installation cutoffs intentionally have no processed watermark.
      const w=state.watermarks[layer]?.[sid];
      if(w===undefined&&state.excludedAtInstall?.[sid]?.throughSeq===cursor.throughSeq)continue;
      if(json(w)!==json(cursor))mismatches.push({sessionId:sid,layer});
    }
    add('watermarks',mismatches.length?'error':'ok',mismatches.length?'Processed watermarks disagree with source cursors.':'Processed watermarks agree; installation cutoffs remain distinct.',{cursors:Object.keys(state.cursors).length,receipts:Object.keys(state.receipts).length,mismatches},mismatches.length?'Inspect state.json and existing commit plans; do not edit a watermark by hand.':null);
  }catch(e){add('watermarks','error',short(e),{},'Inspect state.json and commit evidence without running recovery automatically.');}
  try{
    pointer=read(inside(root,'_状态/运行时/current.json'),true);
    if(!pointer)add('publication','pending','No complete publication exists yet.',{},'Wait for an authorized first commit; this inspector does not create one.');
    else{
      if(!/^[a-f0-9]{64}$/.test(pointer.id))throw Error('invalid publication pointer');
      read(inside(root,'_状态/运行时/published/'+pointer.id+'.json'));
      bundle=published(root,{now});
      if(!bundle?.commitId||bundle.viewError)throw Error(bundle?.viewError??'publication cannot be read');
      const dropped=bundle.viewRender?.coverageDropped??0;
      add('publication','ok','Complete publication is readable with the current reader.',{id:pointer.id,commitId:bundle.commitId,viewSchema:bundle.view?.schema??null,shards:bundle.view?.shards?.count??0});
      const relationship=bundle.relationProjection,unavailable=!!bundle.relationViewError||!['complete','bounded'].includes(relationship?.mode);
      add('relationship',unavailable?'warn':relationship.mode==='bounded'?'notice':'ok',unavailable?'Relationship display is unavailable; current state was not fabricated.':relationship.mode==='bounded'?'Relationship history is a bounded same-generation projection.':'Relationship display contains the complete supplied history.',relationship??{},unavailable||relationship.mode==='bounded'?'Use the same-generation relationship history reader; never write a projection back.':null);
      if(dropped)add('coverage','notice','Bounded candidate coverage is a declared limitation, not an adapter crash.',{code:'COVERAGE',unrepresented:dropped},'Use source/topic lookup for omitted candidates; do not rewrite the ledger.');
    }
  }catch(e){add('publication','error',short(e),{},'Inspect the named published bundle and its hashes; do not repair it from this command.');}
  try{
    const activity=publicationReport(root,{limit:deep?8:1});
    add('publication-activity',activity.status==='pending'?'pending':activity.issues.length?'warn':'notice',activity.conclusion,activity,
      activity.issues.length?'Inspect the named immutable evidence; do not infer a loop from identical persona text or edit parent links.':null);
  }catch(e){add('publication-activity','warn',short(e),{},'Inspect publication evidence without changing the publication pointer or receipts.');}
  try{
    const loaded=read(inside(root,'_状态/运行时/adapter-loaded.json'),true);
    if(!loaded)add('deployment','pending','No actual adapter load receipt exists.',{},'Load the configured DSH adapter, then verify its new receipt.');
    else{
      if(loaded.libraryId!==c.libraryId||path.resolve(loaded.root)!==path.resolve(root))throw Error('adapter receipt belongs to another library');
      const moduleFile=fileURLToPath(loaded.moduleUrl),suffix=path.join('_状态','tools','runtime','dsh-adapter.mjs');
      if(!moduleFile.endsWith(suffix))throw Error('unexpected adapter module URL');
      const release=path.resolve(path.dirname(moduleFile),'../../..'),version=path.basename(release);
      if(!/^[a-f0-9]{64}$/.test(version)||path.basename(path.dirname(release))!=='releases'||path.basename(path.resolve(release,'../..'))!=='dsh-persona-runtime')throw Error('adapter URL is not an immutable runtime release');
      const code=read(path.join(release,'CODE.json'));
      if(code.version!==version||hash(json(code.files))!==version)throw Error('installed code manifest hash mismatch');
      const sourceRoot=codeSourceRoot(root,loaded,read),corrupt=[],drift=[],missing=[];
      for(const rel of CODE_FILES){
        if(!code.files[rel]){missing.push(rel);continue;}
        const deployed=inside(release,'_状态/tools/'+rel),source=inside(sourceRoot,'_状态/tools/'+rel);
        if(hash(fs.readFileSync(deployed))!==code.files[rel])corrupt.push(rel);
        if(hash(fs.readFileSync(source))!==code.files[rel])drift.push(rel);
      }
      add('deployment',corrupt.length?'error':missing.length||drift.length?'warn':'ok',corrupt.length?'Immutable installed code was changed.':missing.length||drift.length?'Working source and the loaded release differ.':'Loaded release and source code hashes agree.',{version,pid:loaded.pid,instanceId:loaded.instanceId,loadedAt:loaded.at,files:Object.keys(code.files).length,corrupt,drift,missing},corrupt.length?'Preserve the installed files and investigate their modification.':missing.length||drift.length?'Deploy the reviewed source through the normal installer, then verify adapter-loaded.json.':null);
      const alive=Number.isSafeInteger(loaded.pid)&&loaded.pid>0&&pidAlive(loaded.pid);
      add('host',alive?'ok':'warn',alive?'Recorded process ID responds; port ownership and behavior are not certified by this check.':'Recorded adapter process is not present.',{pid:loaded.pid,processPresent:alive,portOwnership:'not_checked'},alive?null:'Inspect the actual DSH process and port before restarting anything.');
    }
  }catch(e){add('deployment','error',short(e),{},'Inspect adapter-loaded.json and the immutable release manifest.');}
  // Queue emptiness does not certify collection. Report the latest observation independently.
  try{
    const discovery=read(inside(root,'_状态/运行时/discovery.json'),true);
    if(discovery){
      if(!Array.isArray(discovery.issues)) throw Error('Missing discovery issue list');
      if(discovery.partialSources>0)add('discovery-tail','warn','A bounded scan left completed turns to collect.',{at:discovery.at,count:discovery.partialSources},'Check the next scan before reporting completion.');
      const codes=discovery.issues.map(i=>String(i?.code??'UNKNOWN').slice(0,64));
      if(codes.length)add('discovery','warn','Source discovery reported issues before enqueue.',{at:discovery.at,count:codes.length,codes:[...new Set(codes)].slice(0,20)},'Inspect discovery.json and source boundaries before judging queue progress.');
    }
  }catch(e){add('discovery','warn','Source discovery could not be checked.',{},'Inspect discovery.json.');}
  try{
    const jobsDir=inside(root,'_状态/运行时/jobs'),ids=fs.existsSync(jobsDir)?fs.readdirSync(jobsDir).filter(id=>JOB.test(id)):[];
    if(ids.length>5000)throw Error('queue exceeds bounded inspection limit (5000 jobs)');
    const counts={},blocked=[],inconsistent=[],details=[],legacyBindings=[],ranges=new Map(),unfinished=[];
    for(const id of ids){
      const dir=inside(root,'_状态/运行时/jobs/'+id),reader={read:(p,fallback)=>read(inside(root,path.relative(root,p).replace(/\\/g,'/')),true)??fallback};
      const status=queuedStatus(dir,reader),e=queuedEvidence(dir,reader);
      const s=status?.state??'MISSING';counts[s]=(counts[s]??0)+1;
      if(!status||!e){inconsistent.push({id,reason:'incomplete job files'});continue;}
      if(e.libraryId!==c.libraryId)inconsistent.push({id,reason:'foreign queued library'});
      let supplemental=false;
      if(e.repair){try{supplemental=validateSupplement(state,e);}catch(error){inconsistent.push({id,reason:'invalid supplement: '+short(error)});}}
      const receipt=state?.receipts?.[id];
      if((s==='DONE')!==!!receipt)inconsistent.push({id,reason:'DONE/receipt mismatch'});
      if(receipt&&deep){
        const accepted=read(inside(root,'_状态/运行时/jobs/'+id+'/accepted.json'),true);
        const fields=['draftHash','evidenceHash','prefixHash'],missing=fields.filter(k=>typeof receipt[k]!=='string');
        const wrong=!accepted||accepted.verdict?.accept!==true||hash(json(accepted.draft))!==accepted.draftHash||
          fields.some(k=>typeof receipt[k]==='string'&&accepted?.[k]!==receipt[k]);
        if(wrong&&(!missing.length||accepted))inconsistent.push({id,reason:'accepted draft/receipt binding mismatch'});
        else if(missing.length)legacyBindings.push({id,missing,verification:'partial legacy receipt; not certified as fully bound'});
      }
      if(!receipt){
        if(!supplemental)unfinished.push({batch:e,status});
        if(['PAUSED','REJECTED','REVISING','RUNNING'].includes(s)){
          const draft=status.revision?.previousDraft,obs=new Set((draft?.observations??[]).map(o=>o.key));
          const collisions=(draft?.patterns??[]).filter(p=>p.polarity==='support'&&obs.has(p.key)).map(p=>p.key);
          details.push({id,state:s,attempts:status.attempts,error:short(status.error??''),evidencePath:path.join(jobsDir,id,'status.json'),diagnosis:collisions.length?'The same draft proposes support and an independent observation of the same rule.':null,supportObservationCollisions:collisions});
        }
      }
      if(!supplemental){if(!ranges.has(e.sessionId))ranges.set(e.sessionId,[]);ranges.get(e.sessionId).push({id,from:e.fromSeq,to:e.throughSeq});}
    }
    for(const [sid,rows] of ranges){rows.sort((a,b)=>a.from-b.from);for(let i=1;i<rows.length;i++)if(rows[i].from<=rows[i-1].to)inconsistent.push({sessionId:sid,reason:'overlapping queued ranges'});}
    const order=dispatchOrder(state,unfinished,c.maxAttempts);
    for(const {batch} of unfinished){
      const blocker=order.get(batch.id)?.blockedBy;
      if(blocker)blocked.push({id:batch.id,sessionId:batch.sessionId,fromSeq:batch.fromSeq,blockedBy:blocker,expectedFrom:(state.cursors[batch.sessionId]?.throughSeq??-1)+1});
    }
    const waiting=(counts.PAUSED??0)+(counts.REJECTED??0),pending=ids.length-(counts.DONE??0);
    add('queue',inconsistent.length?'error':waiting?'warn':pending?'pending':'ok',inconsistent.length?'Queue consistency checks failed.':waiting?'Paused or rejected ranges require review; no job was retried.':pending?'Maintenance has unfinished ranges.':'No unfinished queued ranges.',{counts,blocked,details,inconsistent},inconsistent.length?'Inspect the listed job and receipt files.':waiting?'Read the listed status/revision evidence and resolve the cause through the formal workflow.':pending?'Wait for the active maintenance attempt; do not reset its lease.':null);
    if(legacyBindings.length)add('receipt-bindings','pending','Historical receipts lack fields introduced by newer formats; existing hashes are checked, missing bindings remain unverified.',{count:legacyBindings.length,receipts:legacyBindings},'Keep legacy receipts intact; inspect original commit evidence without fabricating missing hashes.');
  }catch(e){add('queue','error',short(e),{},'Inspect the job directory and the specific unreadable file.');}
  try{
    const dir=inside(root,'_状态/运行时/commits'),prepared=[];
    for(const n of fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)):[]){
      const p=read(path.join(dir,n));if(p.status==='PREPARED')prepared.push({id:p.id,key:p.key});
    }
    add('recovery',prepared.length?'warn':'ok',prepared.length?'Prepared transactions await recovery; this inspector did not replay them.':'No prepared transactions await recovery.',{prepared},prepared.length?'Preserve the plans and use the existing recovery workflow after inspecting conflicts.':null);
    const notice=read(inside(root,'_状态/运行时/adapter-error.json'),true);
    const durability=read(inside(root,'_状态/运行时/durability.json'),true),loaded=read(inside(root,'_状态/运行时/adapter-loaded.json'),true);
    const currentBarrier=durability?.schema===1&&durability.libraryId===c.libraryId&&durability.instanceId===loaded?.instanceId&&durability.pid===loaded?.pid&&
      Number.isFinite(Date.parse(durability.at))&&Date.parse(durability.at)>=Date.parse(loaded?.at)&&Array.isArray(durability.owners)&&durability.owners.length>0&&
      durability.owners.every(r=>typeof r.sessionId==='string'&&r.ok===true);
    if(durability)add('durability',currentBarrier?'ok':'warn',currentBarrier?'Current host source durability barriers passed; this does not prove earlier failures never occurred.':'Durability evidence is failed, incomplete, or belongs to another host.',durability,currentBarrier?null:'Inspect per-session failure codes; never bypass the SDK flush barrier.');
    if(notice){
      const legacyFact=isLegacyFactError(notice)&&factRootsHealthy;
      const legacyFlush=/^DSH persistence durability listener missing(?: or all source flushes failed)?$/.test(notice.error??'');
      const knownFailureResolved=notice.code==='FLUSH_FAILED'&&durability?.lastFailure?.at&&Date.parse(durability.lastFailure.at)<=Date.parse(durability.at)&&durability.lastFailure.owners?.length>0&&durability.lastFailure.owners.every(f=>durability.owners.some(r=>r.sessionId===f.sessionId&&r.ok));
      const priorFlush=currentBarrier&&Date.parse(durability.at)>Date.parse(notice.at)&&(legacyFlush||knownFailureResolved);
      const informational=notice.code==='COVERAGE'||legacyFact||priorFlush;
      add('adapter-message',informational?'notice':'warn',notice.code==='COVERAGE'?'Legacy error filename contains a coverage notice.':legacyFact?'Retained legacy fact-index warning; current authorized fact roots were checked above.':priorFlush?'Retained earlier flush warning; current host barriers passed. Legacy aggregate errors cannot establish the original failing session or cause.':short(notice.error),
        {code:notice.code,at:notice.at,path:path.join(rt,'adapter-error.json'),historicalFactWarning:legacyFact,currentBarrierAfterWarning:priorFlush,originalCauseKnown:priorFlush?!legacyFlush:undefined},informational?null:'Correlate this historical message with current checks and maintenance.');
    }
    const currentNotice=read(inside(root,'_状态/运行时/adapter-notice.json'),true);
    if(currentNotice)add('adapter-notice','notice',short(currentNotice.error),{code:currentNotice.code,at:currentNotice.at,path:path.join(rt,'adapter-notice.json')});
  }catch(e){add('recovery','error',short(e),{},'Inspect the named commit or diagnostic file.');}
  try{
    const budget=budgetReport(root,{limit:deep?30:10,readAudit:file=>read(file)});
    add('budget',budget.issues.length?'warn':budget.observedRecords?'notice':'pending',budget.observedRecords?'Background maintenance observations are available; inspect outcomes, not only completion counts.':'No live stream metrics exist yet; old outputs cannot establish reasoning usage.',budget,'Use persona-runtime.mjs budget for the bounded recent observation window.');
  }catch(e){add('budget','warn',short(e),{},'Inspect the named attempt audit without retrying the job.');}
  try{
    const db=read(inside(root,REPRESENTATIONS),true);
    if(db){
      validateRepresentations(db);if(db.libraryId!==c.libraryId)throw Error('reconstruction owner mismatch');
      const dir=inside(root,'_状态/运行时/reconstruction/jobs');
      for(const id of fs.existsSync(dir)?fs.readdirSync(dir).filter(x=>/^[a-f0-9]{64}$/.test(x)):[])read(path.join(dir,id,'status.json'),true);
      read(inside(root,'_状态/运行时/reconstruction/budget.json'),true);
      const s=reconstructionStatus(root,{now}),paused=s.queue.filter(j=>['PAUSED','STALE'].includes(j.state));
      add('reconstruction',s.anchors.invalid?'warn':paused.length?'warn':s.enabled&&s.due?'notice':'ok',s.anchors.invalid?'Invalid anchor admission metadata: original text retained, automatic rewriting held.':!s.enabled?'Content reconstruction is disabled; history is preserved.':paused.length?'Some expression jobs require review; source memory queue is independent.':'Content reconstruction uses reviewed expressions and admission-reviewed anchor prefixes.',{enabled:s.enabled,records:s.records,revoked:s.revoked,due:s.due,paused,budget:s.budget,held:s.held,anchors:s.anchors},s.anchors.invalid?'Inspect the entry and original admission receipt; do not guess anchors or rewrite source text.':paused.length?'Inspect saved candidates/reviews; use reconstruction retry only with an explicit reason.':null);
    }else{
      const s=reconstructionStatus(root,{now});
      if(s.anchors.admitted)add('reconstruction','warn','Approved anchors exist but time-fading configuration is missing.',{anchors:s.anchors,enabled:false,automatic:false},'Initialize anchor reading explicitly with legacy automatic model rewriting disabled.');
    }
  }catch(e){add('reconstruction','error',short(e),{},'Inspect the derivative store and reconstruction audit without changing originals.');}
  try{
    const registry=read(inside(root,'_状态/运行时/reflections.json'),true),rules=Object.values(registry?.patterns??{});
    const unqualifiedActive=rules.filter(p=>p.status==='active'&&!canPromote(p)).map(p=>p.key);
    const assessments=rules.map(p=>({key:p.key,status:p.status,observations:(p.observations??[]).map(o=>effectiveObservation(p,o)).reduce((n,o)=>(n[o.result]=(n[o.result]??0)+1,n),{})}));
    add('behavior',unqualifiedActive.length?'warn':'pending',unqualifiedActive.length?'Active reflection rules lack qualifying behavioral comparison evidence.':'A readable publication and completed jobs do not prove behavior improvement.',{actualNewTurnInjection:'not_checked',longTermAdaptation:'not_checked',unqualifiedActive,assessments},'Preserve originals; independently adjudicate qualification and verify later heldout behavior.');
  }catch(e){add('behavior','error',short(e),{},'Inspect reflection evidence without rewriting history.');}
  return result();
}

import fs from 'node:fs';
import path from 'node:path';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {config,atomic,json,hash,readJson,runtimeDir} from './storage.mjs';
import {warmRecoveryCache} from './transaction.mjs';
import {discover,drain,status} from './scheduler.mjs';
import {readSource} from './source.mjs';
import {workspaceFor} from './workspaces.mjs';
import {projectKey} from '../film-connect.mjs';
import {DRAFT_SYSTEM,REVIEW_SYSTEM,modelInput} from './prompts.mjs';
import {runMaintenancePhase} from './maintenance-flow.mjs';
import {ANCHOR_DRAFT_SCHEMA} from './fuzzy-anchors.mjs';
import {drainReconstruction,reconstructionStatus,reconstructionPersona,requestCapacity} from './reconstruction-jobs.mjs';

const errorData=e=>({message:e?.message??String(e),code:e?.code,name:e?.name});
const fromError=e=>Object.assign(Error(e.message),{code:e.code,name:e.name??'Error'});
// The worker owns disk work, but model calls stay with the existing host SDK,
// credentials, usage observer and cancellation signal. Never terminate a worker
// holding the cross-process library mutex: close only after its run has settled.
export class MaintenanceWorker {
  constructor(root){this.root=root;this.worker=null;this.current=null;this.closed=false;}
  async run(request,{signal,call,onExecutor}){
    signal.throwIfAborted();
    if(this.closed||this.current)throw Error('maintenance worker unavailable or already running');
    if(!this.worker){
      const worker=this.worker=new Worker(new URL('./maintenance-worker.mjs',import.meta.url),{workerData:{root:this.root},execArgv:[]});
      this.exited=new Promise(resolve=>worker.once('exit',resolve));
      worker.on('message',message=>this.message(message));
      worker.on('error',error=>this.current?.reject(error));
      worker.on('exit',code=>{if(this.worker===worker)this.worker=null;if(this.current)this.current.reject(Error('maintenance worker exited: '+code));});
      worker.unref();
    }
    let resolve,reject;const result=new Promise((yes,no)=>{resolve=yes;reject=no;});
    this.current={resolve,reject,call,onExecutor,signal};
    const abort=()=>this.worker?.postMessage({type:'abort',error:errorData(signal.reason)});
    signal.addEventListener('abort',abort,{once:true});
    this.worker.ref();this.worker.postMessage({type:'run',request});
    try{return await result;}
    finally{signal.removeEventListener('abort',abort);this.current=null;this.worker?.unref();}
  }
  message(message){
    const current=this.current;if(!current)return;
    if(message.type==='result')current.resolve(message.value);
    else if(message.type==='error')current.reject(fromError(message.error));
    else if(message.type==='executor')current.onExecutor?.(message.id);
    else if(message.type==='call'){
      Promise.resolve().then(()=>{current.signal.throwIfAborted();return current.call(message.request);})
        .then(value=>this.worker?.postMessage({type:'call-result',id:message.id,value}),error=>this.worker?.postMessage({type:'call-result',id:message.id,error:errorData(error)}));
    }
  }
  async close(){
    if(this.current)throw Error('wait for maintenance before closing its worker');
    this.closed=true;if(!this.worker)return;
    this.worker.ref();this.worker.postMessage({type:'close'});await this.exited;
  }
}

async function maintain(root,request,signal,scanCache,invoke,selectExecutor){
  let lastRun=request.lastRun,modelReady=false,result=[],error=null,summaryValue,reconstruction=null;
  const summary=()=>{
    const s=status(root);
    atomic(path.join(runtimeDir(root),'maintenance-state.json'),json({at:new Date().toISOString(),lastRun,pending:s.pending.map(j=>({id:j.id,state:j.state,blockedBy:j.blockedBy,error:j.error??null})),issues:s.discovery?.issues??[],partialSources:s.discovery?.partialSources??0}));
    return s;
  };
  try{
    lastRun.phase='checking-journal';await warmRecoveryCache(root,{signal});signal.throwIfAborted();
    discover(root,{scanCache,excludedSessionIds:new Set(request.excluded)});summary();
    const c=config(root);let source,header,executor;
    for(const owner of request.owners.filter(a=>!request.excluded.includes(a.id))){
      const workspace=workspaceFor(c,owner.cwd),file=path.join(c.sessionsRoot,projectKey(workspace.workspaceRoot),owner.id,'session.v4.jsonl.zstd');
      if(!fs.existsSync(file))continue;
      const candidate=readSource(file,c),route=candidate.events.filter(e=>e.type==='request/header').at(-1)?.data?.header?.config;
      if(route?.provider&&route?.model){source=candidate;header=route;executor=owner;break;}
    }
    if(!header?.provider||!header?.model){lastRun.phase='waiting-route';}
    else{
      selectExecutor(executor.id);lastRun={...lastRun,agentId:executor.id,routeReady:true,phase:'processing'};modelReady=true;
      const persona=source.events.filter(e=>e.type==='system/message').at(-1)?.data?.message?.content?.filter(b=>b.type==='text').map(b=>b.text).join('\n')??'';
      const batchPersonas=new Map();
      const personaForBatch=batch=>{
        const key=batch.sourcePath+':'+batch.prefixHash;if(batchPersonas.has(key))return batchPersonas.get(key);
        const actual=readSource(batch.sourcePath,config(root));const text=actual.classification.transport?.personaText??persona;batchPersonas.set(key,text);return text;
      };
      const phase=(kind,input)=>runMaintenancePhase(kind,{...input,persona:personaForBatch(input.batch)},request=>
        invoke({config:header,system:request.system,input:JSON.stringify(request.input),
          auditDir:request.pass?path.join(input.auditDir,'history-lookup'):input.auditDir,kind}));
      result=await drain(root,{author:'dsh-'+header.model+'/'+executor.id.replace(/^session-/,''),signal,maxJobs:1,generatedDraftSchema:ANCHOR_DRAFT_SCHEMA,
        cacheContext:input=>hash(DRAFT_SYSTEM+'\n'+REVIEW_SYSTEM+'\n'+JSON.stringify(header)+'\n'+modelInput({...input,persona:personaForBatch(input.batch)})),
        groupPersona:personaForBatch,generate:input=>phase('generation',input),review:input=>phase('review',input)});
      try{
        // Separate maintenance family: a paused rewrite never blocks source cursors.
        const reconstructionPersonaText=reconstructionPersona(root);
        if(reconstructionPersonaText&&request.capacityIds?.length)requestCapacity(root,request.capacityIds,{author:'dsh-render-budget',reason:'same published view omitted these entries by character budget'});
        if(reconstructionPersonaText)lastRun.reconstruction=await drainReconstruction(root,{persona:reconstructionPersonaText,model:header.provider+'/'+header.model,getPersona:()=>reconstructionPersona(root),
          author:'dsh-'+header.model+'/'+executor.id.replace(/^session-/,''),signal,
          invoke:r=>invoke({config:header,system:r.system,input:JSON.stringify(r.input),auditDir:r.auditDir,kind:'reconstruction-'+r.kind})});
      }catch(e){lastRun.reconstruction={error:e.message};}
      lastRun.phase='finished';
    }
  }catch(e){lastRun.phase='error';lastRun.error=e.message;error=errorData(e);}
  finally{summaryValue=summary();try{reconstruction=reconstructionStatus(root);}catch(e){lastRun.reconstruction={error:e.message};}}
  return {result,lastRun,modelReady,error,pending:summaryValue.pending,moreSource:result.length>0&&summaryValue.discovery?.partialSources>0,reconstruction};
}

if(!isMainThread&&workerData?.root){
  const scanCache=new Map(),calls=new Map();let active=null,sequence=0,workspaceRevision;
  parentPort.on('message',message=>{
    if(message.type==='call-result'){
      const waiter=calls.get(message.id);if(!waiter)return;calls.delete(message.id);
      message.error?waiter.reject(fromError(message.error)):waiter.resolve(message.value);
    }else if(message.type==='abort'){active?.abort(fromError(message.error));}
    else if(message.type==='close'){if(active)throw Error('cannot close active maintenance');parentPort.close();}
    else if(message.type==='run'){
      if(active){parentPort.postMessage({type:'error',error:errorData(Error('maintenance already active'))});return;}
      active=new AbortController();const signal=active.signal;
      const invoke=request=>new Promise((resolve,reject)=>{const id=++sequence;calls.set(id,{resolve,reject});parentPort.postMessage({type:'call',id,request});});
      Promise.resolve().then(()=>{
        const revision=config(workerData.root)?.workspaceRevision;
        if(revision!==workspaceRevision){scanCache.clear();workspaceRevision=revision;}
        return maintain(workerData.root,message.request,signal,scanCache,invoke,id=>parentPort.postMessage({type:'executor',id}));
      }).then(value=>parentPort.postMessage({type:'result',value}),error=>parentPort.postMessage({type:'error',error:errorData(error)}))
        .finally(()=>{active=null;});
    }
  });
}

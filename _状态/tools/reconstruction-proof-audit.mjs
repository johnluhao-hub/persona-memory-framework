// Read-only adapter for protocol 9 evidence. Nothing here invokes a model or
// turns an accepted model result into an independent accuracy label.
import {hash,json} from './runtime/storage.mjs';
import {POLICY,REVIEW_SYSTEM,GENERATE_SYSTEM,CANDIDATE_CONTRACT_HASH,decodeCandidate} from './runtime/reconstruction.mjs';
import {decodeProofReview} from './runtime/reconstruction-proof-review.mjs';
import {guardedInput,bindRequirements,linkedInput,partitionReviewInput,legacyPartitionReviewInput,partitionReviewSystem,reviewRepair} from './runtime/reconstruction-proof.mjs';
import {essentialWork,essentialRequest} from './runtime/reconstruction-proof-state.mjs';
import {parseMaintenanceOutput} from './runtime/maintenance-output.mjs';
const HEX=/^[a-f0-9]{64}$/;
const exactPrompt=(actual,expected,suffix)=>actual===expected||(suffix!==null&&actual===expected+'\n'+suffix);
function generationIdentity(input,claim){
 if(input?.binding){const b=input.binding;return !Object.hasOwn(input,'persona')&&!Object.hasOwn(input,'policy')&&Object.keys(b).sort().join(',')==='candidateContractHash,personaHash,policyHash'&&b.personaHash===claim.personaHash&&b.policyHash===claim.policyHash&&b.candidateContractHash===claim.candidateContractHash&&[b.personaHash,b.policyHash,b.candidateContractHash].every(h=>HEX.test(h??''));}
 return typeof input?.persona==='string'&&hash(input.persona)===claim.personaHash&&hash(json(input.policy))===claim.policyHash;
}
export function interruptedGeneration({claim,token,outcome,read,nativeSuffix}){
 if(claim.token!==token||claim.phase!=='candidate'||claim.keys?.length!==1||!HEX.test(claim.keys[0])||outcome.accepted!==0||outcome.failures?.length!==1||outcome.failures[0].key!==claim.keys[0]||claim.candidateContractHash!==CANDIDATE_CONTRACT_HASH)throw Error('incomplete interrupted generation contract');
 for(const p of ['candidate-sources.json','accepted.json','generated.json','proof-review.json','reviewed.json'])if(read(p,false)!==null)throw Error('interrupted generation unexpectedly has a candidate or review');
 const request=read('generation/reconstruction-generation-input.json'),output=read('generation/reconstruction-generation-output.json');read('generation/reconstruction-generation-budget.json');
 if(!exactPrompt(request.system,GENERATE_SYSTEM,nativeSuffix)||!generationIdentity(request.input,claim)||request.input?.jobs?.length!==1||request.input.jobs[0].key!==claim.keys[0]||typeof output.text!=='string'||!['length','max-tokens'].includes(output.finish?.kind))throw Error('interrupted generation source/prompt/output mismatch');
 const error='incomplete maintenance model response: '+JSON.stringify(output.finish);
 if(outcome.failures[0].error!==error)throw Error('claimed generation interruption does not reproduce');
 return {key:claim.keys[0],kind:'generation-response-incomplete',error,reviewAttempted:false,published:false};
}
export function failedGeneration({claim,token,sources,accepted,outcome,read,nativeSuffix}){
 if(claim.token!==token||claim.phase!=='candidate'||claim.keys?.length!==1||!HEX.test(claim.keys[0])||sources.length||accepted.length||outcome.accepted!==0||outcome.failures?.length!==1||outcome.failures[0].key!==claim.keys[0]||claim.candidateContractHash!==CANDIDATE_CONTRACT_HASH)throw Error('incomplete failed generation contract');
 if(read('proof-review.json',false)!==null||read('reviewed.json',false)!==null)throw Error('failed generation unexpectedly has a review');
 const request=read('generation/reconstruction-generation-input.json'),output=read('generation/reconstruction-generation-output.json'),generated=read('generated.json');read('generation/reconstruction-generation-budget.json');
 if(!exactPrompt(request.system,GENERATE_SYSTEM,nativeSuffix)||!generationIdentity(request.input,claim)||request.input?.jobs?.length!==1||request.input.jobs[0].key!==claim.keys[0]||output.finish?.kind!=='stop'||json(parseMaintenanceOutput(output.text,'reconstruction-generation'))!==json(generated)||generated?.candidates?.length!==1)throw Error('failed generation source/prompt/output mismatch');
 let error=null;try{decodeCandidate(request.input.jobs[0],generated.candidates[0]);}catch(e){error=e.message;}
 if(!error||error!==outcome.failures[0].error)throw Error('claimed generation failure does not reproduce');
 return {key:claim.keys[0],kind:'generation-mechanical-rejection',error,reviewAttempted:false,published:false};
}
export function proofAttempt({claim,sources,read,bound,digestOf,missing,nativeSuffix}){
 if(claim.keys.length!==1||sources.length!==1)throw Error('proof review must contain exactly one candidate');
 const meta=read('proof-review.json'),s=sources[0],job=meta.job;
 if(meta.schema!==1||job?.key!==claim.keys[0]||s.key!==job.key||job.personaHash!==claim.personaHash||job.model!==claim.model||meta.candidateContractHash!==claim.candidateContractHash||!HEX.test(meta.proofHash??''))throw Error('proof review claim binding mismatch');
 if(!['evidence-review','evidence-review-repair-low','evidence-review-repair-disabled'].includes(meta.kind))throw Error('unknown proof review kind');
 const native=meta.partitioned?read('review/partition-request.json'):read('review/reconstruction-'+meta.kind+'-input.json');let budget=meta.partitioned?null:read('review/reconstruction-'+meta.kind+'-budget.json');
 const context=bindRequirements({parent:job.parentText,source:job.sourceText,candidate:s.candidate.text,tier:job.tier,candidateContractHash:meta.candidateContractHash},meta.essentials);
 if(json(native.input)!==json(linkedInput(context)))throw Error('proof review request differs from its bound source, parent, candidate or essentials');
 const repair=meta.repairInput?reviewRepair(meta.repairInput):null;
 if(!!repair!==meta.kind.startsWith('evidence-review-repair-')||repair&&meta.kind!=='evidence-review-repair-'+repair.mode)throw Error('proof review repair route mismatch');
 const expected=REVIEW_SYSTEM+(repair?.systemSuffix??'');
 if(claim.reviewPromptHash!==hash(REVIEW_SYSTEM)||!exactPrompt(native.system,expected,nativeSuffix))throw Error('unrecognized proof review prompt/version');
 const proofRel='_状态/运行时/reconstruction/jobs/'+job.key+'/proofs/'+meta.proofHash+'.json',state=bound(proofRel);
 if(digestOf(proofRel)!==meta.proofHash||state.binding?.key!==job.key||state.binding.parentHash!==hash(job.parentText)||state.binding.sourceTextHash!==hash(job.sourceText)||state.binding.personaHash!==claim.personaHash||state.binding.grantHash!==claim.grantHash||state.binding.model!==claim.model||state.binding.candidateContractHash!==meta.candidateContractHash)throw Error('essential checkpoint does not belong to this review');
 if(meta.candidateContractHash!==CANDIDATE_CONTRACT_HASH)throw Error('proof candidate contract is historical; current proof audit cannot certify it');
 const work=essentialWork(job,state);
 if(!work.ready||work.proof.binding!==meta.essentials.binding)throw Error('checkpoint essentials differ from review essentials');
 for(const [roundIndex,round]of state.rounds.entries())for(const side of ['left','right']){
  const row=round[side];if(!row?.origin){missing('essential model origin unavailable: round '+roundIndex+' '+side);continue;}
  const {attempt,kind}=row.origin;
  if(kind!=='essential-'+side||!/^[a-f0-9-]{36}$/.test(attempt))throw Error('essential origin identity mismatch');
  const prefix='_状态/运行时/reconstruction/attempts/'+attempt;
  const origin=bound(prefix+'/claim.json');
  if(origin.phase!=='essentials'||origin.keys.length!==1||origin.keys[0]!==job.key||origin.personaHash!==claim.personaHash||origin.grantHash!==claim.grantHash||origin.model!==claim.model)throw Error('essential origin claim differs');
  const base=prefix+'/essential-'+roundIndex+'-'+side+'/reconstruction-'+kind;
  const request=bound(base+'-input.json'),output=bound(base+'-output.json');bound(base+'-budget.json');
  if(row.error===null){
   const material=parseMaintenanceOutput(output.text,kind);
   if(output.finish?.kind!=='stop'||json(material)!==json(row.wire))throw Error('essential source response differs from checkpoint');
  }
  const input=guardedInput({parent:job.parentText,tier:job.tier,candidateContractHash:meta.candidateContractHash});
  if(json(request.input)!==json(input))throw Error('essential request has a different parent-only input');
  const previous={...state,rounds:state.rounds.slice(0,roundIndex)},plan=essentialWork(job,previous),wanted=essentialRequest(plan,side).system;
  if(!exactPrompt(request.system,wanted,nativeSuffix))throw Error('essential extraction prompt mismatch');
 }
 const raw=read('reviewed.json',false);let normalized=null,error=null;
 if(meta.partitioned&&native.schema===2){
  const parts=partitionReviewInput(linkedInput(context)),ledger=read('review/partition-result.json');
  if(ledger.schema!==2||ledger.key!==linkedInput(context).key||ledger.identity!==native.identity||json(native.binding)!==json(state.binding)||json(native.partKeys)!==json(parts.map(p=>p.key))||ledger.results?.length!==parts.length)throw Error('checkpointed review plan mismatch');
  const reserved=ledger.attempted+(s.source.kind==='model'&&!s.source.reusedFrom?1:0);if(claim.reservedCalls!==reserved)throw Error('checkpointed calls were not reserved');
  const wires=[];
  for(let i=0;i<parts.length;i++){
   const row=ledger.results[i],checkpoint=row.checkpoint,body=checkpoint?.body;
   if(row.partId!==i||!body||checkpoint.hash!==hash(json(body))||body.partKey!==parts[i].key||body.inputHash!==hash(json(parts[i]))||!/^_状态\/运行时\/reconstruction\/attempts\/[a-f0-9-]{36}\/review\/part-\d+$/.test(body.originRelative??''))throw Error('invalid checkpointed origin');
   const origin=body.originRelative,reviewDir=origin.replace(/\/part-\d+$/,''),attemptDir=reviewDir.replace(/\/review$/,''),original=bound(reviewDir+'/partition-request.json'),originMeta=bound(attemptDir+'/proof-review.json');
   if(original.identity!==native.identity||json(original.input)!==json(native.input)||json(original.binding)!==json(native.binding)||json(originMeta.job)!==json(job))throw Error('cached response belongs to another review');
   const priorRepair=originMeta.repairInput?reviewRepair(originMeta.repairInput):null,originSystem=REVIEW_SYSTEM+(priorRepair?.systemSuffix??'');
   if(original.system!==originSystem||body.kind!==originMeta.kind||!!priorRepair!==body.kind.startsWith('evidence-review-repair-'))throw Error('cached origin prompt mismatch');
   const prefix=origin+'/reconstruction-'+body.kind,req=bound(prefix+'-input.json'),out=bound(prefix+'-output.json'),b=bound(prefix+'-budget.json');
   for(const suffix of ['-input.json','-output.json','-budget.json'])if(body.artifacts?.['reconstruction-'+body.kind+suffix]!==digestOf(prefix+suffix))throw Error('cached provider artifact hash changed');
   const system=partitionReviewSystem(originSystem,parts[i]);if(body.systemHash!==hash(system)||json(req.input)!==json(parts[i])||!exactPrompt(req.system,system,nativeSuffix))throw Error('cached provider request changed');
   if(!budget)budget=b;
   if(row.error===null){const value=parseMaintenanceOutput(out.text,'reconstruction-'+body.kind);if(body.status!=='complete'||out.finish?.kind!=='stop'||json(value)!==json(body.value)||json(value)!==json(row.value))throw Error('cached provider response changed');wires.push(value);}else wires.push(null);
  }
  if(raw!==null&&(ledger.results.some(r=>r.error!==null)||json(raw)!==json({schema:11,key:linkedInput(context).key,parts:wires})))throw Error('incomplete or altered checkpointed package');
 }else if(meta.partitioned){
  const parts=legacyPartitionReviewInput(linkedInput(context)),ledger=read('review/partition-result.json');
  if(native.schema!==1||json(native.partKeys)!==json(parts.map(p=>p.key))||ledger.schema!==1||ledger.key!==linkedInput(context).key||ledger.attempted!==parts.length||!Array.isArray(ledger.results)||ledger.results.length!==parts.length)throw Error('partition plan/result binding mismatch');
  const reserved=parts.length+(s.source.kind==='model'&&!s.source.reusedFrom?1:0);if(claim.reservedCalls!==reserved)throw Error('partition model calls were not reserved');
  const wires=[];
  for(let i=0;i<parts.length;i++){
   const prefix='review/part-'+i+'/reconstruction-'+meta.kind,req=read(prefix+'-input.json'),out=read(prefix+'-output.json'),b=read(prefix+'-budget.json'),row=ledger.results[i];
   if(row.partId!==i||json(req.input)!==json(parts[i])||!exactPrompt(req.system,partitionReviewSystem(expected,parts[i]),nativeSuffix))throw Error('partition request differs from bound full context/scope');
   if(!budget)budget=b;else if(json(b.effectiveRoute??b.route)!==json(budget.effectiveRoute??budget.route))throw Error('partition route mismatch');
   if(row.error===null){const value=parseMaintenanceOutput(out.text,'reconstruction-'+meta.kind);if(out.finish?.kind!=='stop'||json(value)!==json(row.value))throw Error('partition response differs from assembly ledger');wires.push(value);}
   else{if(typeof row.error!=='string'||!row.error||row.value!==null)throw Error('invalid partition failure');wires.push(null);}
  }
  if(raw!==null&&(ledger.results.some(r=>r.error!==null)||json(raw)!==json({schema:10,key:linkedInput(context).key,parts:wires})))throw Error('incomplete or altered review assembly');
 }
 if(raw!==null&&!meta.partitioned){
  const output=read('review/reconstruction-'+meta.kind+'-output.json');
  if(output.finish?.kind!=='stop'||json(parseMaintenanceOutput(output.text,'reconstruction-'+meta.kind))!==json(raw))throw Error('review source response differs from the saved evidence proof');
 }
 try{normalized=decodeProofReview(job,s.candidate,meta.essentials,raw,meta.candidateContractHash);}catch(e){error=e.message;}
 return {request:{system:REVIEW_SYSTEM,input:{persona:'',policy:POLICY,jobs:[job],candidates:[s.candidate]}},reviews:{reviews:[normalized??{key:job.key,accept:null}]},budget,essentials:meta.essentials,
   reviewRawHash:hash(json(raw)),reviewActualPromptHash:hash(native.system),normalized,error};
}

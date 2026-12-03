import path from 'node:path';
import {hash,json,atomic,readJson,readBytes,runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {policyHash,CANDIDATE_CONTRACT_HASH} from './reconstruction.mjs';
import {guardedInput,decodeGuarded,mergeGuarded,mergeConservativeGuarded,programOnly,bindRequirements,linkedInput,REVIEW_LAYOUT_VERSION,ESSENTIAL_SYSTEM,EVIDENCE_REVIEW_SYSTEM,REVIEW_REPAIR_VERSION,reviewRepair} from './reconstruction-proof.mjs';

export const PROOF_STATE_VERSION=1;
const jobDirectory=(root,key)=>{
  if(!/^[a-f0-9]{64}$/.test(key))throw Error('invalid proof job key');
  return path.join(runtimeDir(root),'reconstruction','jobs',key);
};
export function essentialContext(job){
  return {parent:job.parentText,tier:job.tier,candidateContractHash:CANDIDATE_CONTRACT_HASH};
}
export function proofBinding(job,grantHash){
  return {schema:PROOF_STATE_VERSION,reviewLayout:REVIEW_LAYOUT_VERSION,key:job.key,libraryId:job.libraryId,sourceHash:job.sourceHash,
    sourceTextHash:hash(job.sourceText),parentHash:hash(job.parentText),tier:job.tier,
    personaHash:job.personaHash,model:job.model,grantHash,policyHash,
    candidateContractHash:CANDIDATE_CONTRACT_HASH,essentialSystemHash:hash(ESSENTIAL_SYSTEM),
    reviewSystemHash:hash(EVIDENCE_REVIEW_SYSTEM),repairVersion:REVIEW_REPAIR_VERSION};
}
export function emptyProofState(job,grantHash){
  return {schema:PROOF_STATE_VERSION,binding:proofBinding(job,grantHash),rounds:[],reviewRepair:null};
}
export function readProofState(root,job,status,grantHash,{reviewMigration=false}={}){
  if(!status.proofHash)return emptyProofState(job,grantHash);
  if(!/^[a-f0-9]{64}$/.test(status.proofHash))throw Error('invalid proof checkpoint hash');
  const bytes=readBytes(path.join(jobDirectory(root,job.key),'proofs',status.proofHash+'.json'));
  if(!bytes||hash(bytes)!==status.proofHash)throw Error('proof checkpoint bytes changed');
  const state=JSON.parse(bytes);
  if(reviewMigration){
    const expected=proofBinding(job,grantHash),prior=state.binding;
    if(state.reviewRepair!==null||!prior||json({...prior,reviewSystemHash:expected.reviewSystemHash,repairVersion:expected.repairVersion})!==json(expected))throw Error('review migration cannot change essentials, source, persona, policy, route or grant');
    state.binding=expected;
  }
  if(state.schema!==PROOF_STATE_VERSION||json(state.binding)!==json(proofBinding(job,grantHash)))throw Error('proof checkpoint context changed; explicit replan required');
  if(!Array.isArray(state.rounds)||state.rounds.length>2)throw Error('invalid essential attempt count');
  for(const round of state.rounds){
    if(!round||Object.keys(round).some(k=>!['left','right'].includes(k)))throw Error('invalid essential round');
    for(const side of ['left','right'])if(round[side]!==undefined){
      const result=round[side];
      if(!result||Object.keys(result).some(k=>!['wire','error','origin'].includes(k))||!Object.hasOwn(result,'wire')||!(result.error===null||typeof result.error==='string'))throw Error('invalid essential response checkpoint');
      if(result.origin&&(!/^[a-f0-9-]{36}$/.test(result.origin.attempt??'')||!['essential-left','essential-right'].includes(result.origin.kind)))throw Error('invalid essential model origin');
    }
  }
  const r=state.reviewRepair;
  if(r!==null&&(!r||!/^[a-f0-9]{64}$/.test(r.candidateHash??'')||typeof r.spent!=='boolean'||typeof r.error!=='string'||!Object.hasOwn(r,'raw')))throw Error('invalid review repair checkpoint');
  return state;
}
export function saveProofState(root,job,token,grantHash,state){
  if(json(state.binding)!==json(proofBinding(job,grantHash)))throw Error('proof checkpoint context changed');
  const bytes=json(state),proofHash=hash(bytes),dir=jobDirectory(root,job.key);
  atomic(path.join(dir,'proofs',proofHash+'.json'),bytes);
  withLibraryLock(root,()=>{
    const f=path.join(dir,'status.json'),st=readJson(f,{});
    if(st.token!==token)throw Error('STALE proof checkpoint claim');
    atomic(f,json({...st,proofHash}));
  });
  return proofHash;
}
export function essentialWork(job,state){
  const c=essentialContext(job),input=guardedInput(c);
  if(!input.units.length){const raw=programOnly(c);return {ready:true,proof:mergeGuarded(c,raw,raw),neededSides:[],programOnly:true};}
  const last=state.rounds.at(-1);let prior=null,error=null;
  if(last?.left&&last?.right){
    try{
      if(last.left.error||last.right.error)throw Error([last.left.error,last.right.error].filter(Boolean).join('; '));
      prior=mergeGuarded(c,last.left.wire,last.right.wire);
      if(prior.verdict==='accept')return {ready:true,proof:prior,neededSides:[],programOnly:false};
    }catch(e){error=e.message;}
    if(state.rounds.length>=2){
      if(prior&&!prior.uncertain.length&&prior.disagreements.length){
        const proof=mergeConservativeGuarded(c,last.left.wire,last.right.wire);
        return {ready:true,proof,neededSides:[],programOnly:false,resolution:'retain-disputed'};
      }
      return {ready:false,exhausted:true,error:error??'essential meanings remain uncertain or disagree after one bounded recheck',neededSides:[]};
    }
  }
  const resume=last&&(!last.left||!last.right),roundIndex=resume?state.rounds.length-1:state.rounds.length;
  const neededSides=['left','right'].filter(side=>!resume||!last[side]);
  if(roundIndex===1&&resume){
    const first=state.rounds[0];
    try{if(!first.left.error&&!first.right.error)prior=mergeGuarded(c,first.left.wire,first.right.wire);}catch{prior=null;}
  }
  const focus=input.units.filter(u=>!prior||prior.disagreements.some(d=>d.offset>=u.start&&d.offset<u.end)).map(u=>({id:u.id,quote:u.quote}));
  const coverage='\n完整输出范围是units中的全部id：'+JSON.stringify(input.units.map(u=>u.id))+'。每个id恰好一行；keep为空也必须写行。lockedUnits不要输出。复查重点不是输出范围，最终必须返回完整units，不是补丁。';
  const suffix=coverage+(roundIndex===0?'':'\n上一对独立标记未达一致，以下仅定位存在分歧的原文单元，不含答案：'+JSON.stringify(focus)+'。重新判断主事件、独立结果/责任、态度指向与附带过程的关系。不能因为有分歧就默认保留或默认删除；完整保留对象中心词和重要条件。只输出原规定JSON。');
  const structuralErrors={};if(roundIndex===1)for(const side of ['left','right']){const row=state.rounds[0]?.[side];if(row?.wire)try{decodeGuarded(c,row.wire);}catch(e){structuralErrors[side]=e.message;}}
  return {ready:false,exhausted:false,roundIndex,neededSides,input,suffix,structuralErrors};
}
export function essentialRequest(work,side){
  if(!work.neededSides.includes(side))throw Error('essential side already completed or not claimed');
  const lens=work.roundIndex===0?
    {left:'逐句辨认必保含义，用原文删字标出保留内容。\n',right:'独立检查哪些内容删掉会失真，哪些属于可淡化附带信息；只输出原文删字标记。\n'}:
    {left:'重新独立提取。\n',right:'独立复核必要性和过度保护。\n'};
  const error=work.structuralErrors?.[side];
  return {kind:'essential-'+side,system:lens[side]+ESSENTIAL_SYSTEM+work.suffix+(error?'\n你上一份输出的程序校验错误（不是其他请求的答案）：'+error+'。按完整输出范围重新作答。':''),input:work.input};
}
export function evidenceContext(job,candidate,proof){
  return bindRequirements({...essentialContext(job),source:job.sourceText,candidate:candidate.text},proof);
}
export function evidenceInput(job,candidate,proof){return linkedInput(evidenceContext(job,candidate,proof));}
export function candidateProofHash(candidate){return hash(json(candidate));}
export function pendingReviewRepair(state,candidate){
  const r=state.reviewRepair;
  return r?.candidateHash===candidateProofHash(candidate)&&!r.spent?r:null;
}
export function offerReviewRepair(state,candidate,{raw,error}){
  const candidateHash=candidateProofHash(candidate);
  if(state.reviewRepair?.candidateHash===candidateHash)return false;
  state.reviewRepair={candidateHash,raw:raw??null,error:String(error),spent:false};return true;
}
export function consumeReviewRepair(state,candidate){
  const r=pendingReviewRepair(state,candidate);if(!r)throw Error('no unspent review repair');
  const request=reviewRepair({actual:'unknown',error:r.error,parsed:r.raw});r.spent=true;
  return {kind:'evidence-review-repair-'+request.mode,system:EVIDENCE_REVIEW_SYSTEM+request.systemSuffix};
}

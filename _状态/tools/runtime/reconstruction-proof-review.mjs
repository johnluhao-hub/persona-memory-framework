import path from 'node:path';
import {executeReviewParts} from './review-checkpoints.mjs';
import {hash,json,atomic} from './storage.mjs';
import {bindRequirements,validateConservativeText,expandLinked,partitionReviewInput,partitionReviewSystem,decodeEvidence,GATES,EVIDENCE_REVIEW_SYSTEM,ESSENTIAL_SYSTEM} from './reconstruction-proof.mjs';

const invalid=message=>Object.assign(Error('INVALID_RECONSTRUCTION_REVIEW: '+message),{code:'INVALID_RECONSTRUCTION_REVIEW'});
export function decodeProofReview(job,candidate,essentials,wire,contractHash){
  let graph;
  try{
    validateConservativeText({parent:job.parentText,candidate:candidate.text,tier:job.tier,candidateContractHash:contractHash},essentials);
    const context=bindRequirements({parent:job.parentText,source:job.sourceText,candidate:candidate.text,tier:job.tier,candidateContractHash:contractHash},essentials);
    graph=decodeEvidence(context,expandLinked(context,wire));
    if(graph.candidateVerdict==='unknown')throw Error('one or more evidence rows remain uncertain');
  }catch(e){throw invalid(e.message);}
  const proof={left:essentials.left,right:essentials.right,binding:essentials.binding,...essentials.resolution?{resolution:essentials.resolution}:{}};
  return {key:job.key,protocol:9,accept:graph.candidateVerdict==='accept',
    checks:Object.fromEntries(GATES.map(gate=>[gate,{ok:graph.gates[gate]==='pass',decidedBy:'evidence'}])),
    reason:graph.findings.length?graph.findings.map(f=>f.reason).join('；').slice(0,3000):'候选各句支持关系及全部必保含义已逐项核对，七门无缺陷',
    evidence:{essentials:proof,wire},
    binding:hash(json({key:job.key,source:job.sourceText,parent:job.parentText,candidate:candidate.text,tier:job.tier,contractHash,essentialSystemHash:hash(ESSENTIAL_SYSTEM),reviewSystemHash:hash(EVIDENCE_REVIEW_SYSTEM)}))};
}
export function validateProofReview(job,candidate,review,contractHash){
  if(!review?.evidence)throw invalid('essential and candidate evidence proof required');
  const rebuilt=decodeProofReview(job,candidate,review.evidence.essentials,review.evidence.wire,contractHash);
  if(json(review)!==json(rebuilt))throw invalid('normalized review differs from its revalidated evidence');
  if(!rebuilt.accept){
    const c=bindRequirements({parent:job.parentText,source:job.sourceText,candidate:candidate.text,tier:job.tier,candidateContractHash:contractHash},review.evidence.essentials);
    const graph=decodeEvidence(c,expandLinked(c,review.evidence.wire));
    const issues=graph.findings.flatMap(f=>f.gates.map(gate=>({gate,reason:f.reason,sourceQuote:f.source?.quote??null,parentQuote:f.parent?.quote??null,candidateQuote:f.candidate?.quote??null})));
    throw Object.assign(Error('reconstruction semantic review rejected: '+rebuilt.reason),{code:'RECONSTRUCTION_SEMANTIC_REJECTED',review:rebuilt,issues});
  }
  return rebuilt;
}

// Independent provider responses remain separate. This ledger is host assembly,
// not a provider response or an extra billable call. No semantic result is filled in.
export const invokePartitionedReview=executeReviewParts;

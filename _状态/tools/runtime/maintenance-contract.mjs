import {hash,json} from './storage.mjs';

// Only explicit abstention clauses, not the phrase "out of scope" itself.
export function abstentionReason(reason=''){
  return String(reason).split(/[。；;\n]/u).some(s=>{
    if(/并非|不是|不能|不得|不应|避免|而非/u.test(s))return false;
    return /(?:不作|不做|未作|未做)(?:适用|通过|行为|任何|语义)?判定|(?:故|因此|所以|本批|本次)?不判定该规则|无法判定|未(?:进行|做出)判定/u.test(s);
  });
}
export function assertBehaviorAssessment(o){
  if(!['pass','fail','not-assessed'].includes(o.result))throw Error('invalid behavior observation result');
  if(o.expectedBehavior!==undefined&&(typeof o.expectedBehavior!=='string'||!o.expectedBehavior.trim()||o.expectedBehavior.length>200||/[\r\n]/u.test(o.expectedBehavior)))throw Error('invalid expectedBehavior');
  if(o.result==='not-assessed')return;
  if(abstentionReason(o.reason))throw Error('observation result conflicts with explicit abstention; keep actual counterevidence, otherwise use not-assessed or observations=[]; do not relabel abstention as pass');
  if(o.result==='pass'&&o.scenario==='out-of-scope'&&
    (typeof o.expectedBehavior!=='string'||!o.expectedBehavior.trim()||o.expectedBehavior.length>200||/[\r\n]/u.test(o.expectedBehavior)))
    throw Error('out-of-scope pass needs expectedBehavior: state what should happen without applying this rule, then compare the quoted actual behavior in reason; scope exclusion alone is not a pass');
}
export function effectiveObservation(rule,o){
  const correction=(rule.observationCorrections??[]).findLast(c=>c.batchId===o.batchId&&c.observationHash===hash(json(o)));
  return correction?{...o,result:correction.result}:o;
}
export function promotionEvidence(rule){
  return rule.observations.map(o=>effectiveObservation(rule,o)).filter(o=>{
    if(o.result!=='pass'||o.reminded)return false;
    try{assertBehaviorAssessment(o);return true;}catch{return false;}
  });
}
export function canPromote(rule){
  const passing=promotionEvidence(rule);
  return new Set(passing.map(o=>o.sessionId)).size>=2&&passing.some(o=>o.scenario==='in-scope')&&passing.some(o=>o.scenario==='out-of-scope');
}
// Explicit adjudication event. Never mutate an original observation/review or turn
// an abstention into counterevidence. Suspension for real failures stays intact.
export function correctObservations(previous,{id,key,items,author,reason,at}){
  if(!id||!key||!author||!reason||!Number.isFinite(Date.parse(at))||!Array.isArray(items)||!items.length||new Set(items.map(x=>x.batchId)).size!==items.length)throw Error('invalid observation correction request');
  const next=structuredClone(previous),rule=next.patterns[key];if(!rule)throw Error('unknown reflection rule');
  const payloadHash=hash(json({id,key,items,author,reason,at}));
  const existing=(rule.correctionEvents??[]).find(e=>e.id===id);
  if(existing){if(existing.payloadHash!==payloadHash)throw Error('correction id reused');return next;}
  const additions=items.map(item=>{
    const o=rule.observations.find(o=>o.batchId===item.batchId);
    if(!o||hash(json(o))!==item.observationHash||o.result!=='pass'||!abstentionReason(o.reason))throw Error('correction requires the exact original pass with explicit abstention');
    return {id,batchId:o.batchId,observationHash:item.observationHash,result:'not-assessed',author,reason,at};
  });
  rule.observationCorrections=[...(rule.observationCorrections??[]),...additions];
  const before=rule.status;if(rule.status==='active'&&!canPromote(rule))rule.status='trial';
  rule.correctionEvents=[...(rule.correctionEvents??[]),{id,payloadHash,author,reason,at,from:before,to:rule.status}];
  return next;
}

// High-confidence implementation artifacts only. Numbers, model names, ordinary
// quantities and vivid event anchors alone do not establish excessive detail.
export function memoryAdmissionIssue(text){
  if(/(?:[A-Z]:[\\/]|\/home\/|\/Users\/|(?:\.\.\/){2})\S+/u.test(text))return 'filesystem-path';
  if(/\b[a-f0-9]{40,64}\b/iu.test(text))return 'commit-or-hash';
  const knobs=text.match(/(?:\bcfg\b|\bshift\b|\bseed\b|\bsteps?\b|采样步数|采样器|学习率|批次大小)\s*(?:[=:：为是]\s*)?\d+(?:\.\d+)?/giu)??[];
  if(knobs.length>=2)return 'multiple-implementation-settings';
  const values=text.match(/\b\d+\.\d+\b/gu)??[];
  if(/LoRA/iu.test(text)&&/强度|串联/u.test(text)&&/对照|测试/u.test(text)&&values.length>=3)return 'lora-parameter-comparison';
  return null;
}

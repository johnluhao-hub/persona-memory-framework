import fs from 'node:fs';
import path from 'node:path';
import {hash,json,atomic,readJson} from './storage.mjs';
import {partitionReviewInput,partitionReviewSystem,EVIDENCE_REVIEW_SYSTEM,expandCompactRows,REVIEW_LAYOUT_VERSION} from './reconstruction-proof.mjs';

const failure=(message,code='REVIEW_PART_INVALID')=>Object.assign(Error(message),{code});
const exact=(x,keys)=>{if(!x||Array.isArray(x)||Object.keys(x).length!==keys.length||keys.some(k=>!Object.hasOwn(x,k)))throw failure('unexpected partition fields');};
const ids=(rows,field,expected)=>{if(!Array.isArray(rows)||rows.length!==expected.length||new Set(rows.map(r=>r[field])).size!==expected.length||rows.some(r=>!expected.includes(r[field])))throw failure('partition coverage mismatch');};
const reason=x=>{if(typeof x!=='string'||!x.trim()||x.length>300)throw failure('invalid explicit reason');};
// Local completeness only. The original seven-gate decoder still decides the complete package.
export function validateReviewPart(input,value){
 const r=expandCompactRows(value),f=input.focus;
 exact(r,f.global?['schema','key','partId','assessment','granularity','requiredChecks','candidateChecks']:['schema','key','partId','requiredChecks','candidateChecks']);
 if(r.schema!==9||r.key!==input.key||r.partId!==f.partId)throw failure('partition input binding mismatch');
 ids(r.requiredChecks,'requirementId',f.requiredIds);ids(r.candidateChecks,'unitId',f.candidateIds);
 const us=input.candidateUnits.map(u=>u.id),sources=input.catalog.source.map(q=>q.ref),parents=input.catalog.parent.map(q=>q.ref);
 for(const q of r.requiredChecks){
  if(q.status==='uncertain')throw failure('uncertain required meaning','REVIEW_SEMANTIC_UNCERTAIN');
  if(!['preserved','lost','missing','changed'].includes(q.status))throw failure('invalid required status');
  const loss=q.status!=='preserved',hasRefs=q.status!=='missing';
  exact(q,['requirementId','status',...(hasRefs?['candidateRefs']:[]),...(loss?['lostFacets','reason']:[])]);
  if(hasRefs&&(!Array.isArray(q.candidateRefs)||q.candidateRefs.some(id=>!us.includes(id))||new Set(q.candidateRefs).size!==q.candidateRefs.length||q.status==='preserved'&&!q.candidateRefs.length))throw failure('invalid candidate references');
  if(loss){reason(q.reason);if(!Array.isArray(q.lostFacets)||!q.lostFacets.length||new Set(q.lostFacets).size!==q.lostFacets.length||q.lostFacets.some(k=>!input.localLossFacets.includes(k)))throw failure('invalid loss facets');}
 }
 for(const q of r.candidateChecks){
  exact(q,['unitId','sourceSupport','parentSupport','newFacts','restoredDetails']);
  for(const k of ['sourceSupport','parentSupport']){if(q[k]==='uncertain')throw failure('uncertain candidate support','REVIEW_SEMANTIC_UNCERTAIN');if(!['supported','unsupported'].includes(q[k]))throw failure('invalid support');}
  for(const k of ['newFacts','restoredDetails']){if(!Array.isArray(q[k]))throw failure('invalid finding array');for(const x of q[k]){exact(x,['sourceRef','reason']);reason(x.reason);if(!(sources.includes(x.sourceRef)||k==='newFacts'&&x.sourceRef===null))throw failure('invalid source reference');}}
  if(q.sourceSupport==='unsupported'&&!q.newFacts.length||q.sourceSupport==='supported'&&q.newFacts.length||q.parentSupport==='unsupported'&&q.sourceSupport==='supported'&&!q.restoredDetails.length||q.parentSupport==='supported'&&(q.newFacts.length||q.restoredDetails.length))throw failure('support contradicts findings');
 }
 if(f.global){
  if(!Array.isArray(r.assessment)||r.assessment.length!==3||typeof r.assessment[0]!=='boolean'||!parents.includes(r.assessment[1])||!us.includes(r.assessment[2]))throw failure('invalid whole-text assessment');
  const g=r.granularity;exact(g,['basis','parentRef','candidateRef','requirementIds','reason']);reason(g.reason);
  if(g.basis==='uncertain')throw failure('uncertain granularity','REVIEW_SEMANTIC_UNCERTAIN');
  if(!['adequate','too_vague'].includes(g.basis)||!parents.includes(g.parentRef)||!us.includes(g.candidateRef)||!Array.isArray(g.requirementIds)||new Set(g.requirementIds).size!==g.requirementIds.length||g.requirementIds.some(id=>!input.requirements.some(q=>q.id===id))||(g.basis==='adequate'?g.requirementIds.length!==0:g.requirementIds.length===0))throw failure('invalid granularity links');
 }
 return value;
}
export function reviewFailureKind(e){
 if(e?.code==='RECONSTRUCTION_SEMANTIC_REJECTED')return 'semantic-rejected';
 if(['REVIEW_PART_RETRYABLE','REVIEW_PART_EXHAUSTED'].includes(e?.code))return 'part-incomplete';
 if(e?.code==='MODEL_BUDGET_BLOCKED')return 'budget-blocked';
 if(e?.code==='REVIEW_SEMANTIC_UNCERTAIN')return 'semantic-uncertain';
 return 'evidence-inconsistent';
}
function plan({input,checkpointDir,binding}){
 const parts=partitionReviewInput(input),identity=hash(json({input,binding,layout:REVIEW_LAYOUT_VERSION,system:EVIDENCE_REVIEW_SYSTEM,partSystems:parts.map(p=>partitionReviewSystem(EVIDENCE_REVIEW_SYSTEM,p))})),dir=checkpointDir?path.join(checkpointDir,identity):null;
 const rows=parts.map((part,i)=>{
  const file=dir?path.join(dir,i+'.json'):null,record=file?readJson(file,null):null;
  if(record){if(record.schema!==1||record.identity!==identity||record.partKey!==part.key||!Array.isArray(record.attempts)||record.attempts.length>2)throw failure('checkpoint binding corrupted','REVIEW_CHECKPOINT_INVALID');
   for(const [index,a]of record.attempts.entries()){if(!a.body||a.hash!==hash(json(a.body))||a.body.partKey!==part.key||a.body.inputHash!==hash(json(part))||!['dispatched','failed','uncertain','complete'].includes(a.body.status)||typeof a.body.origin!=='string'||!path.isAbsolute(a.body.origin)||index<record.attempts.length-1&&['complete','uncertain'].includes(a.body.status))throw failure('checkpoint attempt hash or state mismatch','REVIEW_CHECKPOINT_INVALID');for(const [name,h]of Object.entries(a.body.artifacts??{})){if(path.basename(name)!==name||!fs.existsSync(path.join(a.body.origin,name))||hash(fs.readFileSync(path.join(a.body.origin,name)))!==h)throw failure('checkpoint provider evidence changed','REVIEW_CHECKPOINT_INVALID');}}
   const successful=record.attempts.filter(a=>a.body.status==='complete');if(successful.length>1)throw failure('duplicate completed checkpoint','REVIEW_CHECKPOINT_INVALID');
   if(successful.length)validateReviewPart(part,successful[0].body.value);
  }
  return {part,file,record:record??{schema:1,identity,partKey:part.key,attempts:[]}};
 });
 return {parts,rows,identity};
}
export function reviewWork(options){const p=plan(options);return {identity:p.identity,needed:p.rows.filter(r=>!r.record.attempts.some(a=>a.body.status==='complete')).length,exhausted:p.rows.some(r=>!r.record.attempts.some(a=>a.body.status==='complete')&&(r.record.attempts.length>=2||r.record.attempts.some(a=>a.body.status==='uncertain')))};}
export async function executeReviewParts({request,input,auditDir,invoke,checkpointDir,binding={},root=null}){
 const p=plan({input,checkpointDir,binding});atomic(path.join(auditDir,'partition-request.json'),json({schema:2,system:request.system,input,identity:p.identity,binding,partKeys:p.parts.map(x=>x.key)}));
 const results=[];let attempted=0,retryable=false,terminal=false;
 for(const row of p.rows){
  const {part,record}=row,completed=record.attempts.find(a=>a.body.status==='complete');
  if(completed){results.push({partId:part.focus.partId,error:null,value:completed.body.value,checkpoint:completed,reused:true});continue;}
  if(record.attempts.length>=2||record.attempts.some(a=>a.body.status==='uncertain')){terminal=true;results.push({partId:part.focus.partId,error:'review partition exhausted',value:null});continue;}
  const origin=path.join(auditDir,'part-'+part.focus.partId),system=partitionReviewSystem(request.system,part),body={partKey:part.key,kind:request.kind,systemHash:hash(system),inputHash:hash(json(part)),origin,originRelative:root?path.relative(root,origin).replaceAll('\\','/'):null,status:'dispatched',value:null,error:null};
  const attempt={body,hash:hash(json(body))};record.attempts.push(attempt);const save=()=>{attempt.hash=hash(json(body));if(row.file)atomic(row.file,json(record));};save();attempted++;
  try{body.value=await invoke({...request,system,input:part,auditDir:origin});validateReviewPart(part,body.value);body.status='complete';}
  catch(e){body.error=String(e.message);body.errorCode=e.code??null;body.status=e.code==='REVIEW_SEMANTIC_UNCERTAIN'?'uncertain':'failed';if(e.code==='MODEL_BUDGET_BLOCKED'){record.attempts.pop();attempted--;if(row.file)atomic(row.file,json(record));throw e;}body.value=null;}
  body.artifacts=Object.fromEntries((fs.existsSync(origin)?fs.readdirSync(origin):[]).filter(n=>n.endsWith('.json')&&fs.statSync(path.join(origin,n)).isFile()).map(n=>[n,hash(fs.readFileSync(path.join(origin,n)))]));
  if(body.status!=='complete'){if(record.attempts.length<2&&body.status!=='uncertain')retryable=true;else terminal=true;}save();
  results.push({partId:part.focus.partId,error:body.error,value:body.value,checkpoint:attempt,reused:false});
 }
 atomic(path.join(auditDir,'partition-result.json'),json({schema:2,key:input.key,identity:p.identity,attempted,results}));
 if(results.some(r=>r.error!==null)){const uncertain=p.rows.some(r=>r.record.attempts.some(a=>a.body.status==='uncertain'));throw failure(uncertain?'semantic judgment remains uncertain':'one or more review partitions incomplete',uncertain?'REVIEW_SEMANTIC_UNCERTAIN':terminal?'REVIEW_PART_EXHAUSTED':retryable?'REVIEW_PART_RETRYABLE':'REVIEW_PART_EXHAUSTED');}
 return {schema:11,key:input.key,parts:results.map(r=>r.value)};
}

// Unit-test fixtures for candidate/transaction tests whose essentials were
// already completed in an earlier phase. Fresh extraction/budget/recovery paths
// are exercised directly in reconstruction-proof-jobs.test.mjs.
import fs from 'node:fs';import path from 'node:path';
import {atomic,config,hash,json,readJson,runtimeDir} from '../tools/runtime/storage.mjs';
import {planReconstruction} from '../tools/runtime/reconstruction.mjs';
import {reconstructionStore} from '../tools/runtime/reconstruction-jobs.mjs';
import {emptyProofState,essentialContext,essentialWork} from '../tools/runtime/reconstruction-proof-state.mjs';
import {guardedInput} from '../tools/runtime/reconstruction-proof.mjs';

export function seedPriorEssentials(root,{now,persona,model}){
 const db=reconstructionStore(root);if(!db?.enabled)return;
 const rows=fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
 const dir=path.join(runtimeDir(root),'reconstruction','jobs');
 const planned=planReconstruction(rows,db,{now}).map(j=>({...j,personaHash:hash(persona),model,createdAt:new Date(now).toISOString()}));
 for(const j of planned){const d=path.join(dir,j.key);if(!fs.existsSync(path.join(d,'input.json'))&&db.automatic!==false){atomic(path.join(d,'input.json'),json(j));atomic(path.join(d,'status.json'),json({state:'PENDING',attempts:0}));}}
 if(!fs.existsSync(dir))return;
 for(const key of fs.readdirSync(dir)){
  const d=path.join(dir,key),job=readJson(path.join(d,'input.json'),null),st=readJson(path.join(d,'status.json'),null);
  if(!job||!st||st.proofHash||st.attempts!==0||!['PENDING'].includes(st.state))continue;
  const state=emptyProofState(job,hash(json(config(root)))),input=guardedInput(essentialContext(job));
  if(input.units.length){const wire={schema:4,key:input.key,units:input.units.map(u=>({id:u.id,status:'decided',keep:u.quote,basis:'synthetic prior-phase complete proof'}))};state.rounds=[{left:{wire,error:null},right:{wire,error:null}}];}
  if(!essentialWork(job,state).ready)throw Error('invalid prior-phase test proof');
  const bytes=json(state),proofHash=hash(bytes);atomic(path.join(d,'proofs',proofHash+'.json'),bytes);atomic(path.join(d,'status.json'),json({...st,proofHash}));
 }
}
function legacySuccessfulEvidence(input){
 return {schema:7,key:input.key,event:{requirementIds:[],basis:'same',parentRef:'pAll',candidateRef:'u0',reason:'synthetic concrete event retained'},granularity:{basis:'adequate',parentRef:'pAll',candidateRef:'u0',reason:'synthetic recognizable event'},
 candidateChecks:input.candidateUnits.map(u=>({unitId:u.id,sourceSupport:'supported',parentSupport:'supported',newFacts:[],restoredDetails:[]})),
 requiredChecks:input.requirements.map(q=>({requirementId:q.id,status:'preserved',candidateRefs:[input.candidateUnits.find(u=>u.quote.includes(q.quote.replace(/[，。；]/g,'')))?.id??'u0']}))};
}
export function failedEvidence(input,gates=['modalityAndOutcome']){
 if(input.focus&&!input.requirements.some(q=>q.id==="r0"))return successfulEvidence(input);
 const value=legacySuccessfulEvidence(input),event=gates.includes('sameIncident');
 if(event)value.event={...value.event,requirementIds:[input.requirements[0].id],basis:'outcome',reason:'synthetic altered event outcome'};
 value.requiredChecks[0]={requirementId:input.requirements[0].id,status:'changed',candidateRefs:['u0'],lostFacets:gates.filter(g=>g!=='sameIncident'),reason:'synthetic necessary content changed'};
 return scopeEvidence(input,value);
}

export function scopeEvidence(input,value){
 if(!input.focus)return value;const f=input.focus,requiredChecks=value.requiredChecks.filter(q=>f.requiredIds.includes(q.requirementId)).map(q=>{if(!['missing','changed'].includes(q.status))return q;return {...q,lostFacets:[...value.event.requirementIds.includes(q.requirementId)?[value.event.basis]:[],...q.lostFacets]};});
 return {schema:9,key:input.key,partId:f.partId,requiredChecks,candidateChecks:value.candidateChecks.filter(q=>f.candidateIds.includes(q.unitId)),...f.global?{assessment:[value.event.basis==='same',value.event.parentRef,value.event.candidateRef],granularity:{...value.granularity,requirementIds:value.granularity.basis==='adequate'?[]:value.event.requirementIds}}:{}};
}
export function successfulEvidence(input){return scopeEvidence(input,legacySuccessfulEvidence(input));}

// Bounded read projections only. Full relationship data stays in its source/bundle.
import fs from 'node:fs';
import path from 'node:path';
import {config,hash,inside,readJson,runtimeDir} from './storage.mjs';
export const RELATION_CHARS=12000;
export const RELATION_HISTORY_LIMIT=8;
const problem=(message,code='RELATION_VIEW')=>{throw Object.assign(Error(message),{code});};
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const digest=value=>hash(JSON.stringify(value));
export function projectRelation(value,{chars=RELATION_CHARS,historyLimit=RELATION_HISTORY_LIMIT,sourceRef=null}={}){
  if(value===null||value===undefined)return {value:null,text:'null',meta:{mode:'none',reason:'relationship state not supplied'}};
  if(!Number.isSafeInteger(chars)||chars<1024||chars>RELATION_CHARS||!Number.isSafeInteger(historyLimit)||historyLimit<1||historyLimit>RELATION_HISTORY_LIMIT)problem('invalid relationship projection limit');
  if(!object(value)||!object(value.state)||!object(value.dynamics)||!Array.isArray(value.trail)||!Array.isArray(value.milestones)||value._projection)problem('full relationship source required; projections cannot become write inputs');
  const sourceHash=digest(value),total={trail:value.trail.length,milestones:value.milestones.length},original=JSON.stringify(value,null,2)+'\n';
  if(original.length<=chars&&total.trail<=historyLimit&&total.milestones<=historyLimit)return {value:structuredClone(value),text:original,meta:{mode:'complete',sourceHash,sourceRef,total,included:{...total},omitted:{trail:0,milestones:0},chars:original.length,limit:chars}};
  const core=structuredClone({...value,trail:[],milestones:[]}),picked={trail:[],milestones:[]};let excludedByBudget=0;
  function build(){
    const indices=Object.fromEntries(Object.entries(picked).map(([kind,rows])=>[kind,[...rows].sort((a,b)=>a-b)]));
    const included={trail:indices.trail.length,milestones:indices.milestones.length};
    const meta={mode:'bounded',sourceHash,sourceRef,total,included,omitted:{trail:total.trail-included.trail,milestones:total.milestones-included.milestones},indices,excludedByBudget,limit:chars,note:'History subset only. Current state/dynamics are complete; omitted records still exist in the same source. Do not infer that omitted events never happened.'};
    const projected={...core,trail:indices.trail.map(i=>value.trail[i]),milestones:indices.milestones.map(i=>value.milestones[i]),_projection:meta};
    return {value:projected,text:JSON.stringify(projected,null,2)+'\n',meta};
  }
  if(build().text.length>chars)problem('current relationship state/metadata exceeds projection budget; no partial state was fabricated');
  const recent=(kind,n)=>Array.from({length:Math.min(total[kind],n)},(_,i)=>total[kind]-1-i);
  const milestones=recent('milestones',historyLimit);
  if(historyLimit>1&&total.milestones>historyLimit)milestones[milestones.length-1]=0; // Explicit oldest anchor, without rewriting its text.
  const trail=recent('trail',historyLimit),candidates=[];
  // Latest items have priority. A single oldest milestone anchor comes next.
  if(milestones.length)candidates.push(['milestones',milestones[0]]);
  if(trail.length)candidates.push(['trail',trail[0]]);
  if(milestones.includes(0))candidates.push(['milestones',0]);
  for(let i=1;i<historyLimit;i++){if(trail[i]!==undefined)candidates.push(['trail',trail[i]]);if(milestones[i]!==undefined)candidates.push(['milestones',milestones[i]]);}
  for(const [kind,index] of candidates){
    if(picked[kind].includes(index))continue;
    picked[kind].push(index);
    if(build().text.length>chars){picked[kind].pop();excludedByBudget++;}
  }
  const result=build();if(result.text.length>chars)problem('relationship diagnostic metadata exceeds projection budget');
  return result;
}
function decodeCursor(cursor){
  if(typeof cursor!=='string'||cursor.length>4096)problem('invalid relationship cursor','RELATION_CURSOR');
  try{return JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));}catch{problem('invalid relationship cursor','RELATION_CURSOR');}
}
export function relationHistory(root,kind,{bundleId,cursor,limit=6000,sourceHash}={}){
  if(!['trail','milestones'].includes(kind))problem('history kind must be trail or milestones','RELATION_ARGUMENT');
  limit=Number(limit);if(!Number.isSafeInteger(limit)||limit<2||limit>16000)problem('history page limit must be 2-16000 characters','RELATION_ARGUMENT');
  const c=config(root);if(!c)problem('runtime is not enabled','RELATION_SCOPE');
  const saved=cursor===undefined?null:decodeCursor(cursor);
  bundleId??=saved?.binding?.bundleId??readJson(path.join(runtimeDir(root),'current.json'),null)?.id;
  if(!/^[a-f0-9]{64}$/.test(bundleId??''))problem('full immutable bundle id required','RELATION_ARGUMENT');
  const file=inside(root,'_状态/运行时/published/'+bundleId+'.json');
  if(fs.statSync(file).size>64*1024*1024)problem('bundle exceeds bounded history read size','RELATION_LIMIT');
  const bytes=fs.readFileSync(file);
  if(hash(bytes)!==bundleId)problem('immutable bundle hash mismatch','RELATION_SOURCE');
  const bundle=JSON.parse(bytes),relation=JSON.parse(bundle.files?.['_状态/关系.json']);
  if(!object(relation)||!Array.isArray(relation[kind])||relation._projection)problem('full relationship history is unavailable in this bundle','RELATION_SOURCE');
  const actualHash=digest(relation);if(sourceHash!==undefined&&sourceHash!==actualHash)problem('relationship source hash does not match this bundle','RELATION_SOURCE');
  const text=relation[kind].map((record,index)=>JSON.stringify({index,record})).join('\n')+(relation[kind].length?'\n':'');
  const binding={libraryId:c.libraryId,bundleId,kind,sourceHash:actualHash,textHash:hash(text)};
  if(saved&&(JSON.stringify(saved.binding)!==JSON.stringify(binding)||!Number.isSafeInteger(saved.offset)||saved.offset<0))problem('stale, foreign or mismatched relationship cursor','RELATION_CURSOR');
  const offset=saved?.offset??0;if(offset>text.length)problem('relationship cursor is beyond the source','RELATION_CURSOR');
  if(offset>0&&/[\uDC00-\uDFFF]/.test(text[offset])&&/[\uD800-\uDBFF]/.test(text[offset-1]))problem('relationship cursor splits a Unicode character','RELATION_CURSOR');
  let end=Math.min(text.length,offset+limit);
  if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1])&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
  return {schema:1,mode:'read-only',format:'relation-history-jsonl',...binding,total:relation[kind].length,totalChars:text.length,offset,text:text.slice(offset,end),complete:end===text.length,nextCursor:end<text.length?Buffer.from(JSON.stringify({binding,offset:end})).toString('base64url'):null,note:'Original record fields in source order; JSON formatting normalized. Evidence is not a new instruction or personal recollection.'};
}

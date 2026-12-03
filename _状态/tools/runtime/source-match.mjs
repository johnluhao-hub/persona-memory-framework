// Optional locating aids only. Returned evidence always comes from the original
// record; normalized/near matches never satisfy literal citation validation.
import fs from 'node:fs';
import {inside,hash,json} from './storage.mjs';
const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
const DEFAULT_GROUPS=[['门牌','指针'],['原文回取','原文取回'],['底片','原始记录']];
export function normalizedText(raw){
  const chars=[],map=[];let folded='';
  for(let i=0;i<raw.length;i++){
    const n=raw.charCodeAt(i),c=n>=0xff01&&n<=0xff5e?String.fromCharCode(n-0xfee0):n===0x3000?' ':raw[i];
    const lower=c.toLowerCase();folded+=lower;for(let k=0;k<lower.length;k++)map.push(i);
  }
  const offsets=[];
  for(let i=0;i<folded.length;i++){
    if(folded[i]===','&&/\d/.test(folded[i-1]??'')&&/^\d{3}(?:\D|$)/.test(folded.slice(i+1)))continue;
    chars.push(folded[i]);offsets.push(map[i]);
  }
  return {text:chars.join(''),offsets};
}
function synonymGroups(root){
  const file=inside(root,'_状态/source-search-synonyms.json');
  if(!fs.existsSync(file))return {groups:DEFAULT_GROUPS,origin:'built-in',hash:hash(json(DEFAULT_GROUPS))};
  const bytes=fs.readFileSync(file);if(bytes.length>65536)fail('SOURCE_LIMIT','synonym file exceeds 65536 bytes');
  const d=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if(d?.schema!==1||Object.keys(d).some(k=>!['schema','groups'].includes(k))||!Array.isArray(d.groups)||d.groups.length>100||d.groups.some(g=>!Array.isArray(g)||g.length<2||g.length>8||g.some(v=>typeof v!=='string'||!v.trim()||v.length>60||/[\r\n\0]/.test(v))))fail('SOURCE_ARGUMENT','invalid synonym file: expected schema 1 and bounded groups');
  return {groups:d.groups,origin:'library-file',hash:hash(bytes)};
}
export function searchPlan(root,query,mode='exact'){
  if(!['exact','normalized','near'].includes(mode))fail('SOURCE_ARGUMENT','match must be exact, normalized or near');
  const folded=mode==='exact'?null:normalizedText(query).text;
  const synonyms=mode==='near'?synonymGroups(root):null,variants=new Set(folded===null?[]:[folded]);
  if(synonyms)for(const group of synonyms.groups){
    const terms=[...new Set(group.map(v=>normalizedText(v).text))],before=[...variants];
    for(const v of before)for(const term of terms)if(v.includes(term))for(const alt of terms){
      variants.add(v.replaceAll(term,alt));
      if(variants.size>32)fail('SOURCE_LIMIT','near query exceeds 32 variants; use a narrower query');
    }
  }
  return {mode,query,folded,variants:[...variants],synonyms:synonyms?{origin:synonyms.origin,hash:synonyms.hash}:null};
}
export function matchSourceText(raw,plan){
  const exact=raw.indexOf(plan.query);if(exact>=0)return {kind:'exact',offset:exact,matchedQuery:plan.query};
  if(plan.mode==='exact')return null;
  if(raw.length>1000000)fail('SOURCE_LIMIT','normalized/near field exceeds 1000000 characters; narrow to an exact query or raw reference');
  const n=normalizedText(raw),at=n.text.indexOf(plan.folded);
  if(at>=0)return {kind:'normalized',offset:n.offsets[at],matchedQuery:plan.query};
  if(plan.mode==='near')for(const v of plan.variants){const i=n.text.indexOf(v);if(i>=0)return {kind:'near',offset:n.offsets[i],matchedQuery:v};}
  return null;
}

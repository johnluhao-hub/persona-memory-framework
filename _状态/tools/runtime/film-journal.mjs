import fs from 'node:fs';
import path from 'node:path';
import {atomic,digest,hash,inside,json,readBytes,readJson} from './storage.mjs';

export const FILM_MANIFEST='库/底片/会话清单.jsonl';
const checkpoint='_状态/运行时/film-manifest-prefix.json';
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export const filmPath=p=>p===FILM_MANIFEST||/^库\/底片\/events\/session-[a-f0-9-]+\.jsonl$/.test(p);
const empty=Buffer.alloc(0);
const conflict=p=>Object.assign(Error('CONFLICT: '+p),{code:'CONFLICT',kind:'conflict'});

export function checkFilmPrefix(root,bytes){
  const mark=readJson(inside(root,checkpoint),null);
  if(!mark)return;
  if(mark.schema!==1||!Number.isSafeInteger(mark.bytes)||mark.bytes<0||!hex(mark.hash)||
     !bytes||bytes.length<mark.bytes||hash(bytes.subarray(0,mark.bytes))!==mark.hash)throw conflict(FILM_MANIFEST);
}

// Only new suffixes travel in the redo journal. A derived event cache whose old
// bytes are not a prefix may be replaced from its authenticated source.
export function filmPlan(root,identity,changes){
  const list=Object.entries(changes).map(([p,value])=>{
    if(!filmPath(p)||value==null)throw Error('invalid film-only change: '+p);
    const before=readBytes(inside(root,p)),prefix=before??empty,after=Buffer.from(value);
    if(p===FILM_MANIFEST)checkFilmPrefix(root,before);
    const append=after.length>=prefix.length&&after.subarray(0,prefix.length).equals(prefix);
    if(p===FILM_MANIFEST&&!append)throw conflict(p);
    const data=append?after.subarray(prefix.length):after;
    return {path:p,mode:append?'append':'replace-cache',beforeBytes:prefix.length,beforeHash:digest(before),
      afterHash:hash(after),dataHash:hash(data),data:data.toString('base64')};
  });
  const plan={...identity,kind:'film-delta',changes:list};
  validateFilmPlan(plan);return plan;
}

export function validateFilmPlan(plan){
  if(plan.schema!==1||plan.kind!=='film-delta'||!hex(plan.id)||typeof plan.key!=='string'||hash(plan.key)!==plan.id||
     !Array.isArray(plan.changes)||!plan.changes.length||new Set(plan.changes.map(c=>c?.path)).size!==plan.changes.length)
    throw Error('invalid film transaction identity or targets');
  for(const c of plan.changes){
    if(!c||!filmPath(c.path)||!['append','replace-cache'].includes(c.mode)||c.mode==='replace-cache'&&c.path===FILM_MANIFEST||
      !Number.isSafeInteger(c.beforeBytes)||c.beforeBytes<0||!(c.beforeHash===null&&c.beforeBytes===0||hex(c.beforeHash))||
      !hex(c.afterHash)||!hex(c.dataHash)||typeof c.data!=='string')throw Error('invalid film transaction change');
    const data=Buffer.from(c.data,'base64');
    if(data.toString('base64')!==c.data||hash(data)!==c.dataHash||c.mode==='replace-cache'&&c.dataHash!==c.afterHash)
      throw Error('invalid film transaction bytes');
  }
  const unchanged=plan.unchanged??[];
  if(!Array.isArray(unchanged)||unchanged.some(x=>!Array.isArray(x)||x.length!==2||typeof x[0]!=='string'||filmPath(x[0])||!hex(x[1]))||
    new Set(unchanged.map(x=>x[0])).size!==unchanged.length)throw Error('invalid unchanged film inputs');
  const inputs=[...plan.changes.map(c=>[c.path,c.afterHash]),...unchanged].sort(([a],[b])=>a.localeCompare(b));
  if(hash(json(inputs))!==plan.inputHash)throw Error('invalid film transaction input hash');
}

function remaining(root,c){
  const file=inside(root,c.path),before=readBytes(file),bytes=before??empty,data=Buffer.from(c.data,'base64');
  if(c.path===FILM_MANIFEST)checkFilmPrefix(root,before);
  if(digest(before)===c.afterHash)return null;
  if(c.mode==='replace-cache'){
    if(digest(before)!==c.beforeHash)throw conflict(c.path);
    return data;
  }
  const prefix=bytes.subarray(0,c.beforeBytes),written=bytes.subarray(c.beforeBytes);
  if(bytes.length<c.beforeBytes||!(c.beforeHash===null?c.beforeBytes===0:before&&hash(prefix)===c.beforeHash)||
    written.length>data.length||!written.equals(data.subarray(0,written.length))||
    hash(Buffer.concat([prefix,data]))!==c.afterHash)throw conflict(c.path);
  return data.subarray(written.length);
}

export function applyFilm(root,plan,fault){
  // Validate every target before the first effect, including any interrupted append.
  for(const c of plan.changes)remaining(root,c);
  for(const [i,c] of plan.changes.entries()){
    fault?.('before-write-'+i);
    const tail=remaining(root,c),file=inside(root,c.path);
    if(tail!==null){
      if(c.mode==='replace-cache')atomic(file,tail);
      else{
        fs.mkdirSync(path.dirname(file),{recursive:true});
        const fd=fs.openSync(file,'a');
        try{fs.writeFileSync(fd,tail);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      }
      if(digest(readBytes(file))!==c.afterHash)throw conflict(c.path);
    }
    fault?.('after-write-'+i);
  }
  const m=plan.changes.find(c=>c.path===FILM_MANIFEST);
  if(m)atomic(inside(root,checkpoint),json({schema:1,bytes:m.beforeBytes+Buffer.byteLength(m.data,'base64'),hash:m.afterHash}));
}

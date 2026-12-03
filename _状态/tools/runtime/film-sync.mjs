import fs from 'node:fs';
import path from 'node:path';
import {hash,json,readBytes,inside} from './storage.mjs';
import {snapshot} from './session-index.mjs';
import {commit,recover} from './transaction.mjs';
import {withLibraryLock} from './lock.mjs';
import {checkFilmPrefix,FILM_MANIFEST as MANIFEST} from './film-journal.mjs';

const norm=p=>path.resolve(p).replace(/\\/g,'/');
const samePath=(a,b)=>norm(a).toLowerCase()===norm(b).toLowerCase();

// The caller holds the library lock and supplies only source-verified main sessions.
// Raw logs and previous manifest bytes are never changed. Event files are derived caches.
export function syncFilm(root,sources,options={}){
  if(!sources.length)return {appended:0,caches:0,skipped:0,issues:[]};
  return withLibraryLock(root,()=>{
    const retry=[];recover(root,{retry});
    if(retry.length)throw Error('PENDING_RECOVERY: '+retry[0].reason);
    return syncLocked(root,sources,options);
  });
}
function syncLocked(root,sources,{now=Date.now(),fault}={}){
  const manifestFile=inside(root,MANIFEST),before=readBytes(manifestFile)??Buffer.alloc(0);
  if(before.length&&before.at(-1)!==10)return {appended:0,caches:0,skipped:0,issues:[{code:'FILM_PARTIAL',reason:'manifest ends with an incomplete line; no film writes made'}]};
  try{checkFilmPrefix(root,fs.existsSync(manifestFile)?before:null);}catch(e){
    if(e.code!=='CONFLICT')throw e;
    return {appended:0,caches:0,skipped:0,issues:[{code:'FILM_MANIFEST_PREFIX_CHANGED',reason:e.message}]};
  }
  const snap=snapshot(root),adopted=new Map(snap.data.sessions.filter(r=>r.adopted).map(r=>[r.id,r.adopted]));
  const indexIssues=snap.data.issues.filter(i=>!(i.code==='SOURCE_MISSING'&&!fs.existsSync(manifestFile)));
  if(indexIssues.length)return {appended:0,caches:0,skipped:0,issues:indexIssues.map(i=>({...i,code:'FILM_'+i.code}))};
  const manifestLines=before.toString('utf8').split('\n');
  const changes={},expected={},records=[],issues=[],seen=new Set();let skipped=0,caches=0;
  for(const source of sources){
    const id=source.header.id,previous=adopted.get(id);
    if(source.classification.kind!=='main'||!/^session-[a-f0-9-]{36}$/.test(id))throw Error('film source must be an authenticated main session');
    if(seen.has(id))throw Error('duplicate film source identity');seen.add(id);
    const meta=source.fileSnapshot;if(!meta)throw Error('film source has no durable file snapshot');
    if(previous&&!samePath(previous.path,source.file)){issues.push({code:'FILM_PATH_CONFLICT',id,file:source.file,reason:'existing source path differs; explicit reconciliation required'});continue;}
    if(previous&&previous.eventCount>source.events.length){issues.push({code:'FILM_REGRESSION',id,file:source.file,reason:'source event count regressed; existing snapshot retained'});continue;}
    const previousRow=previous?JSON.parse(manifestLines[previous.line-1]):null;
    const prefixHash=hash(source.rawLines.join('\n')+'\n');
    if(previousRow?.prefixHash&&hash(source.rawLines.slice(0,previous.eventCount).join('\n')+'\n')!==previousRow.prefixHash){issues.push({code:'FILM_PREFIX_CHANGED',id,file:source.file,reason:'previously captured raw prefix changed; existing snapshot retained'});continue;}
    const events=source.events.map((e,i)=>({seq:e.seq??null,type:e.type??'unknown',time:e.time??(e.createdAt?Number(e.createdAt):null),bytes:Buffer.byteLength(source.rawLines[i])}));
    const times=events.map(e=>e.time).filter(t=>Number.isFinite(t)&&t>0);
    if(!times.length){issues.push({code:'FILM_TIME',id,file:source.file,reason:'source has no valid event/header timestamp; existing snapshot retained'});continue;}
    const cache='库/底片/events/'+id+'.jsonl',cacheFile=inside(root,cache),cacheBefore=readBytes(cacheFile),cacheAfter=Buffer.from(events.map(e=>JSON.stringify(e)).join('\n')+'\n');
    if(!cacheBefore||!cacheBefore.equals(cacheAfter)){changes[cache]=cacheAfter;expected[cache]=cacheBefore===null?null:hash(cacheBefore);caches++;}
    const changed=!previousRow?.prefixHash||previous.eventCount!==events.length||previous.bytes!==meta.bytes||Date.parse(previous.mtime)!==Math.trunc(meta.mtimeMs);
    if(!changed){skipped++;continue;}
    const types={};for(const e of events)types[e.type]=(types[e.type]??0)+1;
    records.push({id,format:'v4',path:previous?.path??norm(source.file),bytes:meta.bytes,frames:meta.frames,frameFailures:0,valid:true,complete:true,badLines:0,srcBytes:meta.bytes,srcMtimeMs:Math.round(meta.mtimeMs),mtime:new Date(meta.mtimeMs).toISOString(),eventCount:events.length,prefixHash,firstTime:new Date(times[0]).toISOString(),lastTime:new Date(times.at(-1)).toISOString(),types,ingestedAt:new Date(now).toISOString()});
  }
  if(records.length){changes[MANIFEST]=Buffer.concat([before,Buffer.from(records.map(r=>JSON.stringify(r)).join('\n')+'\n')]);expected[MANIFEST]=before.length?hash(before):fs.existsSync(manifestFile)?hash(before):null;}
  if(!Object.keys(changes).length)return {appended:0,caches:0,skipped,issues};
  const key='film-sync:'+hash(json({before:expected,after:Object.entries(changes).map(([p,b])=>[p,hash(b)])}));
  const commitId=commit(root,{key,changes,expected,fault});
  return {appended:records.length,caches,skipped,issues,commitId};
}

// Explicit, exact workspace grants. This module never changes a library or a project.
import fs from 'node:fs';
import path from 'node:path';

export const WORKSPACES='_状态/运行时/workspaces.json';
const windows=p=>/^[a-z]:[\\/]/i.test(p)||/^[/\\]{2}/.test(p);
export function normalizedPath(p){
  if(typeof p!=='string'||!p.trim())return null;
  const impl=windows(p)?path.win32:path.posix;
  if(!impl.isAbsolute(p))return null;
  const value=impl.normalize(p).replace(/[\\/]+$/,'');
  return windows(p)?value.toLowerCase():value;
}
export function realDirectory(p){
  if(typeof p!=='string'||!path.isAbsolute(p))throw Error('workspace/fact root must be absolute');
  const absolute=path.resolve(p);let cursor=path.parse(absolute).root;
  for(const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)){
    cursor=path.join(cursor,part);
    if(fs.lstatSync(cursor).isSymbolicLink())throw Error('linked workspace/fact root rejected');
  }
  if(!fs.statSync(absolute).isDirectory())throw Error('workspace/fact root is not a directory');
  return fs.realpathSync(absolute);
}
export function workspaceBindings(c){
  return c.workspaces??[{id:'primary',workspaceRoot:c.workspaceRoot,factRoot:c.workspaceRoot,
    personaPresets:c.personaPresets,projectId:null,name:'主工作区',enabled:true,installedAt:c.installedAt}];
}
export function isOwnerLibrary(c){
  return !!c&&!c.qqChannel&&!workspaceBindings(c).some(w=>w.sourceGate?.kind==='qq-channel');
}
export function readWorkspaces(root,c){
  const file=path.join(root,WORKSPACES);
  if(!fs.existsSync(file))return {...c,workspaces:[{id:'primary',workspaceRoot:c.workspaceRoot,factRoot:path.resolve(root),personaPresets:c.personaPresets,projectId:null,name:'主工作区',enabled:true,installedAt:c.installedAt}],workspaceRevision:'legacy'};
  const doc=JSON.parse(fs.readFileSync(file,'utf8'));
  if(doc.schema!==1||doc.libraryId!==c.libraryId||!Array.isArray(doc.workspaces)||!doc.workspaces.length||!Number.isSafeInteger(doc.revision))throw Error('invalid workspace registry identity');
  const ids=new Set(),roots=new Set(),projects=new Set();
  for(const w of doc.workspaces){
    const key=normalizedPath(w?.workspaceRoot);
    if(!w||!/^[a-z][a-z0-9-]{0,63}$/.test(w.id)||ids.has(w.id)||!key||roots.has(key)||!normalizedPath(w.factRoot)||
      typeof w.enabled!=='boolean'||!Number.isFinite(Date.parse(w.installedAt))||!Array.isArray(w.personaPresets)||!w.personaPresets.length||w.personaPresets.some(p=>!c.personaPresets.includes(p)))throw Error('invalid/duplicate workspace grant');
    if(w.sourceGate){
      const g=w.sourceGate,scope=g.kind==='qq-channel'?/^(group|private):\d+$/.test(g.key??''):g.kind==='qq-owner-private'&&/^\w{64}$/.test(g.ownerHash??'');
      if(!scope||g.libraryId!==c.libraryId||!normalizedPath(g.bridgeRoot)||!/^\w{64}$/.test(g.roleHash??''))throw Error('invalid QQ source gate');
    }
    if(w.projectId!==null&&(typeof w.projectId!=='string'||!w.projectId||projects.has(w.projectId)))throw Error('invalid/duplicate workspace project');
    ids.add(w.id);roots.add(key);if(w.projectId)projects.add(w.projectId);
  }
  return {...c,workspaces:doc.workspaces,workspaceRevision:doc.revision};
}
export function workspaceFor(c,cwd,{includeDisabled=false}={}){
  const key=normalizedPath(cwd);if(!key)return null;
  const found=workspaceBindings(c).filter(w=>(includeDisabled||w.enabled)&&normalizedPath(w.workspaceRoot)===key);
  return found.length===1?found[0]:null;
}
export function sourceFiles(c,projectKey,{issues}={}){
  const files=[];
  for(const w of workspaceBindings(c).filter(w=>w.enabled)){
    const dir=path.join(c.sessionsRoot,projectKey(w.workspaceRoot));
    try{
      const stat=fs.statSync(dir,{throwIfNoEntry:false});if(!stat)continue;
      if(!stat.isDirectory())throw Error('source workspace path is not a directory');
      for(const id of fs.readdirSync(dir).filter(n=>/^session-[0-9a-f-]{36}$/.test(n))){
        const file=path.join(dir,id,'session.v4.jsonl.zstd');
        if(fs.existsSync(file))files.push({file,id,workspace:w});
      }
    }catch(error){
      if(!issues)throw error;
      issues.push({code:'SOURCE_DIRECTORY',workspaceId:w.id,file:dir,reason:error.message});
    }
  }
  return files;
}
export function duplicateSourceIds(rows){
  const byId=new Map();for(const r of rows){const a=byId.get(r.id)??[];a.push(r);byId.set(r.id,a);}
  return new Map([...byId].filter(([,a])=>a.length>1));
}
export function batchEnabled(c,batch){
  if(!batch.workspaceId)return workspaceBindings(c).some(w=>w.id==='primary'&&w.enabled);
  return workspaceBindings(c).some(w=>w.id===batch.workspaceId&&w.enabled);
}

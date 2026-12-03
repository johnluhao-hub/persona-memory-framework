import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {config,readJson,json,runtimeDir,atomic} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {commit,recover} from './transaction.mjs';
import {WORKSPACES,workspaceBindings,realDirectory,normalizedPath,sourceFiles,duplicateSourceIds} from './workspaces.mjs';
import {readSource} from './source.mjs';
import {hash} from './storage.mjs';
import {qqOwnerScope,qqOwnerBindingStatus} from './qq-owner.mjs';
import {projectKey} from '../film-connect.mjs';

// Explicit same-persona binding migration. Preserve the library and old aliases;
// update the ledger identity and workspace revision in one recoverable commit.
export function addPersonaPreset(root,preset,{reason,workspaceId='primary'}={}){
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(preset??''))throw Error('invalid persona preset');
  if(typeof reason!=='string'||!reason.trim())throw Error('explicit same-persona migration reason required');
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    const state=readJson(path.join(runtimeDir(root),'state.json'));
    if(state.identity?.libraryId!==c.libraryId||json(state.identity.personaPresets)!==json([...c.personaPresets].sort()))throw Error('existing identity mismatch; restore before migration');
    const entries=structuredClone(workspaceBindings(c)),workspace=entries.find(w=>w.id===workspaceId);
    if(!workspace)throw Error('unknown workspace');
    if(c.personaPresets.includes(preset)&&workspace.personaPresets.includes(preset))return {changed:false,libraryId:c.libraryId,preset,workspaceId};
    const stamp=new Date().toISOString(),presets=[...new Set([...c.personaPresets,preset])];
    const raw=readJson(path.join(root,'_状态/runtime-config.json'));
    raw.personaPresets=presets;raw.bindingMigration={at:stamp,reason:reason.trim()};
    state.identity.personaPresets=[...presets].sort();
    workspace.personaPresets=[...new Set([...workspace.personaPresets,preset])];
    const registry={schema:1,libraryId:c.libraryId,revision:(Number.isSafeInteger(c.workspaceRevision)?c.workspaceRevision:0)+1,updatedAt:stamp,workspaces:entries};
    const result=commit(root,{key:'persona-binding:'+randomUUID(),changes:{'_状态/运行时/state.json':json(state),'_状态/runtime-config.json':json(raw),[WORKSPACES]:json(registry)}});
    atomic(path.join(runtimeDir(root),'wake.json'),json({reason:'persona-binding',at:stamp}));
    return {changed:true,libraryId:c.libraryId,preset,workspaceId,revision:registry.revision,commitId:result.commitId??result.id??null};
  });
}

// This narrow grant is never equivalent to allowing the QQ presets everywhere.
export function grantQQOwner(root,{bridgeRoot,reason}={}){
  if(typeof reason!=='string'||!reason.trim())throw Error('explicit owner-private authorization reason required');
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    const bridge=realDirectory(bridgeRoot),settings=readJson(path.join(bridge,'config.json')).personaRuntime;
    const manifest=readJson(path.join(bridge,'state/owner-persona-sessions.json'));
    if(settings?.enabled!==true||settings.libraryId!==c.libraryId||manifest.libraryId!==c.libraryId)throw Error('prepared QQ owner binding missing');
    const gate={kind:'qq-owner-private',bridgeRoot:bridge,libraryId:c.libraryId,ownerHash:settings.ownerHash,roleHash:settings.roleHash};
    const rows=Object.entries(manifest.sessions??{});if(!rows.length)throw Error('no authenticated owner-private sessions');
    const cwds=new Set(rows.map(([,r])=>realDirectory(r.cwd)));if(cwds.size!==1)throw Error('owner binding must use one explicit workspace');
    const cwd=[...cwds][0],presets=['qq-chat','qq-chat-v2'];
    for(const [id,r]of rows)if(!qqOwnerScope({id,cwd:r.cwd,agentPreset:r.preset},gate,c.libraryId))throw Error('prepared owner session rejected');
    const entries=structuredClone(workspaceBindings(c));if(entries.some(w=>w.id==='qq-owner'||normalizedPath(w.workspaceRoot)===normalizedPath(cwd)))throw Error('QQ workspace already exists; inspect before changing it');
    const state=readJson(path.join(runtimeDir(root),'state.json'));
    if(state.identity?.libraryId!==c.libraryId||json(state.identity.personaPresets)!==json([...c.personaPresets].sort()))throw Error('existing identity mismatch');
    const stamp=new Date().toISOString(),raw=readJson(path.join(root,'_状态/runtime-config.json'));
    raw.personaPresets=[...new Set([...raw.personaPresets,...presets])];state.identity.personaPresets=[...raw.personaPresets].sort();
    entries.push({id:'qq-owner',workspaceRoot:cwd,factRoot:path.resolve(root),projectId:'qq-owner-private',name:'QQ owner 私聊',personaPresets:presets,enabled:true,installedAt:stamp,sourceGate:gate});
    const registry={schema:1,libraryId:c.libraryId,revision:(Number.isSafeInteger(c.workspaceRevision)?c.workspaceRevision:0)+1,updatedAt:stamp,authorization:reason.trim(),workspaces:entries};
    const next={...c,personaPresets:raw.personaPresets,workspaces:entries};
    if(duplicateSourceIds(sourceFiles(next,projectKey)).size)throw Error('SESSION_ID_CONFLICT');
    // Only manifest rows individually authorized for history bypass the new-source cutoff.
    // No cursors, receipts, watermarks, raw events or memory records are forged here.
    commit(root,{key:'qq-owner-grant:'+randomUUID(),changes:{'_状态/运行时/state.json':json(state),'_状态/runtime-config.json':json(raw),[WORKSPACES]:json(registry)}});
    atomic(path.join(runtimeDir(root),'wake.json'),json({reason:'qq-owner-grant',at:stamp}));
    return {libraryId:c.libraryId,workspaceId:'qq-owner',authorizedSessions:rows.length,groupAccess:false,revision:registry.revision};
  });
}

// A registry update and its installation cutoff share the existing write-ahead journal.
export function refreshQQOwnerRole(root,{bridgeRoot,oldRoleHash,newRoleHash,reason,author}={}){
  if(typeof reason!=='string'||!reason.trim()||typeof author!=='string'||!author.trim())throw Error('explicit same-persona authorization reason and author required');
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    const bridge=realDirectory(bridgeRoot),entries=structuredClone(workspaceBindings(c)),w=entries.find(w=>w.id==='qq-owner');
    if(!w||normalizedPath(w.sourceGate?.bridgeRoot)!==normalizedPath(bridge))throw Error('existing QQ owner grant not found for this bridge');
    const gate=w.sourceGate;
    if(gate.roleHash===newRoleHash&&qqOwnerBindingStatus(gate,c.libraryId).ready)return {changed:false,revision:c.workspaceRevision};
    if(gate.roleHash!==oldRoleHash||!/^\w{64}$/.test(newRoleHash??''))throw Error('QQ role hash changed concurrently or invalid new hash');
    const proposed={...gate,roleHash:newRoleHash},status=qqOwnerBindingStatus(proposed,c.libraryId);if(!status.ready)throw Error(status.reason);
    const manifest=readJson(path.join(bridge,'state/owner-persona-sessions.json')),rows=Object.entries(manifest.sessions??{});
    if(!rows.length||rows.some(([id,r])=>normalizedPath(r.cwd)!==normalizedPath(w.workspaceRoot)||!w.personaPresets.includes(r.preset)||!qqOwnerScope({id,cwd:r.cwd,agentPreset:r.preset},proposed,c.libraryId)))throw Error('prepared owner-private session does not match the existing workspace grant');
    const stamp=new Date().toISOString();w.sourceGate=proposed;w.roleRevisions=[...(w.roleRevisions??[]),{at:stamp,oldRoleHash,newRoleHash,reason:reason.trim(),author}];
    const old=readJson(path.join(root,WORKSPACES)),doc={...old,revision:c.workspaceRevision+1,updatedAt:stamp,workspaces:entries};
    commit(root,{key:'qq-owner-role:'+randomUUID(),changes:{[WORKSPACES]:json(doc)}});
    atomic(path.join(runtimeDir(root),'wake.json'),json({reason:'qq-owner-role',at:stamp}));
    return {changed:true,libraryId:c.libraryId,revision:doc.revision,authorizedSessions:rows.length,groupAccess:false};
  });
}

export function changeWorkspace(root,{action='add',id,workspaceRoot,factRoot,projectId,name,personaPresets}={}){
  return withLibraryLock(root,()=>{
    recover(root);const c=config(root);if(!c)throw Error('runtime not initialized');
    if(!/^[a-z][a-z0-9-]{0,63}$/.test(id??''))throw Error('workspace requires a stable lowercase id');
    const entries=structuredClone(workspaceBindings(c)),old=entries.find(w=>w.id===id);
    const state=readJson(path.join(runtimeDir(root),'state.json'));
    state.sourceOwners??={};
    for(const s of Object.keys(state.cursors))state.sourceOwners[s]??={workspaceId:'primary',platform:'dsh'};
    const stamp=new Date().toISOString();
    if(action==='add'||action==='relocate'){
      if(action==='add'&&old)throw Error('workspace id exists; use enable/disable or relocate');
      if(action==='relocate'){
        if(!old||old.enabled)throw Error('relocate requires an existing disabled workspace; close its sessions first');
        const jobs=path.join(runtimeDir(root),'jobs');
        if(fs.existsSync(jobs)&&fs.readdirSync(jobs).some(j=>{const batch=readJson(path.join(jobs,j,'evidence.json'),null);return batch&&(batch.workspaceId??'primary')===id&&!state.receipts[batch.id];}))throw Error('complete pending workspace jobs before relocation; nothing was changed');
      }
      const cwd=realDirectory(workspaceRoot),facts=realDirectory(factRoot??cwd);
      if(entries.some(w=>w.id!==id&&normalizedPath(w.workspaceRoot)===normalizedPath(cwd)))throw Error('workspace path already registered');
      projectId??=old?.projectId;
      if(typeof projectId!=='string'||!projectId.trim())throw Error('explicit --project required');
      const legacy=readJson(path.join(root,'_状态/任务上下文/项目.json'),{projects:[]});
      if(entries.some(w=>w.id!==id&&w.projectId===projectId)||(legacy.projects??[]).some(p=>p.projectId===projectId))throw Error('project id already registered');
      const presets=personaPresets??old?.personaPresets??[...c.personaPresets];
      if(!presets.length||presets.some(p=>!c.personaPresets.includes(p)))throw Error('workspace presets must belong to the existing persona identity');
      const w={id,workspaceRoot:cwd,factRoot:facts,projectId,name:name??old?.name??projectId,personaPresets:presets,enabled:true,installedAt:stamp};
      if(old){w.previousLocations=[...(old.previousLocations??[]),{workspaceRoot:old.workspaceRoot,factRoot:old.factRoot,until:stamp}];entries.splice(entries.indexOf(old),1,w);}else entries.push(w);
      const next={...c,workspaces:entries},rows=sourceFiles(next,projectKey),duplicates=duplicateSourceIds(rows);
      if(duplicates.size)throw Error('SESSION_ID_CONFLICT: same DSH session id in multiple registered sources');
      for(const row of rows.filter(r=>r.workspace.id===id)){
        const s=readSource(row.file,next);
        if(s.header.id!==row.id)throw Error('source header session id disagrees with directory');
        if(s.classification.kind==='uncertain')throw Error('cannot establish cutoff: '+s.classification.reason);
        if(s.classification.kind!=='main')continue;
        if(s.classification.workspaceId!==id)throw Error('source header disagrees with registered source directory');
        if(state.cursors[s.header.id]||state.sourceOwners[s.header.id])throw Error('SESSION_ID_CONFLICT: session already belongs to an existing source');
        const jobs=path.join(runtimeDir(root),'jobs');
        if(fs.existsSync(jobs)&&fs.readdirSync(jobs).some(j=>readJson(path.join(jobs,j,'evidence.json'),null)?.sessionId===s.header.id))throw Error('SESSION_ID_CONFLICT: session already queued');
        const seq=s.events.filter(e=>Number.isSafeInteger(e.seq)).at(-1)?.seq??-1;
        const cursor={throughSeq:seq,prefixHash:hash(s.prefix(seq)),reason:'excluded-at-workspace-registration',classification:'main'};
        state.cursors[s.header.id]=cursor;state.excludedAtInstall[s.header.id]=cursor;
        state.sourceOwners[s.header.id]={workspaceId:id,platform:'dsh'};
      }
      if(action==='relocate')w.enabled=false;
    }else if(action==='disable'||action==='enable'){
      if(!old)throw Error('unknown workspace id');
      if(action==='enable'){realDirectory(old.workspaceRoot);realDirectory(old.factRoot);}
      old.enabled=action==='enable';old.updatedAt=stamp;
    }else throw Error('workspace action must be add, relocate, enable or disable');
    const doc={schema:1,libraryId:c.libraryId,revision:(Number.isSafeInteger(c.workspaceRevision)?c.workspaceRevision:0)+1,updatedAt:stamp,workspaces:entries};
    // Publish the grant only after its cutoff is durable; recover finishes a partial plan.
    commit(root,{key:'workspace:'+randomUUID(),changes:{'_状态/运行时/state.json':json(state),[WORKSPACES]:json(doc)}});
    // Wake already-loaded adapters; config is reread before matching every agent and job.
    atomic(path.join(runtimeDir(root),'wake.json'),json({reason:'workspace-registry',at:stamp}));
    return {libraryId:c.libraryId,revision:doc.revision,workspaces:entries,history:'pre-registration ranges excluded; no memories or relation effects imported'};
  });
}

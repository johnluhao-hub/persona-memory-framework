import {memoryHeader} from './runtime/runtime-policy-view.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {initialize} from './runtime/scheduler.mjs';
import {config,hash,json,atomic,readJson,runtimeDir} from './runtime/storage.mjs';
import {defaultRelation} from './relation.mjs';
import {projectKey} from './film-connect.mjs';
import {readSource} from './runtime/source.mjs';
import {reconstructionStore,setReconstruction} from './runtime/reconstruction-jobs.mjs';

export function initializeQQAnchorReading(root,{author,reason}={}){
  const cfg=config(root);if(!cfg?.qqChannel)throw Error('QQ child library required');
  if(!author?.trim()||!reason?.trim())throw Error('explicit author and reason required');
  // Preserve an existing operator choice, including disabled reconstruction.
  if(reconstructionStore(root))return {unchanged:true};
  return setReconstruction(root,{enabled:true,automatic:false,author,reason});
}

// Operator-only onboarding. Existing conversations are frozen at the official init
// cutoff, retained for on-demand recall, and never replayed as new experiences.
export function connectQQChannels(root,{bridgeRoot,reason,author}={}){
  if(!reason?.trim()||!author?.trim())throw Error('explicit authorization and verified author required');
  root=fs.realpathSync(root);bridgeRoot=fs.realpathSync(bridgeRoot);
  const owner=config(root);if(!owner)throw Error('owner framework is not initialized');
  const file=path.join(bridgeRoot,'config.json'),before=fs.readFileSync(file,'utf8'),cfg=JSON.parse(before);
  if(cfg.personaRuntime?.enabled!==true||cfg.personaRuntime.libraryId!==owner.libraryId)throw Error('existing owner framework binding required');
  const map=readJson(path.join(bridgeRoot,'state/sessions.json')).sessions??{},role=readJson(path.join(bridgeRoot,'state/current-role.json')).role;
  if(typeof role!=='string'||/[\\/]/.test(role))throw Error('invalid role');
  const persona=fs.readFileSync(path.join(bridgeRoot,'roles',role+'.md'),'utf8'),roleHash=hash(persona);
  if(roleHash!==cfg.personaRuntime.roleHash)throw Error('persona binding needs explicit repair');
  const keys=Object.keys(map).filter(key=>{
    if(!/^(group|private):\d+$/.test(key)||key==='private:'+String(cfg.ownerQQ))return false;
    const [kind,id]=key.split(':'),field=kind==='group'?'groups':'private',deny=(cfg.deny?.[field]??[]).map(String),allow=(cfg.allow?.[field]??[]).map(String);
    return !deny.includes(id)&&(allow.includes(id)||cfg.allowAllWhenEmpty===true&&!allow.length);
  });
  const manifestFile=path.join(bridgeRoot,'state/channel-persona-sessions.json'),manifest=readJson(manifestFile,{schema:1,scopes:{}});
  if(manifest.schema!==1)throw Error('invalid channel manifest');
  const libraries=[];cfg.personaRuntime.channelMemory??={};cfg.personaRuntime.channelMemory.scopes??={};
  for(const key of keys){
    const libraryRoot=path.join(bridgeRoot,'state/persona-libraries',hash(key).slice(0,24)),cwd=cfg.sessionCwd?fs.realpathSync(cfg.sessionCwd):path.join(bridgeRoot,'state/agents');
    let child=config(libraryRoot);
    if(!child){
      const seeds={'库/①人格.md':persona,'库/PROTOCOL.md':fs.readFileSync(path.join(root,'库/PROTOCOL.md'),'utf8'),'库/表达纪律.md':fs.readFileSync(path.join(root,'库/表达纪律.md'),'utf8'),'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':memoryHeader.join('\n')+'\n\n尚无经过审核的记忆。\n','_状态/适应层.md':'# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n','_状态/关系.json':json(defaultRelation()),'库/底片/会话清单.jsonl':''};
      for(const [p,value]of Object.entries(seeds)){const dest=path.join(libraryRoot,p);if(fs.existsSync(dest))throw Error('partial library exists; inspect before resume');atomic(dest,value);}
      child=initialize(libraryRoot,{personaPresets:['qq-chat','qq-chat-v2'],workspaceRoot:cwd,sessionsRoot:owner.sessionsRoot});
    }
    if(child.qqChannel&&child.qqChannel.key!==key)throw Error('existing child scope mismatch');
    const gate={kind:'qq-channel',key,bridgeRoot,libraryId:child.libraryId,roleHash};
    const source=readSource(path.join(child.sessionsRoot,projectKey(cwd),map[key],'session.v4.jsonl.zstd'),child);
    const old=manifest.scopes[key];if(old&&(old.libraryId!==child.libraryId||old.roleHash!==roleHash))throw Error('existing channel binding changed');
    const row={key,cwd:source.header.cwd,preset:source.header.agentPreset};
    if(!['qq-chat','qq-chat-v2'].includes(row.preset))throw Error('channel preset not supported');
    const cursor=readJson(path.join(runtimeDir(libraryRoot),'state.json')).excludedAtInstall?.[map[key]];
    if(!old&&!cursor)throw Error('official installation cutoff missing');
    manifest.scopes[key]??={libraryId:child.libraryId,roleHash,sessions:{},messageFacts:{},messageSessions:{}};
    manifest.scopes[key].sessions[map[key]]??={...row,legacy:{throughSeq:cursor.throughSeq,prefixHash:cursor.prefixHash}};
    const stamp=new Date().toISOString();
    if(!child.qqChannel){
      atomic(path.join(libraryRoot,'_状态/运行时/workspaces.json'),json({schema:1,libraryId:child.libraryId,revision:1,updatedAt:stamp,workspaces:[{id:'primary',workspaceRoot:cwd,factRoot:libraryRoot,projectId:null,name:'QQ independent conversation',personaPresets:child.personaPresets,enabled:true,installedAt:child.installedAt,sourceGate:gate}]}));
      const raw=readJson(path.join(libraryRoot,'_状态/runtime-config.json'));raw.qqChannel={key,maintenanceIntervalMs:1800000,reason,author,at:stamp};atomic(path.join(libraryRoot,'_状态/runtime-config.json'),json(raw));
    }
    initializeQQAnchorReading(libraryRoot,{author,reason});
    cfg.personaRuntime.channelMemory.scopes[key]={libraryId:child.libraryId,root:libraryRoot,roleHash};
    libraries.push({scopeHash:hash(key),root:libraryRoot,libraryId:child.libraryId});
  }
  // Keep grants that are not currently active. A revoked bridge allowlist still
  // blocks live use; registration is never broadened to arbitrary conversation IDs.
  cfg.personaRuntime.channelMemory.enabled=true;cfg.personaRuntime.channelMemory.frameworkRoot=root;
  if(hash(fs.readFileSync(file))!==hash(before))throw Error('bridge config changed during preparation');
  atomic(manifestFile,json(manifest));atomic(file,json(cfg));
  atomic(path.join(runtimeDir(root),'qq-channels.json'),json({schema:1,ownerLibraryId:owner.libraryId,at:new Date().toISOString(),reason,author,libraries}));
  return {connected:libraries.length,ownerPrivate:'existing library preserved',roots:libraries.map(x=>x.root),history:'official init cutoff; no historical maintenance backfill'};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),options={};for(let i=0;i<args.length;i+=2){if(!['--bridge','--reason','--author'].includes(args[i])||!args[i+1])throw Error('expected --bridge --reason --author');options[args[i]]=args[i+1];}
  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  console.log(json(connectQQChannels(root,{bridgeRoot:options['--bridge'],reason:options['--reason'],author:options['--author']})));
}

#!/usr/bin/env node
// Explicit local owner-private binding. Never imports QQ groups or grants tools.
import fs from 'node:fs';import path from 'node:path';import{pathToFileURL,fileURLToPath}from'node:url';
import{config,hash,json,atomic}from'./runtime/storage.mjs';
import{grantQQOwner}from'./runtime/workspace-registry.mjs';
import{readSource}from'./runtime/source.mjs';import{projectKey}from'./film-connect.mjs';
const args=process.argv.slice(2),val=k=>{const i=args.indexOf(k);return i<0?null:args[i+1];};
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
try{
 const bridge=path.resolve(val('--bridge')??''),reason=val('--reason');
 if(!val('--bridge')||!reason)throw Error('--bridge <local qq-bridge root> --reason <owner-private authorization> required');
 const c=config(root);if(!c)throw Error('runtime not initialized');
 if(c.workspaces.some(w=>w.id==='qq-owner'))throw Error('owner-private workspace already registered; no bridge or library configuration changed');
 const file=path.join(bridge,'config.json'),raw=fs.readFileSync(file,'utf8'),stat=fs.statSync(file),cfg=JSON.parse(raw);
 const owner=String(cfg.ownerQQ??'');if(!/^\d+$/.test(owner))throw Error('actual ownerQQ not configured');
 const state=JSON.parse(fs.readFileSync(path.join(bridge,'state/sessions.json'),'utf8')),key='private:'+owner,id=state.sessions?.[key];
 if(!id)throw Error('no active owner-private session; send a natural private message first');
 const role=JSON.parse(fs.readFileSync(path.join(bridge,'state/current-role.json'),'utf8')).role;
 if(typeof role!=='string'||/[\\/]/.test(role))throw Error('invalid role');
 const settings={enabled:true,libraryId:c.libraryId,ownerHash:hash(owner),roleHash:hash(fs.readFileSync(path.join(bridge,'roles',role+'.md')))};
 if(cfg.personaRuntime&&json(cfg.personaRuntime)!==json(settings))throw Error('existing QQ persona settings differ; inspect before replacing');
 const cwd=cfg.sessionCwd?path.resolve(cfg.sessionCwd):path.join(bridge,'state/agents');
 const source=readSource(path.join(c.sessionsRoot,projectKey(cwd),id,'session.v4.jsonl.zstd'),c);
 if(source.header.cwd!==cwd||!['qq-chat','qq-chat-v2'].includes(source.header.agentPreset))throw Error('owner mapping disagrees with actual session header');
 const {recordOwnerPersonaSession}=await import(pathToFileURL(path.join(bridge,'src/persona-owner-binding.mjs')).href);
 cfg.personaRuntime=settings;
 if(fs.readFileSync(file,'utf8')!==raw||fs.statSync(file).mtimeMs!==stat.mtimeMs)throw Error('QQ config concurrently changed');
 atomic(file,json(cfg));
 const historicalMessageIds=[];
 for(const e of source.events){if(e.type!=='user/message'||e.data?.source?.kind!=='user')continue;for(const b of e.data.content??[]){if(b.type!=='text')continue;const marker='【本次消息快照】\n',at=b.text.lastIndexOf(marker);if(at<0)continue;let p;try{p=JSON.parse(b.text.slice(at+marker.length).split('\n')[0]);}catch{continue;}for(const m of p.messages??[])if(m.isOwner===true&&m.isSelf!==true&&String(m.userId)===owner&&m.messageId!=null)historicalMessageIds.push(String(m.messageId));}}
 recordOwnerPersonaSession(bridge,{key,sessionId:id,cwd,preset:source.header.agentPreset,includeHistory:true,historicalMessageIds});
 console.log(json(grantQQOwner(root,{bridgeRoot:bridge,reason})));
}catch(e){console.error(e.code??'ERROR',e.message);process.exitCode=1;}

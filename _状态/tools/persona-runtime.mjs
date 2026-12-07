#!/usr/bin/env node
import fs from 'node:fs';
import {memoryCommand,formatMemory} from './memory-management.mjs';
import {setReconstruction,reconstructionStatus,reconstructionPlan,revokeRepresentation,setWarmOverride,setAnchorTier,retryReconstruction,requestCapacity,stageReconstruction,queueReconstruction,setReconstructionBudget,migrateReconstructionReview} from './runtime/reconstruction-jobs.mjs';
import {publicContext} from './runtime/reconstruction.mjs';
import {repairQQEvidence} from './runtime/qq-evidence-repair.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {initialize,discover,status,retry} from './runtime/scheduler.mjs';
import {recover,published,commit} from './runtime/transaction.mjs';
import {writeIndex} from './runtime/session-index.mjs';
import {config,readJson,json,inside,atomic} from './runtime/storage.mjs';
import {withLibraryLock} from './runtime/lock.mjs';
import {changeWorkspace,addPersonaPreset,refreshQQOwnerRole} from './runtime/workspace-registry.mjs';
import {workspaceBindings} from './runtime/workspaces.mjs';
import {doctor} from './runtime/diagnostics.mjs';
import {sourceOpen,sourceRefs,sourceSearch} from './runtime/source-access.mjs';
import {budgetReport} from './runtime/budget-observation.mjs';
import {relationHistory} from './runtime/relation-view.mjs';
import {usageReport} from './runtime/usage-ledger.mjs';
import {contextReport,renderContextReport} from './runtime/context-inspection.mjs';
import {publicationReport,renderPublicationReport} from './runtime/publication-audit.mjs';
import {compactLibraries} from './runtime/compact-journal.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const [command,...args]=process.argv.slice(2);
try{
  let result,outputText=null;
  if(command==='init')result=initialize(root,{personaPresets:args});
  else if(command==='memory'){
    const jsonMode=args.includes('--json');
    result=memoryCommand(root,args);
    if(!jsonMode)outputText=formatMemory(result);
  }
  else if(command==='reconstruction'){
    const [action,...rest]=args;
    if(action==='status'&&!rest.length)result=reconstructionStatus(root);
    else if(action==='plan'&&!rest.length)result=reconstructionPlan(root);
    else if(['hold-warm','release-warm','pin-tier','unpin-tier'].includes(action)){
      const [entryId,...flags]=rest,options={};
      for(let i=0;i<flags.length;i++){
        if(flags[i]==='--preview'&&options.preview===undefined){options.preview=true;continue;}
        const k={'--source-hash':'sourceHash','--author':'author','--reason':'reason',...(action==='pin-tier'?{'--tier':'tier'}:{})}[flags[i]];
        if(!k||Object.hasOwn(options,k)||!flags[i+1]||flags[i+1].startsWith('--'))throw Error('invalid anchor override option');
        options[k]=flags[++i];
      }
      result=['pin-tier','unpin-tier'].includes(action)?setAnchorTier(root,entryId,{...options,tier:action==='unpin-tier'?null:options.tier}):
        setWarmOverride(root,entryId,{...options,suspended:action==='hold-warm'});
    }
    else{
      const options={};let id;
      if(['revoke','retry','capacity','stage','queue','budget','migrate-review'].includes(action))id=rest.shift();
      for(let i=0;i<rest.length;i++){const k={'--author':'author','--reason':'reason','--timezone':'timezone','--persona':'personaFile','--automatic':'automatic','--file':'file','--draft-model':'draftModel','--model':'model'}[rest[i]];if(!k||options[k]!==undefined||!rest[i+1])throw Error('invalid reconstruction option');options[k]=rest[++i];}
      if(options.automatic!==undefined){if(!['on','off'].includes(options.automatic))throw Error('--automatic on|off');options.automatic=options.automatic==='on';}
      if(['enable','disable'].includes(action))result=setReconstruction(root,{...options,enabled:action==='enable'});
      else if(action==='revoke')result=revokeRepresentation(root,id,options);
      else if(action==='retry')result=retryReconstruction(root,id,options);
      else if(action==='capacity')result=requestCapacity(root,[id],options);
      else if(action==='migrate-review')result=migrateReconstructionReview(root,id,options);
      else if(action==='budget')result=setReconstructionBudget(root,Number(id),options);
      else if(action==='queue')result=queueReconstruction(root,id,options);
      else if(action==='stage'){if(!options.file)throw Error('stage requires --file');const candidate=JSON.parse(fs.readFileSync(options.file,'utf8'));result=stageReconstruction(root,id,{...options,candidate});}
      else throw Error('reconstruction status|plan|enable|disable|revoke|hold-warm|release-warm|pin-tier|unpin-tier|retry|capacity|stage|queue|budget|migrate-review');
    }
  }
  else if(command==='preset'){
    if(args[0]!=='add'||args.length!==4||args[2]!=='--reason')throw Error('preset add <id> --reason <same-persona migration reason>');
    result=addPersonaPreset(root,args[1],{reason:args[3]});
  }
  else if(command==='workspace'){
    const [action,id,...rest]=args;
    if(action==='list'){if(id||rest.length)throw Error('workspace list takes no options');const c=config(root);if(!c)throw Error('runtime not initialized');result={libraryId:c.libraryId,revision:c.workspaceRevision,workspaces:workspaceBindings(c)};}
    else{
      const options={action,id},keys={'--cwd':'workspaceRoot','--facts':'factRoot','--project':'projectId','--name':'name','--presets':'personaPresets'};
      for(let i=0;i<rest.length;i++){const key=keys[rest[i]];if(!key||!rest[i+1]||rest[i+1].startsWith('--')||options[key]!==undefined)throw Error('unknown/duplicate/missing workspace option: '+rest[i]);const value=rest[++i];options[key]=key==='personaPresets'?value.split(',').filter(Boolean):value;}
      if(!['add','relocate'].includes(action)&&rest.length)throw Error('enable/disable takes only the workspace id');
      result=changeWorkspace(root,options);
    }
  }
  else if(command==='owner-role-refresh'){
    const options={},keys={'--bridge':'bridgeRoot','--old-hash':'oldRoleHash','--new-hash':'newRoleHash','--reason':'reason','--author':'author'};
    for(let i=0;i<args.length;i++){const key=keys[args[i]];if(!key||options[key]!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw Error('owner-role-refresh requires --bridge --old-hash --new-hash --reason --author');options[key]=args[++i];}
    result=refreshQQOwnerRole(root,options);
  }
  else if(command==='relation'){
    const [action,kind,...rest]=args,options={};
    if(action!=='history')throw Error('relation history <trail|milestones> [--bundle ID] [--hash H] [--cursor C] [--limit chars]');
    for(let i=0;i<rest.length;i++){const key={'--bundle':'bundleId','--hash':'sourceHash','--cursor':'cursor','--limit':'limit'}[rest[i]];if(!key||options[key]!==undefined||!rest[i+1]||rest[i+1].startsWith('--'))throw Error('unknown/duplicate/missing relationship history option');options[key]=rest[++i];}
    result=relationHistory(root,kind,options);
  }
  else if(command==='source'){
    const [action,value,...rest]=args,options={};
    for(let i=0;i<rest.length;i++){const key={'--cursor':'cursor','--limit':'limit','--session':'sessionId','--match':'match'}[rest[i]];if(!key||options[key]!==undefined||!rest[i+1]||rest[i+1].startsWith('--'))throw Error('unknown/duplicate/missing source option');options[key]=rest[++i];}
    if(action==='open'&&!options.sessionId&&!options.match)result=sourceOpen(root,value,options);
    else if(action==='refs'&&!rest.length)result=sourceRefs(root,value);
    else if(action==='search'&&options.sessionId)result=sourceSearch(root,options.sessionId,value,options);
    else throw Error('source open <log:session-UUID#seq=N[-M]|#summary=N> [--cursor C] [--limit chars] | source refs <session-UUID> | source search <query> --session <session-UUID> [--match exact|normalized|near] [--cursor C] [--limit count]');
  }
  else if(command==='inspect'){
    const options={};let format='json';
    for(let i=0;i<args.length;i++){
      if(['--text','--html'].includes(args[i])){if(format!=='json')throw Error('choose only one inspect output format');format=args[i].slice(2);continue;}
      const key={'--session':'sessionId','--limit':'limit'}[args[i]];
      if(!key||options[key]!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw Error('inspect [--session UUID] [--limit 1-100] [--text|--html]');options[key]=args[++i];
    }
    result=contextReport(root,options);
    if(format!=='json')outputText=renderContextReport(result,{html:format==='html'});
  }
  else if(command==='publication'){
    const options={};let text=false;
    for(let i=0;i<args.length;i++){
      if(args[i]==='--text'&&!text){text=true;continue;}
      const key={'--bundle':'bundleId','--limit':'limit'}[args[i]];
      if(!key||options[key]!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw Error('publication [--bundle HASH] [--limit 1-20] [--text]');options[key]=args[++i];
    }
    result=publicationReport(root,options);if(text)outputText=renderPublicationReport(result);
    if(result.issues.length||result.snapshot!=='stable')process.exitCode=1;
  }
  else if(command==='compact-journal'){
    const bound=args.length===3&&args[0]==='--apply'&&args[1]==='--preview'&&args[2];
    if(!bound&&(args.length>1||args.length&&!['--dry-run','--apply'].includes(args[0])))throw Error('compact-journal [--dry-run|--apply [--preview FILE]]');
    result=compactLibraries(root,{apply:args[0]==='--apply',expectedPreview:bound?JSON.parse(fs.readFileSync(args[2],'utf8')):undefined});
    if(result.libraries.some(r=>!r.verified))process.exitCode=1;
  }
  else if(command==='usage'){
    if(args.length&&!(args.length===2&&args[0]==='--day'))throw Error('usage accepts only --day YYYY-MM-DD');
    result=usageReport(root,{day:args[1]});
  }
  else if(command==='budget'){
    if(args.length&&!(args.length===2&&args[0]==='--limit'))throw Error('budget accepts only --limit <1-100>');
    result=budgetReport(root,{limit:args[1]??20});
  }
  else if(command==='doctor'){
    if(args.some(a=>a!=='--deep')||new Set(args).size!==args.length)throw Error('doctor accepts only --deep');
    result=doctor(root,{deep:args.includes('--deep')});
    if(result.overall==='error')process.exitCode=1;
  }
  else if(command==='repair-qq'){
    const options={apply:args.includes('--apply')};
    for(let i=0;i<args.length;i++){if(args[i]==='--apply')continue;const key={'--reason':'reason','--author':'author'}[args[i]];if(!key||!args[i+1]||args[i+1].startsWith('--')||options[key])throw Error('repair-qq [--apply --reason TEXT --author AUTHOR]');options[key]=args[++i];}
    result=repairQQEvidence(root,options);
  }
  else if(command==='status'||!command)result=status(root);
  else if(command==='discover'){
    // 派生索引的追平在 scheduler.discover() 里做 —— 宿主的 maintain 也是从那里进的，
    // 只挂在 CLI 后面等于实际后台永远追不上（R4-D）。这里不再重复写一次。
    result=discover(root);
  }
  else if(command==='index'){
    result=writeIndex(root,{...(args.includes('--rebuild')?{previous:null}:{})});
  }
  else if(command==='recover'){
    // 恢复期的临时失败不会把计划判死，但也不能让它悄悄留在那儿 ——
    // recovered 是这一轮真正完成的，retried 是「计划还在、等下一次」的，rejected 是收口了的。
    const retry=[],rejected=[];
    result={recovered:recover(root,{retry,rejected}),retried:retry,rejected};
  }
  else if(command==='context')result=publicContext(published(root));
  else if(command==='retry'){
    result=retry(root,args[0],{discardDraft:args.includes('--discard-draft')});
  }
  else if(command==='suspend'){
    const key=args[0];if(!key)throw Error('suspend requires reflection key');
    result=withLibraryLock(root,()=>{
      recover(root);const p='_状态/运行时/reflections.json',r=readJson(inside(root,p));
      const rule=r.patterns[key];if(!rule)throw Error('unknown reflection');rule.status='suspended';rule.reason='explicit local suspension';
      const a='_状态/适应层.md',raw=fs.readFileSync(inside(root,a),'utf8');
      const escaped=key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      const next=raw.split('\n').filter(l=>!new RegExp('reflection '+escaped+'@').test(l)).join('\n');
      return commit(root,{key:'suspend:'+key+':'+Date.now(),changes:{[p]:json(r),[a]:next}});
    });
  }else throw Error('commands: memory list|show|hide|unhide [--json] | inspect [--session UUID] [--limit N] [--text|--html] | doctor [--deep] | publication [--bundle HASH] [--limit 1-20] [--text] | compact-journal [--dry-run|--apply] | source open/refs/search | relation history | budget [--limit N] | usage [--day YYYY-MM-DD] | init <preset...> | workspace list/add/enable/disable | status | discover | recover | context | index [--rebuild] | retry <batchId> [--discard-draft] | suspend <key>');
  console.log(outputText===null?json(result):outputText);
}catch(e){console.error(e.code??'ERROR',e.message);process.exitCode=1;}

#!/usr/bin/env node
// Explicit workspace-scoped hooks. Never edit a user/global config or trust store.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {atomic,hash,json} from '../../_状态/tools/runtime/storage.mjs';

const LABEL='工作事实交接（只读）',BEGIN='<!-- work-handoff:begin -->',END='<!-- work-handoff:end -->';
function read(file){return fs.existsSync(file)?fs.readFileSync(file):null;}
function safeTarget(entry,relative){
  const root=fs.realpathSync(entry);let cursor=root;
  for(const part of relative.split('/')){cursor=path.join(cursor,part);if(fs.existsSync(cursor)&&fs.lstatSync(cursor).isSymbolicLink())throw Error('linked config path rejected');}
  return cursor;
}
function quote(value){
  const s=value.replaceAll('\\','/');
  if(/[\x00-\x1f\x7f"'`$&|;<>%!]/.test(s))throw Error('path cannot be represented safely in a command hook');
  return '"'+s+'"';
}
function managed(h){return h?.statusMessage===LABEL&&typeof h.command==='string'&&(h.command.includes('session-start.mjs')||h.args?.some(a=>typeof a==='string'&&a.endsWith('session-start.mjs')));}
function mergeGroups(groups,handler){
  if(groups!==undefined&&!Array.isArray(groups))throw Error('invalid existing SessionStart configuration');
  const kept=(groups??[]).map(g=>{
    if(!g||!Array.isArray(g.hooks))throw Error('invalid existing hook group');
    return {...g,hooks:g.hooks.filter(h=>!managed(h))};
  }).filter(g=>g.hooks.length);
  return [...kept,{hooks:[handler]}];
}
function object(value,name){if(value===undefined)return {};if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid existing '+name);return value;}
export function bridgeInstructions(root){
  const tool=path.join(root,'平台适配/通用/session-start.mjs').replaceAll('\\','/');
  return [BEGIN,'本工作区为该框架的工作入口；事实根目录：`'+root.replaceAll('\\','/')+'`。其他独立项目遵守其自身规则，本桥接不跨项目。',
    '新会话、恢复或压缩后：若已收到根目录一致的 `kind=work-facts` 启动上下文则复用；否则运行 `node "'+tool+'" --root "'+root.replaceAll('\\','/')+'" --print`，并读该根的AGENTS及工作交接规则。',
    '命令非0、Node缺失/版本不兼容、脚本损坏、权限或根目录错误、索引返回issues时：明确说“索引不可用”，用平台原生读文件工具直接读 `'+root.replaceAll('\\','/')+'/_状态/STATUS.md` 与用户指定任务的真实完整文件，跟随当前摘要的depends查必要事实；不依赖脚本、不反复重试。',
    '具体工作查证不受日期或②限制；普通工作agent只接必要事实；不得冒认人格或旧会话作者。未取得当前平台/模型/会话就不代签。',END].join('\n');
}
export function planInstallation({root,entry,platform,nodePath=process.execPath}={}){
  if(!['codex','zcode'].includes(platform))throw Error('platform must be codex or zcode');
  root=fs.realpathSync(root);entry=fs.realpathSync(entry);
  if(!fs.statSync(root).isDirectory()||!fs.statSync(entry).isDirectory())throw Error('root/entry must be existing directories');
  for(const p of new Set([root,entry]))if(fs.existsSync(path.join(p,'FILES.sha256'))&&fs.existsSync(path.join(p,'AGENTS.md.frozen')))throw Error('frozen baseline is read-only; first copy and activate a working copy');
  for(const relative of ['_状态/STATUS.md','_状态/tools/handoff.mjs','平台适配/通用/session-start.mjs'])if(!fs.existsSync(path.join(root,relative)))throw Error('not an installed framework workspace: '+relative);
  const script=path.join(root,'平台适配/通用/session-start.mjs'),relative=platform==='codex'?'.codex/hooks.json':'.zcode/config.json',file=safeTarget(entry,relative),before=read(file);
  const config=before?JSON.parse(before.toString('utf8').replace(/^\uFEFF/,'')):{};object(config,'config');
  const hooks=object(config.hooks,'hooks');
  if(platform==='codex'){
    const command='node '+quote(script)+' --platform codex --root '+quote(root)+' --entry '+quote(entry);
    config.hooks={...hooks,SessionStart:mergeGroups(hooks.SessionStart,{type:'command',command,timeout:5,statusMessage:LABEL,additionalContextLimit:6000})};
  }else{
    const events=object(hooks.events,'hooks.events');
    config.hooks={...hooks,events:{...events,SessionStart:mergeGroups(events.SessionStart,{type:'process',command:nodePath,args:[script,'--platform','zcode','--root',root,'--entry',entry],timeoutMs:5000,statusMessage:LABEL})}};
  }
  const plans=[];
  const agents=safeTarget(entry,'AGENTS.md'),oldAgents=read(agents),text=oldAgents?.toString('utf8')??'';
  if(entry!==root||text.includes(BEGIN)||!text.includes('索引不可用')){
    const block=bridgeInstructions(root),begin=text.indexOf(BEGIN),end=text.indexOf(END);
    if((begin<0)!==(end<0)||begin>=0&&(end<begin||text.indexOf(BEGIN,begin+BEGIN.length)>=0||text.indexOf(END,end+END.length)>=0))throw Error('invalid existing bridge markers');
    const after=begin<0?text+(text&&!text.endsWith('\n')?'\n':'')+block+'\n':text.slice(0,begin)+block+text.slice(end+END.length);
    if(after!==text)plans.push({relative:'AGENTS.md',file:agents,before:oldAgents,after:Buffer.from(after)});
  }
  const after=Buffer.from(json(config));if(!before?.equals(after))plans.push({relative,file,before,after});
  return {root,entry,platform,plans,activation:'pending-native-hook-review',runtimeHooksEnabled:platform!=='zcode'||hooks.enabled!==false};
}
export function install(options,{beforeWrite}={}){
  const plan=planInstallation(options);if(!plan.plans.length)return {...plan,plans:[],changed:false};
  const backup=path.join(plan.entry,'.framework-handoff-backups',new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID());
  const journal={at:new Date().toISOString(),platform:plan.platform,root:plan.root,entry:plan.entry,state:'PREPARED',activation:plan.activation,files:plan.plans.map(p=>({relative:p.relative,beforeHash:p.before?hash(p.before):null,afterHash:hash(p.after),done:false}))};
  fs.mkdirSync(backup,{recursive:true});
  for(const p of plan.plans)if(p.before){const target=path.join(backup,p.relative);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,p.before);}
  atomic(path.join(backup,'receipt.json'),json(journal));
  try{
    for(const [i,p] of plan.plans.entries()){
      beforeWrite?.(p,i);
      const current=read(p.file);if((current?hash(current):null)!==(p.before?hash(p.before):null))throw Error('configuration changed during install: '+p.relative);
      safeTarget(plan.entry,p.relative);atomic(p.file,p.after);journal.files[i].done=true;atomic(path.join(backup,'receipt.json'),json(journal));
    }
    journal.state='INSTALLED';atomic(path.join(backup,'receipt.json'),json(journal));
    return {changed:true,root:plan.root,entry:plan.entry,platform:plan.platform,backup,activation:plan.activation,runtimeHooksEnabled:plan.runtimeHooksEnabled,files:journal.files};
  }catch(error){journal.state='INCOMPLETE';journal.error=error.message;atomic(path.join(backup,'receipt.json'),json(journal));throw error;}
}
function main(){
  const args=process.argv.slice(2),options={};let check=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--check'){check=true;continue;}
    const k=args[i].replace(/^--/,'');if(!['root','entry','platform'].includes(k)||!args[i+1])throw Error('unknown/missing option');options[k]=args[++i];
  }
  options.root=path.resolve(options.root??path.join(path.dirname(fileURLToPath(import.meta.url)),'../..'));options.entry=path.resolve(options.entry??options.root);
  if(check){const p=planInstallation(options);console.log(json({root:p.root,entry:p.entry,platform:p.platform,upToDate:!p.plans.length,activation:p.activation,runtimeHooksEnabled:p.runtimeHooksEnabled}));}
  else console.log(json(install(options)));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))try{main();}catch(error){console.error(error.message);process.exitCode=1;}

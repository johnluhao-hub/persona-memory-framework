#!/usr/bin/env node
/** Read-only by default: no SDK import or Windows ACL edits.
 * --all inventories metadata, never picks the highest cache as the host.
 * --probe grants ONLY a new empty child of --target; not the real workspace.
 * Exit 0=probe and cleanup succeeded, 1=probe grant failed, 2=undetermined.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
const MODULE_NAME='@deepseek-ai/dsh-sandbox-windows-acl';
const HERE=path.dirname(fileURLToPath(import.meta.url));
const reason=e=>e?.message??String(e);

export function parseArgs(argv){
  const out={target:process.cwd(),dshModule:null,hostCli:null,all:false,probe:false,help:false};
  const values={'--target':'target','--dsh-module':'dshModule','--host-cli':'hostCli'};
  const flags={'--all':'all','--probe':'probe','--help':'help'},seen=new Set();
  for(let i=0;i<argv.length;i++){
    const arg=argv[i];if(seen.has(arg))throw Error('duplicate option: '+arg);seen.add(arg);
    if(values[arg]){const value=argv[++i];if(!value||value.startsWith('--'))throw Error('missing value: '+arg);out[values[arg]]=value;}
    else if(flags[arg])out[flags[arg]]=true;else throw Error('unknown option: '+arg);
  }
  if(out.all&&out.probe)throw Error('--all is metadata-only; --probe requires one explicitly selected installation');
  return out;
}
function inspectInstallation(input){
  let full=fs.realpathSync(input),entry=null;
  if(fs.statSync(full).isFile()){entry=full;full=path.dirname(full);}
  for(let depth=0;depth<5;depth++){
    const manifest=path.join(full,'package.json');
    if(fs.existsSync(manifest)){
      const pkg=JSON.parse(fs.readFileSync(manifest,'utf8'));
      if(pkg.name===MODULE_NAME){
        entry??=['lib/index.js','dist/index.js','index.js'].map(p=>path.join(full,p)).find(p=>fs.existsSync(p));
        if(!entry||!fs.statSync(entry).isFile())throw Error('SDK entry missing: '+full);
        return {pkgDir:full,entry:fs.realpathSync(entry),version:pkg.version??'unknown',metadataOnly:true};
      }
    }
    const parent=path.dirname(full);if(parent===full)break;full=parent;
  }
  throw Error('not a '+MODULE_NAME+' installation: '+input);
}
export function discover(env=process.env){
  const inputs=[],issues=[];
  if(env.DSH_MODULE_ROOT)inputs.push(env.DSH_MODULE_ROOT);
  for(const base of (env.NODE_PATH??'').split(path.delimiter))if(base)inputs.push(path.join(base,MODULE_NAME));
  for(const base of [env.LOCALAPPDATA,env.APPDATA].filter(Boolean)){
    const cache=path.join(base,'npm-cache/_npx');if(!fs.existsSync(cache))continue;
    try{for(const item of fs.readdirSync(cache,{withFileTypes:true}))if(item.isDirectory()&&!item.isSymbolicLink())inputs.push(path.join(cache,item.name,'node_modules',MODULE_NAME));}
    catch(e){issues.push({path:cache,detail:reason(e)});}
  }
  const installs=[],seen=new Set();
  for(const input of inputs){
    if(!fs.existsSync(input))continue;
    try{const item=inspectInstallation(input),key=item.entry.toLowerCase();if(!seen.has(key)){seen.add(key);installs.push(item);}}
    catch(e){issues.push({path:input,detail:reason(e)});}
  }
  return {installs,issues};
}
export function selectInstallation(args){
  let anchor=null,explicit=null;
  if(args.hostCli){
    const cli=fs.realpathSync(args.hostCli);
    if(!fs.statSync(cli).isFile())throw Error('--host-cli must be an existing CLI file');
    anchor={...inspectInstallation(createRequire(cli).resolve(MODULE_NAME)),hostCli:cli,selection:'explicit-host-cli',hostLoaded:'not-checked'};
  }
  if(args.dshModule)explicit={...inspectInstallation(args.dshModule),selection:'explicit-module',hostLoaded:'not-checked'};
  if(anchor&&explicit&&anchor.entry.toLowerCase()!==explicit.entry.toLowerCase())throw Error('explicit SDK does not match selected host CLI resolution');
  return anchor??explicit;
}
export function permissionPlan(target){
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(HERE,'修复沙箱目录权限.ps1'),'-Path',target],{encoding:'utf8',timeout:20000,windowsHide:true});
  if(run.error)throw run.error;
  let data;try{data=JSON.parse(run.stdout.replace(/^\uFEFF/,''));}catch{throw Error('permission inspection failed ('+run.status+'): '+(run.stderr||run.stdout));}
  if(run.status!==0||data.status==='error')throw Error(data.detail??('permission inspection exited '+run.status));
  return data;
}
export async function probeOne(install,target,{load=entry=>import(pathToFileURL(entry).href)}={}){
  const result={version:install.version,entry:install.entry,verdict:'undetermined',scope:'new-child-probe-only',workspaceVerified:false,hostExecution:'not-checked',standing:false,cleanup:{disposed:false,removed:false},code:2};
  let sdk;
  try{sdk=await load(install.entry);}catch(e){return {...result,phase:'import',detail:reason(e)};}
  if(typeof sdk.workspaceWriteSid!=='function'||typeof sdk.AclWriteGrant?.create!=='function')return {...result,phase:'api',detail:'missing workspaceWriteSid or AclWriteGrant.create'};
  let child,grant,granted=false,attemptedGrant=false;
  try{
    child=fs.mkdtempSync(path.join(target,'.dsh-acl-probe-'));result.probeTarget=child;
    grant=sdk.AclWriteGrant.create(sdk.workspaceWriteSid(child));attemptedGrant=true;grant.add(child,false);granted=true;
  }catch(e){result.phase=attemptedGrant?'grant':(child?'initialize-grant':'create-probe');result.detail=reason(e);result.verdict=attemptedGrant?'unusable':'undetermined';result.code=attemptedGrant?1:2;}
  finally{
    if(grant)try{grant.dispose();result.cleanup.disposed=true;}catch(e){result.cleanup.disposeError=reason(e);}
    if(child&&(!grant||result.cleanup.disposed))try{
      const actual=fs.realpathSync(child),relative=path.relative(target,actual);
      if(path.dirname(relative)!=='.'||!path.basename(relative).startsWith('.dsh-acl-probe-')||fs.lstatSync(child).isSymbolicLink())throw Error('probe cleanup path changed');
      // A probe starts empty. Never recursively erase unexpected new contents.
      fs.rmdirSync(actual);result.cleanup.removed=true;
    }catch(e){result.cleanup.removeError=reason(e);}
  }
  if(result.cleanup.disposeError||result.cleanup.removeError){result.verdict='undetermined';result.code=2;}
  else if(granted&&result.cleanup.disposed&&result.cleanup.removed){result.verdict='usable';result.code=0;result.phase='probe-complete';}
  return result;
}
export async function main(argv=process.argv.slice(2),deps={}){
  const args=parseArgs(argv);
  if(args.help)return {code:0,help:'Read-only: --target <workspace> [--host-cli <actual bin.js> | --dsh-module <package/entry>] [--all]. Active empty-child test: add --probe. No real-workspace grants or automatic full-access fallback. See 沙箱问题处理方案.md.'};
  const platform=deps.platform??process.platform;
  const result={schema:2,check:'dsh-sandbox-workspace-write',platform,readOnly:!args.probe,verdict:'undetermined',workspaceVerified:false,hostExecution:'not-checked',code:2};
  if(platform!=='win32')return {...result,detail:'Windows only'};
  const target=fs.realpathSync(args.target);
  if(!fs.statSync(target).isDirectory())throw Error('target must be an existing directory');
  result.target=target;result.permissions=(deps.permissionPlan??permissionPlan)(target);
  const selected=selectInstallation(args),inventory=discover(deps.env??process.env);
  result.selected=selected;result.installs=args.all?inventory.installs:(selected?[selected]:[]);result.discoveryIssues=inventory.issues;
  if(!selected){result.detail='Current host installation not selected; cache inventory does not identify a running host. Supply --host-cli from its launcher.';return result;}
  if(!args.probe){
    result.detail=result.permissions.status==='repairable'?'Current owner lacks WRITE_OWNER; review scoped repair plan before host testing.':'Read-only preconditions collected; actual workspace and sandbox execution remain unverified.';
    return result;
  }
  result.probe=await probeOne(selected,target,deps);result.verdict=result.probe.verdict;result.code=result.probe.code;
  result.detail='Result applies only to this new empty child. It does not certify the existing workspace or a running host.';
  return result;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const {code=2,...payload}=await main();console.log(JSON.stringify(payload,null,2));process.exitCode=code;}
  catch(e){console.log(JSON.stringify({schema:2,verdict:'undetermined',workspaceVerified:false,detail:reason(e)},null,2));process.exitCode=2;}
}


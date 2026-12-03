#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {initialize,status} from '../../_状态/tools/runtime/scheduler.mjs';
import {config,atomic,json,hash,runtimeDir} from '../../_状态/tools/runtime/storage.mjs';
import {buildRelease} from '../../_状态/tools/runtime/deployment.mjs';
import {defaultProfile,inspectProfile,checkManagedProfile,installProbe,removeProbe,stripProbeBlock,probeStatus} from './host-profile.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const begin='# persona-runtime:begin',end='# persona-runtime:end';
try{
  const args=process.argv.slice(2),options={};
  for(let i=0;i<args.length;i++){
    const k=args[i];if(Object.hasOwn(options,k))throw Error('duplicate option: '+k);
    if(['--desktop','--probe','--remove-probe','--check'].includes(k))options[k]=true;
    else if(['--profile','--presets'].includes(k)&&args[i+1]&&!args[i+1].startsWith('--'))options[k]=args[++i];
    else throw Error('unknown/missing option: '+k);
  }
  if(['--probe','--remove-probe','--check'].filter(k=>options[k]).length>1)throw Error('choose only one of --probe, --remove-probe, --check');
  const desktop=options['--desktop']===true,profile=path.resolve(options['--profile']??defaultProfile(desktop));
  const presets=options['--presets']?.split(',').map(s=>s.trim());if(presets?.some(s=>!s))throw Error('--presets must contain nonempty real preset IDs');
  if((options['--probe']||options['--remove-probe'])&&!desktop)throw Error('host probe actions require --desktop and the actual Desktop profile');
  const host=inspectProfile({root,profile,desktop});
  if(options['--check']){
    console.log(json({root,profile,host,configured:host.profileExists&&fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8').includes(begin),...status(root)}));
    if(!host.readyForInstallation)process.exitCode=1;
  }else if(options['--probe']){
    console.log(json(installProbe(root,profile)));
  }else if(options['--remove-probe']){
    console.log(json(removeProbe(root,profile)));
  }else{
    if(!host.readyForInstallation)throw Error(desktop?(host.probe?.reason??'Actual Desktop profile is missing; do not install SDK copies into web'):'Web profile SDK files missing. For official Desktop use --desktop --probe; do not populate web to imitate Desktop. Profile: '+profile);
    if(!config(root)&&!presets?.length)throw Error('explicit --presets <id[,id]> required for a new library');
    if(!config(root)&&/\[待填写\]/.test(fs.readFileSync(path.join(root,'库/①人格.md'),'utf8')))throw Error('Fill the new library persona before activation; --probe does not require changing persona');
    let hostProbe=null;
    if(desktop){
      hostProbe=probeStatus(root,profile);if(hostProbe.status!=='passed')throw Error(hostProbe.reason);
      const ids=new Set(hostProbe.result.presets.filter(x=>x.available).map(x=>x.id)),chosen=presets??config(root)?.personaPresets??[];
      if(!chosen.some(id=>ids.has(id))||presets?.some(id=>!ids.has(id)))throw Error('Requested preset is not available in the actual host registry: '+chosen.join(','));
      if(config(root)&&presets?.some(id=>!config(root).personaPresets.includes(id)))throw Error('Existing library binding is unchanged; use the formal preset add command before selecting a new alias');
    }
    const {prior,patch,dest}=checkManagedProfile(root,profile),stamp=new Date().toISOString().replace(/[:.]/g,'-');
    const backup=path.join(runtimeDir(root),'installation',stamp);fs.mkdirSync(backup,{recursive:true});
    atomic(path.join(backup,'cordis.patch.yml'),prior);
    fs.mkdirSync(dest,{recursive:true});
    for(const name of ['index.mjs','package.json'])if(fs.existsSync(path.join(dest,name)))fs.copyFileSync(path.join(dest,name),path.join(backup,name));
    atomic(path.join(dest,'managed-by-persona-runtime'),'local runtime adapter\n');
    const release=buildRelease(root,dest);
    // Keep this entry stable across ordinary adapter releases, so the cooperative
    // HMR guard itself stays active while the main adapter is replaced.
    const shimBytes=fs.readFileSync(path.join(root,'_状态/tools/runtime/hmr-cooperative.mjs')),shimHash=hash(shimBytes),shimFile=path.join(dest,'hmr-'+shimHash+'.mjs');
    if(fs.existsSync(shimFile)){if(hash(fs.readFileSync(shimFile))!==shimHash)throw Error('immutable HMR compatibility entry modified');}
    else atomic(shimFile,shimBytes);
    atomic(path.join(dest,'package.json'),json({name:'dsh-persona-runtime',version:'0.2.0',type:'module',main:'index.mjs'}));
    atomic(path.join(dest,'index.mjs'),fs.readFileSync(release.entry));
    if(!desktop){
      const smoke=spawnSync(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(release.url)});if(typeof m.apply!=='function')process.exit(1);`],{cwd:profile,encoding:'utf8',timeout:15000,windowsHide:true});
      if(smoke.status!==0)throw Error('installed SDK import failed: '+(smoke.error?.message??smoke.stderr));
    }
    if(!config(root))initialize(root,{personaPresets:presets});
    // DSH retains an existing id's plugin implementation on config updates.
    // A code-versioned id makes it retire the old fiber and import the new URL.
    const block=[begin,'- insert:',...(!desktop?['    - id: persona-runtime-hmr-'+shimHash.slice(0,12),'      name: '+JSON.stringify(pathToFileURL(shimFile).href),'      config:','        root: '+JSON.stringify(root)]:[]),
      '    - id: persona-runtime-'+release.version.slice(0,12),'      name: '+JSON.stringify(release.url),'      config:','        root: '+JSON.stringify(root),'        timeoutMs: 90000','        codeVersion: '+release.version,end].join('\n');
    const oldBlock=/# persona-runtime:begin[\s\S]*?# persona-runtime:end/g;
    const clean=stripProbeBlock(prior),next=clean.includes(begin)?clean.replace(oldBlock,block):clean.trimEnd()+'\n\n'+block+'\n';
    if(hash(fs.readFileSync(patch))!==hash(prior))throw Error('profile changed during install; saved package/config, did not overwrite profile');
    atomic(patch,next);
    atomic(path.join(backup,'receipt.json'),json({at:new Date().toISOString(),root,profile,backup,mode:host.mode,codeVersion:release.version,beforeHash:hash(prior),afterHash:hash(next),moduleImport:desktop?'SDK verified in Desktop host; full adapter pending reload':'passed',hostProbeNonce:hostProbe?.result?.nonce??null,hostActivation:'pending-reload'}));
    console.log(json({installed:true,root,profile,backup,mode:host.mode,hostActivation:'pending-reload; verify adapter-loaded.json and a normal turn. Installer did not restart DSH.',...status(root)}));
  }
}catch(e){console.error(e.message);process.exitCode=1;}

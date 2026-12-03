#!/usr/bin/env node
// Read-only preflight. Never installs a host, changes trust, or reads credentials.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import * as zlib from 'node:zlib';
import {defaultProfile,inspectProfile} from '../DSH/host-profile.mjs';

export function checkEnvironment({desktop=false,profile=defaultProfile(desktop),spawn=spawnSync}={}){
  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  const checks=[];
  const add=(name,ok,detail)=>checks.push({name,ok,detail});
  add('Windows',process.platform==='win32',process.platform);
  add('Node 24+',Number(process.versions.node.split('.')[0])>=24,process.versions.node);
  let zstd=false;
  try{const b=Buffer.from('framework-preflight');zstd=zlib.zstdDecompressSync(zlib.zstdCompressSync(b)).equals(b);}catch{}
  add('zstd',zstd,'Node内置压缩能力');
  const ps=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command','$PSVersionTable.PSVersion.Major'],{encoding:'utf8',timeout:10000,windowsHide:true});
  const psOk=ps.status===0&&Number(ps.stdout?.trim())>=5;
  add('PowerShell',psOk,ps.error?.message||ps.stderr?.trim()||ps.stdout?.trim()||'PowerShell probe did not complete');
  checks.at(-1).status=psOk?'passed':ps.error?.code==='ENOENT'?'missing':['EPERM','EACCES'].includes(ps.error?.code)?'blocked':'failed';
  if(checks.at(-1).status==='blocked')checks.at(-1).detail+='; 子进程调用被权限或沙箱阻止，不代表PowerShell未安装';
  add('framework files',['库/PROTOCOL.md','_状态/STATUS.md','_状态/tools/runtime/session-index.mjs'].every(p=>fs.existsSync(path.join(root,p))),root);
  profile=path.resolve(profile);
  const dsh=inspectProfile({root,profile,desktop});
  const coreReady=checks.every(c=>c.ok);
  return {root,checks,coreReady,dsh:{...dsh,readyForInstallation:coreReady&&dsh.readyForInstallation},
    sessionsRoot:process.env.DSH_SESSIONS_ROOT?path.resolve(process.env.DSH_SESSIONS_ROOT):path.join(process.env.USERPROFILE||os.homedir(),'.dsh/sessions'),
    note:'只检查环境与安装文件；不证明宿主已加载、模型已配置或真实效果已通过。'};
}
function main(){
  const args=process.argv.slice(2);let profile,json=false,dsh=false,desktop=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--json')json=true;
    else if(args[i]==='--dsh')dsh=true;
    else if(args[i]==='--desktop'){desktop=true;dsh=true;}
    else if(args[i]==='--profile'&&args[i+1]&&!args[i+1].startsWith('--'))profile=args[++i];
    else throw Error('unknown/missing option: '+args[i]);
  }
  const result=checkEnvironment({profile,desktop});
  if(json)console.log(JSON.stringify(result,null,2));
  else{
    console.log('框架环境检查（只读）');
    for(const c of result.checks)console.log((c.ok?'通过':c.status==='blocked'?'受限':c.status==='failed'?'检查失败':'缺少')+' · '+c.name+' · '+c.detail);
    console.log('DSH '+result.dsh.mode+' profile：'+result.dsh.profile);
    console.log('DSH SDK：'+result.dsh.sdkStatus+(desktop?'；桌面版内置ASAR不要求profile中存在SDK副本，须通过宿主零模型探测':'；官方桌面版请用 --desktop，不能据此断言DSH未安装'));
    if(result.dsh.probe?.reason)console.log(result.dsh.probe.reason);
    console.log('需要：Windows 10/11、Node 24+及内置zstd、PowerShell；DSH/模型账号在目标电脑自行配置。');
    console.log(result.note);
  }
  process.exitCode=result.coreReady&&(!dsh||result.dsh.readyForInstallation)?0:1;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))try{main();}catch(e){console.error(e.message);process.exitCode=1;}

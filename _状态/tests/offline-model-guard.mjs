import net from 'node:net';import tls from 'node:tls';import http from 'node:http';import https from 'node:https';import dgram from 'node:dgram';import dns from 'node:dns';import cp from 'node:child_process';import path from 'node:path';import fs from 'node:fs';import os from 'node:os';import {createHash} from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';
const denied=()=>{throw Object.assign(Error('offline validation forbids network/model calls'),{code:'OFFLINE_NETWORK_BLOCKED'});};
const sha=b=>createHash('sha256').update(b).digest('hex');
const aclScripts=new Set(['1fb9ae23d3742c66b1ad75c3c86bf7f91ba54889cedaba3d7f365ced513e3540','cb97da49de7ffe4c0c18bf68f66705f6e651d1267f5461899d5471a5d2fc663d']);
function ownedFixture(p){if(typeof p!=='string'||!path.isAbsolute(p))return false;const rel=path.relative(os.tmpdir(),p).replaceAll('\\','/');return /^sandbox-permission-test-[^/]+\/(?:\d+(?:\/inherited-subject)?|[\w-]+\.json)$/.test(rel);}
function safePowerShell(args,options){
 const index=args.indexOf('-Command'),fileIndex=args.indexOf('-File'),encoded=args.indexOf('-EncodedCommand');
 if([index,fileIndex,encoded].filter(i=>i>=0).length!==1)return false;
 if(index>=0)return index===args.length-2&&/^(\(Get-Process -Id \d+\)\.StartTime\.ToUniversalTime\(\)\.Ticks\.ToString\(\)|\$PSVersionTable\.PSVersion\.Major)$/.test(args[index+1]??'');
 if(encoded>=0)return encoded===args.length-2&&ownedFixture(options?.env?.OWNED_ACL_FIXTURE)&&aclScripts.has(sha(Buffer.from(args[encoded+1],'base64').toString('utf16le')));
 const file=String(args[fileIndex+1]),normal=file.replaceAll('\\','/');
 if(normal.endsWith('/tools/runtime/mutex.ps1'))return true;
 if(!normal.endsWith('/平台适配/DSH/修复沙箱目录权限.ps1')||!fs.existsSync(file)||sha(fs.readFileSync(file))!=='2e7611514db61156f46c900ae719776899369ec800b5bab038ef14b27fa14946')return false;
 const values={};for(let i=fileIndex+2;i<args.length;i+=2){if(!['-Path','-Mode','-Receipt','-ExpectedHash'].includes(args[i])||!args[i+1]||values[args[i]]!==undefined)return false;values[args[i]]=args[i+1];}
 const mode=values['-Mode']??'Plan';if(!['Plan','Apply','Restore'].includes(mode))return false;
 if(values['-Receipt']&&!ownedFixture(values['-Receipt']))return false;
 if(mode==='Restore')return !!values['-Receipt'];
 const target=values['-Path'];return ownedFixture(target)||mode==='Plan'&&typeof target==='string'&&path.parse(target).root===target;
}
globalThis.fetch=denied;globalThis.WebSocket=class{constructor(){denied();}};
for(const mod of [http,https]){mod.request=denied;mod.get=denied;}
net.connect=denied;net.createConnection=denied;net.Socket.prototype.connect=denied;tls.connect=denied;dgram.createSocket=denied;dns.lookup=denied;dns.resolve=denied;
dns.promises.lookup=denied;dns.promises.resolve=denied;
for(const name of ['exec','execSync'])cp[name]=denied;
for(const name of ['spawn','spawnSync','execFile','execFileSync']){const original=cp[name];cp[name]=function(file,args=[],options,...rest){
 if(!Array.isArray(args)||options?.shell)denied();
 const command=String(file).toLowerCase(),isNode=command===process.execPath.toLowerCase()||command==='node'||command==='node.exe',isPs=path.basename(command)==='powershell.exe';
 if(!isNode&&!(isPs&&safePowerShell(args,options)))denied();
 if(isNode){const required='--import='+import.meta.url,env={...(options?.env??process.env)};if(!(env.NODE_OPTIONS??'').includes(import.meta.url))env.NODE_OPTIONS=(env.NODE_OPTIONS??'')+' '+required;options={...options,env};}
 return original.call(this,file,args,options,...rest);
};}
syncBuiltinESMExports();

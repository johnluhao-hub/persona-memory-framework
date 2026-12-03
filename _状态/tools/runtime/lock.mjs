import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {AsyncLocalStorage} from 'node:async_hooks';
import {fileURLToPath} from 'node:url';
import {hash} from './storage.mjs';

const active = new AsyncLocalStorage();
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleep = ms => Atomics.wait(sleepCell,0,0,ms);
let startTicks;
export function withLibraryLock(root, fn, {timeoutMs=20000}={}) {
  const canonical = fs.realpathSync(root).toLowerCase();
  if(fn.constructor.name==='AsyncFunction')throw Error('library lock callback must be synchronous; run model calls outside it');
  if (active.getStore()?.root === canonical && active.getStore().held) return fn();
  if (process.platform !== 'win32') throw Error('runtime v1 requires Windows named mutex');
  if (!startTicks) {
    const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks.ToString()`],{encoding:'utf8',windowsHide:true,timeout:5000});
    if (r.status!==0 || !/^\d+$/.test(r.stdout.trim())) throw Error('cannot identify mutex owner');
    startTicks=r.stdout.trim();
  }
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'persona-mutex-'));
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./mutex.ps1',import.meta.url)),'-Name','Local\\DSHPersona_'+hash(canonical),'-Directory',dir,'-OwnerPid',String(process.pid),'-OwnerStart',startTicks,'-TimeoutMs',String(timeoutMs)],{stdio:'ignore',windowsHide:true});
  let spawnError;
  child.on('error',e=>{spawnError=e;});
  const deadline=Date.now()+timeoutMs+10000;
  while(!fs.existsSync(path.join(dir,'ready'))){
    if(fs.existsSync(path.join(dir,'error'))) throw Error(fs.readFileSync(path.join(dir,'error'),'utf8'));
    if(Date.now()>deadline || spawnError){fs.writeFileSync(path.join(dir,'release'),'release');throw spawnError||Error('mutex helper timeout');}
    sleep(20);
  }
  const owner={root:canonical,held:true};let released=false;
  const release=()=>{
    if(released)return;released=true;owner.held=false;
    fs.writeFileSync(path.join(dir,'release'),'release');
    const until=Date.now()+5000;
    while(!fs.existsSync(path.join(dir,'done')) && Date.now()<until) sleep(20);
    // Only remove the explicitly owned handshake files. No source directories.
    try{
      if(fs.existsSync(path.join(dir,'done')))for(let attempt=0;attempt<3;attempt++){
        try{for(const n of ['ready','release','done','error']){const f=path.join(dir,n);if(fs.existsSync(f))fs.unlinkSync(f);}fs.rmdirSync(dir);break;}
        catch(e){
          // The helper has already released/disposed the mutex before publishing
          // done. Windows may briefly retain the done-file handle. Post-release
          // hygiene must not report an already committed transaction as failed.
          if(!['EBUSY','EPERM','ENOENT','ENOTEMPTY'].includes(e.code))throw e;
          if(attempt<2)sleep(20); // Leave only this owned temp directory if still busy.
        }
      }
    }finally{child.unref();}
  };
  try {
    const result=active.run(owner,fn);
    if(result && typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw Error('library lock callback returned a Promise');}
    release(); return result;
  } catch(e){release();throw e;}
}

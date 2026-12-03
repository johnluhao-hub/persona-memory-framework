import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {commit,recover,warmRecoveryCache} from '../tools/runtime/transaction.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {MaintenanceWorker} from '../tools/runtime/maintenance-worker.mjs';
import {hash,json,atomic} from '../tools/runtime/storage.mjs';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {moduleSelector,installCooperativeHmr} from '../tools/runtime/hmr-cooperative.mjs';

const base=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-recovery-cache-'));

test('HMR selector preserves the original URL sequence across nested, duplicate and Unicode roots',()=>{
  const select=moduleSelector(),prefix=path.join(os.tmpdir(),'热加载'),file=n=>pathToFileURL(path.join(prefix,n)).href;
  const urls=['node:fs',file('a/x.mjs'),file('aa/y.mjs'),file('a/子目录/z.mjs'),file('a/x.mjs'),'data:text/javascript,0'];
  const sets=[[],[prefix+path.sep],[path.join(prefix,'a')+path.sep],[path.join(prefix,'a')+path.sep,path.join(prefix,'a/子目录')+path.sep,path.join(prefix,'a')+path.sep],[path.join(prefix,'aa')+path.sep]];
  const original=(urls,roots)=>urls.filter(url=>url.startsWith('file:')&&roots.some(root=>fileURLToPath(url).startsWith(root)));
  for(const roots of sets)assert.deepEqual(select(urls,roots),original(urls,roots));
  const many=Array.from({length:5000},(_,i)=>file('r'+(i%100)+'/f'+i+'.mjs'));
  for(let round=0;round<10;round++){const roots=Array.from({length:80},(_,i)=>path.join(prefix,'r'+((i*7+round)%103))+path.sep);assert.deepEqual(select(many,roots),original(many,roots));}
  for(const roots of sets)assert.throws(()=>select(['file:///C:/bad%2Fname'],roots));
});

function syntheticHmr(){
  class Host{
    constructor(){this.warnings=[];}
    *loadedUrls(){yield 'node:fs';yield pathToFileURL(path.join(base,'module.mjs')).href;}
    profileModules(roots){return [...this.loadedUrls()].filter(url=>url.startsWith('file:')&&roots.some(root=>fileURLToPath(url).startsWith(root)));}
    async contained(step,operation,fallback){try{return await operation();}catch(e){this.warnings.push([step,e.message]);return fallback;}}
  }
  const pins=Object.fromEntries(['contained','profileModules'].map(k=>[k,hash(Host.prototype[k].toString())]));
  return {Host,host:new Host(),pins};
}

test('cooperative HMR yields to I/O without changing result, receiver, fallback or error handling',async()=>{
  const {host,pins}=syntheticHmr(),original=Object.getPrototypeOf(host).contained;let ticked=false;setImmediate(()=>{ticked=true;});
  const guard=installCooperativeHmr(host,{pins});assert.equal(guard.status,'patched');
  try{
    assert.equal(await host.contained('ok',()=>{assert.equal(ticked,true);return 42;},0),42);
    assert.equal(await host.contained('bad',()=>{throw Error('synthetic');},17),17);assert.deepEqual(host.warnings,[['bad','synthetic']]);
  }finally{guard.dispose();}
  assert.equal(Object.getPrototypeOf(host).contained,original);
});

test('unknown HMR fingerprints retain every original method',()=>{
  const {host}=syntheticHmr(),proto=Object.getPrototypeOf(host),before=[proto.contained,proto.profileModules];
  const guard=installCooperativeHmr(host);assert.equal(guard.status,'unsupported');guard.dispose();assert.deepEqual([proto.contained,proto.profileModules],before);
});

test('overlapping compatibility entries share one patch and restore only after the last disposal',()=>{
  const {host,pins}=syntheticHmr(),proto=Object.getPrototypeOf(host),before=proto.profileModules;
  const a=installCooperativeHmr(host,{pins}),patched=proto.profileModules,b=installCooperativeHmr(host,{pins});
  assert.equal(proto.profileModules,patched);a.dispose();assert.equal(proto.profileModules,patched);b.dispose();assert.equal(proto.profileModules,before);a.dispose();
});

test('disposing compatibility never overwrites an external replacement installed later',()=>{
  const {host,pins}=syntheticHmr(),proto=Object.getPrototypeOf(host),guard=installCooperativeHmr(host,{pins}),external=async()=>99;
  proto.contained=external;guard.dispose();assert.equal(proto.contained,external);
});
let serial=0;
function fixture(){
  const root=path.join(base,String(++serial));
  for(const [name,value] of Object.entries({'库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'memory','_状态/适应层.md':'before','_状态/关系.json':'{}'})){
    const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);
  }
  fs.mkdirSync(path.join(root,'_状态/运行时/commits'),{recursive:true});return root;
}
const journal=root=>path.join(root,'_状态/运行时/commits');
function done(root,n=8){
  for(let i=0;i<n;i++)fs.writeFileSync(path.join(journal(root),hash('done-'+i)+'.json'),json({status:'DONE',padding:'x'.repeat(256*1024)}));
}
function prepared(root,key='pending'){
  assert.throws(()=>commit(root,{key,changes:{'_状态/适应层.md':'after'},fault:phase=>{if(phase==='prepared')throw Error('synthetic crash');}}),/synthetic crash/);
  return path.join(journal(root),hash(key)+'.json');
}
function countSyncJournalReads(t,root){
  let reads=0;const original=fs.readFileSync;
  t.mock.method(fs,'readFileSync',function(file,...args){if(String(file).startsWith(journal(root)+path.sep))reads++;return original.call(this,file,...args);});
  return ()=>reads;
}

test('cold warmup yields, fully parses old files, and repeated recovery does not reread terminal bodies',async t=>{
  const root=fixture();done(root,48);const reads=countSyncJournalReads(t,root);
  let ticks=0,finished=false;const tick=()=>{ticks++;if(!finished)setImmediate(tick);};setImmediate(tick);
  const warmed=await warmRecoveryCache(root);finished=true;
  assert.equal(warmed.verified,48);assert.ok(ticks>10);
  assert.deepEqual(recover(root),[]);assert.deepEqual(recover(root),[]);assert.equal(reads(),0);
  assert.equal((await warmRecoveryCache(root)).cached,48);
});

test('PREPARED is never cached away and remains recoverable after warmup',async()=>{
  const root=fixture(),file=prepared(root);const before=fs.readFileSync(file);
  assert.equal((await warmRecoveryCache(root)).verified,0);assert.deepEqual(fs.readFileSync(file),before);
  assert.deepEqual(recover(root),[hash('pending')]);assert.equal(fs.readFileSync(path.join(root,'_状态/适应层.md'),'utf8'),'after');
  assert.equal(JSON.parse(fs.readFileSync(file)).status,'DONE');assert.deepEqual(recover(root),[]);
});

test('same-size in-place edit with restored mtime invalidates a warmed terminal file',async()=>{
  const root=fixture(),file=prepared(root),pending=fs.readFileSync(file,'utf8');
  const terminal=pending.replace('"PREPARED"','"DONE"')+'    ';assert.equal(terminal.length,pending.length);
  fs.writeFileSync(file,terminal);await warmRecoveryCache(root);const stat=fs.statSync(file);
  fs.writeFileSync(file,pending);fs.utimesSync(file,stat.atimeMs/1000,stat.mtimeMs/1000);
  assert.deepEqual(recover(root),[hash('pending')]);
});

test('another process adding PREPARED is discovered after cache warmup',async()=>{
  const root=fixture();done(root);await warmRecoveryCache(root);
  const source=prepared(fixture(),'external'),dest=path.join(journal(root),path.basename(source));
  const child=spawnSync(process.execPath,['-e','require("fs").copyFileSync(process.argv[1],process.argv[2])',source,dest],{encoding:'utf8',windowsHide:true});
  assert.equal(child.status,0,child.stderr);assert.deepEqual(recover(root),[hash('external')]);
});

test('atomic replacement during asynchronous warmup cannot bless old bytes with a new file stamp',async t=>{
  const root=fixture(),file=prepared(root),pending=fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,pending.replace('"PREPARED"','"DONE"'));
  const original=fs.promises.readFile;let replaced=false;
  t.mock.method(fs.promises,'readFile',async function(name,...args){const bytes=await original.call(this,name,...args);if(String(name)===file&&!replaced){replaced=true;atomic(file,pending);}return bytes;});
  assert.equal((await warmRecoveryCache(root)).verified,0);assert.ok(replaced);
  assert.deepEqual(recover(root),[hash('pending')]);
});

test('corruption of an already cached completed file is visible and blocks recovery',async()=>{
  const root=fixture();done(root,1);await warmRecoveryCache(root);
  const file=path.join(journal(root),fs.readdirSync(journal(root))[0]);fs.writeFileSync(file,'{broken');
  assert.throws(()=>recover(root),SyntaxError);await assert.rejects(warmRecoveryCache(root),SyntaxError);
});

test('missing and recreated journal paths do not retain stale completion hints',async()=>{
  const root=fixture();done(root,1);await warmRecoveryCache(root);
  const file=path.join(journal(root),fs.readdirSync(journal(root))[0]);fs.unlinkSync(file);assert.deepEqual(recover(root),[]);
  fs.writeFileSync(file,'{broken');assert.throws(()=>recover(root),SyntaxError);
});

test('cancelled warmup stops without changing journals or business bytes',async t=>{
  const root=fixture();done(root,8);const controller=new AbortController(),original=fs.promises.readFile;let reads=0;
  t.mock.method(fs.promises,'readFile',async function(file,...args){const b=await original.call(this,file,...args);if(String(file).startsWith(journal(root))&&++reads===2)controller.abort(Error('cancelled warmup'));return b;});
  await assert.rejects(warmRecoveryCache(root,{signal:controller.signal}),/cancelled warmup/);assert.equal(reads,2);
  assert.equal(fs.readdirSync(journal(root)).length,8);assert.equal(fs.readFileSync(path.join(root,'_状态/适应层.md'),'utf8'),'before');
});

test('actual adapter keeps journal reads, discovery and mutex waits off the host event loop',async t=>{
  const root=fixture();initialize(root,{workspaceRoot:root,personaPresets:['gentle'],sessionsRoot:path.join(root,'sessions')});done(root,24);
  const hooks=new Map(),ctx={on:(name,fn)=>hooks.set(name,fn),agents:{list:()=>[]},sessions:{flush:async()=>true}};
  const adapter=applyAdapter(ctx,{root,backgroundDelayMs:600000,createUserMessage:m=>m});
  const agent={id:'session-99999999-1111-4111-8111-111111111111',session:{header:{cwd:root,agentPreset:'gentle',delegationDepth:0}}};
  agent.session.header.id=agent.id;const reads=countSyncJournalReads(t,root);
  let ticks=0,maxGap=0,last=performance.now();const timer=setInterval(()=>{const now=performance.now();ticks++;maxGap=Math.max(maxGap,now-last);last=now;},10);
  try{await adapter.maintain(agent);assert.equal(reads(),0);assert.ok(ticks>10);assert.ok(maxGap<250,'host event loop blocked for '+maxGap+' ms');const state=JSON.parse(fs.readFileSync(path.join(root,'_状态/运行时/maintenance-state.json')));assert.equal(state.lastRun.phase,'waiting-route');}
  finally{clearInterval(timer);await hooks.get('dispose')();}
});

function workerFixture(){
  const root=fixture();initialize(root,{workspaceRoot:root,personaPresets:['gentle'],sessionsRoot:path.join(root,'sessions')});
  return {root,worker:new MaintenanceWorker(root),request:{lastRun:{phase:'flushing'},owners:[],excluded:[]}};
}
const noModel=()=>{throw Error('unexpected model call');};

test('worker cancellation settles safely and a subsequent worker can acquire the library lock',async()=>{
  const {root,worker,request}=workerFixture();done(root,48);const controller=new AbortController();
  const run=worker.run(request,{signal:controller.signal,call:noModel});controller.abort(Error('cancel test'));
  const result=await run;assert.equal(result.lastRun.phase,'error');assert.equal(result.error.message,'cancel test');await worker.close();
  const next=new MaintenanceWorker(root);
  try{assert.equal((await next.run(request,{signal:new AbortController().signal,call:noModel})).lastRun.phase,'waiting-route');}
  finally{await next.close();}
});

test('worker reports damaged journals without silently replacing original bytes',async()=>{
  const {root,worker,request}=workerFixture(),file=path.join(journal(root),hash('bad')+'.json');fs.writeFileSync(file,'{broken');
  try{const result=await worker.run(request,{signal:new AbortController().signal,call:noModel});assert.equal(result.lastRun.phase,'error');assert.equal(result.error.name,'SyntaxError');assert.equal(fs.readFileSync(file,'utf8'),'{broken');}
  finally{await worker.close();}
});

test('worker refuses concurrent runs and unsafe shutdown, then closes after its transaction boundary',async()=>{
  const {worker,request}=workerFixture(),options={signal:new AbortController().signal,call:noModel};
  const run=worker.run(request,options);
  await assert.rejects(worker.run(request,options),/already running/);await assert.rejects(worker.close(),/wait for maintenance/);
  assert.equal((await run).lastRun.phase,'waiting-route');await worker.close();await assert.rejects(worker.run(request,options),/unavailable/);
});

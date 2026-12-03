import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {handleHook,loadWorkContext} from '../../平台适配/通用/session-start.mjs';
import {install,planInstallation} from '../../平台适配/通用/install.mjs';
import {recentFacts,openingFactIndex,writerIdentity} from '../tools/handoff.mjs';
import {checkEnvironment} from '../../平台适配/通用/check-environment.mjs';
import {inspectProfile,installProbe,removeProbe,probeStatus,checkManagedProfile} from '../../平台适配/DSH/host-profile.mjs';
import {inspectCapabilities,inspectHostProcess,apply as applyHostProbe} from '../../平台适配/DSH/host-probe.mjs';
import {defaultRelation} from '../tools/relation.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'platform-handoff-test-'));let serial=0;
const taskFile='_状态/01-任务/T-0001-synthetic.md';
const task='# T-0001 · synthetic\n<!-- handoff:begin -->\nupdated: 2020-01-01T01:00:00Z\nauthor: test-model/session\n状态：ready\ndepends: []\n<!-- handoff:end -->\n';
function save(root,file,value){const p=path.join(root,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,typeof value==='string'?value:JSON.stringify(value));return p;}
function directory(){const p=path.join(TEMP,String(++serial));fs.mkdirSync(p);return p;}
function fixture(){
  const p=directory();for(const f of ['_状态/tools/handoff.mjs','_状态/tools/runtime/storage.mjs','_状态/tools/runtime/workspaces.mjs','平台适配/通用/session-start.mjs','平台适配/通用/install.mjs'])save(p,f,fs.readFileSync(path.join(ROOT,f),'utf8'));
  save(p,'_状态/STATUS.md','# status\nsynthetic current progress\n');save(p,taskFile,task);
  save(p,'库/②模糊/②模糊.md','PRIVATE_PERSONA_SENTINEL');save(p,'库/底片/private.jsonl','PRIVATE_RAW_SENTINEL');return p;
}
function event(entry,extra={}){return {cwd:entry,session_id:'actual-hook-session',model:'actual-hook-model',hook_event_name:'SessionStart',source:'startup',...extra};}
const context=output=>JSON.parse(output.hookSpecificOutput.additionalContext);

const syntheticHost=()=>({sessions:{flush(){throw Error('must not flush');}},llm:{prepareCall(){throw Error('must not call model');}},agents:{list(){throw Error('must not read sessions');}},agentPresets:{async list(){return [{id:'full'},{id:'broken',broken:{reason:'synthetic'}}];}},on(){},emit(){throw Error('must not emit');}});
const sdkResult=()=>({sdk:{createUserMessage:x=>Object.freeze({...x,id:'synthetic-probe-message',role:'user'})},sdkUrl:'file:///synthetic/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js',sdkVersion:'0.2.0-rc.2'});
function desktopFixture(){const root=directory(),profile=path.join(directory(),'desktop profile 空格');fs.mkdirSync(profile);save(profile,'cordis.patch.yml','# synthetic user config\n- id: original-plugin\n  config:\n    keep: true\n');save(root,'库/①人格.md','synthetic chosen persona');save(root,'库/底片/raw.txt','original history');return {root,profile};}
async function syntheticReceipt(root,profile){
 const installed=installProbe(root,profile),request=JSON.parse(fs.readFileSync(installed.requestFile,'utf8')),identity=save(root,'synthetic-host-identity','synthetic executable/archive identity'),s=fs.statSync(identity);
 const result={schema:1,...request,status:'passed',at:new Date().toISOString(),pid:process.pid,electron:'synthetic',node:process.version,executable:{path:identity,size:s.size,mtimeMs:s.mtimeMs},sdkContainer:{path:identity,size:s.size,mtimeMs:s.mtimeMs},...await inspectCapabilities(syntheticHost(),async()=>sdkResult())};
 save(path.dirname(installed.resultFile),'result.json',result);return {...installed,result};
}

test('PowerShell sandbox denial is not mislabeled as missing PowerShell',()=>{
 for(const code of ['EPERM','EACCES','ENOENT']){const result=checkEnvironment({profile:path.join(TEMP,'absent'),spawn:()=>({status:null,stdout:null,stderr:null,error:Object.assign(Error('spawn '+code),{code})})});const p=result.checks.find(x=>x.name==='PowerShell');assert.equal(p.ok,false);assert.equal(p.status,code==='ENOENT'?'missing':'blocked');if(code!=='ENOENT')assert.match(p.detail,/不代表PowerShell未安装/);}
});

test('Desktop profile without filesystem SDK is pending a host probe, not a missing installation',()=>{
 const {root,profile}=desktopFixture(),before=fs.readFileSync(path.join(profile,'cordis.patch.yml'));
 const x=inspectProfile({root,profile,desktop:true});assert.equal(x.profileExists,true);assert.equal(x.filesPresent,false);assert.equal(x.sdkStatus,'host-probe-required');assert.equal(x.readyForInstallation,false);assert.equal(fs.existsSync(path.join(profile,'node_modules')),false);assert.deepEqual(fs.readFileSync(path.join(profile,'cordis.patch.yml')),before);
});

test('Web SDK presence is independent of optional version metadata; Desktop still requires a host probe',()=>{
 const {root,profile}=desktopFixture();save(profile,'node_modules/@deepseek-ai/dsh-llm/package.json',{name:'@deepseek-ai/dsh-llm',type:'module',main:'index.mjs'});
 const web=inspectProfile({root,profile});assert.equal(web.filesPresent,true);assert.equal(web.sdkVersion,null);assert.equal(web.readyForInstallation,true);assert.equal(web.hostLoaded,'not-checked');
 const desktop=inspectProfile({root,profile,desktop:true});assert.equal(desktop.filesPresent,true);assert.equal(desktop.readyForInstallation,false);assert.equal(desktop.sdkStatus,'host-probe-required');
});

test('host probe installs only an isolated diagnostic and preserves originals without initializing the library',()=>{
 const {root,profile}=desktopFixture(),p=installProbe(root,profile),patch=fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8');assert.equal(p.libraryInitialized,false);assert.equal(p.modelCalls,0);assert.ok(patch.includes('original-plugin'));assert.ok(patch.includes('persona-runtime-probe:begin'));assert.equal(fs.existsSync(path.join(root,'_状态/runtime-config.json')),false);assert.equal(fs.existsSync(path.join(profile,'node_modules/@deepseek-ai/dsh-llm')),false);assert.equal(fs.readFileSync(path.join(root,'库/底片/raw.txt'),'utf8'),'original history');
 const removed=removeProbe(root,profile);assert.equal(removed.removed,true);assert.ok(fs.existsSync(p.requestFile));assert.ok(!fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8').includes('persona-runtime-probe:begin'));assert.equal(removeProbe(root,profile).removed,false);
});

test('probe package identity prevents strict request inventory from attributing it to the unversioned profile',()=>{
 const {root,profile}=desktopFixture();save(profile,'package.json',{name:'dsh-profile-desktop',private:true});
 const loose=save(profile,'node_modules/dsh-persona-runtime/old-probe.mjs','// synthetic loose module');save(profile,'node_modules/dsh-persona-runtime/managed-by-persona-runtime','local runtime adapter\n');
 // Reproduce the old inventory's nearest-manifest and strict identity contract.
 const identify=file=>{let dir=path.dirname(file);while(!fs.existsSync(path.join(dir,'package.json'))){const parent=path.dirname(dir);if(parent===dir)throw Error('no owner');dir=parent;}const meta=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));if(!meta.name?.trim()||!meta.version?.trim())throw Error('must declare non-empty name and version');return {name:meta.name,version:meta.version};};
 assert.throws(()=>identify(loose),/non-empty name and version/);const parentBefore=fs.readFileSync(path.join(profile,'package.json'));
 const p=installProbe(root,profile);assert.deepEqual(identify(loose),{name:'dsh-persona-runtime',version:'0.2.0'});assert.equal(p.packageFile,path.join(profile,'node_modules/dsh-persona-runtime/package.json'));assert.deepEqual(fs.readFileSync(path.join(profile,'package.json')),parentBefore);assert.equal(fs.existsSync(path.join(root,'_状态/runtime-config.json')),false);
 removeProbe(root,profile);assert.deepEqual(identify(loose),{name:'dsh-persona-runtime',version:'0.2.0'});
});

test('probe preserves and backs up an existing valid package, rejecting invalid or foreign identity before profile writes',()=>{
 const {root,profile}=desktopFixture(),p=installProbe(root,profile);const custom='{"name":"dsh-persona-runtime","version":"0.2.9","custom":"preserve","type":"module"}\n';fs.writeFileSync(p.packageFile,custom);
 const again=installProbe(root,profile);assert.equal(fs.readFileSync(p.packageFile,'utf8'),custom);assert.equal(fs.readFileSync(path.join(path.dirname(again.requestFile),'package.before.json'),'utf8'),custom);
 const patch=fs.readFileSync(path.join(profile,'cordis.patch.yml'));
 for(const bad of ['{broken',JSON.stringify({name:'foreign',version:'1'}),JSON.stringify({name:'dsh-persona-runtime',version:' '})]){fs.writeFileSync(p.packageFile,bad);assert.throws(()=>installProbe(root,profile));assert.deepEqual(fs.readFileSync(path.join(profile,'cordis.patch.yml')),patch);assert.equal(fs.readFileSync(p.packageFile,'utf8'),bad);}
});

test('host identity distinguishes Electron and profile mismatches without dumping secrets or assuming a GUI PID',()=>{
 const profile=path.join(TEMP,'desktop'),secret='SYNTHETIC_SECRET_NEVER_REPORT';
 for(const electron of [false,true])for(const matching of [false,true]){const runtime={pid:12,ppid:11,execPath:process.execPath,type:'browser',versions:{node:'24',...(electron?{electron:'44'}:{})},env:{ELECTRON_RUN_AS_NODE:'1',TOKEN:secret},argv:[process.execPath,path.join(TEMP,'host.mjs'),matching?profile:path.join(TEMP,'other'),secret],execArgv:['--secret='+secret]};const d=inspectHostProcess(profile,runtime);assert.deepEqual(d.checks,{electronRuntime:electron,profileArgument:matching});assert.equal(d.pid,12);assert.equal(d.ppid,11);assert.equal(d.runAsNode,true);assert.equal(d.profileArgumentIndex,matching?2:null);assert.ok(!JSON.stringify(d).includes(secret));}
});

test('probe cannot overwrite another library, unmanaged entry, or duplicate managed blocks',()=>{
 const {root,profile}=desktopFixture();installProbe(root,profile);const patchFile=path.join(profile,'cordis.patch.yml'),before=fs.readFileSync(patchFile,'utf8');assert.throws(()=>installProbe(directory(),profile),/another library/);assert.equal(fs.readFileSync(patchFile,'utf8'),before);
 save(profile,'cordis.patch.yml',before+'\n- id: persona-runtime-unmanaged\n');assert.throws(()=>checkManagedProfile(root,profile),/unmanaged/);
 save(profile,'cordis.patch.yml',before+'\n# persona-runtime-probe:begin\n# persona-runtime-probe:end\n');assert.throws(()=>checkManagedProfile(root,profile),/ambiguous/);
});

test('SDK capability probe checks message factory and actual preset registry with zero model or session calls',async()=>{
 const x=await inspectCapabilities(syntheticHost(),async()=>sdkResult());assert.equal(x.messageContract,'passed');assert.deepEqual(x.presets,[{id:'full',available:true},{id:'broken',available:false}]);assert.equal(x.modelCalls,0);assert.ok(Object.values(x.methods).every(Boolean));
});

test('import success alone cannot bless missing APIs or incompatible message/preset contracts',async()=>{
 for(const service of ['sessions','llm','agents','agentPresets']){const ctx=syntheticHost();delete ctx[service];await assert.rejects(inspectCapabilities(ctx,async()=>sdkResult()),/APIs missing/);}
 const wrong=sdkResult();wrong.sdk.createUserMessage=()=>({role:'user'});await assert.rejects(inspectCapabilities(syntheticHost(),async()=>wrong),/message contract/);
 const ctx=syntheticHost();ctx.agentPresets.list=async()=>[{name:'not a preset ID'}];await assert.rejects(inspectCapabilities(ctx,async()=>sdkResult()),/registry contract/);
});

test('ordinary Node probe cannot manufacture a Desktop-host success receipt',async()=>{
 const {root,profile}=desktopFixture(),p=installProbe(root,profile),request=JSON.parse(fs.readFileSync(p.requestFile,'utf8'));
 // apply validates its own module identity, so direct test use binds the source file.
 const {createHash}=await import('node:crypto');request.probeHash=createHash('sha256').update(fs.readFileSync(path.join(ROOT,'平台适配/DSH/host-probe.mjs'))).digest('hex');save(path.dirname(p.requestFile),'request.json',request);
 await assert.rejects(applyHostProbe(syntheticHost(),{root,profile,nonce:request.nonce,requestFile:p.requestFile}),/requested Electron Desktop profile/);const result=JSON.parse(fs.readFileSync(p.resultFile,'utf8'));assert.equal(result.status,'failed');assert.equal(result.modelCalls,0);assert.equal(probeStatus(root,profile).status,'pending');
 assert.equal(result.errorCode,'HOST_CONTEXT_MISMATCH');assert.equal(result.stage,'host-identity');assert.equal(result.hostProcess.checks.electronRuntime,false);
 await assert.rejects(applyHostProbe(syntheticHost(),{root,profile,nonce:request.nonce,requestFile:p.requestFile}),/requested Electron Desktop profile/);
 const history=fs.readdirSync(p.attemptsDir).map(f=>JSON.parse(fs.readFileSync(path.join(p.attemptsDir,f),'utf8')));assert.equal(history.length,2);assert.notEqual(history[0].attemptId,history[1].attemptId);assert.ok(history.every(x=>x.status==='failed'&&x.pid===process.pid));
 const pending=inspectProfile({root,profile,desktop:true});assert.equal(pending.readyForInstallation,false);assert.equal(pending.probe.diagnostic.code,'HOST_CONTEXT_MISMATCH');assert.equal(pending.probe.diagnostic.hostProcess.checks.electronRuntime,false);
});

for(const archive of [false,true])test('host-routed SDK outside the profile produces a bound receipt without installing an SDK copy; ASAR='+archive,()=>{
 const {root,profile}=desktopFixture(),p=installProbe(root,profile),request=JSON.parse(fs.readFileSync(p.requestFile,'utf8'));
 // Synthetic process harness only: a Node resolve hook stands in for Desktop's
 // native package resolver. It is not a real Electron/ASAR acceptance result.
 const bundleRoot=path.join(directory(),archive?'app.asar':'bundled-runtime'),sdkRoot=path.join(bundleRoot,'dsh/node_modules/@deepseek-ai/dsh-llm');save(sdkRoot,'package.json',{name:'@deepseek-ai/dsh-llm',version:'0.2.0-rc.2',type:'module'});
 const sdk=save(sdkRoot,'lib/index.js',"export function createUserMessage(x){return Object.freeze({...x,id:'synthetic-native-probe',role:'user'});}\n");
 const originalFs=save(root,'synthetic-original-fs.cjs','module.exports=globalThis.__syntheticOriginalFs;\n');
 const hook=save(root,'synthetic-resolver.mjs',`import {registerHooks} from 'node:module';\nimport fs from 'node:fs';\nconst physicalStat=fs.statSync.bind(fs);globalThis.__syntheticOriginalFs={statSync:physicalStat};\nfs.statSync=(p,...args)=>String(p).endsWith('.asar')?{size:-1,mtimeMs:-1}:physicalStat(p,...args);\nObject.defineProperty(process.versions,'electron',{value:'synthetic-only',configurable:true});\nregisterHooks({resolve(spec,context,next){if(spec==='original-fs')return {url:${JSON.stringify(pathToFileURL(originalFs).href)},shortCircuit:true};if(spec==='@deepseek-ai/dsh-llm')return {url:${JSON.stringify(pathToFileURL(sdk).href)},shortCircuit:true};return next(spec,context);}});\n`);
 const probeFile=path.join(profile,'node_modules/dsh-persona-runtime','host-probe-'+request.probeHash+'.mjs');
 const runner=save(root,'synthetic-probe-runner.mjs',`const {apply}=await import(${JSON.stringify(pathToFileURL(probeFile).href)});\nconst forbidden=()=>{throw Error('model/session mutation forbidden');};\nconst ctx={sessions:{flush:forbidden},llm:{prepareCall:forbidden},agents:{list:forbidden},agentPresets:{async list(){return [{id:'full'}];}},on(){},emit:forbidden};\nawait apply(ctx,${JSON.stringify({root,profile,nonce:request.nonce,requestFile:p.requestFile})});\n`);
 const r=spawnSync(process.execPath,['--import',pathToFileURL(hook).href,runner,profile],{encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(r.status,0,r.stderr);const receipt=JSON.parse(fs.readFileSync(p.resultFile,'utf8'));
 assert.equal(receipt.status,'passed');assert.equal(receipt.sdkVersion,'0.2.0-rc.2');assert.equal(receipt.sdkUrl,pathToFileURL(sdk).href);assert.equal(receipt.modelCalls,0);assert.deepEqual(receipt.presets,[{id:'full',available:true}]);assert.equal(probeStatus(root,profile,{alive:()=>true}).status,'passed');assert.equal(probeStatus(root,profile).status,'pending','terminated probe process cannot authorize activation');assert.equal(fs.existsSync(path.join(profile,'node_modules/@deepseek-ai/dsh-llm')),false);assert.equal(fs.existsSync(path.join(root,'_状态/runtime-config.json')),false);
 assert.equal(receipt.sdkContainer.path,archive?bundleRoot:sdk);assert.equal(receipt.sdkContainer.mtimeMs,fs.statSync(receipt.sdkContainer.path).mtimeMs);assert.notEqual(receipt.sdkContainer.size,-1);
});

test('Desktop receipt binds source, host process, installation identity, profile, library and freshness',async()=>{
 const {root,profile}=desktopFixture(),p=await syntheticReceipt(root,profile);assert.equal(probeStatus(root,profile).status,'passed');assert.equal(inspectProfile({root,profile,desktop:true}).readyForInstallation,true);
 assert.equal(probeStatus(root,profile,{alive:()=>false}).status,'pending');assert.equal(probeStatus(root,profile,{now:Date.now()+25*3600*1000}).status,'pending');assert.equal(probeStatus(root,directory()).status,'pending');
 for(const mutation of [{root:directory()},{probeHash:'bad'},{messageContract:'unknown'},{methods:{}},{modelCalls:1},{status:'failed',error:'synthetic failure'}]){save(path.dirname(p.resultFile),'result.json',{...p.result,...mutation});assert.equal(probeStatus(root,profile).status,'pending');}
 save(path.dirname(p.resultFile),'result.json',p.result);save(root,'synthetic-host-identity','modified host');assert.equal(probeStatus(root,profile).status,'pending');
});

test('Desktop CLI blocks before initialization without host evidence and binds only an available real preset',async()=>{
 const {root,profile}=desktopFixture();fs.cpSync(path.join(ROOT,'_状态/tools'),path.join(root,'_状态/tools'),{recursive:true});fs.cpSync(path.join(ROOT,'平台适配/DSH'),path.join(root,'平台适配/DSH'),{recursive:true});
 save(root,'_状态/关系.json',defaultRelation());save(root,'库/②模糊/条目.jsonl','');save(root,'库/②模糊/②模糊.md','');save(root,'_状态/适应层.md','');const sessions=path.join(root,'synthetic-sessions');fs.mkdirSync(sessions);
 const run=(args=[])=>spawnSync(process.execPath,[path.join(root,'平台适配/DSH/install-persona-runtime.mjs'),'--desktop','--profile',profile,...args],{env:{...process.env,DSH_SESSIONS_ROOT:sessions},encoding:'utf8',windowsHide:true,timeout:30000});
 const absent=run(['--presets','full']);assert.notEqual(absent.status,0);assert.equal(fs.existsSync(path.join(root,'_状态/runtime-config.json')),false);assert.equal(fs.existsSync(path.join(profile,'node_modules')),false);
 await syntheticReceipt(root,profile);const bad=run(['--presets','invented']);assert.notEqual(bad.status,0);assert.match(bad.stderr,/not available/);assert.equal(fs.existsSync(path.join(root,'_状态/runtime-config.json')),false);
 const ok=run(['--presets','full']);assert.equal(ok.status,0,ok.stderr);const result=JSON.parse(ok.stdout);assert.equal(result.installed,true);assert.match(result.hostActivation,/pending-reload/);const cfg=JSON.parse(fs.readFileSync(path.join(root,'_状态/runtime-config.json'),'utf8'));assert.deepEqual(cfg.personaPresets,['full']);
 const patch=fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8');assert.ok(patch.includes('persona-runtime:begin'));assert.ok(!patch.includes('persona-runtime-probe:begin'));assert.ok(!patch.includes('persona-runtime-hmr'));assert.equal(fs.existsSync(path.join(profile,'node_modules/@deepseek-ai/dsh-llm')),false);assert.equal(fs.existsSync(path.join(root,'_状态/运行时/adapter-loaded.json')),false);assert.equal(fs.readFileSync(path.join(root,'库/底片/raw.txt'),'utf8'),'original history');
 const again=run();assert.equal(again.status,0,again.stderr);assert.equal(JSON.parse(fs.readFileSync(path.join(root,'_状态/runtime-config.json'),'utf8')).libraryId,cfg.libraryId);
});

test('portable preflight reports core readiness separately from a missing DSH profile',()=>{
  const profile=path.join(directory(),'not-installed'),tool=path.join(ROOT,'平台适配/通用/check-environment.mjs');
  const run=args=>spawnSync(process.execPath,[tool,'--json','--profile',profile,...args],{encoding:'utf8',windowsHide:true,timeout:20000});
  const core=run([]),d=JSON.parse(core.stdout);assert.equal(core.status,0,core.stderr);assert.equal(d.coreReady,true);assert.equal(d.dsh.filesPresent,false);assert.equal(d.dsh.hostLoaded,'not-checked');
  const host=run(['--dsh']);assert.equal(host.status,1);assert.equal(JSON.parse(host.stdout).dsh.readyForInstallation,false);
  assert.equal(fs.existsSync(profile),false,'检查不得创建profile或安装宿主');
});
test('portable preflight accepts an explicit profile with spaces without claiming host activation',()=>{
  const profile=path.join(directory(),'synthetic other profile');save(profile,'cordis.patch.yml','# synthetic only');save(profile,'node_modules/@deepseek-ai/dsh-llm/package.json',{name:'@deepseek-ai/dsh-llm',version:'synthetic'});
  const tool=path.join(ROOT,'平台适配/通用/check-environment.mjs'),r=spawnSync(process.execPath,[tool,'--json','--dsh','--profile',profile],{encoding:'utf8',windowsHide:true,timeout:20000});
  const d=JSON.parse(r.stdout);assert.equal(r.status,0,r.stderr);assert.equal(d.dsh.readyForInstallation,true);assert.equal(d.dsh.hostLoaded,'not-checked');assert.equal(d.dsh.profile,profile);
});
test('Codex and ZCode produce the same factual sources while retaining their own executor IDs',async()=>{
  const root=fixture(),a=context(await handleHook(event(root),{root,entry:root,platform:'codex'})),b=context(await handleHook(event(root,{session_id:'zcode-current'}),{root,entry:root,platform:'zcode'}));
  assert.deepEqual(a.sources,b.sources);assert.equal(a.kind,'work-facts');assert.equal(a.indexState,'ready');assert.equal(b.executor.session,'zcode-current');assert.equal(a.executor.model,'actual-hook-model');
});
test('work startup never reads personality, fuzzy memory, relationships or RAW',async()=>{
  const root=fixture(),before=fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8');
  const r=await loadWorkContext(root);assert.doesNotMatch(JSON.stringify(r),/PRIVATE_PERSONA_SENTINEL|PRIVATE_RAW_SENTINEL/);assert.match(r.sources[0].text,/current progress/);
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8'),before);assert.equal(fs.existsSync(path.join(root,'_状态/运行时')),false);
});
test('broken reader code falls back to native STATUS and task paths',async()=>{
  const root=fixture();save(root,'_状态/tools/handoff.mjs','broken javascript @@@');
  const r=await loadWorkContext(root);assert.equal(r.indexState,'unavailable');assert.match(r.fallback,/索引不可用/);assert.match(r.sources[0].text,/current progress/);assert.match(r.fallback,/原生读文件工具/);
});
test('read permission errors and partial index issues cannot be presented as successful indexing',async()=>{
  const root=fixture();const r=await loadWorkContext(root,{readerLoader:async()=>{throw Object.assign(Error('synthetic EACCES'),{code:'EACCES'});}});
  assert.equal(r.indexState,'unavailable');assert.match(r.fallback,/EACCES/);
  save(root,taskFile,'# legacy task');const p=await loadWorkContext(root);assert.equal(p.indexState,'degraded');assert.match(p.fallback,/missing current/);assert.match(openingFactIndex(root),/索引不可用/);
});
test('wrong workspace root fails recent CLI instead of silently returning an empty valid index',()=>{
  const root=directory();assert.throws(()=>recentFacts(root),/not a fact workspace/);
  const r=spawnSync(process.execPath,[path.join(ROOT,'_状态/tools/handoff.mjs'),'recent','--root',root],{encoding:'utf8',windowsHide:true});assert.notEqual(r.status,0);assert.match(r.stderr,/not a fact workspace/);
});
test('recent CLI returns a nonzero status together with the usable structured partial index',()=>{
  const root=fixture();save(root,taskFile,'# old task');const r=spawnSync(process.execPath,[path.join(ROOT,'_状态/tools/handoff.mjs'),'recent','--root',root],{encoding:'utf8',windowsHide:true});
  assert.equal(r.status,1);const output=JSON.parse(r.stdout);assert.ok(output.issues.length);assert.match(output.issues[0].error,/current handoff/);
});
test('home bridge cannot inject into a sibling, nested checkout or a frozen baseline',async()=>{
  const root=fixture(),home=directory(),sibling=directory(),child=save(home,'project/.git','gitdir: synthetic');
  const nonGit=path.join(home,'unrelated-directory');fs.mkdirSync(nonGit);
  for(const cwd of [sibling,path.dirname(child),nonGit,path.join(root,'框架基线')]){
    if(!fs.existsSync(cwd))fs.mkdirSync(cwd);assert.equal(await handleHook(event(cwd),{root,entry:cwd.startsWith(root)?root:home,platform:'codex'}),null);
  }
});
test('fork/resume/compact hooks use event identity, and absent values remain unknown',async()=>{
  const root=fixture();for(const source of ['fork','resume','compact']){const r=context(await handleHook(event(root,{source,session_id:'child-'+source}),{root,entry:root,platform:'codex'}));assert.equal(r.executor.session,'child-'+source);assert.equal(r.hook.source,source);}
  const r=context(await handleHook(event(root,{session_id:undefined,model:undefined}),{root,entry:root,platform:'codex'}));assert.equal(r.executor.session,null);assert.equal(r.executor.model,null);
});
test('Codex hook merges unrelated groups and leaves existing instructions verbatim',()=>{
  const root=fixture(),entry=directory();save(entry,'AGENTS.md','# personal rules\nkeep this exactly\n');
  save(entry,'.codex/hooks.json',{description:'existing',hooks:{Stop:[{hooks:[{type:'command',command:'existing-stop'}]}],SessionStart:[{hooks:[{type:'command',command:'existing-start'}]}]}});
  const r=install({root,entry,platform:'codex'}),cfg=JSON.parse(fs.readFileSync(path.join(entry,'.codex/hooks.json'),'utf8'));
  assert.equal(r.activation,'pending-native-hook-review');assert.equal(cfg.description,'existing');assert.equal(cfg.hooks.Stop[0].hooks[0].command,'existing-stop');assert.equal(cfg.hooks.SessionStart.length,2);
  const instructions=fs.readFileSync(path.join(entry,'AGENTS.md'),'utf8');assert.ok(instructions.startsWith('# personal rules\nkeep this exactly\n'));assert.match(instructions,/Node缺失/);assert.match(instructions,/索引不可用/);
  assert.equal(fs.existsSync(path.join(entry,'.codex/hook-trust.json')),false);
});
test('ZCode uses native process arguments and preserves unrelated project config and disabled state',()=>{
  const root=fixture(),entry=directory();save(entry,'.zcode/config.json',{ui:{locale:'synthetic'},hooks:{enabled:false,events:{Stop:[{hooks:[{type:'process',command:'existing'}]}]}}});
  const r=install({root,entry,platform:'zcode'}),cfg=JSON.parse(fs.readFileSync(path.join(entry,'.zcode/config.json'),'utf8'));
  assert.equal(cfg.ui.locale,'synthetic');assert.equal(cfg.hooks.enabled,false);assert.equal(r.runtimeHooksEnabled,false);assert.equal(cfg.hooks.events.Stop.length,1);
  const h=cfg.hooks.events.SessionStart[0].hooks[0];assert.equal(h.type,'process');assert.equal(h.command,process.execPath);assert.equal(h.args[0],path.join(root,'平台适配/通用/session-start.mjs'));
});
test('reinstallation is idempotent and does not accumulate handlers, bridges or backup receipts',()=>{
  const root=fixture(),entry=directory();install({root,entry,platform:'codex'});install({root,entry,platform:'zcode'});
  const a=fs.readFileSync(path.join(entry,'AGENTS.md')),backups=fs.readdirSync(path.join(entry,'.framework-handoff-backups'));
  assert.equal(install({root,entry,platform:'codex'}).changed,false);assert.equal(install({root,entry,platform:'zcode'}).changed,false);
  assert.ok(a.equals(fs.readFileSync(path.join(entry,'AGENTS.md'))));assert.deepEqual(fs.readdirSync(path.join(entry,'.framework-handoff-backups')),backups);
});
test('concurrent config changes are preserved and the partial receipt is honest',()=>{
  const root=fixture(),entry=directory();save(entry,'.codex/hooks.json',{hooks:{}});
  assert.throws(()=>install({root,entry,platform:'codex'},{beforeWrite:p=>{if(p.relative==='.codex/hooks.json')fs.writeFileSync(p.file,'{"concurrent":true}');}}),/changed during install/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(entry,'.codex/hooks.json'),'utf8')),{concurrent:true});
  const backup=path.join(entry,'.framework-handoff-backups',fs.readdirSync(path.join(entry,'.framework-handoff-backups'))[0]);assert.equal(JSON.parse(fs.readFileSync(path.join(backup,'receipt.json'),'utf8')).state,'INCOMPLETE');
});
test('installer rejects invalid configs and linked targets before mutating instructions',()=>{
  const root=fixture(),entry=directory();save(entry,'.codex/hooks.json','{bad');assert.throws(()=>install({root,entry,platform:'codex'}));assert.equal(fs.existsSync(path.join(entry,'AGENTS.md')),false);
  const entry2=directory(),outside=directory();fs.symlinkSync(outside,path.join(entry2,'.codex'),process.platform==='win32'?'junction':'dir');assert.throws(()=>install({root,entry:entry2,platform:'codex'}),/linked/);assert.deepEqual(fs.readdirSync(outside),[]);
});
test('frozen baseline installation and command metacharacters are refused',()=>{
  const root=fixture();save(root,'FILES.sha256','synthetic');save(root,'AGENTS.md.frozen','frozen');assert.throws(()=>planInstallation({root,entry:root,platform:'codex'}),/frozen/);
  const root2=fixture(),entry=path.join(directory(),'unsafe$path');fs.mkdirSync(entry);assert.throws(()=>planInstallation({root:root2,entry,platform:'codex'}),/safely/);
});
test('native hook CLI consumes only the current event and reports broken reader fallback as context',()=>{
  const root=fixture();save(root,'_状态/tools/handoff.mjs','bad @@@');const r=spawnSync(process.execPath,[path.join(ROOT,'平台适配/通用/session-start.mjs'),'--root',root,'--entry',root,'--platform','zcode'],{input:JSON.stringify(event(root)),encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,r.stderr);const output=JSON.parse(r.stdout);assert.equal(output.hookSpecificOutput.hookEventName,'SessionStart');assert.equal(context(output).indexState,'unavailable');assert.match(output.systemMessage,/索引不可用/);
});
test('ZCode writer identity comes from its actual runtime variable, never another platform',()=>{
  assert.equal(writerIdentity({platform:'zcode',model:'glm',env:{ZCODE_SESSION_ID:'actual-zcode',DSH_SESSION_ID:'wrong-fish'}}).author,'zcode-glm/actual-zcode');
  assert.throws(()=>writerIdentity({platform:'zcode',model:'glm',env:{DSH_SESSION_ID:'wrong-fish'}}),/unavailable/);
});
test('oversized index text yields a bounded explicit fallback instead of a truncated successful context',async()=>{
  const root=fixture();const readerLoader=async()=>({recentFacts:()=>({issues:[]}),openingFactIndex:()=> '大'.repeat(20000)});
  const r=await handleHook(event(root),{root,entry:root,platform:'codex',readerLoader});
  assert.equal(context(r).indexState,'degraded');assert.match(context(r).fallback,/超过预算/);assert.ok(Array.from(r.hookSpecificOutput.additionalContext).length<10000);
  assert.equal(context(r).sources[0].contentOmitted,true);assert.equal(context(r).sources[0].complete,false);
  assert.ok(Array.from(JSON.stringify(await loadWorkContext(root,{readerLoader}))).length<10000);
});
test('Windows case variants of dependency directories remain outside startup scope',async()=>{
  if(process.platform!=='win32')return;
  const root=fixture(),cwd=path.join(root,'Node_Modules');fs.mkdirSync(cwd);
  assert.equal(await handleHook(event(cwd),{root,entry:root,platform:'codex'}),null);
});
test('a missing STATUS cannot be hidden by an otherwise valid recent index',async()=>{
  const root=fixture();fs.renameSync(path.join(root,'_状态/STATUS.md'),path.join(root,'_状态/STATUS.synthetic.md'));
  const r=await loadWorkContext(root);assert.equal(r.indexState,'degraded');assert.match(r.fallback,/索引不可用/);assert.equal(r.issues[0].ref,'_状态/STATUS.md');
});

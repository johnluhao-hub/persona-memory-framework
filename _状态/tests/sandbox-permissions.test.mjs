import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs,discover,selectInstallation,probeOne,main} from '../../平台适配/DSH/检查沙箱权限.mjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'sandbox-permission-test-'));
let serial=0;
function dir(){const p=path.join(TEMP,String(++serial));fs.mkdirSync(p);return p;}
function save(p,value){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,value);return p;}
function pkg(base,version='1.0.0'){const p=path.join(base,'node_modules/@deepseek-ai/dsh-sandbox-windows-acl');save(path.join(p,'package.json'),JSON.stringify({name:'@deepseek-ai/dsh-sandbox-windows-acl',version,type:'module',exports:'./lib/index.js'}));save(path.join(p,'lib/index.js'),'throw Error("MUST_NOT_IMPORT_IN_READ_ONLY");');return p;}
function sdk({add=()=>{},dispose=()=>{}}={}){return {workspaceWriteSid:()=> 'synthetic',AclWriteGrant:{create:()=>({add,dispose})}};}
const install={version:'synthetic',entry:'synthetic-module'};
test.after(()=>{assert.equal(path.dirname(TEMP),os.tmpdir());assert.match(path.basename(TEMP),/^sandbox-permission-test-/);fs.rmSync(TEMP,{recursive:true,force:true});});

test('parameters reject unknown, missing, duplicate and ambiguous active options',()=>{
  for(const args of [['--typo'],['--target'],['--host-cli','--all'],['--all','--all'],['--all','--probe']])assert.throws(()=>parseArgs(args));
  assert.equal(parseArgs(['--all']).all,true);
});
test('all inventories both SDK versions and does not identify a host',async()=>{
  const home=dir(),cache=path.join(home,'npm-cache/_npx');pkg(path.join(cache,'old'),'0.1.0');pkg(path.join(cache,'new'),'9.0.0');
  const env={LOCALAPPDATA:home};assert.equal(discover(env).installs.length,2);
  const result=await main(['--target',TEMP,'--all'],{platform:'win32',env,permissionPlan:()=>({status:'not-needed'}),load:()=>{throw Error('unexpected import');}});
  assert.equal(result.code,2);assert.equal(result.selected,null);assert.equal(result.installs.length,2);assert.equal(result.readOnly,true);
});
test('explicit host anchor can select an older SDK without importing it',async()=>{
  const old=dir(),other=dir(),p=pkg(old,'0.1.0');pkg(other,'9.0.0');const cli=save(path.join(old,'cli.mjs'),'');
  const selected=selectInstallation(parseArgs(['--host-cli',cli]));assert.equal(selected.version,'0.1.0');assert.equal(selected.hostLoaded,'not-checked');
  assert.throws(()=>selectInstallation(parseArgs(['--host-cli',cli,'--dsh-module',path.join(other,'node_modules/@deepseek-ai/dsh-sandbox-windows-acl')])));
  const result=await main(['--target',TEMP,'--dsh-module',p],{platform:'win32',env:{},permissionPlan:()=>({status:'repairable'}),load:()=>{throw Error('unexpected import');}});
  assert.equal(result.verdict,'undetermined');assert.equal(result.code,2);assert.equal(result.workspaceVerified,false);
});
test('import failure is undetermined and creates no probe',async()=>{
  const parent=dir(),r=await probeOne(install,parent,{load:async()=>{throw Error('IMPORT_FAILED');}});
  assert.equal(r.code,2);assert.equal(r.verdict,'undetermined');assert.match(r.detail,/IMPORT_FAILED/);assert.deepEqual(fs.readdirSync(parent),[]);
});
test('missing API is undetermined rather than usable',async()=>{
  const r=await probeOne(install,dir(),{load:async()=>({})});assert.equal(r.phase,'api');assert.equal(r.code,2);
});
test('active success grants only a new child with standing=false and cleans it',async()=>{
  const parent=dir(),calls=[];const r=await probeOne(install,parent,{load:async()=>sdk({add:(p,s)=>calls.push([p,s])})});
  assert.equal(r.code,0);assert.equal(r.workspaceVerified,false);assert.equal(path.dirname(calls[0][0]),parent);assert.equal(calls[0][1],false);assert.notEqual(calls[0][0],parent);assert.deepEqual(fs.readdirSync(parent),[]);
});
test('grant error retains its reason and cannot become success',async()=>{
  const r=await probeOne(install,dir(),{load:async()=>sdk({add:()=>{throw Error('WIN32_5');}})});
  assert.equal(r.code,1);assert.equal(r.verdict,'unusable');assert.match(r.detail,/WIN32_5/);assert.equal(r.cleanup.removed,true);
});
test('cleanup failure is undetermined and leaves its owned probe visible',async()=>{
  const r=await probeOne(install,dir(),{load:async()=>sdk({dispose:()=>{throw Error('CLEANUP_FAILED');}})});
  assert.equal(r.code,2);assert.equal(r.verdict,'undetermined');assert.match(r.cleanup.disposeError,/CLEANUP_FAILED/);assert.equal(fs.existsSync(r.probeTarget),true);assert.equal(r.cleanup.removed,false);
});
test('initialization failure is undetermined, not a directory permission verdict',async()=>{
  const r=await probeOne(install,dir(),{load:async()=>({workspaceWriteSid:()=>{throw Error('INITIALIZATION_FAILED');},AclWriteGrant:{create(){throw Error('unexpected');}}})});
  assert.equal(r.code,2);assert.equal(r.phase,'initialize-grant');assert.equal(r.cleanup.removed,true);
});
test('unexpected probe contents are preserved instead of recursively deleted',async()=>{
  const r=await probeOne(install,dir(),{load:async()=>sdk({add:p=>fs.writeFileSync(path.join(p,'unexpected.txt'),'preserve')})});
  assert.equal(r.code,2);assert.ok(r.cleanup.removeError);assert.equal(fs.readFileSync(path.join(r.probeTarget,'unexpected.txt'),'utf8'),'preserve');
});
test('a directory cannot be treated as a successful CLI import',async()=>{
  assert.throws(()=>selectInstallation(parseArgs(['--host-cli',TEMP])));
});
test('non-Windows does not run native inspection',async()=>{
  const r=await main([],{platform:'linux',permissionPlan:()=>{throw Error('unexpected');}});assert.equal(r.code,2);
});

function ps(args){const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(ROOT,'平台适配/DSH/修复沙箱目录权限.ps1'),...args],{encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(r.error,undefined);return {exit:r.status,data:JSON.parse(r.stdout.replace(/^\uFEFF/,'')),stderr:r.stderr};}
test('Windows plan is read-only, rejects root targets and preserves DACL', {skip:process.platform!=='win32'},()=>{
  const p=dir(),a=ps(['-Path',p]),b=ps(['-Path',p]);assert.equal(a.exit,0,a.stderr);assert.equal(a.data.beforeHash,b.data.beforeHash);assert.equal(a.data.sandboxVerified,false);assert.deepEqual(fs.readdirSync(p),[]);
  assert.equal(ps(['-Path',path.parse(p).root]).exit,2);
});
test('Windows wrong plan hash fails before creating a receipt', {skip:process.platform!=='win32'},()=>{
  const p=dir(),receipt=path.join(TEMP,'must-not-exist.json'),a=ps(['-Path',p]);
  const b=ps(['-Mode','Apply','-Path',p,'-ExpectedHash','wrong','-Receipt',receipt]);assert.equal(b.exit,2);assert.match(b.data.detail,/APPLY_CONFLICT/);assert.equal(fs.existsSync(receipt),false);assert.equal(ps(['-Path',p]).data.beforeHash,a.data.beforeHash);
});
function restrictOwnedFixture(p){
  // A new private test directory only. Remove inherited WRITE_OWNER so this
  // regression also exercises Apply on machines whose TEMP normally grants FullControl.
  assert.equal(path.dirname(p),TEMP);assert.deepEqual(fs.readdirSync(p),[]);
  const script="$ErrorActionPreference='Stop'; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1'); $id=[Security.Principal.WindowsIdentity]::GetCurrent(); $acl=New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true,$false); $flags=[Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit; $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id.User,[Security.AccessControl.FileSystemRights]::Modify,$flags,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow))); Set-Acl -LiteralPath $env:OWNED_ACL_FIXTURE -AclObject $acl;";
  const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:{...process.env,OWNED_ACL_FIXTURE:p},encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(r.status,0,r.stderr);
  const child=path.join(p,'inherited-subject');fs.mkdirSync(child);return child;
}
test('Windows scoped repair and rollback preserve owner and original access rules', {skip:process.platform!=='win32'},()=>{
  const p=restrictOwnedFixture(dir());const a=ps(['-Path',p]);assert.equal(a.data.status,'repairable');const receipt=path.join(TEMP,'roundtrip.json');
  const b=ps(['-Mode','Apply','-Path',p,'-ExpectedHash',a.data.beforeHash,'-Receipt',receipt]);assert.equal(b.exit,0,JSON.stringify(b));assert.equal(b.data.status,'applied');
  const c=ps(['-Path',p]);assert.equal(c.data.canWriteOwner,true);assert.equal(c.data.ownerSid,a.data.ownerSid);
  const restored=ps(['-Mode','Restore','-Receipt',receipt]);assert.equal(restored.exit,0,JSON.stringify(restored));assert.equal(restored.data.daclHash,a.data.beforeHash);
});
test('Windows restore refuses to erase a later independent permission edit', {skip:process.platform!=='win32'},()=>{
  const p=restrictOwnedFixture(dir());const a=ps(['-Path',p]),receipt=path.join(TEMP,'conflict.json');
  assert.equal(ps(['-Mode','Apply','-Path',p,'-ExpectedHash',a.data.beforeHash,'-Receipt',receipt]).exit,0);
  const script="$ErrorActionPreference='Stop'; Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1'); $id=[Security.Principal.WindowsIdentity]::GetCurrent(); $acl=Get-Acl -LiteralPath $env:OWNED_ACL_FIXTURE; $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id.User,[Security.AccessControl.FileSystemRights]::ChangePermissions,[Security.AccessControl.AccessControlType]::Allow))); Set-Acl -LiteralPath $env:OWNED_ACL_FIXTURE -AclObject $acl;";
  const edit=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:{...process.env,OWNED_ACL_FIXTURE:p},encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(edit.status,0,edit.stderr);
  const before=ps(['-Path',p]),restored=ps(['-Mode','Restore','-Receipt',receipt]);assert.equal(restored.exit,2);assert.match(restored.data.detail,/RESTORE_CONFLICT/);assert.equal(ps(['-Path',p]).data.beforeHash,before.data.beforeHash);
});
test('Windows protected DACL is explicitly unsupported before any repair write', {skip:process.platform!=='win32'},()=>{
  const p=dir();restrictOwnedFixture(p);const a=ps(['-Path',p]);assert.equal(a.data.aclProtected,true);assert.equal(a.data.status,'unsupported');
  const receipt=path.join(TEMP,'protected.json'),r=ps(['-Mode','Apply','-Path',p,'-ExpectedHash',a.data.beforeHash,'-Receipt',receipt]);assert.equal(r.exit,2);assert.match(r.data.detail,/Not eligible/);assert.equal(fs.existsSync(receipt),false);assert.equal(ps(['-Path',p]).data.beforeHash,a.data.beforeHash);
});

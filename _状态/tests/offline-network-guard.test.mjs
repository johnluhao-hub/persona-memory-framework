import './offline-model-guard.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import https from 'node:https';import net from 'node:net';import {spawnSync} from 'node:child_process';
// The runner preloads the guard before any model/SDK module is imported.
test('offline runner blocks fetch, native sockets and shell model bridges before connection',()=>{assert.throws(()=>fetch('https://api.deepseek.com/chat/completions'),{code:'OFFLINE_NETWORK_BLOCKED'});assert.throws(()=>https.request('https://api.deepseek.com'),{code:'OFFLINE_NETWORK_BLOCKED'});assert.throws(()=>net.connect({host:'api.deepseek.com',port:443}),{code:'OFFLINE_NETWORK_BLOCKED'});assert.throws(()=>spawnSync('curl.exe',['https://api.deepseek.com']),{code:'OFFLINE_NETWORK_BLOCKED'});assert.throws(()=>spawnSync('powershell.exe',['-Command','Invoke-RestMethod https://api.deepseek.com']),{code:'OFFLINE_NETWORK_BLOCKED'});});
test('child Node inherits network denial even when its requested environment omits NODE_OPTIONS',()=>{const r=spawnSync(process.execPath,['-e',"try{fetch('https://api.deepseek.com')}catch(e){console.log(e.code)}"],{env:{...process.env,NODE_OPTIONS:''},encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/OFFLINE_NETWORK_BLOCKED/);});
test('child Node honors an explicitly removed test-runner context while retaining network denial',()=>{
 const before=process.env.NODE_TEST_CONTEXT;process.env.NODE_TEST_CONTEXT='child-v8';
 try{
  const env={...process.env};delete env.NODE_TEST_CONTEXT;delete env.NODE_OPTIONS;
  const r=spawnSync(process.execPath,['-e',"console.log(JSON.stringify({context:process.env.NODE_TEST_CONTEXT??null}));try{fetch('https://api.deepseek.com')}catch(e){console.log(e.code)}"],{env,encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout.split('\n')[0]),{context:null});assert.match(r.stdout,/OFFLINE_NETWORK_BLOCKED/);
 }finally{if(before===undefined)delete process.env.NODE_TEST_CONTEXT;else process.env.NODE_TEST_CONTEXT=before;}
});
test('arbitrary encoded PowerShell and permission changes outside owned fixtures stay blocked',()=>{assert.throws(()=>spawnSync('powershell.exe',['-EncodedCommand',Buffer.from('Invoke-RestMethod https://api.deepseek.com','utf16le').toString('base64')]),{code:'OFFLINE_NETWORK_BLOCKED'});assert.throws(()=>spawnSync('powershell.exe',['-File',new URL('../../平台适配/DSH/修复沙箱目录权限.ps1',import.meta.url).pathname.slice(1),'-Mode','Apply','-Path','F:/synthetic-protected-root','-ExpectedHash','wrong']),{code:'OFFLINE_NETWORK_BLOCKED'});});

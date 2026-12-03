import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildRelease} from '../tools/runtime/deployment.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const toPosix=p=>p.split(path.sep).join('/');

// The pure-baseline packer is a script, not a library (it runs on import), so its
// whitelist is read as text. Anything the whitelist misses disappears silently when
// the framework is copied to a fresh machine — exactly the class of bug this guards.
function pureTools(){
  const text=fs.readFileSync(path.join(ROOT,'框架基线/create-pure-baseline.mjs'),'utf8');
  const block=text.match(/const TOOLS = \[([\s\S]*?)\];/);
  assert.ok(block,'TOOLS block not found in create-pure-baseline.mjs');
  return new Set([...block[1].matchAll(/'([^']+)'/g)].map(m=>m[1]));
}
function importsOf(file){
  const text=fs.readFileSync(file,'utf8'),out=[];
  // Only real statements at the start of a line. Generated-code strings such as
  // deployment.mjs's entry template contain the word import inside quotes and must not
  // be mistaken for a dependency edge.
  for(const line of text.split(/\r?\n/)){
    const named=line.match(/^\s*(?:import|export)\b[^'"]*?from\s+'(\.[^']+)'/);
    const bare=line.match(/^\s*import\s+'(\.[^']+)'/);
    const rel=named?.[1]??bare?.[1];
    if(rel)out.push(path.resolve(path.dirname(file),rel));
  }
  return out;
}
// Every resolved import is kept, including ones that do not exist, so a missing
// module is reported instead of being filtered away by the walk.
function closure(entry){
  const seen=new Set([entry]),stack=[entry];
  while(stack.length){
    const file=stack.pop();
    if(!fs.existsSync(file))continue;
    for(const dep of importsOf(file))if(!seen.has(dep)){seen.add(dep);stack.push(dep);}
  }
  return seen;
}

test('every test file on disk is shipped and run inside the pure baseline',()=>{
  // 三处清单各自独立：TOOLS 决定打包，包内运行数组决定执行，VALIDATION.testFiles
  // 决定记录。漏任一处，主工作区的通过数都不能代表新包 —— 闭包测试只看 import，
  // 拦不住「测试文件没进包」这一类。
  const text=fs.readFileSync(path.join(ROOT,'框架基线/create-pure-baseline.mjs'),'utf8');
  const tools=pureTools();
  const onDisk=fs.readdirSync(path.join(ROOT,'_状态/tests')).filter(n=>n.endsWith('.test.mjs'));
  const missingFromTools=onDisk.filter(n=>!tools.has('_状态/tests/'+n));
  assert.deepEqual(missingFromTools,[],'test file missing from pure baseline TOOLS');
  const runStart=text.indexOf('function runRegression('),runEnd=text.indexOf('function buildFileTable(',runStart);
  assert.ok(runStart>=0&&runEnd>runStart,'packaged regression function not found');
  const runText=text.slice(runStart,runEnd);
  const validationText=text.match(/testFiles:\s*\[([\s\S]*?)\]/)?.[1];
  assert.ok(validationText,'VALIDATION test list not found');
  const missingFromRun=onDisk.filter(n=>!runText.includes('_状态/tests/'+n));
  assert.deepEqual(missingFromRun,[],'test file missing from a run/verification list');
  assert.deepEqual(onDisk.filter(n=>!validationText.includes('_状态/tests/'+n)),[],'test file missing from VALIDATION');
});

test('annotation code loads separate project metadata and rejects a stale label without rewriting data',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'annotation-isolation-'));
  const tool=path.join(root,'_状态/tools/annotate-memory.mjs');
  const entries=path.join(root,'库/②模糊/条目.jsonl');
  const metadata=path.join(root,'_状态/01-任务/附件-20261020-T0006-条目分类.json');
  for(const file of [tool,entries,metadata])fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.copyFileSync(path.join(ROOT,'_状态/tools/annotate-memory.mjs'),tool);
  const e={id:'synthetic-entry',text:'synthetic original memory',direction:'中'};
  const prior={schema:1,items:[{entryId:e.id,text:e.text,direction:e.direction,incidentId:null,attitudeVersion:null,class:'A',reason:'synthetic label',suggestedRefs:[],factRefs:[],unknown:[]}]};
  fs.writeFileSync(entries,JSON.stringify(e)+'\n');fs.writeFileSync(metadata,JSON.stringify(prior));
  const before=fs.readFileSync(entries),metaBefore=fs.readFileSync(metadata);
  const run=()=>spawnSync(process.execPath,[tool,'--check'],{encoding:'utf8',windowsHide:true,timeout:10000});
  const known=run();assert.equal(known.status,0,known.stderr);assert.deepEqual(JSON.parse(known.stdout).unclassified,[]);
  assert.deepEqual(fs.readFileSync(entries),before);assert.deepEqual(fs.readFileSync(metadata),metaBefore);
  const changed=JSON.stringify({...e,text:'a different synthetic memory'})+'\n';fs.writeFileSync(entries,changed);
  const stale=run();assert.equal(stale.status,1,stale.stderr);assert.deepEqual(JSON.parse(stale.stdout).unclassified,[e.id]);
  assert.equal(fs.readFileSync(entries,'utf8'),changed);assert.deepEqual(fs.readFileSync(metadata),metaBefore);
});

test('pure baseline whitelist closes over every relative import under tools',()=>{
  const tools=pureTools();
  const missing=[];
  for(const rel of tools){
    if(!rel.endsWith('.mjs'))continue;
    const file=path.join(ROOT,rel);
    if(!fs.existsSync(file))continue;
    for(const dep of importsOf(file)){
      const relDep=toPosix(path.relative(ROOT,dep));
      if(!relDep.startsWith('_状态/tools/'))continue;
      if(!tools.has(relDep))missing.push(rel+' -> '+relDep);
    }
  }
  assert.deepEqual(missing.sort(),[]);
  assert.ok(tools.has('_状态/tools/time-word.mjs'));
  assert.ok(tools.has('_状态/tools/runtime/view.mjs'));
  assert.ok(tools.has('_状态/tests/packaging.test.mjs'));
});

test('code release ships every transitive dependency of the adapter',()=>{
  const dest=fs.mkdtempSync(path.join(os.tmpdir(),'persona-release-closure-'));
  const release=buildRelease(ROOT,dest);
  const manifest=JSON.parse(fs.readFileSync(path.join(release.release,'CODE.json'),'utf8')).files;
  assert.ok(Object.hasOwn(manifest,'time-word.mjs'),'time-word.mjs missing from release');
  assert.ok(Object.hasOwn(manifest,'runtime/view.mjs'),'runtime/view.mjs missing from release');
  const entry=path.join(release.release,'_状态/tools/runtime/dsh-adapter.mjs');
  const missing=[...closure(entry)].filter(f=>!fs.existsSync(f)).map(f=>toPosix(path.relative(release.release,f)));
  assert.deepEqual(missing.sort(),[]);
  // And the release must not drag the live library in with it.
  assert.equal(fs.existsSync(path.join(release.release,'库')),false);
  assert.equal(fs.existsSync(path.join(release.release,'_状态/运行时')),false);
});

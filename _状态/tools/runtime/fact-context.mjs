// Fact navigation is optional in a registered chat directory; errors in an
// established fact root are not optional. No personality or transaction writes.
import fs from 'node:fs';
import path from 'node:path';
import {recentFacts,formatOpeningFactIndex,manualFactFallback} from '../handoff.mjs';
import {realDirectory,normalizedPath} from './workspaces.mjs';
import {inside,hash,json,atomic} from './storage.mjs';

const DIRS=['_状态','_状态/01-任务','_状态/02-决策日志','_状态/03-环境事实','_状态/00-索引'];
const FILES=['_状态/STATUS.md','_状态/02-决策日志/DECISIONS.md','_状态/03-环境事实/FACTS.md','_状态/00-索引/L0-任务路由.md'];
const INDEX=['_状态/01-任务',...FILES.slice(1,3)];
const KNOWN=new Set([...DIRS.slice(1),...FILES]);
const legacy='not a fact workspace; verify the library root';
export const isLegacyFactError=e=>e?.error===legacy&&['Error',undefined].includes(e?.code);
const stateRef=factRoot=>'_状态/运行时/fact-index/'+hash(normalizedPath(factRoot)??String(factRoot))+'.json';
export const factStatePath=(root,factRoot)=>inside(root,stateRef(factRoot));
function stat(file){try{return fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function error(code,message){return Object.assign(Error(message),{code});}

export function readFactState(root,libraryId,factRoot){
  const file=factStatePath(root,factRoot),st=stat(file);if(!st)return null;
  if(!st.isFile()||st.isSymbolicLink())throw error('FACT_INDEX_STATE','invalid fact-index observation file');
  const r=JSON.parse(fs.readFileSync(file,'utf8'));
  if(r.schema!==1||r.libraryId!==libraryId||normalizedPath(r.factRoot)!==normalizedPath(factRoot)||
    !['ready','uninitialized','error'].includes(r.mode)||typeof r.initialized!=='boolean'||
    !Array.isArray(r.sources)||r.sources.some(p=>!KNOWN.has(p))||!Number.isFinite(Date.parse(r.at)))throw error('FACT_INDEX_STATE','invalid fact-index observation identity/shape');
  return r;
}

// Reads are strict: only ENOENT at a verified parent is absence; permission,
// non-directory and linked paths remain errors. Once observed, source layout
// stays required across adapter reloads. Legacy history is not guessed.
export function inspectFactContext(factRoot,{previous=null,now=new Date()}={}){
  const sources=[];let initialized=previous?.initialized??false;
  try{
    const root=realDirectory(factRoot);fs.readdirSync(root);
    const present=new Set();
    for(const rel of DIRS){
      const parent=path.posix.dirname(rel);if(parent!=='.'&&!present.has(parent))continue;
      const file=inside(root,rel),st=stat(file);if(!st)continue;
      if(st.isSymbolicLink()||!st.isDirectory())throw error('FACT_INDEX_STRUCTURE','invalid fact directory: '+rel);
      fs.readdirSync(file);present.add(rel);if(KNOWN.has(rel))sources.push(rel);
    }
    for(const rel of FILES){
      if(!present.has(path.posix.dirname(rel)))continue;
      const file=inside(root,rel),st=stat(file);if(!st)continue;
      if(st.isSymbolicLink()||!st.isFile())throw error('FACT_INDEX_STRUCTURE','invalid fact file: '+rel);
      fs.accessSync(file,fs.constants.R_OK);present.add(rel);sources.push(rel);
    }
    initialized ||= sources.length>0;
    const missing=(previous?.sources??[]).filter(p=>!present.has(p));
    if(missing.length)throw error('FACT_INDEX_MISSING','previously observed fact sources missing: '+missing.join(', '));
    if(!INDEX.some(p=>present.has(p))){
      if(initialized)throw error('FACT_INDEX_MISSING','fact layout is incomplete; no task directory, decision log or environment facts');
      return {mode:'uninitialized',initialized:false,sources:[],code:'FACT_INDEX_UNINITIALIZED',message:'No structured fact index has been observed in this directory.',
        text:'【工作事实索引未初始化】当前项目 '+root+' 没有结构化任务、决策或环境事实索引；人格上下文照常提供。未自动读取项目事实，不能宣称已接手工作。需要具体工作时读取用户指定的实际文件；需要持续交接时再建立真实记录，不为消除提示创建空模板。'};
    }
    const index=recentFacts(root,{now,limit:4});
    if(index.issues.length)throw error('FACT_INDEX_INVALID',index.issues.map(i=>i.ref+': '+i.error).join('; ').slice(0,1200));
    return {mode:'ready',initialized:true,sources:sources.sort(),code:null,message:null,text:formatOpeningFactIndex(root,index)};
  }catch(e){
    return {mode:'error',initialized:initialized||sources.length>0,sources:sources.sort(),code:e.code??'FACT_INDEX_READ',message:e.message,text:manualFactFallback(factRoot,e.message)};
  }
}

export function readRuntimeFacts(root,libraryId,factRoot){
  const previous=readFactState(root,libraryId,factRoot),result=inspectFactContext(factRoot,{previous});
  const sources=[...new Set([...(previous?.sources??[]),...result.sources])].sort();
  const fields={mode:result.mode,initialized:result.initialized,sources,code:result.code,message:result.message};
  const unchanged=previous&&Object.keys(fields).every(k=>JSON.stringify(previous[k])===JSON.stringify(fields[k]));
  if(!unchanged){
    const at=new Date().toISOString();
    atomic(factStatePath(root,factRoot),json({schema:1,libraryId,factRoot:path.resolve(factRoot),at,...fields,
      lastError:result.mode==='error'?{at,code:result.code,message:result.message}:previous?.lastError??null}));
  }
  return result;
}

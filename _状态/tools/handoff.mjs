#!/usr/bin/env node
// Read-only fact navigation. Dates select the opening view, never access rights.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {inside,hash} from './runtime/storage.mjs';

const TASKS='_状态/01-任务';
const LOGS=['_状态/02-决策日志/DECISIONS.md','_状态/03-环境事实/FACTS.md'];
const BEGIN='<!-- handoff:begin -->',END='<!-- handoff:end -->';
const MAX_BYTES=4*1024*1024;
export const TASK_TEMPLATE=`# <任务ID> · <任务名>

<!-- handoff:begin -->
updated: <当前真实ISO时间，包含时区，例式 YYYY-MM-DDTHH:mm:ss+08:00>
author: <当前平台-实际模型/当前执行会话>
状态：待开始
depends: []

## 目标

## 已完成

## 进行中

## 下一步

## 验证与限制

## 决策与产出

<!-- handoff:end -->

## 历史记录（增补，不改写旧事实）

<!-- 创建时换成实际任务ID及名称、真实时间与执行者；未知值不能假装已核实。
依赖和署名规则见 _状态/04-元规则/工作交接.md。需要依赖时把 depends: [] 改为 depends: 后接列表：
- \`根相对路径.md#精确标题\` — 读取理由
任务依赖使用 #handoff；决策可用 #D-046；正文的示例不算元数据。 -->
`;
function fail(message){throw Error(message);}
function integer(n,min,max){if(!Number.isInteger(n)||n<min||n>max)fail('invalid page bound');return n;}
function splitRef(ref){
  if(typeof ref!=='string'||ref.length>1024||/[\x00-\x1f\x7f]/.test(ref))fail('invalid reference');
  const [file,anchor,...extra]=ref.split('#');
  if(extra.length||!file.endsWith('.md')||file.split('/').some(p=>!p||p==='.'||p==='..')||file.includes('\\')||file.includes(':'))fail('unsafe Markdown reference: '+ref);
  return {file,anchor};
}
// Mask examples: neither headings nor metadata in fenced code are records.
function linesOf(text){
  let fence=null;
  return text.split(/\r?\n/).map((raw,i)=>{
    const m=raw.match(/^ {0,3}(`{3,}|~{3,})/);
    if(m){if(!fence)fence=m[1];else if(m[1][0]===fence[0]&&m[1].length>=fence.length&&!raw.slice(m[0].length).trim())fence=null;return {raw,code:true,n:i+1};}
    return {raw,code:!!fence,n:i+1};
  });
}
function currentBlock(lines){
  const starts=lines.filter(l=>!l.code&&l.raw===BEGIN),ends=lines.filter(l=>!l.code&&l.raw===END);
  if(!starts.length&&!ends.length)return null;
  if(starts.length!==1||ends.length!==1||starts[0].n>=ends[0].n)fail('invalid current handoff block');
  return {start:starts[0].n,end:ends[0].n,lines:lines.slice(starts[0].n,ends[0].n-1)};
}
function headings(lines){return lines.filter(l=>!l.code&&/^#{1,6} /.test(l.raw)).map(l=>({...l,level:l.raw.match(/^#+/)[0].length,title:l.raw.replace(/^#+ /,'').trim()}));}
function sections(lines){
  const hs=headings(lines);
  return hs.map((h,i)=>({...h,end:(hs.slice(i+1).find(n=>n.level<=h.level)?.n??lines.length+1)-1}));
}
function snapshot(root,file){
  const abs=inside(root,file),before=fs.statSync(abs);
  if(!before.isFile()||before.size>MAX_BYTES)fail('source is not a bounded file: '+file);
  const bytes=fs.readFileSync(abs),after=fs.statSync(abs);
  if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||before.ino!==after.ino)fail('source changed while reading: '+file);
  const text=bytes.toString('utf8'),lines=linesOf(text);
  return {file,text,lines,sha256:hash(bytes),block:currentBlock(lines)};
}
function select(s,anchor){
  if(!anchor)return {start:1,end:s.lines.length,text:s.text};
  let start,end;
  if(anchor==='handoff'){
    if(!s.block)fail('missing current handoff block: '+s.file);
    ({start,end}=s.block);
  }else{
    const hits=sections(s.lines).filter(h=>h.title===anchor||(/^D-\d{3,}$/.test(anchor)&&new RegExp('^'+anchor+'(?:\\s|[·：:])').test(h.title)));
    if(hits.length!==1)fail((hits.length?'ambiguous':'missing')+' heading: '+s.file+'#'+anchor);
    start=hits[0].n;end=hits[0].end;
  }
  return {start,end,text:s.lines.slice(start-1,end).map(l=>l.raw).join('\n')};
}
function encode(v){return Buffer.from(JSON.stringify(v)).toString('base64url');}
function decode(v){try{return JSON.parse(Buffer.from(v,'base64url').toString('utf8'));}catch{fail('invalid cursor');}}
export function readFact(root,ref,{limit=6000,cursor,expectedHash}={}){
  integer(limit,1,20000);
  const {file,anchor}=splitRef(ref),s=snapshot(root,file),part=select(s,anchor);
  const chars=Array.from(part.text);let offset=0;
  if(cursor){const c=decode(cursor);if(c.ref!==ref||c.sha256!==s.sha256)fail('stale or mismatched source cursor; reread first page');offset=integer(c.offset,0,chars.length);}
  if(expectedHash&&s.sha256!==expectedHash)fail('source hash changed; reread current source');
  const page=chars.slice(offset,offset+limit),text=page.join(''),next=offset+page.length;
  return {ref,sha256:s.sha256,lineStart:part.start,lineEnd:part.end,offset,totalChars:chars.length,text,complete:next===chars.length,
    nextCursor:next<chars.length?encode({ref,sha256:s.sha256,offset:next}):null};
}
function metadata(lines,name){
  const values=lines.filter(l=>!l.code&&l.raw.startsWith(name+':')).map(l=>l.raw.slice(name.length+1).trim());
  if(values.length>1)fail('duplicate metadata: '+name);
  return values[0];
}
function validateTask(s){
  if(!s.block)fail('task needs a current handoff block: '+s.file);
  const author=metadata(s.block.lines,'author');
  if(!author||!/^\S+-\S+\/\S+$/.test(author)||/[<>]/.test(author))fail('missing actual platform-model/session author');
  if(!metadata(s.block.lines,'updated')||!dateOf(s.block.lines,'Asia/Shanghai'))fail('missing updated timestamp');
  const statuses=s.block.lines.filter(l=>!l.code&&l.raw.startsWith('状态：'));
  if(statuses.length!==1||!statuses[0].raw.slice(3).trim())fail('missing or duplicate current status');
}
function dependencies(s){
  validateTask(s);
  const lines=s.block.lines.filter(l=>!l.code),at=lines.findIndex(l=>l.raw.startsWith('depends:'));
  if(lines.filter(l=>l.raw.startsWith('depends:')).length>1)fail('duplicate depends metadata: '+s.file);
  if(at<0)fail('task needs depends: [] or a dependency list: '+s.file);
  if(lines[at].raw==='depends: []')return [];
  if(lines[at].raw!=='depends:')fail('depends must be [] or a block list: '+s.file);
  const out=[];
  for(const l of lines.slice(at+1)){
    if(!l.raw.trim())continue;
    if(!l.raw.startsWith('- '))break;
    const m=l.raw.match(/^- `([^`]+)` — (\S.*)$/);
    if(!m)fail('dependency needs a root-relative reference and reason: '+s.file+':'+l.n);
    splitRef(m[1]);
    if(out.some(d=>d.ref===m[1]))fail('duplicate dependency: '+m[1]);
    out.push({ref:m[1],reason:m[2]});
    if(out.length>64)fail('too many dependencies; narrow the task');
  }
  if(!out.length)fail('empty dependency list; use []: '+s.file);
  return out;
}
function taskFiles(root){
  const dir=inside(root,TASKS);if(!fs.existsSync(dir))return [];
  return fs.readdirSync(dir).filter(n=>/^T-\d{4}-.+\.md$/.test(n)).sort().map(n=>TASKS+'/'+n);
}
function taskFile(root,id){
  if(!/^T-\d{4}$/.test(id))fail('invalid task ID');
  const hits=taskFiles(root).filter(f=>path.posix.basename(f).startsWith(id+'-'));
  if(hits.length!==1)fail('missing or ambiguous task: '+id);
  return hits[0];
}
function taskPath(file){return file.startsWith(TASKS+'/T-');}
// Packets contain factual work and rules only; personal memory is never inherited.
function workSource(file){return file.startsWith('_状态/01-任务/')||file.startsWith('_状态/02-决策日志/')||file.startsWith('_状态/03-环境事实/')||file.startsWith('_状态/04-元规则/');}
export function taskPacket(root,id,{limit=6000,maxNodes=24}={}){
  integer(maxNodes,1,100);const sources=[],edges=[],seen=new Map(),stack=new Set();
  function visit(ref){
    const {file,anchor}=splitRef(ref);
    if(!workSource(file))fail('work packet source must be factual work/rules: '+file);
    if(taskPath(file)&&anchor!=='handoff')fail('task dependencies must target #handoff: '+ref);
    if(!taskPath(file)&&!anchor)fail('dependency needs a precise heading: '+ref);
    const s=snapshot(root,file),part=select(s,anchor),key=(process.platform==='win32'?file.toLowerCase():file)+':'+part.start+':'+part.end;
    if(stack.has(key))fail('dependency cycle at '+ref);
    if(seen.has(key))return seen.get(key);
    if(seen.size>=maxNodes)fail('dependency graph budget exceeded; narrow dependencies');
    seen.set(key,ref);stack.add(key);
    const page=readFact(root,ref,{limit,expectedHash:s.sha256});sources.push(page);
    if(taskPath(file))for(const dep of dependencies(s)){const sourceRef=visit(dep.ref);edges.push({from:ref,...dep,sourceRef});}
    stack.delete(key);return ref;
  }
  visit(taskFile(root,id)+'#handoff');
  // A concurrent writer may have changed an earlier source during graph traversal.
  for(const s of sources)if(snapshot(root,splitRef(s.ref).file).sha256!==s.sha256)fail('packet source changed; request a fresh packet');
  return {schema:1,kind:'work-facts',task:id,complete:sources.every(s=>s.complete),sources,edges,
    rule:'仅是当前文件事实；未分页读完不得宣称交接完整。按用户任务补查更早事实及实际文件，不以②或日期限制查证。'};
}
export function calendarDay(now=new Date(),timezone='Asia/Shanghai'){
  if(!Number.isFinite(new Date(now).getTime()))fail('invalid clock');
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  return p.year+'-'+p.month+'-'+p.day;
}
function validDay(s){return /^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;}
function dateOf(lines,timezone){
  const updated=metadata(lines,'updated');
  if(updated){
    if(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(updated)||!validDay(updated.slice(0,10))||!Number.isFinite(Date.parse(updated)))fail('invalid updated timestamp');
    return calendarDay(updated,timezone);
  }
  const dates=lines.filter(l=>!l.code).map(l=>l.raw.match(/^\*\*日期[：:]\*\*\s*(\d{4}-\d{2}-\d{2})(?:\s|$)/)?.[1]).filter(Boolean);
  if(dates.length>1)fail('ambiguous record date');
  if(dates[0]&&!validDay(dates[0]))fail('invalid record date');
  return dates[0]??null;
}
export function recentFacts(root,{now=new Date(),timezone='Asia/Shanghai',limit=8,cursor}={}){
  integer(limit,1,20);const today=calendarDay(now,timezone),records=[],issues=[],undated=[];
  if(!fs.existsSync(inside(root,TASKS))&&!LOGS.some(f=>fs.existsSync(inside(root,f))))fail('not a fact workspace; verify the library root');
  for(const file of [...taskFiles(root),...LOGS]){
    if(!fs.existsSync(inside(root,file)))continue;
    try{
      const s=snapshot(root,file),isTask=taskPath(file);
      if(isTask&&!s.block){issues.push({ref:file,error:'missing current handoff block'});continue;}
      const entries=isTask?[{title:headings(s.lines)[0]?.title??file,ref:file+'#handoff',lines:s.block?.lines??[]}]:sections(s.lines).filter(h=>h.level===2).map(h=>({title:h.title,ref:file+'#'+h.title,lines:s.lines.slice(h.n,h.end)}));
      for(const e of entries){
        try{
          const day=dateOf(e.lines,timezone);
          if(!day){undated.push(e.ref);continue;}
          const updated=metadata(e.lines,'updated');
          if(updated&&Date.parse(updated)>new Date(now).getTime()){issues.push({ref:e.ref,error:'future update timestamp excluded'});continue;}
          if(day>today){issues.push({ref:e.ref,error:'future record excluded'});continue;}
          const status=isTask?e.lines.find(l=>!l.code&&l.raw.startsWith('状态：'))?.raw.slice(3).trim():undefined;
          records.push({ref:e.ref,title:e.title,day,sha256:s.sha256,...status?{status}: {}});
        }catch(error){issues.push({ref:e.ref,error:error.message});}
      }
    }catch(error){issues.push({ref:file,error:error.message});}
  }
  const day=records.map(r=>r.day).sort().at(-1)??null;
  const all=records.filter(r=>r.day===day).sort((a,b)=>a.ref.localeCompare(b.ref)),version=hash(JSON.stringify({today,timezone,all,issues,undated}));
  let offset=0;if(cursor){const c=decode(cursor);if(c.version!==version)fail('recent index changed; reread first page');offset=integer(c.offset,0,all.length);}
  const entries=all.slice(offset,offset+limit),next=offset+entries.length;
  return {schema:1,kind:'fact-index',today,timezone,day,fallback:day!==null&&day!==today,version,total:all.length,entries,complete:next===all.length,
    nextCursor:next<all.length?encode({version,offset:next}):null,undated,issues,
    rule:'派生事实索引，不是经历或模糊记忆。日期仅限制开场；具体工作不受日期限制。需读内容时按ref和sha256运行read，或按任务ID运行task。'};
}
export function openingFactIndex(root,options={}){
  const r=recentFacts(root,{...options,limit:4});
  return formatOpeningFactIndex(root,r);
}
export function formatOpeningFactIndex(root,r){
  return (r.issues.length?manualFactFallback(root,'部分来源读取或结构检查失败')+'\n\n':'')+'【工作事实近期索引 · 与人格发布快照独立】\n'+
    '本地日期 '+r.today+'（'+r.timezone+'）；记录日 '+(r.day??'无可确定日期')+(r.fallback?'（当天无记录，取最近有记录日）':'')+'。\n'+
    r.entries.map(e=>'- '+e.ref+'\n  sha256='+e.sha256+(e.status?'；状态='+e.status:'')).join('\n')+
    '\n本页 '+r.entries.length+'/'+r.total+'；未定日期 '+r.undated.length+'；待核验问题 '+r.issues.length+'。'+
    (r.complete?'':'更多条目请运行 handoff.mjs recent，按 nextCursor 翻页。')+
    '\n这里只提供定位，未加载正文；需要时运行 handoff.mjs read <ref> --expected-hash <sha256>。接具体工作运行 handoff.mjs task <任务ID>；查证不受日期和②限制。查到事实不等于亲历或记得。';
}
export function manualFactFallback(root,reason='索引命令失败或不可运行'){
  return '【索引不可用或不完整】'+reason+'。不要反复重试或宣称已读近期事实。\n'+
    '使用平台原生读文件工具核对 '+root+' 内实际存在且可读的文件。若 '+path.join(root,'_状态/STATUS.md')+' 存在则先读它；再按用户明确的任务定位 '+path.join(root,TASKS)+' 下实际完整文件名，读取顶部当前交接摘要并跟随depends核对所需事实；这条路径不依赖Node或索引脚本。\n'+
    '任务不明确且 '+path.join(root,'_状态/00-索引/L0-任务路由.md')+' 存在时可读该路由。缺文件或权限就明确报告，不创建空模板掩盖缺口；不能以②或日期代替查证。';
}
export function checkHandoff(root){
  const issues=[];let count=0;
  for(const file of taskFiles(root)){
    try{
      const s=snapshot(root,file);validateTask(s);
      taskPacket(root,path.posix.basename(file).slice(0,6));count++;
    }catch(error){issues.push({ref:file,error:error.message});}
  }
  return {ok:!issues.length,tasks:count,issues};
}
export function writerIdentity({platform,model,session,env=process.env}={}){
  if(!platform||!model)fail('provide actual platform and model');
  const id=session??(platform==='dsh'?env.DSH_SESSION_ID:platform==='codex'?env.CODEX_THREAD_ID:platform==='zcode'?env.ZCODE_SESSION_ID:null);
  if(!id||[platform,model,id].some(v=>typeof v!=='string'||/[\s/<>]/.test(v))||!id.replace(/^session-/,''))fail('current session unavailable; obtain it from the executing platform service');
  return {author:platform+'-'+model+'/'+id.replace(/^session-/,''),updated:new Date().toISOString()};
}
function main(){
  const args=process.argv.slice(2),command=args.shift(),options={},pos=[];
  for(let i=0;i<args.length;i++){
    if(args[i].startsWith('--')){const k=args[i].slice(2);if(!['root','timezone','limit','cursor','expected-hash','platform','model','session'].includes(k)||!args[i+1])fail('unknown/missing option: '+args[i]);options[k]=args[++i];}else pos.push(args[i]);
  }
  const root=path.resolve(options.root??path.join(path.dirname(fileURLToPath(import.meta.url)),'../..'));
  const page={...options,...options.limit?{limit:Number(options.limit)}:{},expectedHash:options['expected-hash']};
  let result;
  if(command==='recent'){result=recentFacts(root,page);if(result.issues.length)process.exitCode=1;}
  else if(command==='task')result=taskPacket(root,pos[0],page);
  else if(command==='read')result=readFact(root,pos[0],page);
  else if(command==='check'){result=checkHandoff(root);if(!result.ok)process.exitCode=1;}
  else if(command==='identity')result=writerIdentity(options);
  else fail('usage: handoff.mjs recent | task T-0001 | read path.md#heading | check | identity --platform ... --model ... [--session ...] [--root ...]');
  console.log(JSON.stringify(result,null,2));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))try{main();}catch(error){console.error(error.message);process.exitCode=1;}

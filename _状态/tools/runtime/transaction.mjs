import {groupProjection} from './qq-channel.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {hash, digest, json, readBytes, readJson, atomic, inside, runtimeDir, config} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {filmPath,filmPlan,validateFilmPlan,applyFilm} from './film-journal.mjs';
import {
  renderPlan, textOfPlan, validateView, validateShards, shardOf, candidateKey,
  topicalScore, MIN_ITEMS,
} from './view.mjs';
import {makeTopicScorer} from '../memory-select.mjs';
import {projectRelation,RELATION_CHARS} from './relation-view.mjs';
import {composeView,activeTraits} from './domain.mjs';
import {isOwnerLibrary} from './workspaces.mjs';
import {REPRESENTATIONS,validateRepresentations,publicExpression} from './reconstruction.mjs';
// 瘦收据：去重只问到「做过没有、输入是什么」，不问正文。journal 可以搬走，它不能。
import {recordOp, lookupEffect, hasEffect} from './oplog.mjs';
export {hasEffect};

export const CONTEXT_FILES=['库/②模糊/②模糊.md','_状态/适应层.md','_状态/关系.json'];
/**
 * 视图来源：决定「这一代该长什么样」的输入。
 *
 * 改它们就必须重建视图；没改才能继承。判据放在这里而不是各调用方各自判断 ——
 * 每个入口都记得「我这次算不算动过记忆」，本来就是上一版漏掉的根因。
 */
export const VIEW_SOURCES=new Set(['库/②模糊/②模糊.md','库/②模糊/条目.jsonl',REPRESENTATIONS]);
const REFLECTIONS='_状态/运行时/reflections.json';
export function storedTraits(root){
  return isOwnerLibrary(config(root))?activeTraits(readJson(inside(root,REFLECTIONS),null)):[];
}
const ALLOWED=new Set([REPRESENTATIONS,...CONTEXT_FILES,'库/②模糊/条目.jsonl','_状态/.distill.json','_状态/.ctx-checkpoint.json','_状态/记忆声明.jsonl','_状态/运行时/state.json','_状态/运行时/reflections.json','_状态/运行时/workspaces.json','_状态/runtime-config.json','库/底片/会话清单.jsonl']);
export const writable = p => ALLOWED.has(p) || /^库\/底片\/events\/session-[0-9a-f-]+\.jsonl$/.test(p) || /^_状态\/关系\.json\.bak-[\w.-]+$/.test(p);
function journal(root){return path.join(runtimeDir(root),'commits');}
function hit(fault, phase){if(fault)fault(phase);}
// 清单齐备才允许切指针。缺一个上下文文件、缺 view 的骨架，都不发半成品 ——
// 半成品一旦被指针指中，下一场开场读到的就是残缺的常驻层，而且看不出来。
function validateBundle(bundle){
  for(const p of CONTEXT_FILES)if(typeof bundle.files?.[p]!=='string')throw Error('incomplete bundle: '+p);
  const v=bundle.view;
  if(v!==null&&v!==undefined){
    if(![1,2,3].includes(v.schema))throw Error('unsupported view schema: '+v.schema);
    validateView(v);
    if(!Array.isArray(v.items)||!Array.isArray(v.about))throw Error('incomplete view');
    for(const k of ['pool','coverage'])if(v[k]!==undefined&&!Array.isArray(v[k]))throw Error('incomplete view: '+k);
    validateShards(v.shards);
  }
  // 视图诊断：这一代是继承来的、重建的、还是根本没有视图。
  // 读取端不读它也能跑；但「无视图回退」必须是可查的，不能只留在提交时的内存里。
  const m=bundle.viewMeta;
  if(m!==null&&m!==undefined){
    if(typeof m!=='object'||Array.isArray(m))throw Error('invalid bundle: viewMeta');
    if(!['explicit','inherit','rebuild','none'].includes(m.mode))throw Error('invalid bundle: viewMeta.mode '+m.mode);
    if(m.mode==='none'){
      if(v!==null||typeof m.reason!=='string'||!m.reason.trim())throw Error('invalid bundle: viewless contract');
    }else if(!v)throw Error('invalid bundle: viewMeta requires a view');
  }
  return bundle;
}
/**
 * 一份 PREPARED 计划的**完整**结构校验 —— 计划、视图骨架、发布 bundle 三者一起验。
 *
 * M1-R 的病灶：上一版 `recover()` 只调 `validateView(plan.view)`，`apply()` 也只验业务字节，
 * 于是「view 合法、context 缺文件」的旧计划会**先写业务文件、再在 publish 报错**。
 * 收据永远是 PREPARED，下一次 recover 撞同一个错误 —— 队列被自己堵死。
 *
 * 顺序即修复：这个函数必须在任何业务字节落盘之前跑完。
 * 新提交路径（commit）与恢复路径（recover）共用它，不再各验一半。
 */
function validatePrepared(plan){
  if(!plan||plan.schema!==1)throw Error('invalid prepared plan');
  if(plan.kind==='film-delta'){validateFilmPlan(plan);return plan;}
  if(!Array.isArray(plan.changes))throw Error('invalid prepared plan: changes');
  // 单项也要验：`changes:[null]` 或空字符串路径在更下游会把 readFileSync 打成 TypeError，
  // 于是「拒绝一份坏计划」变成了「被坏计划打崩」。结构预检就该在这里把话说死。
  // 注意 null 是合法值：目标文件原本不存在时 beforeHash 就是 null，删除类变更的 afterHash 也是。
  const hashOrNull=v=>v===null||(typeof v==='string'&&v.length===64);
  for(const c of plan.changes){
    if(!c||typeof c!=='object')throw Error('invalid prepared plan: change entry');
    if(typeof c.path!=='string'||!writable(c.path))throw Error('invalid prepared plan: change target');
    if(!hashOrNull(c.beforeHash)||!hashOrNull(c.afterHash)||(c.after!==null&&typeof c.after!=='string'))throw Error('invalid prepared plan: change hashes');
    if(digest(c.after===null?null:Buffer.from(c.after,'base64'))!==c.afterHash || (c.after===null&&!/^_状态\/关系\.json\.bak-/.test(c.path)))throw Error('invalid prepared bytes');
  }
  if(!plan.context||typeof plan.context!=='object')throw Error('invalid prepared plan: context');
  for(const p of CONTEXT_FILES)if(typeof plan.context[p]!=='string')throw Error('incomplete context: '+p);
  if(!Array.isArray(plan.rules))throw Error('invalid prepared plan: rules');
  validateView(plan.view);
  validateBundle({schema:1,commitId:plan.id,files:plan.context,rules:plan.rules,view:plan.view??null,viewMeta:plan.viewMeta??null});
  return plan;
}
/**
 * 失败的三类分法。**这件事必须由错误自己说清楚**，不能靠 catch 的位置猜。
 *
 * 上一版的病灶：一个 catch 同时包住 `validatePrepared` 和整个 `apply`，
 * 于是三次结果完全不同的失败被写成同一种结局 ——
 *
 *   invalid   结构不对，重放一万次还是错。留着它只会堵队列，必须可追溯地拒绝。
 *   conflict  盘面被人改过。覆盖人工编辑是更坏的错，同样拒绝，但不回滚任何字节。
 *   io        计划没错，错的是这一刻的盘（EBUSY / ENOSPC / 句柄耗尽）。
 *             **保留 PREPARED 让它还能续作**，报出去交给下一轮重试。
 *
 * 把 io 写成永久拒绝，是这次 N1 的核心：一次没写成的提交，从此再也没有机会写成。
 */
const FAULT_INVALID='invalid', FAULT_CONFLICT='conflict', FAULT_IO='io';
function mark(error,kind){
  if(error&&typeof error==='object'&&error.kind===undefined)error.kind=kind;
  return error;
}
function faultOf(error,fallback){
  const k=error?.kind;
  if(k===FAULT_INVALID||k===FAULT_CONFLICT||k===FAULT_IO)return k;
  if(error?.code==='CONFLICT')return FAULT_CONFLICT;
  return fallback;
}
function journalPath(root){return path.join(runtimeDir(root),'published','shards');}
/**
 * 发布依赖的**内容级**预检：目录说有，盘上就得真有，而且字节对得上。
 *
 * N3 的病灶：`validatePrepared` 只验目录的形状（类型、个数、摘要长度），
 * 谁也没去盘上看一眼片在不在。于是「业务写完、收据 DONE、指针切过去」之后
 * 才发现 `locateEntry` 报 SHARD_MISSING —— 发布成功了一个读不回来的版本。
 *
 * 三条判据分开报，因为它们的去向不同：
 *   SHARD_SET_MISMATCH  setId 与 digests 对不上 —— 这是另一套片，不是缺片。
 *   SHARD_MISSING       目录说有、盘上没有 —— 索引与内容不同代。
 *   SHARD_CORRUPT       字节被改过 —— 绝不能当成「没有这条」。
 *
 * 读不动（EACCES/EBUSY）不是片的问题，是盘的问题：整条错按 io 处理，
 * 计划留着等下一轮，而不是被判成永久无效。
 */
function assertShardsReady(root,meta){
  if(meta===null||meta===undefined)return null;   // 旧 bundle 没有分片目录，兼容不动。
  validateShards(meta);
  if(meta.setId!==hash(meta.digests.join('\n')))throw Object.assign(Error('SHARD_SET_MISMATCH: setId does not match its digests'),{kind:FAULT_INVALID,code:'SHARD_SET_MISMATCH'});
  const dir=path.join(journalPath(root),meta.setId);
  for(let n=0;n<meta.count;n++){
    let raw;
    try{raw=fs.readFileSync(path.join(dir,n+'.json'),'utf8');}
    catch(e){
      if(e?.code==='ENOENT')throw Object.assign(Error('SHARD_MISSING: '+n),{kind:FAULT_INVALID,code:'SHARD_MISSING'});
      throw mark(e,FAULT_IO);
    }
    if(hash(raw)!==meta.digests[n])throw Object.assign(Error('SHARD_CORRUPT: '+n),{kind:FAULT_INVALID,code:'SHARD_CORRUPT'});
  }
  return meta;
}
/**
 * 计划里每个 change 现在的盘面状态 —— 拒绝一份旧计划时要能说清「已经写进去的有哪些」。
 *
 * N2 的病灶：这个函数是**处置坏结构的代码**，它自己却假设 changes 可遍历。
 * 一份把 changes 改成 `{"broken":true}` 的旧计划，进了拒绝分支又在这里抛
 * `object is not iterable` —— 拒绝收据没落下，计划还是 PREPARED，下一次照样撞。
 * 处置坏结构的这一段必须比坏结构更结实。
 *
 * 所以这里只做一件事：**不猜**。确定不了的不写 PENDING，写 UNKNOWN 并交回
 * `auditable:false`，让调用方把它记成「盘面无法确认」，而不是「没写」。
 */
function effectsState(root,plan){
  const changes=plan?.changes;
  if(!Array.isArray(changes))return {list:[],auditable:false,shape:changes===null?'null':typeof changes};
  const list=[];
  for(const c of changes){
    if(!c||typeof c!=='object'||typeof c.path!=='string'||!writable(c.path)){list.push({path:typeof c?.path==='string'?c.path:null,state:'INVALID'});continue;}
    let current=null;
    try{current=digest(readBytes(inside(root,c.path)));}catch{list.push({path:c.path,state:'UNREADABLE'});continue;}
    list.push({path:c.path,state:current===c.afterHash?'APPLIED':current===c.beforeHash?'PENDING':'CONFLICT'});
  }
  return {list,auditable:true,shape:'array'};
}
/**
 * 拒绝时的处置结论。**不许把不确定写成 not-applied。**
 *
 * 「这条没写」和「不知道这条写没写」在证据上是两件事：前者可以放心重做，
 * 后者必须有人去看。上一版用 `applied===length` 推导，空数组会被算成
 * `not-applied`，于是 INVALID 与 UNREADABLE 全被说成「干净、没动过」。
 */
function dispositionOf({list,auditable}){
  const applied=list.filter(e=>e.state==='APPLIED');
  const conflicts=list.filter(e=>e.state==='CONFLICT').map(e=>e.path);
  const unknown=list.filter(e=>e.state==='INVALID'||e.state==='UNREADABLE').map(e=>e.path);
  if(conflicts.length)return {disposition:'conflict',effectsApplied:applied.length,effectsConflict:conflicts,uncertain:unknown};
  if(!auditable)return {disposition:'unknown',effectsApplied:0,effectsConflict:[],uncertain:['changes']};
  if(list.length&&applied.length===list.length)return {disposition:'applied-but-unpublished',effectsApplied:applied.length,effectsConflict:[],uncertain:unknown};
  if(applied.length)return {disposition:'partial',effectsApplied:applied.length,effectsConflict:[],uncertain:unknown};
  if(unknown.length)return {disposition:'unknown',effectsApplied:0,effectsConflict:[],uncertain:unknown};
  return {disposition:'not-applied',effectsApplied:0,effectsConflict:[],uncertain:[]};
}
/**
 * 把一份计划收口成 REJECTED。只用于确定不能续作的三类：结构错、人工冲突、
 * 以及连拒绝都写不下去的那种绝境（那时计划保持原样，等人接手）。
 *
 * 这里刻意不做「顺带修一下」：不改业务文件、不删证据、不回滚已写字节。
 * 拒绝的全部内容就是「把结论和盘面写进收据，让这条计划不再被选中」。
 */
function rejectPlan(root,file,plan,error,{rejected,retry}={}){
  const audit=effectsState(root,plan);
  const verdict=dispositionOf(audit);
  const record={
    ...plan,status:'REJECTED',
    rejectedAt:new Date().toISOString(),
    rejectReason:error?.message??String(error),
    effects:audit.list,
    effectsAudit:audit.auditable?'complete':'changes-not-array',
    ...verdict,
  };
  try{atomic(file,json(record));}
  catch(writeError){
    // 连拒绝都写不下去：盘已经不可信。计划状态保持原样，报出去让人接手 ——
    // 这时候假装「已拒绝」才是真的把证据埋了。
    if(retry)retry.push({id:plan?.id??null,kind:FAULT_IO,reason:'cannot record rejection: '+(writeError?.message??writeError),cause:error?.message??String(error)});
    return null;
  }
  if(rejected)rejected.push({
    id:plan?.id??null,reason:record.rejectReason,kind:faultOf(error,FAULT_INVALID),
    disposition:verdict.disposition,effectsApplied:verdict.effectsApplied,
    effectsConflict:verdict.effectsConflict,uncertain:verdict.uncertain,effects:audit.list,
  });
  return record;
}
/**
 * 同代分片先落盘，再写 PREPARED。
 *
 * 为什么不放进 publish：分片只由内容决定（setId = 片摘要的哈希），同一份池重放不会产生新文件；
 * 而且它是**纯内容**，提前落盘、崩在中间都无害 —— 孤立的片不指向任何 bundle，
 * 与半截图不同，它不会让下一场读到一个残缺的常驻层。
 */
function writeShards(root, shards){
  if(!shards)return null;
  const meta=validateShards(shards.meta);
  // setId 只由片摘要决定。这一份如果是拼出来的（比如把 A 代的目录配上 B 代的内容），
  // 连盘都不用落 —— 落下去就是一组 nobody 指向的孤儿片。
  if(meta.setId!==hash(meta.digests.join('\n')))throw Object.assign(Error('SHARD_SET_MISMATCH: setId does not match its digests'),{kind:FAULT_INVALID,code:'SHARD_SET_MISMATCH'});
  if(!Array.isArray(shards.payloads)||shards.payloads.length!==meta.count)throw Error('incomplete shard payloads');
  const dir=path.join(journalPath(root),meta.setId);
  for(let n=0;n<meta.count;n++){
    const body=shards.payloads[n];
    if(typeof body!=='string')throw Error('incomplete shard payload: '+n);
    if(hash(body)!==meta.digests[n])throw Error('shard digest mismatch before write: '+n);
    const file=path.join(dir,n+'.json');
    if(!fs.existsSync(file)||digest(readBytes(file))!==meta.digests[n])atomic(file,body);
  }
  return meta;
}
/**
 * 按需读一片。**一次文件读，不扫全库。**
 *
 * 三条错误分开报，因为它们要的分手方式不同：
 *   NO_SHARDS   —— 这一代没有索引（旧 bundle）。调用方应退回 pool/coverage。
 *   SHARD_MISSING —— 目录说有、盘上没有。索引与内容不同代。
 *   SHARD_CORRUPT —— 字节被改过。绝不能当成「没有这条」。
 */
function rawShard(root,bundle,n){
  const meta=bundle?.view?.shards;
  if(!meta)throw Object.assign(Error('NO_SHARDS: this generation has no shard index'),{code:'NO_SHARDS'});
  validateShards(meta);
  if(!Number.isInteger(n)||n<0||n>=meta.count)throw Object.assign(Error('SHARD_RANGE: '+n),{code:'SHARD_RANGE'});
  const file=path.join(journalPath(root),meta.setId,String(n)+'.json');
  if(!fs.existsSync(file))throw Object.assign(Error('SHARD_MISSING: '+n),{code:'SHARD_MISSING'});
  const raw=fs.readFileSync(file,'utf8');
  if(hash(raw)!==meta.digests[n])throw Object.assign(Error('SHARD_CORRUPT: '+n),{code:'SHARD_CORRUPT'});
  return JSON.parse(raw);
}
export function locateShard(root,bundle,n){return rawShard(root,bundle,n).map(x=>publicExpression(x,Date.now()));}
/**
 * 按条目身份定位 —— 同代内 O(1)，读一个文件。
 * 用途：某条旧工作线没进 pool/coverage 的代表，也知道它叫什么，就还能把它捞回来。
 */
export function locateEntry(root,bundle,entryId){
  const meta=bundle?.view?.shards;
  if(!meta)throw Object.assign(Error('NO_SHARDS: this generation has no shard index'),{code:'NO_SHARDS'});
  if(entryId===null||entryId===undefined)throw Object.assign(Error('NOT_INDEXED: entry has no stable id'),{code:'NOT_INDEXED'});
  const list=rawShard(root,bundle,shardOf(String(entryId),meta.count));
  const hit=list.find(x=>candidateKey(x)===String(entryId));
  if(!hit)throw Object.assign(Error('NOT_FOUND: '+entryId),{code:'NOT_FOUND'});
  return publicExpression(hit,Date.now());
}
/**
 * 按主题定位 —— 读片、片内打分，够了就停。
 *
 * `maxShards` 是成本闸门：超过就明确报未扫，不假装「没有别的命中」。
 * 这跟 `view.coverageTruncated` 是同一种诚实：受限要写出来。
 */
export function locateByTopic(root,bundle,topic,{limit=MIN_ITEMS,maxShards}={}){
  const meta=bundle?.view?.shards;
  if(!meta)throw Object.assign(Error('NO_SHARDS: this generation has no shard index'),{code:'NO_SHARDS'});
  const words=typeof topic==='string'?topic.trim():'';
  if(!words)throw Error('locateByTopic requires a topic');
  const scorer=makeTopicScorer(words);
  const cap=Number.isInteger(maxShards)&&maxShards>0?maxShards:meta.count;
  const want=Math.max(1,limit);
  const found=[];
  let scanned=0;
  for(let n=0;n<meta.count&&scanned<cap;n++){
    const list=rawShard(root,bundle,n);
    scanned++;
    for(const item of list){
      // 与读取端同一条口径（正文命中 + 显式 topics 关联），不另写一份。
      if(topicalScore(item,scorer)>0)found.push(item);
    }
    if(found.length>=want)break;
  }
  return {
    entries:found.slice(0,want).map(x=>publicExpression(x,Date.now())),
    scanned,
    totalShards:meta.count,
    truncated:scanned<meta.count,
    reason:scanned<meta.count?'SHARD_SCAN_LIMIT':null,
  };
}

/**
 * 发布视图的**新写入契约**。
 *
 * 病根：`commit` 默认 `view=null`。于是任何不传 view 的提交 —— 工作区登记、
 * 适配层 suspend、旧 CLI、初始化 —— 都会把上一代的 schema2 视图降成 null。
 * 业务字节一个不少，读取端却从此失去跨日重算、主题加权与预算诊断，
 * 而且没有任何一处报错：这不是「坏了」，是**悄悄退化**。
 *
 * 现在三种情形，静默降级这条路不存在了：
 *
 *   · 显式对象   —— 调用方已经算好这一代（batch 路径）。
 *   · 显式 null  —— 必须带 `allowViewless` 与理由；否则报 VIEW_REBUILD_REQUIRED。
 *                  故意的「这一代不看视图」要能在 bundle 里查到，不能靠默认值溜过去。
 *   · 未传       —— 按**视图来源有没有动**分岔：
 *                  · 条目/正文变了 → 用提交后的条目重建（不沿用旧正文、不拼现场）；
 *                  · 没变         → 继承上一代视图与分片引用（元数据提交的正确语义）；
 *                  · 没有上一代   → 盘上有条目就顺手建一代（旧库升级），空库才允许无视图。
 *
 * 继承为什么不推进 `view.at`：`at` 是**选择**发生的时刻，不是发布时刻。
 * 候选池、选择与诊断都没变，推进它只会让「同一主题同一池」的抽签漂移；
 * 时间词本来就是读取端按当前时钟重算的，与 `at` 无关。
 *
 * @returns {{view:object|null, shards?:object, meta:object}}
 */
function currentBundle(root){
  const pointer=readJson(path.join(runtimeDir(root),'current.json'),null);
  if(!pointer)return null;
  if(!/^[a-f0-9]{64}$/.test(pointer.id))throw mark(Error('bad published pointer'),FAULT_INVALID);
  const raw=fs.readFileSync(path.join(runtimeDir(root),'published',pointer.id+'.json'));
  if(hash(raw)!==pointer.id)throw mark(Error('published bundle hash mismatch'),FAULT_INVALID);
  return {id:pointer.id,bundle:viewData(()=>JSON.parse(raw))};
}
// 只包纯数据计算；文件读写仍在外层，不能把 EACCES/EBUSY 当成坏数据。
function viewData(fn){try{return fn();}catch(error){throw mark(error,FAULT_INVALID);}}
function entriesOf(text){
  return viewData(()=>String(text??'').split(/\r?\n/).filter(l=>l.trim()).map(l=>JSON.parse(l)));
}
/** 条目文本：本次提交给的优先，其次读盘 —— 重建必须看**提交之后**的池。 */
function entryText(root,changes){
  const own=changes?.['库/②模糊/条目.jsonl'];
  if(own!==undefined)return own===null?'':Buffer.isBuffer(own)?own.toString('utf8'):String(own);
  return readBytes(inside(root,'库/②模糊/条目.jsonl'))?.toString('utf8')??'';
}
function resolveView(root,{key,paths,changes,view,allowViewless=false,viewlessReason=null,now=Date.now()}){
  const rawReconstruction=Object.hasOwn(changes??{},REPRESENTATIONS)?String(changes[REPRESENTATIONS]):readBytes(inside(root,REPRESENTATIONS))?.toString('utf8');
  const reconstruction=rawReconstruction?validateRepresentations(JSON.parse(rawReconstruction)):null;
  if(reconstruction&&reconstruction.libraryId!==config(root)?.libraryId)throw Error('reconstruction library mismatch');
  if(view!==undefined&&view!=='auto'){
    if(view===null){
      if(!allowViewless)throw Object.assign(Error('VIEW_REBUILD_REQUIRED: 这一代没有视图；若确实要发布无视图代，显式传 allowViewless 并写明 viewlessReason'),{code:'VIEW_REBUILD_REQUIRED'});
      if(typeof viewlessReason!=='string'||!viewlessReason.trim())throw Error('viewless commit requires a reason');
      return {view:null,meta:{mode:'none',reason:viewlessReason.trim()}};
    }
    if(Object.hasOwn(changes??{},REPRESENTATIONS))throw Error('representation changes require an automatic view');
    validateView(view);
    return {view,meta:{mode:'explicit'}};
  }
  const touched=[...new Set(paths??[])].filter(p=>VIEW_SOURCES.has(p));
  let traits;
  if(Object.hasOwn(changes??{},REFLECTIONS)&&isOwnerLibrary(config(root))){
    traits=activeTraits(JSON.parse(changes[REFLECTIONS]));
    if(json(traits)!==json(storedTraits(root)))touched.push(REFLECTIONS);
  }
  const seed=parseInt(hash(String(key)).slice(0,8),16);
  if(touched.length){
    const entries=entriesOf(entryText(root,changes));
    traits??=storedTraits(root);
    if(!entries.length&&!reconstruction&&!traits.length&&!touched.includes(REFLECTIONS))return {view:null,meta:{mode:'none',reason:'rebuild-empty-pool',sources:touched}};
    const identity=config(root);
    const built=viewData(()=>composeView({entries,now,seed,countPicks:false,granularity:reconstruction,libraryId:identity?.libraryId,traits,...groupProjection(root,identity,entries),ownerLibrary:isOwnerLibrary(identity)}));
    return {view:built.view,shards:built.shards,meta:{mode:'rebuild',reason:reconstruction?'reconstruction-view':'view-source-changed',sources:touched}};
  }
  const cur=currentBundle(root);
  if(cur?.bundle?.view){
    const inherited=structuredClone(cur.bundle.view);
    viewData(()=>validateView(inherited));
    return {view:inherited,meta:{mode:'inherit',parent:cur.id}};
  }
  if(cur)return {view:null,meta:{mode:'none',reason:'parent-viewless',parent:cur.id}};
  // 第一次发布：盘上已经有条目（旧库升级）就顺手建一代；空库才允许无视图。
  const entries=entriesOf(entryText(root,changes));
  traits??=storedTraits(root);
  if(!entries.length&&!traits.length)return {view:null,meta:{mode:'none',reason:'initial-empty'}};
  const identity=config(root);
  const built=viewData(()=>composeView({entries,now,seed,countPicks:false,granularity:reconstruction,libraryId:identity?.libraryId,traits,...groupProjection(root,identity,entries),ownerLibrary:isOwnerLibrary(identity)}));
  return {view:built.view,shards:built.shards,meta:{mode:'rebuild',reason:'initial-from-entries'}};
}
/**
 * 旧代码留下的 PREPARED 计划可能没有视图。补视图属于发布元数据，不是业务效果：
 * 业务字节仍按计划执行，只是这一代不该因为「写计划那一刻还没有 view 这个字段」
 * 就丢掉跨日重算。迁移结果必须先冻结回 PREPARED，再允许执行/发布；
 * IO 失败留待下一轮，坏数据可审计拒绝，不再吞成无视图的成功。
 */
function hydrateView(root,plan,file,fault){
  if(plan.kind==='film-delta')return plan;
  // validatePrepared 已经确认三态一致；null + none/reason 也是完整契约。
  if(plan.viewMeta)return plan;
  const changes=Object.fromEntries(plan.changes
    .map(c=>[c.path,c.after===null?null:Buffer.from(c.after,'base64').toString('utf8')]));
  let resolved;
  if(plan.view){resolved={view:plan.view,meta:{mode:'explicit'}};}
  else{
    // 选择时钟来自已落盘计划，不能因恢复日期改变而换另一份选择。
    const now=typeof plan.at==='number'?plan.at:Date.parse(plan.at);
    if(!Number.isFinite(now))throw mark(Error('invalid prepared plan: view time anchor'),FAULT_INVALID);
    resolved=resolveView(root,{key:plan.key??plan.id,paths:Object.keys(changes),changes,now});
  }
  const migrated={...plan,view:resolved.view,viewMeta:resolved.meta};
  viewData(()=>validatePrepared(migrated));
  if(resolved.shards)writeShards(root,resolved.shards);
  assertShardsReady(root,migrated.view?.shards);
  hit(fault,'before-view-migration');
  atomic(file,json(migrated));
  hit(fault,'after-view-migration');
  return migrated;
}
function publish(root, plan, fault){
  // `view` carries the selected entries with absolute anchors so the served text can
  // be re-derived at read time instead of replaying the publisher's "today".
  let bundle;
  try{bundle=validateBundle({schema:1,commitId:plan.id,files:plan.context,rules:plan.rules,view:plan.view??null,viewMeta:plan.viewMeta??null});}
  catch(e){throw mark(e,FAULT_INVALID);}
  const b=json(bundle), id=hash(b), dest=path.join(runtimeDir(root),'published',id+'.json');
  try{if(!fs.existsSync(dest))atomic(dest,b);}
  catch(e){throw mark(e,FAULT_IO);}
  hit(fault,'before-publish');
  try{atomic(path.join(runtimeDir(root),'current.json'),json({schema:1,id}));}
  catch(e){throw mark(e,FAULT_IO);}
  hit(fault,'after-publish');
}
function apply(root,plan,receiptFile,fault){
  // 结构校验在**任何业务字节之前**：计划 + 视图骨架 + 发布 bundle 一起过。
  // 上一版这里只验字节，坏的 context 要等到 publish 才炸 —— 那时业务文件已经写下去了。
  try{validatePrepared(plan);}
  catch(e){throw mark(e,FAULT_INVALID);}
  if(plan.id!==path.basename(receiptFile,'.json'))throw Object.assign(Error('invalid prepared plan: receipt mismatch'),{kind:FAULT_INVALID});
  if(plan.kind==='film-delta'){
    applyFilm(root,plan,fault);
    return finishCommit(root,plan,receiptFile,fault);
  }
  // 发布依赖的齐备性也在业务字节之前。分片提前落过盘，缺不缺、坏不坏当场就能问清楚；
  // 等到 DONE 之后才在 locateEntry 里发现，等于发布了一个读不回来的版本（N3）。
  assertShardsReady(root,plan.view?.shards);
  // Check every target before applying ANY remaining effect; never overwrite edits.
  for(const c of plan.changes){
    if(!c||typeof c!=='object'||!writable(c.path) || digest(c.after===null?null:Buffer.from(c.after,'base64'))!==c.afterHash || (c.after===null&&!/^_状态\/关系\.json\.bak-/.test(c.path)))throw Object.assign(Error('invalid prepared bytes'),{kind:FAULT_INVALID});
    const current=digest(readBytes(inside(root,c.path)));
    if(current!==c.beforeHash && current!==c.afterHash)throw Object.assign(Error('CONFLICT: '+c.path),{kind:FAULT_CONFLICT,code:'CONFLICT'});
  }
  for(let i=0;i<plan.changes.length;i++){
    const c=plan.changes[i],target=inside(root,c.path);
    hit(fault,'before-write-'+i);
    const actual=digest(readBytes(target));
    if(actual!==c.beforeHash&&actual!==c.afterHash)throw Object.assign(Error('CONFLICT: '+c.path),{kind:FAULT_CONFLICT,code:'CONFLICT'});
    if(actual!==c.afterHash){
      try{if(c.after===null)fs.unlinkSync(target);else atomic(target,Buffer.from(c.after,'base64'));}
      catch(e){throw mark(e,FAULT_IO);}
    }
    hit(fault,'after-write-'+i);
  }
  publish(root,plan,fault);
  return finishCommit(root,plan,receiptFile,fault);
}
function finishCommit(root,plan,receiptFile,fault){
  hit(fault,'before-done');
  try{atomic(receiptFile,json({...plan,status:'DONE'}));}
  catch(e){throw mark(e,FAULT_IO);}
  // DONE 落盘的那一刻，这件事就已经是事实。它**之后**的任何错误 —— 钩子、瘦收据 ——
  // 都不能把它改回「失败」：上一版正是这里让收据被覆盖成 REJECTED，
  // 于是一次已经完成的提交，在账上变成了被拒绝的提交（而且没人再会去续作它）。
  const warnings=[];
  try{hit(fault,'after-done');}
  catch(e){warnings.push({at:'after-done',error:e?.message??String(e)});}
  // 收据是完成状态的可搬运副本，正本已经写进 journal。补不上不是失败。
  try{recordOp(root,{...plan,status:'DONE'},{replace:true});}
  catch(e){warnings.push({at:'receipt',error:e?.message??String(e)});}
  if(warnings.length){
    // 警告落回收据里：事后查得到，状态不改。
    try{atomic(receiptFile,json({...plan,status:'DONE',postDoneWarnings:warnings}));}
    catch{}
  }
  return plan.id;
}
// Only a process-local hint for already parsed terminal records. The directory
// and every file's identity/change stamp are still checked on every recovery.
// No persisted index can hide a PREPARED transaction after a crash or upgrade.
const terminalJournals=new Map();
const journalStamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.birthtimeNs].join(':');
const terminalPlan=p=>p?.status==='DONE'||p?.status==='REJECTED';
function journalCache(dir,names){
  let cache=terminalJournals.get(dir);
  if(!cache){cache=new Map();terminalJournals.set(dir,cache);}
  const present=new Set(names);
  for(const name of cache.keys())if(!present.has(name))cache.delete(name);
  return cache;
}
/**
 * Warm the recovery hints without holding the library mutex or blocking the
 * host on its entire journal. Each file is fully parsed; changed/unfinished
 * files remain recovery's responsibility. A concurrent writer cannot bless
 * old bytes with the replacement file's stamp.
 */
export async function warmRecoveryCache(root,{signal}={}){
  signal?.throwIfAborted();
  const dir=journal(root);let names;
  try{names=(await fs.promises.readdir(dir)).filter(n=>n.endsWith('.json'));}
  catch(error){if(error.code==='ENOENT'){terminalJournals.delete(dir);return {files:0,verified:0,cached:0};}throw error;}
  const cache=journalCache(dir,names),result={files:names.length,verified:0,cached:0};
  for(const name of names){
    signal?.throwIfAborted();
    const file=path.join(dir,name);
    try{
      const before=journalStamp(await fs.promises.stat(file,{bigint:true}));
      if(cache.get(name)===before){result.cached++;continue;}
      cache.delete(name);
      const plan=JSON.parse(await fs.promises.readFile(file,'utf8'));
      const after=journalStamp(await fs.promises.stat(file,{bigint:true}));
      signal?.throwIfAborted();
      if(before===after&&terminalPlan(plan)){cache.set(name,after);result.verified++;}
    }catch(error){if(error.code!=='ENOENT')throw error;cache.delete(name);}
    // Also yield after JSON.parse, not merely before the asynchronous read.
    await new Promise(resolve=>setImmediate(resolve));
  }
  signal?.throwIfAborted();
  return result;
}
function preparedPlans(root){
  const dir=journal(root);
  if(!fs.existsSync(dir)){terminalJournals.delete(dir);return [];}
  const names=fs.readdirSync(dir).filter(n=>n.endsWith('.json'));
  const cache=journalCache(dir,names),pending=[];
  for(const name of names){
    const file=path.join(dir,name),before=journalStamp(fs.statSync(file,{bigint:true}));
    if(cache.get(name)===before)continue;
    cache.delete(name);
    const plan=readJson(file),after=journalStamp(fs.statSync(file,{bigint:true}));
    if(before!==after)throw Object.assign(Error('journal changed during recovery: '+name),{code:'JOURNAL_CHANGED'});
    if(terminalPlan(plan))cache.set(name,after);
    else if(plan?.status==='PREPARED')pending.push({file,plan});
  }
  return pending;
}
/**
 * 重放未完成的计划。
 *
 * M1-R 的病灶：上一版这里只验 `plan.view`，而 `apply` 先写业务、`publish` 才验 bundle。
 * 于是「view 合法、context 缺文件」的旧计划会把业务文件写下去，再在 publish 报错；
 * 收据永远是 PREPARED，下一次 recover 撞同一个错误 —— 后面所有提交都被它堵死。
 *
 * N1 的病灶：上一版把 `validatePrepared` 和整个 `apply` 包进同一个 catch，
 * 于是**执行期的临时 I/O 失败**也被写成 REJECTED。一次 EBUSY、一次 ENOSPC，
 * 就能让一份完全合法的计划永远不再被选中；更糟的是 DONE 已经落盘之后
 * 尾部抛错，也会把 DONE 覆盖成 REJECTED。
 *
 * 现在分两段，各按各的语义收口：
 *   第一段只跑结构预检（不碰盘面）。错了就是错了，可追溯地拒绝，写清盘面。
 *   第二段执行。人工冲突同样拒绝；**io 失败保留 PREPARED**，报进 `retry`。
 *
 * 为什么 io 失败不能就地重试：同一轮里再试一次，只是把同一份故障写成两份日志。
 * 重试属于下一轮（下一次 recover / 调度），这一轮的责任是**说清楚**。
 *
 * 为什么不能继续用 PREPARED 当队列闸门：`commit` 会在开新计划之前读出
 * `retry`，发现没恢复完就报 `PENDING_RECOVERY`。那是可见的阻塞，
 * 而不是把可恢复的失败伪装成永久拒绝、让队列"看起来通了"。
 *
 * @param {{fault?:Function, rejected?:Array, retry?:Array}} [opts]
 * @returns {string[]} 本轮真正完成的事务 id
 */
export function recover(root, {fault, rejected, retry}={}){
  return withLibraryLock(root,()=>{
    const pending=preparedPlans(root);
    if(pending.length>1)throw Error('multiple PREPARED commits require inspection');
    const out=[];
    for(const {file,plan} of pending){
      // 第一段：结构预检。它只读计划本身，不碰盘面 —— 失败了重放一万次还是错。
      try{
        validatePrepared(plan);
        if(plan.id!==path.basename(file,'.json'))throw Error('invalid prepared plan: receipt mismatch');
      }
      catch(e){rejectPlan(root,file,plan,mark(e,FAULT_INVALID),{rejected,retry});continue;}
      // 第二段：先持久迁移旧视图契约，再执行；两段的 IO 都保留 PREPARED。
      try{out.push(apply(root,hydrateView(root,plan,file,fault),file,fault));}
      catch(e){
        const kind=faultOf(e,FAULT_IO);
        if(kind===FAULT_IO){
          // 计划本身是好的。保留 PREPARED 让它还能续作 —— 上一版正是在这里
          // 把它写成 REJECTED，于是「还没做完」变成了「做不了」。
          if(retry)retry.push({id:plan.id,kind,reason:e?.message??String(e)});
          continue;
        }
        rejectPlan(root,file,plan,mark(e,kind),{rejected,retry});
      }
    }
    return out;
  });
}
export function commit(root,{key,changes,expected={},fault,view='auto',shards=null,allowViewless=false,viewlessReason=null}){
  return withLibraryLock(root,()=>{
    // 恢复没做完就是没做完。这里把原因报出来，而不是再开第二份 PREPARED ——
    // 两份 PREPARED 会在下一次 recover 撞上「需要人工检查」，那才是真的堵死。
    const retry=[];
    recover(root,{retry});
    if(retry.length)throw Object.assign(Error('PENDING_RECOVERY: '+(retry[0].id??'unfinished commit')+' failed with '+(retry[0].reason??'unknown error')),{code:'PENDING_RECOVERY',pending:retry});
    if(typeof key!=='string' || !key)throw Error('commit requires stable key');
    const id=hash(key),file=path.join(journal(root),id+'.json');
    const inputHash=hash(json(Object.entries(changes).sort(([a],[b])=>a.localeCompare(b)).map(([p,b])=>[p,digest(b===null?null:Buffer.from(b))])));
    // All three completion checks share one lookup. Invalid existing evidence must
    // stop the operation, never silently turn an old operation into a new replay.
    const prior=lookupEffect(root,key);
    if(prior){
      if(prior.inputHash!==inputHash)throw Error('effect key reused for different content');
      return prior.id;
    }
    for(const [p,h] of Object.entries(expected))if(digest(readBytes(inside(root,p)))!==h)throw Object.assign(Error('STALE: '+p),{code:'STALE'});
    const paths=Object.keys(changes);
    if(paths.some(filmPath)){
      const other=paths.filter(p=>!filmPath(p));
      if(other.every(p=>writable(p)&&changes[p]!==null&&digest(readBytes(inside(root,p)))===hash(Buffer.from(changes[p])))){
        const unchanged=other.map(p=>[p,hash(Buffer.from(changes[p]))]);
        const film=Object.fromEntries(paths.filter(filmPath).map(p=>[p,changes[p]]));
        const plan=filmPlan(root,{schema:1,id,key,inputHash,status:'PREPARED',at:new Date().toISOString(),unchanged},film);
        atomic(file,json(plan));hit(fault,'prepared');
        return apply(root,plan,file,fault);
      }
    }
    // 视图契约在**任何业务字节之前**定下来：降级不能等发布之后才发现。
    const resolved=resolveView(root,{key,paths:Object.keys(changes),changes,view,allowViewless,viewlessReason});
    const list=Object.entries(changes).map(([p,value])=>{
      if(!writable(p))throw Error('write outside allowed domain: '+p);
      if(value===null&&!/^_状态\/关系\.json\.bak-/.test(p))throw Error('only disposable relation backups can be deleted');
      const b=value===null?null:Buffer.isBuffer(value)?value:Buffer.from(value);
      return {path:p,beforeHash:digest(readBytes(inside(root,p))),afterHash:digest(b),after:b===null?null:b.toString('base64')};
    }).filter(c=>c.beforeHash!==c.afterHash);
    const context=Object.fromEntries(CONTEXT_FILES.map(p=>[p,Object.hasOwn(changes,p)?Buffer.from(changes[p]).toString('utf8'):(readBytes(inside(root,p))?.toString('utf8')??'')]));
    // Old readers cannot interpret schema 3. Their frozen fallback is an
    // explicitly labelled, approved expression snapshot, never the live hot file.
    if(resolved.view?.schema===3)context['库/②模糊/②模糊.md']='[B3兼容快照：读取端需支持view schema 3才能按时钟重新选档。]\n'+textOfPlan(renderPlan(resolved.view,Date.now()));
    const rfile='_状态/运行时/reflections.json';
    const registry=Object.hasOwn(changes,rfile)?JSON.parse(Buffer.from(changes[rfile]).toString('utf8')):readJson(inside(root,rfile),{patterns:{}});
    const rules=Object.values(registry.patterns).filter(p=>['trial','active'].includes(p.status)).map(p=>({key:p.key,version:p.version,status:p.status}));
    const plan={schema:1,id,key,inputHash,status:'PREPARED',at:new Date().toISOString(),changes:list,context,rules,view:resolved.view,viewMeta:resolved.meta};
    // 分片先落盘：纯内容、按 setId 幂等，崩在中间只会留下不被任何 bundle 引用的片。
    // 目录必须和 view 里那份是同一套 —— 否则读取端会拿着 A 代的 setId 去读 B 代的片。
    // 重建出来的视图自带一套新片；batch 路径的片由调用方给。
    const shardSet=resolved.shards??shards;
    if(shardSet){
      if(plan.view?.shards && plan.view.shards.setId!==shardSet.meta?.setId)throw Error('shard set does not match view');
      writeShards(root,shardSet);
    }
    // 写 PREPARED 之前把计划 + 视图 + 发布 bundle 一起验掉：坏计划不该产生任何业务副作用，
    // 也不该在日志里留一份永远重放不动的计划（M1-R）。
    validatePrepared(plan);
    // 发布依赖同样前置：目录说有、盘上没有，就不能留下这份 PREPARED（N3）。
    // 这里先验，缺片/坏片在**任何日志和业务字节之前**就报出去。
    assertShardsReady(root,plan.view?.shards);
    atomic(file,json(plan));hit(fault,'prepared');
    return apply(root,plan,file,fault);
  });
}
// The served text is re-derived from this bundle's own `view` and the reader's clock.
// Nothing is read from the live library, so the publisher's "today" cannot leak into a
// later conversation; an older bundle without a view keeps its frozen text byte for byte.
export function published(root,{now=Date.now(),topic='',budgetChars}={}){
  const pointer=readJson(path.join(runtimeDir(root),'current.json'),null);
  if(!pointer)return null;
  if(!/^[a-f0-9]{64}$/.test(pointer.id))throw Error('bad published pointer');
  const raw=fs.readFileSync(path.join(runtimeDir(root),'published',pointer.id+'.json'));
  if(hash(raw)!==pointer.id)throw Error('published bundle hash mismatch');
  const bundle=JSON.parse(raw);
  if(bundle.view&&[1,2,3].includes(bundle.view.schema)){
    try{
      const opts={topic};
      if(Number.isInteger(budgetChars)&&budgetChars>0)opts.budgetChars=budgetChars;
      const plan=renderPlan(bundle.view,now,opts);
      bundle.files['库/②模糊/②模糊.md']=textOfPlan(plan);
      // 渲染诊断给宿主日志：预算裁掉几条、覆盖簇是否触顶，都在这里看得到。
      bundle.viewRender=plan.diagnostics;
      delete bundle.viewError;
    }
    // A damaged anchor must not break the opening: keep the frozen text and expose the
    // error so the host can log it instead of serving silently wrong wording.
    catch(error){bundle.viewError=error.message;}
  }
  const relationText=bundle.files?.['_状态/关系.json'];
  try{
    const projection=projectRelation(JSON.parse(relationText),{sourceRef:{bundleId:pointer.id,commitId:bundle.commitId}});
    if(projection.meta.mode==='none')throw Error('published relationship state not supplied; full source required');
    bundle.relationProjection=projection.meta;
    // Preserve ordinary small source bytes; excess formatting is bounded only in this read view.
    if(projection.meta.mode==='bounded'||relationText.length>RELATION_CHARS)bundle.files['_状态/关系.json']=projection.text;
  }catch(error){
    bundle.relationViewError=String(error.message).slice(0,400);
    bundle.relationProjection={mode:'unavailable',reason:bundle.relationViewError,sourceRef:{bundleId:pointer.id,commitId:bundle.commitId}};
    // Legacy small text remains readable, explicitly unverified. Oversized failure never leaks an unbounded fallback.
    if(typeof relationText!=='string'||relationText.length>RELATION_CHARS||relationText.trim()==='null')bundle.files['_状态/关系.json']=JSON.stringify({_projection:bundle.relationProjection,state:null,notice:'Relationship projection unavailable; do not infer a state or write this view back.'})+'\n';
  }
  return bundle;
}

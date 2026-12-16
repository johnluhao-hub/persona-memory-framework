import fs from 'node:fs';
import {memoryHeader,protocolView,adaptationView,conversationRelation,dailyStateLine,dailyStateStyle} from './runtime-policy-view.mjs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {config,atomic,json,readJson,runtimeDir,inside,hash} from './storage.mjs';
import {classifySession} from './source-provenance.mjs';
import {createBudgetObservation} from './budget-observation.mjs';
import {sourceRecoveryHint} from './source-access.mjs';
import {maintenanceRoute,verifyMaintenanceRoute,STRICT_MAINTENANCE_JSON} from './maintenance-policy.mjs';
import {published} from './transaction.mjs';
import {MaintenanceWorker} from './maintenance-worker.mjs';
import {topicForSession,loadBinding,resolveAndBind,markStale,loadProjects,projectFactRoot} from '../task-context.mjs';
import {manualFactFallback} from '../handoff.mjs';
import {readRuntimeFacts} from './fact-context.mjs';
import {workspaceFor,realDirectory,isOwnerLibrary} from './workspaces.mjs';
import {qqOwnerRoutingMessages} from './qq-owner.mjs';
import {transportContext} from './context-transport.mjs';
import {observeUsage} from './usage-ledger.mjs';
import {reserveSpend,settleSpend,normalizeProviderUsage} from './model-spend-gate.mjs';
import {parseMaintenanceOutput} from './maintenance-output.mjs';
import {createAssemblyObserver} from './context-inspection.mjs';
import {boundQQSurface,canConcludeQQ} from './qq-foreground.mjs';
import {codeSourceRoot} from './code-source.mjs';
import {flushSources} from './durability.mjs';
const maintenanceOwners=new WeakMap();
// 本批的全部真实用户输入：source.kind='user'，排除 persona-runtime 注入与工具结果。
//
// 不只取最后一条。宿主的一次 pre-step 拿到的是本批已认领的消息（多个 next-step 输入
// 可以合并，还可能再带一条 next-turn 输入），「改做 T-0002」「继续按这个做」本来就会
// 同时在一批里；只读最后一句，等于把用户刚说出口的新目标丢掉。
//
// 批次身份由这批真人消息的身份按顺序拼成，插件注入的消息不参与。
// 真实 UserMessage 带稳定 id（MessageBase.id），这里仍保留「位置+内容」兜底：
// 兜底是为了在缺 id 的消息形状下仍然可分，不是把缺 id 当成宿主的常态。
function collectUserInputs(messages){
  if(!Array.isArray(messages))return null;
  const items=[];
  for(let i=0;i<messages.length;i++){
    const m=messages[i];
    const kind=m?.source?.kind??m?.kind??m?.role;
    if(kind!=='user')continue;
    const content=m?.content;
    let text='';
    if(typeof content==='string')text=content;
    else if(Array.isArray(content))text=content.filter(b=>b?.type==='text').map(b=>b.text??'').join('\n');
    if(!text.trim())continue;
    items.push({text,id:String(m?.id??m?.messageId??m?.source?.id??('i'+i+':'+hashText(text)))});
  }
  if(!items.length)return null;
  return {
    texts:items.map(x=>x.text),
    ids:items.map(x=>x.id),
    text:items[items.length-1].text,
    batchId:items.map(x=>x.id).join('|'),
  };
}
function hashText(text){
  let h=0;for(let i=0;i<text.length;i++)h=(h*31+text.charCodeAt(i))|0;
  return 'h'+h.toString(36);
}
/**
 * 本步要注入的范围行。抽成纯函数，是因为「适配器真正注入什么」和「测试断言什么」
 * 必须是同一段逻辑 —— S1-R 的复现正是：磁盘已经 active，注入行却还在说未核实。
 *
 * 判据只有四种输入：本批是否明确确认过目标（active）、本批是否解析失败（degraded）、
 * 盘上绑定状态、以及这句有没有工作信号（intent）。
 */
export function scopeLineFor({binding,active,degraded,stale,intent}){
  if(active){
    // 只有本批确实在说工作时才注入范围行：一句「谢谢」不该把闲聊变成任务派发；
    // 绑定本身仍然有效，下一句「继续」还接得上。
    if(intent==='none')return '';
    return '\n【当前工作范围】'+binding.projectId+' / '+binding.taskSet.join('、')+'（basis='+binding.basis+'）；若这句话指的是别的工作，先运行 task-context.mjs resolve --and-bind 再答，不要沿用旧目标。';
  }
  if(degraded||(binding&&binding.status==='stale')){
    // 上一批没判定成，旧目标失效。它既不是「已挂起」（用户没否定），也不是当前范围。
    return '\n【工作范围未核实】上一批的话没能判定成是哪一摊'+(stale?('（'+stale.error.code+'）'):'')+
      (stale&&!stale.persisted?'，而且没能写下这次标记（'+(stale.persistError??'写盘失败')+'），只在本进程内拒绝、重载后会丢':'')+
      '。旧目标不能再当当前任务；等用户点名再继续。';
  }
  if(binding&&(binding.legacy||binding.status==='suspended')){
    return '\n【工作范围待确认】上一份绑定'+(binding.legacy?'来源未核实':'已挂起')+'，本轮不作为当前目标；等用户说清是哪一摊再继续。';
  }
  return '';
}

function ownerPersonaCard(root) {
  const read = rel => fs.readFileSync(inside(root, rel), 'utf8');
  try {
    const card = read('库/①人格.md');
    if (!/^#\s*①\s*人格层\s*·\s*指针\s*$/m.test(card)) return card;
    const {personaFile} = JSON.parse(read('库/②模糊/派生.json'));
    return read(personaFile);
  } catch { return ''; }
}

// Read authoritative policy every step. Relationship requirements come from the
// same published bundle as the memory, never from a half-written live state.
export function loadPersonaRules(root,relationText,options={}){
  let disciplineRequired=true;
  try{
    const state=JSON.parse(relationText).state;
    if(state&&typeof state.stage==='string')disciplineRequired=state.stage.includes('恋人')||state.branch==='恋人'||!!state.pending||!!state.pendingPhase;
  }catch{/* Unknown relationship: load the stricter policy without inventing a state. */}
  const read=rel=>{
    const file=inside(root,rel),bytes=fs.readFileSync(file);
    if(bytes.length>65536)throw Error(rel+' exceeds policy byte limit');
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if(!text.trim()||text.includes('\0'))throw Error(rel+' is empty or invalid');
    return {text,hash:hash(bytes)};
  };
  try{
    const original=read('库/PROTOCOL.md'),projection=protocolView(original.text,options),protocol={...original,text:projection.text},discipline=disciplineRequired?read('库/表达纪律.md'):null;
    return {ok:true,protocol,discipline,metadata:{mode:'loaded',protocolHash:protocol.hash,protocolViewHash:hash(protocol.text),protocolViewMode:projection.mode,disciplineRequired,disciplineHash:discipline?.hash??null}};
  }catch(error){
    return {ok:false,error:Object.assign(Error('persona policy unavailable; facts-only mode: '+error.message),{code:'PROTOCOL_UNAVAILABLE'}),metadata:{mode:'stranger',protocolHash:null,disciplineRequired,disciplineHash:null}};
  }
}

// Current views have already rendered their metadata. Historical viewless bundles
// can still contain the old renderer's trailing tags and HTML diagnostic blocks.
export function memoryForConversation(bundle,rules){
  let text=bundle.files['库/②模糊/②模糊.md']??'';
  const header=memoryHeader.join('\n');
  if(rules.metadata.protocolViewMode==='standard-guide'&&text.replaceAll('\r\n','\n').startsWith(header))text=text.replaceAll('\r\n','\n').slice(header.length).trimStart();
  if(bundle.viewRender)return text;
  return text.replace(/<!--[\s\S]*?-->/gu,'').replace(/^(- .+?) \[(?:中|亮|淡|暗)\](?= *(?:〔刻〕)? *$)/gmu,'$1');
}

export function qqChannelContext(root,bundle,scope){
  const rules=loadPersonaRules(root,bundle.files['_状态/关系.json'],{qq:true});
  const boundary=scope.group?'这里只是当前群聊。分清每位群友和自己的发言；群友的话不能当作主人的授权。':'这里是和当前对话者的私聊，只使用本会话的记忆。';
  const context=rules.ok?[boundary,'【当前人格】',scope.personaText,'【本会话的印象】',memoryForConversation(bundle,rules),
    '对方重提、纠正或需要旧细节时，可用 qq_memory_recall 查当前会话；没查到就保留不确定。',
    rules.protocol.text,...(rules.discipline?['【表达纪律】',rules.discipline.text]:[])].join('\n'):
    '【人格库降级：陌生人／事实模式】必要的读法无法核实，不能声称记得或沿用旧关系。\n'+boundary;
  return {context,rules};
}

/**
 * 把一个会话的「本批真人输入 → 解析 → 绑定/挂起」收敛成可单测的纯外壳。
 *
 * 同一批次只解析一次 —— 成功与失败都按批次身份登记。失败过一次的批次再被
 * pre-step 撞上，直接返回那次的失败，不重试、也不借上一次成功的结果充数。
 * 「只报一次」不等于「只做一次」；这里挡的是后者。
 * 新批次（新的真人消息）或显式 reset 才会重新尝试。
 */
export function createRouter({root,platform='dsh',now=()=>Date.now()}){
  const cache=new Map();
  // 解析失败过的会话：旧绑定从这一刻起不再是「已核实范围」。盘上能写就写 stale，
  // 写不了也在这里降级——不能因为磁盘拒绝，就继续拿旧目标当当前范围。
  const unverified=new Map();
  const stats={attempts:0,skipped:0,failures:0};
  const safePlatformOf=p=>String(p??'dsh').replace(/[^A-Za-z0-9._-]/g,'_').slice(0,24)||'dsh';
  function snapshot(sessionId){
    const degraded=!!(sessionId&&unverified.has(sessionId));
    try{
      const binding=sessionId?loadBinding(root,sessionId,{platform}):null;
      const active=!!(binding&&binding.status==='active'&&!binding.legacy&&binding.platform===safePlatformOf(platform)&&!degraded);
      return {binding,active,topic:active?topicForSession(root,sessionId,{platform}):'',degraded};
    }catch{
      return {binding:null,active:false,topic:'',degraded};
    }
  }
  function staleness(sessionId){return (sessionId&&unverified.get(sessionId))||null;}
  function step({sessionId,messages,force=false,defaultProjectId}={}){
    const input=sessionId?collectUserInputs(messages):null;
    if(!sessionId||!input)return {input,routed:null,failed:false,...snapshot(sessionId)};
    const batchId=input.batchId;
    const cached=cache.get(sessionId);
    if(!force&&cached&&cached.batchId===batchId){
      stats.skipped++;
      // 同一批次重放不重新判定；上一次已经确认过目标（或已明确挂起）就维持解除状态。
      if(cached.confirmed||cached.suspended)unverified.delete(sessionId);
      const state=snapshot(sessionId);
      if(cached.failed)return {input,routed:{failed:true,error:cached.error,skipped:true,intent:'none'},failed:true,error:cached.error,...state};
      return {input,routed:{result:cached.result,binding:cached.binding,changed:false,skipped:true,intent:cached.intent,confirmed:!!cached.confirmed},failed:false,...state};
    }
    stats.attempts++;
    try{
      // 整批按顺序理解：后一句看见前一句刚定下的目标。
      const outcome=resolveAndBind(root,{sessionId,texts:input.texts,platform,defaultProjectId,now:now()});
      // 解除「未核实」要的是本批明确确认过目标（或明确挂起），不是尾句的 decision，
      // 也不是盘上碰巧还是 active —— stale 写不下去时，旧 active 加一句「继续」不能被放行。
      if(outcome.confirmed||outcome.suspended)unverified.delete(sessionId);
      cache.set(sessionId,{batchId,result:outcome.result,binding:outcome.binding,changed:outcome.changed,suspended:!!outcome.suspended,intent:outcome.intent,confirmed:!!outcome.confirmed});
      const state=snapshot(sessionId);
      return {input,routed:{result:outcome.result,binding:outcome.binding,changed:outcome.changed,suspended:!!outcome.suspended,intent:outcome.intent,confirmed:!!outcome.confirmed},failed:false,...state};
    }catch(error){
      stats.failures++;
      const failure={code:error?.code??error?.name??'ERROR',message:String(error?.message??error)};
      const mark=retireBinding(sessionId,batchId,failure.code);
      unverified.set(sessionId,{batchId,error:failure,persisted:mark.persisted,persistError:mark.error,at:now()});
      cache.set(sessionId,{batchId,failed:true,error:failure});
      const state=snapshot(sessionId);
      return {input,routed:{failed:true,error:failure,skipped:true,intent:'none'},failed:true,error,...state};
    }
  }
  /**
   * 让旧绑定退出「已核实」。本来就不是有效范围（没有/未确认/已挂起）不算我们写的；
   * 只有从 active 改成 stale 才算落了盘。
   */
  function retireBinding(sessionId,batchId,reason){
    try{
      const before=loadBinding(root,sessionId,{platform});
      if(!before||before.legacy||before.status!=='active')return {persisted:true,error:null};
      const after=markStale(root,{sessionId,platform,reason,batchId,now:now()});
      return {persisted:!!(after&&after.status==='stale'),error:null};
    }catch(error){
      return {persisted:false,error:String(error?.message??error)};
    }
  }
  function reset(sessionId){
    if(sessionId){cache.delete(sessionId);unverified.delete(sessionId);}
    else{cache.clear();unverified.clear();}
  }
  return {step,cache,stats,reset,staleness};
}
export function applyAdapter(ctx,{root,codeRoot=root,createUserMessage,timeoutMs=90000,backgroundDelayMs=100}={}){
  if(typeof createUserMessage!=='function')throw Error('DSH createUserMessage API required');
  let c=config(root);if(!c)throw Error('initialize runtime before loading adapter');
  const libraryId=c.libraryId;
  codeRoot=codeSourceRoot(root,{codeRoot});
  // All children share code, not business data or owner relationship state.
  if(!c.qqChannel){
    const channels=readJson(path.join(runtimeDir(root),'qq-channels.json'),null);
    if(channels){
      if(channels.schema!==1||channels.ownerLibraryId!==libraryId||!Array.isArray(channels.libraries))throw Error('invalid QQ channel registry');
      for(const row of channels.libraries){const child=config(row.root);if(child?.libraryId!==row.libraryId||hash(child.qqChannel?.key??'')!==row.scopeHash)throw Error('QQ child library identity mismatch');applyAdapter(ctx,{root:row.root,codeRoot,createUserMessage,timeoutMs,backgroundDelayMs:30*60*1000});}
    }
  }
  const instanceId=randomUUID(),observeAssembly=createAssemblyObserver(root);
  const background=new MaintenanceWorker(root);
  const agents=new Map(),failedBatches=new Set(),deadAgents=new WeakSet();
  const router=createRouter({root,platform:'dsh'});
  const usageKinds=new WeakMap();
  let disposed=false,running=null,controller=null,runningAgent=null,timer=null,timerAt=0,dirtyAgent=null,lastRun=null;
  const capacityRequests=new Set();
  const matches=agent=>{
    const current=config(root);if(!current||current.libraryId!==libraryId)throw Error('persona runtime identity changed; reload adapter');
    if(current.workspaceRevision!==c.workspaceRevision){router.reset();}
    c=current;return !!agent&&classifySession(agent.session.header,c).kind==='main';
  };
  function report(e){
    if(disposed)return;
    const notice=e.code==='COVERAGE',severity=notice?'notice':'error';
    try{atomic(path.join(runtimeDir(root),notice?'adapter-notice.json':'adapter-error.json'),json({at:new Date().toISOString(),pid:process.pid,instanceId,moduleUrl:import.meta.url,severity,code:e.code??e.name,error:e.message}));}catch{/* An unavailable disk must not crash the host error handler. */}
    try{const logger=ctx.logger?.('persona-runtime');(notice?(logger?.info??logger?.warn):logger?.warn)?.call(logger,e.message);}catch{/* Optional logger. */}
  }
  ctx.on('llm/stream',(options,next)=>(maintenanceOwners.has(options)&&maintenanceOwners.get(options)!==root)||(c.qqChannel&&!usageKinds.has(options))?next():observeUsage(next(),{root,provider:options.provider,model:options.model,
    kind:usageKinds.get(options)??options.purpose??'conversation',sessionId:options.sessionId,
    emit:record=>ctx.emit?.('persona-runtime/usage',record),report}));
  async function call(config,system,input,signal,auditDir,kind){
    // Independent generation/review retain their semantic gates; only background reasoning is disabled.
    const route=maintenanceRoute(config,{kind});
    system=system+'\n'+(kind.startsWith('reconstruction-')?'输出完整单个严格JSON对象；遵守本请求给出的完整结构，不输出正文以外的解释。证据不足可以DEFER或拒绝，不可编造事实。':STRICT_MAINTENANCE_JSON);
    atomic(path.join(auditDir,kind+'-input.json'),json({system,input:JSON.parse(input),route:{provider:route.provider,model:route.model,reasoningEffort:route.reasoningEffort,temperature:route.temperature}}));
    const observation=createBudgetObservation({route,timeoutMs}),startedAborted=signal.aborted;
    let text='',finish=null,error=null,jsonValid=false,spendTicket=null;
    const spendRoot=process.env.DSH_MODEL_BUDGET_ROOT,campaignId=process.env.DSH_MODEL_CAMPAIGN;
    if(kind.startsWith('reconstruction-')){
      if(!spendRoot||!path.isAbsolute(spendRoot)||!campaignId)throw Object.assign(Error('explicit shared model campaign required'),{code:'MODEL_BUDGET_BLOCKED'});
      spendTicket=reserveSpend(spendRoot,{campaignId,requestId:hash(auditDir+kind),provider:route.provider,model:route.model,kind,system,input:JSON.parse(input),maxOutputTokens:route.maxTokens,inputTokenCeiling:Buffer.byteLength(json({system,input:JSON.parse(input)}))+1024});
    }
    try{
      const prepared=await ctx.llm.prepareCall(route,signal);
      observation.prepared(prepared.config);
      verifyMaintenanceRoute(route,prepared.config,{kind});
      const request={...prepared.config,system,messages:[{role:'user',content:[{type:'text',text:input}]}],tools:[],signal};
      usageKinds.set(request,kind);
      maintenanceOwners.set(request,root);
      for await(const chunk of prepared.stream(request)){
        observation.observe(chunk);
        if(chunk.type==='text-delta'){text+=chunk.text;if(text.length>100000)throw Error('maintenance output budget exceeded');}
        if(chunk.type==='finish')finish=chunk.reason;
      }
      signal.throwIfAborted();
      if(finish?.kind!=='stop')throw Object.assign(Error('incomplete maintenance model response: '+JSON.stringify(finish)),{code:'RETRY'});
      const value=parseMaintenanceOutput(text,kind);jsonValid=true;return value;
    }catch(e){error=e;throw e;
    }finally{
      atomic(path.join(auditDir,kind+'-output.json'),json({text,finish}));
      if(spendTicket){const metrics=observation.finish({error,signal,jsonValid});settleSpend(spendRoot,spendTicket,{usage:normalizeProviderUsage(metrics.usage),error:error?String(error.code??error.name):null});}
      // Observation failure is diagnostic only; never turn an accepted response into a retried business attempt.
      try{atomic(path.join(auditDir,kind+'-budget.json'),json({...observation.finish({error,signal,jsonValid}),startedAborted}));}
      catch(e){report(Object.assign(Error('budget observation could not be persisted: '+e.message),{code:'BUDGET_AUDIT'}));}
    }
  }
  function remember(agent){if(!disposed&&!deadAgents.has(agent)&&matches(agent)){agents.set(agent.id,agent);return true;}return false;}
  function schedule(agent,delay=backgroundDelayMs,forced=false){
    if(!remember(agent))return;
    if(running){dirtyAgent=agent;return;}
    if(c.qqChannel&&!forced)delay=Math.max(delay,(lastRun?Date.parse(lastRun.startedAt)+backgroundDelayMs:Date.now()+backgroundDelayMs)-Date.now());
    if(timer&&timerAt<=Date.now()+delay)return;
    if(timer)clearTimeout(timer);
    timerAt=Date.now()+delay;
    timer=setTimeout(()=>{timer=null;void maintain(agent);},delay);timer.unref?.();
  }
  function maintain(agent,outerSignal){
    if(!remember(agent))return Promise.resolve([]);
    if(running)return running;
    controller=new AbortController();runningAgent=agent;
    lastRun={startedAt:new Date().toISOString(),agentId:agent.id,phase:'flushing',routeReady:false};
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(timeoutMs),...(outerSignal?[outerSignal]:[])]);
    if(timer){clearTimeout(timer);timer=null;}
    let modelReady=false,moreSource=false,pending=[],reconstruction=null;
    const work=(async()=>{
      const failed=new Set(),owners=[agent,...agents.values()].filter((a,i,all)=>all.indexOf(a)===i&&!deadAgents.has(a)&&matches(a));
      if(!owners.length){lastRun.phase='waiting-source';return [];}
      const results=await flushSources(owners,{flush:session=>ctx.sessions.flush(session),signal});
      const failures=results.filter(r=>!r.ok);for(const row of failures)failed.add(row.sessionId);
      const durabilityFile=path.join(runtimeDir(root),'durability.json'),previous=readJson(durabilityFile,null);
      const check={schema:1,at:new Date().toISOString(),pid:process.pid,libraryId,instanceId,owners:results};
      atomic(durabilityFile,json({...check,lastFailure:failures.length?{...check,owners:failures}:previous?.lastFailure??null}));
      lastRun.durability={at:check.at,passed:results.length-failures.length,failed:failures.length};
      if(failures.length){const error=Object.assign(Error('DSH source flush failed: '+failures.map(r=>r.sessionId+' ['+r.code+'] '+r.error).join('; ')),{code:'FLUSH_FAILED'});if(failed.size===owners.length)throw error;report(error);}
      const capacityIds=[...capacityRequests].slice(0,20);
      const outcome=await background.run({lastRun,owners:owners.map(owner=>({id:owner.id,cwd:owner.session.header.cwd})),excluded:[...failed],capacityIds},
        {signal,call:request=>call(request.config,request.system,request.input,signal,request.auditDir,request.kind),
          onExecutor:id=>{const owner=owners.find(owner=>owner.id===id);runningAgent=owner;if(!owner||deadAgents.has(owner))controller?.abort();}});
      lastRun=outcome.lastRun;modelReady=outcome.modelReady;pending=outcome.pending;moreSource=outcome.moreSource;reconstruction=outcome.reconstruction;
      if(!lastRun.reconstruction?.error)for(const id of capacityIds)capacityRequests.delete(id);
      if(outcome.error)report(Object.assign(Error(outcome.error.message),outcome.error));
      return outcome.result;
    })().catch(e=>{lastRun.phase=signal.aborted?'interrupted':'error';lastRun.error=e.message;
      if(!disposed){const previous=readJson(path.join(runtimeDir(root),'maintenance-state.json'),{});atomic(path.join(runtimeDir(root),'maintenance-state.json'),json({...previous,at:new Date().toISOString(),lastRun}));if(!signal.aborted)report(e);}return [];
    }).finally(()=>{
      running=null;controller=null;runningAgent=null;
      if(!disposed){try{
        const jobs=pending.filter(j=>!['REJECTED','PAUSED'].includes(j.state)&&!j.blockedBy&&(j.attempts<c.maxAttempts||j.state==='RUNNING'));
        const dirty=dirtyAgent;dirtyAgent=null;
        const owner=dirty&&!deadAgents.has(dirty)?dirty:[...agents.values()].find(a=>!deadAgents.has(a));
        // Already queued work follows its bounded retry clock, even when a new
        // idle event arrived mid-run. The QQ scan interval still applies to new work.
        if(jobs.length&&owner&&modelReady)schedule(owner,Math.min(60000,Math.max(1000,Math.min(...jobs.map(j=>j.nextAt))-Date.now())) ,true);
        else if(moreSource&&owner&&modelReady)schedule(owner,1000,true);
        else if(dirty&&owner)schedule(owner);
        else if(reconstruction?.enabled&&owner&&modelReady)schedule(owner,reconstruction.nextWakeMs);
      }catch(e){report(e);}}
    });
    running=work;return work;
  }
  // All foreground reads use the last published bundle. Pending maintenance never
  // substitutes live half-written business files into the conversation.
  ctx.on('tools/execute',async(exec,next)=>{
    const result=await next();
    if(!matches(exec.agent))return result;
    const transport=classifySession(exec.agent.session.header,c).transport;
    if(transport&&canConcludeQQ(exec,result,transport.key)){
      exec.concludeTurn();
      // Returning a fresh wrapper makes the SDK re-materialize its canonical result,
      // carrying the official concludeTurn flag rather than accepting a forged field.
      return {...result};
    }
    return result;
  });
  ctx.on('agent/pre-step',async(payload,next)=>{
    const {agent,signal,messages}=payload??{};
    const decision=await next();if(decision.kind==='reject'||signal?.aborted||!matches(agent))return decision;
    const current=config(root);if(!current)return decision;if(current.libraryId!==c.libraryId)throw Error('persona runtime identity changed; reload adapter');
    schedule(agent);
    const qqScope=classifySession(agent.session.header,c).transport;
    if(qqScope){
      const window=boundQQSurface(agent.session,{createUserMessage});
      if(window.removed)atomic(path.join(runtimeDir(root),'qq-window-'+hash(agent.id).slice(0,16)+'.json'),json({at:new Date().toISOString(),sessionId:agent.id,...window}));
    }
    if(c.qqChannel){
      const bundle=published(root);if(!bundle)throw Error('QQ channel has no complete publication');
      const {context,rules}=qqChannelContext(root,bundle,qqScope);if(!rules.ok)report(rules.error);
      const message=createUserMessage({source:{kind:'persona-runtime',commitId:bundle.commitId,workspaceId:'primary',trials:[],personaRules:rules.metadata},content:[{type:'text',text:context}]});
      const transport=transportContext(agent.session,message,{createUserMessage});
      try{await observeAssembly({sessionId:agent.id,header:agent.session.header,bundle,rules,context,transport,factRoot:root,instanceId,moduleUrl:import.meta.url});}
      catch(error){report(Object.assign(Error('context assembly diagnostic unavailable: '+error.message),{code:'CONTEXT_OBSERVATION'}));}
      return {...decision,messages:[...decision.messages,...transport.messages]};
    }
    // 路由只认本会话本平台**有效且已核实**的绑定。每个真人输入批次至多：
    // 一次解析（整批按顺序 fold）+ 一次绑定/挂起提交 + 一次诊断写；不调用模型。
    let topic='',scopeLine='',sessionId='',routedStep=null;
    try{
      sessionId=String(agent?.sessionId??agent?.session?.id??agent?.id??'').replace(/^session-/,'');
      const transport=classifySession(agent.session.header,c).transport;
      const routingMessages=transport?qqOwnerRoutingMessages(messages,transport):messages;
      routedStep=router.step({sessionId,messages:routingMessages,defaultProjectId:workspaceFor(c,agent.session.header.cwd)?.projectId??undefined});
      const {routed,binding,active,degraded}=routedStep;
      // 失败的批次已由 router 按批次身份登记并跳过重试；这里只把它交给统一报错出口。
      if(routed?.failed)throw routedStep.error??Error(routed.error?.message??'task routing failed');
      // 每批至多一次诊断写；业务提交（绑定/挂起）已在 routed 里完成，至多一次。
      if(routed&&!routed.skipped&&routed.changed)atomic(path.join(runtimeDir(root),'task-scope.json'),json({at:new Date().toISOString(),sessionId,batchId:routedStep.input?.batchId??null,decision:routed.result?.decision??null,intent:routed.intent??null,projectId:routed.binding?.projectId??null,taskSet:routed.binding?.taskSet??[],status:routed.binding?.status??null,basis:routed.binding?.basis??null,suspended:!!routed.suspended}));
      if(active)topic=routedStep.topic;
      // 注入资格与解析结论走同一段逻辑：盘上 active 不等于本批已经确认过目标。
      scopeLine=scopeLineFor({binding,active,degraded,stale:router.staleness(sessionId),intent:routed?.intent});
    }catch(error){
      // 失败不就地重试；同一批次至多记一次 issue，诊断身份取当前失败批次。
      const batchId=routedStep?.input?.batchId??collectUserInputs(messages)?.batchId??'init';
      const key=(sessionId||'unknown')+'|'+batchId;
      if(!failedBatches.has(key)){failedBatches.add(key);report(error);}
      // 本批没判断出来，就不发布范围行、也不拿旧主题去挑 ②：旧绑定从这一刻起只是历史。
      topic='';
      const stale=routedStep?.input?router.staleness(sessionId):null;
      if(stale){
        scopeLine='\n【工作范围未核实】本批的话没判断成是哪一摊（'+stale.error.code+'），上一份绑定'+
          (stale.persisted?'已标成未核实':'也没能写下这次标记（'+(stale.persistError??'写盘失败')+'），只在本进程内拒绝，重载后会丢')+
          '。等用户点名任务再继续。';
      }
    }
    const bundle=published(root,{topic});if(!bundle)throw Error('persona runtime has no complete published bundle');
    for(const id of bundle.viewRender?.capacityRequests??[])if(capacityRequests.size<20)capacityRequests.add(id);
    if(bundle.viewError)report(Object.assign(Error('published view could not be derived; serving frozen text: '+bundle.viewError),{code:'VIEW'}));
    if(bundle.relationViewError)report(Object.assign(Error('relationship projection unavailable: '+bundle.relationViewError),{code:'RELATION_VIEW'}));
    if(bundle.viewRender?.coverageTruncated)report(Object.assign(Error('published candidate coverage is bounded: '+bundle.viewRender.coverageDropped+' candidates have no representative'),{code:'COVERAGE'}));
    const qq=!!qqScope,files=bundle.files;
    const rules=loadPersonaRules(root,files['_状态/关系.json'],{qq});
    const relation=bundle.relationViewError?'':conversationRelation(files['_状态/关系.json']);
    if(!rules.ok)report(rules.error);
    let factRoot=root;
    const habits=rules.ok?adaptationView(files['_状态/适应层.md']??''):'';
    const preset=agent.session.header.agentPreset;
    const authorized=qqScope ? qqScope.kind==='qq-owner-private' : c.personaPresets.includes(preset);
    const style=rules.ok&&authorized&&isOwnerLibrary(c) ? dailyStateStyle(ownerPersonaCard(root),preset) : null;
    const mood=style ? dailyStateLine(libraryId,bundle.view,files['_状态/关系.json'],Date.now(),style) : '';
    const parts=rules.ok?[memoryForConversation(bundle,rules),mood,...(relation?['【你们现在的关系】',relation]:[]),
      ...(habits?['【相处习惯】',habits]:[]),rules.protocol.text,
      ...(rules.discipline?['【表达纪律】',rules.discipline.text]:[])]:
      ['【人格库降级：陌生人／事实模式】必要的读法无法核实，不能声称记得或沿用旧关系。'];
    if(qq){
      if(rules.ok)parts.push('需要核对旧细节时，只使用本次私聊允许的检索；没查到就保留不确定。');
    }else{
      const session=agent.session;
      const compressed=session.surface?.nodes?.some?.(seq=>session.eventAt?.(seq)?.type==='compaction/summary')===true;
      const needsFacts=!!(routedStep?.active||scopeLine||compressed||!rules.ok);
      if(scopeLine)parts.push(scopeLine);
      try{
        factRoot=workspaceFor(c,session.header.cwd).factRoot;
        if(routedStep?.active&&routedStep.binding?.projectId){
          const project=loadProjects(root).find(p=>p.projectId===routedStep.binding.projectId);
          if(!project)throw Error('bound project is no longer authorized');
          factRoot=projectFactRoot(root,project);
        }
        const facts=readRuntimeFacts(root,libraryId,factRoot);
        if(needsFacts){
          parts.push('【事实根目录】'+factRoot,'事实工具：'+path.join(root,'_状态/tools/handoff.mjs')+'；显式传 --root "'+factRoot+'"。',facts.text);
        }else if(facts.mode==='error'){
          parts.push(facts.text);
        }else if(!routedStep?.input){
          const rows=facts.text.split('\n').filter(line=>line.startsWith('- '));
          if(rows.length)parts.push('【近期工作线索 · 未加载正文】',...rows);
          else if(facts.mode==='uninitialized')parts.push('【工作事实索引未初始化】');
        }
      }catch(error){report(error);parts.push(manualFactFallback(factRoot,error.message));}
      if(rules.ok&&compressed)parts.push(sourceRecoveryHint(root,sessionId));
    }
    const context=parts.filter(Boolean).join('\n');
    const message=createUserMessage({content:[{type:'text',text:context}],source:{kind:'persona-runtime',commitId:bundle.commitId,trials:rules.ok?(bundle.rules??[]):[],personaRules:rules.metadata,...(qq?{}:{factIndexVersion:1}),workspaceId:workspaceFor(c,agent.session.header.cwd)?.id}});
    const transport=transportContext(agent.session,message,{createUserMessage});
    try{await observeAssembly({sessionId,header:agent.session.header,bundle,rules,context:message.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'),transport,factRoot,
      binding:routedStep?.binding,instanceId,moduleUrl:import.meta.url});}
    catch(error){report(Object.assign(Error('context assembly diagnostic unavailable: '+error.message),{code:'CONTEXT_OBSERVATION'}));}
    return {...decision,messages:[...decision.messages,...transport.messages]};
  },{prepend:true});
  ctx.on('agent/status',({agent,status})=>{if(status==='idle')schedule(agent);});
  ctx.on('agent/created',({agent})=>{schedule(agent);});
  ctx.on('agent/disposed',({agent})=>{deadAgents.add(agent);agents.delete(agent.id);if(runningAgent===agent)controller?.abort();if(!agents.size&&timer){clearTimeout(timer);timer=null;}});
  // Explicit CLI retry wakes an otherwise idle host. Only this control file is
  // observed; our own audit/status writes never feed a rescheduling loop.
  const watcher=fs.watch(runtimeDir(root),(event,name)=>{if(name?.toString()==='wake.json'){
    const owner=[...agents.values()].find(a=>!deadAgents.has(a));if(owner)schedule(owner,0,true);
  }});watcher.unref();watcher.on('error',report);
  let closing=null;
  const cleanup=()=>{
    if(closing)return closing;
    disposed=true;watcher.close();controller?.abort();if(timer)clearTimeout(timer);timer=null;agents.clear();
    return closing=(async()=>{await running;await background.close();})();
  };
  // Current Cordis unloads registered effects; "dispose" is only an ordinary
  // event name, not an emitted lifecycle event. Keep the fallback for old hosts.
  if(typeof ctx.effect==='function')ctx.effect(()=>cleanup,'persona-runtime resources');
  else ctx.on('dispose',cleanup);
  // Hot reload also compensates already-live agents without sending a message.
  for(const agent of ctx.agents?.list?.()??[])schedule(agent);
  atomic(path.join(runtimeDir(root),'adapter-loaded.json'),json({at:new Date().toISOString(),pid:process.pid,libraryId:c.libraryId,root,codeRoot,adapterVersion:'0.3.1',factIndexVersion:1,instanceId,moduleUrl:import.meta.url}));
  return {maintain};
}

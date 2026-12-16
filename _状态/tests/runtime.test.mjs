import test from 'node:test';
import assert from 'node:assert/strict';
import {buildView,renderView,POOL_MAX,buildShards,shardOf} from '../tools/runtime/view.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {zstdCompressSync} from 'node:zlib';
import {commit,recover,published,locateEntry,locateByTopic,locateShard,hasEffect} from '../tools/runtime/transaction.mjs';
import {withLibraryLock} from '../tools/runtime/lock.mjs';
import {initialize,discover,drain,status,retry,dispatchOrder} from '../tools/runtime/scheduler.mjs';
import {readSource,verifyBatch} from '../tools/runtime/source.mjs';
import {buildRelease} from '../tools/runtime/deployment.mjs';
import {json,hash,readJson,atomic} from '../tools/runtime/storage.mjs';
import {reflect,independent,initialReflections,validateDraft} from '../tools/runtime/domain.mjs';
import {modelInput,DRAFT_SYSTEM,REVIEW_SYSTEM} from '../tools/runtime/prompts.mjs';
import {applyAdapter} from '../tools/runtime/dsh-adapter.mjs';
import {bind,loadBinding,REGISTRY} from '../tools/task-context.mjs';
import {writeIndex,INDEX as SESSION_INDEX,SOURCE as SESSION_MANIFEST} from '../tools/runtime/session-index.mjs';
import {readLastSeen,ingest} from '../tools/film-connect.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const TEMP=fs.mkdtempSync(path.join(os.tmpdir(),'persona-runtime-test-'));
const tools=path.join(ROOT,'_状态/tools');let serial=0;
const sourceCreated=new Map();
const now=Date.now();
function save(f,v){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof v==='string'?v:json(v));}
function fixture(copy=false){
  const root=path.join(TEMP,String(++serial));fs.mkdirSync(root,{recursive:true});
  for(const [p,s] of Object.entries({'库/PROTOCOL.md':'synthetic protocol','库/表达纪律.md':'synthetic discipline','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'old-memory','_状态/适应层.md':'# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n','库/底片/会话清单.jsonl':''}))save(path.join(root,p),s);
  save(path.join(root,'_状态/关系.json'),{_meta:{schema:1,rev:0},state:{affection:20,stage:'熟人',branch:null,pending:null,pendingPhase:null,pendingAttempts:0,pendingClose:null},dynamics:{decay:1,approach:1,revive:1,persistence:1},trail:[],milestones:[]});
  if(copy)fs.cpSync(tools,path.join(root,'_状态/tools'),{recursive:true});
  return root;
}
// 数一份库里还剩几份没人收尾的计划。N1/N4 用它证明「没开第二份」和「没留死计划」。
const preparedCount=root=>{
  const dir=path.join(root,'_状态/运行时/commits');
  if(!fs.existsSync(dir))return 0;
  return fs.readdirSync(dir).filter(n=>n.endsWith('.json'))
    .filter(n=>readJson(path.join(dir,n))?.status==='PREPARED').length;
};
// 手工造一份 PREPARED 旧计划 —— 恢复路径的坏输入得从盘上进去，不能靠 commit 生成。
function legacyPlan(root,{key,changes,context,view=null}){
  const id=hash(key);
  save(path.join(root,'_状态/运行时/commits',id+'.json'),{
    schema:1,id,key,inputHash:'legacy',status:'PREPARED',at:new Date(now).toISOString(),
    changes,context,rules:[],view,
  });
  return id;
}
const CONTEXT={'库/②模糊/②模糊.md':'old-memory','_状态/适应层.md':'# 适应层\n','_状态/关系.json':'{}'};
const cfg=root=>({workspaceRoot:root,personaPresets:['gentle'],sessionsRoot:path.join(root,'sessions')});
const sid=n=>'session-'+String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
async function source(root,id,rows,extra={}){
  const {projectKey}=await import('../tools/film-connect.mjs');
  const file=path.join(root,'sessions',projectKey(root),id,'session.v4.jsonl.zstd');
  const sourceKey=root+'/'+id;if(!sourceCreated.has(sourceKey))sourceCreated.set(sourceKey,Date.now());
  const header={type:'session',version:4,id,createdAt:sourceCreated.get(sourceKey),cwd:root,agentPreset:'gentle',delegationDepth:0,...extra};
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,zstdCompressSync(Buffer.from([header,...rows].map(JSON.stringify).join('\n')+'\n')));return file;
}
function turn(seq=0,content='先查已有工作流再开工'){
  return [{type:'turn/start',seq,time:now,data:{turn:seq/4+1}},
    {type:'user/message',seq:seq+1,time:now+1,data:{source:{kind:'user'},content:[{type:'text',text:content}]}},
    {type:'assistant/message',seq:seq+2,time:now+2,data:{message:{content:[{type:'text',text:'我已经检查已有流程，并复用了交接。'}]}}},
    {type:'turn/end',seq:seq+3,time:now+3,data:{reason:{kind:'completed'}}}];
}
const noOp=()=>({schema:1,review:'技术流程审阅，无需形成共同记忆',events:[],patterns:[],observations:[],relation:{delta:0,why:'没有新的关系事件',citations:[]}});
// Current host responses use schema 3; direct legacy/recovery fixtures retain schema 1.
const liveNoOp=()=>({...noOp(),schema:3});
function reviewedRoutine(input){
  const {seq,quoteRef}=input.citationCatalog.rows[0];
  return {...liveNoOp(),aboutYou:[{key:'source-checking',trait:'习惯核对来源。',incident:'合成核对',polarity:'support',citations:[{seq,quoteRef}]}]};
}
const allow=async()=>({accept:true,reason:'synthetic review'});
const author='dsh-test/aaaaaaaa-1111-4111-8111-111111111111';
const run=root=>drain(root,{generate:async()=>noOp(),review:allow,author});

test('B5 uses reviewed owner evidence, survives rebuilding, and retires after independent counterevidence',async t=>{
  const {runMaintenancePhase}=await import('../tools/runtime/maintenance-flow.mjs');
  const root=fixture();initialize(root,cfg(root));
  const ledger='库/②模糊/条目.jsonl',markdown='库/②模糊/②模糊.md',registry='_状态/运行时/reflections.json';
  const key='plain-tea',trait='你平时喜欢喝清茶。',manual='你散步时喜欢绕到河边。';
  const about=text=>({id:'about-him-fixture-walk',text,block:'about-you'});
  const manualRow=JSON.stringify(about(manual))+'\n';
  commit(root,{key:'fixture-manual',changes:{[ledger]:manualRow}});
  const notes=()=>readJson(path.join(root,registry)).aboutYou[key];
  const show=()=>published(root);
  const sessions=new Map();
  let reviewed=0;
  async function submit(n,incident,polarity,quote,expected){
    const rows=sessions.get(n)??[];
    rows.push(...turn(rows.length,quote));sessions.set(n,rows);
    await source(root,sid(n),rows);assert.equal(discover(root).jobs.length,1);
    await drain(root,{author,generatedDraftSchema:3,
      generate:input=>runMaintenancePhase('generation',{...input,persona:'合成人格'},async({input:data})=>{
        assert.equal(data.ownerProfileAllowed,true);
        const {seq,quoteRef}=data.citationCatalog.rows.find(row=>row.quote===quote);
        return {...liveNoOp(),aboutYou:[{key,trait,incident,polarity,citations:[{seq,quoteRef}]}]};
      }),
      review:input=>runMaintenancePhase('review',{...input,persona:'合成人格'},async({input:data})=>{
        assert.equal(data.draft.aboutYou[0].citations[0].quote,quote);reviewed++;
        return {accept:true,reason:'合成独审核对了本轮原话、归属和印象的正反方向'};
      }),
    });
    assert.equal(status(root).pending.length,0);
    assert.equal(notes().status,expected);
    assert.deepEqual(show().view.about,expected==='active'?[manual,trait]:[manual]);
    const rendered=show().files[markdown];
    assert.match(rendered,/## 关于你（印象 · 不是档案）/);
    assert.equal(rendered.includes(trait),expected==='active');
    assert.ok(!rendered.includes(key));
  }
  await submit(431,'早饭','support','早饭我惯常喝清茶。','candidate');
  await submit(431,'夜班','support','夜班也还是爱喝清茶。','candidate');
  await submit(432,'早饭','support','提起那回早饭，我喝的就是清茶。','candidate');
  assert.equal(independent(notes().support),2);
  await submit(433,'早饭','support','又说起那顿早饭喝的清茶了。','candidate');
  await submit(434,'露营','support','我露营照例带了最喜欢的清茶。','active');
  assert.equal(independent(notes().support),3);
  const duplicate={...about(trait),id:'about-him-fixture-tea'};
  commit(root,{key:'synthetic-view-rebuild',changes:{[ledger]:manualRow+JSON.stringify(duplicate)+'\n'}});
  assert.deepEqual(show().view.about,[manual,trait]);
  commit(root,{key:'synthetic-dedup-check',changes:{[ledger]:manualRow}});
  assert.deepEqual(show().view.about,[manual,trait]);
  await submit(435,'换口味','counter','我换口味好久了，早就不喜欢清茶。','active');
  await submit(436,'换口味','counter','上次说我换了口味，那事是真的。','active');
  await submit(437,'清茶退单','counter','我退了清茶订单，已经不喜欢这个味道。','retired');
  assert.equal(independent(notes().counter),2);
  assert.equal(notes().support.length,5);assert.equal(notes().counter.length,3);
  assert.equal(reviewed,8);
  const before=json(notes());
  assert.equal((await run(root)).length,0);assert.equal(json(notes()),before);
  assert.equal(fs.readFileSync(path.join(root,ledger),'utf8'),manualRow);
  t.diagnostic('3 independent supports: displayed once beside manual entry; 1 independent counter: still shown; 2: retired. All 5 support and 3 counter records retained, no duplicate on replay.');
});

test('B5 excludes a channel library even on a legacy batch without transport metadata',async()=>{
  const {validateVerdict}=await import('../tools/runtime/maintenance-output.mjs');
  const root=fixture(),c=initialize(root,cfg(root)),quote='散步时我总带一杯茶。';
  const row={key:'tea-on-walks',trait:'你散步时喜欢带茶。',polarity:'support',incident:'公园散步',citations:[{seq:1,quote}]};
  const d={...liveNoOp(),aboutYou:[row]},b={messages:[{seq:1,role:'user',text:quote}]};
  assert.doesNotThrow(()=>validateDraft({...b,transport:{kind:'qq-owner-private'}},d));
  assert.throws(()=>validateDraft({...b,transport:{kind:'qq-channel'}},d),/aboutYou must be \[\]/);
  assert.throws(()=>validateDraft(b,{...d,aboutYou:null}),/invalid array at aboutYou/);
  assert.throws(()=>validateDraft(b,{...d,aboutYou:[{...row,trait:'长'.repeat(41)}]}),/aboutYou\[0\].trait/);
  assert.throws(()=>validateDraft(b,{...d,aboutYou:[{...row,citations:[{seq:2,quote}]}]}),/aboutYou\[0\].citations\[0\]/);
  assert.throws(()=>validateDraft(b,d,{reflections:{aboutYou:{[row.key]:{trait:'你散步时喜欢带咖啡。'}}}}),/aboutYou\[0\].trait: reuse/);
  assert.doesNotThrow(()=>validateVerdict({accept:false,reason:'归纳无据',findings:[{path:'aboutYou[0].trait',reason:'原话未支持稳定偏好'}]},{draft:d}));
  save(path.join(root,'_状态/runtime-config.json'),{...c,qqChannel:{key:'group:123'}});
  await source(root,sid(438),turn(0,quote));discover(root);
  let reviews=0;await drain(root,{author,generate:async({snapshot,batch})=>{
    assert.equal(snapshot.ownerLibrary,false);assert.equal(batch.transport,undefined);
    return d;
  },review:async()=>{reviews++;return allow();}});
  assert.equal(reviews,0);assert.match(status(root).pending[0].error,/aboutYou must be \[\]/);
  assert.deepEqual(readJson(path.join(root,'_状态/运行时/reflections.json')).aboutYou,{});
});

test('a pin changed during review invalidates old approval before commit and preserves the raw ledger',async()=>{
  const {admitAnchors}=await import('../tools/runtime/fuzzy-anchors.mjs');
  const {setAnchorTier}=await import('../tools/runtime/reconstruction-jobs.mjs');
  const {emptyRepresentations,semanticHash,REPRESENTATIONS}=await import('../tools/runtime/reconstruction.mjs');
  const root=fixture(),identity=initialize(root,cfg(root)),session=sid(508);
  const anchors={schema:2,event:'我看了钟。',attitude:'',details:['这里有未核实的细节。'],warm:'我看了钟。',keywords:{event:'看钟',attitude:''}};
  const memory={type:'shi',direction:'中',arousal:'中',text:anchors.event+anchors.details[0],anchors,evidence:{hasOutcome:false,confirmed:false,corrected:false}};
  const prior=admitAnchors({id:'clock-pin',...memory,incidentId:hash('时钟'),occurredAt:new Date().toISOString()}, {schema:3,events:[{memory}]}, {accept:true,reason:'synthetic prior admission',anchorChecks:[{eventIndex:0,ok:true}]},{libraryId:identity.libraryId});
  commit(root,{key:'fixture-before-pin',changes:{'库/②模糊/条目.jsonl':JSON.stringify(prior)+'\n',[REPRESENTATIONS]:json(emptyRepresentations(identity.libraryId,{enabled:false}))}});
  await source(root,session,turn());const [job]=discover(root).jobs;
  let generated=0,reviewed=0;
  const opts={author,generate:async({snapshot,batch})=>{
    generated++;
    assert.equal(snapshot.entries[0].text,prior.text);
    if(generated===2){
      assert.equal(snapshot.historyPins[prior.id].text,anchors.keywords.event);
      const input=JSON.parse(modelInput({snapshot,batch,persona:'synthetic'}));
      assert.ok(!input.workingMemory.text.includes(anchors.details[0]));
    }else assert.equal(snapshot.historyPinKey,undefined);
    return noOp();
  },review:async()=>{
    if(++reviewed===1)setAnchorTier(root,prior.id,{sourceHash:semanticHash(prior),tier:'cold',author,reason:'synthetic correction during review'});
    return allow();
  }};
  await drain(root,opts);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).receipts[job],undefined);
  assert.equal(status(root).pending[0].errorCode,'RETRY');
  await drain(root,{...opts,now:()=>Date.now()+120000});
  assert.equal(generated,2);assert.equal(reviewed,2);
  assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[job]);
  const retained=JSON.parse(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim());
  assert.equal(semanticHash(retained),semanticHash(prior));assert.equal(retained.text,prior.text);
});
async function until(fn){const end=Date.now()+20000;while(!fn()){if(Date.now()>end)throw Error('child did not reach boundary');await new Promise(r=>setTimeout(r,20));}}

function filmCli(root,args=[]){
  return spawnSync(process.execPath,[path.join(root,'_状态/tools/film-connect.mjs'),...args],{
    cwd:root,encoding:'utf8',timeout:60000,windowsHide:true,
    env:{...process.env,DSH_SESSIONS_ROOT:path.join(root,'sessions'),PERSONA_SOURCE_WORKSPACE:root},
  });
}
test('D-R · first staged film commit catches up the real index and repeated sources do not append',async()=>{
  const root=fixture(true);initialize(root,cfg(root));const id=sid(101);await source(root,id,turn());
  const first=filmCli(root,['--runtime-key','first-film']);
  assert.equal(first.status,0,first.stderr);assert.match(first.stdout,/本次接入 1 个会话/);
  assert.equal((first.stdout.match(/索引追平：/g)||[]).length,1);
  assert.match(first.stdout,/清单 1 行 · 会话 1 个/);
  const manifest=fs.readFileSync(path.join(root,SESSION_MANIFEST));
  const index=readJson(path.join(root,SESSION_INDEX));
  assert.equal(index.source.prefix.bytes,manifest.length);
  assert.equal(index.sessions[0].id,id);
  const second=filmCli(root);assert.equal(second.status,0,second.stderr);
  assert.match(second.stdout,/没有要接的/);
  assert.deepEqual(fs.readFileSync(path.join(root,SESSION_MANIFEST)),manifest);
  fs.unlinkSync(path.join(root,SESSION_INDEX));
  const repeated=filmCli(root,['--runtime-key','first-film']);
  assert.equal(repeated.status,0,repeated.stderr);assert.match(repeated.stdout,/已完成或恢复/);
  assert.equal(readJson(path.join(root,SESSION_INDEX)).source.prefix.bytes,manifest.length);
  assert.deepEqual(fs.readFileSync(path.join(root,SESSION_MANIFEST)),manifest);
});

test('D-R · post-commit index failure keeps the business receipt and can repair only the derived index',async()=>{
  const root=fixture(true);const config=initialize(root,cfg(root));await source(root,sid(102),turn());
  const target=path.join(root,SESSION_INDEX);fs.mkdirSync(target);
  const first=filmCli(root,['--runtime-key','blocked-index']);
  assert.equal(first.status,0,first.stderr);assert.match(first.stdout,/索引写回失败/);
  assert.doesNotMatch(first.stdout,/索引追平：/);
  assert.equal(hasEffect(root,'manual:'+config.libraryId+':film-connect:blocked-index'),true);
  const manifest=fs.readFileSync(path.join(root,SESSION_MANIFEST));
  assert.equal(manifest.toString().trim().split('\n').length,1);
  fs.rmdirSync(target); // 仅本测试创建的空目录。
  const second=filmCli(root,['--runtime-key','blocked-index']);
  assert.equal(second.status,0,second.stderr);assert.match(second.stdout,/索引追平：/);
  assert.deepEqual(fs.readFileSync(path.join(root,SESSION_MANIFEST)),manifest);
  assert.equal(readJson(target).source.prefix.bytes,manifest.length);
});

test('C-R · corrupt aggregate counts cannot disable the public ingest regression guard',async()=>{
  const root=fixture();const id=sid(103),file=await source(root,id,turn()),s={id,path:file,format:'v4'};
  const record=ingest(s).record;assert.ok(record);record.eventCount=40;
  save(path.join(root,SESSION_MANIFEST),JSON.stringify(record)+'\n');writeIndex(root,{checkSource:false});
  const d=readJson(path.join(root,SESSION_INDEX)),entry=d.sessions[0];
  for(const v of [entry.adopted,entry.agg.best,entry.agg.max,...Object.values(entry.agg.byPath),...Object.values(entry.agg.maxByPath)])v.eventCount='broken';
  save(path.join(root,SESSION_INDEX),d);
  const seen=readLastSeen(root),result=ingest(s,false,seen.get(id));
  assert.equal(seen.via,'recomputed');assert.equal(seen.get(id).eventCount,40);
  assert.equal(result.ok,false);assert.match(result.error,/event-regression: now=5 prev=40/);
});

test('real process kill at every journal boundary recovers exact effects and old published view',async()=>{
  const phases=['prepared','before-write-0','after-write-0','before-write-1','after-write-1','before-write-2','after-write-2','before-publish','after-publish','before-done','after-done'];
  for(const phase of phases){
    const root=fixture();commit(root,{key:'baseline',changes:{}});
    const changes={'库/②模糊/②模糊.md':'new-memory','_状态/适应层.md':'new-adaptation','_状态/关系.json':'new-relation'};
    const marker=path.join(root,'boundary');
    const script=`import fs from 'node:fs';import {commit} from ${JSON.stringify(pathToFileURL(path.join(tools,'runtime/transaction.mjs')).href)};commit(${JSON.stringify(root)},{key:'effect',changes:${JSON.stringify(changes)},fault:p=>{if(p===${JSON.stringify(phase)}){fs.writeFileSync(${JSON.stringify(marker)},p);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}}});`;
    const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','ignore','pipe'],windowsHide:true});let errors='';child.stderr.on('data',b=>errors+=b);
    await until(()=>fs.existsSync(marker)||child.exitCode!==null);
    assert.ok(fs.existsSync(marker),phase+errors);
    const view=published(root).files['库/②模糊/②模糊.md'];assert.equal(view,['after-publish','before-done','after-done'].includes(phase)?'new-memory':'old-memory');
    const closed=new Promise(r=>child.once('exit',r));child.kill('SIGKILL');await closed;
    recover(root);recover(root);
    for(const [p,s] of Object.entries(changes))assert.equal(fs.readFileSync(path.join(root,p),'utf8'),s,phase);
    assert.equal(published(root).files['库/②模糊/②模糊.md'],'new-memory');
    assert.equal(fs.readdirSync(path.join(root,'_状态/运行时/commits')).length,2);
  }
});
test('prepared conflict preserves human edits and records the disposition instead of blocking the queue',()=>{
  const root=fixture();commit(root,{key:'base',changes:{}});
  assert.throws(()=>commit(root,{key:'effect',changes:{'库/②模糊/②模糊.md':'next','_状态/适应层.md':'next'},fault:p=>{if(p==='after-write-0')throw Error('disk ENOSPC');}}),/ENOSPC/);
  save(path.join(root,'_状态/适应层.md'),'human edit');
  // 上一版这里会一直抛 CONFLICT，于是之后每一次 commit 都被这份计划拦住。
  // 现在它被收口成 REJECTED 并写明冲突路径；人工编辑原样保留，指针不动。
  const rejected=[];
  assert.deepEqual(recover(root,{rejected}),[]);
  assert.equal(rejected.length,1);
  assert.equal(rejected[0].disposition,'conflict');
  assert.ok(rejected[0].effectsConflict.includes('_状态/适应层.md'));
  assert.equal(fs.readFileSync(path.join(root,'_状态/适应层.md'),'utf8'),'human edit','人工编辑不许被覆盖');
  assert.equal(published(root).files['库/②模糊/②模糊.md'],'old-memory','没发布成功就不许换指针');
  assert.ok(commit(root,{key:'after-conflict',changes:{'_状态/适应层.md':'settled'}}),'后续提交必须能继续');
});
// M1：坏视图必须在任何业务副作用之前失败。上一版先写业务文件、后校验发布，
// 还把一份永远重放不动的 PREPARED 留在日志里 —— 队列被自己的计划堵死。
test('a bad view fails before any business write and later commits still go through',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const before=fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8');
  const bad={schema:2,at:now,items:[],about:[],pool:[],coverage:{not:'an array'}};
  assert.throws(()=>commit(root,{key:'bad-view',changes:{'库/②模糊/②模糊.md':'should-not-land'},view:bad}),/incomplete view: coverage/);
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8'),before,'业务文件一字不许动');
  assert.equal(published(root).files['库/②模糊/②模糊.md'],'old-memory','指针也不许动');
  const dir=path.join(root,'_状态/运行时/commits');
  const pending=fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>readJson(path.join(dir,n))).filter(p=>p.status==='PREPARED'):[];
  assert.deepEqual(pending,[],'不许留下重放不动的 PREPARED');
  assert.ok(commit(root,{key:'after-bad',changes:{'库/②模糊/②模糊.md':'after-bad'}}));
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8'),'after-bad');
});
// M1-R：上一版恢复路径只验 view。于是「view 合法、上下文清单缺文件」的旧计划
// 会把业务文件写下去、再在 publish 报错，收据永远是 PREPARED —— 队列被它堵死。
test('M1-R: a legacy plan with an incomplete context never writes business bytes first',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const before=fs.readFileSync(path.join(root,target),'utf8');
  const staged='半成品正文';
  const id=hash('legacy-no-context');
  save(path.join(root,'_状态/运行时/commits',id+'.json'),{
    schema:1,id,key:'legacy-no-context',inputHash:'legacy',status:'PREPARED',at:new Date(now).toISOString(),
    changes:[{path:target,beforeHash:hash(Buffer.from(before)),afterHash:hash(Buffer.from(staged)),after:Buffer.from(staged).toString('base64')}],
    // 三个必备上下文文件一个都没有 —— 这份计划上次就是这样带着坏清单写下了业务文件。
    context:{},rules:[],view:{schema:2,at:now,items:[],about:[]},
  });
  const rejected=[];
  assert.deepEqual(recover(root,{rejected}),[]);
  assert.equal(rejected.length,1);
  assert.match(rejected[0].reason,/incomplete context/);
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before,'预检失败不许留下副作用');
  assert.equal(rejected[0].disposition,'not-applied','盘面要说清：这条还没写进去');
  assert.deepEqual(rejected[0].effects,[{path:target,state:'PENDING'}]);
  const receipt=readJson(path.join(root,'_状态/运行时/commits',id+'.json'));
  assert.equal(receipt.status,'REJECTED');
  assert.ok(receipt.rejectReason,'拒绝理由要留在收据里，不能删日志');
  assert.deepEqual(receipt.effects,[{path:target,state:'PENDING'}]);
  assert.ok(commit(root,{key:'after-rejected',changes:{[target]:'after-rejected'}}),'后续提交必须能继续');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'after-rejected');
  assert.deepEqual(recover(root),[],'被拒的计划不再被反复重放');
});
// M1-R 的另一半：清单是好的、view 是坏的 —— 同样必须在写之前挡住。
test('M1-R: a legacy plan with a broken view is rejected before any byte moves',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const before=fs.readFileSync(path.join(root,target),'utf8');
  const id=hash('legacy-bad-view');
  save(path.join(root,'_状态/运行时/commits',id+'.json'),{
    schema:1,id,key:'legacy-bad-view',inputHash:'legacy',status:'PREPARED',at:new Date(now).toISOString(),
    changes:[{path:target,beforeHash:hash(Buffer.from(before)),afterHash:hash(Buffer.from('never')),after:Buffer.from('never').toString('base64')}],
    context:{'库/②模糊/②模糊.md':before,'_状态/适应层.md':'# 适应层\n','_状态/关系.json':'{}'},
    rules:[],view:{schema:2,at:now,items:[],about:[],coverage:{not:'an array'}},
  });
  const rejected=[];
  assert.deepEqual(recover(root,{rejected}),[]);
  assert.match(rejected[0].reason,/incomplete view: coverage/);
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before);
  assert.equal(rejected[0].disposition,'not-applied');
  assert.ok(commit(root,{key:'after-bad-view',changes:{[target]:'after-bad-view'}}));
});
test('effect IDs, path containment and stale snapshots fail closed',()=>{
  const root=fixture();commit(root,{key:'same',changes:{'_状态/适应层.md':'a'}});
  assert.throws(()=>commit(root,{key:'same',changes:{'_状态/适应层.md':'b'}}),/different content/);
  assert.throws(()=>commit(root,{key:'escape',changes:{'../other':'x'}}),/allowed domain/);
  assert.throws(()=>commit(root,{key:'stale',changes:{},expected:{'_状态/适应层.md':'wrong'}}),/STALE/);
});
// M3-R：候选池只留 60 条、覆盖只留 64 簇代表 —— 没进代表的那条旧线在过去连入口都没有。
// 修采样只保证「层尾那条」，保证不了「层中间那条」。分片索引补的是这条通路。
test('M3-R: a mid-band candidate outside the representatives is locatable in the same generation',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const iso=t=>new Date(t).toISOString();
  const at=i=>iso(now-i*3600e3);
  const entry=(id,text,age)=>({id,text,type:'shi',arousal:'中',direction:'中',createdAt:at(age),lastSeen:at(age),occurredAt:at(age)});
  // 1024 条互异记录，每条自成一簇；旧线塞进第 32 层的**中间**下标 8 —— 采样点 0/2/4/6/9/11/13/15 碰不到它。
  const pool=[];
  for(let i=0;i<1024;i++)if(i!==520)pool.push(entry('e'+i,`第${i}条独立记录，编号${i}`,i));
  pool.push(entry('buried','那本长篇卡在人物动机上，改了半年',520));

  const shards=buildShards(pool,{now});
  const view=buildView({picked:[],about:[],now,pool,shards:shards.meta});
  commit(root,{key:'sharded',changes:{'库/②模糊/②模糊.md':'published'},view,shards});
  const bundle=published(root,{now});

  assert.ok(!bundle.view.pool.some(x=>x.entryId==='buried'),'时间倒序池里没有它');
  assert.ok(!bundle.view.coverage.some(x=>x.entryId==='buried'),'它确实没进覆盖代表（这是采样下标的运气）');
  assert.equal(bundle.view.shards.entries,1024,'分片覆盖的是全池，不是代表');
  assert.equal(bundle.view.shards.count,Math.ceil(1024/64));

  // 按身份定位：算一次片号、读一个文件，不扫库。
  const found=locateEntry(root,bundle,'buried');
  assert.equal(found.text,'那本长篇卡在人物动机上，改了半年');
  assert.equal(found.entryId,'buried');

  // 按主题定位：读片、片内打分，够了就停。
  const byTopic=locateByTopic(root,bundle,'那本长篇人物动机');
  assert.ok(byTopic.entries.some(x=>x.entryId==='buried'),'按主题也必须找得到');
  assert.ok(byTopic.scanned<=byTopic.totalShards);
});
test('M3-R: a damaged shard is reported as damaged, never as missing',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const iso=t=>new Date(t).toISOString();
  const pool=Array.from({length:200},(_,i)=>({id:'s'+i,text:`第${i}条记录`,type:'shi',arousal:'中',direction:'中',createdAt:iso(now-i*3600e3),lastSeen:iso(now-i*3600e3),occurredAt:iso(now-i*3600e3)}));
  const shards=buildShards(pool,{now});
  const view=buildView({picked:[],about:[],now,pool,shards:shards.meta});
  commit(root,{key:'sharded-corrupt',changes:{'库/②模糊/②模糊.md':'published'},view,shards});
  const bundle=published(root,{now});

  const n=shardOf('s7',bundle.view.shards.count);
  const file=path.join(root,'_状态/运行时/published/shards',bundle.view.shards.setId,n+'.json');
  fs.writeFileSync(file,'[{"entryId":"s7","text":"被改过"}]');
  assert.throws(()=>locateShard(root,bundle,n),/SHARD_CORRUPT/);
  assert.throws(()=>locateEntry(root,bundle,'s7'),/SHARD_CORRUPT/,'字节被改过绝不能当成"没有这条"');

  // 旧发布代没有分片目录：明确报 NO_SHARDS，调用方退回 pool/coverage。
  const legacy={view:{schema:2,at:now,items:[],about:[]}};
  assert.throws(()=>locateEntry(root,legacy,'s7'),/NO_SHARDS/);
});
// ── N1 · 恢复期的失败分类 ───────────────────────────────────────────────
// 上一版一个 catch 包住 validatePrepared 和整个 apply：一次 EBUSY 就把合法计划写成 REJECTED，
// 此后再也不会被选中；DONE 已经落盘之后尾部抛错，还会把 DONE 改回 REJECTED。
// 计划没死，账面先死了 —— 一次没写成的提交从此没有机会写成。
test('N1: a transient failure during recovery keeps the plan resumable and says why',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const changes={[target]:'new-memory','_状态/适应层.md':'new-adaptation'};
  const id=hash('n1-transient'),file=path.join(root,'_状态/运行时/commits',id+'.json');
  assert.throws(()=>commit(root,{key:'n1-transient',changes,fault:p=>{if(p==='after-write-0')throw Error('EBUSY: resource busy');}}),/EBUSY/);
  assert.equal(readJson(file).status,'PREPARED','临时失败不许写成 REJECTED');

  // 故障还在：不改状态、不吞原因、不假装队列已空。
  const retry=[];
  assert.deepEqual(recover(root,{retry,fault:p=>{if(p==='after-write-1')throw Error('EBUSY: still busy');}}),[]);
  assert.equal(retry.length,1);
  assert.equal(retry[0].id,id);
  assert.equal(retry[0].kind,'io');
  assert.match(retry[0].reason,/EBUSY/);
  assert.equal(readJson(file).status,'PREPARED');

  // 阻塞是可见的：新提交说得出卡在哪，而不是悄悄开第二份 PREPARED。
  // （持续故障与这条断言放在下面那条测试里 —— 注入式的 fault 是一次性的，恢复本就会成功。）
  // 故障解除：同一份计划自己走完。业务、指针、收据、去重凭据四样一致。
  assert.deepEqual(recover(root),[id]);
  assert.equal(readJson(file).status,'DONE');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'new-memory');
  assert.equal(published(root).files[target],'new-memory');
  assert.ok(hasEffect(root,'n1-transient'),'完成即事实，去重凭据仍然有效');
  assert.deepEqual(recover(root),[],'已完成的事务不再重放');
  assert.ok(commit(root,{key:'n1-after',changes:{'_状态/适应层.md':'after-n1'}}),'后续提交可继续');
});
test('N1: an unrecovered plan makes new commits wait visibly instead of opening a second one',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  assert.throws(()=>commit(root,{key:'n1-blocked',changes:{[target]:'new-memory','_状态/适应层.md':'new-adaptation'},fault:p=>{if(p==='after-write-0')throw Error('EBUSY');}}),/EBUSY/);
  // 真实的持续故障：第二个目标被换成一个目录，重放读它必然 EISDIR。
  const blocked=path.join(root,'_状态/适应层.md'),kept=fs.readFileSync(blocked,'utf8');
  fs.rmSync(blocked);fs.mkdirSync(blocked);
  try{
    const retry=[];
    assert.deepEqual(recover(root,{retry}),[]);
    assert.equal(retry.length,1);
    assert.equal(retry[0].kind,'io');
    assert.throws(()=>commit(root,{key:'n1-second',changes:{'_状态/关系.json':'{}'}}),/PENDING_RECOVERY/);
    assert.equal(preparedCount(root),1,'不许开第二份 PREPARED');
  }finally{fs.rmdirSync(blocked);fs.writeFileSync(blocked,kept);}
  assert.deepEqual(recover(root),[hash('n1-blocked')],'故障解除后那一份自己走完');
  assert.ok(commit(root,{key:'n1-second',changes:{'_状态/关系.json':'{}'}}),'被挡住的那次可以重来');
});
test('N1: every recovery boundary survives one transient fault and still ends in one consistent DONE',()=>{
  const phases=['before-write-0','after-write-1','before-publish','after-publish','before-done'];
  for(const phase of phases){
    const root=fixture();commit(root,{key:'baseline',changes:{}});
    const target='库/②模糊/②模糊.md';
    const changes={[target]:'new-memory','_状态/适应层.md':'new-adaptation'};
    const key='n1-boundary-'+phase,id=hash(key),file=path.join(root,'_状态/运行时/commits',id+'.json');
    assert.throws(()=>commit(root,{key,changes,fault:p=>{if(p==='after-write-0')throw Error('EBUSY start');}}),/EBUSY/,phase);
    const retry=[],rejected=[];
    assert.deepEqual(recover(root,{retry,rejected,fault:p=>{if(p===phase)throw Error('EBUSY '+phase);}}),[],phase+'：仍失败时不报完成');
    assert.deepEqual(rejected,[],phase+'：临时失败不是拒绝');
    assert.equal(readJson(file).status,'PREPARED',phase+'：状态留着等下一轮');
    assert.deepEqual(recover(root),[id],phase+'：故障解除后同一份计划自己走完');
    assert.equal(readJson(file).status,'DONE',phase);
    assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'new-memory',phase);
    assert.equal(published(root).files[target],'new-memory',phase);
    assert.ok(hasEffect(root,key),phase+'：去重凭据有效');
    assert.deepEqual(recover(root),[],phase);
    assert.ok(commit(root,{key:'after-'+phase,changes:{'_状态/适应层.md':'after-'+phase}}),phase+'：后续提交可继续');
  }
});
test('N1: an exception after DONE is kept as a warning and never demotes the receipt',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const id=hash('n1-done-late'),file=path.join(root,'_状态/运行时/commits',id+'.json');
  assert.throws(()=>commit(root,{key:'n1-done-late',changes:{[target]:'done-memory'},fault:p=>{if(p==='before-done')throw Error('EBUSY before done');}}),/EBUSY/);
  const retry=[],rejected=[];
  const out=recover(root,{retry,rejected,fault:p=>{if(p==='after-done')throw Error('receipt fsync failed');}});
  assert.deepEqual(out,[id],'DONE 之后的错误不影响完成的事实');
  assert.deepEqual(retry,[]);
  assert.deepEqual(rejected,[],'已完成的事务不许被降级');
  const receipt=readJson(file);
  assert.equal(receipt.status,'DONE');
  assert.ok(receipt.postDoneWarnings?.some(w=>w.at==='after-done'),'警告要留在收据里，不能静默吞掉');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'done-memory');
  assert.ok(hasEffect(root,'n1-done-late'),'完成即事实，去重凭据仍然有效');
  assert.deepEqual(recover(root),[]);
});

// ── N2 · 处置坏结构的代码自己不许被坏结构打崩 ──────────────────────────
// 上一版 effectsState 直接 for-of plan.changes。changes 被改成 {"broken":true} 之后，
// 拒绝分支在这里抛 object is not iterable：收据没落下、计划还是 PREPARED，下次照样撞。
test('N2: changes that is not an array is rejected without crashing the audit',()=>{
  const before='old-memory';
  const cases=[{name:'object',changes:{broken:true}},{name:'string',changes:'broken'},{name:'null',changes:null}];
  for(const c of cases){
    const root=fixture();commit(root,{key:'baseline',changes:{}});
    const target='库/②模糊/②模糊.md';
    const id=legacyPlan(root,{key:'n2-'+c.name,changes:c.changes,context:CONTEXT});
    const rejected=[];
    assert.deepEqual(recover(root,{rejected}),[],c.name+'：生成审计时不许再崩一次');
    assert.equal(rejected.length,1,c.name);
    assert.equal(rejected[0].kind,'invalid',c.name);
    assert.equal(rejected[0].disposition,'unknown',c.name+'：不确定不许写成 not-applied');
    assert.deepEqual(rejected[0].uncertain,['changes'],c.name);
    assert.deepEqual(rejected[0].effects,[],c.name);
    const receipt=readJson(path.join(root,'_状态/运行时/commits',id+'.json'));
    assert.equal(receipt.status,'REJECTED',c.name);
    assert.equal(receipt.effectsAudit,'changes-not-array',c.name);
    assert.match(receipt.rejectReason,/invalid prepared plan: changes/,c.name);
    assert.ok(receipt.rejectedAt,c.name);
    assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before,c.name+'：不写业务');
    assert.deepEqual(recover(root),[],c.name+'：被拒的计划不再被反复重放');
    assert.ok(commit(root,{key:'n2-after-'+c.name,changes:{[target]:'after-'+c.name}}),c.name+'：无关合法工作能继续');
  }
});
test('N2: invalid and unreadable change targets are uncertainty, never not-applied',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const before=fs.readFileSync(path.join(root,target),'utf8');
  // 一个读不动的路径：形状可写（events 目录），但盘上是个目录 —— readFileSync 会 EISDIR。
  const shadow='库/底片/events/session-aaaaaaaa-1111-4111-8111-111111111111.jsonl';
  fs.mkdirSync(path.join(root,shadow),{recursive:true});
  legacyPlan(root,{key:'n2-entries',context:CONTEXT,changes:[
    null,
    {path:'../escape',beforeHash:'x',afterHash:'y',after:'eA=='},
    {path:shadow,beforeHash:'x',afterHash:'y',after:'eA=='},
    {path:target,beforeHash:hash(Buffer.from(before)),afterHash:hash(Buffer.from('staged')),after:Buffer.from('staged').toString('base64')},
  ]});
  const rejected=[];
  assert.deepEqual(recover(root,{rejected}),[]);
  const r=rejected[0];
  assert.equal(r.kind,'invalid');
  assert.equal(r.disposition,'unknown','有 INVALID/UNREADABLE 时不许说成没写');
  assert.deepEqual([...r.effects].sort((a,b)=>String(a.state).localeCompare(String(b.state))).map(e=>e.state),['INVALID','INVALID','PENDING','UNREADABLE']);
  assert.ok(r.uncertain.includes('../escape'));
  assert.ok(r.uncertain.includes(shadow));
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before,'预检失败不产生业务副作用');
  assert.ok(commit(root,{key:'n2-after-entries',changes:{[target]:'after-entries'}}));
});
test('N2: a legitimate read-only rejection still reports not-applied, not unknown',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const before=fs.readFileSync(path.join(root,target),'utf8');
  legacyPlan(root,{key:'n2-clean-pending',context:{},changes:[{path:target,beforeHash:hash(Buffer.from(before)),afterHash:hash(Buffer.from('x')),after:Buffer.from('x').toString('base64')}]});
  const rejected=[];
  recover(root,{rejected});
  assert.equal(rejected[0].disposition,'not-applied','盘面确实没动，这句话说得出口');
  assert.deepEqual(rejected[0].uncertain,[]);
  assert.deepEqual(rejected[0].effects,[{path:target,state:'PENDING'}]);
});

// ── N3 · 分片齐备是发布的前置条件 ─────────────────────────────────────
// 上一版 validatePrepared 只验目录形状（类型/个数/摘要长度），没人去盘上看片在不在。
// 于是「业务写完、收据 DONE、指针切过去」之后才发现 locateEntry 报 SHARD_MISSING。
function shardFixture(){
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const iso=t=>new Date(t).toISOString();
  const pool=Array.from({length:200},(_,i)=>({id:'p'+i,text:`第${i}条记录`,type:'shi',arousal:'中',direction:'中',createdAt:iso(now-i*3600e3),lastSeen:iso(now-i*3600e3),occurredAt:iso(now-i*3600e3)}));
  const shards=buildShards(pool,{now});
  return {root,pool,shards,view:buildView({picked:[],about:[],now,pool,shards:shards.meta}),target:'库/②模糊/②模糊.md'};
}
test('N3: a shard directory without payloads cannot publish a version it cannot read back',()=>{
  const {root,shards,view,target}=shardFixture();
  const before=fs.readFileSync(path.join(root,target),'utf8');
  // commit 只传 view、不传 payloads：目录说得很好，盘上一片都没有。
  assert.throws(()=>commit(root,{key:'n3-no-payloads',changes:{[target]:'should-not-land'},view}),/SHARD_MISSING/);
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before,'业务一字不许动');
  assert.equal(published(root).files[target],'old-memory','指针不许动');
  assert.equal(preparedCount(root),0,'不许留下重放不动的 PREPARED');
  // 补上片之后同一份 plan 可以发布，而且读得回来。
  commit(root,{key:'n3-with-payloads',changes:{[target]:'published'},view,shards});
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'published','业务写入成功');
  const bundle=published(root,{now});
  assert.ok(bundle.view?.shards,'新发布代带分片目录');
  assert.equal(locateEntry(root,bundle,'p7').text,'第7条记录','读得回来才算发布');
});
test('N3: a shard whose bytes changed after PREPARED is rejected before the pointer moves',()=>{
  const {root,shards,view,target}=shardFixture();
  assert.throws(()=>commit(root,{key:'n3-corrupt-after',changes:{[target]:'staged-memory'},view,shards,fault:p=>{if(p==='before-publish')throw Error('EBUSY before publish');}}),/EBUSY/);
  const dir=path.join(root,'_状态/运行时/published/shards',shards.meta.setId);
  fs.writeFileSync(path.join(dir,'1.json'),'[{"entryId":"tampered","text":"被改过"}]');
  const rejected=[],retry=[];
  assert.deepEqual(recover(root,{rejected,retry}),[]);
  assert.equal(rejected.length,1);
  assert.equal(rejected[0].kind,'invalid');
  assert.match(rejected[0].reason,/SHARD_CORRUPT/);
  assert.equal(rejected[0].disposition,'applied-but-unpublished','业务确实写了，只是没发布');
  assert.equal(published(root).files[target],'old-memory','原指针保留');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'staged-memory','已存在效果不回滚');
  assert.ok(commit(root,{key:'n3-after-corrupt',changes:{[target]:'recovered'}}),'无关合法工作能继续');
});
test('N3: a shard deleted after PREPARED is rejected with the written effects kept',()=>{
  const {root,shards,view,target}=shardFixture();
  assert.throws(()=>commit(root,{key:'n3-missing-after',changes:{[target]:'staged-memory'},view,shards,fault:p=>{if(p==='before-publish')throw Error('EBUSY before publish');}}),/EBUSY/);
  fs.rmSync(path.join(root,'_状态/运行时/published/shards',shards.meta.setId,'0.json'));
  const rejected=[];
  assert.deepEqual(recover(root,{rejected}),[]);
  assert.equal(rejected.length,1);
  assert.match(rejected[0].reason,/SHARD_MISSING/);
  assert.equal(rejected[0].disposition,'applied-but-unpublished');
  assert.equal(published(root).files[target],'old-memory');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'staged-memory');
});
test('N3: a shard directory whose setId does not match its digests is refused before anything lands',()=>{
  const {root,shards,target}=shardFixture();
  const before=fs.readFileSync(path.join(root,target),'utf8');
  const badMeta={...shards.meta,setId:hash('some-other-generation')};
  // 直接给出 view.shards 指向另一代；片内容与摘要都对，只有 setId 对不上。
  const v={schema:2,at:now,items:[],about:[],shards:badMeta};
  assert.throws(()=>commit(root,{key:'n3-bad-setid',changes:{[target]:'nope'},view:v,shards:{meta:badMeta,payloads:shards.payloads}}),/SHARD_SET_MISMATCH/);
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),before);
  assert.equal(published(root).files[target],'old-memory');
  assert.equal(preparedCount(root),0);
});
test('N3: an interrupted sharded commit resumes to DONE and stays locatable',()=>{
  const {root,shards,view,target}=shardFixture();
  assert.throws(()=>commit(root,{key:'n3-interrupted',changes:{[target]:'staged'},view,shards,fault:p=>{if(p==='after-write-0')throw Error('EBUSY');}}),/EBUSY/);
  const out=recover(root);
  assert.equal(out.length,1);
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'staged','业务写完');
  const bundle=published(root,{now});
  assert.ok(bundle.view?.shards,'新发布代带分片目录');
  assert.equal(locateEntry(root,bundle,'p7').text,'第7条记录','续作之后同代定位仍然有效');
  assert.ok(locateByTopic(root,bundle,'第7条').entries.some(x=>x.entryId==='p7'));
});
test('N3: a shard set already on disk with the right digests is reused, not rewritten',()=>{
  const {root,shards,view,target,pool}=shardFixture();
  commit(root,{key:'n3-reuse-first',changes:{[target]:'first'},view,shards});
  const file=path.join(root,'_状态/运行时/published/shards',shards.meta.setId,'0.json');
  const stamp=new Date(2000,0,1);
  fs.utimesSync(file,stamp,stamp);
  const view2=buildView({picked:[],about:[],now,pool,shards:shards.meta});
  commit(root,{key:'n3-reuse-second',changes:{[target]:'second'},view:view2,shards});
  assert.equal(fs.statSync(file).mtime.getTime(),stamp.getTime(),'摘要正确的同代片不该被重写');
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'second');
});
test('N3: a legacy bundle without a shard directory still publishes and reads as before',()=>{
  const root=fixture();commit(root,{key:'baseline',changes:{}});
  const target='库/②模糊/②模糊.md';
  const bundle=published(root);
  assert.equal(bundle.view,null,'基线发布代没有 view');
  assert.equal(bundle.files[target],'old-memory');
  assert.throws(()=>locateEntry(root,bundle,'anything'),/NO_SHARDS/,'没有索引就明确报没有，调用方退回 pool/coverage');
  commit(root,{key:'n3-legacy-next',changes:{[target]:'next'}});
  assert.equal(published(root).files[target],'next','没有分片的 bundle 照旧能发布');
});

// M4：新证据允许显式写它属于哪几条线；没写就是 unknown，不是猜。
test('an explicit multi-topic link is validated and absent means unknown',()=>{
  const batch={libraryId:'lib-topics',sessionId:sid(1),messages:[{seq:1,role:'user',text:'这件事和记忆容量有关',time:now}],closedTurns:[{seq:2,reason:'completed'}],fromSeq:1,throughSeq:2,id:'b-topics'};
  const draft=(topics)=>({schema:1,review:'一件有结果的事',events:[{incident:'链接事件',citations:[{seq:1,quote:'这件事和记忆容量有关'}],memory:{type:'shi',arousal:'中',direction:'中',text:'那次把流程理清了',evidence:{hasOutcome:true,confirmed:false,corrected:false},...(topics===undefined?{}:{topics})}}],patterns:[],observations:[],relation:{delta:0,why:'没有新的关系事件',citations:[]}});
  const linked=validateDraft(batch,draft(['记忆容量与多线路由','另一条工作线']));
  assert.deepEqual(linked.events[0].memory.topics,['记忆容量与多线路由','另一条工作线']);
  assert.equal(validateDraft(batch,draft(undefined)).events[0].memory.topics,undefined,'没写就是 unknown');
  assert.throws(()=>validateDraft(batch,draft(['a','b','c','d'])),/invalid array/);
  assert.throws(()=>validateDraft(batch,draft([''])),/invalid memory topic/);
  assert.throws(()=>validateDraft(batch,draft(['带\n换行'])),/invalid memory topic/);
});
test('library mutex rejects async work before it starts and permits short reentrant commits',()=>{
  const root=fixture();let ran=false;
  assert.throws(()=>withLibraryLock(root,async()=>{ran=true;}),/synchronous/);assert.equal(ran,false);
  assert.equal(withLibraryLock(root,()=>withLibraryLock(root,()=>42)),42);
});
test('post-release Windows cleanup contention cannot turn committed work into failure or hide its original error',()=>{
  const root=fixture(),unlink=fs.unlinkSync;let blocked=0,completed=0;
  fs.unlinkSync=function(file){if(path.basename(file)==='done'&&path.basename(path.dirname(file)).startsWith('persona-mutex-')){blocked++;throw Object.assign(Error('synthetic EBUSY after mutex release'),{code:'EBUSY'});}return unlink.call(fs,file);};
  try{
    assert.equal(withLibraryLock(root,()=>{completed++;return 42;}),42);assert.equal(completed,1);assert.ok(blocked>0);
    assert.throws(()=>withLibraryLock(root,()=>{throw Error('original callback error');}),/original callback error/);
  }finally{fs.unlinkSync=unlink;}
  assert.equal(withLibraryLock(root,()=>43),43,'the named mutex was released despite leftover owned temp files');
});
test('interrupted enqueue between evidence and status is repaired; one bad entry cannot block healthy jobs',async()=>{
  const root=fixture();initialize(root,cfg(root));
  await source(root,sid(1),turn());await source(root,sid(2),turn());
  const first=discover(root).jobs;assert.equal(first.length,2);
  const broken=first[0],dir=path.join(root,'_状态/运行时/jobs',broken);
  fs.unlinkSync(path.join(dir,'status.json'));                       // died after evidence.json, before status.json
  const repaired=discover(root);
  assert.ok(repaired.jobs.includes(broken));                         // still visible, not silently dropped
  assert.ok(repaired.issues.some(x=>x.code==='RECOVERED_QUEUE_STATUS'));
  assert.equal(readJson(path.join(dir,'status.json')).state,'PENDING');
  assert.ok(status(root).pending.some(j=>j.id===broken&&j.state==='PENDING'));
  // an entry without readable evidence is reported, never executed, never treated as reviewed
  const orphan='ev-'+'0'.repeat(64),odir=path.join(root,'_状态/运行时/jobs',orphan);
  fs.mkdirSync(odir,{recursive:true});save(path.join(odir,'status.json'),{state:'PENDING',attempts:0,nextAt:0});
  const withOrphan=discover(root);
  assert.ok(withOrphan.issues.some(x=>x.code==='INCOMPLETE_QUEUE'));
  assert.equal(status(root).pending.some(j=>j.id===orphan),false);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).receipts[orphan],undefined);
});
test('same-day tail gets a new contiguous source range; repeated dispatch has no effect',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(1);
  await source(root,id,turn());assert.equal(discover(root).jobs.length,1);assert.equal((await run(root)).length,1);
  assert.equal((await run(root)).length,0);await source(root,id,[...turn(),...turn(4,'继续检查恢复流程')]);discover(root);
  assert.equal(status(root).pending[0].fromSeq,4);assert.equal((await run(root)).length,1);
  const state=readJson(path.join(root,'_状态/运行时/state.json'));
  for(const domain of Object.values(state.watermarks))assert.equal(domain[id].throughSeq,7);
  assert.equal(Object.keys(state.receipts).length,2);assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,20);
});
test('initialization recovery restores the same identity without resetting later receipts',async()=>{
  const root=fixture(),first=initialize(root,cfg(root));await source(root,sid(14),turn());discover(root);await run(root);
  const stateFile=path.join(root,'_状态/运行时/state.json'),before=hash(fs.readFileSync(stateFile));
  fs.unlinkSync(path.join(root,'_状态/runtime-config.json'));
  const restored=initialize(root,cfg(root));assert.equal(restored.libraryId,first.libraryId);assert.equal(hash(fs.readFileSync(stateFile)),before);
});
test('existing history cutoff is not reviewed; subagents and foreign presets never enter jobs',async()=>{
  const root=fixture();await source(root,sid(2),turn());initialize(root,cfg(root));
  await source(root,sid(3),turn(),{origin:'subagent'});await source(root,sid(4),turn(),{agentPreset:'other'});
  assert.equal(discover(root).jobs.length,0);
  const state=readJson(path.join(root,'_状态/运行时/state.json'));assert.equal(state.excludedAtInstall[sid(2)].throughSeq,3);assert.deepEqual(state.watermarks.memory,{});
});
test('a later-discovered pre-install session or v3-upgrade cannot silently import old history',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(13),turn(),{createdAt:now-86400000});
  const result=discover(root);assert.equal(result.jobs.length,0);assert.equal(result.issues[0].code,'HISTORY_CUTOFF');
  assert.deepEqual(readJson(path.join(root,'_状态/运行时/state.json')).watermarks.memory,{});
});
test('unsigned legacy draft cannot bypass generation and independent review; refusal keeps watermarks fixed',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(5),turn());const id=discover(root).jobs[0],dir=path.join(root,'_状态/运行时/jobs',id);
  save(path.join(dir,'draft.json'),noOp());let calls=0;
  await drain(root,{generate:async()=>{calls++;return noOp();},review:allow,author});assert.equal(calls,1);assert.equal(status(root).pending.length,0);
  await source(root,sid(6),turn());discover(root);
  await drain(root,{generate:async()=>noOp(),review:async()=>({accept:false,reason:'unsupported',findings:[{path:'review',reason:'unsupported'}]}),author});
  assert.equal(status(root).pending[0].state,'REVISING');assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).watermarks.memory[sid(6)],undefined);
});
test('source corruption and edited prefix cannot be silently reviewed',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(7),turn());discover(root);await run(root);
  await source(root,sid(7),[...turn(0,'edited original'),...turn(4)]);assert.match(discover(root).issues[0].reason,/prefix/);
  const file=await source(root,sid(8),turn());fs.appendFileSync(file,Buffer.from([0x28,0xb5,0x2f,0xfd,1]));assert.ok(discover(root).issues.some(x=>/incomplete/.test(x.reason)));
});
test('near-context checkpoint waits for a closed step, advances by ranges, and preserves final tail',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(12),rows=turn().slice(0,3);
  rows[2].data.usage={totalTokens:360000};rows.push({type:'step/end',seq:3,time:now+3,data:{}});
  await source(root,id,rows);discover(root);assert.equal(status(root).pending[0].throughSeq,3);await run(root);
  rows.push({type:'assistant/message',seq:4,time:now+4,data:{message:{content:[{type:'text',text:'继续处理'}]},usage:{totalTokens:370000}}},{type:'step/end',seq:5,time:now+5,data:{}});
  await source(root,id,rows);assert.equal(discover(root).jobs.length,0);
  rows.push({type:'turn/end',seq:6,time:now+6,data:{reason:{kind:'completed'}}});await source(root,id,rows);discover(root);assert.equal(status(root).pending[0].fromSeq,4);
  let calls=0;await drain(root,{author,generate:async()=>{calls++;return noOp();},review:allow});assert.equal(calls,0);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[id].throughSeq,6);
});
test('a repeated incident does not add memory or relation twice across same-day tails',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(9);
  await source(root,id,turn());discover(root);
  const generate=async({batch})=>{const d=noOp(),seq=batch.messages.find(m=>m.role==='user').seq;d.events=[{incident:'same-incident',citations:[{seq,quote:'先查已有工作流'}],memory:{type:'shi',arousal:'中',direction:'亮',text:'一起检查并复用了已有流程',evidence:{hasOutcome:true,confirmed:false,corrected:false}}}];d.relation={delta:1,why:'synthetic relationship evidence',incident:'same-incident',citations:[{seq,quote:'先查已有工作流'}]};return d;};
  await drain(root,{generate,review:allow,author});
  await source(root,id,[...turn(),...turn(4)]);discover(root);await drain(root,{generate,review:allow,author});
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim().split('\n').length,1);
  assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,21);
});
function explicitTurn(base,text){
  return [{type:'turn/start',seq:0,time:base,data:{turn:1}},
    {type:'user/message',seq:1,time:base+1,data:{source:{kind:'user'},content:[{type:'text',text}]}},
    {type:'assistant/message',seq:2,time:base+2,data:{message:{content:[{type:'text',text:'我在。'}]}}},
    {type:'turn/end',seq:3,time:base+3,data:{reason:{kind:'completed'}}}];
}
const readEntries=root=>fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim().split('\n').map(JSON.parse);

test('real restatement refreshes mentions; a changed attitude keeps both versions side by side',async()=>{
  const root=fixture();initialize(root,cfg(root));
  const first=sid(50),second=sid(51),third=sid(52),incident='shared-event';
  const memory=(direction,text,extra={})=>({type:'shi',arousal:'中',direction,text,evidence:{hasOutcome:true,confirmed:false,corrected:false},...extra});
  const make=(seq,quote,mem)=>{const d=noOp();d.events=[{incident,citations:[{seq,quote}],memory:mem}];return d;};
  await source(root,first,explicitTurn(now,'先查已有工作流'));discover(root);
  await drain(root,{author,generate:async()=>make(1,'先查已有工作流',memory('亮','一起检查并复用了已有流程')),review:allow});
  const late=now+10*86400000;
  await source(root,second,explicitTurn(late,'那件事现在让我有点失落'));discover(root);
  await drain(root,{author,generate:async()=>make(1,'那件事现在让我有点失落',memory('淡','再提那件事时他说现在有点失落')),review:allow});
  let list=readEntries(root);
  assert.equal(list.length,2);                                  // 旧态度保留，新态度独立成版本
  const bright=list.find(e=>e.direction==='亮'),faded=list.find(e=>e.direction==='淡');
  assert.equal(bright.text,'一起检查并复用了已有流程');            // 旧正文一个字没被覆盖
  assert.equal(bright.mentions.length,2);                       // 重提推进了提及元数据
  assert.equal(bright.repeats,1);
  assert.equal(faded.revisionOf,bright.id);
  assert.equal(faded.attitudeVersion,2);
  assert.notEqual(faded.occurredAt,bright.occurredAt);          // 新态度记的是这次证据的时刻
  // 第三次：同一事件、态度没变 → 只推进最新版本的提及，不再刷版本
  await source(root,third,explicitTurn(late+86400000,'还是有点失落'));discover(root);
  await drain(root,{author,generate:async()=>make(1,'还是有点失落',memory('淡','再提那件事时他仍然有点失落')),review:allow});
  list=readEntries(root);
  assert.equal(list.length,2);
  assert.equal(list.find(e=>e.direction==='淡').mentions.length,2);
  assert.equal(list.find(e=>e.direction==='淡').attitudeVersion,2);
});

test('late maintenance uses actual evidence times for the last eight mentions and preserves lifetime repeats',async()=>{
  const root=fixture();initialize(root,cfg(root));
  const start=now-30*86400000,quote='我又提起湖边的散步';
  for(let i=0;i<10;i++){
    await source(root,sid(300+i),explicitTurn(start+i*86400000,quote));discover(root);
    await drain(root,{author,review:allow,generate:async()=>({...noOp(),events:[
      {incident:'散步',citations:[{seq:1,quote}],memory:{type:'shi',arousal:'中',direction:'亮',text:'湖边散步，一路都挺轻快。',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}
    ]})});
  }
  const entries=readEntries(root);assert.equal(entries.length,1);
  assert.equal(entries[0].repeats,9);
  assert.deepEqual(entries[0].mentions.map(Date.parse),Array.from({length:8},(_,i)=>start+(i+2)*86400000+1));
});

test('published relative wording follows the reader clock from the snapshot anchor',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(53);
  await source(root,id,explicitTurn(now,'先查已有工作流'));discover(root);
  const generate=async({batch})=>{const d=noOp(),seq=batch.messages.find(m=>m.role==='user').seq;d.events=[{incident:'view-event',citations:[{seq,quote:'先查已有工作流'}],memory:{type:'shi',arousal:'中',direction:'亮',text:'一起检查并复用了已有流程',evidence:{hasOutcome:true,confirmed:false,corrected:false}}}];return d;};
  await drain(root,{author,generate,review:allow});
  const bundle=published(root),frozen=bundle.files['库/②模糊/②模糊.md'];
  assert.ok(bundle.view);assert.match(frozen,/今天，一起检查/);
  const disk=fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8');
  const header=/^> 视图时刻：\d{4}-\d\d-\d\d \d\d:\d\d \([^)]+\)\n/m;
  assert.match(disk,header);assert.doesNotMatch(frozen,/视图时刻/);
  assert.equal(disk.replace(header,''),frozen);
  const later=published(root,{now:Date.now()+10*86400000});
  assert.match(later.files['库/②模糊/②模糊.md'],/前阵子，一起检查/);
  assert.equal(later.commitId,bundle.commitId);                 // 同一个版本，不换快照
  assert.equal(later.view.at,bundle.view.at);                   // 绝对锚没被重写
  assert.equal(later.files['库/②模糊/②模糊.md'].replace('前阵子','今天'),frozen);
  assert.equal(fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8'),disk); // 冻结文件和时间头都没被刷
});

test('oversized backlog is partitioned at completed turns and continues without a gap',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(54),filler='x'.repeat(7000),rows=[];
  for(let n=0;n<30;n++)rows.push(...turn(n*4,'消息'+n+filler));
  await source(root,id,rows);discover(root);
  const head=status(root).pending[0];
  let batch=readJson(path.join(root,'_状态/运行时/jobs',head.id,'evidence.json'));
  assert.ok(JSON.stringify(batch.messages).length<=200000);
  assert.equal(batch.boundary,'turn/end');
  assert.ok(batch.throughSeq<rows.length-1);
  let guard=0;
  while(guard++<12){
    await drain(root,{author,generate:async()=>noOp(),review:allow,maxJobs:20});
    discover(root);
    if(!status(root).pending.length&&readJson(path.join(root,'_状态/运行时/state.json')).cursors[id]?.throughSeq===rows.length-1)break;
  }
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[id].throughSeq,rows.length-1);
  const batches=fs.readdirSync(path.join(root,'_状态/运行时/jobs')).map(d=>readJson(path.join(root,'_状态/运行时/jobs',d,'evidence.json'))).sort((a,b)=>a.fromSeq-b.fromSeq);
  assert.ok(batches.length>=2);
  assert.equal(batches[0].fromSeq,0);
  for(let i=1;i<batches.length;i++)assert.equal(batches[i].fromSeq,batches[i-1].throughSeq+1);
});

test('a single oversized turn is reported for manual partition instead of being truncated',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(55);
  await source(root,id,explicitTurn(now,'y'.repeat(250000)));
  const result=discover(root);
  assert.equal(result.jobs.length,0);
  assert.ok(result.issues.some(i=>i.code==='PARTITION'));
  assert.equal(status(root).pending.length,0);
  assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).watermarks.memory[id],undefined);
});

test('maintenance input projects a bounded, relevance-ranked memory subset instead of rejecting the batch',()=>{
  const entries=Array.from({length:2000},(_,i)=>({id:'ev-'+i.toString(16).padStart(64,'0'),type:'shi',arousal:'中',direction:'中',text:(i<5?'kraken 事件 ':'普通经历 ')+'共同走过的第'+i+'天，一起收拾过很多东西，也一起安静过很久',createdAt:'2026-01-01T00:00:00.000+08:00',lastSeen:'2026-01-01T00:00:00.000+08:00',mentions:['2026-01-01T00:00:00.000+08:00'],incidentId:'g'+i}));
  const batch={sessionId:sid(56),messages:[{seq:1,role:'user',time:now,text:'我想说说 kraken 那件事'}]};
  const snapshot={entries,reflections:initialReflections(),relation:null,state:{relationEffects:{}}};
  const historyRequest={scope:'memory',query:'kraken',reason:'用户明确重提旧事',userSeqs:[1]};
  const ordinary=JSON.parse(modelInput({batch,snapshot,persona:'x'}));assert.equal(ordinary.existingMemories.length,0);
  const input=JSON.parse(modelInput({batch,snapshot,persona:'人格原文'.repeat(3000),historyRequest}));
  assert.equal(input.memoryProjection.mode,'bounded');
  assert.ok(input.memoryProjection.omitted>0);
  assert.equal(input.existingMemories.length,input.memoryProjection.included);
  assert.ok(JSON.stringify(input).length<=400000);
  assert.ok(input.existingMemories.some(e=>e.text.startsWith('kraken')));
  assert.equal(entries.length,2000);                             // 完整账本没被删减
  const small=JSON.parse(modelInput({batch,snapshot:{...snapshot,entries:entries.slice(0,3)},persona:'x',historyRequest}));
  assert.equal(small.memoryProjection.mode,'complete');
  assert.equal(small.existingMemories.length,3);
});

test('current citation scope excludes historical and assistant seqs without widening admission',()=>{
  const batch={libraryId:'11111111-1111-4111-8111-111111111111',sessionId:sid(56),fromSeq:644,throughSeq:660,messages:[{seq:648,role:'user',time:now,text:'我要的是对话文风，这三个都要改'},{seq:651,role:'assistant',time:now+1,text:'这四个都改了'}]};
  const snapshot={entries:[{id:'old',citations:[{seq:627,quote:'旧引文'}]}],reflections:initialReflections(),relation:null,state:{relationEffects:{}}};
  const revision={previousDraft:{citations:[{seq:627,quote:'旧引文'}]},feedback:'historical feedback'};
  const input=JSON.parse(modelInput({batch,snapshot,persona:'x',revision,historyRequest:{scope:'memory',query:'旧引文',reason:'核对旧引用与本批边界',userSeqs:[648]}}));
  assert.deepEqual(input.citationScope.allowedHumanSeqs,[648]);
  assert.equal(input.citationScope.fromSeq,644);assert.equal(input.citationScope.throughSeq,660);
  assert.equal(input.existingMemories[0].citations[0].seq,627,'old evidence remains data, never silently deleted');
  assert.ok(JSON.stringify(input).length<=400000);
  const draft=noOp();draft.events=[{incident:'current-event',citations:[{seq:627,quote:'旧引文'}],memory:null}];
  assert.throws(()=>validateDraft(batch,draft),/allowed user seqs=\[648\]/);
  draft.events[0].citations=[{seq:648,quote:'我要的是对话文风'}];assert.doesNotThrow(()=>validateDraft(batch,draft));
});

test('admission keeps an experienced event and drops a pure work log from the same batch',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(60);
  await source(root,id,[...turn(0,'先查已有工作流'),...turn(4,'那段活反复卡住，后来终于推进了，挺欣慰')]);discover(root);
  const generate=async()=>{
    const d=noOp();
    d.events=[
      // B 类：只剩完成状态与实施细节，按准入应为 memory:null，由 ③ 承载。
      {incident:'fix-log',citations:[{seq:1,quote:'先查已有工作流'}],memory:null},
      // A 类：删去实施参数仍认得出「那件事」，带当时态度。
      {incident:'stuck-then-moved',citations:[{seq:5,quote:'那段活反复卡住'}],memory:{type:'shi',arousal:'中',direction:'亮',text:'那段活反复卡住，后来终于推进了，挺欣慰',evidence:{hasOutcome:true,confirmed:false,corrected:false}}}
    ];
    return d;
  };
  await drain(root,{author,generate,review:allow});
  const list=readEntries(root);
  assert.equal(list.length,1);
  assert.equal(list[0].text,'那段活反复卡住，后来终于推进了，挺欣慰');
  assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,20); // 工作中的经历不加亲密分
  assert.match(DRAFT_SYSTEM,/②准入/);
  assert.match(DRAFT_SYSTEM,/删去路径、提交号、回归数/);
  assert.match(REVIEW_SYSTEM,/②准入沿用同一判据/);
});

test('published view carries a same-generation pool and topic weighting reorders it',()=>{
  const now=Date.parse('2026-10-20T12:00:00+08:00');
  const entries=[
    {text:'昨天在弄记忆容量，有点烦',direction:'中',occurredAt:'2026-10-19T10:00:00+08:00'},
    {text:'画了一张图，挺顺',direction:'亮',occurredAt:'2026-10-20T10:00:00+08:00'},
    {text:'记忆容量又卡住了，后来通了',direction:'亮',occurredAt:'2026-10-18T10:00:00+08:00'},
  ];
  const view=buildView({picked:[{entry:entries[1]}],about:[],now,pool:entries});
  assert.equal(view.pool.length,3);
  assert.equal(view.poolTotal,3);
  assert.equal(view.poolTruncated,false);
  const plain=renderView(view,now).split('\n').filter(l=>l.startsWith('- '));
  assert.equal(plain.length,1);                        // 无主题：仍用当版已选
  const themed=renderView(view,now,{topic:'T-0006 · 记忆容量与多工作线路由'}).split('\n').filter(l=>l.startsWith('- '));
  assert.equal(themed.length,3);                       // 从整池选，不是只剩已选那一条
  assert.match(themed[0],/记忆容量/);
  assert.match(themed[1],/记忆容量/);
  assert.match(themed[2],/画了一张图/);                // 未命中的仍在池里，只是排在后
});

test('over-full pools truncate explicitly while legacy views without a pool still render items',()=>{
  const now=Date.parse('2026-10-20T12:00:00+08:00');
  const many=Array.from({length:POOL_MAX+10},(_,i)=>({text:'条目'+i,direction:'中',occurredAt:'2026-10-0'+(1+i%9)+'T10:00:00+08:00'}));
  const view=buildView({picked:[{entry:many[0]}],about:[],now,pool:many});
  assert.equal(view.pool.length,POOL_MAX);
  assert.equal(view.poolTotal,POOL_MAX+10);
  assert.equal(view.poolTruncated,true);
  const legacy={schema:1,at:now,items:[{text:'旧条目',direction:'中',occurredAt:'2026-10-19T10:00:00+08:00',relative:false}],about:[]};
  const out=renderView(legacy,now,{topic:'任何主题'}).split('\n').filter(l=>l.startsWith('- '));
  assert.equal(out.length,1);
  assert.match(out[0],/旧条目/);
});

test('transient generator errors and cancellation leave durable retryable jobs',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(10),turn());discover(root);
  await drain(root,{generate:async()=>{throw Object.assign(Error('provider unavailable'),{code:'RETRY'});},review:allow,author});
  let job=status(root).pending[0];assert.equal(job.state,'PENDING');assert.equal(job.attempts,1);
  const file=path.join(root,'_状态/运行时/jobs',job.id,'status.json');save(file,{...job,nextAt:0});
  const ctl=new AbortController();ctl.abort();await drain(root,{generate:async()=>noOp(),review:allow,author,signal:ctl.signal});
  job=status(root).pending[0];assert.equal(job.state,'PENDING');assert.equal(job.attempts,1);
});
test('three independent incidents, heldout behavior, countercontext and rollback form a bounded loop',()=>{
  let registry=initialReflections();
  const batch=n=>({libraryId:'library-id',sessionId:sid(n),id:'batch'+n,views:[{seq:2,commitId:'a'.repeat(64),trials:[{key:'check-workflow',version:1}]}],messages:[{seq:1,role:'user',time:now+n*1000,text:'先查已有工作流再开工'},{seq:3,role:'assistant',time:now+n*1000+1,text:'我已经检查已有流程，并复用了交接。'}]});
  for(let n=1;n<=3;n++){
    const d=noOp();d.patterns=[{key:'check-workflow',scope:'复用工作流任务',rule:'先查看已有流程和交接，再安排实现。',polarity:'support',incident:'independent-incident-'+n,citations:[{seq:1,quote:'先查已有工作流'}]}];
    registry=reflect(batch(n),validateDraft(batch(n),d),registry,{now:now+n*1000+10});
  }
  assert.equal(registry.patterns['check-workflow'].status,'trial');
  for(let n=4;n<=5;n++){const d=noOp();d.observations=[{key:'check-workflow',result:'pass',scenario:n===4?'in-scope':'out-of-scope',userSeq:1,assistantSeq:3,quote:'我已经检查已有流程',reason:'synthetic external observation',expectedBehavior:'仅按本任务范围回应，不误套工作流核验规则',reminded:false}];registry=reflect(batch(n),validateDraft(batch(n),d),registry);}
  assert.equal(registry.patterns['check-workflow'].status,'active');
  const d=noOp();d.observations=[{key:'check-workflow',result:'fail',scenario:'in-scope',userSeq:1,assistantSeq:3,quote:'我已经检查已有流程',reason:'synthetic negative control',reminded:false}];registry=reflect(batch(6),d,registry);assert.equal(registry.patterns['check-workflow'].status,'suspended');
});
test('independence requires a matching of sessions and incidents, not distinct IDs alone',()=>{
  assert.equal(independent([{sessionId:'a',groupId:'1'},{sessionId:'a',groupId:'2'},{sessionId:'a',groupId:'3'},{sessionId:'b',groupId:'1'},{sessionId:'c',groupId:'1'}]),2);
  assert.equal(independent([{sessionId:'a',groupId:'x'},{sessionId:'b',groupId:'x'},{sessionId:'c',groupId:'x'}]),1);
});
test('enabled legacy writers enter the journal and direct module writes are refused',()=>{
  const root=fixture(true);initialize(root,cfg(root));
  const r=spawnSync(process.execPath,[path.join(root,'_状态/tools/relation.mjs'),'--update','--delta','1','--why','synthetic event'],{cwd:root,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stdout+r.stderr);
  assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,21);assert.equal(JSON.parse(published(root).files['_状态/关系.json']).state.affection,21);
  const direct=spawnSync(process.execPath,['--input-type=module','-e',`import {atomicWriteFile} from ${JSON.stringify(pathToFileURL(path.join(root,'_状态/tools/file-lock.mjs')).href)};atomicWriteFile(${JSON.stringify(path.join(root,'_状态/适应层.md'))},'bypass')`],{encoding:'utf8'});assert.notEqual(direct.status,0);assert.match(direct.stderr,/direct writes are blocked/);
});
test('enabled concurrent CLIs retry stale snapshots and stable keys survive intervening writes',async()=>{
  const root=fixture(true);initialize(root,cfg(root));
  const args=i=>[path.join(root,'_状态/tools/relation.mjs'),'--update','--delta','1','--why','independent manual '+i,'--key','manual-'+i];
  const jobs=await Promise.all([1,2,3].map(i=>new Promise(resolve=>{const child=spawn(process.execPath,args(i),{cwd:root,windowsHide:true});let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);child.on('exit',code=>resolve({code,out}));})));
  for(const j of jobs)assert.equal(j.code,0,j.out);
  assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,23);
  const r=spawnSync(process.execPath,args(1),{cwd:root,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stdout+r.stderr);
  assert.equal(readJson(path.join(root,'_状态/关系.json')).state.affection,23);
});
test('DSH adapter uses flush barrier, real finish.kind, bounded maintenance and published injection',async()=>{
  const root=fixture();initialize(root,cfg(root));const id=sid(11),rows=turn();
  save(path.join(root,'_状态/01-任务/T-0001-synthetic.md'),'# T-0001 · work\n<!-- handoff:begin -->\nupdated: '+new Date().toISOString()+'\nauthor: test-model/current\n状态：已验证\ndepends: []\n<!-- handoff:end -->\n');
  save(path.join(root,'_状态/运行时/maintenance-state.json'),{pending:[{state:'READY'}]});
  rows.splice(1,0,{type:'request/header',seq:1,time:now,data:{header:{config:{provider:'synthetic',model:'test-model'}}}},{type:'system/message',seq:2,time:now,data:{message:{content:[{type:'text',text:'Synthetic persona: follow evidence.'}]}}});
  rows.forEach((e,i)=>e.seq=i);await source(root,id,rows);
  const events=new Map();let flushed=0,requests=0;
  const ctx={on:(n,fn)=>events.set(n,fn),sessions:{flush:async()=>{flushed++;return true;}},llm:{prepareCall:async config=>({config,async *stream(options){requests++;assert.deepEqual(options.tools,[]);const output=options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic review'}:liveNoOp();yield {type:'text-delta',text:JSON.stringify(output)};yield {type:'finish',reason:{kind:'stop'}};}})}};
  const agent={id,session:{header:{cwd:root,agentPreset:'gentle'}}};
  const adapter=applyAdapter(ctx,{root,backgroundDelayMs:10000,createUserMessage:m=>({...m,role:'user',id:'injected'})});
  const decision=await events.get('agent/pre-step')({agent,signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
  assert.equal(flushed,0);assert.equal(requests,0); // No scan, mutex or model wait on admission.
  assert.equal(decision.messages[0].source.factIndexVersion,1);assert.match(decision.messages[0].content[0].text,/T-0001-synthetic.md#handoff/);assert.match(decision.messages[0].content[0].text,/未加载正文/);
  assert.doesNotMatch(decision.messages[0].content[0].text,/本步读取时的快照|维护有\d+批待办/);
  const taskDir=path.join(root,'_状态/01-任务');fs.renameSync(taskDir,taskDir+'.synthetic');save(taskDir,'synthetic invalid directory');
  const fallback=await events.get('agent/pre-step')({agent,signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
  assert.match(fallback.messages[0].content[0].text,/索引不可用/);assert.match(fallback.messages[0].content[0].text,/原生读文件工具/);assert.equal(requests,0);
  await adapter.maintain(agent);
  assert.ok(flushed);assert.equal(requests,1);assert.equal(decision.messages[0].source.kind,'persona-runtime');assert.doesNotMatch(decision.messages[0].content[0].text,/"affection"|版本 [a-f0-9]{64}/);assert.equal(status(root).pending.length,0);
  await events.get('dispose')();
});

test('review feedback revises the same frozen range and retains rejected candidate and verdict',async()=>{
  const root=fixture();initialize(root,cfg(root));const sessionId=sid(20);await source(root,sessionId,turn());const id=discover(root).jobs[0],dir=path.join(root,'_状态/运行时/jobs',id);
  const frozen=fs.readFileSync(path.join(dir,'evidence.json'),'utf8');let first;
  await drain(root,{author,generate:async({batch,revision})=>{assert.equal(revision,undefined);first=batch;return noOp();},review:async()=>({accept:false,reason:'保留纠正证据后修订',findings:[{path:'review',reason:'保留纠正证据后修订'}]})});
  const rejected=status(root).pending[0];assert.equal(rejected.state,'REVISING');assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[sessionId],undefined);
  const audit=path.join(dir,'attempts',rejected.lastAttempt);assert.equal(readJson(path.join(audit,'review.json')).accept,false);assert.equal(readJson(path.join(audit,'candidate.json')).schema,1);
  await source(root,sessionId,[...turn(),...turn(4)]);discover(root);
  await drain(root,{author,now:()=>rejected.nextAt+1,generate:async({batch,revision})=>{assert.equal(batch.id,first.id);assert.equal(batch.throughSeq,first.throughSeq);assert.equal(batch.prefixHash,first.prefixHash);assert.equal(revision.feedback,'保留纠正证据后修订');assert.deepEqual(revision.previousDraft,noOp());return noOp();},review:allow});
  assert.equal(fs.readFileSync(path.join(dir,'evidence.json'),'utf8'),frozen);assert.equal(readJson(path.join(audit,'review.json')).accept,false);
  assert.equal(status(root).pending[0].fromSeq,4);await run(root);assert.equal(status(root).pending.length,0);
  for(const mark of Object.values(readJson(path.join(root,'_状态/运行时/state.json')).watermarks))assert.equal(mark[sessionId].throughSeq,7);
});

test('a paused range retains its evidence while disjoint tails settle and the cursor catches up exactly once',async()=>{
  const root=fixture();initialize(root,cfg(root));const sessionId=sid(21);await source(root,sessionId,turn());const id=discover(root).jobs[0];
  const later=seq=>turn(seq).map(e=>({...e,time:e.time+seq*1000}));
  let clock=Date.now();const options={author,now:()=>clock,generate:async()=>noOp(),review:async()=>({accept:false,reason:'unsupported',findings:[{path:'review',reason:'unsupported'}]})};
  for(let n=0;n<3;n++){await drain(root,options);clock+=70000;}
  assert.equal(status(root).pending[0].state,'PAUSED');
  await source(root,sessionId,[...turn(),...later(4)]);await source(root,sid(22),turn());discover(root);
  const tail=status(root).pending.find(j=>j.sessionId===sessionId&&j.fromSeq===4);assert.equal(tail.blockedBy,null);
  const state=()=>readJson(path.join(root,'_状态/运行时/state.json'));
  const dir=path.join(root,'_状态/运行时/jobs',id),old=fs.readdirSync(path.join(dir,'attempts')),evidence=fs.readFileSync(path.join(dir,'evidence.json'));
  const accept={...options,generate:async({batch})=>{
    const d=noOp();if(batch.sessionId!==sessionId)return d;
    const citations=[{seq:batch.fromSeq+1,quote:'先查已有工作流'}];
    d.events=[{incident:'合成工作流',citations,memory:{type:'shi',arousal:'中',direction:'亮',text:'一起检查了工作流。',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];
    d.relation={delta:1,incident:'合成关系事件',why:'一起检查',citations};
    return d;
  },review:allow,maxJobs:5};
  assert.equal((await drain(root,accept)).length,2);assert.equal(state().cursors[sessionId],undefined);
  assert.equal(state().receipts[id],undefined);assert.equal(state().receipts[tail.id].committedAhead,true);
  const firstReceipt=state().receipts[tail.id];
  // Even once a settled job directory is archived, its durable range still
  // participates in discovery and in closing the contiguous prefix.
  fs.renameSync(path.join(root,'_状态/运行时/jobs',tail.id),path.join(root,'archived-tail'));
  await source(root,sessionId,[...turn(),...later(4),...later(8)]);assert.equal(discover(root).issues.length,0);
  const next=status(root).pending.find(j=>j.fromSeq===8);assert.equal(next.blockedBy,null);
  assert.deepEqual(await drain(root,accept),[next.id]);assert.equal(state().cursors[sessionId],undefined);
  const memory=()=>JSON.parse(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim());
  const lastMention=memory().lastEvidenceAt;assert.equal(Date.parse(lastMention),later(8)[1].time);
  for(const mark of Object.values(state().watermarks))assert.equal(mark[sessionId],undefined);
  const planFile=path.join(root,'_状态/运行时/commits',hash('batch:'+next.id)+'.json');
  const plan=readJson(planFile);save(planFile,{...plan,status:'PREPARED'});
  recover(root);assert.equal(readJson(planFile).status,'DONE');assert.equal(state().cursors[sessionId],undefined);
  assert.equal(retry(root,next.id).alreadyCompleted,true);
  retry(root,id,{discardDraft:true});
  assert.equal(fs.readdirSync(path.join(dir,'retries')).length,1);assert.deepEqual(await drain(root,accept),[id]);
  assert.equal(status(root).pending.length,0);assert.deepEqual(state().receipts[tail.id],firstReceipt);
  const cursor=state().cursors[sessionId];assert.equal(cursor.throughSeq,11);assert.equal(cursor.commitKey,next.id);
  for(const mark of Object.values(state().watermarks))assert.deepEqual(mark[sessionId],cursor);
  assert.equal(Object.keys(state().relationEffects).length,1);assert.equal(Object.keys(state().receipts).length,4);
  assert.equal(memory().lastEvidenceAt,lastMention);assert.equal(memory().repeats,1);
  assert.deepEqual(discover(root).jobs,[]);assert.deepEqual(fs.readFileSync(path.join(dir,'evidence.json')),evidence);
  for(const attempt of old)assert.ok(fs.existsSync(path.join(dir,'attempts',attempt,'review.json')));
  assert.equal(retry(root,id).alreadyCompleted,true);
});

test('dispatch only crosses known exhausted ranges and requires an intact, nonoverlapping chain',()=>{
  const state={receipts:{},cursors:{}},batch=(id,fromSeq,throughSeq,previousPrefixHash)=>({id,sessionId:'s',fromSeq,throughSeq,previousPrefixHash,prefixHash:id});
  const first={batch:batch('a',0,3,null),status:{state:'PAUSED',errorCode:'REVISION',attempts:3}};
  first.status.repairContext={evidenceHash:hash(json(first.batch))};
  const last={batch:batch('b',4,7,'a'),status:{state:'PENDING',attempts:0}};
  const blocked=(s=first.status,b=last.batch)=>dispatchOrder(state,[{...first,status:s},{...last,batch:b}],3).get('b').blockedBy;
  assert.equal(blocked(),null);
  assert.equal(blocked({...first.status,attempts:2}),'a');assert.equal(blocked({...first.status,state:'RUNNING'}),'a');
  assert.equal(blocked({...first.status,repairContext:null}),'a');
  for(const code of ['REVIEW_FORMAT','REJECTED','SCOPE_CHANGED','TRANSPORT'])assert.ok(blocked({...first.status,errorCode:code}));
  assert.equal(blocked({...first.status,errorCode:'REVIEW_FORMAT',attempts:0,reviewFormatFailures:3}),null);
  for(const b of [{...last.batch,fromSeq:3},{...last.batch,fromSeq:5},{...last.batch,previousPrefixHash:'wrong'}])assert.equal(blocked(first.status,b),'source-gap');
});

test('invalid structured candidate is retained before validation and revised without losing feedback',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(23),turn());const id=discover(root).jobs[0];
  await drain(root,{author,generate:async()=>({schema:99,bad:'synthetic candidate'}),review:async()=>{throw Error('invalid candidate must not reach review');}});
  const j=status(root).pending[0],dir=path.join(root,'_状态/运行时/jobs',id,'attempts',j.lastAttempt);
  assert.equal(j.state,'REVISING');assert.equal(readJson(path.join(dir,'candidate.json')).schema,99);assert.match(readJson(path.join(dir,'outcome.json')).error,/fields|schema/);
  await drain(root,{author,now:()=>j.nextAt+1,generate:async({revision})=>{assert.match(revision.feedback,/fields|schema/);return noOp();},review:allow});assert.equal(status(root).pending.length,0);
});

test('tool facts corroborate exact old range, remain bounded, and cannot serve as human citations',async()=>{
  const root=fixture(),identity=initialize(root,cfg(root)),sessionId=sid(24),rows=turn();
  rows.splice(2,0,{type:'tool/call',seq:2,time:now,data:{callId:'test-call',name:'synthetic-test'}},{type:'tool/result',seq:3,time:now,data:{message:{toolCallId:'test-call',isError:false,content:[{type:'text',text:'x'.repeat(20000)+'79 pass; 0 fail'}]}}});rows.forEach((e,i)=>e.seq=i);
  await source(root,sessionId,rows);const id=discover(root).jobs[0],f=path.join(root,'_状态/运行时/jobs',id,'evidence.json'),original=fs.readFileSync(f,'utf8'),batch=verifyBatch(JSON.parse(original),identity);
  assert.equal(batch.humanCount,1);assert.equal(batch.corroboration.facts[0].role,'tool');assert.match(batch.corroboration.facts[0].text,/79 pass; 0 fail/);assert.equal(batch.corroboration.facts[0].truncated,true);assert.ok(batch.corroboration.facts[0].text.length<=10000);
  assert.equal(fs.readFileSync(f,'utf8'),original);const d=noOp();d.events=[{incident:'fake',citations:[{seq:3,quote:'79 pass'}],memory:null}];assert.throws(()=>validateDraft(batch,d),/human evidence/);
  await source(root,sessionId,[...rows,...turn(6)]);assert.equal(verifyBatch(JSON.parse(original),identity).throughSeq,5);
  rows[3].data.message.content[0].text='edited';await source(root,sessionId,rows);assert.throws(()=>verifyBatch(JSON.parse(original),identity),/no longer matches/);
});

test('unchanged sources skip decoding while changed tails are discovered and preserve queued chain',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(25),turn());const scanCache=new Map();
  assert.equal(discover(root,{scanCache}).scanned,1);assert.equal(discover(root,{scanCache}).skipped,1);
  await source(root,sid(25),[...turn(),...turn(4)]);assert.equal(discover(root,{scanCache}).scanned,1);assert.equal(status(root).pending.length,2);
  await drain(root,{author,generate:async()=>noOp(),review:allow,maxJobs:3});assert.equal(discover(root,{scanCache}).skipped,1);assert.equal(status(root).pending.length,0);
});

test('active lease cannot be reset and expired last-attempt lease recovers without duplicate effects',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(26),turn());const id=discover(root).jobs[0],f=path.join(root,'_状态/运行时/jobs',id,'status.json');
  save(f,{state:'RUNNING',attempts:3,nextAt:Date.now()+180000,token:'old'});assert.throws(()=>retry(root,id),/active lease/);assert.equal((await run(root)).length,0);
  save(f,{state:'RUNNING',attempts:3,nextAt:0,token:'old'});assert.equal((await run(root)).length,1);assert.equal((await run(root)).length,0);
});

async function adapterHarness(root,id,handler,apply=applyAdapter,delay=10000){
  const rows=turn();rows.splice(1,0,{type:'request/header',time:now,data:{header:{config:{provider:'synthetic',model:'test-model'}}}});rows.forEach((e,i)=>e.seq=i);await source(root,id,rows);
  const events=new Map(),systems=[],preparedConfigs=[];let flushed=0;
  const ctx={on:(n,fn)=>events.set(n,fn),sessions:{flush:async()=>{flushed++;return true;}},llm:{prepareCall:async config=>{preparedConfigs.push(config);return {config,async *stream(options){systems.push(options.system);const d=await handler(options,systems.length);yield {type:'text-delta',text:typeof d==='string'?d:JSON.stringify(d)};yield {type:'finish',reason:{kind:'stop'}};}};}}};
  const agent={id,session:{header:{cwd:root,agentPreset:'gentle'}}};
  const adapter=apply(ctx,{root,backgroundDelayMs:delay,createUserMessage:m=>({...m,role:'user'})});
  return {rows,agent,adapter,events,systems,preparedConfigs,flushed:()=>flushed};
}

test('foreground stays responsive during slow maintenance, duplicate triggers coalesce and late idle tail is not lost',async()=>{
  const root=fixture();initialize(root,cfg(root));let release;const gate=new Promise(r=>release=r);
  const h=await adapterHarness(root,sid(30),async(options,n)=>{if(n===1)await gate;return options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp();},applyAdapter,10);
  const work=h.adapter.maintain(h.agent);assert.equal(h.adapter.maintain(h.agent),work);await until(()=>h.systems.length===1);
  const old=published(root).commitId,start=performance.now();
  const decision=await h.events.get('agent/pre-step')({agent:h.agent,signal:new AbortController().signal},async()=>({kind:'enter',messages:[]}));
  assert.ok(performance.now()-start<250);assert.equal(decision.messages[0].source.commitId,old);assert.equal(h.systems.length,1);
  await source(root,h.agent.id,[...h.rows,...turn(h.rows.length)]);h.events.get('agent/status')({agent:h.agent,status:'idle'});release();await work;
  await until(()=>readJson(path.join(root,'_状态/运行时/state.json')).cursors[h.agent.id]?.throughSeq===h.rows.length+3);
  assert.equal(status(root).pending.length,0);assert.equal(h.systems.length,2);await h.events.get('dispose')();
});

test('agent disposal cancels background calls, retains partial raw output and refunds cancellation only',async()=>{
  const root=fixture();initialize(root,cfg(root));
  const h=await adapterHarness(root,sid(31),options=>new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true})));
  const work=h.adapter.maintain(h.agent);await until(()=>h.systems.length===1);h.events.get('agent/disposed')({agent:h.agent});await work;
  const j=status(root).pending[0];assert.equal(j.state,'PENDING');assert.equal(j.attempts,0);
  assert.ok(fs.existsSync(path.join(root,'_状态/运行时/jobs',j.id,'attempts',j.lastAttempt,'generation-output.json')));await h.events.get('dispose')();
  let clock=Date.now()+100000;
  for(let n=0;n<3;n++){await drain(root,{author,now:()=>clock,generate:async()=>{throw new DOMException('timeout','TimeoutError');},review:allow});clock+=70000;}
  assert.equal(status(root).pending[0].state,'PAUSED');assert.equal(status(root).pending[0].attempts,3);
});

test('malformed model JSON retains raw response and never commits a watermark',async()=>{
  const root=fixture();initialize(root,cfg(root));const h=await adapterHarness(root,sid(32),async()=>'{malformed');await h.adapter.maintain(h.agent);
  const j=status(root).pending[0],out=readJson(path.join(root,'_状态/运行时/jobs',j.id,'attempts',j.lastAttempt,'generation-output.json'));
  assert.equal(out.text,'{malformed');assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[h.agent.id],undefined);await h.events.get('dispose')();
});
test('repeated idle maintenance after a completed range makes no additional model calls',async()=>{
  const root=fixture();initialize(root,cfg(root));const h=await adapterHarness(root,sid(194),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp(),applyAdapter,60000);
  try{await h.adapter.maintain(h.agent);assert.equal(h.systems.length,1);for(let i=0;i<5;i++){h.events.get('agent/status')({agent:h.agent,status:'idle'});await h.adapter.maintain(h.agent);}assert.equal(h.systems.length,1);assert.equal(status(root).pending.length,0);}finally{await h.events.get('dispose')();}
});

test('adapter performs one bounded lookup and retains both raw exchanges before independent review',async()=>{
  const root=fixture();initialize(root,cfg(root));let generations=0;
  const h=await adapterHarness(root,sid(195),async options=>{
    const data=JSON.parse(options.messages[0].content[0].text);
    if(options.system.includes('独立的语义复核'))return {accept:true,reason:'synthetic independent review'};
    generations++;
    if(generations===1){assert.equal(data.relation.trail,undefined);return {historyRequest:{scope:'relation',query:'当前关系阶段',reason:'核验既有关系状态的来源',userSeqs:[data.evidence.messages.find(m=>m.role==='user').seq]}};}
    assert.ok(Array.isArray(data.relation.trail));assert.equal(data.historyLookup.relationAvailable,true);return reviewedRoutine(data);
  },applyAdapter,60000);
  try{
    await h.adapter.maintain(h.agent);assert.equal(h.systems.length,3);assert.equal(generations,2);assert.equal(status(root).pending.length,0);
    const state=readJson(path.join(root,'_状态/运行时/state.json')),id=Object.keys(state.receipts)[0],dir=path.join(root,'_状态/运行时/jobs',id,'attempts');
    const attempt=path.join(dir,fs.readdirSync(dir)[0]);
    assert.match(readJson(path.join(attempt,'generation-output.json')).text,/historyRequest/);
    assert.equal(JSON.parse(readJson(path.join(attempt,'history-lookup/generation-output.json')).text).schema,3);
    assert.ok(fs.existsSync(path.join(attempt,'review-output.json')));assert.equal(state.cursors[h.agent.id].throughSeq,h.rows.at(-1).seq);
  }finally{await h.events.get('dispose')();}
});

test('adapter resolves wire references and retries a malformed review without buying a second generation',async()=>{
  const root=fixture();initialize(root,cfg(root));let generations=0,reviews=0;
  const h=await adapterHarness(root,sid(193),async options=>{
    const input=JSON.parse(options.messages[0].content[0].text);
    if(options.system.includes('独立的语义复核')){
      reviews++;assert.equal(input.data.citationCatalog,undefined);assert.equal(typeof input.draft.events[0].citations[0].quote,'string');assert.equal(input.draft.events[0].citations[0].quoteRef,undefined);
      if(reviews===1)return '{}{}';assert.match(input.formatFeedback,/one valid JSON/);return {accept:true,reason:'synthetic independent review'};
    }
    generations++;const row=input.citationCatalog.rows[0],d=reviewedRoutine(input);d.events=[{incident:'synthetic-reference',citations:[{seq:row.seq,quoteRef:row.quoteRef}],memory:null}];return d;
  },applyAdapter,60000);
  try{
    await h.adapter.maintain(h.agent);const first=status(root).pending[0],dir=path.join(root,'_状态/运行时/jobs',first.id),raw=readJson(path.join(dir,'attempts',first.lastAttempt,'generation-output.json'));
    assert.equal(first.errorCode,'REVIEW_FORMAT');assert.match(raw.text,/quoteRef/);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[h.agent.id],undefined);
    save(path.join(dir,'status.json'),{...readJson(path.join(dir,'status.json')),nextAt:0});
    await h.adapter.maintain(h.agent);assert.equal(generations,1);assert.equal(reviews,2);assert.equal(status(root).pending.length,0);
    assert.equal(readJson(path.join(dir,'attempts',first.lastAttempt,'generation-output.json')).text,raw.text);
  }finally{await h.events.get('dispose')();}
});

test('contradictory review reuses the candidate; only a valid semantic rejection regenerates it',async()=>{
  const root=fixture();initialize(root,cfg(root));let generations=0,reviews=0;
  const h=await adapterHarness(root,sid(196),async options=>{
    const input=JSON.parse(options.messages[0].content[0].text);
    if(options.system.includes('独立的语义复核')){
      reviews++;if(reviews===3)return {accept:true,reason:'合成独立复核接受修正稿'};
      if(reviews===1)return {accept:false,reason:'合成拒绝',findings:[{path:'events[9].incident',reason:'目标索引不存在'}]};
      assert.match(input.formatFeedback,/path is absent/);
      return {accept:false,reason:'合成拒绝',findings:[{path:'events[0].incident',reason:'把要求核验写成已经完成。'}]};
    }
    generations++;const d=reviewedRoutine(input);if(generations===1){const row=input.citationCatalog.rows[0];d.events=[{incident:'已完成合成核验',citations:[{seq:row.seq,quoteRef:row.quoteRef}],memory:null}];}return d;
  },applyAdapter,60000);
  try{
    const originalRows=json(h.rows);await h.adapter.maintain(h.agent);
    const first=status(root).pending[0],dir=path.join(root,'_状态/运行时/jobs',first.id),attempt=path.join(dir,'attempts',first.lastAttempt),draftRaw=fs.readFileSync(path.join(attempt,'generation-output.json')),reviewRaw=fs.readFileSync(path.join(attempt,'review-output.json'));
    assert.equal(first.errorCode,'REVIEW_FORMAT');assert.equal(generations,1);assert.equal(reviews,1);assert.equal(readJson(path.join(root,'_状态/运行时/state.json')).cursors[h.agent.id],undefined);
    save(path.join(dir,'status.json'),{...readJson(path.join(dir,'status.json')),nextAt:0});await h.adapter.maintain(h.agent);
    assert.equal(status(root).pending[0].errorCode,'REVISION');assert.equal(generations,1);assert.equal(reviews,2);
    save(path.join(dir,'status.json'),{...readJson(path.join(dir,'status.json')),nextAt:0});await h.adapter.maintain(h.agent);
    assert.equal(status(root).pending.length,0);assert.equal(generations,2);assert.equal(reviews,3);
    assert.deepEqual(fs.readFileSync(path.join(attempt,'generation-output.json')),draftRaw);assert.deepEqual(fs.readFileSync(path.join(attempt,'review-output.json')),reviewRaw);assert.equal(json(h.rows),originalRows);
  }finally{await h.events.get('dispose')();}
});

test('code release snapshots refresh transitive prompt modules in one Node process and write only to real library',async()=>{
  const root=fixture(true);initialize(root,cfg(root));const dest=path.join(TEMP,'installed-code-'+serial),a=buildRelease(root,dest);
  assert.equal(buildRelease(root,dest).version,a.version);
  const first=await import(a.moduleUrl),h1=await adapterHarness(root,sid(33),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp(),first.applyAdapter);
  await h1.adapter.maintain(h1.agent);await h1.events.get('dispose')();
  const prompts=path.join(root,'_状态/tools/runtime/prompts.mjs');fs.writeFileSync(prompts,fs.readFileSync(prompts,'utf8').replace('你是当前人格的受控记忆维护器','SYNTHETIC-RELEASE-B 你是当前人格的受控记忆维护器'));
  const b=buildRelease(root,dest);assert.notEqual(b.version,a.version);
  const second=await import(b.moduleUrl),h2=await adapterHarness(root,sid(34),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp(),second.applyAdapter);
  await h2.adapter.maintain(h2.agent);await h2.events.get('dispose')();assert.match(h2.systems[0],/SYNTHETIC-RELEASE-B/);assert.doesNotMatch(h1.systems[0],/SYNTHETIC-RELEASE-B/);
  assert.equal(status(root).pending.length,0);assert.equal(fs.existsSync(path.join(b.release,'_状态/运行时')),false);
  fs.writeFileSync(path.join(b.release,'_状态/tools/runtime/prompts.mjs'),'edited');assert.throws(()=>buildRelease(root,dest),/immutable code modified/);
});

test('explicit regeneration keeps old artifacts intact and bypasses them after restarting the dispatcher',async()=>{
  const root=fixture();initialize(root,cfg(root));await source(root,sid(35),turn());const id=discover(root).jobs[0],dir=path.join(root,'_状态/运行时/jobs',id);
  save(path.join(dir,'draft.json'),noOp());save(path.join(dir,'review.json'),{accept:true,reason:'old synthetic verdict'});
  const before=fs.readFileSync(path.join(dir,'draft.json'),'utf8');retry(root,id,{discardDraft:true});assert.equal(fs.readFileSync(path.join(dir,'draft.json'),'utf8'),before);
  let generated=0;await drain(root,{author,generate:async()=>{generated++;return noOp();},review:allow});assert.equal(generated,1);assert.equal(status(root).pending.length,0);
  const archive=path.join(dir,'retries',fs.readdirSync(path.join(dir,'retries'))[0],'retry.json');assert.deepEqual(readJson(archive).artifacts['draft.json'],noOp());
});

test('hot reload can recover with a routed live agent when another live agent has no request configuration',async()=>{
  const root=fixture();initialize(root,cfg(root));const h=await adapterHarness(root,sid(36),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp());
  const empty={id:sid(37),session:{header:{cwd:root,agentPreset:'gentle'}}};await source(root,empty.id,turn());
  h.events.get('agent/created')({agent:h.agent});await h.adapter.maintain(empty);assert.equal(status(root).pending.length,1);
  await h.adapter.maintain(empty);assert.equal(status(root).pending.length,0);assert.equal(h.systems.length,2);await h.events.get('dispose')();
});

test('explicit retry wakes an idle loaded host without a new user turn',async()=>{
  const root=fixture();initialize(root,cfg(root));const h=await adapterHarness(root,sid(38),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp(),applyAdapter,10);
  const id=discover(root).jobs[0],f=path.join(root,'_状态/运行时/jobs',id,'status.json');save(f,{state:'PAUSED',attempts:3,nextAt:0,error:'old unsupported'});
  await h.adapter.maintain(h.agent);assert.equal(h.systems.length,0);retry(root,id,{discardDraft:true});
  await until(()=>!!readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);assert.equal(h.systems.length,1);await h.events.get('dispose')();
});

test('DeepSeek maintenance bounds thinking effort without changing another provider route',async()=>{
  const root=fixture();initialize(root,cfg(root));const h=await adapterHarness(root,sid(39),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:reviewedRoutine(JSON.parse(options.messages[0].content[0].text)));
  h.rows[1].data.header.config={provider:'deepseek-official',model:'deepseek-flash',reasoningEffort:'high'};await source(root,h.agent.id,h.rows);
  await h.adapter.maintain(h.agent);const jobs=fs.readdirSync(path.join(root,'_状态/运行时/jobs')),dir=path.join(root,'_状态/运行时/jobs',jobs[0]);
  const attempt=readJson(path.join(dir,'status.json')).lastAttempt;
  for(const stage of ['generation','review'])assert.equal(readJson(path.join(dir,'attempts',attempt,stage+'-input.json')).route.reasoningEffort,'off');
  assert.equal(h.preparedConfigs.length,2);for(const route of h.preparedConfigs)assert.equal(route.reasoningEffort,'off');
  assert.equal(h.rows[1].data.header.config.reasoningEffort,'high');await h.events.get('dispose')();
  const other=await adapterHarness(root,sid(40),async options=>options.system.includes('独立的语义复核')?{accept:true,reason:'synthetic'}:liveNoOp());other.rows[1].data.header.config.reasoningEffort='high';await source(root,other.agent.id,other.rows);
  await other.adapter.maintain(other.agent);for(const route of other.preparedConfigs)assert.equal(route.reasoningEffort,'high');await other.events.get('dispose')();
});

test('installer uses a new plugin id and full module graph for an updated code release',()=>{
  const root=fixture(true);initialize(root,cfg(root));fs.cpSync(path.join(ROOT,'平台适配/DSH'),path.join(root,'平台适配/DSH'),{recursive:true});
  const profile=path.join(TEMP,'profile-'+serial);save(path.join(profile,'cordis.patch.yml'),'- insert: []\n');
  const sdk=path.join(profile,'node_modules/@deepseek-ai/dsh-llm');save(path.join(sdk,'package.json'),{name:'@deepseek-ai/dsh-llm',type:'module',main:'index.mjs'});save(path.join(sdk,'index.mjs'),'export const createUserMessage=m=>m;\n');
  const install=()=>{const r=spawnSync(process.execPath,[path.join(root,'平台适配/DSH/install-persona-runtime.mjs'),'--profile',profile],{encoding:'utf8',timeout:15000,windowsHide:true});assert.equal(r.status,0,r.stdout+r.stderr);return fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8');};
  const first=install(),id=first.match(/id: (persona-runtime-[a-f0-9]{12})/)[1],identity=readJson(path.join(root,'_状态/runtime-config.json')).libraryId;
  const shim=first.match(/id: (persona-runtime-hmr-[a-f0-9]{12})/)[1];
  const prompt=path.join(root,'_状态/tools/runtime/prompts.mjs');fs.appendFileSync(prompt,'\n// synthetic release change\n');const next=install();assert.notEqual(next.match(/id: (persona-runtime-[a-f0-9]{12})/)[1],id);assert.equal(readJson(path.join(root,'_状态/runtime-config.json')).libraryId,identity);assert.equal(next.match(/id: (persona-runtime-hmr-[a-f0-9]{12})/)[1],shim);
});

test('adapter pre-step publishes a same-batch rename and keeps a bare 继续 refused',async()=>{
  const root=fixture();initialize(root,cfg(root));
  const id=sid(41),short=id.replace(/^session-/,'');
  const registry={schema:1,projects:[{projectId:'dsh-desktop',factRoot:'.',tasksDir:'_状态/01-任务'}]};
  save(path.join(root,REGISTRY),registry);
  for(const [task,title] of [['T-0004','人格库引擎框架（搭建）'],['T-0006','记忆容量与多工作线路由']]){
    save(path.join(root,'_状态/01-任务',`${task}-${title}.md`),`# ${task} · ${title}\n<!-- handoff:begin -->\nupdated: 2026-10-21T00:00:00+08:00\nauthor: dsh-test/aaaaaaaa-1111-4111-8111-111111111111\n状态：测试\ndepends: []\n<!-- handoff:end -->\n`);
  }
  bind(root,{sessionId:short,projectId:'dsh-desktop',taskSet:['T-0004'],basis:'explicit'});
  await source(root,id,turn());
  const events=new Map();
  const ctx={on:(n,fn)=>events.set(n,fn),sessions:{flush:async()=>true},llm:{prepareCall:async()=>{throw Error('pre-step must not call the model');}}};
  const agent={id,session:{header:{cwd:root,agentPreset:'gentle'}}};
  applyAdapter(ctx,{root,backgroundDelayMs:600000,createUserMessage:m=>({...m,role:'user',id:'injected'})});
  const pre=events.get('agent/pre-step');
  const call=msgs=>pre({agent,signal:new AbortController().signal,messages:msgs},async()=>({kind:'enter',messages:msgs}));
  const say=(n,text)=>({id:n,role:'user',source:{kind:'user'},content:[{type:'text',text}]});

  // 同一批里点名新目标再「继续」：注入行必须换成新范围，不能还挂着旧的 T-0004
  const renamed=await call([say('r5r-a','改做 T-0006'),say('r5r-b','继续按这个做')]);
  assert.match(renamed.messages.at(-1).content[0].text,/【当前工作范围】dsh-desktop \/ T-0006/);
  assert.doesNotMatch(renamed.messages.at(-1).content[0].text,/【当前工作范围】dsh-desktop \/ T-0004/);

  // 后续一句「继续」仍落在同一范围
  const continued=await call([say('r5r-c','继续吧')]);
  assert.match(continued.messages.at(-1).content[0].text,/【当前工作范围】dsh-desktop \/ T-0006/);

  // 纯道谢不发布范围行，但绑定还在
  const thanks=await call([say('r5r-d','谢谢，辛苦了')]);
  assert.doesNotMatch(thanks.messages.at(-1).content[0].text,/【当前工作范围】/);
  assert.equal(loadBinding(root,short).status,'active');

  // 盘上绑定被标成 stale 时，注入的是未核实，不是旧范围
  const file=path.join(root,'_状态/任务上下文/sessions','dsh__'+short+'.json');
  const record=JSON.parse(fs.readFileSync(file,'utf8'));record.status='stale';fs.writeFileSync(file,JSON.stringify(record));
  const stale=await call([say('r5r-e','继续吧')]);
  assert.match(stale.messages.at(-1).content[0].text,/【工作范围未核实】/);
  assert.doesNotMatch(stale.messages.at(-1).content[0].text,/【当前工作范围】/);
  await events.get('dispose')();
});


test('drain counts and publishes the same eleven entries with representations enabled and no pins',async t=>{
  const {setReconstruction}=await import('../tools/runtime/reconstruction-jobs.mjs');
  const root=fixture(),time=new Date(now).toISOString();
  initialize(root,cfg(root));
  setReconstruction(root,{enabled:true,automatic:false,author,reason:'synthetic selection test'});
  const rows=Array.from({length:19},(_,i)=>({id:'count-'+i,incidentId:'incident-'+i,text:'共同回想第'+i+'件事。',
    type:'shi',arousal:'中',direction:'中',createdAt:time,lastSeen:time,occurredAt:time,mentions:[time],selectedCount:0}));
  const ledger='库/②模糊/条目.jsonl';
  commit(root,{key:'selection-fixture',changes:{[ledger]:rows.map(r=>JSON.stringify(r)).join('\n')+'\n'}});
  await source(root,sid(761),turn());const [id]=discover(root).jobs;
  await drain(root,{author,generate:async({snapshot})=>{assert.equal(snapshot.representations.enabled,true);return noOp();},review:allow});
  const state=readJson(path.join(root,'_状态/运行时/state.json')),bundle=published(root);
  assert.ok(state.receipts[id]);assert.equal(bundle.viewMeta.mode,'explicit');assert.equal(state.lastSelection.ids.length,11);
  assert.equal(state.lastSelection.seed,bundle.view.selection.seed);
  assert.deepEqual(state.lastSelection.ids,bundle.view.items.map(x=>x.entryId));
  const marked=fs.readFileSync(path.join(root,ledger),'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.selectedCount);
  assert.deepEqual(marked.map(e=>e.id).sort(),[...state.lastSelection.ids].sort());
  t.diagnostic(JSON.stringify({selectionSeed:state.lastSelection.seed,publishedSeed:bundle.view.selection.seed,identical:11}));
});

test('empty release template admits anchors and uses warm at day four and cold at day ten without a representation store',async t=>{
  const {makeTemplates}=await import('../../框架基线/pure-templates.mjs');
  const {publicExpression,decorateEntries,emptyRepresentations,REPRESENTATIONS}=await import('../tools/runtime/reconstruction.mjs');
  const root=fs.mkdtempSync(path.join(TEMP,'fresh-library-')),templates=makeTemplates(ROOT,'synthetic');
  for(const [name,body] of Object.entries(templates))if(name.startsWith('库/')||['_状态/关系.json','_状态/适应层.md'].includes(name))save(path.join(root,name),body);
  initialize(root,cfg(root));
  const relative=path.join(root,REPRESENTATIONS);assert.equal(fs.existsSync(relative),false);
  await source(root,sid(762),turn(0,'一起修好了门上的风铃。'));const [id]=discover(root).jobs;
  const anchors={schema:2,event:'我们修好了风铃。',attitude:'我挺喜欢这声音。',details:[],warm:'修好风铃，我喜欢。',keywords:{event:'风铃',attitude:'喜欢'}};
  const memory={type:'shi',arousal:'中',direction:'亮',anchors,text:anchors.event+anchors.attitude,evidence:{hasOutcome:true,confirmed:false,corrected:false}};
  const candidate={...liveNoOp(),events:[{incident:'风铃',citations:[{seq:1,quote:'修好了门上的风铃'}],memory}]};
  const calls=[];
  await drain(root,{author,generate:async()=>{calls.push('generation');return candidate;},review:async()=>{calls.push('review');return {accept:true,reason:'事件和发言人相符。'};}});
  assert.ok(readJson(path.join(root,'_状态/运行时/state.json')).receipts[id]);
  const raw=published(root).view.items[0];const start=Date.parse(raw.occurredAt);
  for(const [day,tier,text] of [[0,'hot',memory.text],[4,'warm',anchors.warm],[10,'cold','风铃 · 喜欢']]){
    const at=start+day*86400000,live=published(root,{now:at}),actual=publicExpression(live.view.items[0],at);
    assert.equal(actual.expression.effectiveTier,tier);assert.equal(actual.text,text);
    assert.ok(live.files['库/②模糊/②模糊.md'].includes(text));t.diagnostic(JSON.stringify({day,tier,text}));
  }
  assert.deepEqual(calls,['generation','review']);assert.equal(fs.existsSync(relative),false);
  const admitted=JSON.parse(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim());
  const off=emptyRepresentations(admitted.anchorAdmission.libraryId,{enabled:false,timezone:'America/New_York'});
  const later=start+10*86400000;
  const [cold]=decorateEntries([admitted],off,later);
  assert.equal(cold.granularity.timezone,'America/New_York');assert.equal(publicExpression(cold,later).text,'风铃 · 喜欢');
  const [foreign]=decorateEntries([admitted],null,later,'other-library');
  assert.equal(foreign.granularity,undefined);
});

test('new admission rejects unquoted relative times throughout views and leaves historical projections compatible',async()=>{
  const {timelessMemoryIssues,memoryTimeText}=await import('../tools/time-word.mjs');
  for(const term of ['明天','后天','大后天','前几天','这几天','那几天','这两天','前阵','明早','今晚','昨晚','12 分钟前']){
    assert.equal(timelessMemoryIssues({anchors:{warm:'约'+term+'见面。'}})[0]?.path,'memory.anchors.warm');
    assert.deepEqual(timelessMemoryIssues({text:'还记得那句“'+term+'见”。'}),[]);
    assert.ok(timelessMemoryIssues({text:'“引文没收尾'+term+'见'}).length);
  }
  assert.deepEqual(timelessMemoryIssues({text:'我记得那句“后天见”，这几天又提起。'})[0].terms,['这几天']);
  assert.equal(memoryTimeText('那时约后天再谈。',now,now),'今天，那时约后天再谈。');
});

test('a persistent private QQ thread accrues only distinct dated evidence, including reversals',()=>{
  const start=Date.parse('2026-01-01T12:00:00+08:00'),h=3600000;
  function feed(offsets,{privateQQ=true,approximate=false,polarity='support',prior=initialReflections(),labels=[]}={}){
    let r=prior;
    for(const [n,t] of offsets.entries()){
      const incident=labels[n]??'meal-'+t,quote=polarity==='support'?'我一向喜欢清茶。':'我不再喝清茶了。',citations=[{seq:1,quote}];
      const batch={libraryId:'synthetic-owner',sessionId:'one-long-chat',id:'batch-'+t,messages:[{seq:1,role:'user',time:start+t,text:quote,transportTimeApproximate:approximate}],...(privateQQ?{transport:{kind:'qq-owner-private'}}:{})};
      const d={...noOp(),schema:3,patterns:[{key:'check-workflow',scope:'选择饮料',rule:'他提到清茶时，记得口味。',polarity,incident,citations}],aboutYou:[{key:'likes-tea',trait:'喜欢喝清茶。',polarity,incident,citations}]};
      validateDraft(batch,d,{ownerLibrary:true,reflections:r});
      r=reflect(batch,d,r,{now:start+1000*h+n});
    }
    const p=r.aboutYou['likes-tea'],rule=r.patterns['check-workflow'];
    assert.equal(independent(p[polarity]),independent(rule[polarity]));
    assert.ok(p[polarity].every(e=>Number.isFinite(Date.parse(e.evidenceAt))));
    assert.ok(rule[polarity].every(e=>Number.isFinite(Date.parse(e.evidenceAt))));
    return {r,p,rule,count:independent(p[polarity])};
  }
  assert.equal(feed([-12*h,11*h]).count,1,'same Shanghai day, 23 hours apart');
  assert.equal(feed([11*h,12*h]).count,1,'crossed midnight by one hour');
  assert.equal(feed([11*h,23*h-1]).count,1,'one millisecond short');
  assert.equal(feed([11*h,23*h]).count,2,'exact boundary');
  assert.equal(feed([11*h,12*h,23*h]).count,2,'a short repeat does not reset the interval');
  assert.equal(feed([0,12*h,36*h],{approximate:true}).count,1);
  assert.equal(feed([0,12*h,36*h],{privateQQ:false}).count,1);
  assert.equal(feed([0,12*h,36*h],{labels:['same','same','same']}).count,1);
  // Another session reported the first incident. An augmenting path must
  // not count the two same-day alternatives or a gap under twelve hours.
  for(const offsets of [[10*h,14*h,31*h],[0,11*h,13*h]]){
    const history=feed(offsets).p.support;
    const cross=[...history,{...history[0],sessionId:'another'}];
    assert.equal(independent(cross),2);
    assert.equal(independent(cross.reverse()),2);
  }
  const {r,p,rule,count}=feed([36*h,0,12*h]);
  assert.equal(count,3);assert.equal(p.status,'active');assert.equal(rule.status,'trial');
  assert.equal(Date.parse(p.support[0].evidenceAt),start+36*h);
  const before=json(r),one=feed([60*h,61*h],{prior:r,polarity:'counter'});
  assert.equal(one.count,1);assert.equal(one.p.status,'active');assert.equal(one.rule.status,'suspended');
  assert.equal(feed([84*h],{prior:one.r,polarity:'counter'}).p.status,'retired');
  assert.equal(json(r),before);
  const legacy=p.support.map(({evidenceAt,...row})=>row);
  assert.equal(independent(legacy),1);
  assert.equal(independent([...legacy,...p.support]),1,'undated copies of the same incidents add no proof');
});

test('undated support stays usable but cannot invent an additional private day',()=>{
 const d={...noOp(),schema:3,aboutYou:[{key:'plain-tea',trait:'爱喝清茶。',polarity:'support',incident:'一',citations:[{seq:1,quote:'爱喝清茶'}]}]};
 let r=initialReflections();
 for(const [n,incident] of ['一','二','三'].entries()){
   const batch={id:'b'+n,libraryId:'synthetic',sessionId:'same',transport:{kind:'qq-owner-private'},messages:[{role:'user',seq:1,text:'我爱喝清茶。'}]};
   d.aboutYou[0].incident=incident;
   r=reflect(batch,validateDraft(batch,d,{ownerLibrary:true,reflections:r}),r,{now:Date.now()+n*86400000});
 }
 const p=r.aboutYou['plain-tea'];
 assert.equal(p.status,'candidate');assert.equal(independent(p.support),1);
 assert.deepEqual(p.support.map(e=>e.evidenceAt),[null,null,null]);
});

test('a cross-session retelling cannot consume the only eligible place for another incident',()=>{
  const base=Date.parse('2026-01-01T00:00:00+08:00');
  for(const sample of [
    [[1,'a',20],[1,'b',55],[0,'b',66],[0,'c',72]],
    [[0,'a',12],[1,'a',21],[0,'b',28],[1,'c',32],[1,'b',57]]
  ]){
    const rows=sample.map(([s,groupId,h])=>({sessionId:'s'+s,groupId,transportKind:'qq-owner-private',evidenceAt:new Date(base+h*3600000).toISOString()}));
    assert.equal(independent(rows),3);assert.equal(independent(rows.reverse()),3);
  }
});

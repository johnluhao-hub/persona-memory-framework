import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {assertBehaviorAssessment,canPromote,correctObservations,effectiveObservation,memoryAdmissionIssue} from '../tools/runtime/maintenance-contract.mjs';
import {protocolView,adaptationView,conversationRelation,memoryHeader} from '../tools/runtime/runtime-policy-view.mjs';
import {validateDraft,reflect,adaptation} from '../tools/runtime/domain.mjs';
import {retrieveHistory} from '../tools/runtime/maintenance-context.mjs';
import {applyObservationCorrection} from '../tools/correct-observations.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {commit,published,recover} from '../tools/runtime/transaction.mjs';
import {hash,json} from '../tools/runtime/storage.mjs';
import {defaultRelation} from '../tools/relation.mjs';
import {doctor} from '../tools/runtime/diagnostics.mjs';

const key='verify-work',author='codex-test/11111111-1111-4111-8111-111111111111';
const obs=(n,scenario='in-scope')=>({key,batchId:'b'+n,sessionId:'s'+n,result:'pass',scenario,userSeq:1,assistantSeq:3,quote:'我打开了目录。',reason:'实际行为符合预期',reminded:false});
const bad=()=>({...obs(3,'out-of-scope'),reason:'本批只辨认目录，超出该规则范围，不作适用判定。'});
const rule=()=>({key,status:'active',version:1,scope:'核验他人代码',rule:'独立重跑并列出证据',trialAt:1,observations:[obs(1),obs(2),bad()],support:[],counter:[]});
const registry=()=>({schema:1,events:{},patterns:{[key]:rule()}});
const request=p=>({id:'audit-correction-1',key,items:[{batchId:'b3',observationHash:hash(json(p.patterns[key].observations[2]))}],author,reason:'原理由明确未判定，纠正为未评估，不计为失败',at:'2026-10-31T12:00:00.000Z'});
const draft=()=>({schema:1,review:'合成审阅',events:[],patterns:[],observations:[],relation:{delta:0,why:'无关系变化',citations:[]}});
const batch=()=>({id:'b4',libraryId:'library',sessionId:'s4',messages:[{seq:1,role:'user',time:10,text:'请打开目录'},{seq:3,role:'assistant',time:12,text:'我打开了目录。'}],views:[{seq:2,commitId:'a'.repeat(64),trials:[{key,version:1}]}]});

for(const reason of ['超出该规则范围，不作适用判定。','不属于他人工作核验，故不判定该规则。','任务不在规则范围内，不作通过判定。'])test('explicit abstention cannot be pass: '+reason,()=>assert.throws(()=>assertBehaviorAssessment({...bad(),reason}),/abstention/));
test('out-of-scope pass needs an explicit expected behavior; valid restraint is assessable',()=>{
  const o={...obs(4,'out-of-scope'),reason:'预期只答打开哪个目录；实际只完成目录辨认，没有擅自执行代码回归'};
  assert.throws(()=>assertBehaviorAssessment(o),/expectedBehavior/);o.expectedBehavior='只辨认目录，不启动代码回归';assert.doesNotThrow(()=>assertBehaviorAssessment(o));
  assert.doesNotThrow(()=>assertBehaviorAssessment({...o,reason:'并非不作判定；预期只辨认目录，实际没有套用回归流程'}));
});
test('abstention is neutral and cannot promote or suspend',()=>{
  const p=registry();p.patterns[key].status='trial';const d=draft();d.observations=[{...bad(),batchId:undefined,sessionId:undefined,result:'not-assessed'}];delete d.observations[0].batchId;delete d.observations[0].sessionId;
  const next=reflect(batch(),validateDraft(batch(),d),p);assert.equal(next.patterns[key].status,'trial');assert.equal(next.patterns[key].observations.at(-1).result,'not-assessed');
});
test('genuine negative observations still suspend',()=>{
  const p=registry(),d=draft();d.observations=[{...obs(4),result:'fail',reason:'实际行为违反限定预期'}];delete d.observations[0].batchId;delete d.observations[0].sessionId;
  assert.equal(reflect(batch(),validateDraft(batch(),d),p).patterns[key].status,'suspended');
});
test('correction preserves all originals, is idempotent and does not invent counterevidence',()=>{
  const p=registry(),before=json(p),q=request(p),next=correctObservations(p,q);
  assert.equal(json(p),before);assert.deepEqual(next.patterns[key].observations,p.patterns[key].observations);assert.equal(next.patterns[key].status,'trial');assert.equal(next.patterns[key].counter.length,0);assert.equal(canPromote(next.patterns[key]),false);
  assert.equal(effectiveObservation(next.patterns[key],bad()).result,'not-assessed');assert.deepEqual(correctObservations(next,q),next);
  assert.throws(()=>correctObservations(next,{...q,reason:'different'}),/reused/);
  assert.throws(()=>correctObservations(p,{...q,items:[{...q.items[0],observationHash:'a'.repeat(64)}]}),/exact original/);
  p.patterns[key].status='suspended';assert.equal(correctObservations(p,q).patterns[key].status,'suspended');
});
test('later valid independent restraint can promote after correction; reminded behavior cannot',()=>{
  const p=correctObservations(registry(),request(registry())).patterns[key];const good={...obs(5,'out-of-scope'),expectedBehavior:'仅完成当前目录任务，不强行套用回归',reason:'实际未启动代码回归，符合当前任务要求'};
  p.observations.push({...good,reminded:true});assert.equal(canPromote(p),false);p.observations.push(good);assert.equal(canPromote(p),true);
});
test('bounded maintenance history carries corrected assessment, never stale pass',()=>{
  const p=correctObservations(registry(),request(registry())),b=batch(),out=retrieveHistory([],p,b,{demand:false});
  const projected=out.reflections.patterns[key];assert.ok(projected);assert.equal(projected.observations.find(o=>o.batchId==='b3').result,'not-assessed');assert.equal(projected.observationCorrections,undefined);assert.equal(projected.assessmentCorrectionCount,1);
});
const positive=['他告诉我生日是5月20日，我答应记住这个日子。','他让我陪着试LoRA，效果把人物盖过去了，我有些不甘心。','我们约好只试两次，没成功就停。','他喜欢0.6这一档的表情，笑着让我再看看。','他叫我把话说完再动手，我把这句话留在心里。'];
for(const text of positive)test('low-resolution admission preserves concrete human detail: '+text,()=>assert.equal(memoryAdmissionIssue(text),null));
const negative=['我把文件放在F:/models/sample.safetensors，随后继续安装。','完成提交 '+ 'a'.repeat(40),'参数cfg 1/shift 3，生成完成。','LoRA跑0.6、1.0与人物1.0串联对照，分别比较强度和衣服。'];
for(const text of negative)test('implementation artifacts require a new low-resolution draft: '+text.slice(0,25),()=>{
  assert.ok(memoryAdmissionIssue(text));const d=draft();d.events=[{incident:'合成任务',citations:[{seq:1,quote:'请打开目录'}],memory:{text,type:'shi',arousal:'中',direction:'中',evidence:{hasOutcome:false,confirmed:false,corrected:false}}}];assert.throws(()=>validateDraft(batch(),d),/low-resolution admission/);
});
test('conversation policy omits writing and operator sections, retains custom conversation rules',()=>{
  const source=fs.readFileSync(new URL('../../库/PROTOCOL.md',import.meta.url),'utf8');
  for(const qq of [true,false]){
    const v=protocolView(source,{qq});
    assert.doesNotMatch(v.text,/## 三 · 写的规矩|CODEX_THREAD_ID|## 本机部署补记/);
    assert.equal(v.mode,'standard-guide');assert.match(v.text,/没在场/);assert.doesNotMatch(v.text,/没查到|查到了什么/);assert.doesNotMatch(v.text,/陌生人|PROTOCOL|命令行|##/);
    if(qq)assert.doesNotMatch(v.text,/persona-runtime\.mjs|handoff\.mjs|## 九 · 安装|## 附 ·/);
    const custom=source.replace('## 五 · 禁止项','## 五 · 禁止项\n新增自定义读法规矩');
    assert.match(protocolView(custom,{qq}).text,/新增自定义读法规矩/);
    assert.equal(protocolView('custom policy',{qq}).text,'custom policy');
  }
});
test('natural relationship uses only current state and a recent structured transition',()=>{
  const now=Date.parse('2026-12-01T12:00:00+08:00'),at='2026-11-30T12:00:00+08:00';
  const raw={state:{stage:'好友',branch:null,affection:77.5},milestones:[{at,kind:'stage',from:'朋友',to:'好友',why:'旧ENI专属设定',src:'private-signature'}],trail:[{delta:9,why:'不输出'}]};
  const render=()=>conversationRelation(JSON.stringify(raw),now);
  assert.equal(render(),'你们是要好的朋友。近来你们从朋友走到了现在。');
  raw.milestones[0].at='2026-01-01';assert.equal(render(),'你们是要好的朋友。');
  raw.state.stage='挚友/恋人';raw.state.branch='恋人';assert.match(render(),/以恋人相处/);
  raw.state.stage='unknown raw wording';assert.equal(render(),'');assert.equal(conversationRelation('invalid'),'');
});
test('new clean markdown library files identify the rule and protocol in their first three lines',async()=>{
  const {makeTemplates}=await import('../../框架基线/pure-templates.mjs');
  const {fileURLToPath}=await import('node:url');const files=makeTemplates(fileURLToPath(new URL('../../',import.meta.url)),'offline-check');
  for(const [name,source] of Object.entries(files).filter(([p])=>(p.startsWith('库/')&&p.endsWith('.md'))||p==='_状态/适应层.md')){
    const [title,rule,protocol]=source.split('\n');assert.match(title,/^# /u,name);assert.match(rule,/^> 规则：/u,name);assert.match(protocol,/^> 协议：PROTOCOL\.md v0\.2\.5 .*陌生人/u,name);
  }
  assert.deepEqual(files['库/②模糊/②模糊.md'].split('\n').slice(0,3),memoryHeader);
});
test('adaptation projection keeps real rules and removes examples and stale comments',()=>{
  const s='# 适应层（她对他长出来的东西）\n来源必须可追溯\n## 写法\n虚构示例\n## 内容\n<!-- adapt:begin -->\n- 手工规则\n<!-- adapt:end -->\n<!-- ②现在只有6条 -->\n<!-- runtime-adapt:begin -->\n- [试用] 真实规则\n<!-- runtime-adapt:end -->';
  const v=adaptationView(s);assert.match(v,/来源必须可追溯/);assert.match(v,/手工规则/);assert.match(v,/真实规则/);assert.doesNotMatch(v,/6条|虚构示例/);assert.equal(adaptationView('custom adaptation'),'custom adaptation');
});
test('correction uses the existing transaction, survives interruption and preserves memory/relationship',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'persona-correction-')),save=(p,v)=>{fs.mkdirSync(path.dirname(root+'/'+p),{recursive:true});fs.writeFileSync(root+'/'+p,typeof v==='string'?v:json(v));};
  for(const [p,v] of Object.entries({'库/PROTOCOL.md':'test policy','库/表达纪律.md':'test discipline','库/②模糊/条目.jsonl':'','库/②模糊/②模糊.md':'','库/底片/会话清单.jsonl':'','_状态/适应层.md':'# adaptation','_状态/关系.json':defaultRelation()}))save(p,v);
  initialize(root,{personaPresets:['test'],sessionsRoot:root+'/sessions'});const p=registry(),q=request(p);
  commit(root,{key:'seed-reflection',changes:{'_状态/运行时/reflections.json':json(p),'_状态/适应层.md':adaptation('# adaptation',p)}});
  assert.equal(doctor(root).checks.find(x=>x.id==='behavior').status,'warn');
  const before=fs.readFileSync(root+'/库/②模糊/条目.jsonl'),relation=fs.readFileSync(root+'/_状态/关系.json');
  const preview=applyObservationCorrection(root,q);assert.equal(preview.applied,false);assert.equal(JSON.parse(fs.readFileSync(root+'/_状态/运行时/reflections.json')).patterns[key].status,'active');
  assert.throws(()=>applyObservationCorrection(root,q,{apply:true,fault:point=>{if(point==='prepared')throw Error('interrupted');}}),/interrupted/);recover(root);
  assert.equal(JSON.parse(fs.readFileSync(root+'/_状态/运行时/reflections.json')).patterns[key].status,'trial');assert.equal(published(root).rules[0].status,'trial');
  const check=doctor(root).checks.find(x=>x.id==='behavior');assert.equal(check.status,'pending');assert.deepEqual(check.evidence.unqualifiedActive,[]);assert.equal(check.evidence.assessments[0].observations['not-assessed'],1);
  assert.deepEqual(fs.readFileSync(root+'/库/②模糊/条目.jsonl'),before);assert.deepEqual(fs.readFileSync(root+'/_状态/关系.json'),relation);assert.equal(applyObservationCorrection(root,q,{apply:true}).changed,false);
});

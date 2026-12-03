#!/usr/bin/env node
// Read-only B3 evidence accounting. No model invocation, retry, commit or switch writes.
import fs from 'node:fs';
import {proofAttempt,failedGeneration,interruptedGeneration} from './reconstruction-proof-audit.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {hash,json,inside} from './runtime/storage.mjs';
import {POLICY,REVIEW_CHECKS,REVIEW_SYSTEM,GENERATE_SYSTEM,validateRetention,generationInterruptionProof,compressionEffect} from './runtime/reconstruction.mjs';
import {reconstructionStatus} from './runtime/reconstruction-jobs.mjs';
import {contextReport} from './runtime/context-inspection.mjs';

const LIMIT=16*1024*1024,MAX_ATTEMPTS=2000,HEX=/^[a-f0-9]{64}$/;
const BASE='_状态/运行时/reconstruction/attempts';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const ASSESSOR_HASH=hash(fs.readFileSync(fileURLToPath(import.meta.url)));
// Read the exact current native wrapper from its authoritative source. Never
// strip arbitrary suffixes from saved prompts; an unfamiliar adapter shape stays unknown.
const nativeSuffix=fs.readFileSync(new URL('./runtime/dsh-adapter.mjs',import.meta.url),'utf8')
  .match(/system=system\+'\\n'\+\(kind\.startsWith\('reconstruction-'\)\?'([^'\\]*)':STRICT_MAINTENANCE_JSON\);/)?.[1]??null;
const matchesPrompt=(digest,base)=>digest===hash(base)||nativeSuffix!==null&&digest===hash(base+'\n'+nativeSuffix);
const currentPrompts=d=>(d.reviewProtocol===undefined||d.reviewProtocol===9)&&matchesPrompt(d.reviewPromptHash,REVIEW_SYSTEM)&&d.policyHash===hash(json(POLICY))&&(['manual','retained'].includes(d.mode)||matchesPrompt(d.generationPromptHash,GENERATE_SYSTEM));
function reader(root){
  const seen=new Map();
  const read=(rel,required=true)=>{
    const p=inside(root,rel);if(!fs.existsSync(p)){seen.set(rel,null);if(required)throw Error('missing evidence: '+rel);return null;}
    if(fs.statSync(p).size>LIMIT)throw Error('evidence exceeds byte limit: '+rel);
    const b=fs.readFileSync(p);seen.set(rel,hash(b));return JSON.parse(b.toString('utf8').replace(/^\uFEFF/,''));
  };
  const verify=()=>{for(const [rel,d]of seen){const p=inside(root,rel),current=fs.existsSync(p)?hash(fs.readFileSync(p)):null;if(current!==d)throw Error('evidence changed during read: '+rel);}};
  return {read,seen,verify};
}
const snapshotId=s=>hash(json({schema:s.schema,libraryId:s.libraryId,cases:s.cases,issues:s.issues,...s.evidenceSchema===2?{evidenceSchema:2,preparations:s.preparations,generationFailures:s.generationFailures}:{}}));
export function collectEvidence(root,{now=Date.now()}={}){
  const r=reader(root),cases=[],issues=[],preparations=[],generationFailures=[];
  let runtime=null,inspection=null,libraryId=null,store=null;
  try{
    const cfg=r.read('_状态/runtime-config.json',false);libraryId=cfg?.libraryId??null;
    store=r.read('库/②模糊/派生.json',false);
    for(const rel of ['_状态/运行时/reconstruction/budget.json','_状态/运行时/reconstruction/capacity.json'])r.read(rel,false);
    const jobs=inside(root,'_状态/运行时/reconstruction/jobs');
    if(fs.existsSync(jobs)){const names=fs.readdirSync(jobs);if(names.length>MAX_ATTEMPTS)throw Error('job count exceeds read limit');for(const n of names){if(!HEX.test(n))throw Error('unknown job directory');r.read('_状态/运行时/reconstruction/jobs/'+n+'/input.json');r.read('_状态/运行时/reconstruction/jobs/'+n+'/status.json');}}
    const entryFile=inside(root,'库/②模糊/条目.jsonl');
    if(fs.existsSync(entryFile)){if(fs.statSync(entryFile).size>LIMIT)throw Error('entry ledger exceeds read limit');r.seen.set('库/②模糊/条目.jsonl',hash(fs.readFileSync(entryFile)));}
    runtime=reconstructionStatus(root,{now});
    inspection=contextReport(root,{limit:20,now});
  }catch(e){issues.push({scope:'runtime',reason:e.message});}
  const dir=inside(root,BASE),names=fs.existsSync(dir)?fs.readdirSync(dir).sort():[];
  if(names.length>MAX_ATTEMPTS)throw Error('attempt count exceeds bounded reader; no partial green report');
  for(const token of names){
    if(!/^[a-f0-9-]{36}$/.test(token)){issues.push({scope:'attempt-name',reason:token});continue;}
    const prefix=BASE+'/'+token,proof={};
    const read=(name,required=true)=>{const rel=prefix+'/'+name,v=r.read(rel,required);proof[rel]=r.seen.get(rel);return v;};
    try{
      const claim=read('claim.json');
      if(claim.phase==='essentials'){
        const outcome=read('outcome.json');
        if(claim.token!==token||claim.keys?.length!==1||![1,2].includes(claim.reservedCalls)||outcome.phase!=='essentials'||typeof outcome.essentialReady!=='boolean')throw Error('incomplete essential phase contract');
        preparations.push({attempt:token,key:claim.keys[0],ready:outcome.essentialReady,exhausted:!!outcome.exhausted,evidence:{...proof}});continue;
      }
      const sources=read('candidate-sources.json',false),accepted=read('accepted.json',false),outcome=read('outcome.json');
      if(claim.reviewProtocol===9&&sources===null&&accepted===null){
        const failure=interruptedGeneration({claim,token,outcome,read,nativeSuffix});
        generationFailures.push({attempt:token,...failure,evidence:{...proof}});continue;
      }
      if(claim.reviewProtocol===9&&Array.isArray(sources)&&sources.length===0&&outcome.unchanged===1){
        const unchanged=read('unchanged.json');if(unchanged?.length!==1||unchanged[0].job.key!==claim.keys[0]||unchanged[0].candidate.text!==unchanged[0].job.parentText||accepted?.length!==0||outcome.accepted!==0||read('proof-review.json',false)!==null)throw Error('invalid unchanged/no-publication outcome');
        preparations.push({attempt:token,key:claim.keys[0],ready:false,unchanged:true,published:false,evidence:{...proof}});continue;
      }
      if(claim.reviewProtocol===9&&Array.isArray(sources)&&sources.length===0){
        const failure=failedGeneration({claim,token,sources,accepted,outcome,read,nativeSuffix});
        generationFailures.push({attempt:token,...failure,evidence:{...proof}});continue;
      }
      let request,reviews,budget,proofEvidence=null;
      if(claim.reviewProtocol===9){
        const bound=rel=>{const value=r.read(rel);proof[rel]=r.seen.get(rel);return value;};
        proofEvidence=proofAttempt({claim,sources,read,bound,digestOf:rel=>r.seen.get(rel),nativeSuffix,missing:reason=>{issues.push({scope:prefix,reason});proof[prefix+'/missing-essential-origin-'+Object.keys(proof).length]=null;}});
        ({request,reviews,budget}=proofEvidence);
      }else{
        request=read('review/reconstruction-review-input.json');reviews=read('reviewed.json');budget=read('review/reconstruction-review-budget.json');
      }
      if(claim.token!==token||!Array.isArray(claim.keys)||new Set(claim.keys).size!==claim.keys.length||!Array.isArray(sources)||!Array.isArray(request.input?.jobs)||!Array.isArray(reviews.reviews)||!Array.isArray(accepted)||!Array.isArray(outcome.failures)||typeof request.system!=='string'||typeof request.input.persona!=='string')throw Error('incomplete attempt contract');
      if(!proofEvidence&&(hash(request.input.persona)!==claim.personaHash||hash(json(request.input.policy))!==claim.policyHash))throw Error('request persona/policy differs from claim');
      const generation=sources.some(s=>s.source?.kind==='model'&&!s.source.reusedFrom)?read('generation/reconstruction-generation-input.json'):null;
      const groupRows=[];
      for(const key of claim.keys){
        const source=sources.filter(x=>x.key===key),jobs=request.input.jobs.filter(x=>x.key===key),verdict=reviews.reviews.filter(x=>x.key===key),wires=request.input.candidates?.filter(x=>x.key===key)??[];
        if(!HEX.test(key)||source.length!==1||jobs.length!==1||verdict.length!==1||wires.length!==1)throw Error('candidate/review coverage is incomplete');
        const s=source[0],j=jobs[0],v=verdict[0];
        if(typeof j.sourceText!=='string'||typeof j.parentText!=='string'||!['warm','cold'].includes(j.tier)||!['manual','model','retained'].includes(s.source?.kind)||!s.source.model||hash(json(s.candidate))!==hash(json(wires[0])))throw Error('candidate binding or provenance unavailable');
        const candidateHash=hash(json(s.candidate));
        let candidateGeneration=generation;
        if(s.source.kind==='retained'){validateRetention(j,s.candidate,s.source,proofEvidence?.essentials);if(s.source.reason==='generation-output-truncated'){
          const bound=(rel,required=true)=>{const value=r.read(rel,required);proof[rel]=r.seen.get(rel);return value;};
          const prior=BASE+'/'+s.source.interruptionProof.attempt;for(const name of ['generated.json','candidate-sources.json','accepted.json','proof-review.json','reviewed.json'])if(bound(prior+'/'+name,false)!==null)throw Error('retention origin unexpectedly has a candidate/review');
          const reproduced=generationInterruptionProof(j,{claim:bound(prior+'/claim.json'),request:bound(prior+'/generation/reconstruction-generation-input.json'),output:bound(prior+'/generation/reconstruction-generation-output.json'),outcome:bound(prior+'/outcome.json')});if(json(reproduced)!==json(s.source.interruptionProof))throw Error('retention interruption proof differs');
        }}
        if(s.source.kind==='model'&&s.source.reusedFrom){
          const origin=s.source.generationToken;
          if(!/^[a-f0-9-]{36}$/.test(origin??'')||!HEX.test(s.source.repairHash??''))throw Error('invalid generation origin');
          const bound=rel=>{const value=r.read(rel);proof[rel]=r.seen.get(rel);return value;};
          const repairRel='_状态/运行时/reconstruction/jobs/'+key+'/repairs/'+s.source.repairHash+'.json',repair=bound(repairRel);
          if(r.seen.get(repairRel)!==s.source.repairHash||repair.schema!==2||repair.binding?.key!==key||repair.binding.parentHash!==hash(j.parentText)||repair.binding.personaHash!==claim.personaHash||repair.binding.model!==s.source.model||repair.origin?.token!==origin||repair.origin.source.author!==s.source.author||hash(json(repair.candidate))!==candidateHash)throw Error('reused candidate checkpoint mismatch');
          const originClaim=bound(BASE+'/'+origin+'/claim.json'),originSources=bound(BASE+'/'+origin+'/candidate-sources.json');
          candidateGeneration=bound(BASE+'/'+origin+'/generation/reconstruction-generation-input.json');
          const prior=originSources.find(x=>x.key===key);
          if(originClaim.personaHash!==claim.personaHash||originClaim.policyHash!==claim.policyHash||originClaim.model!==s.source.model||prior?.source?.kind!=='model'||prior.source.reusedFrom||prior.source.author!==s.source.author||hash(json(prior.candidate))!==candidateHash||!candidateGeneration.input?.jobs?.some(x=>x.key===key))throw Error('original generation binding mismatch');
        }
        const a=accepted.filter(x=>x.job?.key===key),failure=outcome.failures.find(x=>x.key===key),failed=!!failure;
        if(a.length>1||a.length&&failed)throw Error('contradictory recorded outcome');
        if(a.length&&(a[0].record?.text!==s.candidate.text||v.accept!==true||proofEvidence&&json(a[0].record.review)!==json(proofEvidence.normalized)))throw Error('accepted record differs from reviewed candidate');
        const actual=a.length?'accept':failed&&(proofEvidence?failure.errorKind==='RECONSTRUCTION_SEMANTIC_REJECTED'&&v.accept===false:failure.errorKind!=='INVALID_RECONSTRUCTION_REVIEW')?'reject':'unknown';
        const segmentData={reviewProtocol:claim.reviewProtocol??8,...proofEvidence?{reviewActualPromptHash:proofEvidence.reviewActualPromptHash}:{},policyHash:claim.policyHash,personaHash:claim.personaHash,reviewPromptHash:hash(request.system),route:budget.effectiveRoute??request.route,mode:s.source.kind,draftModel:s.source.model,generationPromptHash:candidateGeneration?hash(candidateGeneration.system):null};
        groupRows.push({id:hash(json([token,key,candidateHash,hash(json(v))])),attempt:token,key,sourceGroup:hash(json([libraryId,j.sourceText])),sourceHash:hash(j.sourceText),parentHash:hash(j.parentText),candidateHash,tier:j.tier,action:s.candidate.action,segment:hash(json(segmentData)),segmentData,currentPrompts:currentPrompts(segmentData),failedGates:Object.entries(v.checks??{}).filter(([,v])=>v?.ok===false).map(([k])=>k),...compressionEffect(j.parentText,s.candidate.text),actual,published:a.length?!!store?.records.some(record=>record.id===a[0].record.id):false});
      }
      for(const row of groupRows)cases.push({...row,evidence:{...proof}});
    }catch(e){issues.push({scope:prefix,reason:e.message});}
  }
  if(fs.existsSync(dir)&&json(fs.readdirSync(dir).sort())!==json(names))throw Error('attempt list changed during read');
  r.verify();
  const result={schema:1,evidenceSchema:2,at:new Date(now).toISOString(),assessorHash:ASSESSOR_HASH,libraryId,cases,issues,preparations,generationFailures,runtime,inspection:inspection?{current:inspection.current,assemblies:inspection.assemblies,complete:inspection.complete,total:inspection.total,issues:inspection.issues}:null,
    grouping:'Source-text hashes conservatively group repeat drafts/seeds/tiers. Group count does not prove statistical independence.'};
  return {...result,id:snapshotId(result)};
}

export function assessEvidence(snapshot,{judgments=null,declaration=null,live=snapshot,verifyFile=null,purpose='pipeline'}={}){
  if(!['pipeline','reviewer'].includes(purpose))throw Error('unknown acceptance purpose');
  if(snapshot.schema!==1||snapshot.id!==snapshotId(snapshot)||snapshot.libraryId!==live.libraryId)throw Error('snapshot identity/library mismatch');
  if(judgments&&(judgments.schema!==1||judgments.snapshotId!==snapshot.id||!Array.isArray(judgments.items)))throw Error('judgments belong to a different snapshot');
  const labels=new Map();
  for(const l of judgments?.items??[]){
    if(labels.has(l.caseId)||!snapshot.cases.some(c=>c.id===l.caseId)||!['accept','reject','unresolved'].includes(l.expected)||!l.author||!l.reason||!Number.isFinite(Date.parse(l.at))||typeof l.holdout!=='boolean'||!Array.isArray(l.categories)||l.categories.some(x=>!REVIEW_CHECKS.includes(x)))throw Error('invalid/duplicate human judgment');
    labels.set(l.caseId,l);
  }
  const groups=new Map(),stale=[],rows=[];
  if(snapshot.evidenceSchema===2)for(const p of [...snapshot.preparations,...snapshot.generationFailures]){
    if(!verifyFile||!Object.keys(p.evidence??{}).length||!Object.entries(p.evidence).every(([rel,h])=>(h===null||HEX.test(h??''))&&verifyFile(rel,h)))stale.push('pre-review:'+p.attempt);
  }
  for(const c of snapshot.cases){
    const valid=!!verifyFile&&Object.keys(c.evidence??{}).length>0&&Object.entries(c.evidence).every(([p,h])=>HEX.test(h??'')&&verifyFile(p,h));
    if(!valid)stale.push(c.id);
    const label=labels.get(c.id),expected=valid?(label?.expected??'unresolved'):'unresolved';
    const actual=valid?c.actual:'unknown';
    const classification=actual==='unknown'||expected==='unresolved'?'unresolved':actual===expected?(actual==='accept'?'correctAccept':'correctReject'):(actual==='accept'?'falseAccept':'falseReject');
    const row={id:c.id,segment:c.segment,sourceGroup:c.sourceGroup,actual,expected,classification,verified:valid,holdout:label?.holdout??false,categories:label?.categories??[],currentPrompts:currentPrompts(c.segmentData),mode:c.segmentData.mode,failedGates:c.failedGates??[],savedChars:c.savedChars??0,formatOnly:c.formatOnly??false,published:c.published??false};rows.push(row);
    if(!groups.has(c.segment))groups.set(c.segment,{segment:c.segment,configuration:c.segmentData,currentPrompts:row.currentPrompts,attempts:0,sourceGroups:new Set(),counts:{correctAccept:0,correctReject:0,falseAccept:0,falseReject:0,unresolved:0},knownAccept:0,knownReject:0});
    const g=groups.get(c.segment);g.attempts++;g.sourceGroups.add(c.sourceGroup);g.counts[classification]++;if(expected==='accept'&&actual!=='unknown')g.knownAccept++;if(expected==='reject'&&actual!=='unknown')g.knownReject++;
  }
  const segments=[...groups.values()].map(g=>({...g,sourceGroups:g.sourceGroups.size,falseAcceptRate:g.knownReject?g.counts.falseAccept/g.knownReject:null,falseRejectRate:g.knownAccept?g.counts.falseReject/g.knownAccept:null}));
  const runtime=live.runtime,drift=[];
  if(declaration){
    if(declaration.schema!==1||!declaration.author||!Number.isFinite(Date.parse(declaration.at))||declaration.libraryId!==live.libraryId||!declaration.expected||Object.keys(declaration.expected).some(k=>!['enabled','automatic','loadedCodeVersion'].includes(k)))throw Error('invalid declared operation state');
    for(const [field,expected]of Object.entries(declaration.expected)){
      const actual=field==='loadedCodeVersion'?live.inspection?.current?.deployment?.loadedVersion:runtime?.[field];
      if(actual===undefined||actual===null||actual!==expected)drift.push({field,expected,actual:actual??null});
    }
  }
  const checks=[];const add=(id,ok,reason)=>checks.push({id,status:ok?'observed':'missing-or-blocked',reason});
  add('evidence',snapshot.issues.length===0&&live.issues.length===0&&stale.length===0&&rows.length>0,'Evidence must be present, hash-bound and readable; missing evidence is unknown.');
  add('current-version',rows.length>0&&rows.every(r=>r.currentPrompts),'Old prompt/policy segments stay separate and cannot certify the current reviewer.');
  add('human-adjudication',rows.length>0&&rows.every(r=>r.classification!=='unresolved'),'Model accept/reject is not an independent audit judgment; attribution stays with the actual signer.');
  add('false-accept',rows.length>0&&rows.every(r=>r.classification!=='falseAccept'&&r.classification!=='unresolved'),'Unresolved samples do not count as zero false accepts.');
  add('false-reject',rows.length>0&&rows.every(r=>r.classification!=='falseReject'&&r.classification!=='unresolved'),'Useful compression must not be rejected merely for omitting optional detail.');
  const heldout=rows.filter(r=>r.verified&&r.holdout&&r.currentPrompts);
  if(purpose==='reviewer')add('reviewer-coverage',REVIEW_CHECKS.every(k=>heldout.some(r=>r.categories.includes(k)&&r.classification==='correctAccept')&&heldout.some(r=>r.categories.includes(k)&&r.classification==='correctReject'&&r.failedGates.includes(k))),'Frozen reviewer contrasts require positive and grounded negative coverage of all seven gates; not evidence of automatic generation.');
  else {
    const automatic=heldout.filter(r=>r.mode==='model');
    add('automatic-holdout',automatic.length>0&&automatic.every(r=>['correctAccept','correctReject'].includes(r.classification))&&REVIEW_CHECKS.every(k=>automatic.some(r=>r.categories.includes(k)&&r.classification==='correctAccept'))&&automatic.some(r=>r.classification==='correctAccept'&&r.published&&r.savedChars>0&&!r.formatOnly),'Ordinary frozen generation must be independently adjudicated and demonstrate safe positive compression. Naturally occurring defects count honestly; the generator need not manufacture every defect type. Reviewer seven-gate fault coverage is a separate required report.');
  }
  const injection=live.inspection?.assemblies?.filter(a=>a.status==='recorded-current-host'&&a.memory?.viewSchema===3&&a.memory.expressions?.some(e=>e.representationId))??[];
  if(purpose==='pipeline')add('real-injection',injection.length>0,'A current-host receipt must show a selected derived expression; this still does not prove model adoption.');
  if(purpose==='pipeline')add('declared-state',!!declaration&&drift.length===0&&runtime!==null,'Declared mode and actual mode must match.');
  if(purpose==='pipeline')add('loaded-code',live.inspection?.current?.deployment?.sourceMatchesLoaded===true,'Source and actually loaded runtime must match; installation alone is not activation.');
  const counts=runtime?Object.fromEntries(['PENDING','RUNNING','PAUSED','STALE'].map(k=>[k,runtime.queue.filter(x=>x.state===k).length])):null;
  return {schema:1,at:live.at,snapshotId:snapshot.id,assessorHash:ASSESSOR_HASH,snapshotAssessorHash:snapshot.assessorHash??null,mode:'read-only',purpose,overallReadiness:'not-evaluated',verdict:checks.every(x=>x.status==='observed')?'evidence-ready-for-human-review':'not-ready',automaticEnableAuthorized:false,
    runtime:runtime?{enabled:runtime.enabled,automatic:runtime.automatic,records:runtime.records,duePlanned:runtime.due,queue:counts}:null,
    sampleCount:rows.length,sourceGroups:new Set(rows.map(x=>x.sourceGroup)).size,segments,staleCases:stale,rows,checks,drift,generationFailures:live.generationFailures??[],issues:[...snapshot.issues,...live.issues],
    notice:'Scoped evidence report only. Both reviewer and pipeline reports plus current-host checks are required for an overall decision. No automatic enabling, confidence claim or behavioral certification. Old snapshots are historical evidence; current runtime is read separately.'};
}
export function renderAcceptance(report){
  const lines=['B3 只读验收报告',`范围：${report.purpose??'pipeline'}（单项报告不代表总体可开启）`,`生成：${report.at}`,`结论：${report.verdict==='not-ready'?'证据尚不足':'证据可提交人工复核'}（不会自动开关）`];
  if(report.runtime){const r=report.runtime;lines.push(`运行：enabled=${r.enabled}，automatic=${r.automatic}；派生记录 ${r.records}`,`到期规划 ${r.duePlanned}；待办 ${r.queue.PENDING} / 运行 ${r.queue.RUNNING} / 暂停 ${r.queue.PAUSED} / 陈旧 ${r.queue.STALE}`);}else lines.push('运行状态不可探测，详见原因。');
  lines.push(`审核尝试 ${report.sampleCount}；来源组 ${report.sourceGroups}（不等于统计独立样本）`);
  if(report.generationFailures?.length)lines.push(`生成阶段失败 ${report.generationFailures.length} 次（机械拒收或输出截断，未进入语义审核，不计作审核正确拒绝）`);
  for(const s of report.segments)lines.push(`版本段 ${s.segment.slice(0,12)}：${s.attempts} 次 / ${s.sourceGroups} 来源；正确放行 ${s.counts.correctAccept} / 正确拒绝 ${s.counts.correctReject} / 误放 ${s.counts.falseAccept} / 误拒 ${s.counts.falseReject} / 未裁定 ${s.counts.unresolved}`);
  const names={'evidence':'证据完整与哈希','current-version':'当前审核版本','human-adjudication':'主审裁定完整','false-accept':'误放核验','false-reject':'误拒核验','automatic-holdout':'正常生成留出验收','reviewer-coverage':'独立审核七门对照','real-injection':'真实派生表达注入','declared-state':'文档声明与实际开关','loaded-code':'源码与宿主实载一致'};
  for(const c of report.checks)lines.push(`${c.status==='observed'?'已观察':'待补'}：${names[c.id]}`);
  for(const d of report.drift)lines.push(`状态漂移：${d.field}，声明 ${JSON.stringify(d.expected)}，实际 ${JSON.stringify(d.actual)}`);
  for(const i of report.issues)lines.push(`不可探测：${i.scope} · ${i.reason}`);
  lines.push('长期人格效果另行观察；暂停不自动重排，缺证据不按零错误处理。');return lines.join('\n')+'\n';
}
export async function cli(args=process.argv.slice(2)){
  if(args.includes('--help')){if(args.length!==1)throw Error('--help takes no other arguments');return 'node _状态/tools/reconstruction-acceptance.mjs collect|report [--root ABS] [--snapshot REL] [--judgments REL] [--declaration REL] [--purpose pipeline|reviewer] [--text]\nOnly reads evidence; output is stdout. collect emits a hash-bound metadata snapshot.\n';}
  const [command,...rest]=args;if(!['collect','report'].includes(command))throw Error('expected collect or report; use --help');
  const opt={};for(let i=0;i<rest.length;i++){if(rest[i]==='--text'){if(opt.text)throw Error('duplicate --text');opt.text=true;continue;}const key={'--root':'root','--snapshot':'snapshot','--judgments':'judgments','--declaration':'declaration','--purpose':'purpose'}[rest[i]];if(!key||opt[key]||!rest[i+1]||rest[i+1].startsWith('--'))throw Error('invalid or missing option');opt[key]=rest[++i];}
  if(command==='collect'&&(opt.text||opt.snapshot||opt.judgments||opt.declaration||opt.purpose))throw Error('collect accepts only --root');
  const root=path.resolve(opt.root??ROOT),live=collectEvidence(root);if(command==='collect')return json(live);
  const r=reader(root),snapshot=opt.snapshot?r.read(opt.snapshot):live,judgments=opt.judgments?r.read(opt.judgments):null,declaration=opt.declaration?r.read(opt.declaration):null;
  const verifyFile=(rel,digest)=>{try{r.read(rel,digest!==null);return r.seen.get(rel)===digest;}catch{return false;}};
  const report=assessEvidence(snapshot,{judgments,declaration,live,verifyFile,purpose:opt.purpose??'pipeline'});r.verify();return opt.text?renderAcceptance(report):json(report);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))cli().then(x=>process.stdout.write(x)).catch(e=>{process.stderr.write('ACCEPTANCE_UNAVAILABLE '+e.message+'\n');process.exitCode=1;});

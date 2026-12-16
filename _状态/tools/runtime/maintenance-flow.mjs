import {anchorReviewTargets,ANCHOR_DRAFT_SCHEMA} from './fuzzy-anchors.mjs';
import {CHANNEL_POLICY} from './qq-channel.mjs';
import {modelInput,DRAFT_SYSTEM,REVIEW_SYSTEM} from './prompts.mjs';
import {resolveCitationRefs,resolveIncidentRefs,resolveGeneratedAnchorText,generationRepairGuide,validateGroundedVerdict,reviewEvidenceGuide,groupCitationSpeakers,groupAttributionGuide,REVIEW_MACHINE_CHECKS} from './maintenance-output.mjs';

const deferred=reason=>{throw Object.assign(Error('maintenance needs specific historical evidence: '+reason+'; no guessed history, empty substitute or automatic acceptance'),{code:'CONTEXT_LIMIT'});};
const recoveryField=/^(?:review|events|patterns|observations|aboutYou|relation)(?:\[\d{1,3}\]|\.(?:incident|incidentRef|citations|seq|quote|memory|text|type|arousal|direction|topics|anchors|schema|event|attitude|details|warm|keywords|anchorHold|evidence|hasOutcome|confirmed|corrected|delta|why|key|trait|polarity|result|scenario|userSeq|assistantSeq|reason|reminded))*$/;

function recoverySource(batch,excerpt){
  if(typeof excerpt?.quote!=='string'||!excerpt.quote.trim())return null;
  const m=batch.messages.find(row=>row.seq===excerpt.seq&&row.role===excerpt.role);
  if(m?.role==='assistant'&&m.text.includes(excerpt.quote))return {seq:m.seq,role:m.role};
  if(m?.role!=='user'||!Array.isArray(m.speakers))return null;
  const index=m.speakers.findIndex((s,i)=>'u'+m.seq+'.s'+i===excerpt.speakerRef&&s.speakerId===excerpt.speakerId&&s.text.includes(excerpt.quote));
  return index<0?null:{seq:m.seq,role:m.role,speakerRef:'u'+m.seq+'.s'+index,speakerId:m.speakers[index].speakerId};
}

// A located, explicit group recovery starts from the frozen evidence. The
// scheduler archives the full earlier drafts and findings for audit. Only
// independently resolvable pointers from those findings belong in this input.
function sourceRecoveryRevision(batch,revision){
  const checks=[];
  const findings=revision.semanticFeedback?.findings;
  for(const finding of Array.isArray(findings)?findings.slice(0,8):[]){
    if(typeof finding?.path!=='string'||finding.path.length>180||!recoveryField.test(finding.path))continue;
    const sources=Array.isArray(finding.evidence)?finding.evidence.slice(0,6).map(e=>recoverySource(batch,e)).filter(Boolean):[];
    // Legacy findings can repeat disputed draft text. Carry only their verified
    // locations. Current field-level findings are the source of repair feedback.
    const concise=typeof finding.reason==='string'&&Object.keys(finding).every(k=>k==='path'||k==='reason');
    checks.push({path:finding.path,sources,...(concise?{reason:finding.reason.slice(0,1000)}:{})});
  }
  return {sourceGroundedRegeneration:true,checks,sourceCheckNote:typeof revision.sourceCheckNote==='string'?revision.sourceCheckNote.slice(0,1200):undefined,
    task:'从本批完整原文重新提取值得记住的事件。checks 是上一份被拒稿的问题位置及可重查的原文行；sourceCheckNote 是核查线索。先辨认引用里的转述、每位成员本人的话以及助手自己的回复，再核事实、先后和施受方向；当前人格可独立生成主观短评，分别写正文、温档、冷档。'};
}

function lookupRequest(value,batch){
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,'historyRequest'))return null;
  const r=value.historyRequest,allowed=new Set((batch.messages??[]).filter(m=>m.role==='user').map(m=>m.seq));
  if(Object.keys(value).length!==1||!r||Array.isArray(r)||typeof r!=='object'||Object.keys(r).some(k=>!['scope','query','reason','userSeqs'].includes(k))||!['memory','rules','relation'].includes(r.scope)||typeof r.query!=='string'||!r.query.trim()||r.query.length>160||typeof r.reason!=='string'||!r.reason.trim()||r.reason.length>500||!Array.isArray(r.userSeqs)||!r.userSeqs.length||r.userSeqs.length>6||r.userSeqs.some(s=>!allowed.has(s)))deferred('invalid bounded lookup request or non-current source anchor');
  return r;
}
// One optional historical lookup per phase. It is an explicit model decision,
// not a keyword router silently withholding old records or widening evidence.
// Invocation/audit directories are supplied by the host; raw responses survive.
export async function runMaintenancePhase(kind,input,invoke){
  if(!['generation','review'].includes(kind))throw Error('invalid maintenance phase');
  const locatedGroup=input.batch.transport?.kind==='qq-channel'&&input.batch.transport.group===true&&input.revision?.sourceGroundedRegeneration===true;
  const revision=locatedGroup?(kind==='generation'?sourceRecoveryRevision(input.batch,input.revision):null):input.revision;
  function dataFor(request){
    const data=JSON.parse(modelInput({...input,revision,historyRequest:request,includeCitationCatalog:kind==='generation'}));
    if(request){const found=data.historyLookup;if(request.scope==='memory'&&!found.matchedMemories||request.scope==='rules'&&!found.matchedRules||request.scope==='relation'&&!found.relationAvailable)deferred('lookup returned no matching '+request.scope+' records');}
    return data;
  }
  let request=null;
  for(let pass=0;pass<2;pass++){
    const data=dataFor(request);
    const targets=kind==='review'?anchorReviewTargets(input.draft,{batch:input.batch}):[];
    const responseContract={accept:{requiredFields:['accept','reason']},reject:{requiredFields:['accept','reason','findings'],findingFields:['path','reason']}};
    const payload=kind==='generation'?{...data,generationContract:{schema:ANCHOR_DRAFT_SCHEMA,anchorSchema:2,anchorSerialization:'For a memory with anchors, prefer omitting memory.text. The host forms it exactly as event + attitude + details.join("") before all original machine and independent semantic checks. If text is supplied it must already match verbatim; contradictory text is rejected, never repaired. Every new non-null memory needs anchors.schema:2.',evidenceFields:['hasOutcome','confirmed','corrected'],correctionRule:'Mark corrected=true for corrections, including an assistant admitting or fixing its own mistake. Both attitude fields are for feelings only. Put supported actions, promises and corrections in factual anchors with evidence. Never invent them.',evidenceRule:'Every non-null memory must explicitly supply all three JSON booleans, independently judged from this fixed evidence. Do not omit, coerce or default them.'}}:{data,draft:input.draft,machineValidation:REVIEW_MACHINE_CHECKS,reviewEvidenceGuide:reviewEvidenceGuide(input.batch,input.draft),anchorPreviews:targets,...(input.formatFeedback?{formatFeedback:input.formatFeedback}:{}),responseContract};
    if(kind==='review')responseContract.sourceMeaning='分别核事实归属与人格主观印象。若混淆了说话人、承诺和结果或虚构已发生的事，写明具体字段及理由。';
    if(kind==='generation'&&typeof input.revision?.feedback==='string'&&input.revision.feedback.startsWith('generation response is not one valid JSON object:')){
      payload.generationContract.jsonSyntaxRetry='从固定原证据重新输出完整对象。每条 event 先写完 memory，再写完 citations 数组，最后写标量 incident 或 incidentRef；这样最后一个引号后只用一个 } 结束本事件。两个事件的边界如 …"incident":"甲"},{"memory":…，末条如 …"incident":"乙"}]。这里省略号及甲乙只是结构示意。字符串内的标点仍是原文。保留有据的事件和引用，不能靠删成空数组来过格式。';
    }
    if(kind==='generation')Object.assign(payload.generationContract,{
      sourceMeaning:'每一档都保留原话里事情的状态和施受方向。计划、意向、建议、估计或玩笑只有另有本事件结果证据才可写成已经发生。分别核对行为人、接受者及其各自对应的对象，压缩时也要保留足以辨清原意的词。',
      eventSerialization:'建议每个 event 依次写 memory、citations、incident（引用旧事件时末项改为 incidentRef）。最后一个字段是字符串，结束引号后用一个 } 结束本事件，然后写下一事件的逗号或结束 events 的 ]。',
      incidentIdentity:data.incidentCatalog.rows.length?'明确改掉旧习惯也是该习惯的新版本：复用原 incidentRef，memory.attitude 写 changed。单次破例另起 incident，不改原习惯。其余同一旧事复用 incidentRef，新事件使用 incident。':'本次 incidentCatalog.rows 为空，所有事件都没有可用的 incidentRef。新事件以本批证据命名 incident；若必须厘清与旧事是否相同，走既有 historyRequest 查询，不编旧标识、不以改名代替查证。',
      observationFields:{required:['key','result','scenario','userSeq','assistantSeq','quote','reason','reminded'],reminded:'Explicit JSON boolean from actual reminder evidence, including not-assessed; no omission, coercion or default.'},
      citationFields:{reference:['seq','quoteRef'],literal:['seq','quote'],preferredForm:data.citationCatalog.omitted?'literal':'either',rule:'目录只列本次实际收录的引用。目录有省略时优先用 {seq,quote}，从本批 user 的单行原话逐字复制；群消息只取对应 speakers[].text。只有 citationCatalog.rows 同 seq、同原话已印出完整 quoteRef 时才能逐字照抄全部后缀。不要从 seq、speakerRef、行序号或相邻项拼造，不能加标签、跨发言人拼接，也不要混写 quote 和 quoteRef。'},
      anchorEvidence:'原话有条件时，摘要若继续主张该动作，须保留会改变结论的条件。只留讨论主题可以省去整项承诺。核对摘要实际保留的动作、请求与结果；主观印象由①生成，不需助手以前说过相同的话。citations 只引用真人本人发言。',
      repairContextRule:locatedGroup?'重新阅读 evidence.messages，按 revision.checks 与 sourceCheckNote 提示定位；每个观点仍须由原件本身证明，并经独立审核。':'Keep the latest format diagnosis and the prior same-evidence semanticFeedback in view. lastValidatedDraft is only a machine-validated candidate, never an approval or new evidence. Check all claims against the fixed source; independent review is still mandatory.',
      relationEvidence:{zero:'delta=0 requires citations:[] and an evidence-based why; no artificial relationship gain.',nonzero:'delta!=0 requires incident and 1-12 literal current-user citations INSIDE relation.citations. Event citations are not inherited; use current citationCatalog quoteRef or exact quotes. Independent review still checks whether the change is justified.'},
      timelessNarrative:'All anchors.event/attitude/details/warm/keywords and any explicit memory.text avoid unquoted relative-time tokens. Paired quotation marks may retain verbatim words; citations.quote stays verbatim.',
      previousCandidateIssues:generationRepairGuide(revision?.previousDraft,input.batch)
    });
    if(input.batch.transport?.kind==='qq-channel'){
      const attributionRule='groupAttribution 按本批 seq 排列。每个事件分别核热档、温档、冷关键词的动作、说话人和先后。写“我说/我接话”要回到 role=assistant 的明确发言；role=user 中的每行归对应群友，speakerRows 是该 seq 的行数（从 s0 起）。发图、转述、询问、答应分别按原意，单凭这些不能推成亲自创作或完成。索引仅列附近行和有限节选，省略或邻近均不能证明归属，须读 evidence.messages 原文。把“我曾答应/拒绝/说过”作为事实核实。主观短评及情绪色彩由①自由生成，不能冒认群友发言或感受。';
      if(kind==='review'){
        responseContract.groupAttributionRule=attributionRule;
        responseContract.groupSubjects='核清保留事件的行为人。第三人称明确写某位群友的行为时，核对该成员的原话；即使整条记忆有助手的第一人称态度，也不能把群友的行为读成助手自认。另行核对助手自述的部分及其本人证据。';
        // Keep a disambiguating host quoteRef in storage and in the source guide only.
        payload.draft={...input.draft,events:input.draft.events.map(event=>({...event,citations:event.citations.map(({seq,quote})=>({seq,quote}))}))};
        responseContract.groupCitations='草稿引用只写 {seq,quote}。按 citationSpeakers 的匹配行核对原话，若有多个匹配再辨别直接发言与转述；不可因缺少行号或 contextSeqs 列了整包消息而拒绝。';
      }else{
        const events=revision?.previousDraft?.events;
        payload.generationContract.groupAttribution=groupAttributionGuide(input.batch,events);
        payload.generationContract.groupAttributionRule=attributionRule;
        payload.generationContract.groupSpeakerRule='同一 seq 可含多位群友，先按 evidence.messages[].speakers 逐行核对 speakerId 和原话。旧拒稿是待核实的意见：归属结论与固定原证据矛盾时，以实际发言行为准。同句出现在多行时，优先选择实际发言行的目录 quoteRef；仅有短句且无经核实的位置时保留歧义，不能凭昵称或 seq 猜人。';
        if(Array.isArray(events))payload.generationContract.previousCitationSpeakers=events.flatMap((event,eventIndex)=>{
          const citations=groupCitationSpeakers(input.batch,event?.citations,{previousDraft:true});
          return citations.length?[{eventIndex,citations}]:[];
        });
      }
    }
    const value=await invoke({kind,system:(kind==='generation'?DRAFT_SYSTEM:REVIEW_SYSTEM)+(input.batch.transport?.kind==='qq-channel'?'\n'+CHANNEL_POLICY:''),input:payload,pass});
    if(value&&typeof value==='object'&&Object.hasOwn(value,'defer'))deferred(String(value.defer).slice(0,500));
    const wanted=lookupRequest(value,input.batch);
    if(wanted){if(pass)deferred('one historical lookup per phase exhausted');request=wanted;continue;}
    if(kind==='generation'){
      // A corrected incident can be named by its verified reference. The host
      // resolves its original identity after the model has finished reading.
      const catalog={...data.incidentCatalog,rows:data.incidentCatalog.rows.map(row=>row.reviewedDescription===undefined?row:
        {...row,incident:input.snapshot.incidentLabels?.[row.incidentId]})};
      return resolveGeneratedAnchorText(resolveCitationRefs(input.batch,resolveIncidentRefs(value,catalog)));
    }
    validateGroundedVerdict(value,{draft:payload.draft});
    return value;
  }
  deferred('no final draft or independent verdict');
}

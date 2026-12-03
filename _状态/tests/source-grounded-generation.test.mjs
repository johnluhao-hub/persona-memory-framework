import test from 'node:test';
import {hash} from '../tools/runtime/storage.mjs';
import assert from 'node:assert/strict';
import {runMaintenancePhase} from '../tools/runtime/maintenance-flow.mjs';

const speakers=[{speakerId:'101',speakerName:'甲',text:'我以前只见过纸船。'},{speakerId:'102',speakerName:'乙',text:'那是木船。'}];
const batch={id:'synthetic-batch',sessionId:'current',transport:{kind:'qq-channel',group:true},messages:[
  {seq:1,role:'user',text:speakers.map(s=>s.text).join('\n'),speakers},{seq:2,role:'assistant',text:'我看到了一只小鸟。'}
]};
const old={id:'m1',text:'旅行时去过月光码头',type:'shi',arousal:'中',direction:'中',incidentId:hash('月光码头'),sourceSession:'old',attitudeVersion:1,lastSeen:'2026-01-01',citations:[{seq:1,quote:'月光码头'}],evidence:{hasOutcome:false,confirmed:false,corrected:false}};
const snapshot={entries:[old],relation:null,reflections:{events:{},patterns:{}},state:{relationEffects:{}}};
const candidate={schema:1,review:'本次独立生成的事件',events:[{incident:'本次讨论',citations:[{seq:1,quote:'那是木船。'}],memory:null}],patterns:[],observations:[],relation:{delta:0,why:'本批未体现关系变化',citations:[]}};
const revision={sourceGroundedRegeneration:true,sourceCheckNote:'核对序号1与2的发言人',feedback:'诊断旧草稿里的虚构句子',
  previousDraft:{...candidate,review:'旧候选正文误写内容'},lastValidatedDraft:{...candidate,review:'旧校验候选正文误写内容'},
  semanticFeedback:{reason:'旧驳回意见中的复述',findings:[{
    path:'events[0].memory.text',claim:'旧草稿声称自己观察到的事',reason:'旧指控的详细复述',
    comparison:{criterion:'meaning',sourceMeaning:'旧指控的来源解释',draftMeaning:'旧指控的草稿解释'},
    evidence:[{seq:1,role:'user',speakerRef:'u1.s0',speakerId:'101',quote:'以前只见过纸船'},
      {seq:1,role:'user',speakerRef:'u1.s0',speakerId:'102',quote:'那是木船'},{seq:2,role:'assistant',quote:'虚构引语'},
      {seq:2,role:'assistant',quote:'看到了一只小鸟'}]},
    {path:'events[0].旧句夹在路径里',evidence:[]}]}
};
const base={batch,snapshot,persona:'合成人格',revision};

test('explicit source-grounded group generation starts from the original source on both passes; the independent reviewer gets only the newly submitted candidate',async()=>{
  const before=JSON.stringify(base),forbidden=[revision.feedback,revision.previousDraft.review,revision.lastValidatedDraft.review,revision.semanticFeedback.reason,
    revision.semanticFeedback.findings[0].claim,revision.semanticFeedback.findings[0].reason,...Object.values(revision.semanticFeedback.findings[0].comparison).slice(1),'虚构引语','旧句夹在路径里'];
  let calls=0;
  const result=await runMaintenancePhase('generation',base,async({input,pass})=>{
    calls++;
    assert.deepEqual(input.evidence,batch);
    assert.deepEqual(input.revision.checks,[{path:'events[0].memory.text',sources:[{seq:1,role:'user',speakerRef:'u1.s0',speakerId:'101'},{seq:2,role:'assistant'}]}]);
    assert.equal(input.revision.sourceCheckNote,revision.sourceCheckNote);
    assert.equal(input.generationContract.previousCitationSpeakers,undefined);
    assert.deepEqual(input.generationContract.previousCandidateIssues,[]);
    for(const token of forbidden)assert.equal(JSON.stringify(input).includes(token),false);
    if(!pass)return {historyRequest:{scope:'memory',query:'月光码头',reason:'核对另一件旧事',userSeqs:[1]}};
    assert.ok(input.historyLookup.matchedMemories>0);
    return candidate;
  });
  assert.equal(calls,2);
  assert.deepEqual(result,candidate);
  await assert.rejects(runMaintenancePhase('review',{...base,draft:result},async({input})=>{
    assert.deepEqual(input.draft,candidate);
    assert.deepEqual(input.data.evidence,batch);
    assert.equal(input.data.revision,null);
    for(const token of [...forbidden,revision.sourceCheckNote])assert.equal(JSON.stringify(input).includes(token),false);
    return {accept:false,reason:'缺少原文',findings:[{path:'review',claim:candidate.review,reason:'无据',evidence:[{seq:1,role:'user',quote:'虚构引语'}]}]};
  }),/requires a draft field path/);
  assert.equal(JSON.stringify(base),before);
});

test('ordinary group revisions and private maintenance keep their existing candidate and diagnostic inputs',async()=>{
  for(const args of [{...base,revision:{...revision,sourceGroundedRegeneration:false}},
    {...base,batch:{...batch,transport:{kind:'qq-channel',group:false}}},
    {...base,batch:{...batch,transport:{kind:'desktop'}}}]){
    await runMaintenancePhase('generation',args,async({input})=>{
      assert.deepEqual(input.revision,args.revision);
      return candidate;
    });
  }
});

test('an old D-162 group flag follows the same one-generation, whole-draft review path',async()=>{
 const retired={...base,revision:{...revision,groupEventGeneration:true,groupStageFeedback:{stage:'event-1'}}};
 const calls=[];
 const invoke=async request=>{
   calls.push(request.kind);
   assert.equal(request.auditSlot,undefined);
   assert.equal(request.input.stageContract,undefined);
   assert.equal(request.input.groupSentenceBindings,undefined);
   return request.kind==='generation'?candidate:{accept:true,reason:'合成独立复核通过'};
 };
 const d=await runMaintenancePhase('generation',retired,invoke);
 await runMaintenancePhase('review',{...retired,draft:d},invoke);
 assert.deepEqual(calls,['generation','review']);
});

test('source-only regeneration retains a current concise finding without forwarding an old draft',async()=>{
 const finding={path:'events[0].incident',reason:'发言人实际是群成员。'};
 const rev={...revision,semanticFeedback:{findings:[finding]}};
 await runMaintenancePhase('generation',{...base,revision:rev},async request=>{
   assert.deepEqual(request.input.revision.checks,[{...finding,sources:[]}]);
   assert.equal(request.input.revision.previousDraft,undefined);
   return candidate;
 });
});

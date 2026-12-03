import test from 'node:test';import assert from 'node:assert/strict';
import {literalBudgetLowerBound,verbatimBudget,validateRetention,validateCandidate,protectedPhrases,reconstructionInput,CANDIDATE_CONTRACT_HASH} from '../tools/runtime/reconstruction.mjs';
import {essentialWork,essentialRequest,emptyProofState} from '../tools/runtime/reconstruction-proof-state.mjs';
import {guardedInput,decodeGuarded,mergeConservativeGuarded,bindRequirements,validateConservativeText} from '../tools/runtime/reconstruction-proof.mjs';

test('literal lower bound handles repeated, contained, overlapping and Unicode phrases soundly',()=>{
 assert.equal(literalBudgetLowerBound(['甲乙','甲乙','乙']),2);
 assert.equal(literalBudgetLowerBound(['甲乙','乙丙']),3);
 assert.equal(literalBudgetLowerBound(['😀甲','甲乙']),3);
 assert.equal(literalBudgetLowerBound([]),0);
 const strings=[];for(let n=1;n<=3;n++)for(let mask=0;mask<2**n;mask++)strings.push(Array.from({length:n},(_,i)=>(mask>>i)&1?'b':'a').join(''));
 for(let i=0;i<strings.length;i++)for(let j=i;j<strings.length;j++)for(let k=j;k<strings.length;k++){
  const q=[strings[i],strings[j],strings[k]],bound=literalBudgetLowerBound(q);let shortest=null;
  for(let n=1;n<=9&&shortest===null;n++)for(let mask=0;mask<2**n;mask++){const s=Array.from({length:n},(_,x)=>(mask>>x)&1?'b':'a').join('');if(q.every(t=>s.includes(t))){shortest=n;break;}}
  assert.ok(bound<=shortest,JSON.stringify({q,bound,shortest}));
 }
});
test('infeasible literal requirements prove zero-saving retention, never bypass review or invent savings',()=>{
 const job={key:'a'.repeat(64),tier:'cold',parentText:'我很喜欢这段细致认真而又温柔体贴的陪伴，也非常珍惜那份不催促不索取又愿意等待我慢慢整理思绪的耐心。'};
 const proof=verbatimBudget(job);assert.ok(proof.impossible);assert.ok(proof.lowerBoundChars>45);
 const candidate={key:job.key,action:'NO_CHANGE',text:job.parentText,anchors:[],omitted:[],reason:'test'},source={kind:'retained',model:'host-exact-parent',reason:'verbatim-budget-impossible',failedAttempts:0,budgetProof:proof};
 assert.doesNotThrow(()=>validateRetention(job,candidate,source));
 assert.throws(()=>validateRetention(job,{...candidate,text:'我很开心。'},source));
 assert.throws(()=>validateRetention(job,candidate,{...source,budgetProof:{...proof,lowerBoundChars:999}}));
 assert.throws(()=>validateRetention({...job,parentText:'我有点开心。'},{...candidate,text:'我有点开心。'},source));
});
test('budget does not declare semantic compression feasible just because literal lower bound fits',()=>{
 const p=verbatimBudget({parentText:'她陪我整理画稿，我有点开心。',tier:'cold'});assert.equal(p.impossible,false);assert.equal(p.semanticFeasibility,'unknown');
});
test('generator receives measured prior output and literal residual budget without answer leakage',()=>{
 const j={key:'a'.repeat(64),parentText:'她陪我整理画稿，我有点开心。',tier:'cold'},repair={wire:{segments:['😀甲','乙']},issues:[{gate:'format',reason:'bad length'}]},v=reconstructionInput(j,null,repair);
 assert.equal(v.previousMeasurements.codepoints,3);assert.ok(v.verbatimBudget.lowerBoundChars>0);assert.equal(v.verbatimBudget.semanticFeasibility,'unknown');assert.ok(!JSON.stringify(v).includes('gold'));
});
test('recheck states complete output IDs and own structural errors without exposing peer answers',()=>{
 const job={key:'a'.repeat(64),parentText:'他陪我看画展；我拿小蜗牛打趣他走得慢；她整理桌面。',tier:'cold'};job.sourceText=job.parentText;const state=emptyProofState(job,'b'.repeat(64)),input=guardedInput({parent:job.parentText,tier:job.tier,candidateContractHash:CANDIDATE_CONTRACT_HASH});
 const wire={schema:4,key:input.key,units:input.units.map(u=>({id:u.id,status:'decided',keep:u.quote,basis:'peer-secret'}))};state.rounds=[{left:{wire:{...wire,units:wire.units.slice(0,1)},error:null},right:{wire,error:null}}];
 const work=essentialWork(job,state),left=essentialRequest(work,'left'),right=essentialRequest(work,'right');
 for(const req of [left,right]){assert.match(req.system,/完整输出/);assert.match(req.system,new RegExp(input.units.map(u=>u.id).join('.*')));assert.ok(!req.system.includes('peer-secret'));assert.deepEqual(req.input,input);}
 assert.match(left.system,/missing/);assert.ok(!right.system.includes('missing='));
 assert.throws(()=>decodeGuarded({parent:job.parentText,tier:job.tier,candidateContractHash:CANDIDATE_CONTRACT_HASH},state.rounds[0].left.wire),/missing/);
});

test('disputed material is retained from both literal outputs, never resolved by dropping a side',()=>{
 const c={parent:'她送我三枚胸针。',tier:'cold',candidateContractHash:CANDIDATE_CONTRACT_HASH},input=guardedInput(c),make=keep=>({schema:4,key:input.key,units:[{id:'p0',status:'decided',keep,basis:'test'}]});
 const left=make('她送我胸针。'),right=make('她送我三枚。'),before=JSON.stringify([left,right]),e=mergeConservativeGuarded(c,left,right);
 assert.equal(e.resolution,'retain-disputed');assert.equal(e.requirements.map(x=>x.quote).join(''),'她送我三枚胸针。');assert.equal(JSON.stringify([left,right]),before);
 assert.equal(bindRequirements(c,{...e,requirements:[]}).required.map(x=>x.quote).join(''),'她送我三枚胸针。');
 assert.throws(()=>bindRequirements(c,{...e,binding:'f'.repeat(64)}));
 right.units[0].status='uncertain';assert.throws(()=>mergeConservativeGuarded(c,left,right),/decided/);
 right.units=[];assert.throws(()=>mergeConservativeGuarded(c,left,right),/coverage/);
});
test('recognized evidence clauses keep action and object before semantic review can approve',()=>{
 for(const [parent,good,bad] of [
  ['我重读代码认了错，发现映射缺项；桌旁摆着三只杯子。','我重读代码认了错，发现映射缺项。','我重读认了错，发现映射缺项。'],
  ['她核对账本发现记反；窗边摆着四只杯子。','她核对账本发现记反。','她核对后发现记反。'],
  ['我查维修单找到遗漏；桌边换过几只盒子。','我查维修单找到遗漏。','我查后找到遗漏。'],
  ['我测电压找到松动处；旁边摆了三张纸。','我测电压找到松动处。','我测后找到松动处。']
 ]){const job={key:'fixture',parentText:parent,sourceText:parent,tier:'warm'},make=text=>({key:job.key,action:'REWRITE',text,anchors:[],omitted:[],reason:'test'});assert.ok(protectedPhrases(job).phrases.some(p=>p.kinds.includes('evidence-source')));assert.doesNotThrow(()=>validateCandidate(job,make(good)));assert.throws(()=>validateCandidate(job,make(bad)),e=>e.code==='RECONSTRUCTION_PROTECTED_PHRASE');}
});
test('conservative union binds literal requirements to budget, candidate and retention proof',()=>{
 const parent='她整理书柜并依次登记旧书的作者书名页数出版年份分类折页备注借还日期与借阅记录，窗边摆着九只银灰色杯子。',c={parent,tier:'cold',candidateContractHash:CANDIDATE_CONTRACT_HASH},input=guardedInput(c),make=strip=>({schema:4,key:input.key,units:input.units.map(u=>({id:u.id,status:'decided',keep:strip?u.quote.replace('九只银灰色',''):u.quote,basis:'synthetic'}))});
 const proof=mergeConservativeGuarded(c,make(false),make(true)),job={key:'x',parentText:parent,sourceText:parent,tier:'cold'},budget=verbatimBudget(job,proof);assert.ok(budget.impossible);assert.equal(budget.essentialBinding,proof.binding);
 assert.throws(()=>validateConservativeText({...c,candidate:parent.replace('借阅记录','记录')},proof),/conservative essential/);assert.doesNotThrow(()=>validateConservativeText({...c,candidate:parent},proof));
 const candidate={key:'x',action:'NO_CHANGE',text:parent,anchors:[],omitted:[],reason:'test'},source={kind:'retained',model:'host-exact-parent',reason:'verbatim-budget-impossible',failedAttempts:0,budgetProof:budget};assert.doesNotThrow(()=>validateRetention(job,candidate,source,proof));assert.throws(()=>validateRetention(job,candidate,source));
 const prepared=reconstructionInput(job,null,null,proof);assert.ok(prepared.conservativePhrases.some(q=>q.includes('借阅记录')));assert.equal(prepared.verbatimBudget.essentialBinding,proof.binding);
});

 test('relational gestures preserve written framing and actor; unrelated props can still fade',()=>{
 const parent='他建议改画稿；括号里写了个捏脸动作；桌边放着两只蓝杯。',job={key:'gesture',parentText:parent,sourceText:parent,tier:'warm'},make=text=>({key:job.key,action:'REWRITE',text,anchors:[],omitted:[],reason:'test'});
 assert.ok(protectedPhrases(job).phrases.some(p=>p.kinds.includes('relational-gesture')&&p.quote==='括号里写了个捏脸动作'));
 assert.doesNotThrow(()=>validateCandidate(job,make('他建议改画稿；括号里写了个捏脸动作。')));
 for(const bad of ['他建议改画稿。','他建议改画稿；他捏了我的脸。','他建议改画稿；捏脸动作。'])assert.throws(()=>validateCandidate(job,make(bad)),e=>e.code==='RECONSTRUCTION_PROTECTED_PHRASE');
 });

test('literal gap proposal preserves Unicode and overlapping conservative spans without rewriting text',async()=>{
 const {literalLayout,decodeCandidate,reconstructionInput}=await import('../tools/runtime/reconstruction.mjs');
 const job={key:'a'.repeat(64),tier:'warm',parentText:'她送我😀胸针，我有点开心，也怕弄丢。',conservativePhrases:['她送我😀胸针','送我😀胸针']};const l=literalLayout(job);assert.deepEqual(l.fixed,[job.parentText]);assert.deepEqual(l.gaps,['','']);assert.equal(l.fixedChars,l.fixed.reduce((n,t)=>n+[...t].length,0));assert.equal(l.freeChars,[...job.parentText].length-l.fixedChars);
 const wire={key:job.key,action:'REWRITE',gaps:l.gaps};assert.equal(decodeCandidate(job,wire).text,job.parentText);assert.throws(()=>decodeCandidate(job,{...wire,gaps:[]}));assert.throws(()=>decodeCandidate(job,{...wire,gaps:[...l.gaps,'extra']}));assert.throws(()=>decodeCandidate(job,{...wire,gaps:l.gaps.map(()=>({ref:'fake'}))}));assert.throws(()=>decodeCandidate(job,{...wire,reason:'not allowed'}));assert.throws(()=>decodeCandidate(job,{...wire,gaps:l.gaps.map((x,i)=>i?'': '长'.repeat(81))}));assert.throws(()=>decodeCandidate(job,{...wire,action:'NO_CHANGE'}));assert.equal(decodeCandidate(job,{key:job.key,action:'NO_CHANGE',gaps:[]}).text,job.parentText);
});
test('gap repair feedback measures expanded literal text rather than only editable fragments',async()=>{
 const {literalLayout,reconstructionInput}=await import('../tools/runtime/reconstruction.mjs');const job={key:'b'.repeat(64),tier:'cold',parentText:'她送我一本书，我有点开心。'},l=literalLayout(job),wire={key:job.key,action:'REWRITE',gaps:l.gaps.map((s,i)=>i===0?'长'.repeat(50):s)};const input=reconstructionInput(job,'too long',{wire});const text=wire.gaps.map((x,i)=>x+(l.fixed[i]??'')).join('');assert.equal(input.previousMeasurements.codepoints,[...text].length);assert.equal(input.previousMeasurements.overBy,[...text].length-input.maxRewriteChars);
});

test('purpose and ongoing clauses cannot become completed outcomes even if review would accept',async()=>{
 const {protectedPhrases,decodeCandidate,literalLayout}=await import('../tools/runtime/reconstruction.mjs');
 for(const [parent,bad]of [['他递来木片，解释这是给她做模型用的；我点头。','他递来木片，解释给她做完了模型；我点头。'],['他摊开图纸，正在给小车画线路；我点头。','他摊开图纸，给小车画好了线路；我点头。']]){
  const j={key:'purpose',tier:'warm',parentText:parent,sourceText:parent},p=protectedPhrases(j);assert.ok(p.phrases.some(x=>x.kinds.includes('purpose-progress')));
  assert.throws(()=>decodeCandidate(j,{key:j.key,action:'REWRITE',text:bad,anchorRefs:[],omitted:[],reason:'synthetic incorrect completion'}),/protected parent phrases/);
  assert.equal(decodeCandidate(j,{key:j.key,action:'REWRITE',gaps:literalLayout(j).gaps}).text,parent);
 }
});

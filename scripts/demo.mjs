// Run from a ZIP or from a fresh clone. All sample data belongs to this scratch directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {composeView,reduce,initialReflections} from '../_状态/tools/runtime/domain.mjs';
import {renderPlan} from '../_状态/tools/runtime/view.mjs';
import {hash} from '../_状态/tools/runtime/storage.mjs';

const day=86400000,start=Date.parse('2030-04-01T12:00:00+08:00'),libraryId='demo-private-library';
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'persona-demo-'));
const ledger=path.join(directory,'entries.jsonl');
let state={receipts:{},cursors:{},watermarks:{}},reflections=initialReflections();
const readEntries=()=>fs.readFileSync(ledger,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
function remember(number,quote,event,warm,keyword){
  const time=start+number*day,id='fixture-day-'+number;
  const batch={id,libraryId,sessionId:id,fromSeq:0,throughSeq:1,previousPrefixHash:null,prefixHash:hash(id),
    messages:[{seq:0,role:'user',time,text:quote}]};
  const memory={type:'shi',arousal:'中',direction:'亮',text:event,
    evidence:{hasOutcome:false,confirmed:false,corrected:false},...(number?{attitude:'changed'}:{}),
    anchors:{schema:2,event,attitude:'',details:[],warm,keywords:{event:keyword,attitude:''}}};
  const draft={schema:3,review:'虚构示例',events:[{incident:'晚间饮品',citations:[{seq:0,quote}],memory}],
    patterns:[],observations:[],relation:{delta:0,why:'无变化',citations:[]}};
  const result=reduce({state,reflections,entries:readEntries(),adaptation:''},batch,draft,
    {now:time,author:'offline-demo',verdict:{accept:true,reason:'预置的虚构示例'}});
  fs.writeFileSync(ledger,result.files['库/②模糊/条目.jsonl']);
  state=JSON.parse(result.files['_状态/运行时/state.json']);reflections=JSON.parse(result.files['_状态/运行时/reflections.json']);
}
function show(number,label){
  const now=start+number*day,entries=readEntries();
  const {view}=composeView({entries,libraryId,now,seed:17});
  const [item]=renderPlan(view,now).items;
  const tier={hot:'热档',warm:'温档',cold:'冷档'}[item.expression.effectiveTier];
  console.log(label+'（'+tier+'）　'+item.text);
}
try{
  fs.writeFileSync(ledger,'',{flag:'wx'});
  console.log('离线演示 · 两段虚构对话，使用预置草稿和审核结果。');
  remember(0,'我晚上爱喝咖啡，常用那只蓝杯子。','他习惯晚上用蓝杯子喝咖啡。','他晚上爱喝咖啡。','晚间咖啡');
  for(const age of [0,3,8])show(age,'第 '+age+' 天');
  remember(9,'我现在晚上改喝茶了。','他把晚上的饮品改成了茶。','他晚上改喝茶。','晚间改喝茶');
  show(11,'改口两天后的常驻视图');
  console.log('账本保留 '+readEntries().length+' 个版本。');
}finally{
  if(fs.existsSync(ledger))fs.unlinkSync(ledger);
  fs.rmdirSync(directory);
}

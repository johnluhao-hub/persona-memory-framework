import fs from 'node:fs';
import {inside,config} from './runtime/storage.mjs';
import {withLibraryLock} from './runtime/lock.mjs';
import {reconstructionStore,setAnchorTier} from './runtime/reconstruction-jobs.mjs';
import {decorateEntries,resolveExpression,semanticHash,activeRecords} from './runtime/reconstruction.mjs';
import {residentCandidates} from './runtime/domain.mjs';
import {anchoredEntry} from './runtime/fuzzy-anchors.mjs';

const boundary='隐藏会退出常驻展示与维护联想。授权范围内的 source search 或 qq_memory_recall 仍可能查到历史原话。';
const names={hot:'热',warm:'温',cold:'冷',hidden:'已隐藏'};
const usage='memory list [--query 词] [--include-hidden] [--limit N] | show <ID> | hide/unhide <ID> --reason 原因 [--author 署名]，均支持 --json';

function parse(args){
  const [action,...rest]=args;
  if(!['list','show','hide','unhide'].includes(action))throw Error(usage);
  const flags={},id=action==='list'?null:rest.shift();
  if(action!=='list'&&(!id||id.startsWith('--')))throw Error(usage);
  const allowed=action==='list'?['--query','--limit','--include-hidden']:action==='show'?[]:['--reason','--author'];
  for(let i=0;i<rest.length;i++){
    const key=rest[i];
    if((key!=='--json'&&!allowed.includes(key))||Object.hasOwn(flags,key))throw Error(usage);
    if(key==='--json'||key==='--include-hidden'){flags[key]=true;continue;}
    const value=rest[++i];
    if(!value?.trim()||value.startsWith('--'))throw Error(usage);
    flags[key]=value;
  }
  const limit=Number(flags['--limit']??20);
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('limit 须为 1 至 1000 的整数');
  if(['hide','unhide'].includes(action)&&!flags['--reason'])throw Error('请用 --reason 记录原因');
  return {action,id,flags,limit};
}

function resolveId(entries,id){
  const exact=entries.find(e=>e.id===id);
  if(exact)return exact;
  const matches=entries.filter(e=>e.id?.startsWith(id));
  if(matches.length!==1)throw Error(matches.length?'此前缀对应多条记忆，请多输入几位':'找不到这条记忆');
  return matches[0];
}

export function memoryCommand(root,args,{now=Date.now()}={}){
  const {action,id,flags,limit}=parse(args);
  const read=()=>{
    const raw=fs.readFileSync(inside(root,'库/②模糊/条目.jsonl'),'utf8');
    const entries=raw.split(/\r?\n/u).filter(Boolean).map(JSON.parse);
    const selected=id?resolveId(entries,id):null;
    if(action==='hide'||action==='unhide')return {id:selected.id,sourceHash:semanticHash(selected)};
    const db=reconstructionStore(root),libraryId=db?.libraryId??config(root)?.libraryId;
    const decorated=decorateEntries(entries,db,now,libraryId);
    const representatives=new Map(residentCandidates(decorated).map(e=>[e.incidentId||e.id,e.id]));
    const ids=entries.map(e=>e.id).sort(),shortIds=new Map();
    for(const [i,id] of ids.entries()){
      let size=Math.min(10,id.length);
      while(size<id.length&&[ids[i-1],ids[i+1]].some(other=>other?.startsWith(id.slice(0,size))))size++;
      shortIds.set(id,id.slice(0,size));
    }
    const brief=(e,index)=>{
      const item=decorated[index]&&resolveExpression(decorated[index],now);
      const representative=representatives.get(e.incidentId||e.id);
      return {id:e.id,shortId:shortIds.get(e.id),historical:!!representative&&representative!==e.id,tier:item?(item.expression?.effectiveTier??'hot'):'hidden',
        text:item?.text??null,lastPickedAt:e.lastPickedAt??null,attitudeVersion:e.attitudeVersion??1};
    };
    if(action==='list'){
      const query=flags['--query']?.normalize('NFKC').toLowerCase();
      const rows=entries.map(brief).filter((row,index)=>(flags['--include-hidden']||row.tier!=='hidden')&&
        (!query||[row.id,row.text??entries[index].text].some(s=>s?.normalize('NFKC').toLowerCase().includes(query))));
      return {action,total:rows.length,rows:rows.reverse().slice(0,limit),notice:boundary};
    }
    const e=selected,anchors=anchoredEntry(e,{libraryId}),tiers={hot:e.text,warm:null,cold:null};
    for(const variant of anchors?.views??activeRecords(db,e))if(!tiers[variant.tier])tiers[variant.tier]=variant.text;
    return {action,...brief(e,entries.indexOf(e)),tiers,createdAt:e.createdAt??null,sourceSession:e.sourceSession??null,
      citations:e.citations??[],sourceRange:e.sourceRange??null,selectedCount:e.selectedCount??null,repeats:e.repeats??null,notice:boundary};
  };
  const result=config(root)?withLibraryLock(root,read):read();
  if(action==='list'||action==='show')return result;
  const receipt=setAnchorTier(root,result.id,{sourceHash:result.sourceHash,tier:action==='hide'?'hidden':null,
    restoreHidden:action==='unhide',reason:flags['--reason'],author:flags['--author']??'local-operator'});
  return {action,...receipt,notice:boundary};
}

export function formatMemory(r){
  if(r.action==='list')return ['记忆 '+r.total+' 条，本页 '+r.rows.length+' 条',...r.rows.map(e=>
    e.shortId+'  '+names[e.tier]+(e.historical?'（历史版）':'')+'  '+ (e.text??'（已撤下）')+'  ｜ 上次入选 '+(e.lastPickedAt??'无记录')),r.notice].join('\n');
  if(r.action!=='show')return [r.entryId+'  '+(r.unchanged?'档位已符合请求':r.tier==='hidden'?'已隐藏':'已恢复展示资格')+'  '+(r.decisionId??''),r.notice].join('\n');
  const quotes=r.citations.map(c=>'  '+(r.sourceSession??'会话未知')+' #'+c.seq+'  '+(c.quote??'未记录引文'));
  return ['记忆 '+r.id+'  v'+r.attitudeVersion+(r.historical?'（历史版）':'')+'  当前档位 '+names[r.tier],
    ...['hot','warm','cold'].map(t=>names[t]+'档　'+(r.tiers[t]??'无已批准文本')),
    '原始引文',...(quotes.length?quotes:['  无逐句引文记录'+(r.sourceSession?'，来源会话 '+r.sourceSession:'')]),
    '创建　'+(r.createdAt??'无记录'),'上次入选常驻上下文　'+(r.lastPickedAt??'无记录'),
    '入选次数　'+(r.selectedCount??'无记录')+'　重提次数（框架记录）　'+(r.repeats??'无记录'),r.notice].join('\n');
}

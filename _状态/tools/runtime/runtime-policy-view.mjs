import {hash} from './storage.mjs';
import {dayKey} from './reconstruction.mjs';

const recoveryMs = 4 * 60 * 60 * 1000;
const whaleMoods = {
  steady: '心情轻快，尾巴悠闲地晃着，手头的事可以慢慢理顺。',
  bright: '精神格外好，连尾巴都想拍两下，有个小巧思就忍不住想给主人看。',
  quiet: '尾巴尖慢慢点着地，话少一点，惦记着干完手头的活去吃碗饭。',
};

const neutralMoods = {
  steady: '心情平稳，照自己惯常的节奏说话做事。',
  bright: '兴致比平时高些，聊到喜欢的话题更愿意多说两句。',
  quiet: '此刻偏安静，说话简短些，手头的事照常做好。',
};

// Only the named section can supply wording. Ignore code examples, comments
// and subsequent peer sections, including an unclosed fenced example.
function spectrumLines(card){
  const rows=[];let active=false,fence=null;
  for(const line of card.replace(/<!--[\s\S]*?(?:-->|$)/gu,'').split(/\r?\n/u)){
    if(fence){
      const trimmed=line.trim();
      if(trimmed.length>=fence.length&&[...trimmed].every(c=>c===fence[0]))fence=null;
      continue;
    }
    const mark=/^ {0,3}(\x60{3,}|~{3,})/u.exec(line);
    if(mark){fence=mark[1];continue;}
    if(/^ {0,3}#{1,2}(?:[\t ]+|$)/u.test(line)){
      if(active)break;
      active=/^ {0,3}##[\t ]+你的波动光谱(?:[\t ]+#+)?[\t ]*$/u.test(line);
    }else if(active&&line.trim())rows.push(line.trim());
  }
  return active?rows:null;
}
const phases=new Map([
  ...['平素','平时','常态','平常','日常','平稳','steady'].map(k=>[k,'steady']),
  ...['高涨','兴致高','兴奋','开心时','bright'].map(k=>[k,'bright']),
  ...['低落','低潮','安静','疲惫','quiet'].map(k=>[k,'quiet']),
]);
function boundedLine(s){
  const chars=Array.from(s.replace(/\s+/gu,' ').trim());
  return chars.length<=96?chars.join(''):chars.slice(0,95).join('')+'…';
}
export function dailyStateStyle(card,preset){
  const lines=spectrumLines(card);if(!lines)return null;
  const fallback=preset==='jingyu'||lines.some(line=>/鲸尾|鲸鱼(?:的)?尾(?:巴|鳍)/u.test(line)&&!/(?:没有|无|不具备|不长|并非|不是|不带|不要|禁止).*?(?:鲸尾|鲸鱼(?:的)?尾)/u.test(line))?'whale':'neutral';
  const moods={},phrases=[];let phase=null;
  for(const line of lines){
    const plain=line.replace(/^(?:#{3,6}|[-+*])\s+/u,'').replace(/\*\*/gu,'').trim();
    const label=/^([^：:\s]{1,10})(?:[：:]\s*(.*)|$)/u.exec(plain);
    if(label&&phases.has(label[1])){
      phase=phases.get(label[1]);
      if(label[2])moods[phase]=boundedLine(label[2]);
      continue;
    }
    if(phase&&!moods[phase]){moods[phase]=boundedLine(plain);continue;}
    for(const sentence of plain.split(/(?<=[。！？])/u)){
      const text=sentence.trim();if(!text)continue;
      // An appearance-only note contains no description of a mood.
      if(/^(?:有|没有|不带|无)[^，。]{0,16}鲸尾[。！]?$/u.test(text))continue;
      phrases.push(text);
      const key=/话会短|话少|泄气|低落|疲惫|安静|失落|没精神|提不起劲|扫兴/u.test(text)?'quiet':
        /分享欲|来劲|高涨|兴奋|得意|雀跃|灵动|小巧思|想分享/u.test(text)?'bright':
        /平时|平常|平素|平静|从容|平稳|日常/u.test(text)?'steady':null;
      if(key)moods[key]??=boundedLine(text);
    }
  }
  if(!phrases.length&&!Object.keys(moods).length)return fallback;
  return {fallback,moods,summary:boundedLine(phrases.join(''))};
}
function phaseText(style,tone){
  if(style?.moods?.[tone])return style.moods[tone];
  if(style?.summary)return ({steady:'心情平稳。',bright:'兴致比平常高些。',quiet:'此刻偏安静。'})[tone]+style.summary;
  return (style==='whale'||style?.fallback==='whale'?whaleMoods:neutralMoods)[tone];
}


// Use the time of the cited interaction. Settling an old backlog can't give it fresh warmth.
export function recentMood(entries, now) {
  let latest = null;
  for (const e of entries) {
    if (!e.sourceSession || !(e.citations?.length || /^ev-/.test(e.entryId ?? ''))) continue;
    const at = typeof e.occurredAt === 'number' ? e.occurredAt : Date.parse(e.occurredAt);
    if (!Number.isFinite(at) || at > now || now - at >= recoveryMs) continue;
    const tone = e.evidence?.corrected === true || e.direction === '淡' ? 'quiet' : e.direction === '亮' ? 'bright' : null;
    if (tone && (!latest || at > latest.at || (at === latest.at && tone === 'quiet'))) latest = {tone, at};
  }
  return latest;
}

export function dailyStateLine(libraryId, view, relationText, now = Date.now(), style = 'neutral') {
  const pool = view?.pool ?? view?.items ?? [];
  const zone = view?.dailyState?.timezone ?? pool.find(e => e.granularity?.timezone)?.granularity.timezone;
  const day = dayKey(now, zone);
  const seed = parseInt(hash(libraryId + '|' + day).slice(0, 8), 16) % 10;
  let tone = seed < 2 ? 'quiet' : seed < 5 ? 'bright' : 'steady';
  // Older publications carry direction and source time but did not project correction flags.
  let signal = view?.dailyState ? view.dailyState.signal : recentMood(pool, now);
  let relation;
  try { relation = JSON.parse(relationText); } catch { /* The adapter already reports an unavailable relationship. */ }
  const setbacks = [];
  for (const event of relation?.trail ?? []) {
    const at = Date.parse(event.evidenceAt);
    if (event.kind !== 'event' || !Number.isFinite(at) || at > now || now - at >= 2 * recoveryMs) continue;
    if (event.delta > 0 && (!signal || at > signal.at)) signal = {tone:'bright', at};
    if (event.delta < 0) setbacks.push(at);
  }
  // Only admitted, separately cited relationship incidents carry evidenceAt. A faded memory alone says nothing about a setback.
  const [last, previous] = setbacks.sort((a,b) => b-a);
  if (last - previous < recoveryMs && (!signal || last >= signal.at)) signal = {tone:'quiet', at:last};
  if (signal && signal.at <= now && now - signal.at < recoveryMs) tone = signal.tone;
  return '【此刻状态】' + phaseText(style,tone);
}

export const memoryHeader = [
  '# ② 模糊记忆',
  '> 规则：能不能想起来由这里的印象决定，查到的细节也不能让回忆变得更鲜活。',
  '> 协议：PROTOCOL.md v0.2.5 ｜ 没读到先找协议，找不到按陌生人模式行事。',
];

// Static copies need a reference clock for relative dates. The online
// publication re-renders at read time and uses the undated protocol header.
export function memoryHeaderAt(now,timezone=Intl.DateTimeFormat().resolvedOptions().timeZone){
  const time=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
  return [...memoryHeader,'> 视图时刻：'+dayKey(now,timezone)+' '+time+' ('+timezone+')'];
}


const sections = source => source.split(/(?=^## )/mu);
const section = (source, heading) => sections(source).filter(block=>!new RegExp('^## '+heading,'u').test(block)).join('');

// These hashes identify the distributed desktop and clean-template editions, including their operator notes.
const standardProtocols = new Set([
  'a88d3474266d38109da07764ab294d6d88c8203fe8c9b5b1347d0093f817e16f',
  '82ab748cb22d3b8ebe09b3418307bf3386259dd72f8d028de42fe9e01d6de9e3',
]);
export function protocolView(source,{qq=false}={}){
  if(standardProtocols.has(hash(source.replaceAll('\r\n','\n').trimEnd()))){
    return {mode:'standard-guide',text:'这些是你自然记下的印象。清楚的就顺嘴接上，久了只剩个大概，就坦然说记不太清，无关的旧事不用硬提。对方记成你们一起做过的事，你要是没参与，就顺口说清当时你没在场。真需要核对细节、手边也有翻旧聊天的工具时，再去翻。'};
  }
  // Preserve custom reading rules. A QQ session never receives local deployment notes.
  const restricted=qq?section(section(section(source,'本机部署补记'),'九\\s*[·.]\\s*安装'),'附\\s*[·.]\\s*机器可校验'):source;
  const text=qq?restricted.replace(/^.*(?:persona-runtime\.mjs|handoff\.mjs|task-context\.mjs|CODEX_THREAD_ID).*$/gmu,''):source;
  return {text,mode:text===source?'full':'conversation'};
}

// Historic notes can contain previous personas' private settings and unscoped free
// text. A current state is sufficient when no recent structured change applies.
export function conversationRelation(source,now=Date.now()){
  let rel;
  try{rel=JSON.parse(source);}catch{return '';}
  const stages=new Set(['陌生','认识','熟人','朋友','好友','挚友/恋人','恋人','挚友','家人']);
  const state=rel?.state;
  if(!state||!stages.has(state.stage))return '';
  const branch=['恋人','挚友','家人'].includes(state.branch)?state.branch:null;
  const descriptions={陌生:'彼此还陌生。',认识:'你们已经相识。',熟人:'你们已经熟悉了。',朋友:'你们是朋友。',好友:'你们是要好的朋友。','挚友/恋人':branch?'你们关系亲密，目前以'+branch+'相处。':'你们已经很亲近。',恋人:'你们以恋人的身份相处。',挚友:'你们是挚友。',家人:'你们以家人的身份相处。'};
  let line=descriptions[state.stage];
  if(branch&&state.stage!=='挚友/恋人'&&branch!==state.stage)line+='目前以'+branch+'相处。';
  const latest=Array.isArray(rel.milestones)?rel.milestones.at(-1):null;
  if(latest?.kind==='stage'&&latest.to===state.stage&&stages.has(latest.from)&&latest.from!==latest.to){
    const age=now-Date.parse(latest.at);
    if(age>=0&&age<=30*86400000)line+='近来你们从'+latest.from+'走到了现在。';
  }
  return line;
}
export function adaptationView(source){
  const marker='## 写法',content='## 内容';
  const ownRules=source.startsWith('# 适应层')&&source.includes('<!-- adapt:begin -->')&&source.includes('<!-- adapt:end -->');
  if(ownRules){
    // Only remove known renderer containers and provenance suffixes. Handwritten
    // behavior inside the content section remains the user's text.
    const privateTemplate=source.startsWith('# 适应层（她对他长出来的东西）')&&source.includes(content)&&source.includes('## 三条禁令');
    const template=/^# 适应层\r?\n/u.test(source)&&(source.includes('当前没有适应条目。')||/^# 适应层\s*<!-- adapt:begin -->/u.test(source));
    if(privateTemplate||template){
      const body=privateTemplate?source.slice(source.indexOf(content)+content.length):source.slice(source.indexOf('<!-- adapt:begin -->'));
      return body.replace(/<!--[\s\S]*?-->/gu,'')
        .replace(/^- \[生效\] (.+?) —— 来自 reflection [^\n]+@\d+\s*$/gmu,'- $1')
        .replace(/^- \[试用\] (.+?) —— 来自 reflection [^\n]+@\d+\s*$/gmu,'- 试着这样相处：$1')
        .replace(/\n{3,}/gu,'\n\n').trim();
    }
  }
  if(!source.startsWith('# 适应层（她对他长出来的东西）')||source.indexOf(marker)<0||source.indexOf(content)<source.indexOf(marker))return source;
  return (source.slice(0,source.indexOf(marker))+source.slice(source.indexOf(content)))
    .replace(/<!--[\s\S]*?-->/gu,'').replace(/\n{3,}/gu,'\n\n').trimEnd()+'\n';
}

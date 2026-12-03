// Conservative literal guard. Evidence actions retain their whole source clause;
// overprotection is possible and is counted as retention, never useful savings.
import {hash} from './storage.mjs';
export const PHRASE_GUARD_VERSION=5;
export const PROTECTED_MARKERS=[
  // Preserve question target and numerical parameter type.
  ['question-scope',/问(?:我|他|她|你|是否|能否|还|记|哪|什|多)|询问|想知道/u],
  ['parameter-scope',/强度|阈值|分辨率|浓度|剂量|功率|频率|速率|温度|电压|电流|比例|上限|下限|额度|预算/u],
  // Preserve the whole clause, including written/imagined/quoted framing and actor.
  ['relational-gesture',/捏脸|摸头|抱抱|拥抱|牵手|蹭脸|亲吻|拍拍.*(?:肩|背|头)|拍了拍.*(?:肩|背|头)/u],
  ['attitude',/喜欢|讨厌|期待|失望|懊恼|开心|高兴|难过|担心|顾虑|在意|烦|欣慰|放心|遗憾|犹豫|认可|满意|珍惜|心疼|感动|抗拒|舍不得|愿意|不愿|觉得|认为|希望|盼|怕/u],
  ['degree',/有点|有些|一点|略微|略有|稍微|稍有|很|非常|特别|勉强|仍然|至少|最多|仅仅|只是|只想|只愿|只要/u],
  ['comparison',/比|更|宁可|宁愿|不如|胜过|胜于|偏爱|偏好|最/u],
  ['negation',/不|没|未|无|非|别|莫/u],
  ['status',/承诺|答应|打算|计划|准备|建议|希望|约定|保证|如果|若|才能|才会|之后|以后|已|完成|做完|做了|办好|落实|落地|确认|通过|失败|取消|等他|等她|待/u],
  // Purpose and ongoing work are not evidence of a completed outcome.
  ['purpose-progress',/这是.{0,16}(?:给|为)|用来|用于|目的是|正在|正给|正为|在给|在为/u],
  ['attribution',/他说|她说|我说|对方说|听说|据说|猜|推测|转述/u],
  ['evidence-source',/重读|阅读|读过|读了|查阅|查验|查证|核对|核实|重跑|复核|检查|检测|测量|对照|查.*(?:日志|记录|状态|报告|代码|单)|翻.*记录|测.*(?:电压|电流|温度|数据)/u]
];
export function protectedPhrases(job){
  const text=String(job.parentText),phrases=[];
  // Offset is in UTF-16 units, directly usable with slice; budget uses codepoints.
  for(const m of text.matchAll(/[^，。！？；,!?;\r\n]+/gu)){
    const quote=m[0].trim();if(!quote)continue;
    const kinds=PROTECTED_MARKERS.filter(([,re])=>re.test(quote)).map(([kind])=>kind);
    if(kinds.length){const start=m.index+m[0].indexOf(quote);phrases.push({ref:'p'+phrases.length,quote,start,end:start+quote.length,kinds});}
  }
  return {version:PHRASE_GUARD_VERSION,parentHash:hash(text),phrases};
}

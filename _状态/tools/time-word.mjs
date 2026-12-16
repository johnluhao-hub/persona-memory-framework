/**
 * time-word.mjs —— 「怎么说那天」的唯一一处实现
 *
 * 3.9 时间粒度衰减：
 *   ≤2 天精确「今天」/「昨天」／差 2–3 天「前两天」、4–7 天「几天前」／8-30 天「前阵子」／>30 天不写时间词。
 *
 * 为什么单独立成一个模块：
 *   · 常驻层渲染（`render-2.mjs`）和发布快照的读取端（`runtime/view.mjs`）
 *     必须**说同一种话**。同一件事在两处算出两种时间词，就是两个真相。
 *   · `render-2.mjs` 顶层有 legacy CLI 的副作用（`routeCli`），
 *     让 `runtime/transaction.mjs` 直接 import 它会绕回 `staging.mjs` 形成循环依赖。
 *     时间词的规则本身没有任何依赖，抽出来最干净。
 *
 * ⚠️ 这条规则**只作用于表达层**；元数据永远绝对时间（钟在元数据，人在文本）。
 */

import {toMs} from './memory-select.mjs';

export const DAY = 86400 * 1000;

/**
 * 文本层怎么写时间 —— 越远越模糊。
 * @param {string|number|Date} ts 事件发生时刻（ISO / 毫秒）
 * @param {number} now 现在（毫秒）
 * @returns {string|null} 时间词；>30 天返回 null（不写）
 */
export function timeWord(ts, now) {
  let t;
  try { t = toMs(ts); } catch { t = null; }
  if (t === null || !Number.isFinite(t)) return '（时间戳无效）';
  if (!Number.isFinite(now)) return '（当前时间无效）';
  if (t > now) return '（时间戳在未来）';        // 未来时间单独标记，不落成「今天」

  // **本地日历日**差：按本地日期归一（去时分秒），不是滚动 24h。
  // 例：昨天 23:50 与今天 00:10 只差 20 分钟，但日历日差 = 1 → 昨天。
  const dayOf = (ms) => {
    const d = new Date(ms);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
  };
  const d = dayOf(now) - dayOf(t);
  if (d <= 0) return '今天';
  if (d === 1) return '昨天';
  if (d <= 3) return '前两天';
  if (d <= 7) return '几天前';
  if (d <= 30) return '前阵子';
  return null;                                   // >30 天：不写时间词
}

// Historical projection and legacy B3 keep the vocabulary of their stored format.
const LEGACY_REL_TIME_RE = /(今天|昨天|前天|前两天|前阵子|刚刚|刚才|上周|这周|本周|最近|几天前|\d+\s*天前|\d+\s*小时前)/;
const REL_TIME_RE = new RegExp(LEGACY_REL_TIME_RE.source + '|大后天|明天|后天|前几天|这几天|那几天|这两天|前阵|明早|今晚|昨晚|\\d+\\s*分钟前');
export function hasRelativeTimeWord(text) {
  return typeof text === 'string' && LEGACY_REL_TIME_RE.test(text);
}
export function relativeTimeWordMatch(text) {
  return typeof text === 'string' ? text.match(LEGACY_REL_TIME_RE)?.[0] ?? null : null;
}

// Diagnostics only. A generated text may be materialized from anchors, so name
// every actual authoring field as well as the resulting text; never rewrite it.
export function memoryNarrativeFields(memory) {
  const fields=[['text',memory?.text],['anchors.event',memory?.anchors?.event],['anchors.attitude',memory?.anchors?.attitude],['anchors.warm',memory?.anchors?.warm],['anchors.keywords.event',memory?.anchors?.keywords?.event],['anchors.keywords.attitude',memory?.anchors?.keywords?.attitude]];
  if(Array.isArray(memory?.anchors?.details))memory.anchors.details.forEach((s,i)=>fields.push(['anchors.details['+i+']',s]));
  return fields;
}
export function timelessMemoryIssues(memory, prefix='memory', project=text=>text) {
  return memoryNarrativeFields(memory).flatMap(([key,value])=>{
    const terms=typeof value==='string'?[...new Set(unquotedTerms(project(value),REL_TIME_RE))]:[];
    return terms.length?[{path:prefix+'.'+key,terms}]:[];
  });
}

// 只把成对引号内的时间词当引用。未闭合引号不掩盖它；英文缩写中的撇号不算开引号。
export function outsideQuotations(text, allow = () => true) {
  const pairs = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['‘', '’'], ['"', '"'], ["'", "'"], ['`', '`']]);
  const stack = [], ranges = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (!pairs.has(c) && !stack.length) continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) slashes++;
    if (slashes % 2) continue;
    if (stack.length && c === stack.at(-1).close) {
      const open = stack.pop();
      if (!stack.length) ranges.push([open.start, i + 1]);
    } else if (pairs.has(c) && !(c === "'" && /[A-Za-z0-9]/.test(text[i - 1] ?? ''))) {
      stack.push({start: i, close: pairs.get(c)});
    }
  }
  for (const [start,end] of ranges.reverse()) {
    if (allow(text.slice(start+1,end-1))) text=text.slice(0,start)+'\0'+text.slice(end);
  }
  return text;
}
function unquotedTerms(text, pattern) {
  return Array.from(outsideQuotations(text).matchAll(new RegExp(pattern.source,'g')), m=>m[0]);
}

/**
 * 同一条读取投影供旧CLI和发布视图使用；text原文始终是结果中的完整子串。
 * 旧正文里的“昨天”未必以事件锚为基准，不能剥掉、改词或猜偏移。
 * 未加引号的旧相对词明确作为历史原话展示；引用中的词保留，外层照常对时。
 */
export function memoryTimeText(text, ts, now) {
  if (typeof text !== 'string') throw TypeError('memory text must be a string');
  const word = timeWord(ts, now);
  if (!unquotedTerms(text, LEGACY_REL_TIME_RE).length) return (word ? word + '，' : '') + text;
  const label = word === null ? '旧记录原话' : word.startsWith('（') ? word + '原话' : word + '的原话';
  return label + '：' + text;
}

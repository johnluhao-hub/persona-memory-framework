#!/usr/bin/env node
/**
 * memory-select.mjs —— ② 模糊层的「选谁上场」+「破首访锁死」
 *
 * 为什么有这个文件（三条外部依据，都不是我们自己想的）：
 *
 * 1. **首访锁死**（Scored Before the Question Exists, §9 L197）：
 *    低分条目 → 检索少 → 分数不涨 → 检索更少。**这个环是闭合的，自己解不开。**
 *    确定性 top-k 早在 2015 年就被强化学习放弃了（只聚焦一小部分经验）。
 *
 * 2. **RL 三件套**（同文 L195-203）：刷新（新条目最高优先级入场）+ 纠偏（重要性采样）
 *    + **放弃确定性**（保证最低优先级项有非零被选概率，另加显式 staleness bonus）。
 *    本文件实现的是**最便宜的那一半**：非零概率 + 唤醒奖励。
 *
 * 3. **统一衰减率比不衰减更糟**（TemporalStateGraph §5.3 L143/L193）：
 *    统一 λ 会把刚写入的噪声排到更早的重要条目之上， stale 率 75.9% vs 无衰减 52.4%。
 *    → 所以本文件**按类型查 λ 表**，不是全局一个数。
 *
 * ⚠️ 权重是**起手标定值**，不是先验（Scored §6 骂的就是把固定权重当先验）。
 *    它们进《待标定参数》清单；`evidence` 那三项存在的唯一理由，
 *    就是将来能算「写时分量 vs 读时效用」的秩相关，把不准的分量删掉。
 *
 * ⚠️ 2026-10-16 修（框架自检抓出的生产级静默失效，详见 `toMs` 的注释）：
 *    时间字段在生产数据里是 **ISO 字符串**，旧代码却拿它直接做减法 →
 *    全库分数 NaN → 排序原封不动、刷新通道死掉、加权随机恒定取尾元素。
 *    **产物看着完全正常**，所以它藏了很久。修复分三层：
 *      ① 所有时间输入先过 `toMs()`（这一层是根治）
 *      ② 合成数据改用 ISO 字符串，跟生产格式对齐（自检不能再"测另一套格式"）
 *      ③ 自检加一条**格式一致性断言**：同一条数据，数字时间戳与 ISO 字符串必须算出同一个分
 *
 * 用法：
 *   node _状态/tools/memory-select.mjs --selftest    # 对比实验：证明锁死是真的、唤醒解开了它
 *   node _状态/tools/memory-select.mjs --demo        # 拿一份样例库跑一次选择，看结果
 *   （作为模块 import 时，导出 selectMemories / scoreMemories / WAKE_PARAMS / toMs）
 *   ⚠️ 被 import 时**不往 stdout 写任何东西** —— 它是库，不是命令。
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

// ═══════════════════════════════════════════════════════════════════════════
// 参数（全部进待标定清单）
// ═══════════════════════════════════════════════════════════════════════════

/** 分类型半衰期（小时）—— **类型定量级**
 *
 *  v2.1 改（对齐正本 v2.0.1）：类型从五类塌缩为**三类**。
 *  "关系"并入用户画像区块（它有 ④ 治理，不需要类型 λ）。
 *  旧五类保留在 LEGACY 里，只为兼容历史数据，不再用于新条目。
 */
export const TYPE_BASE_HOURS = {
  ren:  720,     // 人：对谁是什么印象        —— 以月计
  shi:  168,     // 事：一起经历的具体事件    —— 以周计
  tai:  2,       // 态：当下情绪、当下偏向    —— 以小时计
  default: 168,  // 认不出来当"事"
};

/** 旧五类 → 三类的映射（兼容 v1.9 之前写下的数据） */
const LEGACY_TYPE = {
  identity: 'ren', history: 'shi', preference: 'ren',
  task: 'shi', mood: 'tai',
};

/**
 * g(强度) —— **强度定满度**
 *
 * 正本 v2.0.1 的合成式：`λ_有效 = λ_类型 × g(强度)`
 * **g 必须有界**：类型定的是天花板，强度只能在房间里决定坐多久。
 *
 * 反证（GLM 第四补拦下的）：若强度能独立决定寿命，
 * 一次高唤醒的**瞬时状态**会驻留数周 —— 那不是记忆，是卡带。
 *
 * "刻"档给到 12 倍：态 2h × 12 = 一天；事 168h × 12 ≈ 12 周。
 * 仍然跳不出类型的量级 —— 上限是刻意的。
 */
export const AROUSAL_GAIN = { 弱: 0.5, 中: 1, 强: 4, 刻: 12 };

export function arousalGain(arousal) {
  return AROUSAL_GAIN[arousal] ?? 1;
}

/** @param {string} type */
function halfLife(type, arousal) {
  const key = TYPE_BASE_HOURS[type] !== undefined ? type : (LEGACY_TYPE[type] ?? 'default');
  const base = TYPE_BASE_HOURS[key] ?? TYPE_BASE_HOURS.default;
  return base * arousalGain(arousal);
}

/** 唤醒参数（RL 2015 那套的最便宜版） */
export const WAKE_PARAMS = {
  /** 多久没被选中算「冷落」（小时）。取 7 天 —— **对齐 3.9 温度分层的"冷"档**，
   *  而不是另拍一个数（跟 2/7/30 那组分档同源）。 */
  coldAfterHours: 7 * 24,
  /** 唤醒奖励的上限（加到总分上，单位与总分同） */
  wakeMaxBonus: 3.0,
  /** 新条目强制入场次数：最近 N 次被提及的都算「刷新」，优先级最高 */
  refreshWindowHours: 24,
  /** 选择温度（0 = 退化成确定性 top-k；越大越随机）。**不要设 0** */
  temperature: 0.6,
  /** 探索名额：K>0 且旧池非空时，至少保留这么多个名额给非刷新条目（K=1 时为 1）。
   *  否则刷新通道可以把 K 个名额全占满 → 旧条目本次概率为 0。 */
  exploreSlots: 1,
  /** 混合抽样的均匀混合系数：每个空缺名额在 exp(score/T) 权重上加 eps 均匀项，
   *  使旧池每条被选概率严格 > 0（不含刷新通道时）。取 1e-6，不影响排序主导。 */
  uniformMix: 1e-6,
};

export const SCORE_WEIGHTS = {
  arousal: 0.8,         // 起点高度（U 型曲线的落点 · 三档评级）
  freshness: 1.0,       // 时间衰减（斜率由 λ_有效 = λ_类型 × g(arousal) 决定）
  mentions: 0.3,        // 被提及的幂律和（有上限，防「次数多=可信」）
  evidence: 0.5,        // 当场可查的三项（论文要的「有信号」）
  drift: 0.2,           // 措辞方向轨迹（我们特有的信号）
};

/** 「刻」是**晋升档**，带名额上限 —— 超过上限：最强的留下，其余降回「强」（防"创伤变永久钉子"） */
export const CARVED_CAP = { count: 3 };

/** 起点高度：三档评级 → 分数。**「刻」不是第四档，是晋升档**。 */
export function arousalScore(entry) {
  const a = entry.arousal ?? '中';
  if (a === '刻') return 1.0;
  if (a === '强') return 0.8;
  if (a === '弱') return 0.2;
  return 0.5;                       // 中
}

/** 提及次数的封顶：论文 §4 L109 骂的就是无上限的次数崇拜 */
export const MENTION_CAP = 8;

// ═══════════════════════════════════════════════════════════════════════════
// R6：主题相关（有界奖励）与字符预算
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 主题奖励 —— **加分项，不是替代项**。
 *
 * 三条约束（对到 T-0006 执行单第三阶段 R6-1）：
 *   · 原有五项基础分、唤醒奖励、刷新通道、探索名额**一个不动**；主题只在总分上加一项。
 *   · 奖励**有界**：`max` 小于基础分的动态范围（五项权重合计约 3.3），
 *     一条强相关的低分条目压不过一条活着、有结果、被证实过的旧条目。
 *   · 相关度为零的条目**不会被挤出**：`exploreSlots` 给未命中主题的条目保底名额，
 *     就算名额全被强相关占着，也至少留两条给池里的其它经历。
 *
 * 为什么需要它：发布时不知道下一场会聊哪条线，选择只能按全局价值做；
 * 到了读取端才知道当前工作线。把「现在更相关」加到**读取时的重排**上，
 * 才是软加权 —— 取代基础分会把「当初有多深」这件事一起抹掉。
 */
export const TOPIC_BONUS = {
  /** 主题奖励上限（与总分同单位） */
  max: 1.5,
  /** 主题命中时，给「未命中主题」条目保留的名额 */
  exploreSlots: 2,
};

/**
 * 文本 → 特征集合：拉丁词 + CJK 2/3-gram。
 * 发布端（建候选池）与读取端（主题加权）共用同一套口径，不各写一份。
 */
export function terms(text) {
  const out = new Set();
  const s = String(text ?? '').toLowerCase();
  for (const w of s.match(/[a-z0-9-]{2,}/g) ?? []) out.add(w);
  const cjk = (s.match(/[\u3400-\u9fff]+/g) ?? []).join('');
  for (const n of [3, 2]) for (let i = 0; i + n <= cjk.length; i++) out.add(cjk.slice(i, i + n));
  return out;
}

// Whole words for event identity. Keep model-authored attitudes out of lexical evidence.
const segmenter = new Intl.Segmenter('zh', {granularity:'word'});
const noise = new Set('截图 发图 图片 聊天 讨论 今天 昨天 明天 这几天 他说 她说 群友 主人 助手 群聊 群里 提到 提起 说过 发来 一个 一下 一起 这次 那次 这个 那个 还是 可以 已经 继续 自己 对话 事情 问题 觉得 因为 所以 后来 然后 之前 现在 回复 确认 解释 建议 要求 说明 分享 吐槽 工作 处理 结果 记忆'.split(' '));
// Reuse the same noise filter when the segmenter splits a short compound.
export function isEventWord(word){return word.length>=2&&!noise.has(word);}
export function eventWords(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase().replace(/十\s*k/g,'10k');
  return new Set([...segmenter.segment(normalized)].filter(s=>s.isWordLike && isEventWord(s.segment)).map(s=>s.segment));
}
function clusterFeatures(entry) {
  const title = entry.anchors?.keywords?.event ?? '';
  const facts = entry.anchors?.event ?? entry.text ?? '';
  const words = eventWords(title || facts.slice(0,90));
  const grams = new Set([...words].flatMap(word=>[...terms(word)]));
  // Consecutive matches often have different event labels (another round, a lineup,
  // a comeback). Use these cues only inside the same conversation and day-sized window.
  const round = /对局|战棋|阵容|又开了?一把|又开一局|上一把|下一把/.test(title+' '+facts);
  const gameTitle = /《([^》]+)》/.exec(title+' '+facts)?.[1];
  return {grams,core:corePairs(title||facts.slice(0,90),grams), topics:new Set((entry.topics??[]).filter(Boolean)), round, gameTitle,
    session:entry.sourceSession, time:toMs(entry.occurredAt ?? entry.createdAt), incident:entry.incidentId};
}

function closeConversation(a,b){
  if(!a.session||a.session!==b.session||a.time==null||b.time==null||Math.abs(a.time-b.time)>6*HOUR)return false;
  // The separate game rule permits two different rounds of a named game.
  if(a.round&&b.round)return false;
  const size=Math.max(a.core.size,b.core.size);
  if(!size)return false;
  let shared=0;
  for(const token of a.core)if(b.core.has(token))shared++;
  return shared/size>=0.40;
}
function corePairs(text,grams){
  const pairs=new Set([...grams].filter(w=>/^[\u3400-\u9fff]{2}$/u.test(w)&&isEventWord(w)));
  // Some ICU dictionaries split short words such as 刷锅. Keep adjacent
  // singletons; never join across punctuation or adjacent multiword phrases.
  let prev='';
  for(const {segment} of segmenter.segment(text)){
    const one=/^[\u3400-\u9fff]$/u.test(segment);
    if(one&&prev&&isEventWord(prev+segment))pairs.add(prev+segment);
    prev=one?segment:'';
  }
  return pairs;
}


function sameCluster(a,b) {
  if (a.incident && a.incident===b.incident) return true;
  if (a.round && b.round && a.gameTitle && b.gameTitle && a.gameTitle!==b.gameTitle) return false;
  if (a.round && b.round && a.session && a.session===b.session && a.time!=null && b.time!=null && Math.abs(a.time-b.time)<=24*HOUR) return true;
  let overlap=0;
  for (const word of a.grams) if (b.grams.has(word)) overlap++;
  const size=Math.max(a.grams.size,b.grams.size);
  const sharedTopic=[...a.topics].some(t=>b.topics.has(t));
  return size>0 && (overlap/size>=0.66 || (sharedTopic && overlap>=2 && overlap/size>=0.35));
}

/** 加权命中：3-gram 比 2-gram 更能说明「就是这摊」，给两倍分。 */
export function relevance(text, topic) {
  const t = terms(text), h = terms(topic);
  let s = 0;
  for (const gram of h) if (t.has(gram)) s += [...gram].length >= 3 ? 2 : 1;
  return s;
}

/**
 * 一次性构造主题打分器：主题的特征集只建一遍，逐条比。
 *
 * 分母只数 3-gram。理由是实测的：主题标题里的 2-gram 大多是真关键词的碎片
 * （「记忆容」「忆容量」「容量与」…），把它们全算进分母会把一条真正命中
 * 「记忆容量」的条目压到 0.05 —— 奖励等于没有。3-gram 稀有、指向强，拿它做分母，
 * 命中两个就能拿到 0.3 左右，奖励才真的能动排序。
 *
 * 2-gram 不丢，但只作副通道（0.2 权重）。中文项目名常常整词不进正文
 * （「拟真人格架构」这五个连字在记忆里一次都没出现），副通道让「人格」「预算」
 * 这类两字词还能贡献一点；它永远拿不到满分，所以不会把标题碎片刷成强相关。
 *
 * 主题短到没有 3-gram 时全靠 2-gram，但按 0.6 折算 —— 两个字的标题本来就更容易撞。
 */
export function makeTopicScorer(topic) {
  const h = terms(topic);
  const tri = [...h].filter((gram) => [...gram].length >= 3);
  const bi = [...h].filter((gram) => [...gram].length === 2);
  const triMass = tri.length * 2;
  const biMass = bi.length;
  if (!triMass && !biMass) return {mass: 0, apply: () => 0};

  return {
    mass: triMass || biMass,
    apply(text) {
      const t = terms(text);
      let triHits = 0;
      for (const gram of tri) if (t.has(gram)) triHits += 2;
      let biHits = 0;
      for (const gram of bi) if (t.has(gram)) biHits += 1;

      if (!triMass) return Math.min(1, (biHits / biMass) * 0.6);
      const triRatio = Math.min(1, triHits / triMass);
      const biRatio = biMass ? biHits / biMass : 0;
      return Math.min(1, triRatio * 0.8 + biRatio * 0.2);
    },
  };
}

/** 归一相关度（一次性调用版；批量请用 makeTopicScorer 复用主题特征集）。 */
export function relevanceRatio(text, topic) {
  return makeTopicScorer(topic).apply(text);
}

/** 有界主题奖励：0 ~ TOPIC_BONUS.max。 */
export function topicBonus(text, topic) {
  return TOPIC_BONUS.max * relevanceRatio(text, topic);
}

/**
 * Unicode **码点**计数。
 *
 * 为什么不用 `str.length`：那是 UTF-16 码元数，一个代理对（emoji、生僻字）算两个。
 * 预算按 Unicode 码点计算，和存储长度无关。
 */
export function charCount(value) {
  return [...String(value ?? '')].length;
}

/**
 * 字符预算。
 *
 * `events` 是条数上限；`total` 是**事件正文 + 画像正文**的码点上限。
 * 事件与画像合计 800 字，发布、维护和读取共用这一个默认值。
 * 触发时的处理写在 `selectBudgeted` 里：整条跳过，绝不截半句、不改原文、不默默删画像。
 */
export const CHAR_BUDGET = Object.freeze({events: 11, total: 800});

// ═══════════════════════════════════════════════════════════════════════════
// 打分
// ═══════════════════════════════════════════════════════════════════════════

const HOUR = 3600 * 1000;

/**
 * 时间字段 → 毫秒数。**所有时间输入都必须先过这里。**
 *
 * ⚠️ 2026-10-16 实测踩的坑（框架自检抓出，在生产里藏了不知道多久）：
 *
 *   条目里的 `lastSeen` / `createdAt` / `lastPickedAt` 是 **ISO 字符串**
 *   （`"2026-10-16T12:40:00+08:00"`），而旧代码直接写 `now - entry.lastSeen`。
 *   JS 的 `-` 运算符走 ToNumber，**不做日期解析** ——
 *   `Number("2026-10-16T12:40:00+08:00")` === `NaN`。
 *
 *   后果不是报错，是**静默失效**，而且每一处坏法都不一样：
 *     · `freshness` → NaN → `baseScore` → NaN → 排序比较器恒 NaN
 *       → V8 的 sort 保持原序 → **"按分数选"实际上退化成"按数组顺序"**
 *     · 刷新通道 `NaN <= 窗口` → false → **"新东西强制入场"整条通道是死的**
 *     · 加权随机权重 `exp(NaN)` → NaN → `r -= NaN` 后 `r <= 0` 永远 false
 *       → 内层循环走到底 → **恒定选数组最后一条**
 *   而 `wakeBonus` 恰好走的是 `lastPickedAt === null → Infinity` 那条分支，
 *   绕开了减法 —— 所以它算出来是对的。
 *   **一个文件里两半，一半全错一半全对，产物看着还挺正常。**
 *
 *   自检为什么没抓到：`synthLibrary` 造的是**数字**时间戳，跟生产的字符串格式不一致。
 *   它证明的是"算法对数字时间戳成立" —— 一句真话，但答错了题。
 *   现在合成数据也用 ISO 字符串，并加了一条格式一致性断言。
 *
 * 语义：
 *   · `null` / `undefined` → `null`（合法，表示"没有"）
 *   · 数字 / ISO 字符串 / Date → 毫秒数
 *   · **解析不了 → 抛错**。静默 NaN 正是这次能藏住的根本原因 ——
 *     宁可当场炸，也不要悄悄地选错条目。常驻层缺失会被立刻发现，错误会潜伏。
 *
 * @param {string|number|Date|null|undefined} v
 * @returns {number|null}
 */
export function toMs(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const t = v.getTime();
    if (Number.isNaN(t)) throw new TypeError(`时间字段是无效 Date：${v}`);
    return t;
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`时间字段不是有限数字：${v}`);
    return v;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) {
    throw new TypeError(
      `时间字段解析不了：${JSON.stringify(v)}（接受 ISO 字符串 / Date / 毫秒数 / null）`,
    );
  }
  return t;
}

/**
 * 毫秒数 → **本地偏移** ISO 字符串（`2026-10-16T20:35:00.000+08:00`）。
 *
 * ⚠️ 为什么不用 `toISOString()`：它给的是 **UTC**（`…T12:35:00.000Z`）。
 *    库里的元数据一直用 `+08:00` 本地偏移（协议 §三-1：落盘时间戳用**用户本地时间**）。
 *    两种约定混用，解析器就得分支 —— 2026-10-16 GLM 第十一补抓到的正是这个：
 *    新写的一条是 `Z` 结尾，旧几条是 `+08:00`，**同一个文件两种钟**。
 *    值本身没歧义（`toMs` 两种都能解析），但**混用就是债**。
 *
 * 这是 `toMs` 的写侧配对：**读一律过 `toMs`，写一律过 `localIso`**。
 */
export function localIso(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();               // 分钟；东八区 = 480
  const abs = Math.abs(off);
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
    + `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

/**
 * 新鲜度：指数衰减。
 * **λ_有效 = λ_类型 × g(强度)** —— 类型定量级，强度定满度（正本 v2.0.1）。
 * 用半衰期而非 λ，是因为它更好读、更好标定（"这类东西大概几天凉"）。
 */
export function freshness(entry, now) {
  const seen = toMs(entry.lastSeen ?? entry.createdAt) ?? now;
  const ageH = Math.max(0, (now - seen) / HOUR);
  return Math.pow(0.5, ageH / halfLife(entry.type, entry.arousal));
}

/**
 * 每次提及随时间按小时的平方根衰减，叠加后做有界对数归一。
 * 没有可用时间的旧记录继续使用原来的次数项。
 */
export function mentionScore(entry, now=Date.now()) {
  const mentions=Array.isArray(entry.mentions)?entry.mentions:[];
  let footprint=0,valid=false;
  for(const value of mentions){
    if(typeof value!=='number'&&typeof value!=='string'&&!(value instanceof Date))continue;
    let ts;
    try{ts=toMs(value);}catch{continue;}
    valid=true;
    footprint+=1/Math.sqrt(Math.max(1,(now-ts)/HOUR));
  }
  return Math.log1p(Math.min(MENTION_CAP,valid?footprint:mentions.length))/Math.log1p(MENTION_CAP);
}

/**
 * 证据项（当场可查的三项，替代 LLM 打的绝对分）。
 * 这是本设计对 Scored 论文 §7「未锚定的绝对评分」的回应：
 * **每一项都是二值/三值事实，不是主观刻度。**
 */
export function evidenceScore(entry) {
  const e = entry.evidence ?? {};
  let s = 0;
  if (e.hasOutcome) s += 1;        // 这件事有明确结果吗
  if (e.confirmed) s += 1;         // 后来证实了吗
  if (e.corrected) s -= 1;         // 被用户纠正过（扣分，但不删）
  return s / 2;                    // 归一到 [-0.5, 1]
}

/** 措辞漂移项：态度**方向**的轨迹（不是"变过几次"）
 *
 *  ⚠️ 2026-10-16 修（GLM 交叉审核指出）：用"次数"会开**第二个锁死通道** ——
 *  3.3A 规定每次重写都重新生成措辞 → 次数 ≈ 重写次数 ≈ 年龄 →
 *  「活下来 → 被重写 → drift 涨 → 更容易活」，环闭合。
 *  同一次提交里刚给提及次数封顶治好第一个锁死，不该用 drift 再开一个。
 *
 *  改为：数**态度方向的汉明距离**（`directionTrail: ['淡','中','亮']` → 距离 2），封顶 3。
 *  "还在动"是信号，"动过几次"只是年龄的代理变量。
 *  向后兼容：旧的数字字段 `attitudeDrift` 仍接受，但按轨迹语义封顶。
 */
export const DRIFT_CAP = 3;

export function driftScore(entry) {
  let dist = 0;

  if (Array.isArray(entry.directionTrail) && entry.directionTrail.length > 0) {
    // 相邻方向不同 = 1 步；累计步数即距离
    for (let i = 1; i < entry.directionTrail.length; i++) {
      if (entry.directionTrail[i] !== entry.directionTrail[i - 1]) dist++;
    }
  } else if (typeof entry.attitudeDrift === 'number') {
    dist = entry.attitudeDrift;               // 旧字段：当作距离
  }

  dist = Math.min(dist, DRIFT_CAP);           // **封顶**
  return dist > 0 ? Math.log1p(dist) / Math.log1p(DRIFT_CAP) : 0;
}

/**
 * 总分（**不含**唤醒奖励）。
 * ⚠️ 这是加性固定权重 —— Scored §6 明确说过这种形式「当某一项对当前 query 无信息时是减分」。
 *    本设计的应对不是假装它不是加性，而是：① 权重进标定清单；② 用 `--audit`
 *    算「写时分量 vs 读时效用」的秩相关，把相关性≈0 的分量删掉。
 */
export function baseScore(entry, now) {
  const w = SCORE_WEIGHTS;
  return (
    w.arousal * arousalScore(entry) +      // 起点高度（不随时间衰减：当初有多深是历史事实）
    w.freshness * freshness(entry, now) +  // 斜率由 λ_有效 决定
    w.mentions * mentionScore(entry, now) +
    w.evidence * evidenceScore(entry) +
    w.drift * driftScore(entry)
  );
}

/**
 * 唤醒奖励 —— **破首访锁死的那一半**。
 *
 * 设计要点：
 * - 用「上次被选中」而不是「上次被提及」计时（锁死发生在选中环节）
 * - 从未被选中的条目（selectedCount === 0）从一开始就带着最大奖励
 *   —— **这就是「刷新」规则：新东西最高优先级入场**
 * - 奖励随时间**单调增长**，所以不存在「永远轮不到」的条目
 */
export function wakeBonus(entry, now) {
  const lastPicked = toMs(entry.lastPickedAt);
  const ageH = lastPicked === null
    ? Infinity
    : Math.max(0, (now - lastPicked) / HOUR);

  if (ageH < WAKE_PARAMS.coldAfterHours) return 0;

  // 冷落时长的对数尺度（防某个超老条目一次性碾压所有分）
  const excess = ageH - WAKE_PARAMS.coldAfterHours;
  const scale = Math.log1p(excess / WAKE_PARAMS.coldAfterHours);
  return Math.min(WAKE_PARAMS.wakeMaxBonus, WAKE_PARAMS.wakeMaxBonus * (scale / 2));
}

/**
 * 打分。`opts.topic` 非空时多一项**有界**主题奖励；不带 topic 时与旧行为逐位一致。
 * 各分量分开返回，读取端重排时可以直接复用发布时算好的 base/wake，不重算历史。
 */
export function scoreMemories(entries, now, opts = {}) {
  const topic = typeof opts.topic === 'string' ? opts.topic.trim() : '';
  const scorer = topic ? makeTopicScorer(topic) : null;
  return entries.map((e) => {
    const base = baseScore(e, now);
    const wake = wakeBonus(e, now);
    const topical = scorer ? TOPIC_BONUS.max * scorer.apply(e.text) : 0;
    return { entry: e, base, wake, topic: topical, total: base + wake + topical };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 选择
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 可复现的伪随机（mulberry32）。
 *
 * 语义：
 *   · **显式 seed（含 0）** → 完全确定、可复现（自检/复现现场靠这条）。
 *   · **不传 seed（undefined）** → 用密码学熵源取一个新种子，**每次调用得到不同序列**。
 *   · 传 null 也按「无 seed」处理（方便调用方统一 `makeRng(maybeSeed ?? null)`）。
 *
 * ⚠️ 旧版默认值 `0x9e3779b9` 让「不传 seed」变成永远同一条序列 —— 生产不带 --seed
 *    时会每天选中同一批条目，等于给随机通道装了个固定把。默认值已移除。
 *
 * 需要知道/记录实际种子的调用方请用 `makeSeededRng()`：**不可复现的选择 = 不可核对的选择**，
 * 日志里只写「随机」是不够的，必须留下能重放的输入。
 */
export function makeRng(seed) {
  const s = (seed === undefined || seed === null)
    ? randomBytes(4).readUInt32BE(0)
    : (Number(seed) >>> 0);
  let a = s >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 返回 `{ rng, seed }`：seed 是**这一次实际用的**种子（显式则原样回显，隐式则新取的）。
 * render-2 用它把 seed 写进元数据注释块 —— 事后 `--seed <该值>` 即可逐条复现。
 * @param {number|null|undefined} [seed]
 * @returns {{rng: () => number, seed: number}}
 */
export function makeSeededRng(seed) {
  const explicit = seed !== undefined && seed !== null;
  const actual = explicit ? (Number(seed) >>> 0) : randomBytes(4).readUInt32BE(0);
  return { rng: makeRng(actual), seed: actual };
}

/**
 * 按 `exp(total/T)` 权重从池里抽一个下标。
 * 用 max 归一防 exp 溢出（与用 min 等价到常数因子）；uniformMix 让每条权重严格为正。
 */
function pickWeighted(pool, rng) {
  const maxT = Math.max(...pool.map((s) => s.total));
  const w = pool.map((s) =>
    Math.exp((s.total - maxT) / WAKE_PARAMS.temperature) + WAKE_PARAMS.uniformMix);
  const sum = w.reduce((a, b) => a + b, 0);
  let r = rng() * sum;
  let idx = 0;
  for (; idx < pool.length - 1; idx++) {
    r -= w[idx];
    if (r <= 0) break;
  }
  return idx;
}

/**
 * 选 K 条上场。
 *
 * 两条通道：
 *  ① **刷新通道** —— 最近 refreshWindowHours 内被提及的，直接入场（新东西不该等）
 *  ② **加权随机通道** —— 剩下的按 total 做权重采样，温度 temperature
 *     （temperature > 0 保证全库任何条目**被选中的概率非零** → 锁死解开）
 *
 * R6 增补（不删上面任何通道，只在它们之上加约束）：
 *  · `opts.topic`：主题相关作为**有界加分**参与 total，不替换基础分与唤醒。
 *  · 主题非空时，混合抽样**先给未命中主题的条目保底** `TOPIC_BONUS.exploreSlots` 个名额，
 *    剩下才按权重抽。强相关条目再多，池里的其它经历也不会全场零候选。
 *
 * 去重键：有 `id` 用 id，没有（合成数据）用对象引用 —— 不能把多条无 id 条目当同一条。
 *
 * @param {object[]} entries
 * @param {number} k
 * @param {number} now
 * @param {{rng?: () => number, deterministic?: boolean, topic?: string}} [opts]
 *        deterministic: true → 退化成贪心 top-k（**仅用于对照实验**，别在生产用）
 */
export function selectMemories(entries, k, now, opts = {}) {
  const rng = opts.rng ?? makeRng();
  const topic = typeof opts.topic === 'string' ? opts.topic.trim() : '';
  const scored = scoreMemories(entries, now, { topic });
  const picked = [];
  const pickedRefs = new Set();
  const pickedIds = new Set();

  const profiles = new Map();
  const profile = s => {
    if (!profiles.has(s)) profiles.set(s,clusterFeatures(s.entry));
    return profiles.get(s);
  };
  const available = s => {
    let similar = 0;
    for(const prior of picked){
      const a=profile(s),b=profile(prior);
      if(closeConversation(a,b))return false;
      if(sameCluster(a,b)&&++similar>=2)return false;
    }
    return true;
  };
  const take = (s) => {
    picked.push(s);
    pickedRefs.add(s.entry);
    if (s.entry.id !== undefined && s.entry.id !== null) pickedIds.add(s.entry.id);
  };
  const already = (s) => pickedRefs.has(s.entry)
    || (s.entry.id !== undefined && s.entry.id !== null && pickedIds.has(s.entry.id));

  // 对照臂：**纯贪心 top-k**。没有刷新通道、没有随机。
  // 这个分支存在的唯一目的是在自检里当反例 —— 生产不要用它。
  if (opts.deterministic) {
    const sorted = [...scored].sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      const ai = String(a.entry.id ?? ''), bi = String(b.entry.id ?? '');
      return ai < bi ? -1 : 1;   // 决定性 tie-break：**锁死就死在这里**
    });
    return sorted.slice(0, k);
  }

  // ① 刷新通道：最近 refreshWindowHours 内被提及的直接入场（新东西不该等）。
  //    但**不能把 K 个名额全吃掉** —— 旧条目一旦本次概率为 0，首访锁死就回来了。
  //    所以刷新通道最多占 `k - exploreSlots` 个名额（k=1 时上限 0，即本次走纯混合抽样）。
  const fresh = scored
    .filter((s) => {
      const seenAt = toMs(s.entry.lastSeen ?? s.entry.createdAt) ?? 0;
      return now - seenAt <= WAKE_PARAMS.refreshWindowHours * HOUR;
    })
    .sort((a, b) => b.total - a.total);

  const freshCap = Math.max(0, k - WAKE_PARAMS.exploreSlots);
  for (const s of fresh) {
    if (picked.length >= freshCap) break;
    if (!already(s) && available(s)) take(s);
  }

  // ② 混合抽样通道：剩下的名额（含探索名额），从**全库未上场**条目里抽。
  //    ⚠️ 非零概率 ≠ 「有限次内一定轮到」：这是概率意义上的探索底噪，不是轮转保证。
  const pool = scored.filter((s) => !already(s));

  if (pool.length > 0) {
    // ②-a 主题探索保底（R6-1）：先给未命中主题的条目发名额。
    if (topic) {
      for (let n = 0; n < TOPIC_BONUS.exploreSlots && picked.length < k; n++) {
        const off = pool.filter(s => s.topic === 0 && !already(s) && available(s));
        if (!off.length) break;
        const s = off[pickWeighted(off, rng)];
        take(s);
        pool.splice(pool.indexOf(s), 1);
      }
    }
    // ②-b 常规混合抽样：每轮用当前池重算权重，保证「谁已上场」即时生效。
    while (picked.length < k && pool.length > 0) {
      const distinct = pool.filter(s => !already(s));
      if (!distinct.length) break;
      const underCap = distinct.filter(available);
      // A six-hour continuation has just one resident representative, even
      // when the older two-per-activity diversity limit needs a fallback.
      const choices = underCap.length ? underCap : distinct.filter(s=>!picked.some(prior=>closeConversation(profile(s),profile(prior))));
      if(!choices.length)break;
      const s = choices[pickWeighted(choices, rng)];
      take(s);
      pool.splice(pool.indexOf(s), 1);
    }
  }

  return picked;
}

/**
 * 带预算的选择 —— **发布端用这个入口**（R6-2）。
 *
 * 先按原策略选（含主题奖励与探索保障），再按字符预算装：
 *   · 画像先占预算，**一张不删**；
 *   · 事件按**选择顺序**装，装不下的整条跳过（不截半句、不改一个字）；
 *   · 每一次跳过都进诊断：条数、字符数、被丢掉的 entryId 都在里面。
 *
 * 计数口径写在 `diagnostics.countedAs` 里，不靠口头约定：只数正文 text 的 Unicode 码点，
 * 不含时间词、方向标记和列表符号 —— 后三者是渲染层的事，长度随读取时钟变。
 *
 * @returns {{picked: object[], diagnostics: object}}
 */
export function selectBudgeted({
  entries,
  about = [],
  k = CHAR_BUDGET.events,
  now = Date.now(),
  topic = '',
  rng,
  budgetChars = CHAR_BUDGET.total,
} = {}) {
  const chosen = selectMemories(entries, k, now, { rng, topic });
  const aboutChars = about.reduce((a, e) => a + charCount(e.text), 0);
  const base = {
    mode: 'budgeted',
    countedAs: 'Unicode 码点；只数正文 text，不含时间词、方向标记与列表符号',
    budgetChars,
    requested: k,
    fillOrder: 'selection-order',
    topic: { applied: Boolean(topic), matched: chosen.filter((p) => p.topic > 0).length },
  };

  // 画像自己就超预算：不删画像、也不偷偷截事件 —— 事件零条并明确报出来。
  if (aboutChars > budgetChars) {
    return {
      picked: [],
      diagnostics: {
        ...base,
        chars: { events: 0, about: aboutChars, total: aboutChars },
        selected: 0,
        omittedByBudget: chosen.length,
        omittedIds: chosen.map((p) => p.entry.id ?? null),
        overBudget: 'about',
        note: '画像本身已超预算：画像全保留、事件零条，需要人工处理画像',
      },
    };
  }

  const kept = [];
  const keptSet = new Set();
  let events = 0;
  for (const p of chosen) {
    const c = charCount(p.entry.text);
    if (events + c > budgetChars - aboutChars) continue;
    kept.push(p);
    keptSet.add(p);
    events += c;
  }
  const omitted = chosen.filter((p) => !keptSet.has(p));

  return {
    picked: kept,
    diagnostics: {
      ...base,
      chars: { events, about: aboutChars, total: events + aboutChars },
      selected: kept.length,
      omittedByBudget: omitted.length,
      omittedIds: omitted.map((p) => p.entry.id ?? null),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 自检：证明锁死是真的，且唤醒解开了它
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 合成数据的时间字段一律写成 **ISO 字符串** —— 和 `条目.jsonl` 里真货的格式一致。
 * （旧版这里给的是毫秒数，所以自检测的是一套格式、生产吃的是另一套 —— 见 `toMs`。）
 */
const iso = (ms) => new Date(ms).toISOString();

function synthLibrary(now, size = 60) {
  // v2.1：三类（人/事/态）+ 三档评级（弱/中/强）+ 晋升档「刻」
  const types = ['ren', 'shi', 'tai'];
  const levels = ['弱', '中', '强'];
  const out = [];
  for (let i = 0; i < size; i++) {
    // 故意造一批「高分但很老、且从未被选中」的条目 —— 锁死的受害者
    const victim = i < 6;
    const ageDays = victim ? 90 + i * 10 : (i % 30);
    // 每 7 条里给一条「刻」（晋升档，稀缺）
    const arousal = i % 7 === 0 ? '刻' : levels[i % levels.length];
    out.push({
      id: `m${String(i).padStart(3, '0')}`,
      type: types[i % types.length],
      arousal,
      createdAt: iso(now - ageDays * 24 * HOUR),
      lastSeen: iso(now - ageDays * 24 * HOUR),
      lastPickedAt: null,                    // 从未被选中
      selectedCount: 0,
      mentions: Array.from({ length: 1 + (i % 5) }, (_, j) => iso(now - (j + 1) * 12 * HOUR)),
      evidence: { hasOutcome: victim, confirmed: victim, corrected: false },
      directionTrail: ['中', i % 3 === 0 ? '亮' : i % 3 === 1 ? '淡' : '中'],
    });
  }
  return out;
}

/**
 * 格式一致性断言 —— **这一条就是 2026-10-16 那个 bug 的守门人**。
 * 同一条数据，时间字段写成数字毫秒 与 写成 ISO 字符串，必须算出同一个分。
 * 两者不一致 = 类型边界漏了，任何"自检通过"都不作数。
 */
function formatParityCheck(now) {
  const num = {
    id: 'fmt-probe', type: 'tai', arousal: '中',
    createdAt: now - 3 * HOUR,
    lastSeen: now - 3 * HOUR,
    lastPickedAt: now - 40 * 24 * HOUR,       // 超过冷却期 → 走唤醒计算分支，不绕开减法
    selectedCount: 5,
    mentions: [now - 3 * HOUR, now - 9 * HOUR],
    evidence: { hasOutcome: true, confirmed: false, corrected: false },
    directionTrail: ['中', '亮'],
  };
  const str = {
    ...num,
    createdAt: iso(num.createdAt),
    lastSeen: iso(num.lastSeen),
    lastPickedAt: iso(num.lastPickedAt),
    mentions: num.mentions.map(iso),
  };

  const bNum = baseScore(num, now), bStr = baseScore(str, now);
  const wNum = wakeBonus(num, now), wStr = wakeBonus(str, now);
  const okBase = Number.isFinite(bStr) && Math.abs(bNum - bStr) < 1e-9;
  const okWake = Number.isFinite(wStr) && Math.abs(wNum - wStr) < 1e-9;

  return { ok: okBase && okWake, bNum, bStr, wNum, wStr, okBase, okWake };
}

function runSelftest() {
  const now = Date.now();
  const lib = synthLibrary(now, 60);
  const K = 11;            // 「十几行」取 11
  const ROUNDS = 4000;

  const hits = { deterministic: new Map(), stochastic: new Map() };
  for (let r = 0; r < ROUNDS; r++) {
    const rngA = makeRng(1000 + r);
    const rngB = makeRng(2000 + r);
    for (const p of selectMemories(lib, K, now, { rng: rngA, deterministic: true })) {
      hits.deterministic.set(p.entry.id, (hits.deterministic.get(p.entry.id) ?? 0) + 1);
    }
    for (const p of selectMemories(lib, K, now, { rng: rngB })) {
      hits.stochastic.set(p.entry.id, (hits.stochastic.get(p.entry.id) ?? 0) + 1);
    }
  }

  const rows = lib.map((e) => ({
    id: e.id,
    类型: e.type,
    基础分: +baseScore(e, now).toFixed(3),
    唤醒奖励: +wakeBonus(e, now).toFixed(3),
    贪心入选率: ((hits.deterministic.get(e.id) ?? 0) / ROUNDS * 100).toFixed(1) + '%',
    随机入选率: ((hits.stochastic.get(e.id) ?? 0) / ROUNDS * 100).toFixed(1) + '%',
  }));

  const dead = rows.filter((r) => r.贪心入选率 === '0.0%');
  const revived = dead.filter((r) => parseFloat(r.随机入选率) > 0);

  const out = [];
  out.push('════ 破首访锁死 · 自检 ════');
  out.push(`库容量 ${lib.length} 条 · 每次选 ${K} 条上场 · 模拟 ${ROUNDS} 轮`);
  out.push(`唤醒参数：冷落 ${WAKE_PARAMS.coldAfterHours / 24} 天起算，上限 +${WAKE_PARAMS.wakeMaxBonus}`);
  out.push('');

  // ── 第 0 关：格式一致性。这一关不过，下面的数字全部作废 ──
  const fmt = formatParityCheck(now);
  out.push('── 0. 格式一致性（数字时间戳 vs ISO 字符串）──');
  out.push(`基础分  数字 ${fmt.bNum.toFixed(6)}  vs  ISO ${fmt.bStr.toFixed(6)}  → ${fmt.okBase ? '✅' : '✘ 不一致'}`);
  out.push(`唤醒奖励 数字 ${fmt.wNum.toFixed(6)}  vs  ISO ${fmt.wStr.toFixed(6)}  → ${fmt.okWake ? '✅' : '✘ 不一致'}`);
  out.push(fmt.ok ? '✅ 类型边界干净：两种格式等价。' : '✘ 类型边界漏了 —— 这正是 2026-10-16 的 bug，下面的结论一律不作数。');
  out.push('');

  out.push('── 结论 ──');
  out.push(`确定性 top-k 下**永远选不中**的条目：${dead.length} 条`);
  out.push(`加权随机下它们中被选中过的：${revived.length} 条`);
  out.push('');
  out.push('── 死锁受害者（前 10 条）──');
  out.push(['id', '类型', '基础分', '唤醒', '贪心', '随机'].join('\t'));
  for (const r of dead.slice(0, 10)) {
    out.push([r.id, r.类型, r.基础分, r.唤醒奖励, r.贪心入选率, r.随机入选率].join('\t'));
  }
  out.push('');
  out.push('── 唤醒奖励随时间单调性检查 ──');
  const probe = { id: 'probe', type: 'task', lastSeen: iso(now), createdAt: iso(now - 400 * 24 * HOUR), lastPickedAt: null };
  const seq = [0, 10, 30, 60, 120, 240, 400].map((d) => {
    const e = { ...probe, lastPickedAt: iso(now - d * 24 * HOUR) };
    return `${d}天→${wakeBonus(e, now).toFixed(3)}`;
  });
  out.push(seq.join('  '));
  const vals = [0, 10, 30, 60, 120, 240, 400].map((d) =>
    wakeBonus({ ...probe, lastPickedAt: iso(now - d * 24 * HOUR) }, now));
  const monotone = vals.every((v, i) => i === 0 || v >= vals[i - 1]);
  out.push(`单调不降：${monotone ? '✅' : '✘ 有回退！'}`);

  process.stdout.write(out.join('\n') + '\n');
  return fmt.ok && dead.length > 0 && revived.length === dead.length && monotone ? 0 : 1;
}

function runDemo() {
  const now = Date.now();
  const lib = synthLibrary(now, 20);
  const picked = selectMemories(lib, 5, now, { rng: makeRng(42) });
  const out = [];
  out.push('════ 抽样演示（20 条里选 5 条）════');
  for (const p of picked) {
    out.push(
      `${p.entry.id.padEnd(6)} ${p.entry.type.padEnd(11)} 基础 ${p.base.toFixed(2)}  ` +
      `唤醒 +${p.wake.toFixed(2)}  合计 ${p.total.toFixed(2)}`,
    );
  }
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ── CLI ────────────────────────────────────────────────────────────────────
//
// ⚠️ 这一段**只在直接跑本文件时才执行**。
//    被 import 时它是库，不是命令 —— 打印 usage 会污染调用者的 stdout：
//    2026-10-16 实测，`node render-2.mjs > ②模糊.md` 时这几行 usage 被一并
//    重定向进了**常驻文件的开头**，跟渲染产物混在一起。
//    （另一头在 render-2.mjs 的 `--out`：两条路都得堵。）
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) process.exit(runSelftest());
  if (argv.includes('--demo')) process.exit(runDemo());
  process.stdout.write(
    'memory-select.mjs —— ② 模糊层的选择器（含破首访锁死）\n' +
    '  --selftest  对比实验：证明锁死是真的、唤醒解开了它\n' +
    '  --demo      抽样演示\n',
  );
}

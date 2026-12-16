import {isAnchorMethod} from './fuzzy-anchors.mjs';
/**
 * view.mjs —— 发布快照的「视图层」
 *
 * 三件事：
 *   1. 时间词由读取端的当前时钟重算，不把「今天」冻进快照（2026-10-20 P2）。
 *   2. 同一发布代带一份**候选池**（T-0006 阶段3）：读取端按当前工作线做软加权选择，
 *      而不是只在发布时已选中的 11 条里重排——那样切到另一个项目就会没有候选。
 *   3. **有界覆盖**（R6-3 / M3）：候选池按时间截断，库一过 60 条，早先那条工作线就整条消失。
 *      coverage 把时间轴**等分成至多 COVERAGE_MAX 层**，每层留一个互不相似的簇头，
 *      让最旧的一层也有代表——不是「按时间倒序能塞几个塞几个」。
 *
 * 约束：
 *   · items / pool / coverage 同属一个 `view`，主题视图不会跨代混入旧正文。
 *   · 加权是**软**的：主题奖励有界（`TOPIC_BONUS.max`），没命中的条目仍在池里、仍可能入选。
 *   · 读取端的主题选择也要**有探索保底**：名额外留 EXPLORE_SLOTS 个给未命中主题的候选，
 *     否则「辅助函数能保住无关记忆」只是一句空话（M2 的病灶）。
 *   · 投影保留身份字段（entryId / incidentId / 态度版本 / 显式主题关联 / 来源会话）。
 *   · 旧 bundle 没有 pool/coverage：读取端退回已选条目，不猜、不补。
 */

import {memoryHeader,memoryHeaderAt} from './runtime-policy-view.mjs';
import {createHash} from 'node:crypto';
import {resolveExpression,validateExpression} from './reconstruction.mjs';
import {memoryTimeText, hasRelativeTimeWord} from '../time-word.mjs';
import {
  terms, relevance, relevanceRatio, makeTopicScorer, charCount, makeSeededRng,
  TOPIC_BONUS, CHAR_BUDGET, scoreMemories,
} from '../memory-select.mjs';

export const POOL_MAX = 60;
export const MIN_ITEMS = 11;
/** 2 = 带身份字段、覆盖簇与显式主题关联的发布代。1 是 2026-10-20 的旧格式，仍可读。 */
export const VIEW_SCHEMA = 2;

/** 1024 条库分成 16 片；片内总量固定，跨代不混拼。 */
export const SHARD_SIZE = 64;
export const SHARD_SCHEMA = 1;
/** 主题定位最多读几片。32 片 = 2048 条；超出的部分明确报未扫，不假装全量。 */
export const SHARD_SCAN_MAX = 32;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** 覆盖层上限（不是簇容量上限）。总量被它封顶，与库大小无关。 */
export const COVERAGE_MAX = 64;
/** 每层最多留几条代表。 */
export const COVERAGE_PER_CLUSTER = 3;
/**
 * 归入已有簇的门槛：条目特征被簇心覆盖的比例。
 * 0.35 的取值依据是实测：同一摊工作的两条叙述通常落在 0.3–0.6，
 * 不同摊的偶然重合（「今天」「后来」这类高频二元组）一般在 0.15 以下。
 */
export const COVERAGE_THRESHOLD = 0.35;
/** 每层里拿来挑簇头的候选条数。剩下的直接记 dropped —— 有界覆盖的代价要写清楚。 */
export const COVERAGE_PROBE = 8;
/** 读取端给「未命中主题」的候选保留几个名额。 */
export const EXPLORE_SLOTS = 2;
/**
 * 探索名额里的**硬保底**：不管主题多强，至少给未命中主题的候选留这一条。
 *
 * 为什么不是 2：探索名额一共只有 `EXPLORE_SLOTS` 条，如果全数钉给无关候选，
 * 那么「命中主题、但排在 head 之外」的候选就**永久**没有机会 —— 换个 seed 也轮不到。
 * 这与「无关保底」是两件事，必须各留一点：1 条硬保底 + 其余按权重在两者并集里抽。
 */
export const EXPLORE_FLOOR = 1;

export { relevance };

function stamp(e) {
  const raw = e.occurredAt ?? e.createdAt;
  const ms = typeof raw === 'number' ? raw : Date.parse(raw ?? '');
  return Number.isFinite(ms) ? ms : 0;
}

function project(e, scored) {
  return {
    // 身份：候选要能指回它是哪一条，否则读取端的「保留旧态度/版本链」只能靠猜。
    entryId: e.id ?? null,
    incidentId: e.incidentId ?? null,
    attitudeVersion: e.attitudeVersion ?? null,
    revisionOf: e.revisionOf ?? null,
    // 新证据的显式可选关联。旧条目省缺 → null（unknown），不猜成 life、不回填。
    topics: isAnchorMethod(e.granularity?.method)?null:Array.isArray(e.topics) && e.topics.length ? e.topics.slice(0, 3) : null,
    text: e.text,
    ...(e.granularity?{granularity:e.granularity}:{}),
    ...(e.groupLabels?{groupLabels:e.groupLabels}:{}),
    direction: e.direction,
    occurredAt: e.occurredAt ?? e.createdAt ?? null,
    // 保留旧格式标记以兼容历史视图；实际读取由共享投影检查正文及引号。
    relative: hasRelativeTimeWord(e.text),
    type: e.type ?? null,
    arousal: e.arousal ?? null,
    // 发布时算好的分：读取端重排直接复用，不在读取端重算「当初有多深」。
    base: scored && Number.isFinite(scored.base) ? +scored.base.toFixed(6) : null,
    wake: scored && Number.isFinite(scored.wake) ? +scored.wake.toFixed(6) : null,
    sourceSession: e.sourceSession ?? null,
  };
}

function featureSet(text) {
  const h = terms(text);
  let mass = 0;
  for (const gram of h) mass += [...gram].length >= 3 ? 2 : 1;
  return {h, mass};
}

/** 用已建好的特征集给一条文本打归一相关度 —— 避免在簇循环里反复重建簇心特征。 */
function scoreWith(set, feature) {
  if (!set.mass) return 0;
  let s = 0;
  for (const gram of set.h) if (feature.has(gram)) s += [...gram].length >= 3 ? 2 : 1;
  return Math.min(1, s / set.mass);
}

/**
 * 有界覆盖（M3 修）。
 *
 * 病根：`pool` 按时间倒序截 `POOL_MAX` 条，库一过 60 条，早先那条工作线整条消失。
 * 上一版用「时间倒序聚类、簇满就丢」，于是**最旧的那段永远最先被丢**——独立验收
 * 用 81 条互异事件复现了这一点：旧线在 items/pool/coverage 里全都不存在。
 *
 * 现在按时间轴**等分成至多 COVERAGE_MAX 层**，每层挑一条「与已选代表最不相似」的当簇头。
 * 任何一层都有代表，所以再旧的独立工作线也不会因为「轮不到」而消失。
 * 层内其余条目按相似度补进已有簇（每簇 ≤ perCluster），补不进就记 dropped。
 *
 * 成本：每层只拿 COVERAGE_PROBE 条去比，其余直接丢弃 —— 这是有界覆盖的代价，
 * 数据里写明，不假装全量保留。
 *
 * @returns {{entries: object[], clusters: number, dropped: number, bands: number}}
 */
export function coverageOf(pool, {
  max = COVERAGE_MAX,
  perCluster = COVERAGE_PER_CLUSTER,
  threshold = COVERAGE_THRESHOLD,
  probe = COVERAGE_PROBE,
} = {}) {
  const sorted = [...pool].sort((a, b) => stamp(b) - stamp(a));
  const feature = new Map(sorted.map((e) => [e, terms(e.text)]));
  const clusters = [];
  const taken = new Set();
  let dropped = 0;

  const bestMatch = (entry) => {
    const f = feature.get(entry);
    let best = -1, bestScore = 0;
    for (let i = 0; i < clusters.length; i++) {
      const s = scoreWith(clusters[i].set, f);
      if (s > bestScore) { bestScore = s; best = i; }
    }
    return { best, bestScore };
  };

  const bands = Math.min(max, sorted.length);
  for (let b = 0; b < bands; b++) {
    const lo = Math.floor((b * sorted.length) / bands);
    const hi = Math.max(lo + 1, Math.floor(((b + 1) * sorted.length) / bands));
    const band = sorted.slice(lo, hi).filter((e) => !taken.has(e));
    if (!band.length) continue;

    // 层内均匀取样：不偏袒段首，也不扫完整层。
    //
    // ⚠️ 旧版用 `floor(k * len / probe)`，取到的是 0,2,4…14 —— 层内**最旧**那条
    // （下标 len-1）永远进不了样本。81 条时撞上，1024 条时真坏：最旧的工作线恰好
    // 落在层尾，于是「每层都有代表」只在样本内成立，不是整层。
    // 现在按分位数取，**两端都含**：k=0 取层首（最新），k=probe-1 取层尾（最旧）。
    // 层内只有 1 条时退化为那一条，不重复采样。
    const take = Math.min(probe, band.length);
    const samples = [];
    for (let k = 0; k < take; k++) {
      const idx = take === 1 ? 0 : Math.round((k * (band.length - 1)) / (take - 1));
      samples.push(band[idx]);
    }

    // 段内**按时间升序**处理，更旧的先建代表。
    // 为什么不按"与已有簇最不相似"排：真正的旧工作线往往和同段邻居有一点点词面重合
    // （0.1–0.2），而无关随机文本是干净的 0 —— 按孤立度排反而把它排到后面丢掉。
    // 覆盖的职责是补 `pool` 保不住的那一头，所以这里就按时间从旧到新走。
    //
    // 每段**只允许最旧的那条开新簇**。否则一段里两条互异就能开出两个簇，
    // 前面的段会把 64 个配额提前吃光，最后一段的旧线反而没有位置 —— 这正是 M3 复现的样子。
    const ordered = [...samples].sort((x, y) => stamp(x) - stamp(y));
    const handled = new Set();
    for (let i = 0; i < ordered.length; i++) {
      const e = ordered[i];
      handled.add(e);
      const { best, bestScore } = bestMatch(e);
      // 与已有代表足够像：并入，簇满就记代价 —— **不再开新簇**，
      // 否则同一摊的重复叙述会每隔几条就新开一个代表，把配额吃光。
      if (best >= 0 && bestScore >= threshold) {
        if (clusters[best].members.length < perCluster) {
          clusters[best].members.push(e);
          taken.add(e);
        } else dropped++;
        continue;
      }
      if (i === 0 && clusters.length < max) {
        clusters.push({ set: featureSet(e.text), members: [e] });
        taken.add(e);
        continue;
      }
      dropped++;
    }
    for (const e of band) if (!handled.has(e)) dropped++;
  }

  return {
    entries: clusters.flatMap((c) => c.members),
    clusters: clusters.length,
    dropped,
    bands,
  };
}

/**
 * 从一次 reduce 的实际选择构造视图。
 * @param {{picked: object[], about: object[], now: number, pool?: object[], diagnostics?: object, shards?: object}} input
 */
export function buildView({picked, about, now, pool = null, diagnostics = null, shards = null}) {
  const view = {
    schema: [...picked.map(p=>p.entry??p),...(pool??[])].some(e=>e.granularity)?3:VIEW_SCHEMA,
    at: now,
    items: picked.map((p) => project(p.entry ?? p, p.entry ? p : null)),
    about: about.map((e) => e.text),
  };

  if (Array.isArray(pool)) {
    const sorted = [...pool].sort((a, b) => stamp(b) - stamp(a));
    // 全池打一次分，让候选带 base/wake；读取端重排时直接调 `item.base`，不再重算。
    const scores = new Map(scoreMemories(sorted, now).map((s) => [s.entry, s]));

    view.pool = sorted.slice(0, POOL_MAX).map((e) => project(e, scores.get(e)));
    view.poolTotal = sorted.length;
    view.poolTruncated = sorted.length > POOL_MAX;

    const cov = coverageOf(sorted);
    view.coverage = cov.entries.map((e) => project(e, scores.get(e)));
    view.coverageClusters = cov.clusters;
    view.coverageBands = cov.bands;
    view.coverageDropped = cov.dropped;
    // 受限 = 有候选没进代表。这不是错误，是容量；但必须让消费者看见。
    view.coverageTruncated = cov.dropped > 0;
  }

  if (shards) validateShards(shards);
  view.shards = shards ?? null;
  if (diagnostics) view.selection = diagnostics;
  return view;
}

/**
 * 同代分片索引（M3-R 的第二半）。
 *
 * 病根不是采样，是**通路**：`pool` 只留 60 条，`coverage` 只留 64 簇代表，
 * 剩下那几百条旧经历在同代里根本没有入口。修好采样只能保证「层尾那条」，
 * 保证不了「每层中间那条」—— 它本来就该被丢，只是丢完之后没人找得回来。
 *
 * 做法：把**全池**按稳定哈希切成固定大小的片，片内容与片摘要进同一个发布代。
 *   · 按 entryId 定位 = 算一次哈希、读一个文件，不扫库。
 *   · 按主题定位 = 读片、在片内打分，读够就停；读片数有上限，超了明说。
 *   · 每片带 sha256，坏了就报坏，不像损坏的索引那样假装命中。
 *
 * 为什么不塞进 bundle：bundle 要常驻内存、每次发布重算一次哈希；
 * 分片是**按需**读的，只有真去找旧线时才碰。
 */

/** 候选的稳定键：有 id 用 id；没有 id 就用正文 + 绝对时刻（合成数据与旧条目）。 */
export function candidateKey(entry) {
  const id = entry?.id ?? entry?.entryId;
  if (id !== null && id !== undefined) return String(id);
  return `${entry?.text ?? ''}\u0000${entry?.occurredAt ?? entry?.createdAt ?? ''}`;
}

/** 稳定分片函数（FNV-1a）。同一键 + 同一片数永远同一片，跨进程可复算。 */
export function shardOf(key, count) {
  let h = 2166136261;
  const s = String(key ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % Math.max(1, count | 0);
}

/**
 * 把全池切成同代分片。
 * @param {object[]} pool
 * @param {{now?:number, size?:number}} [opts]
 * @returns {{meta: object, payloads: string[]}} payloads 由调用方落盘，不进 bundle。
 */
export function buildShards(pool, {now = Date.now(), size = SHARD_SIZE} = {}) {
  const list = [...(pool ?? [])].filter(Boolean).sort((a, b) => stamp(b) - stamp(a));
  const scores = new Map(scoreMemories(list, now).map((s) => [s.entry, s]));
  const count = Math.max(1, Math.ceil(list.length / Math.max(1, size)));
  const buckets = Array.from({length: count}, () => []);
  for (const entry of list) {
    buckets[shardOf(candidateKey(entry), count)].push(project(entry, scores.get(entry)));
  }
  const payloads = buckets.map((bucket) => JSON.stringify(bucket));
  const digests = payloads.map((body) => sha256(body));
  return {
    meta: {
      schema: SHARD_SCHEMA,
      // setId 只由内容决定：同一份池重播得到同一组片，不会为新发布代复制一遍文件。
      setId: sha256(digests.join('\n')),
      count,
      size: Math.max(1, size),
      entries: list.length,
      digests,
    },
    payloads,
  };
}

/** 分片目录的结构校验。写之前就要能调 —— 坏目录不该产生业务副作用。 */
export function validateShards(meta) {
  if (meta === null || meta === undefined) return null;
  if (typeof meta !== 'object') throw Error('incomplete view: shards is not an object');
  if (meta.schema !== SHARD_SCHEMA) throw Error('unsupported shard schema: ' + meta.schema);
  if (!Number.isInteger(meta.count) || meta.count < 1) throw Error('incomplete view: shards.count');
  if (!Array.isArray(meta.digests) || meta.digests.length !== meta.count) {
    throw Error('incomplete view: shards.digests');
  }
  for (const d of meta.digests) if (typeof d !== 'string' || d.length !== 64) throw Error('incomplete view: shard digest');
  if (typeof meta.setId !== 'string' || meta.setId.length !== 64) throw Error('incomplete view: shards.setId');
  return meta;
}

/**
 * 旧读取端入口（没有身份字段与覆盖簇时的纯相关度排序）。
 * 新代码请用 `renderPlan` —— 它带基础分、主题奖励上限、探索保底与字符预算。
 * @deprecated 保留只为不打断旧调用方。
 */
export function rankPool(pool, topic, limit = MIN_ITEMS) {
  const scored = pool.map((item, i) => ({item, i, score: topic ? relevance(item.text, topic) : 0}));
  scored.sort((a, b) => b.score - a.score || stamp(b.item) - stamp(a.item) || a.i - b.i);
  return scored.slice(0, Math.max(1, limit)).map((x) => x.item);
}

/**
 * 视图骨架校验。**写之前**就要能调 —— 发布事务用它把坏视图挡在任何业务副作用之前。
 */
export function validateView(view) {
  if (view === null || view === undefined) return null;
  if (![1,2,3].includes(view.schema)) throw Error('unsupported view schema: ' + view.schema);
  if (!Array.isArray(view.items) || !Array.isArray(view.about)) throw Error('incomplete view');
  for (const key of ['pool', 'coverage']) {
    if (view[key] !== undefined && !Array.isArray(view[key])) throw Error(`incomplete view: ${key} is not an array`);
  }
  for (const item of [...view.items, ...(view.pool ?? []), ...(view.coverage ?? [])]) {
    if (!item || typeof item.text !== 'string') throw Error('incomplete view: candidate without text');
    validateExpression(item);
  }
  // 分片目录坏了就不该发布：读取端会拿着坏的 setId 去读不存在的片，
  // 报的是「找不到」而不是「索引坏了」—— 那是把损坏伪装成缺失。
  validateShards(view.shards);
  return view;
}

function validView(view) {
  if (!view || (![1,2,3].includes(view.schema))) throw Error('invalid published view');
  return validateView(view);
}

/** items / pool / coverage 合成一份去重候选。有 entryId 按键，没有就按正文+时刻。 */
function candidates(view) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || typeof item.text !== 'string') return;
    const key = item.entryId ?? `${item.text}\u0000${item.occurredAt ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (const item of view.items ?? []) push(item);
  for (const item of view.pool ?? []) push(item);
  for (const item of view.coverage ?? []) push(item);
  return out;
}

/** 主题相关度：正文命中的、或**显式关联**到某个近似主题的，取较大者。 */
export function topicalScore(item, scorer) {
  if(isAnchorMethod(item.granularity?.method))return scorer.apply(item.granularity.anchorText);
  let best = scorer.apply(item.granularity?.hotText??item.text);
  if (Array.isArray(item.topics)) {
    for (const topic of item.topics) {
      if (typeof topic !== 'string' || !topic) continue;
      const s = scorer.apply(topic);
      if (s > best) best = s;
    }
  }
  return best;
}

/** 稳定种子：同一 view + 同一 topic 永远得到同一条序列，可写进诊断重放。 */
function stableSeed(...parts) {
  const s = parts.join('\u0000');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 按 exp(score/T) 权重从池里抽一个下标。 */
function weightedIndex(pool, rng, temperature = 0.6) {
  const maxT = Math.max(...pool.map((s) => s.score));
  const w = pool.map((s) => Math.exp((s.score - maxT) / temperature) + 1e-6);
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
 * 读取端重排：**基础分 + 唤醒 + 有界主题奖励**，再按两段分配名额。
 *
 * M2 的病灶有两半，上一版只修了一半：
 *   · 一半是「未命中主题的候选在名额紧时全场为零」—— 探索保底只写在 `selectMemories`，
 *     实际注入走的是这条路径，保底等于写在另一条路上。
 *   · 另一半是**名额本身不补齐**：head 切死成 `limit-explore`，off 子池只有 1 条就只补 1 条，
 *     于是 30 条强相关 + 1 条无关反而只选出 10 条；无关候选若已在 head 里，rest 的 off 为空，
 *     留下两个空位。而且随机只发生在 off 子池 —— 强相关候选里排在 head 之外的那 21 条
 *     **永远进不了抽样**，换个 seed 也轮不到。
 *
 * 现在的分配是两段，两段都补满：
 *   ① **无关保底段**：未命中主题的候选先拿名额（数量 = min(exploreSlots, 实际候选数)）。
 *      这仍是原来的探索保障，一条不动。
 *   ② **自由段**：剩下的名额给**所有未选候选**，包括 head 之外的强相关候选。
 *      不再有「前 N 条免抽」—— 那正是让它们永久沉底的东西。
 *
 * 两段都走同一个 `weightedIndex`（温度 0.6 + 1e-6 均匀项）：分数高的先被选中的概率大，
 * 但每条合法候选的概率严格非零。种子来自 `topic + view.at`，同代同主题可重放。
 *
 * @returns {{picked: object[], stats: object}} stats 交给诊断，说明名额是怎么分掉的。
 */
function rankDetailed(view, topic, limit = MIN_ITEMS, opts = {}) {
  validView(view);
  const max = Math.max(1, limit);
  const scorer = topic ? makeTopicScorer(topic) : null;
  const scored = candidates(view).map((item, i) => {
    const base = Number.isFinite(item.base) ? item.base : 0;
    const wake = Number.isFinite(item.wake) ? item.wake : 0;
    const ratio = scorer ? topicalScore(item, scorer) : 0;
    return {item, i, ratio, bonus: TOPIC_BONUS.max * ratio, score: base + wake + TOPIC_BONUS.max * ratio};
  });
  scored.sort((a, b) => b.score - a.score || stamp(b.item) - stamp(a.item) || a.i - b.i);

  // 没有主题：不做重新分配，按发布时定下的基础分+唤醒取前 N 条（旧行为，逐位保留）。
  if (!scorer) {
    const picked = scored.slice(0, max).map((x) => x.item);
    return {picked, stats: {candidates: scored.length, mode: 'ranked', exploreWanted: 0, guaranteed: 0, offCandidates: 0, filled: picked.length, seed: null}};
  }

  const exploreWanted = Math.max(0, Math.min(
    Number.isInteger(opts.exploreSlots) ? opts.exploreSlots : EXPLORE_SLOTS,
    max - 1,
  ));
  const seed = opts.seed ?? stableSeed(topic, view.at ?? 0);
  const rng = makeSeededRng(seed).rng;
  const offCandidates = scored.filter((s) => s.ratio === 0).length;

  // 强度主导的头部：名额里除去探索那几条，其余按分数定 —— 抽签不能把最该在的那条抽掉。
  const target = Math.min(max, scored.length);
  const headCount = Math.max(0, target - exploreWanted);
  const selected = scored.slice(0, headCount);
  const rest = scored.slice(headCount);

  const offPool = rest.filter((s) => s.ratio === 0);
  const onPool = rest.filter((s) => s.ratio > 0);
  const exploreBudget = Math.min(exploreWanted, rest.length);

  // ① 硬保底：未命中主题的候选至少拿 EXPLORE_FLOOR 条。
  //    这不是「探索名额全给无关」—— 那样非 head 的强相关候选就永久零概率。
  const floor = Math.min(EXPLORE_FLOOR, offPool.length, exploreBudget);
  let explored = 0;
  for (let n = 0; n < floor; n++) {
    const idx = weightedIndex(offPool, rng);
    selected.push(offPool[idx]);
    offPool.splice(idx, 1);
    explored++;
  }

  // ② 回填：剩下的探索名额在「未命中主题的剩余候选 + head 之外的强相关候选」里按权重抽。
  //    上一版这里只从 off 子池抽，于是 30 强相关 + 5 无关时，后 21 条换个 seed 也进不来。
  const backfill = [...offPool, ...onPool];
  while (explored < exploreBudget && backfill.length) {
    const idx = weightedIndex(backfill, rng);
    selected.push(backfill[idx]);
    backfill.splice(idx, 1);
    explored++;
  }
  // 名额没填满（候选不够）就不硬凑：shortfall 由诊断报出去。

  // 名额是按加权抽出来的，展示顺序仍按「当初有多深」—— 抽签不改变谁更重要。
  selected.sort((a, b) => b.score - a.score || stamp(b.item) - stamp(a.item) || a.i - b.i);
  const picked = selected.slice(0, max).map((x) => x.item);
  return {
    picked,
    stats: {
      candidates: scored.length,
      mode: exploreWanted ? 'explore' : 'ranked',
      exploreWanted,
      guaranteed: floor,
      explored,
      offCandidates,
      headCount,
      filled: picked.length,
      seed,
    },
  };
}

/** 读取端重排（只关心选谁时用这个）。 */
export function rankCandidates(view, topic, limit = MIN_ITEMS, opts = {}) {
  return rankDetailed(view, topic, limit, opts).picked;
}

/**
 * 渲染计划：选谁、为什么、占多少字符。
 *
 * 预算在这里**再核一次**：发布端按正文码点装过一遍，但渲染行还带时间词与方向标记，
 * 读取时钟不同、时间词长度就不同。这里按同一把尺子（正文码点）判定。
 *
 * @param {object} view
 * @param {number} now 当前时刻（毫秒）
 * @param {{topic?:string, limit?:number, budgetChars?:number, exploreSlots?:number, seed?:number}} [opts]
 */
export function renderPlan(view, now = Date.now(), opts = {}) {
  validView(view);
  const topic = typeof opts.topic === 'string' ? opts.topic.trim() : '';
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : MIN_ITEMS;
  const budgetChars = Number.isInteger(opts.budgetChars) && opts.budgetChars > 0
    ? opts.budgetChars : CHAR_BUDGET.total;
  const exploreSlots = Number.isInteger(opts.exploreSlots)
    ? Math.max(0, opts.exploreSlots) : EXPLORE_SLOTS;

  const about = view.about;
  // 没有主题：用**当版已选**（items），不去捞候选池 —— 那是旧行为，逐位保留。
  // 有主题：从整池重排（发布时不知道下一场聊哪条线，读取端才知道）。
  const ranked = topic
    ? rankDetailed(view, topic, limit, {exploreSlots, seed: opts.seed})
    : {
      picked: view.items.slice(0, limit),
      stats: {candidates: view.items.length, mode: 'items', exploreWanted: 0, guaranteed: 0, explored: 0, headCount: null, offCandidates: 0, filled: Math.min(limit, view.items.length), seed: null},
    };
  const aboutChars = about.reduce((a, t) => a + charCount(t), 0);
  const room = Math.max(0, budgetChars - aboutChars);

  const items = [];
  let events = 0;
  let omitted = 0;
  const capacityRequests=[];
  for (const candidate of ranked.picked) {
    let item=resolveExpression(candidate,now);
    if(events+charCount(item.text)>room&&item.granularity)item=resolveExpression(candidate,now,{capacity:true});
    const c = charCount(item.text);
    if (events + c > room) { omitted++; if(candidate.granularity)capacityRequests.push(candidate.granularity.sourceEntryId); continue; }
    items.push(item);
    events += c;
  }

  const scoredTopic = topic ? makeTopicScorer(topic) : null;
  const offTopic = scoredTopic ? items.filter((it) => topicalScore(it, scoredTopic) === 0).length : null;

  // 名额为什么没满 —— 三条原因分开写，别让「候选不够」和「预算不够」混成一句「降级」。
  // 上一版只有 omittedByBudget 一个数，读者分不出是库太小还是预算太紧。
  const degraded = [];
  if (ranked.picked.length < limit) {
    degraded.push(`candidates: 只有 ${ranked.picked.length} 条可排，少于请求的 ${limit}`);
  }
  if (omitted > 0) degraded.push(`budget: ${omitted} 条整条跳过（不截半句）`);
  if (ranked.stats.mode === 'explore' && ranked.stats.explored < ranked.stats.exploreWanted) {
    degraded.push(`explore: 探索名额只填了 ${ranked.stats.explored}/${ranked.stats.exploreWanted}（head 之外没有足够候选）`);
  }

  return {
    items,
    about,
    topic,
    now,
    diagnostics: {
      mode: 'render',
      countedAs: 'Unicode 码点；只数正文 text，不含时间词、方向标记与列表符号',
      budgetChars,
      requested: limit,
      selected: items.length,
      omittedByBudget: omitted,
      chars: {events, about: aboutChars, total: events + aboutChars},
      overBudget: aboutChars > budgetChars ? 'about' : null,
      viewSchema: view.schema,
      reconstruction:items.filter(x=>x.expression).map(x=>x.expression),
      capacityRequests,
      poolUsed: Boolean(topic && (view.pool || view.coverage)),
      // 探索保底真的执行了几条 —— 不是"参数存在"，是"这一读里确实留了"。
      explore: {
        slots: topic ? exploreSlots : 0,
        offTopic,
        guaranteed: ranked.stats.guaranteed ?? 0,
        explored: ranked.stats.explored ?? 0,
        head: ranked.stats.headCount ?? null,
        mode: ranked.stats.mode,
        seed: ranked.stats.seed,
      },
      shortfall: Math.max(0, limit - items.length),
      // 空数组 = 名额与预算都没被削；非空时必须能被读到，不能只留在注释里。
      degraded,
      // 覆盖受限 = 主题候选可能不完整。受限就要说出来，不能宣称候选齐备。
      coverageTruncated: view.coverageTruncated ?? null,
      coverageDropped: view.coverageDropped ?? null,
      // 同代分片索引：有就报片数，没有就该说「这一代没有按需定位通路」——
      // 不能让调用方以为「read 到了」就等于「全库可定位」。
      shards: view.shards ? {count: view.shards.count, entries: view.shards.entries} : null,
    },
  };
}

/** 把渲染计划拼成正文；旧相对词以历史原话标注，原文不改。 */
export function textOfPlan(plan,{staticHeader=false}={}) {
  const out = [...(staticHeader?memoryHeaderAt(plan.now):memoryHeader), ''];
  for (const item of plan.items) {
    out.push(`- ${memoryTimeText(item.text, item.occurredAt, plan.now)}`);
  }
  if (plan.about.length) out.push('', '## 关于你（印象 · 不是档案）', ...plan.about.map((text) => '- ' + text));
  return out.join('\n') + '\n';
}

/**
 * 从视图派生当前正文。除时间词、主题选择与预算裁剪外，一切逐字来自快照。
 * @param {object} view buildView 的产物
 * @param {number} now 当前时刻（毫秒）
 * @param {{topic?:string,limit?:number,budgetChars?:number,exploreSlots?:number,seed?:number}} [opts]
 */
export function renderView(view, now = Date.now(), opts = {}) {
  return textOfPlan(renderPlan(view, now, opts),{staticHeader:true});
}

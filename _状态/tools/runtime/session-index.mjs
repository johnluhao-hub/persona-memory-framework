#!/usr/bin/env node
/**
 * session-index.mjs —— 会话清单的「每会话最新**有效**快照」索引（T-0006 R4）
 *
 * 问题：
 *   `库/底片/会话清单.jsonl` 是**追加式历史**，同一个会话每扫一次就追加一行。
 *   实测 1543 行只对应 80 个会话。要问「这个会话现在多长」，得扫完 1543 行再比大小；
 *   更麻烦的是「最新一行」不等于「最可信一行」：一次解压失败、一次源文件被截断，
 *   都会留下一条**更晚但更差**的记录。按时间取最新，就是拿坏数据盖掉好数据。
 *
 * 这一版按执行单 §五 做，并在第二轮独立复核（R4-A/B/C/D）后按四条重写：
 *   1. **采用资格**：valid/complete/frameFailures/badLines/path/lastTime 六项分开判，
 *      不合格的行只报告、不进候选。「最新 mtime」不是资格。
 *   2. **不降级**：SHRUNK（事件数比历史上小）与 PATH_CONFLICT（同 id 换了路径）
 *      默认**保留已知有效的旧投影**并报告；要接受新的，必须针对**那个新候选**写裁定。
 *      旧版从 `adopted` 取候选，而 adopted 正是保护逻辑留下的旧证据 —— 于是「接受」写进去的
 *      永远是旧值。这一版把「保持的投影」和「待接受的候选」分成两个字段。
 *   3. **安全前缀**：索引记住「读到清单第几字节、那一段的 sha256」，**且这个边界只能停在行尾**。
 *      旧版把前缀一路推到文件末尾，末尾那条半截 JSON 就永远被算进已验证范围，
 *      补完半行后增量直接从下一行开始 —— 那半行被永久跳过。这一版前缀退到最后一个换行之后，
 *      半行既不算行、也不算坏行，下一轮从它开头重新解析。
 *   4. **给消费者用**：`film-connect` 的 readLastSeen 与「回退全表」共用**这一套**采用规则
 *      （见该文件的 readLastSeen 与 `snapshot()`），不再自己实现一份「后写覆盖」。
 *   5. **成本记账**：读/解析/总耗时与解析行数写进索引，前台与后台各自看得到。
 *
 * 只读原清单：不修改、不截断、不重排。输出到 `_状态/运行时/会话最新.json`。
 *
 * 用法：
 *   node _状态/tools/runtime/session-index.mjs                 # 打印摘要
 *   node _状态/tools/runtime/session-index.mjs --write         # 增量写索引
 *   node _状态/tools/runtime/session-index.mjs --rebuild       # 忽略旧索引全量重建
 *   node _状态/tools/runtime/session-index.mjs --issues        # 只看异常
 *   node _状态/tools/runtime/session-index.mjs --check         # 校验增量结果与全量重建一致
 *   node _状态/tools/runtime/session-index.mjs --accept-shrink <id> [--by <谁>]
 *   node _状态/tools/runtime/session-index.mjs --accept-path <id> [--by <谁>]
 */

import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const SOURCE = '库/底片/会话清单.jsonl';
export const INDEX = '_状态/运行时/会话最新.json';
export const RULINGS = '_状态/运行时/会话索引裁定.json';
export const SCHEMA = 5;
export const RULING_SCHEMA = 2;

const sha256 = v => createHash('sha256').update(v).digest('hex');
/** 去重键的短指纹（FNV-1a）：完整键 40~60 字符，压成 8 个 hex 才存得进索引。 */
function tagOf(value) {
  let h = 2166136261;
  const s = String(value);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const num = v => (Number.isFinite(v) ? v : -1);
const time = v => {
  const t = typeof v === 'number' ? v : Date.parse(v ?? '');
  return Number.isFinite(t) ? t : -Infinity;
};

/**
 * 一行快照能不能当候选。**六项分开判，不为省事合并。**
 * 返回空数组 = 合格；否则是拒绝代码，逐条写进索引给人看。
 */
export function rejectCodes(row) {
  const out = [];
  if (row.valid === false) out.push('INVALID');
  if (row.complete === false) out.push('INCOMPLETE');
  if (num(row.frameFailures) > 0) out.push('FRAME_FAILURES');
  if (num(row.badLines) > 0) out.push('BAD_LINES');
  if (typeof row.path !== 'string' || !row.path) out.push('NO_PATH');
  if (!Number.isFinite(time(row.lastTime))) out.push('NO_LAST_TIME');
  return out;
}

/** 投影需要的字段。存进索引的就是它 —— 原行不落盘。 */
function summary(row, line) {
  return {
    line,
    id: row.id,
    path: typeof row.path === 'string' ? row.path : null,
    format: row.format ?? 'v4',
    bytes: num(row.bytes),
    frames: num(row.frames),
    frameFailures: num(row.frameFailures),
    badLines: num(row.badLines),
    eventCount: num(row.eventCount),
    firstTime: row.firstTime ?? null,
    lastTime: row.lastTime ?? null,
    mtime: row.mtime ?? null,
    ingestedAt: row.ingestedAt ?? null,
  };
}

/** 选优：lastTime 大 → eventCount 大 → ingestedAt 晚。与旧版一致，调用方不用改口径。 */
const cmp = (a, b) =>
  time(b.lastTime) - time(a.lastTime) ||
  num(b.eventCount) - num(a.eventCount) ||
  time(b.ingestedAt) - time(a.ingestedAt);

function emptyAgg(anchor = null) {
  return {best: null, max: null, byPath: {}, maxByPath: {}, paths: [], seen: [], rows: 0, rejected: 0, rejectedCodes: [],
    shrinkEpoch: anchor ? {anchor, found: false, max: null} : null};
}

// 以被明确接受的清单行作为新时期起点；历史大值留在原聚合中，不再压住新基线。
// 行号及投影全部吻合才激活，清单重写后不能把旧裁定移到另一条记录上。
const sameRow = (a, b) => a && b && Object.keys(summary({}, 1)).every(k => a[k] === b[k]);

/** 把一行并进聚合。可重入 —— 增量更新的正确性全押在它身上。 */
function mergeRow(agg, row, line) {
  agg.rows++;
  const codes = rejectCodes(row);
  if (codes.length) {
    agg.rejected++;
    for (const c of codes) if (!agg.rejectedCodes.includes(c)) agg.rejectedCodes.push(c);
    // 坏行不参与任何「最优」计算：它的 eventCount 不可信，不该影响 SHRUNK 判定。
    return;
  }
  const s = summary(row, line);
  const epoch = agg.shrinkEpoch;
  if (epoch) {
    if (sameRow(s, epoch.anchor)) epoch.found = true;
    if (epoch.found && s.path === epoch.anchor.path && (!epoch.max || s.eventCount > epoch.max.eventCount)) epoch.max = s;
  }
  if (!agg.best || cmp(s, agg.best) < 0) agg.best = s;
  if (!agg.max || num(s.eventCount) > num(agg.max.eventCount)) agg.max = s;
  const p = s.path;
  if (p) {
    if (!agg.paths.includes(p)) agg.paths.push(p);
    const held = agg.byPath[p];
    if (!held || cmp(s, held) < 0) agg.byPath[p] = s;
    // 缩小只能在同一份文件里比：换了路径之后，两边的 eventCount 本来就不是一回事。
    const heldMax = agg.maxByPath[p];
    if (!heldMax || num(s.eventCount) > num(heldMax.eventCount)) agg.maxByPath[p] = s;
  }
  // 去重键只存 8 位指纹：一个会话的 19 行里绝大多数是完全重复的快照，
  // 但把完整键（40~60 字符）全存下来，索引会长成清单那么大 —— 1 万会话时约 41MB，
  // 增量省下的解析又还给了序列化。8 位 FNV 在「单会话几行到几十行」的量级上碰撞可忽略。
  const key = [num(row.eventCount), row.lastTime ?? '', num(row.bytes)].join('|');
  const tag = tagOf(key);
  if (!agg.seen.includes(tag)) agg.seen.push(tag);
}

/**
 * 解析一段 UTF-8 文本里的清单行。
 *
 * 三种尾巴分开：
 *   · 完整行里的坏 JSON → bad（BAD_LINE，实打实的坏）
 *   · 末尾**没有换行**的残句 → partial（待补半行：既不是完整行，也不是坏行）
 * 旧版把残句算坏行，于是「全量」和「增量」对同一份文件给出不同的 badLines；
 * 现在两边都把它当成「还没写完」，等下一轮补全。
 */
function parseRows(text, {lineBase = 1} = {}) {
  const rows = [], bad = [];
  let partial = null;
  if (text) {
    const lines = text.split(/\r?\n/);
    const last = lines.length - 1;
    if (last >= 0) {
      if (lines[last] === '') lines.pop();               // 正常收尾：末尾带换行
      else if (lines[last].trim()) {                     // 末尾残句：留着等下一次
        partial = {line: lineBase + last, bytes: Buffer.byteLength(lines[last]), head: lines[last].slice(0, 80)};
        lines.pop();
      } else lines.pop();                                // 纯空白尾巴：不算行
    }
    lines.forEach((raw, i) => {
      const s = raw.trim();
      if (!s) return;
      try {
        const row = JSON.parse(s);
        if (!row || typeof row.id !== 'string' || !row.id) throw Error('missing id');
        rows.push({row, line: lineBase + i});
      } catch (e) {
        bad.push({line: lineBase + i, reason: e.message});
      }
    });
  }
  return {rows, bad, partial};
}

/**
 * 裁定文件。
 *
 * schema 2 才认：每个裁定都记**被接受的那个候选**的身份（不是"当前采用的投影"），
 * 外加时间与执行者。旧 schema 1 写的 `acceptEventCount` 记的是 adopted 的值 ——
 * 那恰好是保护逻辑留下的旧证据，语义就是错的，不能拿来解释。
 */
function loadRulings(root) {
  const file = path.join(root, RULINGS);
  if (!fs.existsSync(file)) return {schema: RULING_SCHEMA, byId: {}, issue: null};
  let r;
  try {
    r = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // 坏裁定文件当成「没有裁定」，但要报出来 —— 静默等于把人的确认弄丢了还不知道。
    return {schema: RULING_SCHEMA, byId: {}, issue: {code: 'RULINGS_UNREADABLE', reason: e.message}};
  }
  if (!r || typeof r !== 'object' || !r.byId || typeof r.byId !== 'object') {
    return {schema: RULING_SCHEMA, byId: {}, issue: {code: 'RULINGS_UNREADABLE', reason: 'missing byId'}};
  }
  const legacy = Object.entries(r.byId).filter(([, v]) =>
    v && (Object.hasOwn(v, 'acceptEventCount') || Object.hasOwn(v, 'acceptLastTime') ||
      (typeof v.acceptPath === 'string')));
  if (r.schema !== RULING_SCHEMA) {
    return {
      schema: RULING_SCHEMA, byId: {},
      issue: {code: 'RULINGS_FORMAT_OUTDATED', schema: r.schema ?? null, ids: legacy.map(([id]) => id)},
    };
  }
  if (legacy.length) {
    // schema 2 里还留着旧字段：不解释、不生效，但要报。
    return {
      schema: RULING_SCHEMA,
      byId: Object.fromEntries(Object.entries(r.byId).map(([id, v]) => [id, {
        acceptShrink: v?.acceptShrink ?? null,
        acceptPath: v?.acceptPath && typeof v.acceptPath === 'object' ? v.acceptPath : null,
      }])),
      issue: {code: 'RULING_LEGACY_FIELDS', ids: legacy.map(([id]) => id)},
    };
  }
  return {schema: RULING_SCHEMA, byId: r.byId, issue: null};
}

export {loadRulings};

/** 读原始清单。坏行不抛，计入 bad —— 旧调用方（测试、诊断）只想要这个形状。 */
export function readManifest(root = process.cwd()) {
  const file = path.join(root, SOURCE);
  if (!fs.existsSync(file)) return {rows: [], bad: [], source: SOURCE, exists: false};
  const {rows, bad} = parseRows(fs.readFileSync(file, 'utf8'));
  return {rows: rows.map(r => r.row), bad, source: SOURCE, exists: true};
}

/**
 * 安全前缀：**只能停在行尾**。
 * 文件末尾没有换行时，最后那条残句不算已验证 —— 下一轮从它开头重新解析。
 */
function safePrefixBytes(buf) {
  if (buf.length === 0) return 0;
  if (buf[buf.length - 1] === 0x0a) return buf.length;
  const cut = buf.lastIndexOf(0x0a);
  return cut < 0 ? 0 : cut + 1;
}

/** 前缀里有多少个换行 —— 也就是「已经完整吃掉多少行」。物理行号靠它对齐。 */
function countNewlines(buf) {
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) n++;
  return n;
}

function restoreAgg(a) {
  return {
    best: a.best ?? null, max: a.max ?? null,
    byPath: a.byPath ?? {}, maxByPath: a.maxByPath ?? {},
    paths: Array.isArray(a.paths) ? a.paths : [],
    seen: Array.isArray(a.seen) ? a.seen : [],
    rows: num(a.rows), rejected: num(a.rejected),
    rejectedCodes: a.rejectedCodes,
    shrinkEpoch: a.shrinkEpoch,
  };
}

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const digestString = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function validSummary(s, id, rows) {
  return record(s) && s.id === id && integer(s.line, 1) && s.line <= rows &&
    typeof s.path === 'string' && s.path.length > 0 && typeof s.format === 'string' &&
    ['eventCount', 'bytes', 'frames', 'frameFailures', 'badLines'].every(k => integer(s[k], -1)) &&
    s.frameFailures <= 0 && s.badLines <= 0 && Number.isFinite(time(s.lastTime)) &&
    ['firstTime', 'mtime', 'ingestedAt'].every(k => s[k] === null || Number.isFinite(time(s[k])));
}
function validAgg(a, id, rows) {
  const valid = s => validSummary(s, id, rows);
  if (!record(a) || !integer(a.rows, 1) || !integer(a.rejected) || a.rejected > a.rows ||
      !Array.isArray(a.paths) || !a.paths.every(p => typeof p === 'string' && p.length > 0) || new Set(a.paths).size !== a.paths.length ||
      !Array.isArray(a.seen) || !a.seen.every(t => typeof t === 'string' && /^[a-f0-9]{8}$/.test(t)) || new Set(a.seen).size !== a.seen.length ||
      a.seen.length > a.rows - a.rejected || !Array.isArray(a.rejectedCodes) || !a.rejectedCodes.every(c => typeof c === 'string') ||
      !record(a.byPath) || !record(a.maxByPath)) return false;
  for (const map of [a.byPath, a.maxByPath]) {
    if (Object.keys(map).length !== a.paths.length || !a.paths.every(p => Object.hasOwn(map, p))) return false;
    if (!Object.entries(map).every(([p, s]) => valid(s) && s.path === p)) return false;
  }
  if (a.rows === a.rejected) {
    if (a.best !== null || a.max !== null || a.paths.length || a.seen.length) return false;
  } else if (!valid(a.best) || !valid(a.max) || !a.paths.includes(a.best.path) || !a.paths.includes(a.max.path) ||
      !sameRow(a.best, a.byPath[a.best.path]) || a.max.eventCount < a.best.eventCount ||
      !Object.values(a.maxByPath).every(s => s.eventCount <= a.max.eventCount && s.eventCount >= a.byPath[s.path].eventCount)) return false;
  const e = a.shrinkEpoch;
  if (e !== null && (!record(e) || !valid(e.anchor) || typeof e.found !== 'boolean' ||
      (e.found ? (!valid(e.max) || e.max.path !== e.anchor.path || e.max.line < e.anchor.line || e.max.eventCount < e.anchor.eventCount) : e.max !== null))) return false;
  return true;
}

/**
 * 检查一份索引文档能不能当增量起点 / 缓存。
 *
 * **只校验消费方真正依赖的结构**：schema、源路径、前缀、每个会话的聚合。
 * 前缀对得上只证明「源清单那一段没被改过」，不证明索引自己没坏 ——
 * 所以 sessions 的结构要单独验，验不过就退回全量，绝不半信半疑地用。
 */
export function inspectDoc(doc) {
  if (!doc || typeof doc !== 'object') return {ok: false, why: 'NOT_AN_OBJECT'};
  if (doc.schema !== SCHEMA) return {ok: false, why: 'SCHEMA_CHANGED'};
  if (doc.source?.path !== SOURCE) return {ok: false, why: 'SOURCE_CHANGED'};
  const p = doc.source?.prefix;
  if (!p || !integer(p.bytes) || !integer(p.rows) || !digestString(p.digest) || !digestString(doc.rulingsDigest)) {
    return {ok: false, why: 'NO_PREFIX'};
  }
  if (!Array.isArray(doc.sessions)) return {ok: false, why: 'NO_SESSIONS'};
  const agg = new Map();
  for (const s of doc.sessions) {
    if (!s || typeof s.id !== 'string' || !s.id || agg.has(s.id)) return {ok: false, why: 'BAD_SESSION_ENTRY'};
    const a = s.agg;
    // 旧版在这里静默跳过：没有 agg 的会话（全坏的那个）下一轮就消失了。
    // 现在缺聚合 = 索引不可信，退回全量，由原始清单重新算出来。
    if (!record(a)) {
      return {ok: false, why: 'AGG_MISSING', id: s.id};
    }
    // adopted 必须是「一条投影」或明确的 null。半截对象、字符串、数字都不认 ——
    // 消费方会拿它当 lastSeen 比对，坏形状会让「源未变」永远判成变了（或者撞进 TypeError）。
    const ad = s.adopted;
    if (ad !== null && !validSummary(ad, s.id, p.rows)) {
      return {ok: false, why: 'ADOPTED_MALFORMED', id: s.id};
    }
    if (!validAgg(a, s.id, p.rows)) return {ok: false, why: 'AGG_MALFORMED', id: s.id};
    if ((a.best === null) !== (ad === null)) return {ok: false, why: 'ADOPTED_INCONSISTENT', id: s.id};
    agg.set(s.id, restoreAgg(a));
  }
  // 类型正确也不代表内容完整：缓存内部摘要覆盖全部会话投影和聚合，防止局部损坏静默改数。
  if (doc.sessionsDigest !== sha256(JSON.stringify(doc.sessions))) return {ok: false, why: 'SESSIONS_DIGEST_MISMATCH'};
  return {
    ok: true,
    rulingsDigest: doc.rulingsDigest,
    agg,
    prefixBytes: p.bytes,
    prefixRows: Number.isInteger(p.rows) ? p.rows : null,
    prefixDigest: p.digest,
    badLines: Math.max(0, num(doc.source.badLines)),
    badLineDetails: Array.isArray(doc.source.badLineDetails) ? doc.source.badLineDetails : [],
    digest: typeof doc.source?.digest === 'string' ? doc.source.digest : null,
  };
}

/** 读旧索引作为增量起点。任何不合规都退回全量，并说出为什么。 */
function resumeState(root) {
  const file = path.join(root, INDEX);
  if (!fs.existsSync(file)) return {state: null, why: 'NO_INDEX'};
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {state: null, why: 'INDEX_UNREADABLE'};
  }
  const v = inspectDoc(doc);
  return v.ok ? {state: v, why: null} : {state: null, why: v.why};
}

/**
 * 算一份索引。
 * @param {object} opts
 *   previous  上一次算出来的索引文档（用于增量）；不传就自己去读盘，传 null 强制全量
 *   checkSource  逐会话看源文件还在不在（默认 true；压测与合成根可关）
 */
export function latest(root = process.cwd(), {now = Date.now(), previous, checkSource = true} = {}) {
  const t0 = Date.now();
  const file = path.join(root, SOURCE);
  const rulings = loadRulings(root);
  const rulingsDigest = sha256(JSON.stringify(rulings.byId));
  const issues = [];
  if (rulings.issue) issues.push(rulings.issue);

  if (!fs.existsSync(file)) {
    issues.push({code: 'SOURCE_MISSING', source: SOURCE});
    return {
      schema: SCHEMA, generatedAt: new Date(now).toISOString(),
      source: {path: SOURCE, bytes: 0, rows: 0, badLines: 0, badLineDetails: [], partial: null, digest: null, prefix: {bytes: 0, rows: 0, digest: sha256('')}},
      sessions: [], sessionsDigest: sha256(JSON.stringify([])), rulingsDigest, issues,
      cost: {readMs: Date.now() - t0, parseMs: 0, totalMs: Date.now() - t0, rowsParsed: 0, incremental: false, resumeWhy: 'SOURCE_MISSING', lagBytes: 0},
    };
  }

  const tRead = Date.now();
  const buf = fs.readFileSync(file);
  const readMs = Date.now() - tRead;

  // ── 已验证前缀：摘要对得上、且落在行尾，才敢只解析尾巴 ──────────────
  // `previous` 传 null 表示**强制全量**（校验、重建用）；不传才允许自己去找磁盘索引。
  // 这两件事必须分开：否则 `--check` 的两个结果会都用上索引，自己跟自己比。
  const prevWrap = previous === undefined
    ? resumeState(root)
    : (previous ? {state: inspectDoc(previous), why: null} : {state: null, why: 'FORCED_FULL'});
  let agg = new Map();
  let prefixBytes = 0, prefixRows = 0, incremental = false, lagBytes = 0;
  let badDetails = [];
  let resumeWhy = prevWrap.why;

  const pv = prevWrap.state?.ok ? prevWrap.state : null;
  if (prevWrap.state && !prevWrap.state.ok) resumeWhy = prevWrap.state.why;
  if (pv && pv.rulingsDigest !== rulingsDigest) resumeWhy = 'RULINGS_CHANGED';
  if (pv && pv.rulingsDigest === rulingsDigest) {
    const pb = pv.prefixBytes;
    const aligned = pb === 0 || (pb <= buf.length && buf[pb - 1] === 0x0a);
    if (pb <= buf.length && aligned && sha256(buf.subarray(0, pb)) === pv.prefixDigest) {
      agg = pv.agg;
      prefixBytes = pb;
      prefixRows = pv.prefixRows ?? countNewlines(buf.subarray(0, pb));
      badDetails = pv.badLineDetails;
      incremental = pb > 0;
      lagBytes = Math.max(0, buf.length - pb);
      resumeWhy = null;
    } else {
      // 前缀落在半行上（外部改写）或摘要对不上：不可信，全量重建。绝不「丢掉这半行继续」。
      resumeWhy = aligned ? 'PREFIX_MISMATCH' : 'PREFIX_UNALIGNED';
    }
  }

  // ── 只解析前缀之后的完整尾巴 ───────────────────────────────────────
  const tParse = Date.now();
  let tail;
  if (prefixBytes > 0 && prefixBytes > safePrefixBytes(buf)) {
    // 防御：上一轮写的边界比「当前安全边界」还靠后（不该发生）——退回全量。
    prefixBytes = 0; prefixRows = 0; agg = new Map(); badDetails = []; incremental = false;
    resumeWhy = 'PREFIX_BEYOND_SAFE';
    tail = buf;
  } else {
    tail = buf.subarray(prefixBytes);
  }
  const lineBase = prefixRows + 1;
  const {rows, bad, partial} = parseRows(tail.toString('utf8'), {lineBase});
  for (const {row, line} of rows) {
    const id = row.id;
    let a = agg.get(id);
    if (!a) { a = emptyAgg(rulings.byId[id]?.acceptShrink?.row ?? null); agg.set(id, a); }
    mergeRow(a, row, line);
  }
  const parseMs = Date.now() - tParse;
  // 坏行诊断要跟着前缀一起活下来：增量下一轮不再解析前缀，若只报本次尾巴里的坏行，
  // 同一份清单在增量与全量之间会给出不同的 issues —— 那是「诊断不可重建」。
  badDetails = [...badDetails, ...bad];
  for (const b of badDetails) issues.push({code: 'BAD_LINE', ...b});

  // ── 逐会话定投影 ──────────────────────────────────────────────────
  const sessions = [];
  for (const [id, a] of agg) {
    const ruling = rulings.byId[id] ?? null;
    sessions.push(projectSession(root, id, a, ruling, {checkSource, issues}));
  }
  sessions.sort((x, y) => time(y.adopted?.lastTime) - time(x.adopted?.lastTime) || x.id.localeCompare(y.id));

  // 新前缀 = 当前安全边界（行尾）。半行留给下一轮，不吞、不丢、不重复。
  const safe = safePrefixBytes(buf);
  const newPrefixRows = safe === prefixBytes ? prefixRows : countNewlines(buf.subarray(0, safe));
  // rows 是清单的**物理行数**（含空行、坏行）。safe 之后没有换行，
  // 所以它等于整份文件的换行数 —— 不能再把尾巴里的行加一遍（那会翻倍）。
  const totalRows = newPrefixRows;

  return {
    schema: SCHEMA,
    generatedAt: new Date(now).toISOString(),
    source: {
      path: SOURCE,
      bytes: buf.length,
      rows: totalRows,
      badLines: badDetails.length,
      // 坏行明细跟着前缀一起持久化：增量下一轮不重解析前缀，只报本次尾巴里的坏行，
      // 会给出与全量不同的 issues —— 那是「诊断不可重建」。
      badLineDetails: badDetails,
      partial: partial ? {line: partial.line, bytes: partial.bytes, head: partial.head} : null,
      digest: sha256(buf),
      // 下一轮的起点：**行尾**才是起点。半行不计入已验证范围。
      prefix: {bytes: safe, rows: newPrefixRows, digest: sha256(buf.subarray(0, safe))},
    },
    sessions,
    sessionsDigest: sha256(JSON.stringify(sessions)),
    rulingsDigest,
    issues,
    cost: {readMs, parseMs, totalMs: Date.now() - t0, rowsParsed: rows.length, incremental, resumeWhy, lagBytes},
  };
}

/**
 * 一个会话最终采用哪一行，以及**被挡住的那个候选是谁**。
 *   正常          —— 合格行里最新的那条
 *   PATH_CONFLICT —— 同 id 出现过多个路径：保留最早那条路径的投影，新路径记进 candidatePath
 *   SHRUNK        —— 最新合格行的事件数比历史最大还小：保留大的那条，小的记进 candidateShrink
 *   无合格行       —— 不采用任何一条，明说 NO_VALID_ROW（**聚合照存**，下一轮不能消失）
 *
 * candidate* 是给人下裁定的对象；adopted 是当前还站在上面的证据。两者绝不混用。
 */
function projectSession(root, id, a, ruling, {checkSource, issues}) {
  const base = {
    id,
    rows: a.rows,
    distinct: a.seen.length,
    duplicates: Math.max(0, a.rows - a.seen.length),
    rejected: a.rejected,
    rejectedCodes: a.rejectedCodes,
    paths: a.paths,
  };
  if (!a.best) {
    issues.push({code: 'NO_VALID_ROW', id, rows: a.rows, rejected: a.rejected, codes: a.rejectedCodes});
    // agg 必须带出去：旧版这里漏了它，resumeState 于是跳过整个会话，
    // 一个「只有坏行」的会话就在增量结果里凭空消失，看起来像没有问题。
    return {...base, adopted: null, adoptedFrom: 'none', suspect: 'NO_VALID_ROW',
      candidateShrink: null, candidatePath: null, agg: a};
  }

  const newest = a.best;
  let adopted = newest;
  let adoptedFrom = 'latest-valid';
  let suspect = null;
  let candidateShrink = null;
  let candidatePath = null;

  // ── 路径：默认保留最早那条，除非有人裁定接受具体一条 ──────────────
  // 裁定存的是**被接受的那一行**，不是「当前采用的投影」——后者正是保护逻辑的产物，
  // 拿它当候选，写回去的永远是旧值（R4-B 的病根）。
  const accPath = ruling?.acceptPath?.row ?? null;
  if (a.paths.length > 1) {
    if (accPath && accPath.path === newest.path) {
      adoptedFrom = 'accepted-path';
    } else {
      // 裁定只决定保留哪个路径；该路径后来增长/接受缩小，不能被旧裁定快照覆盖。
      // 先取当前有效候选，再由下面同路径的历史/裁定时期基线执行缩小保护。
      const keptPath = accPath?.path ?? a.paths[0];
      const keep = a.byPath[keptPath] ?? accPath ?? adopted;
      if (keep !== adopted) { adopted = keep; }
      adoptedFrom = accPath ? 'accepted-path' : 'previous-valid';
      suspect = 'PATH_CONFLICT';
      candidatePath = {row: newest, keptPath: adopted.path, keptEventCount: num(adopted.eventCount)};
      issues.push({
        code: 'PATH_CONFLICT', id, paths: [...a.paths],
        adoptedPath: adopted.path, newerPath: newest.path, candidateLine: newest.line,
      });
    }
  }

  // ── 缩小：同一份文件里，最新合格行的事件数小于已知有效基线 ──────────
  // 接受一次缩小 = **承认更小的数成为新基线**，不是"这次放行、下次还拿历史最大值比"。
  // 否则接受完 3 条，下一次 2 条又被 40 条那条顶回去，裁定等于没做。
  // 基线换位之后，后来又缩到 2 条时仍会重新报 —— 旧裁定不永久豁免新变化。
  const histMax = a.maxByPath?.[adopted.path] ?? a.max;
  const accRow = ruling?.acceptShrink?.row ?? null;
  const epoch = a.shrinkEpoch;
  const accHere = accRow && accRow.path === adopted.path && epoch?.found && sameRow(epoch.anchor, accRow) ? accRow : null;
  if (accRow && !epoch?.found) issues.push({code: 'RULING_TARGET_MISSING', id, line: accRow.line});
  const keep = accHere ? epoch.max : histMax;
  const baseline = keep ? num(keep.eventCount) : -1;
  if (baseline > num(adopted.eventCount)) {
    candidateShrink = {row: adopted, keptEventCount: num(keep.eventCount), keptLine: keep.line};
    issues.push({
      code: 'EVENT_COUNT_SHRUNK', id,
      kept: num(keep.eventCount), keptLine: keep.line,
      newer: num(adopted.eventCount), newerLine: adopted.line,
      candidateLine: adopted.line,
    });
    adopted = keep;
    adoptedFrom = accHere ? 'accepted-shrink' : 'previous-valid';
    suspect = suspect ?? 'SHRUNK';
  }
  if (candidatePath) {
    candidatePath.keptPath = adopted.path;
    candidatePath.keptEventCount = num(adopted.eventCount);
  }

  // 源文件还在不在。**不影响采用结论** —— 投影记的是历史事实，
  // 文件没了是「现在读不到」，不是「当初没发生」。
  let sourcePresent = null;
  if (checkSource && adopted.path) {
    sourcePresent = fs.existsSync(adopted.path);
    if (!sourcePresent) issues.push({code: 'SOURCE_GONE', id, path: adopted.path});
  }

  return {
    ...base,
    adopted,
    adoptedFrom,
    suspect,
    candidateShrink,
    candidatePath,
    sourcePresent,
    agg: a,
  };
}

/** 落盘。原子替换；原清单不动。 */
export function persistIndex(root, data) {
  const target = path.join(root, INDEX);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, target);
  return {
    path: INDEX,
    sessions: data.sessions.length,
    issues: data.issues.length,
    incremental: data.cost.incremental,
    rows: data.source.rows,
    lagBytes: data.cost.lagBytes ?? 0,
    cost: data.cost,
  };
}

export function writeIndex(root = process.cwd(), {now = Date.now(), previous, checkSource = true} = {}) {
  const data = latest(root, {now, previous, checkSource});
  return persistIndex(root, data);
}

/**
 * 读一份可用索引给消费者。
 *
 * 两道关：
 *   1. 前缀逐字节对得上 —— 证明「索引记的那一段清单没被改过」；
 *   2. **结构完好** —— sessions / 每会话 agg 都在。
 * 第二道是这轮补的：旧版只查前缀，于是一份「前缀摘要正确、sessions 却是 null」的索引
 * 会被原样返回，消费者遍历时当场抛 `doc.sessions is not iterable`。前缀吻合不能证明缓存没坏。
 *
 * 通过则返回文档（带 lagBytes）；不通过一律 null，调用方用同一套规则重算。
 */
export function readIndex(root = process.cwd()) {
  const file = path.join(root, INDEX);
  if (!fs.existsSync(file)) return null;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const v = inspectDoc(doc);
  if (!v.ok) return null;
  if (v.rulingsDigest !== sha256(JSON.stringify(loadRulings(root).byId))) return null;
  const sourceFile = path.join(root, SOURCE);
  if (!fs.existsSync(sourceFile)) return null;
  const size = fs.statSync(sourceFile).size;
  const pb = v.prefixBytes;
  if (size < pb) return null;
  const head = readHead(sourceFile, pb);
  if (head.length !== pb) return null;
  if (pb > 0 && head[pb - 1] !== 0x0a) return null;      // 边界不在行尾 = 不可用
  if (sha256(head) !== v.prefixDigest) return null;
  doc.lagBytes = size - pb;
  return doc;
}

/** 只读文件开头 n 字节，不把整份清单读进内存。 */
function readHead(file, n) {
  if (n === 0) return Buffer.alloc(0);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const got = fs.readSync(fd, buf, off, n - off, off);
      if (got <= 0) break;
      off += got;
    }
    return buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 消费者视角的一份快照：**先试索引，不行就按同一套规则重算**。
 *
 * 这条是 R4-C 的修法。旧版回退路径是「扫全表、只滤 valid===false、后写覆盖」——
 * 那是第二套采用规则，没有完整性、坏帧、坏行、SHRUNK/路径裁定，
 * 于是删掉派生缓存这种「只该改变读取成本」的动作，改变了证据采用结论。
 * 现在两条路都走 `latest()`：索引可用就增量，不可用就全量，结论一致。
 */
export function snapshot(root = process.cwd(), {now = Date.now()} = {}) {
  const t0 = Date.now();
  const prev = readIndex(root);
  // prev 为 null 时**不传 previous**（而不是传 null）：让 latest 自己读盘，
  // 这样 resumeWhy 说的是真实原因（SCHEMA_CHANGED / PREFIX_MISMATCH / AGG_MISSING…），
  // 而不是一律 FORCED_FULL —— 降级原因要给人看，不能糊成一句。
  const data = latest(root, {now, previous: prev ?? undefined, checkSource: false});
  return {
    data,
    via: prev ? 'index' : 'recomputed',
    lagBytes: prev?.lagBytes ?? 0,
    caughtUpBytes: prev?.lagBytes ?? 0,
    ms: Date.now() - t0,
  };
}

/** 派生索引的写失败只影响下次读取成本，不回滚已经完成的业务提交。 */
export function settleIndex(root = process.cwd()) {
  try {
    const after = snapshot(root), w = persistIndex(root, after.data);
    return {written: true, path: INDEX, rows: w.rows, sessions: w.sessions, issues: w.issues,
      lagBytes: after.lagBytes, via: after.via};
  } catch (e) { return {written: false, error: e.message}; }
}
export function settledIndexLine(result) {
  return result.written
    ? `索引追平：${result.path}（清单 ${result.rows} 行 · 会话 ${result.sessions} 个 · 异常 ${result.issues} 条）`
    : `索引写回失败（不影响本次接入）：${result.error}`;
}

function writeRuling(root, id, patch, {by = 'cli'} = {}) {
  const file = path.join(root, RULINGS);
  let doc = {schema: RULING_SCHEMA, byId: {}};
  if (fs.existsSync(file)) {
    try {
      const old = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (old && typeof old === 'object' && old.byId && typeof old.byId === 'object') {
        doc = {schema: RULING_SCHEMA, byId: old.byId};
      }
    } catch { /* 坏文件：覆盖成新的，但这次是显式命令，不是静默丢 */ }
  }
  const stamp = {at: new Date().toISOString(), by};
  const next = {...(doc.byId[id] ?? {})};
  for (const [k, v] of Object.entries(patch)) {
    if (v == null) delete next[k];
    else next[k] = {...v, ...stamp};
  }
  doc.byId[id] = next;
  doc.schema = RULING_SCHEMA;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return doc.byId[id];
}

function cli(argv) {
  const root = process.cwd();
  const argOf = flag => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
  const by = argOf('--by') ?? process.env.DSH_EXECUTOR ?? 'cli';

  if (argv.includes('--issues')) {
    const data = latest(root);
    console.log(JSON.stringify({issues: data.issues, source: data.source, cost: data.cost}, null, 1));
    process.exitCode = data.issues.length ? 1 : 0;
    return;
  }
  if (argv.includes('--write')) return console.log(JSON.stringify(writeIndex(root), null, 1));
  if (argv.includes('--rebuild')) {
    const out = writeIndex(root, {previous: null});
    return console.log(JSON.stringify({...out, rebuiltFrom: 'scratch'}, null, 1));
  }
  if (argv.includes('--check')) {
    // 增量结果必须与全量重建逐会话一致 —— 索引可以删，结果不能变。
    // 比的是**全部可核验结论**：会话投影（含行号）、异常、总行数、坏行、待补半行。
    const incremental = latest(root);
    const full = latest(root, {previous: null});
    const norm = d => JSON.stringify({
      sessions: d.sessions,
      issues: [...d.issues].map(i => JSON.stringify(i)).sort(),
      rows: d.source.rows,
      badLines: d.source.badLines,
      partial: d.source.partial ?? null,
    });
    const a = norm(incremental), b = norm(full);
    const same = a === b;
    console.log(JSON.stringify({
      same,
      sessions: {incremental: incremental.sessions.length, full: full.sessions.length},
      rows: {incremental: incremental.source.rows, full: full.source.rows},
      badLines: {incremental: incremental.source.badLines, full: full.source.badLines},
      partial: {incremental: incremental.source.partial ?? null, full: full.source.partial ?? null},
      issues: {
        incremental: incremental.issues.map(i => i.code),
        full: full.issues.map(i => i.code),
      },
      incrementalCost: incremental.cost,
      fullCost: full.cost,
      ...(same ? {} : {firstDifference: firstDiff(a, b)}),
    }, null, 1));
    process.exitCode = same ? 0 : 1;
    return;
  }
  // ── 裁定：必须针对**被挡住的那个候选**，不是当前采用的投影 ──────────
  // 而且必须从当前清单重算一遍再取候选：读旧索引会拿到上一轮的候选，
  // 那正是「接受旧的、写回旧的」的来源。
  if (argv.includes('--accept-shrink') || argv.includes('--accept-path')) {
    const wantPath = argv.includes('--accept-path');
    const flag = wantPath ? '--accept-path' : '--accept-shrink';
    const id = argOf(flag);
    if (!id) throw Error(flag + ' requires a session id');
    const before = latest(root, {previous: null});
    const s = before.sessions.find(x => x.id === id);
    if (!s) throw Error('unknown session: ' + id);
    const cand = wantPath ? s.candidatePath : s.candidateShrink;
    if (!cand) {
      throw Error(flag + ': 这个会话当前没有被挡住的' + (wantPath ? '路径' : '缩小') + '候选；不猜、不写空裁定');
    }
    const patch = wantPath
      ? {acceptPath: {row: cand.row, path: cand.row.path, fromPath: cand.keptPath}}
      : {acceptShrink: {row: cand.row, eventCount: num(cand.row.eventCount), lastTime: cand.row.lastTime ?? null, path: cand.row.path}};
    const ruling = writeRuling(root, id, patch, {by});
    // 接受后立刻重建，让裁定当场生效 —— 返回里带核验结果，不用再去猜。
    const after = writeIndex(root, {previous: null});
    const doc = JSON.parse(fs.readFileSync(path.join(root, INDEX), 'utf8'));
    const check = doc.sessions.find(x => x.id === id);
    console.log(JSON.stringify({
      id, accepted: ruling,
      verified: check ? {
        adoptedEventCount: num(check.adopted?.eventCount),
        adoptedPath: check.adopted?.path ?? null,
        adoptedFrom: check.adoptedFrom,
        suspect: check.suspect,
        issues: doc.issues.filter(i => i.id === id).map(i => i.code),
      } : null,
      index: after,
    }, null, 1));
    return;
  }

  const data = latest(root);
  const dup = data.sessions.reduce((n, s) => n + num(s.duplicates), 0);
  console.log(JSON.stringify({
    source: data.source,
    sessions: data.sessions.length,
    duplicateRows: dup,
    issues: data.issues.length,
    incremental: data.cost.incremental,
    cost: data.cost,
    biggest: [...data.sessions]
      .filter(s => s.adopted)
      .sort((a, b) => num(b.adopted.eventCount) - num(a.adopted.eventCount))
      .slice(0, 3)
      .map(s => ({id: s.id.slice(0, 20), eventCount: s.adopted.eventCount, rows: s.rows})),
  }, null, 1));
}

/** 只给 --check 用：指出第一处不同，别让人对着两团结论瞎猜。 */
function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return {at: i, incremental: a.slice(Math.max(0, i - 60), i + 60), full: b.slice(Math.max(0, i - 60), i + 60)};
}

const isMain = !!process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) {
  try { cli(process.argv.slice(2)); }
  catch (e) { console.error((e.code ?? 'ERROR') + ' ' + e.message); process.exitCode = 1; }
}

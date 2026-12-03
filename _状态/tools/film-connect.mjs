#!/usr/bin/env node
/**
 * film-connect.mjs —— 底片层接线（把 DSH 会话记录读进库，不搬存储）
 *
 * 底片层的定义（正本 2.3A）：**全量 · 只追加 · 机器格式 · 永不删除、永不改写**。
 *
 * 关键决定：**不复制会话文件。**
 *   DSH 已经在 `~/.dsh/sessions/<工作区slug>/<会话ID>/session.v4.jsonl.zstd` 存了全量，
 *   再复制一份 = 双份存储 + 两条会分叉的真相。
 *   底片层要的是**可查性**，不是"再存一遍"—— 所以这里建的是：
 *     · `库/底片/会话清单.jsonl`   —— 索引（每条会话一行，含路径与统计）
 *     · `库/底片/events/<id>.jsonl` —— 事件流**元数据**（seq/type/time/size，不含正文）
 *
 * 为什么只存元数据不存正文：底片要能回答"她当时到底看见了什么"。
 *   正文可以从源文件按 seq 取回（源永远在），而元数据让"取回"变成一次定位，不是一次全扫。
 *   ⚠️ 这是可逆的：真要全量正文，改 `--with-text` 即可，代价是库变大（实测 6 MB/会话）。
 *   ⚠️ 但**别拿 `--with-text` 当常规手段** —— 正文进底片就违反了三层分工。
 *      要读正文请走 `memory-distill.mjs`（它按需从源文件解码，不落盘）。
 *
 * ⚠️ 多帧 zstd 陷阱（2026-10-16 实测）：
 *   DSH 的会话文件是**上千个 zstd 帧拼接**（本次 973 帧），
 *   `zstdDecompressSync(整个文件)` 只解**第一帧** → 看起来"压缩 2 MB 解压 0 KB 只有 1 行"。
 *   正解：扫 28 B5 2F FD 帧头，逐帧解压再拼。
 *
 * ⚠️ 2026-10-16 修：CLI 段原本是**顶层无条件执行**的 —— 谁 `import` 本文件（比如
 *   `memory-distill.mjs` 要借用 `decodeFrames`）就会连带跑一遍全量接入。
 *   和 `render-2.mjs` / `memory-select.mjs` 是**同一个坑的第三份**（P-002：修一处要把同类找全）。
 *   现在整段包进 `runCli()`，只有直接执行时才跑。
 *
 * 用法：
 *   node _状态/tools/film-connect.mjs             # 增量接入（已接入的跳过）
 *   node _状态/tools/film-connect.mjs --all       # 全量重扫
 *   node _状态/tools/film-connect.mjs --stats     # 只看现状
 *   node _状态/tools/film-connect.mjs --session <id>  # 只接一个会话
 */

import { routeCli } from './runtime/staging.mjs';
import { snapshot as sessionSnapshot, settleIndex, settledIndexLine } from './runtime/session-index.mjs';
routeCli(import.meta.url);
import { readFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';
import {config as runtimeConfig,readJson as readRuntimeJson} from './runtime/storage.mjs';
import {sourceFiles,duplicateSourceIds} from './runtime/workspaces.mjs';
import {readSource as readRuntimeSource} from './runtime/source.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');
const FILM = join(ROOT, '库', '底片');
const EVENTS = join(FILM, 'events');
const INDEX = join(FILM, '会话清单.jsonl');

/**
 * 会话源根：默认 <homedir>/.dsh/sessions（Windows 走 USERPROFILE）。
 * 允许 DSH_SESSIONS_ROOT 显式覆盖（测试 / 迁移目录）。不再硬编码某用户。
 * ⚠️ 平台绑定：换平台时这里要分叉（第二个平台的会话记录在别处、格式也不同）。
 */
export function defaultSessionsRoot() {
  const home = process.env.USERPROFILE || homedir();
  return join(home, '.dsh', 'sessions');
}
export const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT
  ? resolve(process.env.DSH_SESSIONS_ROOT)
  : defaultSessionsRoot();
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_HEADER_LEN = 4; // magic 本身；具体帧长由 zstd 解析决定，见 decodeFrames

/** 规范化源路径，便于跨平台比较（统一 / 且 resolve 到绝对路径） */
function normPath(p) {
  return resolve(p).replace(/\\/g, '/');
}

// ── 多帧 zstd 解码 ─────────────────────────────────────────────────────────

/**
 * 多帧 zstd 解码。
 * 兼容旧接口 { text, frames, failed }；新增 valid/complete/failedFrames/failedAt/reason。
 * - failed：解压失败的帧数（旧语义，保留）。
 * - complete：false 表示这批字节流无法确信已完整解码（有帧解压失败，或只有尾部半帧），
 *   调用方必须视为“未完成，等待重试”，不得作为成功接入推进水位。
 */
export { decodeFrames, splitCompleteLines } from './runtime/dsh-codec.mjs';
import { decodeFrames, splitCompleteLines } from './runtime/dsh-codec.mjs';

// ── 找会话目录（工作区 slug → 目录名） ─────────────────────────────────────

/**
 * canonical 项目 key（与真实 DSH 的 projectKey 对齐）。
 * 规则：遍历 UTF-16 code units；'/'、'\\'、':' 连续一串合成一个 '-'；
 * 仅 [A-Za-z0-9._-] 原样且 '~' 必须转义；其他 code unit 编码 '~' + 4 位大写 HEX（没有结尾 '~'）；
 * 去前导 '-'，为空用 root，截 251 字符，外包 '--'。
 * 例：cwd='F:\\demo示例' -> '--F-demo~793A~4F8B--'
 */
export function projectKey(cwd) {
  const str = String(cwd ?? '');
  let out = '';
  let sep = false; // 上一个 code unit 是分隔符串
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i);
    const ch = str[i];
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!sep) out += '-';
      sep = true;
      continue;
    }
    sep = false;
    if (/[A-Za-z0-9._-]/.test(ch) && ch !== '~') {
      out += ch;
    } else {
      out += '~' + cu.toString(16).toUpperCase().padStart(4, '0');
    }
  }
  out = out.replace(/^-+/, '');
  if (!out) out = 'root';
  if (out.length > 251) out = out.slice(0, 251);
  return `--${out}--`;
}

/** 旧 slug：仅作唯一兼容候选保留，绝不全局回退、不跨目录猜。 */
function legacySlug(cwd) {
  let s = '';
  for (const ch of cwd) {
    const c = ch.charCodeAt(0);
    if (ch === '\\' || ch === '/') s += '-';
    else if (c < 0x80) s += ch;
    else s += `~${c.toString(16).toUpperCase().padStart(4, '0')}~`;
  }
  return `--${s}--`;
}

/**
 * 按 cwd 反查会话目录。
 * 严格解析：精确 slug → 唯一去 ~ 兼容 slug。0 个匹配返回 []；多个匹配（歧义）返回 [] 并给出诊断。
 * 绝不回退扫描全部工作区。
 * 扩展返回 { sessions, root, matched, reason }，sessions 兼容旧数组用法？——不，旧调用方只用返回数组，
 * 这里保留对外 listSessions(cwd) 返回数组；另提供 explainListSessions(cwd) 给出诊断。
 */
function resolveWorkspaceDir(cwd) {
  const want = projectKey(cwd);
  const legacy = legacySlug(String(cwd ?? ''));
  let roots = [];
  try {
    roots = readdirSync(SESSIONS_ROOT).filter((d) => {
      try { return statSync(join(SESSIONS_ROOT, d)).isDirectory(); } catch { return false; }
    });
  } catch (e) {
    return { dirs: [], reason: `sessions-root-unreadable: ${SESSIONS_ROOT}` };
  }
  // 1) canonical 精确匹配（唯一）
  const exact = roots.filter((d) => d === want);
  if (exact.length === 1) return { dirs: exact, reason: null, key: 'canonical' };
  if (exact.length > 1) return { dirs: [], reason: `ambiguous-exact: ${exact.join(',')}` };
  // 2) 唯一兼容候选：旧 slug 精确匹配（只在 canonical 缺失时用，且必须唯一）
  if (legacy !== want) {
    const l = roots.filter((d) => d === legacy);
    if (l.length === 1) return { dirs: l, reason: null, key: 'legacy' };
    if (l.length > 1) return { dirs: [], reason: `ambiguous-legacy: ${l.join(',')}` };
  }
  // 不做模糊/去~匹配，不跨目录猜
  return { dirs: [], reason: `no-workspace-mapping: ${want}` };
}

export function explainListSessions(cwd) {
  const { dirs, reason } = resolveWorkspaceDir(cwd);
  if (!dirs.length) return { sessions: [], matched: dirs, reason };
  const out = [];
  for (const r of dirs) {
    const base = join(SESSIONS_ROOT, r);
    let ids = [];
    try { ids = readdirSync(base); } catch { continue; }
    for (const id of ids) {
      // v4 优先；同 id 只有 v3 时用 v3（2026-10-16 GLM 验收指出：漏了 6 个 v3 会话）
      const p4 = join(base, id, 'session.v4.jsonl.zstd');
      const p3 = join(base, id, 'session.v3.jsonl.zstd');
      const s4 = statSync(p4, { throwIfNoEntry: false });
      const s3 = statSync(p3, { throwIfNoEntry: false });
      if (s4) out.push({ id, path: p4, format: 'v4', bytes: s4.size, mtime: s4.mtimeMs });
      else if (s3) out.push({ id, path: p3, format: 'v3', bytes: s3.size, mtime: s3.mtimeMs });
    }
  }
  return { sessions: out, matched: dirs, reason: null };
}

export function listSessions(cwd) {
  return explainListSessions(cwd).sessions;
}

// ── 接入一个会话 ───────────────────────────────────────────────────────────

/** 读源并做读取前后 stat 一致性检查；不一致或读失败返回 null 由调用方报错不推进水位 */
function readSourceConsistent(s) {
  const before = statSync(s.path, { throwIfNoEntry: false });
  if (!before) return { ok: false, reason: 'source-missing', before: null };
  let buf;
  try { buf = readFileSync(s.path); } catch (e) { return { ok: false, reason: `read-error: ${e.message}`, before } }
  const after = statSync(s.path, { throwIfNoEntry: false });
  if (!after) return { ok: false, reason: 'source-vanished', before, after: null };
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    return { ok: false, reason: 'source-changed-during-read', before, after };
  }
  if (buf.length !== before.size) return { ok: false, reason: 'size-mismatch-after-read', before, after, bufLen: buf.length };
  return { ok: true, buf, stat: before };
}

/**
 * 接入一个会话。返回 { ok, record, events, error }。
 * ok=false 时不产出 record（不推进水位、不覆盖事件缓存）；上一份有效快照因此保持可用。
 * 兼容旧接口：旧调用方解构 { record, events } 仍可工作，但新增 ok 标志需检查。
 */
export function ingest(s, withText = false, prev = null) {
  const rs = readSourceConsistent(s);
  if (!rs.ok) return { ok: false, record: null, events: null, error: rs.reason };
  const { buf, stat: st } = rs;
  const dec = decodeFrames(buf);
  if (!dec.complete) {
    return { ok: false, record: null, events: null, error: `decode-incomplete: ${dec.reason} (frames=${dec.frames}, failed=${dec.failed})` };
  }
  const { lines, incomplete } = splitCompleteLines(dec.text);
  if (incomplete) {
    return { ok: false, record: null, events: null, error: 'trailing-partial-frame (incomplete line; wait & retry)' };
  }

  const counts = {};
  const events = [];
  let firstTime = null, lastTime = null;
  let badLines = 0;

  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { counts['__坏行'] = (counts['__坏行'] ?? 0) + 1; badLines++; continue; }
    const t = o.type ?? 'unknown';
    counts[t] = (counts[t] ?? 0) + 1;
    const time = o.time ?? (o.createdAt ? Number(o.createdAt) : null);
    if (time) { if (firstTime === null) firstTime = time; lastTime = time; }
    const ev = { seq: o.seq ?? null, type: t, time, bytes: Buffer.byteLength(line) };
    if (withText) {
      // 只在 --with-text 时带正文，且只带"说话"的那几类
      if (/user\/message|assistant\/message|tool\/result/.test(t)) {
        const d = o.data ?? o;
        ev.text = JSON.stringify(d).slice(0, 4000);
      }
    }
    events.push(ev);
  }

  // 任何坏行 → 拒绝整次接入（不得提交 complete:true 记录，即使事件数没下降）
  if (badLines > 0) {
    return { ok: false, record: null, events: null, error: `bad-lines: ${badLines} (refuse to commit complete record)` };
  }

  // 本次可见事件数少于上一有效快照 → 不覆盖、不推进水位
  if (prev && typeof prev.eventCount === 'number' && events.length < prev.eventCount) {
    return { ok: false, record: null, events: null, error: `event-regression: now=${events.length} prev=${prev.eventCount}` };
  }

  const mtimeMs = Math.round(st.mtimeMs);
  const bytes = st.size;   // 实际读取前后的 stat.size，不用扫描期可能已过期的 s.bytes
  return {
    ok: true,
    error: null,
    events,
    record: {
      id: s.id, format: s.format ?? 'v4', path: normPath(s.path), bytes,
      frames: dec.frames, frameFailures: dec.failed,
      valid: true, complete: true,
      badLines,
      srcBytes: bytes,
      srcMtimeMs: mtimeMs,
      mtime: new Date(mtimeMs).toISOString(),     // 毫秒精度保留
      eventCount: events.length,
      firstTime: firstTime ? new Date(firstTime).toISOString() : null,
      lastTime: lastTime ? new Date(lastTime).toISOString() : null,
      types: counts,
      ingestedAt: new Date().toISOString(),
    },
  };
}

// ── CLI（只在直接执行时跑 —— 见文件头的说明）────────────────────────────────

/**
 * 「上一次被采用的有效快照」从哪来 —— 只有一条路。
 *
 * 这里不自己扫全表、不自己实现「后写覆盖」。`sessionSnapshot()` 先用索引（前缀对得上就只解析
 * 新增的尾巴），索引不可用就按**同一套**采用规则全量重算。旧版回退是第二套规则 ——
 * 删掉派生缓存本该只改变读取成本，却会改变证据采用结论（坏帧的 80 条被当成最新）。
 *
 * 索引落后（`lagBytes > 0`）时，这一次读取会把新尾合并进来：消费者看到的是「加上新尾之后」
 * 的结论，落后多少如实报出来，不假装是最新的，也不会因为落后就重复接同一个会话。
 */
export function readLastSeen(root = resolve(process.env.PERSONA_SOURCE_WORKSPACE ?? ROOT)) {
  const lastSeen = new Map();                 // id → 上一次被采用的有效快照
  // 索引属于**源工作区**：在 stage 里跑时，清单是复制品，但「上次采纳了哪一行」是源工作区的事实。
  // 不这样找，路由后的 film-connect 永远看不到索引 —— 那就等于没接。
  const snap = sessionSnapshot(root);
  const data = snap.data;
  for (const s of data.sessions) if (s?.id && s.adopted) lastSeen.set(s.id, s.adopted);
  lastSeen.via = snap.via;                    // 'index'（用索引增量合并）| 'recomputed'（全量）
  lastSeen.rows = data.source.rows;
  lastSeen.issues = data.issues.length;
  lastSeen.issueCodes = data.issues.map(i => i.code);
  lastSeen.badLines = data.source.badLines;
  lastSeen.partial = data.source.partial ?? null;
  lastSeen.lagBytes = snap.lagBytes;          // 本次读取之前索引落后多少字节
  lastSeen.caughtUpBytes = snap.caughtUpBytes; // 这次读取合并了多少新尾
  lastSeen.resumeWhy = data.cost.resumeWhy;
  lastSeen.data = data;
  lastSeen.root = root;
  return lastSeen;
}

/**
 * 把这一次「加上新尾之后」的结果写回索引，让实际后台/前台路径自己追平。
 * 派生写入：失败只影响快慢，不影响正确性；调用方只报出来，不回滚任何业务。
 *
 * 必须在接入完成之后再调一次 snapshot：接入本身会往清单追加快照，
 * 用接入前的 data 写回等于把刚追加的行又留在索引外面（那就是这轮要修的「不追平」）。
 */
export function settleSessionIndex(root = resolve(process.env.PERSONA_SOURCE_WORKSPACE ?? ROOT)) {
  return settleIndex(root);
}

/** 增量比较：路径/format/bytes/mtime 是否“相同”。不同 → 需要重接。 */
function sameSource(s, prev) {
  if (!prev) return false;
  if (prev.path !== normPath(s.path)) return false;
  if ((prev.format ?? 'v4') !== (s.format ?? 'v4')) return false;
  if (typeof prev.bytes === 'number' && prev.bytes !== s.bytes) return false;
  const prevMs = Number.isFinite(prev.srcMtimeMs)
    ? prev.srcMtimeMs
    : (prev.mtime ? Math.round(Date.parse(prev.mtime)) : NaN);
  const nowMs = Math.round(s.mtime);
  if (!Number.isFinite(prevMs)) return false;   // 无 mtime 信息 → 重接补齐（不能永远跳过）
  return prevMs === nowMs;                     // 相同则跳过；mtime、size 变化都算不同 → 重接
}

function runCli() {
  const argv = process.argv.slice(2);
  const withText = argv.includes('--with-text');
  const all = argv.includes('--all');
  const only = argv.indexOf('--session') >= 0 ? argv[argv.indexOf('--session') + 1] : null;

  // ── 只读 --stats：不创建目录、不刷新源 ─────────────────────────────
  if (argv.includes('--stats')) {
    if (!existsSync(INDEX)) { console.log('还没接任何会话。'); return 0; }
    const recs = readFileSync(INDEX, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    // 去重：同一会话可能有多条快照（只追加的代价）—— 报数必须报**唯一数**
    const latest = new Map();
    for (const r of recs) if (r?.id && r.valid !== false) latest.set(r.id, r);
    const uniq = [...latest.values()];
    const totEvents = uniq.reduce((a, r) => a + (r.eventCount ?? 0), 0);
    const totBytes = uniq.reduce((a, r) => a + (r.bytes ?? 0), 0);
    const byFormat = {};
    for (const r of uniq) byFormat[r.format ?? 'v4'] = (byFormat[r.format ?? 'v4'] ?? 0) + 1;
    console.log('════ 底片层现状 ════');
    console.log(`唯一会话 ${uniq.length} 个 · 唯一事件 ${totEvents.toLocaleString('en-US')} 条 · 源文件合计 ${(totBytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`格式分布：${Object.entries(byFormat).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    console.log(`清单条目 ${recs.length} 条（含 ${recs.length - uniq.length} 条历史快照 —— 只追加的代价，链和不是唯一数）`);
    console.log(`清单：${INDEX}`);
    console.log(`事件流：${EVENTS}`);
    console.log(`会话根：${SESSIONS_ROOT}`);
    return 0;
  }

  const active=runtimeConfig(resolve(process.env.PERSONA_SOURCE_WORKSPACE??ROOT));
  let found;
  if(active){
    const rows=sourceFiles(active,projectKey);
    const state=readRuntimeJson(join(resolve(process.env.PERSONA_SOURCE_WORKSPACE??ROOT),'_状态/运行时/state.json'));
    if(duplicateSourceIds(rows).size){console.error('SESSION_ID_CONFLICT: multiple registered sources share a session id; no film changes committed');return 2;}
    const accepted=[];
    for(const r of rows){
      let s;try{s=readRuntimeSource(r.file,active);}catch(error){console.error('source-unreadable: '+error.message);return 2;}
      if(s.header.id!==r.id){console.error('source-session-id-mismatch');return 2;}
      if(s.classification.kind==='uncertain'){console.error('source-identity: '+s.classification.reason);return 2;}
      if(s.classification.kind!=='main')continue;
      if(s.classification.workspaceId!==r.workspace.id){console.error('source-workspace-mismatch');return 2;}
      const owner=state.sourceOwners?.[r.id]??(state.cursors[r.id]?{workspaceId:'primary'}:null);
      if(owner&&owner.workspaceId!==r.workspace.id){console.error('SESSION_ID_CONFLICT: source belongs to another workspace');return 2;}
      const stat=statSync(r.file);accepted.push({id:r.id,path:r.file,format:'v4',bytes:stat.size,mtime:stat.mtimeMs});
    }
    found={sessions:accepted,reason:'no-registered-persona-sessions'};
  }else found=explainListSessions(process.env.PERSONA_SOURCE_WORKSPACE ?? ROOT);
  if (!found.sessions.length) {
    console.log(`没找到会话记录：${found.reason ?? 'empty'}`);
    console.log(`会话根：${SESSIONS_ROOT}（可用 DSH_SESSIONS_ROOT 覆盖）`);
    if (found.reason && found.reason.startsWith('ambiguous')) return 2;  // 歧义：拒绝、不猜
    return 1;
  }

  // ── 整个刷新（读 lastSeen → 逐会话接入 → 提交）包在 INDEX 共享锁里 ──
  return withFileLock(INDEX, () => {
    mkdirSync(EVENTS, { recursive: true });
    const sourceRoot = resolve(process.env.PERSONA_SOURCE_WORKSPACE ?? ROOT);
    const lastSeen = readLastSeen(sourceRoot);
    // 追平只做一次，且必须在接入之后 —— 接入会往清单追加快照，
    // 用接入前的快照写回等于把刚追加的那几行又留在索引外面。
    let settled = null;
    const settle = () => {
      if (!settled) settled = settleSessionIndex(sourceRoot);
      return settled;
    };
    // 这一行是给「索引到底有没有被用上、落后多少」留的证据 —— 不是只提一句「已接入」。
    const snapshotLine = () => {
      const via = lastSeen.via === 'index' ? '会话索引（增量合并）' : '全量重算（索引不可用）';
      const bits = [`清单 ${lastSeen.rows} 行`, `异常 ${lastSeen.issues} 条`];
      if (lastSeen.badLines) bits.push(`坏行 ${lastSeen.badLines} 条`);
      if (lastSeen.partial) bits.push(`末尾半行待补（第 ${lastSeen.partial.line} 行）`);
      if (lastSeen.lagBytes > 0) bits.push(`读取前落后 ${lastSeen.lagBytes} 字节（本次已合并）`);
      if (lastSeen.resumeWhy) bits.push(`退回原因 ${lastSeen.resumeWhy}`);
      return `上次快照来源：${via} · ${bits.join(' · ')}`;
    };
    // stage 只计算业务差异；源清单尚未提交，追平由父进程在 commit 之后执行。
    const staged = sourceRoot !== ROOT;
    const indexLine = () => staged ? '索引等待本次接入提交。' : settledIndexLine(settle());

    const sessions = found.sessions;
    const targets = sessions
      .filter((s) => (only ? s.id === only : true))
      .filter((s) => {
        if (all) return true;
        return !sameSource(s, lastSeen.get(s.id));   // 源未变 → 跳过；路径/format/bytes/mtime 任一不同 → 重接
      })
      .sort((a, b) => a.mtime - b.mtime);

    if (!targets.length) {
      console.log('════ 底片层接线 ════');
      console.log(snapshotLine());
      console.log(`没有要接的：${sessions.length} 场全部已接入，且源文件自上次起未变。`);
      console.log(indexLine());
      console.log('（要强制全量重解：加 --all）');
      return 0;
    }

    let n = 0, evTotal = 0;
    const failures = [];
    for (const s of targets) {
      const prev = lastSeen.get(s.id) ?? null;
      const res = ingest(s, withText, prev);
      if (!res.ok) {
        // 不覆盖事件缓存、不追加 INDEX 快照（水位不推进）；上一份有效记录保持可用
        failures.push({ id: s.id, error: res.error });
        continue;
      }
      const { record, events } = res;
      // events 是派生缓存 → 原子替换（整体写临时再 rename）
      atomicWriteFile(join(EVENTS, `${s.id}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      // INDEX 快照链只追加
      appendFileSync(INDEX, JSON.stringify(record) + '\n');
      n++; evTotal += events.length;
      lastSeen.set(s.id, record);
    }

    const skipped = sessions.length - n - failures.length;
    console.log('════ 底片层接线 ════');
    console.log(snapshotLine());
    console.log(`本次接入 ${n} 个会话 · 事件 ${evTotal} 条` +
      (skipped > 0 ? `（跳过 ${skipped} 场：已接入且未变）` : '') +
      (failures.length ? `（失败 ${failures.length} 场：未完成，等待重试）` : ''));
    for (const f of failures) console.log(`  ✗ ${f.id}: ${f.error}`);
    console.log(indexLine());
    console.log(`清单 → ${INDEX}`);
    console.log(`事件 → ${EVENTS}`);
    console.log('');
    console.log('⚠️ INDEX（会话清单.jsonl）只追加，不删除、不改写 —— 同一会话多次接入留下多条快照。');
    console.log('   events/<id>.jsonl 是派生缓存，可按快照整体原子替换（写临时再 rename）。');
    console.log('   底片层的不可变对象是源会话文件与 INDEX 历史，不是事件缓存。');
    // 有失败时给非零码，便于脚本区分“部分完成 / 等待重试”
    return failures.length ? 3 : 0;
  });
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(runCli());

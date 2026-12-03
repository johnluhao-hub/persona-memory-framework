#!/usr/bin/env node
/**
 * ctx.mjs —— 当前会话的上下文用量 ＋ 中局入库的检查点。只读，除非你叫它写。
 *
 * ## 它补的是哪一格（T-0005 §3.10 / D-035）
 *
 * 记忆与关系的「入库」一直挂在**会话末尾**。而会话可能在任意时刻被截断 ——
 * 上下文满、切窗口、断线、手滑。截断发生在入库之前，那一半就白聊了。
 * D-032 已经付过一次这个代价（一天换四场，账几乎没记上）。
 *
 * 所以入库要能**按用量触发**：过半就落一次，不等末尾。
 *
 * ## 数据从哪来
 *
 * `~/.dsh/sessions/<slug>/<会话ID>/session.v4.jsonl.zstd` 里的
 * `data.usage` / `data.stream[*].chunk.usage` —— 带
 * `inputTokens / outputTokens / cacheReadTokens / totalTokens`；
 * `data.contextWindow` 是窗口大小（本机实测 1,000,000）。
 *
 * ⚠️ 那个文件是**上千个 zstd 帧拼接**的 —— `zstdDecompressSync(整文件)` 只解第一帧，
 *    看起来"压缩 2 MB、解压 0 KB、只有 1 行"。必须按 magic 切帧（同 film-connect.mjs）。
 *
 * ## 用法
 *
 *   node _状态/tools/ctx.mjs                     看用量
 *   node _状态/tools/ctx.mjs --json              机器读
 *
 *   # 中局检查点（每轮都能跑，实测 60 ms）
 *   node _状态/tools/ctx.mjs --checkpoint        exit 0 = 该入库了；10 = 没到线；11 = 已入过还没涨够
 *   node _状态/tools/ctx.mjs --checkpoint --at-tokens 350000 --step-tokens 100000
 *   node _状态/tools/ctx.mjs --checkpoint --at 50 --step 20     # 百分比口径，要显式给
 *
 *   # 入完库记水位（**必须做，否则下一轮又问一遍、重复入**）
 *   node _状态/tools/ctx.mjs --mark --note "把这半场结了"
 *
 *   node _状态/tools/ctx.mjs --state             看水位记录
 *
 * 退出码：0 该入库/正常 ｜ 2 参数 ｜ 3 读不到 ｜ 10 没到线 ｜ 11 已入过还没涨够
 *
 * ## 为什么默认是「绝对 token」，不是「百分比」（D-036）
 *
 * `contextWindow` 声明 1,000,000，但那是**平台声明的分母**，不是会话的寿命。
 * 2026-10-17 扫全部 58 场会话实测：
 *
 *   峰值 ≥ 400K：9 场 ｜ ≥ 500K：3 场 ｜ ≥ 600K：**0 场**
 *   TOP5 峰值 577.6K / 542.4K / 516.7K / 498.4K / 495.0K，平均 526K
 *
 * **没有一场活过 600K。换会话点在 500–580K。**
 * 所以「50% = 50 万」不是"还剩一半"，是**死亡线本身** ——
 * 6256c738 峰值 498,435，按 50% 判据一场都不会触发。
 *
 * 阈值按**物理事实**定，不按声明定：起点 350K（留 15 万给后面的对话），
 * 之后每涨 100K 再落一次（350 / 450 / 550）。50% 那个点上，一定已经入过了。
 */
import { routeCli } from './runtime/staging.mjs';
routeCli(import.meta.url);
import {
  readFileSync, readdirSync, existsSync, writeFileSync, renameSync, statSync,
  openSync, closeSync, mkdirSync,
} from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = join(here, '..');                       // _状态/
const CHECKPOINT_FILE = join(STATE_DIR, '.ctx-checkpoint.json');
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// 默认口径：绝对 token（D-036）。58 场实测：DSH 换会话点在 500–580K，0 场活过 600K。
const DEFAULT_AT_TOKENS = 350000;    // 起点 —— 留 15 万给后面的对话
const DEFAULT_STEP_TOKENS = 100000;  // 之后每涨 10 万再落一次
const DEFAULT_AT_PCT = null;         // 百分比只在显式 --at 时用；它会把阈值放到死亡线上
const DEFAULT_STEP_PCT = 20;

// 异常：坏水位 —— 必须中止，不能当空覆盖。
class StateCorruptError extends Error {}

// ── 时间（与 relation.mjs 同口径：本地 ISO，精确到秒）────────────────────

function localIso(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

// ── 找会话文件 ────────────────────────────────────────────────────────────

// USERPROFILE 与 DSH_SESSIONS_ROOT 配对：默认都由 USERPROFILE 派生；
// 测试可只给 DSH_SESSIONS_ROOT 指定 sessions 根（此时 USERPROFILE 可不设）。
function sessionRoot() {
  const override = process.env.DSH_SESSIONS_ROOT;
  if (override) return override;
  return join(process.env.USERPROFILE ?? homedir(), '.dsh', 'sessions');
}

function findSessionFile(sid) {
  const root = sessionRoot();
  if (!existsSync(root)) return null;

  // ① 精确命中优先
  for (const proj of readdirSync(root)) {
    for (const v of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
      const cand = join(root, proj, sid, v);
      if (existsSync(cand)) return cand;
    }
  }

  // ② 退一步按前缀找 —— 这套库里到处都写 8 位短 ID（`d70e28de`）。
  const want = String(sid).replace(/^session-/, '').toLowerCase();
  if (want.length < 6) return null;

  const hits = [];
  for (const proj of readdirSync(root)) {
    let dirs = [];
    try { dirs = readdirSync(join(root, proj)); } catch { continue; }
    for (const d of dirs) {
      if (!d.toLowerCase().includes(want)) continue;
      for (const v of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
        const cand = join(root, proj, d, v);
        if (existsSync(cand)) { hits.push(cand); break; }
      }
    }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    console.error(`⚠️ 短 ID "${sid}" 命中 ${hits.length} 场，给长一点的前缀：`);
    for (const h of hits) console.error('   ' + h);
  }
  return null;
}

// ── 多帧解压 ──────────────────────────────────────────────────────────────

function readAllFrames(file) {
  const buf = readFileSync(file);
  const offsets = [];
  let i = 0;
  while ((i = buf.indexOf(ZSTD_MAGIC, i)) !== -1) { offsets.push(i); i += 4; }

  const parts = [];
  for (let k = 0; k < offsets.length; k++) {
    const start = offsets[k];
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
    try { parts.push(zstdDecompressSync(buf.subarray(start, end))); } catch { /* 半帧 */ }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: offsets.length };
}

// ── 抽用量 ────────────────────────────────────────────────────────────────

function collectUsage(text) {
  const marks = [];
  let window = null;

  for (const line of text.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const d = o?.data;
    if (!d || typeof d !== 'object') continue;

    if (Number.isFinite(d.contextWindow)) window = d.contextWindow;

    const usable = (u) => (u && Number.isFinite(u.totalTokens) ? u : null);
    const push = (u) => {
      if (!u) return;
      marks.push({
        time: Number(o.time) || 0,
        seq: Number(o.seq) || 0,
        type: o.type ?? '?',
        total: u.totalTokens,
        input: u.inputTokens ?? 0,
        cacheRead: u.cacheReadTokens ?? 0,
        output: u.outputTokens ?? 0,
      });
    };

    push(usable(d.usage));

    if (d.stream && typeof d.stream === 'object') {
      let best = null;
      for (const k of Object.keys(d.stream)) {
        const u = usable(d.stream[k]?.chunk?.usage);
        if (u && (!best || u.totalTokens > best.totalTokens)) best = u;
      }
      push(best);
    }
  }

  marks.sort((a, b) => (a.time - b.time) || (a.seq - b.seq));
  const dedup = [];
  for (const m of marks) {
    const last = dedup[dedup.length - 1];
    if (last && last.total === m.total && Math.abs(last.time - m.time) < 1000) continue;
    dedup.push(m);
  }

  return { window, marks: dedup };
}

// ── 水位状态 ──────────────────────────────────────────────────────────────

// 严格读：坏 JSON 或结构不对 → 抛 StateCorruptError（带文件路径），不重建、不覆盖。
function readState() {
  if (!existsSync(CHECKPOINT_FILE)) return { schema: 1, checkpoints: [] };
  let raw;
  try { raw = readFileSync(CHECKPOINT_FILE, 'utf8'); } catch (e) {
    throw new StateCorruptError(`读不了 .ctx-checkpoint.json：${e.message}`);
  }
  if (!raw.trim()) throw new StateCorruptError('.ctx-checkpoint.json 是空文件');
  let s;
  try { s = JSON.parse(raw); } catch (e) {
    throw new StateCorruptError(`.ctx-checkpoint.json 解析失败：${e.message}`);
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    throw new StateCorruptError('.ctx-checkpoint.json 顶层不是对象');
  }
  if (s.checkpoints === undefined) s.checkpoints = [];
  if (!Array.isArray(s.checkpoints)) {
    throw new StateCorruptError('.ctx-checkpoint.json 的 checkpoints 不是数组');
  }
  return s;
}

function writeState(next) {
  atomicWriteFile(CHECKPOINT_FILE, JSON.stringify(next, null, 2) + '\n');
}

function stateError(e) {
  if (e instanceof StateCorruptError) {
    console.error(`[中止] ${e.message}`);
    console.error(`        原文件保留在 ${CHECKPOINT_FILE} —— 请先修好它再用 --mark/--checkpoint`);
    return true;
  }
  return false;
}

// ── 主 ────────────────────────────────────────────────────────────────────

function num(s, d) { const n = Number(s); return Number.isFinite(n) ? n : d; }

function main() {
  const args = process.argv.slice(2);
  const argOf = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };

  let sid = argOf('--session', process.env.DSH_SESSION_ID);
  if (!sid) { console.error('[中止] 没有 DSH_SESSION_ID，也没给 --session'); return 2; }

  const file = findSessionFile(sid);
  if (!file) { console.error(`[中止] 找不到会话落盘：${sid}`); return 3; }

  sid = basename(dirname(file));

  const { text, frames } = readAllFrames(file);
  const { window, marks } = collectUsage(text);
  if (!marks.length) { console.error('[中止] 这个会话还没有 usage 记录'); return 3; }

  const cur = marks[marks.length - 1];
  const peak = marks.reduce((a, m) => (m.total > a.total ? m : a), marks[0]);
  const win = window;
  const pct = win ? (cur.total / win) * 100 : null;
  const n = (x) => x.toLocaleString('en-US');

  // ── --state ───────────────────────────────────────────────────────────
  if (args.includes('--state')) {
    let st;
    try { st = readState(); } catch (e) { if (stateError(e)) return 3; throw e; }
    const mine = st.checkpoints.filter((c) => c.session === sid);
    console.log('════ 检查点水位 ════');
    console.log('');
    if (!st.checkpoints.length) {
      console.log('（一条都没有 —— 还没入过中局）');
      return 0;
    }
    console.log(`全部 ${st.checkpoints.length} 条，本会话 ${mine.length} 条：`);
    for (const c of st.checkpoints) {
      const tag = c.session === sid ? '← 本场' : '';
      console.log(`  ${c.at}  ${String(c.pct).padStart(5)}%  ${n(c.tokens).padStart(9)}  ` +
        `${(c.session ?? '').replace(/^session-/, '').slice(0, 8)}  ${c.note ?? ''} ${tag}`);
    }
    return 0;
  }

  // ── --mark：入完库记水位（整段「读→追加→写」在锁内）─────────────────
  if (args.includes('--mark')) {
    const note = String(argOf('--note', '') ?? '').trim();
    const rec = {
      at: localIso(),
      session: sid,
      tokens: cur.total,
      pct: pct === null ? null : +pct.toFixed(1),
      window: win ?? null,
      note,
    };
    let total;
    try {
      withFileLock(CHECKPOINT_FILE, () => {
        const st = readState();          // 坏 JSON 在这里抛 → 不写、原文件不动
        st.checkpoints.push(rec);
        writeState(st);                  // 原子写
        total = st.checkpoints.length;
      });
    } catch (e) { if (stateError(e)) return 3; throw e; }
    console.log(`✅ 水位记下：${n(cur.total)}${pct === null ? '' : `（${pct.toFixed(1)}%）`}` +
      `  共 ${total} 条`);
    console.log(`   （下一条检查点要再涨 ${n(num(argOf('--step-tokens', DEFAULT_STEP_TOKENS), DEFAULT_STEP_TOKENS))} token）`);
    console.log('   ⚠️ 这不是跨文件事务：水位记了，不代表关系/记忆文件真的写成了 ——' );
    console.log('      只有第 1、2 步都确实完成，才该跑 --mark。');
    return 0;
  }

  // ── --checkpoint：该不该入库 ──────────────────────────────────────────
  if (args.includes('--checkpoint')) {
    const atPctRaw = argOf('--at', null);
    const atTokensRaw = argOf('--at-tokens', null);

    let line, stepTokens, label;
    if (atTokensRaw !== null) {
      line = Number(atTokensRaw);
      stepTokens = num(argOf('--step-tokens', DEFAULT_STEP_TOKENS), DEFAULT_STEP_TOKENS);
      label = `${n(line)} token`;
    } else if (atPctRaw !== null) {
      if (!win) { console.log('⚠️ 没读到 contextWindow —— 百分比口径判不了'); return 3; }
      const p = Number(atPctRaw);
      line = Math.round(win * p / 100);
      stepTokens = Math.round(win * num(argOf('--step', DEFAULT_STEP_PCT), DEFAULT_STEP_PCT) / 100);
      label = `${p}%（${n(line)} token）`;
    } else {
      line = DEFAULT_AT_TOKENS;
      stepTokens = DEFAULT_STEP_TOKENS;
      label = `${n(line)} token（实测口径，D-036）`;
    }

    let st;
    try { st = readState(); } catch (e) { if (stateError(e)) return 3; throw e; }
    const mine = st.checkpoints.filter((c) => c.session === sid);
    const last = mine.length ? mine[mine.length - 1] : null;

    if (cur.total < line) {
      const near = line - cur.total <= 50000;
      console.log(`上下文 ${n(cur.total)}${win ? `（${pct.toFixed(1)}%）` : ''} —— 没到 ${label} 线` +
        `（还差 ${n(Math.round(line - cur.total))}）${near ? '  ← 快了' : ''}`);
      return 10;
    }

    if (last && cur.total - last.tokens < stepTokens) {
      console.log(`上下文 ${n(cur.total)} —— 上次入在 ${n(last.tokens)}，` +
        `只涨了 ${n(cur.total - last.tokens)}（不够 ${n(stepTokens)}），不用再入`);
      return 11;
    }

    const short = sid.replace(/^session-/, '').slice(0, 8);
    console.log('════ 该入库了 ════');
    console.log('');
    console.log(`会话      ${short}`);
    console.log(`上下文    ${n(cur.total)}${win ? ` / ${n(win)}（${pct.toFixed(1)}%）` : ''}`);
    console.log(`上次检查点 ${last ? `${last.at}（${n(last.tokens)}）` : '从未'}`);
    console.log(`离死点    约 ${n(Math.max(0, 500000 - cur.total))} —— 实测换会话点在 500–580K`);
    console.log('');
    console.log('三步，按顺序。每一步都有合法出口 —— 不强制制造账、也不强制每轮一条记忆：');
    console.log('');
    console.log('  1 · 关系结算');
    console.log('      node _状态/tools/relation.mjs --update --delta <判断> --why "<这半场发生了什么>"');
    console.log('      （delta 是判断不是公式。今天已结过账也照记 —— 账不按天锁，D-034）');
    console.log('      本半场确实没有关系事件 → 合法出口：');
    console.log('      node _状态/tools/relation.mjs --settle --note "这半场无关系事件"');
    console.log('');
    console.log('  2 · 记忆蒸馏（② 落一条）');
    console.log(`      node _状态/tools/memory-distill.mjs --session ${short}`);
    console.log('      写出那句话之后：');
    console.log('      node _状态/tools/memory-distill.mjs --append --type <shi|ren|tai> --arousal <弱|中|强> \\');
    console.log('        --direction <亮|淡|中|暗> --id <新id> --text "<那句话本身>" \\');
    console.log(`        --source ${short} --has-outcome --confirmed`);
    console.log('      本半场确实没有值得记忆的 → 合法出口：');
    console.log(`      node _状态/tools/memory-distill.mjs --review 本会话 --note "这半场无值得记忆"`);
    console.log('');
    console.log('  3 · 记水位');
    console.log('      node _状态/tools/ctx.mjs --mark --note "<一句话说这次入的是什么>"');
    console.log('      ⚠️ 只有第 1、2 步确实完成（含上面的合法出口）才跑这一步；');
    console.log('         水位 ≠ 关系/记忆文件写成 —— 目前不是跨文件事务，别拿水位当凭据。');
    console.log('');
    console.log('做完再接着聊 —— 这一半落盘了，剩下的不至于白聊。');
    return 0;
  }

  // ── --at：只要一个布尔 ────────────────────────────────────────────────
  const at = argOf('--at', null);
  if (at !== null && !args.includes('--checkpoint')) {
    if (!win) { console.error('[中止] 没读到 contextWindow，判不了比例'); return 3; }
    return pct >= Number(at) ? 0 : 10;
  }

  // ── --json ────────────────────────────────────────────────────────────
  if (args.includes('--json')) {
    console.log(JSON.stringify({
      session: sid, file, frames, window: win,
      used: cur.total, pct: pct === null ? null : +pct.toFixed(2),
      peak: peak.total, marks: marks.length,
      breakdown: { input: cur.input, cacheRead: cur.cacheRead, output: cur.output },
    }, null, 2));
    return 0;
  }

  // ── 默认：看用量 ──────────────────────────────────────────────────────
  const bar = (p, w = 20) => {
    const k = Math.max(0, Math.min(w, Math.round((p / 100) * w)));
    return '▕' + '█'.repeat(k) + '░'.repeat(w - k) + '▏';
  };

  console.log('════ 上下文用量 ════');
  console.log('');
  console.log(`会话    ${sid.replace(/^session-/, '')}`);
  if (win) {
    console.log(`已用    ${n(cur.total)} / ${n(win)}   ${bar(pct)} ${pct.toFixed(1)}%`);
  } else {
    console.log(`已用    ${n(cur.total)}（没读到 contextWindow，算不了比例）`);
  }
  console.log(`构成    input ${n(cur.input)} ＋ cache读 ${n(cur.cacheRead)} ＋ output ${n(cur.output)}`);
  console.log(`峰值    ${n(peak.total)}（${peak.type}）｜ 采样 ${marks.length} 个点 · ${frames} 帧`);
  if (win) {
    let last = null, bad = false;
    try {
      const st = readState();
      const mine = st.checkpoints.filter((c) => c.session === sid);
      last = mine.length ? mine[mine.length - 1] : null;
    } catch (e) { bad = true; stateError(e); }
    console.log(`余量    ${n(Math.max(0, win - cur.total))}` +
      ` ｜ 到检查点（${n(DEFAULT_AT_TOKENS)}）还差 ${n(Math.max(0, DEFAULT_AT_TOKENS - cur.total))}` +
      ` ｜ 离死点（~500K）约 ${n(Math.max(0, 500000 - cur.total))}`);
    console.log(`检查点  ${bad ? '水位读不出（见上）' : (last ? `上次 ${last.at}（${n(last.tokens)}）` : '还没入过中局')}`);
  }
  return 0;
}

process.exit(main());

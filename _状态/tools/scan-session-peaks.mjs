#!/usr/bin/env node
/**
 * scan-session-peaks.mjs —— 扫全部会话的上下文峰值，回答一个问题：
 * **DSH 到底在多少 token 处换会话？**
 *
 * ## 为什么它得是一个正式工具，不是临时探针
 *
 * D-036 的阈值（350K 起、每 +10 万）**不是猜的，是从这张分布里读出来的**。
 * 而分布会变 —— DSH 升版、模型换窗口、长会话习惯改变，都会让它漂。
 * 阈值是照着 58 场定的；哪天跳到 100 场、跳到一个 80 万的新上限，
 * 这个脚本就是重新标定的入口。**判据要能重跑，不然它只是一次性的断言。**
 *
 * 2026-10-17 首跑（58 场）：
 *   ≥400K 9 场 ｜ ≥500K 3 场 ｜ ≥600K **0 场** ｜ TOP5 平均 526K
 *   → 换会话点 500–580K ⇒ 「窗口 1M 的 50%」= 死亡线（D-036）
 *
 * ## 用法
 *
 *   node _状态/tools/scan-session-peaks.mjs           前 20 名 ＋ 分布
 *   node _状态/tools/scan-session-peaks.mjs --n 50    多看几行
 *   node _状态/tools/scan-session-peaks.mjs --json    机器读
 *
 * 只读。走的是 ctx.mjs 同一套多帧解码（会话文件是上千个 zstd 帧拼的）。
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const root = process.env.DSH_SESSIONS_ROOT ? resolve(process.env.DSH_SESSIONS_ROOT) : join(process.env.USERPROFILE || homedir(), '.dsh', 'sessions');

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
  return Buffer.concat(parts).toString('utf8');
}

function peakOf(text) {
  let win = null, peak = 0, last = 0, at = 0, pts = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const d = o?.data;
    if (!d || typeof d !== 'object') continue;
    if (Number.isFinite(d.contextWindow)) win = d.contextWindow;

    const cand = [];
    if (d.usage && Number.isFinite(d.usage.totalTokens)) cand.push(d.usage.totalTokens);
    if (d.stream && typeof d.stream === 'object') {
      for (const k of Object.keys(d.stream)) {
        const u = d.stream[k]?.chunk?.usage;
        if (u && Number.isFinite(u.totalTokens)) cand.push(u.totalTokens);
      }
    }
    for (const c of cand) {
      pts++;
      last = c;
      if (c > peak) { peak = c; at = Number(o.time) || 0; }
    }
  }
  return { win, peak, last, at, pts };
}

const args = process.argv.slice(2);
const argOf = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const TOPN = Number(argOf('--n', 20));

const rows = [];
if (existsSync(root)) {
  for (const proj of readdirSync(root)) {
    const projDir = join(root, proj);
    let isDir = false;
    try { isDir = statSync(projDir).isDirectory(); } catch { continue; }
    if (!isDir) continue;
    for (const sid of readdirSync(projDir)) {
      const f = join(projDir, sid, 'session.v4.jsonl.zstd');
      if (!existsSync(f)) continue;
      try {
        const r = peakOf(readAllFrames(f));
        if (r.pts === 0) continue;
        rows.push({ sid, ...r });
      } catch { /* 单个会话坏了不挡全局 */ }
    }
  }
}

rows.sort((a, b) => b.peak - a.peak);

const K = (x) => (x / 1000).toFixed(1);

if (args.includes('--json')) {
  console.log(JSON.stringify({
    sessions: rows.length,
    window: rows.find((r) => r.win)?.win ?? null,
    top: rows.slice(0, TOPN).map((r) => ({ id: r.sid, peak: r.peak, last: r.last })),
    thresholds: Object.fromEntries(
      [100, 200, 300, 400, 450, 480, 500, 550, 600, 800].map((t) => [`${t}K`, rows.filter((r) => r.peak >= t * 1000).length])
    ),
  }, null, 2));
  process.exit(0);
}

console.log('════ 会话上下文峰值 ════');
console.log('');
console.log(`会话数：${rows.length} ｜ 窗口声明：${rows.find((r) => r.win)?.win?.toLocaleString('en-US') ?? '?'}`);
console.log('');
console.log(`按峰值排（前 ${TOPN}）：`);
for (const r of rows.slice(0, TOPN)) {
  const day = r.at ? new Date(r.at).toISOString().slice(0, 16).replace('T', ' ') : '?';
  console.log(`  ${K(r.peak).padStart(8)}K  ${String(K(r.last)).padStart(8)}K  ` +
    `${r.sid.replace(/^session-/, '').slice(0, 8)}  ${day}  pts=${r.pts}`);
}

console.log('');
console.log('分布：');
for (const t of [100, 200, 300, 400, 450, 480, 500, 550, 600, 800]) {
  console.log(`  峰值 ≥ ${String(t).padStart(3)}K：${String(rows.filter((r) => r.peak >= t * 1000).length).padStart(3)} 场`);
}

const top5 = rows.slice(0, 5);
if (top5.length) {
  console.log('');
  console.log(`TOP5 平均：${K(top5.reduce((a, r) => a + r.peak, 0) / top5.length)}K`);
  console.log(`最高一场：${K(rows[0].peak)}K（${rows[0].sid.replace(/^session-/, '').slice(0, 8)}）`);
  console.log('');
  console.log('判读：最高值就是 DSH 的换会话点。**阈值要定在它下面，不是定在声明的窗口比例上。**');
}

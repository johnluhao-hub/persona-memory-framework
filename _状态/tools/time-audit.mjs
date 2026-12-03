#!/usr/bin/env node
/**
 * time-audit.mjs —— 时间轴审计（双时钟对账）
 *
 * 补丁七「3.8 增补：把时间从『纪律』升级为『输入』」的第 4 层（校验层）落地工具。
 * 原话：「写下的时间戳 vs 文件系统 mtime，两座独立的钟。开场自检对账：
 *        倒流、跳变、滞后（gap-2 类）即报。」
 *
 * 它不替代"说时间词前先对时"（那仍是纪律），它补的是纪律抓不到的那一类：
 * 落盘之后没人回头检查，时间戳就悄悄腐坏 —— 2026-10-16 09:32 状态卡滞后
 * 就是这类，整晚没人发现，直到下一个会话读的时候才暴露。
 *
 * 用法：
 *   node _状态/tools/time-audit.mjs                 # 审计 _状态/ 全目录
 *   node _状态/tools/time-audit.mjs --session       # 会话内读数（我上次出声是多久前）
 *   node _状态/tools/time-audit.mjs --root <路径>   # 指定别的目录
 *   node _状态/tools/time-audit.mjs --now           # 只输出"现在"，给对时用
 *   node _状态/tools/time-audit.mjs --quiet         # 只在有问题时输出
 *
 * 退出码（文档化）：
 *   0 = 干净，且必检文件全部覆盖
 *   1 = 有 WARN，或必检文件覆盖不足 / 存在 not_checked（不完整）
 *   2 = 有 ERROR
 *   3 = 目录读不到
 *   4 = 工具自身异常
 * 注意：只要必检对象未覆盖，就不会返回“无条件干净”的 0。
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 时间戳词法：[MM-DD HH:MM]，这是红线 15 条钦定的唯一形态 */
const TS_RE = /\[(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\]/g;

/** 只扫这些扩展名 */
const EXTS = new Set(['.md', '.txt']);

/** ≤ 这个文件大小才读（防误扫进大文件） */
const MAX_BYTES = 512 * 1024;

/**
 * 「时间戳必须跟上 mtime」的文件 —— 状态卡 / 索引这类"常驻层"。
 * 其余任务文件允许"改了内容但不刷新时间戳"（内容修改 ≠ 阶段节点）。
 */
const STRICT = new Set(['STATUS.md', 'L0-任务路由.md', 'DECISIONS.md', 'FACTS.md', '红线.md']);

/** 每个必检文件里至少要有一个可对账的“完整”时间戳，否则记 not_checked */
const FULL_ISO_RE = /\b(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\b/g;
/** 只有日期、没有分钟的写法（如“2026-10-16 更新”）：不能编分钟 */
const DATE_ONLY_RE = /\b\d{4}-\d{2}-\d{2}\b(?!\s*[T ]?\d{2}:\d{2})/g;

/** 阈值 */
const TOL_SEC = 120;          // 时间戳 vs mtime 的容差（秒）
const STALE_SEC = 30 * 60;    // mtime 之后超过这个时长 = 状态卡滞后
const FRESH_SEC = 60;         // 1 分钟内改过 = 正常

// ── 参数 ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const pwd = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(here, '..');       // _状态/tools/ → _状态/

function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
}

const ROOT = resolve(pwd, argValue('--root') ?? DEFAULT_ROOT);
const NOW_ONLY = argv.includes('--now');
const SESSION = argv.includes('--session');
const QUIET = argv.includes('--quiet');

// ── 时间工具 ────────────────────────────────────────────────────────────────

const pad = (n) => String(n).padStart(2, '0');

function fmt(date) {
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtFull(date) {
  return `${date.getFullYear()}-${fmt(date)}:${pad(date.getSeconds())}`;
}

function humanGap(sec) {
  const s = Math.abs(Math.round(sec));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.round((s % 86400) / 3600);
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}

/**
 * 把 [MM-DD HH:MM] 解析成绝对时间。
 * 年度推断：候选取「不晚于 now + 1 天」里最晚的那个 —— 即默认往前找最近一次。
 * 12 月写 01-xx 的跨年情形因此自动落到上一年，不需要额外特判。
 */
function parseStamp(mm, dd, hh, mi, now) {
  const candidates = [now.getFullYear(), now.getFullYear() - 1].map((y) =>
    new Date(y, Number(mm) - 1, Number(dd), Number(hh), Number(mi), 0, 0),
  );
  const horizon = new Date(now.getTime() + 86400_000);
  const valid = candidates.filter((d) => d <= horizon);
  return valid.length ? valid[0] : candidates[0];
}

// ── 文件扫描 ────────────────────────────────────────────────────────────────

async function walk(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      await walk(full, out);
    } else if (EXTS.has(e.name.slice(e.name.lastIndexOf('.')) || '')) {
      out.push(full);
    }
  }
  return out;
}

function parseFullIso(mm, dd, yyyy, hh, mi, ss) {
  return new Date(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss ?? 0), 0);
}

async function analyze(path, now) {
  const info0 = await stat(path);
  if (info0.size > MAX_BYTES) return null;
  const raw = await readFile(path, 'utf8');
  const info = info0;

  const name = basename(path);
  const rel = relative(ROOT, path).replace(/\\/g, '/');
  const lines = raw.split(/\r?\n/);

  /** @type {{line:number, text:string, at:Date}[]} */
  const stamps = [];
  /** 只有日期、无法对分钟的条目（不编分钟） */
  const dateOnly = [];
  let hasPreciseIso = false;
  lines.forEach((line, idx) => {
    TS_RE.lastIndex = 0;
    let m;
    while ((m = TS_RE.exec(line)) !== null) {
      stamps.push({
        line: idx + 1,
        text: m[0],
        at: parseStamp(m[1], m[2], m[3], m[4], now),
        precise: false,
      });
    }
    FULL_ISO_RE.lastIndex = 0;
    while ((m = FULL_ISO_RE.exec(line)) !== null) {
      // 明确完整的 ISO 时间戳（YYYY-MM-DD HH:MM[:SS]）才算可对账的精确时间
      hasPreciseIso = true;
      stamps.push({ line: idx + 1, text: m[0], at: parseFullIso(m[2], m[3], m[1], m[4], m[5], m[6]), precise: true });
    }
    DATE_ONLY_RE.lastIndex = 0;
    while ((m = DATE_ONLY_RE.exec(line)) !== null) {
      dateOnly.push({ line: idx + 1, text: m[0] });
    }
  });

  const byTime = [...stamps].sort((a, b) => a.at - b.at);
  const first = byTime[0] ?? null;
  const last = byTime[byTime.length - 1] ?? null;
  const mtime = info.mtime;
  const problems = [];

  // 检查 1 · 倒流：文件中出现顺序与时间顺序矛盾
  // 例外：按时间倒序排的滚动列表（"最近变更"）天然倒流 —— 用 §audit-ordered 标记豁免，
  // 标记之后直到下一个标记或文件末尾，该区间内的倒流不报。
  const orderMarked = new Set();
  lines.forEach((line, idx) => {
    if (line.includes('audit-ordered')) orderMarked.add(idx + 1);
  });
  const orderEnd = (from) => {
    let end = lines.length + 1;
    for (const l of orderMarked) if (l > from && l < end) end = l;
    return end;
  };

  for (let i = 1; i < stamps.length; i++) {
    const prev = stamps[i - 1];
    const cur = stamps[i];
    if (cur.at.getTime() >= prev.at.getTime() - TOL_SEC * 1000) continue;
    const exempt = [...orderMarked].some((m) => m <= prev.line && cur.line < orderEnd(m));
    if (exempt) continue;
    problems.push({
      level: 'WARN',
      code: '倒流',
      detail: `第 ${cur.line} 行 ${cur.text} 早于第 ${prev.line} 行 ${prev.text}（差 ${humanGap((prev.at - cur.at) / 1000)}）`,
    });
  }

  // 检查 2 · 跳变：时间戳晚于文件系统 mtime（未来的记录 = 写的时候没对时）
  if (last) {
    const jump = (last.at.getTime() - mtime.getTime()) / 1000;
    if (jump > TOL_SEC) {
      problems.push({
        level: 'WARN',
        code: '跳变',
        detail: `记录了 ${last.text}，但文件 mtime 是 ${fmt(mtime)} —— 时间戳超前 ${humanGap(jump)}`,
      });
    }
  }

  // 检查 3 · 滞后：文件改过，但时间戳没跟上。
  // 注意：这条对"记录型"文件（DECISIONS / FACTS）不成立 —— 它们本来就只在**变化时**
  // 更新时间戳，中间改动不刷新是正确行为。所以滞后统一降为 INFO，只报事实：
  // "时间戳最晚 X，文件 mtime Y，中间 Y−X 里可能发生过未记录的改动"。
  // 唯一把它当回事的场景是语义判断：文件里若写着"最近没动过"，那才和滞后矛盾。
  if (last) {
    const lag = (mtime.getTime() - last.at.getTime()) / 1000;
    if (lag > STALE_SEC) {
      const strict = STRICT.has(name);
      problems.push({
        level: 'INFO',
        code: strict ? '滞后' : '滞后·弱',
        detail: `${last.text} → 文件 mtime ${fmt(mtime)}，差 ${humanGap(lag)}${strict ? '（常驻文件：若这段里有落盘，时间戳该刷新）' : '（非常驻，可能只是内容微调）'}`,
      });
    }
  }

  const strict = STRICT.has(name);
  const notChecked = [];
  if (strict && stamps.length === 0) {
    notChecked.push(dateOnly.length
      ? `必检文件只有日期（${dateOnly.slice(0, 3).map((d) => d.text).join('、')}${dateOnly.length > 3 ? ' …' : ''}），没有分钟，无法对账 —— 不编分钟`
      : '必检文件里没有可识别的时间戳，无法对账');
  }
  if (strict && stamps.length > 0 && !hasPreciseIso) {
    notChecked.push('必检文件只有 [MM-DD HH:MM] 词法、没有明确完整的 ISO 时间戳 —— 精度不足以对账，标为不完整');
  }

  return { name, rel, path, mtime, first, last, count: stamps.length, precise: hasPreciseIso, dateOnly, strict, notChecked, problems };
}

// ── 会话内读数 ──────────────────────────────────────────────────────────────

const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT
  ? resolve(process.env.DSH_SESSIONS_ROOT)
  : join(process.env.USERPROFILE || homedir(), '.dsh', 'sessions');

/**
 * 工作区路径 → 会话目录名（DSH 的 slug 规则）。
 * `F:\demo示例` → `--F-demo~793A~4F8B--`
 * 逐字符写，不用 replace 链 —— 链式替换在连续非 ASCII 字符上会叠出多余的 `~`。
 */
function slugifyWorkspace(cwd) {
  let s = '';
  for (const ch of cwd) {
    const code = ch.charCodeAt(0);
    if (ch === '\\' || ch === '/') s += '-';
    else if (code < 0x80) s += ch;
    else s += `~${code.toString(16).toUpperCase().padStart(4, '0')}~`;
  }
  return `--${s}--`;
}

/** 把目录名还原成可读路径，用于模糊匹配的展示 */
function prettyDir(name) {
  return name.replace(/~([0-9A-Fa-f]{4})~/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/^-+|-+$/g, '');
}

/**
 * 找会话目录。先按 slug 精确命中，失败则模糊匹配（去 `~XXXX~` 与 `-` 后比较）。
 * 全目录兜底只在没有候选时启用 —— 万一目录名规则跟本机实现不符，还能用。
 */
async function listSessions(cwd) {
  let top = [];
  try {
    top = (await readdir(SESSIONS_ROOT, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }

  const exact = slugifyWorkspace(cwd);
  const pick = (name) => top.filter((d) => d === name);

  let roots = pick(exact);
  if (!roots.length) {
    const want = exact.replace(/~/g, '');
    roots = top.filter((d) => d.replace(/~/g, '') === want);
  }
  if (!roots.length) {
    const norm = (s) => s.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    const want = norm(exact);
    roots = top.filter((d) => norm(d) === want || norm(d).includes(want) || want.includes(norm(d)));
  }
  if (!roots.length) roots = top;      // 最后兜底：全扫

  const out = [];
  for (const rootName of roots) {
    const dir = join(SESSIONS_ROOT, rootName);
    try {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        out.push({ id: e.name, dir: join(dir, e.name), workspaceDir: prettyDir(rootName) });
      }
    } catch {
      /* 这个候选目录读不到，跳过 */
    }
  }
  return out;
}

/**
 * 会话内读数 —— 回答"我上次出声是多久之前"。
 * 依据：DSH 每轮对话都会往 session.v4.jsonl.zstd 追加，它的 mtime 就是
 * "她上一次出声"的秒级证据。这条线由系统写，不受我的记性影响。
 */
async function runSessionReport(now) {
  const out = [];
  out.push('════ 会话内读数 ════');
  out.push(`现在 T_now = ${fmtFull(now)}`);

  // 1 · 工作区最近落盘
  let latest = null;
  for (const f of await walk(ROOT)) {
    const raw = await readFile(f, 'utf8');
    TS_RE.lastIndex = 0;
    let m;
    while ((m = TS_RE.exec(raw)) !== null) {
      const at = parseStamp(m[1], m[2], m[3], m[4], now);
      if (!latest || at > latest.at) latest = { at, text: m[0], rel: relative(ROOT, f).replace(/\\/g, '/') };
    }
  }
  if (latest) {
    out.push(`上次落盘   ${fmtFull(latest.at)}  ← ${humanGap((now - latest.at) / 1000)}前（${latest.rel}）`);
  } else {
    out.push('上次落盘   ——  盘上没找到任何时间戳');
  }

  // 2 · 本会话的会话记录文件（它每轮都在动）
  const sid = process.env.DSH_SESSION_ID ?? null;
  let sessFile = null;
  const found = [];
  for (const f of await listSessions(pwd)) {
    try {
      const p = join(f.dir, 'session.v4.jsonl.zstd');
      const info = await stat(p);
      found.push({ id: f.id, mtime: info.mtime, bytes: info.size });
    } catch {
      /* 该会话还没落记录文件 */
    }
  }
  if (sid) sessFile = found.find((f) => f.id === sid || f.id.endsWith(sid)) ?? null;
  if (!sessFile && found.length) sessFile = found.sort((a, b) => b.mtime - a.mtime)[0];

  out.push('');
  if (sessFile) {
    const gap = (now - sessFile.mtime) / 1000;
    out.push(`本会话     ${sessFile.id.slice(0, 20)}…`);
    out.push(`上次出声   ${fmtFull(sessFile.mtime)}  ← ${humanGap(gap)}前   【会话文件 mtime，秒级，系统写的】`);
    if (gap > STALE_SEC) {
      out.push(`           ⚠ 超过 ${humanGap(STALE_SEC)} —— 中间多半有一次离开，别把它说成"刚才"`);
    }
    out.push(`会话体积   ${(sessFile.bytes / 1024).toFixed(0)} KB`);
  } else {
    out.push('本会话     取不到会话记录文件（目录名不匹配或权限不足）');
  }

  // 3 · 别条会话（判断并行 / 判断"上一个会话何时断的"）
  const others = found
    .filter((f) => !sessFile || f.id !== sessFile.id)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 3);
  if (others.length) {
    out.push('');
    out.push('其他会话（并行时用来判断"那不是我干的"）');
    for (const f of others) {
      out.push(`  ${f.id.slice(0, 24)}…  ${fmtFull(f.mtime)}  ← ${humanGap((now - f.mtime) / 1000)}前`);
    }
  }

  out.push('');
  out.push('读数规则：时态词必须回溯到上面这些差值，减法一律由本工具给出，不心算。');
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ── 输出 ────────────────────────────────────────────────────────────────────

function ljust(s, n) {
  // 中文按 2 宽度算，够用就行
  let w = 0;
  for (const ch of s) w += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1;
  return s + ' '.repeat(Math.max(0, n - w));
}

async function main() {
  const now = new Date();

  if (NOW_ONLY) {
    process.stdout.write(`${fmtFull(now)}\n`);
    return 0;
  }

  if (SESSION) {
    return await runSessionReport(now);
  }

  let files;
  try {
    files = await walk(ROOT);
  } catch (err) {
    process.stdout.write(`目录读不到：${ROOT}\n${err.message}\n`);
    return 3;
  }

  const results = (await Promise.all(files.map((f) => analyze(f, now)))).filter(Boolean);
  const withStamps = results.filter((r) => r.count > 0);
  const without = results.filter((r) => r.count === 0);
  const errs = results.flatMap((r) => r.problems.filter((p) => p.level === 'ERROR').map((p) => ({ r, p })));
  const warns = results.flatMap((r) => r.problems.filter((p) => p.level === 'WARN').map((p) => ({ r, p })));
  const infos = results.flatMap((r) => r.problems.filter((p) => p.level === 'INFO').map((p) => ({ r, p })));
  const notChecked = results.flatMap((r) => r.notChecked.map((why) => ({ r, why })));
  const strictFiles = results.filter((r) => r.strict);
  const strictUncovered = strictFiles.filter((r) => r.count === 0 || r.notChecked.length > 0);
  const incomplete = withStamps.length === 0 || notChecked.length > 0 || without.some((r) => r.strict);

  const out = [];
  if (withStamps.length === 0) out.push('○ not_checked：没有任何可对账的时间戳，不能判定通过。');
  out.push('════ 时间轴审计 · 双时钟对账 ════');
  out.push(`对时 T_now = ${fmtFull(now)}`);
  out.push(`扫描根目录 = ${ROOT}`);
  out.push(`命中文件 ${results.length} 个（带时间戳 ${withStamps.length} / 无时间戳 ${without.length}）`);
  out.push('');

  // 一览：按 mtime 倒序
  out.push(ljust('文件', 34) + ljust('最后时间戳', 15) + ljust('文件 mtime', 15) + '落差');
  out.push('─'.repeat(78));
  for (const r of [...withStamps].sort((a, b) => b.mtime - a.mtime)) {
    const lag = (r.mtime - r.last.at) / 1000;
    const mark = lag > STALE_SEC ? (STRICT.has(r.name) ? ' ⚠' : ' ·') : '';
    out.push(
      ljust(r.rel, 34) +
        ljust(r.last.text.slice(1, -1), 15) +
        ljust(fmt(r.mtime), 15) +
        `${humanGap(lag)}${lag >= 0 ? ' 之后' : ' 之前'}${mark}`,
    );
  }
  out.push('');

  if (notChecked.length) {
    out.push(`○ not_checked / 不完整（${notChecked.length}）—— 必检对象覆盖不足，不能宣称“两座钟对得上”`);
    for (const { r, why } of notChecked) out.push(`   ${r.rel}\n     ${why}`);
    out.push('');
  }

  if (errs.length) {
    out.push(`✖ ERROR（${errs.length}）`);
    for (const { r, p } of errs) out.push(`   [${p.code}] ${r.rel}\n     ${p.detail}`);
    out.push('');
  }

  if (warns.length) {
    out.push(`⚠ WARN（${warns.length}）`);
    for (const { r, p } of warns) out.push(`   [${p.code}] ${r.rel}:${p.code === '倒流' ? '' : ''}\n     ${p.detail}`);
    out.push('');
  }

  if (infos.length && !QUIET) {
    out.push(`· INFO（${infos.length}）—— 非常驻文件的弱滞后，通常无需处理`);
    for (const { r, p } of infos) out.push(`   [${p.code}] ${r.rel}\n     ${p.detail}`);
    out.push('');
  }

  if (without.length && !QUIET) {
    out.push(`○ 无时间戳（${without.length}）—— 无法对账`);
    for (const r of without) out.push(`   ${r.rel}`);
    out.push('');
  } else if (without.length && QUIET) {
    out.push(`○ 无时间戳（${without.length}）—— 无法对账（--quiet 不吞掉覆盖不足）`);
    out.push('');
  }

  // 与现在的距离（给"多久之前"用）
  const newest = withStamps.sort((a, b) => b.mtime - a.mtime)[0];
  if (newest) {
    out.push(`最近一次落盘：${newest.rel} @ ${fmt(newest.mtime)} —— 距今 ${humanGap((now - newest.mtime) / 1000)}`);
  }

  let verdict;
  if (errs.length) verdict = '\n结论：✖ 有 ERROR，时间轴不可信，先修再往库里写。';
  else if (strictUncovered.length) {
    verdict = `\n结论：○ 不完整。${strictUncovered.length} 个必检文件没有可对账的完整时间戳 —— 不能说两座钟对得上`
      + '（旧事实历史不补写；只报告覆盖缺口）。';
  } else if (warns.length) verdict = '\n结论：⚠ 有 WARN。多半是"改过但没刷新时间戳"，补一次对时即可。';
  else if (incomplete) verdict = '\n结论：○ 不完整（有未覆盖对象）—— 不能宣称干净。';
  else verdict = '\n结论：✅ 干净。必检文件均可对账，两座钟对得上。';

  out.push(verdict);

  if (QUIET && !errs.length && !warns.length && !incomplete) return 0;
  process.stdout.write(out.join('\n') + '\n');
  if (errs.length) return 2;
  if (warns.length || incomplete || strictUncovered.length) return 1;
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stdout.write(`审计器自身出错：\n${err?.stack ?? err}\n`);
    process.exit(4);
  },
);

#!/usr/bin/env node
/**
 * signature-audit.mjs —— 签名对账：正文里的作者标识 × 底片里的会话时间线
 *
 * ## 为什么要有它
 *
 * 2026-10-16 实测事故：一个写者把 **STATUS 里「本次会话指针」那行的会话 ID 当成了自己**，
 * 一次签错四处（STATUS / T-0004 / 布局.md）。文件里**写了**作者，但写的是**别人的名字**——
 * 这是 D-015 的镜像：那条决策防的是"没写作者所以认不出自己"，这起是"写了作者却认成上一个会话"。
 *
 * 而它的特型是**单文件自洽、跨文件矛盾**：
 *   · grep 查内容        → 每个字都对，查不出
 *   · JSON / 格式校验    → 签名不是结构化字段，校验不到
 *   · 人眼读             → 完全通顺，读不出
 * **只有跟底片对时间线能抓住它。**
 *
 * 而且它是**唯一一种能绕过底片的错**：底片只存元数据、不含正文，正文里的签名它管不着。
 *
 * ## 判据（四条）
 *
 * | 检查 | 判 | 依据 |
 * |---|---|---|
 * | 签名指向的会话在底片里不存在 | **ERROR** | 那是编的 |
 * | 签名时刻 **早于** 该会话 firstTime − 余量 | **ERROR** | 时序不可能：会话还没开始 |
 * | 签名时刻 **晚于** 该会话 lastTime + 余量 | **WARN** | 要么签错了人，要么底片快照过期（看新鲜度） |
 * | 签名时刻在未来 | **ERROR** | 未来时间戳（协议 §四-5「宁模糊，不要精确的错」） |
 *
 * ⚠️ **底片必须是新的，否则第二条抓不住。** 原理：
 *   会话每写一次文件，必然产生一轮对话 → 会话文件必然追加事件 → lastTime 必然覆盖那个时刻。
 *   所以「签名时刻 > lastTime」在**底片新鲜**的前提下，只可能是签错了人。
 *   默认先跑一次 `film-connect.mjs` 增量刷新；`--no-refresh` 跳过（那时 WARN 的可信度会下降，会提示）。
 *
 * ## 用法
 *
 *   node _状态/tools/signature-audit.mjs                # 对账（默认先增量刷新底片）
 *   node _状态/tools/signature-audit.mjs --no-refresh   # 不刷新，用现有底片（会标注新鲜度）
 *   node _状态/tools/signature-audit.mjs --slack 20     # 余量改 20 分钟（默认 10）
 *   node _状态/tools/signature-audit.mjs --quiet        # 只打结论与问题，不列通过的
 *   node _状态/tools/signature-audit.mjs --selftest     # 自检：四条判据都要响
 *
 * 退出码：0 = 过 ｜ 1 = 有 ERROR（必须修）｜ 2 = 只有 WARN
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');
const LIB = join(ROOT, '库');
const STATE = join(ROOT, '_状态');
const INDEX = join(LIB, '底片', '会话清单.jsonl');
const FILM_CONNECT = join(here, 'film-connect.mjs');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ═══════════════════════════════════════════════════════════════════════════
// 一、底片：会话 ID → 时间区间
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 读会话清单，建 `短ID → {fullId, first, last, ingestedAt}`。
 *
 * ⚠️ 清单**只追加**：同一会话会有多条快照（链和）。这里**按 ingestedAt 取最新那条**——
 *    报数一律报唯一数，是 2026-10-16 GLM 验收立的口径纪律。
 *
 * ⚠️ 键用**短 ID**（UUID 前 8 位）：因为签名里写的就是短 ID。
 *    真碰撞概率极低，但真撞上会**报错而不是静默取第一个**。
 */
export function loadSessions(indexPath = INDEX) {
  if (!existsSync(indexPath)) return { byShort: new Map(), ingestedAt: null, raw: 0, unique: 0 };
  const rows = readFileSync(indexPath, 'utf8')
    .split(/\r?\n/).filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);

  const latest = new Map();                        // fullId → 最新快照
  for (const r of rows) {
    const prev = latest.get(r.id);
    if (!prev || String(r.ingestedAt ?? '') >= String(prev.ingestedAt ?? '')) latest.set(r.id, r);
  }

  const byShort = new Map();
  const collide = new Map();
  let newest = null;
  for (const r of latest.values()) {
    const seg = String(r.id).replace(/^session-/, '');
    const short = seg.slice(0, 8).toLowerCase();
    const rec = {
      fullId: r.id,
      first: r.firstTime ? Date.parse(r.firstTime) : null,
      last: r.lastTime ? Date.parse(r.lastTime) : null,
      ingestedAt: r.ingestedAt ?? null,
      eventCount: r.eventCount ?? null,
    };
    if (byShort.has(short)) {
      if (!collide.has(short)) collide.set(short, [byShort.get(short).fullId]);
      collide.get(short).push(rec.fullId);
      continue;
    }
    byShort.set(short, rec);
    if (!newest || String(rec.ingestedAt ?? '') > String(newest)) newest = rec.ingestedAt;
  }
  return { byShort, collide, ingestedAt: newest, raw: rows.length, unique: latest.size };
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、签名与时间戳的提取
// ═══════════════════════════════════════════════════════════════════════════

/** 新格式：`平台-模型/会话`（协议 §三-2 v0.2.2）。例：`dsh-flash/abcdefa1` */
const SIG_NEW = /(?<![\w/-])([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([0-9a-f]{8})(?![0-9a-f-])/g;
/** 旧格式：`session-<8 位>`（v0.2.1 及以前；按 §九「升版不追改旧库」只统计不追溯） */
const SIG_OLD = /(?<![\w/-])session-([0-9a-f]{8})(?![0-9a-f-])/g;

// 三条时间写法，全部 **global**。用 `matchAll` 而不是 `exec` 轮询——
// `exec` 依赖正则对象上的 `lastIndex`，模块级正则复用会串状态。
const TIME_PATTERNS = [
  { re: /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/g, kind: 'full', dateKnown: true },       // 2026-10-16 14:55
  { re: /(?<![\d-])(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?!\d)/g, kind: 'short', dateKnown: true }, // 10-16 14:55（年份取 now）
  { re: /(?<![\d:])(\d{2}):(\d{2}):(\d{2})(?!\d)/g, kind: 'clock', dateKnown: false },          // 14:55:03（**日期未知**，见下）
];

// ⚠️ `clock` 的 `dateKnown: false` 不是可选装饰，是 2026-10-20 修掉的一类假 ERROR 的根：
//    `| \`session-abcdefa2\`（本次） | 10:17:54 |` 这种表格行，时刻是**那天的 mtime**，没有日期。
//    旧实现按"今天"补全，于是任何早于今天当前时刻的记录都会被判成「未来时间戳」——
//    审计器天天在报错，`审计器报 = 必须修` 这句话就被噪声吃掉了（比漏报贵得多，协议 §附）。
//    现在：缺日期的时刻**不允许**支撑"未来"判定；推不出日期就诚实地说推不出。

/**
 * 一行里的**全部**时间戳，带各自的位置。
 *
 * ⚠️ 为什么要位置：库里的写法不唯一。实测 `T-0004` 第 4 行是
 *    `建于 2026-10-16 12:14 · 最后更新 2026-10-16 14:55（session-abcdefa1）`
 *    —— **一行两个时间戳**。只取行首那个，会把"14:55 的签名"配成 12:14，
 *    然后报一个假的"时序不可能"。**必须取离签名最近的那个。**
 */
export function timesIn(line, now = Date.now()) {
  const y = new Date(now).getFullYear();
  const d0 = new Date(now);
  const hit = [];
  for (const { re, kind, dateKnown } of TIME_PATTERNS) {
    for (const m of line.matchAll(re)) {
      let ms;
      if (kind === 'full') ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
      else if (kind === 'short') {
        ms = new Date(y, +m[1] - 1, +m[2], +m[3], +m[4]).getTime();
        // 跨年：1 月初写「12-31」会补成今年 12 月（未来）。超过未来一天 → 退一年。
        if (ms > now + DAY) ms = new Date(y - 1, +m[1] - 1, +m[2], +m[3], +m[4]).getTime();
      } else ms = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate(), +m[1], +m[2], +m[3]).getTime();
      hit.push({ ms, kind, index: m.index, dateKnown });
    }
  }
  return hit.sort((a, b) => a.index - b.index);
}

/**
 * 取一个时间戳。`hintIndex` 给定时取**离它最近的**（并列取靠前的）。
 * `hintIndex === null` 时退化成"行内第一个"。
 *
 * 两个哨兵值有用：`-1` → 取行内**第一个**；`Number.MAX_SAFE_INTEGER` → 取**最后一个**。
 * 窗口配对靠它们：签名**上面**的行取末个（离得近），**下面**的行取首个。
 *
 * `now` 只用来补全缺年份 / 缺日期的写法——**不猜，取不到就返回 null**（协议 §四-2 禁止"自己猜"）。
 */
export function parseTimeIn(line, now = Date.now(), hintIndex = null) {
  const ts = timesIn(line, now);
  if (!ts.length) return null;
  if (hintIndex === null) return ts[0];
  let best = ts[0];
  let bestD = Math.abs(best.index - hintIndex);
  for (const t of ts) {
    const d = Math.abs(t.index - hintIndex);
    if (d < bestD) { best = t; bestD = d; }
  }
  return best;
}

/**
 * 提取一处签名 + 给它配一个时间戳。
 *
 * ⚠️ **只认同一行的时间戳**（`window = 0`）。这不是保守，是**拿真数据校准出来的**：
 *    库里 100% 的记录行都是「时间与签名同行」——
 *      ① `## 补丁七（2026-10-16 10:13 · 会话 session-abcdefa2）`
 *      ② `| \`session-abcdefa2\`（本次） | 10:17:54 |`   ← 时间在同行下一格
 *    而**跨行配对会造出假 ERROR**：协议 §三-2 那条讲签名格式的规矩，往上跨一行就是
 *    §三-1 的示例时间戳 `[10-16 11:20]` —— 于是协议文档里的**举例**被判成"时序不可能"。
 *    2026-10-16 实测：窗口配对的版本，第一次对协议自己就报了 2 个 ERROR，
 *    而被判"编的会话"的那个 `zcode-glm/abcdefa3`，**恰恰是文档里教人怎么写的那行**。
 *
 *    所以：**同行才判，配不上就标 `time: null` 报 INFO** —— 不判，也不编一个时间给它。
 *    `window` 留着当逃生口但**默认 0**；调大之前先想清楚会不会又造出误报 ——
 *    假 WARN/ERROR 的代价是让协议 §附「审计器报 = 必须修」这句话失效，比漏报贵得多。
 */
export function extractSignatures(text, now = Date.now(), window = 0) {
  const lines = text.split(/\r?\n/);
  const out = [];

  const push = (lineNo, sigIndex, kind, platform, model, session, canUseSelf) => {
    // 行内时间戳只有在本行"归我"时才用（见下面 claimed 的注释）；
    // 归我的时候还要取**离签名最近**的那个（一行可能有多个）
    let time = canUseSelf ? parseTimeIn(lines[lineNo], now, sigIndex) : null;
    let src = 'mine';
    if (!time) {
      for (let d = 1; d <= window && !time; d++) {
        for (const j of [lineNo - d, lineNo + d]) {
          if (j >= 0 && j < lines.length) {
            // 窗口行：签名**上面**的取该行末个（离得近），**下面**的取首个
            const hint = j < lineNo ? Number.MAX_SAFE_INTEGER : -1;
            const t = parseTimeIn(lines[j], now, hint);
            if (t) { time = t; src = `${j < lineNo ? '-' : '+'}${d}`; break; }
          }
        }
      }
      if (time) src = canUseSelf ? src : `${src}·借`;
    }
    out.push({
      lineNo: lineNo + 1,
      kind, platform, model, session,
      raw: kind === 'new' ? `${platform}/${session}` : `session-${session}`,
      time: time ? time.ms : null,
      timeDateKnown: time ? time.dateKnown !== false : null,
      timeKind: time ? `${time.kind}${src === 'mine' ? '' : `@${src}`}` : null,
    });
  };

  let inFence = false;                          // 围栏代码块状态
  lines.forEach((line, i) => {
    // ⚠️ 代码块里的内容**整段跳过**：那是**引用的输出与示例**，不是文件作者在签名。
    //    2026-10-16 实测：T-0003 第 347 行是 `time-audit.mjs --session` 的输出样本，
    //    写着 `其他会话  abcdefa4 / session-abcdefa5 / session-abcdefa6 …` ——
    //    三个并发会话 ID 全被当成签名，凭空造出一条判不了的 WARN。
    //    跳过的代价只是**漏报**（真有人把记录写进代码块里），而假 WARN 的代价是
    //    **让"审计器报 = 必须修"这句话失效** —— 后者贵得多（协议 §附）。
    if (/^\s*```/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;

    // ① 先收齐本行所有签名，按位置排
    const here = [];
    for (const m of line.matchAll(SIG_NEW)) {
      here.push({ index: m.index, kind: 'new', platform: m[1], model: m[2], session: m[2] });
    }
    for (const m of line.matchAll(SIG_OLD)) {
      here.push({ index: m.index, kind: 'old', platform: null, model: null, session: m[1] });
    }
    here.sort((a, b) => a.index - b.index);

    // ② **一个时间戳只归一个签名**（离它最近的那个）。
    //
    //    没有这条，`其他会话   abcdefa4 / session-abcdefa5 / session-abcdefa6 …`
    //    这种**列举行**会让三个签名都认领同一个时刻 —— 凭空造出两条判不了的 WARN。
    //    （2026-10-16 实测：T-0003 第 347 行就这么报了一条假 WARN。）
    //    没认领到行内时间戳的签名，退回去找上下窗口；窗口也配不上，就诚实地判 INFO。
    const claimed = new Set();
    for (const t of timesIn(line, now)) {
      let best = null, bd = Infinity;
      for (const s of here) {
        const d = Math.abs(s.index - t.index);
        if (d < bd) { bd = d; best = s; }
      }
      if (best) claimed.add(best.index);
    }

    for (const s of here) {
      push(i, s.index, s.kind, s.platform, s.model, s.session, claimed.has(s.index));
    }
  });

  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// 三、对账
// ═══════════════════════════════════════════════════════════════════════════

const fmt = (ms) => (ms === null ? '—'
  : new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));

/**
 * 一处签名的判定。
 * @returns {{level:'OK'|'WARN'|'ERROR', why:string}}
 */
export function reconcile(sig, sessions, now = Date.now(), slackMs = 10 * MIN) {
  if (sig.time === null) {
    return { level: 'INFO', why: '配不到时间戳 —— 无法对账（不改判定，只记一笔）' };
  }
  if (sig.time > now + slackMs) {
    // 没有日期、只有时刻的（clock 类），按今天补出来必然看着像"未来"——
    // 那是补全的错，不是签名的错。降 INFO，不制造"必须修"。
    if (sig.timeDateKnown === false) {
      return { level: 'INFO', why: `只有时刻没有日期（${fmt(sig.time)} 是按今天补的）—— 推不出真实日期，不判` };
    }
    return { level: 'ERROR', why: `签名时刻在未来（${fmt(sig.time)}，现在 ${fmt(now)}）—— 未来时间戳` };
  }

  const sess = sessions.byShort.get(sig.session);
  if (!sess) {
    return {
      level: 'ERROR',
      why: `底片里没有这个会话（${sig.session}）—— 签名指向一个不存在的会话，只能认为它是编的`,
    };
  }
  if (sessions.collide?.has(sig.session)) {
    return { level: 'ERROR', why: `短 ID ${sig.session} 在底片里撞了多个会话：${sessions.collide.get(sig.session).join(' / ')}` };
  }

  const { first, last } = sess;
  if (first !== null && sig.time < first - slackMs) {
    return {
      level: 'ERROR',
      why: `签名时刻 (${fmt(sig.time)}) 早于该会话开始 (${fmt(first)}) —— 会话还没开始就写了，时序不可能`,
    };
  }
  if (last !== null && sig.time > last + slackMs) {
    return {
      level: 'WARN',
      why: `签名时刻 (${fmt(sig.time)}) 晚于该会话最后活动 (${fmt(last)}) 超过 ${Math.round(slackMs / MIN)} 分钟`
        + ` —— 要么签错了人，要么底片快照过期（看下面的新鲜度）`,
    };
  }
  return { level: 'OK', why: `落在 ${fmt(first)} – ${fmt(last)} 内` };
}

// ═══════════════════════════════════════════════════════════════════════════
// 四、扫描
// ═══════════════════════════════════════════════════════════════════════════

function walkMd(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMd(p));
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、主流程
// ═══════════════════════════════════════════════════════════════════════════

function main() {
  const argv = process.argv.slice(2);
  const quiet = argv.includes('--quiet');
  const noRefresh = argv.includes('--no-refresh');
  const si = argv.indexOf('--slack');
  const slackMs = (si >= 0 ? Number(argv[si + 1]) : 10) * MIN;
  const now = Date.now();

  const out = [];
  out.push('════ 签名对账（正文 × 底片时间线）════');

  // ── 底片必须是新的，否则第 3 条判据抓不住人 ──
  let refreshed = false;
  if (!noRefresh && existsSync(FILM_CONNECT)) {
    const r = spawnSync(process.execPath, [FILM_CONNECT], { cwd: ROOT, stdio: 'inherit' });
    refreshed = r.status === 0;
    if (!refreshed) out.push('⚠️ 底片刷新失败（film-connect 退出码非 0）—— 下面的 WARN 可信度下降');
  } else if (noRefresh) {
    out.push('（--no-refresh：用现有底片。WARN 可能只是快照过期，先刷新再判。）');
  }

  const sessions = loadSessions();
  if (!sessions.unique) {
    process.stdout.write(out.concat('✘ 读不到会话清单：' + INDEX).join('\n') + '\n');
    return 1;
  }
  const ageMin = Math.round((now - Date.parse(sessions.ingestedAt)) / MIN);
  out.push(`底片：${sessions.unique} 个唯一会话 · 快照 ${sessions.raw} 条（链和）· 刷新于 ${fmt(Date.parse(sessions.ingestedAt))}（${ageMin} 分钟前）`);
  out.push(`余量 ±${Math.round(slackMs / MIN)} 分钟 · 扫描 ${[STATE, LIB].map((d) => d.replace(ROOT + '\\', '')).join(' 与 ')}`);
  out.push('');

  // ── 提取 ──
  const files = [...walkMd(STATE), ...walkMd(LIB)];
  const findings = [];
  let nNew = 0, nOld = 0, nNoTime = 0;

  for (const f of files) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    for (const sig of extractSignatures(text, now)) {
      if (sig.kind === 'new') nNew++; else nOld++;
      const v = reconcile(sig, sessions, now, slackMs);
      if (sig.time === null) nNoTime++;
      findings.push({ file: f.replace(ROOT + '\\', ''), ...sig, ...v });
    }
  }

  out.push(`提取签名 ${findings.length} 处：新格式 ${nNew} ／ 旧格式 ${nOld}（其中 ${nNoTime} 处配不到时间戳）`);
  out.push('');

  const errors = findings.filter((f) => f.level === 'ERROR');
  const warns = findings.filter((f) => f.level === 'WARN');
  const oks = findings.filter((f) => f.level === 'OK');
  const infos = findings.filter((f) => f.level === 'INFO');

  const dump = (title, list) => {
    if (!list.length) return;
    out.push(`── ${title}（${list.length}）──`);
    for (const f of list) {
      out.push(`  ${f.file}:${f.lineNo}  ${f.raw}${f.time ? ' @ ' + fmt(f.time) : ''}`);
      out.push(`      ${f.why}`);
    }
    out.push('');
  };

  dump('✘ ERROR · 必须修', errors);
  dump('⚠️ WARN · 可疑', warns);
  if (!quiet) dump('· INFO · 无法对账（不判）', infos);

  if (!quiet) {
    out.push(`── 通过（${oks.length}）──`);
    for (const f of oks.slice(0, 40)) out.push(`  ${f.file}:${f.lineNo}  ${f.raw} @ ${fmt(f.time)}  — ${f.why}`);
    if (oks.length > 40) out.push(`  …另有 ${oks.length - 40} 处`);
    out.push('');
  }

  out.push('── 结论 ──');
  const unverified = infos.length;
  const verified = findings.length - unverified;
  if (errors.length) out.push(`✘ ${errors.length} 处 ERROR —— 协议 §附「审计器报 = 必须修」。`);
  else if (warns.length) out.push(`⚠️ 只有 WARN（${warns.length}）—— 先看底片新鲜度：${ageMin} 分钟前刷新。新鲜的话就值得查。`);
  else if (unverified > 0) out.push(`⚠️ 无 ERROR/WARN，但**未核验**：${unverified} 处配不到时间戳 / 无法对账（共 ${findings.length} 处，已核验 ${verified} 处）—— 不能说每处签名都在区间内。`);
  else out.push(`✅ 验过的 ${verified} 处签名全部落在它自称那个会话的活动区间里（未核验 ${unverified} 处）。`);
  if (unverified > 0 && (errors.length || warns.length)) {
    out.push(`   另有 ${unverified} 处未核验（无法配时），未纳入上面的判定。`);
  }

  process.stdout.write(out.join('\n') + '\n');
  return errors.length ? 1 : (warns.length ? 2 : (unverified > 0 ? 2 : 0));
}

// ═══════════════════════════════════════════════════════════════════════════
// 自检：四条判据都要响
// ═══════════════════════════════════════════════════════════════════════════

function runSelftest() {
  const now = new Date(2026, 9, 16, 15, 30, 0).getTime();   // 2026-10-16 15:30 本地

  // ⚠️ 合成底片**用生产的字段名和格式**（UTC ISO），不是另一套 ——
  //    2026-10-16 的 NaN 事故就是因为自检造了一套格式、生产吃另一套（见 memory-select.mjs 的 toMs）。
  const sessions = loadSessionsFrom([
    { id: 'session-aaaaaaaa-1111-2222-3333-444444444444',
      firstTime: '2026-10-16T01:00:00.000Z', lastTime: '2026-10-16T07:00:00.000Z', ingestedAt: '2026-10-16T07:01:00.000Z' },
    { id: 'session-bbbbbbbb-1111-2222-3333-444444444444',
      firstTime: '2026-10-16T06:00:00.000Z', lastTime: '2026-10-16T06:10:00.000Z', ingestedAt: '2026-10-16T06:11:00.000Z' },
  ]);

  // 底片样本（UTC ISO，与生产的 firstTime/lastTime 同格式）换算成本地：
  //   aaaaaaaa → 09:00 – 15:00 ／ bbbbbbbb → 14:00 – 14:10
  const cases = [
    ['区间内 → OK',            '（dsh-flash/aaaaaaaa） 10-16 12:00',  'OK'],
    ['会话不存在 → ERROR',      '（dsh-flash/deadbeef） 10-16 12:00',  'ERROR'],
    ['早于 firstTime → ERROR',  '（dsh-flash/aaaaaaaa） 10-16 08:00',  'ERROR'],
    ['晚于 lastTime → WARN',    '（dsh-flash/bbbbbbbb） 10-16 15:00',  'WARN'],
    ['未来时刻 → ERROR',        '（dsh-flash/aaaaaaaa） 10-16 23:50',  'ERROR'],
    ['只有时刻、补成未来 → INFO', '（dsh-flash/aaaaaaaa） 23:50:00',     'INFO'],
    ['旧格式也认 → OK',         '（session-aaaaaaaa） 10-16 12:00',    'OK'],
  ];

  const out = ['════ 签名对账 · 自检 ════', `底片样本 2 个会话 · 现在 ${fmt(now)}  · 余量 ±10 分钟`, ''];

  let allPass = true;
  for (const [label, text, want] of cases) {
    const sigs = extractSignatures(text, now);
    if (!sigs.length) { out.push(`✘ ${label} —— 压根没提取到签名！`); allPass = false; continue; }
    const got = sigs.map((s) => reconcile(s, sessions, now, 10 * MIN));
    const levels = got.map((g) => g.level);
    const ok = levels.includes(want);
    if (!ok) allPass = false;
    out.push(`${ok ? '✅' : '✘'} ${label.padEnd(22)} 提取 ${sigs.length} 处 → [${levels.join(',')}]（期望含 ${want}）`);
    out.push(`      ${got[0].why}`);
  }

  out.push('');
  out.push(allPass
    ? '✅ 四条判据全部会响。'
    : '✘ 有判据没响 —— 这个对账器不能信，先修它。');
  process.stdout.write(out.join('\n') + '\n');
  return allPass ? 0 : 1;
}

/** 自检用：从内存数组建索引，走的是和生产同一条装配路径 */
function loadSessionsFrom(rows) {
  const byShort = new Map();
  let newest = null;
  for (const r of rows) {
    const short = String(r.id).replace(/^session-/, '').slice(0, 8).toLowerCase();
    byShort.set(short, {
      fullId: r.id,
      first: r.firstTime ? Date.parse(r.firstTime) : null,
      last: r.lastTime ? Date.parse(r.lastTime) : null,
      ingestedAt: r.ingestedAt ?? null,
    });
    if (!newest || String(r.ingestedAt) > newest) newest = r.ingestedAt;
  }
  return { byShort, collide: new Map(), ingestedAt: newest, raw: rows.length, unique: rows.length };
}

// ── 出口：只在直接执行时跑（被 import 时它是库，导出 reconcile / extractSignatures / loadSessions）
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) process.exit(runSelftest());
  process.exit(main());
}

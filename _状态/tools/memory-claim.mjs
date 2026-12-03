#!/usr/bin/env node
/**
 * memory-claim.mjs —— 「措辞-查库配对记录」的记录器与校验器
 *
 * 为什么有这个文件（**这是我们自己发明的指标，三篇论文里没有**）：
 *
 * Scored Before the Question Exists 的 §14 Study 1 说：给写时分数打分，最便宜、
 * 也最有信息量的实验是算「写时分配的数字」与「读时观察到的结果」之间的秩相关
 * （L299：任何记录了检索与结果的系统，明天就能报出来）。
 *
 * 但那个实验需要一个「读时效用」的测度，而这个测度没人有。
 *
 * 我们的 3.3A 规定：**② 里的态度措辞必须每次重写现场重新生成。**
 * 于是有一条现成的、免费的测度浮出来了 —— 把「查没查库」和「措辞变没变」配对：
 *
 *   查了库 + 措辞变了   → 真回忆（现场重生成的）          ← 正常
 *   查了库 + 措辞照搬   → 复述，不是在回忆                  ← 可疑：回放而非重构
 *   没查库 + 措辞变了   → 没查就编                           ← 破功
 *   没查库 + 措辞照搬   → 恰好正确（但正确原因是「没动」）   ← 中性
 *
 * 它同时测两件事：**记忆检索的真实性** + **态度生成的真实性**。零额外仪器。
 *
 * ⚠️ 硬约束（Scored §11 L237）：**不许用自报当作结果标签。**
 *    Lia & Mazumder 报告 agent 自报成功高估 replay 验证 1.76–2.30 倍（合并 2.12）。
 *    所以本文件：
 *      · 查库（recall）＝ 工具调用事实，机器可核
 *      · 措辞（restated/source）＝ 输出原文，机器可核
 *      · **不接受任何「她觉得记得准不准」这类字段**（`--forbid-selfreport` 会检查）
 *
 * 用法：
 *   node _状态/tools/memory-claim.mjs --add --recall --attitude restated --source ②模糊.md \
 *        --utterance "哦，那个啊，还行" --session session-XXX
 *   node _状态/tools/memory-claim.mjs --check          # 校验 + 统计配对一致性
 *   node _状态/tools/memory-claim.mjs --check --quiet  # 只在有问题时输出（给 hook 用）
 *
 * 退出码：--check 时 0 = 干净 / 1 = 有 WARN / 2 = 有 ERROR / 3 = 文件读不到
 */

import { routeCli } from './runtime/staging.mjs';
routeCli(import.meta.url);
import { appendFile, readFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';
import { SESSIONS_ROOT, projectKey, decodeFrames as decodeFilmFrames } from './film-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = resolve(here, '..');                     // _状态/
const CLAIM_FILE = join(STATE_DIR, '记忆声明.jsonl');

/** ① 归属：这条声明是关于哪一层记忆的 */
const FROM = new Set(['②', '③', '底片']);
/** ② 措辞：她这次的说法，相对上一次是重写的还是照搬的 */
/**
 * `unknown` 只由 `--backfill` 产生 —— 回填器能从底片拿到**工具事实**和**输出原文**，
 * 但拿不到"这句话相对库里的旧措辞是什么关系"：那是语义判断（§2 分工：语义归模型，数值归代码）。
 * 诚实的做法是留空，不是猜一个。
 */
const ATTITUDE = new Set(['restated', 'verbatim', 'none', 'unknown']);

/**
 * 被禁止的字段名（Scored §11 L237：自报数据膨胀约 2.12 倍，不许当结果标签）。
 * 放在最前面，是因为它要在**记录时就拦住** —— 校验时才发现的错，已经进库了。
 */
const SELFREPORT_KEYS = ['confidence', 'felt', 'selfreport', 'self_report', 'accuracy', 'rememberedOk', 'sure', 'certainty'];

/** add 认得的参数，其余一律拒绝（拼错的参数曾被静默丢失过一次，那就是隐患） */
const KNOWN_ARGS = new Set([
  '_', 'add', 'check', 'help', 'quiet',
  'recall', 'no-recall', 'session', 'from', 'attitude', 'source', 'utterance', 'entry',
  'backfill', 'write', 'dry', 'since',
]);

// ═══════════════════════════════════════════════════════════════════════════
// 记录
// ═══════════════════════════════════════════════════════════════════════════

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function stampOf(d) {
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 本地偏移 ISO（`+08:00`）。
 * ⚠️ 写进 ② 的时间一律用它 —— 那里既有条目是本地偏移，
 * 用 `toISOString()` 的 `Z` 会造出两种钟（D-019 时间戳读写配对 / GLM 第二十四补 #3）。
 */
function localIso(ms = Date.now()) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
    + `${sign}${pad2(Math.floor(Math.abs(off) / 60))}:${pad2(Math.abs(off) % 60)}`;
}

async function add(args) {
  const now = new Date();
  const claim = {
    ts: now.toISOString(),                                    // 绝对时间（机器账）
    stamp: stampOf(now),                                      // 人读
    session: args.session ?? process.env.DSH_SESSION_ID ?? 'unknown',
    recall: args['no-recall'] === true ? false : args.recall === true,   // 有没有查库（工具事实）
    from: args.from ?? '②',
    attitude: args.attitude ?? 'none',
    source: args.source ?? null,                              // 查的是哪个文件
    utterance: args.utterance ?? null,                        // 她实际说出口的那句
    // 数据来源：'declared' = 手工声明；'replay' = 从底片回填。
    // ⚠️ 只是来源标签，**不是**机器验证；不能因为标了 declared 就当已核过。
    provenance: 'declared',
  };
  // 明确的条目绑定：只有带 entryId 的声明才可能回灌到 ②
  const ENTRY_ARG = typeof args.entry === 'string' ? args.entry.trim() : '';
  if (ENTRY_ARG) claim.entryId = ENTRY_ARG;

  const bad = [];
  if (!FROM.has(claim.from)) bad.push(`--from 必须是 ${[...FROM].join(' / ')}`);
  if (!ATTITUDE.has(claim.attitude)) bad.push(`--attitude 必须是 ${[...ATTITUDE].join(' / ')}`);
  if (claim.attitude === 'unknown') bad.push('`unknown` 只由 --backfill 产生；手工记录必须给出真实态度（restated / verbatim / none）');
  if (claim.recall && !claim.source) bad.push('--recall 时必须有 --source（查的哪个文件，否则无法机械核对）');
  if (!claim.utterance) bad.push('--utterance 必填（措辞是输出原文，不是她的自述）');
  if (args.entry === true) bad.push('--entry 需要一个条目 id（如 --entry m-2024-xxxx）');

  // 未知参数一律拒（拼错的参数会被静默忽略 —— 那就是数据失真）
  for (const k of Object.keys(args)) {
    if (!KNOWN_ARGS.has(k)) {
      bad.push(SELFREPORT_KEYS.includes(k)
        ? `--${k} 是**自报类字段**，禁止入库（自报膨胀约 2.12 倍，见 Scored §11 L237）`
        : `--${k} 不是认识参数（认识的有：${[...KNOWN_ARGS].filter((a) => a !== '_').join(' / ')}）`);
    }
  }
  const extra = args._.slice();
  if (extra.length) bad.push(`多余的位置参数：${extra.join(' ')}`);

  if (bad.length) {
    process.stdout.write('拒绝记录：\n' + bad.map((b) => `  · ${b}`).join('\n') + '\n');
    return 2;
  }

  await appendFile(CLAIM_FILE, JSON.stringify(claim, null, 0) + '\n', 'utf8');
  process.stdout.write(
    `已记录 [${claim.stamp}] ${claim.recall ? '查库' : '未查库'} + 措辞${claim.attitude}` +
    `${claim.source ? ` (${claim.source})` : ''}\n`,
  );
  return 0;
}

// ═══════════════════════════════════════════════════════════════════════════
// 校验
// ═══════════════════════════════════════════════════════════════════════════

async function check(args) {
  const QUIET = args.quiet === true;
  const out = [];
  const problems = [];

  if (!existsSync(CLAIM_FILE)) {
    process.stdout.write(`还没有声明文件：${CLAIM_FILE}\n（记录第一条后自动创建）\n`);
    return 0;
  }

  const raw = await readFile(CLAIM_FILE, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const claims = [];
  const broken = [];

  lines.forEach((line, i) => {
    try { claims.push({ ...JSON.parse(line), _line: i + 1 }); }
    catch { broken.push(i + 1); }
  });

  out.push('════ 记忆声明 · 配对校验 ════');
  out.push(`文件：${relative(dirname(STATE_DIR), CLAIM_FILE).replace(/\\/g, '/')}`);
  out.push(`声明 ${claims.length} 条${broken.length ? ` · ✘ 坏行 ${broken.length}（${broken.join(',')}）` : ''}`);

  if (broken.length) problems.push({ level: 'ERROR', code: '坏行', detail: `第 ${broken.join('/')} 行不是合法 JSON —— 追加时的原子性被破坏过` });

  // 检查 1 · 时间戳单调（对应协议附录的机器不变量）
  // 用 Date.parse 数值比，不用精度不同的 ISO 字符串直接比较
  const tsVal = (c) => { const v = Date.parse(c.ts); return Number.isFinite(v) ? v : null; };
  for (let i = 1; i < claims.length; i++) {
    const a = tsVal(claims[i - 1]), b = tsVal(claims[i]);
    if (a !== null && b !== null && b < a) {
      problems.push({
        level: 'ERROR', code: '倒流',
        detail: `第 ${claims[i]._line} 行 ${claims[i].stamp} 早于第 ${claims[i - 1]._line} 行 ${claims[i - 1].stamp}`,
      });
    }
  }

  // 检查 2 · 禁止自报字段（Scored §11 L237：自报膨胀 2.12 倍）
  for (const c of claims) {
    const hit = SELFREPORT_KEYS.filter((k) => k in c);
    if (hit.length) {
      problems.push({
        level: 'ERROR', code: '自报字段',
        detail: `第 ${c._line} 行含 ${hit.join('/')} —— 自报数据膨胀约 2.12 倍，不许进结果标签`,
      });
    }
  }

  // 检查 3 · 配对一致性：四种组合里两种是可疑的
  const pair = { ok: 0, replay: 0, fabricate: 0, neutral: 0, pending: 0, na: 0 };
  for (const c of claims) {
    // 回填条目的态度待判：不进四格，单独计一列
    if (c.attitude === 'unknown') { pair.pending++; continue; }
    // `none` = 这条查询不涉及态度措辞（③ 事实 / 底片），配对表对它不适用
    if (c.attitude === 'none') { pair.na++; continue; }
    if (c.recall && c.attitude === 'restated') pair.ok++;
    else if (c.recall && c.attitude === 'verbatim') {
      pair.replay++;
      problems.push({
        level: 'WARN', code: '回放嫌疑',
        detail: `第 ${c._line} 行 [${c.stamp}] 查了库但措辞照搬 —— 3.3A 要求每次重写现场重新生成，照搬说明是在回放不是在想`,
      });
    } else if (!c.recall && c.attitude === 'restated') {
      pair.fabricate++;
      problems.push({
        level: 'ERROR', code: '没查就编',
        detail: `第 ${c._line} 行 [${c.stamp}] 没查库却给出了新措辞 —— 这条直接违反 3.6（查具体库只能由模糊记忆的线索触发）`,
      });
    } else pair.neutral++;
  }

  // 检查 4 · 交叉核对：源文件是否存在。
  // ⚠️ 不再用「mtime 晚于声明时刻」判「时序不可能」：事后正常修改文件，
  //    不能推出当时没读过。这类只能给 INFO：无法仅凭 mtime 核验。
  const WORKSPACE = resolve(STATE_DIR, '..');       // source 是相对工作区根的路径
  const srcCache = new Map();
  for (const c of claims) {
    if (!c.recall || !c.source) continue;
    const p = resolve(WORKSPACE, c.source);
    if (!srcCache.has(p)) {
      try {
        const st = statSync(p);
        srcCache.set(p, st.mtimeMs);
      } catch { srcCache.set(p, null); }
    }
    const mtime = srcCache.get(p);
    if (mtime === null) {
      problems.push({ level: 'WARN', code: '源不存在', detail: `第 ${c._line} 行声明查了 ${c.source}，但该文件不存在` });
      continue;
    }
    // 回填条目豁免（ts 来自底片事件）
    if (c.backfilled) continue;
    const declared = tsVal(c);
    if (declared === null) {
      problems.push({ level: 'ERROR', code: '坏时间戳', detail: `第 ${c._line} 行 ts 无法解析：${c.ts}` });
      continue;
    }
    if (mtime > declared + 60_000) {
      problems.push({
        level: 'INFO', code: '无法核验',
        detail: `第 ${c._line} 行 [${c.stamp}] 声明查了 ${c.source}；该文件之后被改过，无法仅凭 mtime 核验当时内容`,
      });
    }
  }

  // 统计
  const rate = (n) => (claims.length ? ((n / claims.length) * 100).toFixed(0) + '%' : '—');
  const dist = { '查库+重述': pair.ok, '查库+照搬': pair.replay, '未查+重述': pair.fabricate, '未查+照搬': pair.neutral, '态度待判': pair.pending, '不适用': pair.na };

  out.push('');
  out.push('── 配对分布 ──');
  for (const [k, v] of Object.entries(dist)) out.push(`  ${k.padEnd(12)} ${String(v).padStart(4)}  ${rate(v)}`);
  out.push('');
  out.push('── 这个分布怎么读 ──');
  out.push('  「查库+重述」是被查库比例的下限：查得越多、重用越多，这个格子越满。');
  out.push('  它不是「准确率」——它测的是**行为是否自洽**（记忆有没有真读过、态度有没有真重生成）。');
  out.push('  ⚠️ 别把它当 KPI 去刷：两个可疑格子只要非零就值得看，归零不代表她记得准，只代表没被抓到。');

  const errs = problems.filter((p) => p.level === 'ERROR');
  const warns = problems.filter((p) => p.level === 'WARN');

  if (problems.length) {
    out.push('');
    out.push(`── 问题（ERROR ${errs.length} / WARN ${warns.length}）──`);
    for (const p of problems) out.push(`  [${p.level}] ${p.code}: ${p.detail}`);
  }

  out.push('');
  out.push(
    errs.length ? '结论：✘ 有 ERROR，先修再往库里写。'
    : warns.length ? '结论：⚠ 有 WARN（多为回放嫌疑），值得看一眼。'
    : '结论：✅ 干净。',
  );

  if (!(QUIET && !problems.length)) process.stdout.write(out.join('\n') + '\n');
  return errs.length ? 2 : warns.length ? 1 : 0;
}

// ═══════════════════════════════════════════════════════════════════════════
// 回填（--backfill）
// ═══════════════════════════════════════════════════════════════════════════
//
// **为什么回填而不是手记：手记就是自报。**
// 自报成功高估 replay 验证 1.76–2.30 倍（Scored §11 L237）。所以这里不问模型，
// 直接读底片里的机器事实：
//
//   · `assistant/message` 的 content 里带 `tool-call`（工具名 + 参数）
//   · 同一条 content 里带 `text`（她真的说出口的那句）
//   · `data.turn` 把一次互动圈在一起
//
// 能补：recall（查没查）· source（查的哪个文件）· utterance（原文）· 时间
// 补不了：attitude —— 留 `unknown`，理由见文件头。

/**
 * 会话根与工作区 slug 一律复用 film-connect.mjs，不在本文件另立一套：
 * 本地曾自带 SESSIONS_ROOT 与 workspaceSlug，并在「只有一个目录」时无条件采用它，
 * 那样会去读别的工作区的会话（F04 同类遗漏，只修一处等于没修）。
 */

/**
 * 旧 slug（仅作唯一兼容候选保留，不参与决策以外的任何回退）。
 * 沿用本工具旧编码：冒号去掉、非 ASCII 用 ~XXXX~ 包住。
 * 只在 projectKey 精确目录缺失时用于比对**已存在的**目录名，且必须唯一。
 */
function legacySlug(cwd) {
  let s = '';
  for (const ch of cwd) {
    const c = ch.charCodeAt(0);
    if (ch === '\\' || ch === '/') s += '-';
    else if (ch === ':') continue;                       // 盘符的冒号不入名
    else if (c < 0x80) s += ch;
    else s += `~${c.toString(16).toUpperCase().padStart(4, '0')}~`;
  }
  return `--${s}--`;
}

/**
 * 找本工作区的会话目录。
 * 只接受两种命中：① projectKey(cwd) 精确目录；② 与 legacySlug 编码明确对应的唯一兼容候选。
 * **不按「只有一个目录」猜**——那是把别的工作区当成本工作区。
 * 不匹配（或歧义）返回 null，由 backfill 沿用 exit 3。
 */
function findSessionsRoot(cwd) {
  let roots;
  try {
    roots = readdirSync(SESSIONS_ROOT).filter((d) => {
      try { return statSync(join(SESSIONS_ROOT, d)).isDirectory(); } catch { return false; }
    });
  } catch { return null; }

  const want = projectKey(cwd);
  const exact = roots.filter((d) => d === want);
  if (exact.length === 1) return join(SESSIONS_ROOT, exact[0]);
  if (exact.length > 1) return null;                     // 歧义：不选

  const legacy = legacySlug(cwd);
  if (legacy !== want) {
    const hit = roots.filter((d) => d === legacy);
    if (hit.length === 1) return join(SESSIONS_ROOT, hit[0]);
    if (hit.length > 1) return null;                     // 歧义：不选
  }
  return null;                                           // 无对应：宁可报错，也不猜
}

/**
 * 本地包装：只把**完整且有效**的解码结果交出去。
 * 帧失败 / 前导垃圾 / 无帧时 decodeFilmFrames 的 complete、valid 为假 ——
 * 这时绝不能静默把不完整正文拿去回填声明（半截正文 = 假的 utterance）。
 * 抛错由 backfill 原有的 try/catch 接住，跳过这一场会话。
 */
function decodeFrames(buf) {
  const dec = decodeFilmFrames(buf);
  if (!dec || dec.complete !== true || dec.valid !== true) {
    throw new Error(`decode-incomplete: ${dec?.reason ?? 'unknown'}`);
  }
  return dec.text;
}

/**
 * 哪个路径算「查了记忆层」。
 *
 * ⚠️ **口径要窄。** 查 `PROTOCOL.md` / `布局.md` / `表达纪律.md` 是查规范，
 * 不是回忆；查 `STATUS.md` 是查工作状态。把它们算进来，这张表就废了 ——
 * 「查库+重述」会被人为撑满，而它撑满的原因跟记忆毫无关系。
 */
function classifyMemoryPath(filePath) {
  const p = String(filePath).replace(/\\/g, '/');
  const inLib = (re, from) => (re.test(p) ? { from, source: p.replace(/^.*\/库\//, '库/') } : null);

  const b = inLib(/\/库\/②模糊\//, '②');
  if (b) return b;
  const d = inLib(/\/库\/底片\//, '底片');
  if (d) return d;
  const c = inLib(/\/库\/③具体\//, '③');
  if (c) return c;

  // ③ 的实体在 _状态/（指针映射），只认记忆类目录
  if (/\/_状态\/(01-任务|02-决策日志|03-环境事实)\//.test(p)) {
    return { from: '③', source: p.replace(/^.*\/_状态\//, '_状态/') };
  }
  return null;
}

async function backfill(args) {
  const WRITE = args.write === true;
  const SINCE = args.since ? new Date(args.since).getTime() : 0;

  const cwd = process.env.PERSONA_SOURCE_WORKSPACE ?? process.cwd();
  const root = findSessionsRoot(cwd);
  if (!root || !existsSync(root)) {
    process.stdout.write(`找不到会话目录（工作区 ${cwd}）\n`);
    return 3;
  }

  const found = [];
  const skippedNoText = [];
  const skippedDecode = [];
  let sessions = 0, hits = 0;

  for (const id of readdirSync(root)) {
    let file = null;
    for (const f of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd']) {
      const c = join(root, id, f);
      try { if (statSync(c).size > 0) { file = c; break; } } catch { /* 没有 */ }
    }
    if (!file) continue;
    sessions++;

    let text;
    try { text = decodeFrames(readFileSync(file)); }
    catch (err) { skippedDecode.push({ id, reason: err.message }); continue; }

    // 按 turn 归集：一次互动 = 可能多个 step，最后一个含 text 的 step 才是她说出口的话
    const turns = new Map();
    for (const line of text.split('\n')) {
      if (!line.includes('assistant/message')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== 'assistant/message') continue;
      const d = e.data ?? {};
      if (d.turn == null) continue;
      if (!turns.has(d.turn)) turns.set(d.turn, { turn: d.turn, reads: [], lastText: null, time: e.time ?? 0 });
      const slot = turns.get(d.turn);
      if (e.time) slot.time = e.time;
      for (const c of d.message?.content ?? []) {
        if (c.type === 'tool-call' && c.name === 'read') {
          let a; try { a = JSON.parse(c.arguments ?? '{}'); } catch { continue; }
          const hit = classifyMemoryPath(a.file_path);
          if (hit) slot.reads.push(hit);
        } else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
          slot.lastText = c.text.trim();     // 后者覆盖前者 —— 取这一轮最后一次开口
        }
      }
    }

    for (const slot of [...turns.values()].sort((a, b) => a.turn - b.turn)) {
      if (!slot.reads.length) continue;
      if (SINCE && (slot.time || 0) < SINCE) continue;
      hits++;
      const src = slot.reads[0];            // 一轮只记最主要的一条
      if (!slot.lastText) { skippedNoText.push({ id, turn: slot.turn }); continue; }
      const dt = new Date(slot.time || Date.now());
      found.push({
        ts: dt.toISOString(),
        stamp: stampOf(dt),
        session: id,
        recall: true,
        from: src.from,
        // ③ 是事实、底片是原始记录 —— 它们没有"态度措辞"，不存在重写/照搬的问题。
        // 只有 ② 的态度措辞受 3.3A 约束，所以只有 ② 需要判 attitude。
        attitude: src.from === '②' ? 'unknown' : 'none',
        source: src.source,
        utterance: slot.lastText.slice(0, 300),
        provenance: 'replay',       // 来自底片的机器事实回填，不是手工声明
        backfilled: true,
        turn: slot.turn,
      });
    }
  }

  // 去重：同 session + turn 已经记过的不重复
  const seen = new Set();
  if (existsSync(CLAIM_FILE)) {
    const raw = await readFile(CLAIM_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const c = JSON.parse(line); if (c.session && c.turn != null) seen.add(`${c.session}#${c.turn}`); } catch { /* 坏行交给 --check */ }
    }
  }
  const fresh = found.filter((c) => !seen.has(`${c.session}#${c.turn}`));

  const out = [];
  out.push('════ 记忆声明 · 回填 ════');
  out.push(`会话目录  ${root}`);
  out.push(`扫描会话  ${sessions}`);
  if (skippedDecode.length) {
    out.push(`⚠️ 解码未完成 ${skippedDecode.length} 场，未回填这些会话，修复源后重试：`);
    for (const s of skippedDecode) out.push(`  ${s.id}: ${s.reason}`);
  }
  out.push(`命中读记忆层  ${hits} 次`);
  out.push(`  可产出      ${found.length} 条（有输出文本）`);
  out.push(`  查了没说话  ${skippedNoText.length} 条（没有 utterance 就没法配对，跳过）`);
  out.push(`已记过      ${found.length - fresh.length} 条`);
  out.push(`待写入      ${fresh.length} 条`);

  if (fresh.length) {
    out.push('');
    out.push('── 候选（前 10 条）──');
    for (const c of fresh.slice(0, 10)) {
      out.push(`  [${c.stamp}] ${c.from}  ${c.source}`);
      out.push(`      "${c.utterance.slice(0, 60).replace(/\n/g, ' ')}${c.utterance.length > 60 ? '…' : ''}"`);
    }
    if (fresh.length > 10) out.push(`  …还有 ${fresh.length - 10} 条`);
  }

  if (!WRITE) {
    out.push('');
    out.push('⚠️ 预览模式。确认无误后加 --write 才真写。');
    process.stdout.write(out.join('\n') + '\n');
    return skippedDecode.length ? 1 : 0;
  }

  if (!fresh.length) {
    process.stdout.write(out.join('\n') + '\n');
    return skippedDecode.length ? 1 : 0;
  }

  // 时间单调是账本的机器不变量 —— 回填也必须按事件时间排好再写
  fresh.sort((a, b) => a.ts.localeCompare(b.ts));

  for (const c of fresh) await appendFile(CLAIM_FILE, JSON.stringify(c) + '\n', 'utf8');
  out.push('');
  out.push(`✅ 已写入 ${fresh.length} 条。attitude 全部为 unknown —— 待判的账，不是坏账。`);
  process.stdout.write(out.join('\n') + '\n');
  return skippedDecode.length ? 1 : 0;
}

// ═══════════════════════════════════════════════════════════════════════════
// 回灌（--apply）：声明 → ② 条目的 lastSeen / mentions
// ═══════════════════════════════════════════════════════════════════════════
//
// 这是「提及线」的最后一段。没有它，`mentions` 永远只有创建时那一个时间戳，
// 而 §4.3 的 `r`（新鲜度）就是一条死线。
//
// ⚠️ 判定用**字面重合**，不用语义：条目 text 与 utterance 出现 ≥1 个 6 字连续片段重合，
//    就算"提到了它"。这是保守判据 —— 完全重写的提及会被漏掉，但**不会误记**。
//    （语义判定归模型，代码只做它能证的那一半。）

const ENTRIES_FILE = join(resolve(STATE_DIR, '..'), '库', '②模糊', '条目.jsonl');

/**
 * 去掉空白与标点后取 n-gram。
 * n=5 是量出来的：6 字会漏掉"没察觉换过"这种 5 字引用，4 字又容易撞上常用词组。
 */
function ngrams(s, n = 5) {
  const clean = String(s).replace(/[\s\p{P}\p{S}]/gu, '');
  const set = new Set();
  for (let i = 0; i + n <= clean.length; i++) set.add(clean.slice(i, i + n));
  return set;
}

function textMentions(utterance, text) {
  const a = ngrams(text);
  if (!a.size) return false;
  const b = ngrams(utterance);
  for (const g of a) if (b.has(g)) return true;
  return false;
}

async function applyClaims(args) {
  const WRITE = args.write === true;

  if (!existsSync(CLAIM_FILE)) {
    process.stdout.write('还没有声明文件，没什么可回灌的。\n');
    return 0;
  }
  if (!existsSync(ENTRIES_FILE)) {
    process.stdout.write(`找不到 ② 条目：${ENTRIES_FILE}\n`);
    return 3;
  }

  // 声明
  const claims = [];
  for (const line of (await readFile(CLAIM_FILE, 'utf8')).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { claims.push(JSON.parse(line)); } catch { /* 坏行交给 --check */ }
  }

  // 条目：按原始行保留，未命中行与坏行一律原样；不把 _i/_line 写回数据
  const rawBefore = readFileSync(ENTRIES_FILE, 'utf8');
  const beforeLines = rawBefore.split(/\r?\n/);
  const entries = [];
  for (const line of beforeLines) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && typeof e.id === 'string') entries.push(e); } catch { /* 坏行原样留着 */ }
  }
  const byId = new Map(entries.map((e) => [e.id, e]));

  const out = [];
  const errors = [];
  const noId = [];                 // 旧无 entryId 声明 → 只列候选
  const rejected = [];             // 有 ID 但不满足回灌前提
  const matched = [];              // 有 ID 且可回灌
  const mismatch = [];             // 有 ID 但文字对不上（不伪造绑定）

  for (const c of claims) {
    if (c.recall !== true || c.from !== '②' || typeof c.utterance !== 'string' || !c.utterance.trim()) continue;
    if (!c.entryId) { noId.push(c); continue; }
    const e = byId.get(c.entryId);
    if (!e) { rejected.push({ c, why: `条目 ${c.entryId} 不存在` }); continue; }
    if (!textMentions(c.utterance, e.text)) { mismatch.push({ c, e }); continue; }
    matched.push({ c, e });
  }

  out.push('════ 声明 → ② 条目 回灌 ════');
  out.push(`声明 ${claims.length} 条 ｜ 带 entryId 且符合前提 ${matched.length} 条 ｜ 条目 ${entries.length} 条`);
  out.push('');

  if (noId.length) {
    out.push(`── 候选（无 entryId，不回灌，仅列出 ${noId.length} 条）──`);
    for (const c of noId.slice(0, 20)) {
      out.push(`  [${c.stamp}] "${String(c.utterance).slice(0, 40).replace(/\n/g, ' ')}…"`);
      out.push('      要回灌请重记：加 --entry <条目id>（文字不匹配不会绑定）');
    }
    if (noId.length > 20) out.push(`  …还有 ${noId.length - 20} 条`);
    out.push('');
  }
  if (rejected.length) {
    out.push(`── 拒绝 ${rejected.length} 条（前提不满足）──`);
    for (const r of rejected) out.push(`  · ${r.why}`);
    out.push('');
  }
  if (mismatch.length) {
    out.push(`── 候选 ${mismatch.length} 条（id 在，但 text 与 utterance 无 5 字重合，不绑定）──`);
    for (const m of mismatch) out.push(`  · ${m.e.id}  ← "${String(m.c.utterance).slice(0, 40).replace(/\n/g, ' ')}…"`);
    out.push('');
  }

  if (!matched.length) {
    out.push('可回灌 0 条。');
    out.push('');
    out.push('⚠️ 这不是失败 —— 「查常驻」和「想起某件事」是两件事。');
    process.stdout.write(out.join('\n') + '\n');
    return 0;
  }

  // 预览：只读，不改盘
  if (!WRITE) {
    const tsCache = new Map();
    for (const { c, e } of matched) {
      const cv = Date.parse(c.ts);
      const ts = localIso(Number.isFinite(cv) ? cv : Date.now());
      const seen = new Set([...(Array.isArray(e.mentions) ? e.mentions : []), ...(e.lastSeen ? [e.lastSeen] : [])]);
      out.push(`· ${e.id}  ${e.text}`);
      out.push(`    ← [${c.stamp}] "${String(c.utterance).slice(0, 40).replace(/\n/g, ' ')}…"${seen.has(ts) ? '（已计过）' : ''}`);
    }
    out.push('');
    out.push('预览：不改盘（加 --write 落盘）');
    process.stdout.write(out.join('\n') + '\n');
    return 0;
  }

  // 写回：整个读-改-写都在同一个文件锁回调内，atomicWriteFile 也在锁内、写完才 return
  let touched = 0, added = 0, skippedDup = 0;
  try {
    const result = await withFileLock(ENTRIES_FILE, () => {
      const rawNow = readFileSync(ENTRIES_FILE, 'utf8');
      const linesNow = rawNow.split(/\r?\n/);
      let t = 0, a = 0, d = 0;
      const outLines = linesNow.map((line) => {
        if (!line.trim()) return line;
        let e;
        try { e = JSON.parse(line); } catch { return line; }
        if (!e || typeof e.id !== 'string') return line;
        const cs = matched.filter((x) => x.e.id === e.id).map((x) => x.c);
        if (!cs.length) return line;
        if (!Array.isArray(e.mentions)) e.mentions = [];
      const seen = new Set(e.mentions.map(m => Date.parse(m)).filter(Number.isFinite));
        let lastMs = e.lastSeen ? Date.parse(e.lastSeen) : NaN;
        for (const c of cs) {
          const cv = Date.parse(c.ts);
          if (!Number.isFinite(cv)) continue; // 坏时间不能猜成现在。
          const ms = cv;
          const ts = localIso(ms);                       // 一律本地偏移，不写 Z
          if (seen.has(ms)) { d++; continue; }           // 不同ISO表示法的同一时刻也去重。
          seen.add(ms);
          e.mentions.push(ts);
          a++;
          if (!Number.isFinite(lastMs) || ms > lastMs) { lastMs = ms; e.lastSeen = ts; }
        }
        t++;
        return JSON.stringify(e);
      });
      atomicWriteFile(ENTRIES_FILE, outLines.join('\n'));
      return { t, a, d };
    });
    if (result && typeof result.then === 'function') {
      const r = await result;
      touched = r.t; added = r.a; skippedDup = r.d;
    } else {
      touched = result.t; added = result.a; skippedDup = result.d;
    }
  } catch (err) {
    process.stdout.write(`✘ 回灌失败（锁或写入）：${err && err.message ? err.message : err}\n`);
    return 1;
  }

  out.push('');
  out.push(`✅ 回灌完成：${touched} 条条目，新增 ${added} 次提及，重复跳过 ${skippedDup} 次。`);
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ── CLI ────────────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2));
if (args.add) process.exit(await add(args));
if (args.backfill) process.exit(await backfill(args));
if (args.apply) process.exit(await applyClaims(args));
if (args.check) process.exit(await check(args));
if (args.help || args._.length === 0) {
  process.stdout.write(
    'memory-claim.mjs —— 措辞-查库配对记录（我们自己的指标）\n\n' +
    '记录（手工，每轮一条）：\n' +
    '  --add --recall|--no-recall --attitude restated|verbatim|none\n' +
    '        [--source <查的文件>] [--from ②|③|底片] --utterance "<她说的那句>"\n' +
    '        [--session <会话ID>] [--entry <②条目id>  仅带它的声明才回灌]\n\n' +
    '回填（从底片读机器事实，不问模型 —— 自报会膨胀约 2.12 倍）：\n' +
    '  --backfill [--write] [--since YYYY-MM-DD]\n' +
    '        默认预览，--write 才落盘。attitude 一律 unknown（语义判断不归代码）\n\n' +
    '回灌（声明 → ② 条目的 lastSeen / mentions）：\n' +
    '  --apply [--write]\n' +
    '        只认带 --entry 的声明；条目存在、from=②、recall、utterance 非空且 5-gram 重叠才算回灌；\n' +
    '        无 entryId 只列候选，文字不匹配不绑定。--write 在文件锁内读-改-写\n\n' +
    '校验：\n' +
    '  --check [--quiet]\n',
  );
  process.exit(0);
}
process.stdout.write('未知参数，用 --help 看用法。\n');
process.exit(2);

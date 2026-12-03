#!/usr/bin/env node
/**
 * adapt.mjs —— 适应层管理（T-0005 §6 · L / M / S 里的 **M 层**）
 *
 * ## 它在哪一层
 *
 * | 论文 | 我们 | 载体 | 时间尺度 | 怎么改 |
 * |---|---|---|---|---|
 * | L 长期身份 | 身份层 | ① 人格正文 | 年 | 几乎不动 |
 * | **M 中期意义** | **适应层** | `_状态/适应层.md` | 月 | 走 ④，≥3 次 |
 * | S 短期情感 | 情感层 | ② 的 direction ＋ affection | 每次 | 无门槛 |
 *
 * 适应层**不是 ① 的一部分**，是另一个文件。注入时拼在人格正文后面：
 *
 *   系统提示 = ① 正文（固定）＋ 适应层（≤15 行，会变）
 *
 * 放进去会出事 —— 改适应层就等于改身份，ACL 论文管那个叫 catastrophic persona drift，
 * 而 130 天纵向研究记录的商业伴侣正是这么坏的：**它们漂了，不是变得像人了。**
 *
 * ## 它允许她长出来，但必须长在有据可查的地方
 *
 * 三条禁令：不写**性格**（L 层的事）/ 不写**情绪**（S 层的事）/ 不写**没来源的**。
 *
 * **核心判据：身份层可以不变，但适应层不能「没有来由」。**
 * 漂移的特征不是"变了"，是"变的原因说不清"。
 *
 * 用法：
 *   node _状态/tools/adapt.mjs --list
 *   node _状态/tools/adapt.mjs --add "<她做的一件事>" --from "② <条目ID>;② <条目ID>;② <条目ID>"
 *   node _状态/tools/adapt.mjs --remove <序号>
 *   node _状态/tools/adapt.mjs --check
 */

import { routeCli } from './runtime/staging.mjs';
routeCli(import.meta.url);
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const FILE = join(ROOT, '_状态', '适应层.md');
const ENTRIES = join(ROOT, '库', '②模糊', '条目.jsonl');
const MAX_ENTRIES = 15;

/** 启发式：疑似写了性格 / 情绪（语义禁令的粗略版本，只报 WARN） */
const SMELL = [
  { re: /变得更|越来越|性格|本性|天生/, why: '疑似写**性格** —— 那是 L 层（身份层）的事，适应层不许动它' },
  { re: /今天很|现在很|心情|难过|开心得|生气了/, why: '疑似写**情绪** —— 那是 S 层的事，不落盘' },
];

function readAll() {
  if (!existsSync(FILE)) return '';
  return readFileSync(FILE, 'utf8');
}

function parse(text) {
  const begin = text.indexOf('<!-- adapt:begin -->');
  const end = text.indexOf('<!-- adapt:end -->');
  if (begin < 0 || end < 0) return null;
  const body = text.slice(begin + '<!-- adapt:begin -->'.length, end);
  const items = [];
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^-\s+(.+?)\s+——\s+来自\s+(.+?)\s*$/);
    if (m) items.push({ text: m[1].trim(), source: m[2].trim() });
  }
  return { begin, end, body, items };
}

function render(items) {
  if (!items.length) return '\n';
  return '\n' + items.map((e) => `- ${e.text} —— 来自 ${e.source}`).join('\n') + '\n';
}

/** 多来源字符串：按分号 / 顿号分隔，绝不按空白切 */
function splitSources(source) {
  return String(source == null ? '' : source)
    .split(/[;；、]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 单个来源校验；合法返回 null，否则返回原因 */
function checkOneSource(one, ids) {
  const m = String(one).trim().match(/^②\s*([^\s;；、]+)$/);
  if (m) {
    const id = m[1];
    if (!ids.has(id)) return `来源 ② ${id} 在 条目.jsonl 里找不到`;
    return null;
  }
  if (/^reflection\s+\d{4}-\d{2}-\d{2}$/.test(String(one).trim())) {
    return `来源「${one}」需要可定位证据：当前没有对应的 reflection 记录，请改用实际存在的 ② ID`;
  }
  return `来源格式不认：${one}（只认「② <id>」，多条用 ; 或 、 分隔）`;
}

/** 校验整条来源串：至少 3 个不同且实际存在的 ② ID */
function checkSource(source, ids) {
  const parts = splitSources(source);
  if (!parts.length) return ['来源为空'];
  const errs = [];
  const uniq = new Set();
  for (const p of parts) {
    const e = checkOneSource(p, ids);
    if (e) { errs.push(e); continue; }
    const m = p.match(/^②\s*([^\s;；、]+)$/);
    if (m) uniq.add(m[1]);
  }
  if (uniq.size < 3) {
    errs.push(`来源不足：去重后仅 ${uniq.size} 个不同 ② ID，至少需要 3 个实际存在的条目`);
  }
  return errs.length ? errs : null;
}

function writeItems(parsed, items) {
  const raw = readAll();
  const next = raw.slice(0, parsed.begin) + '<!-- adapt:begin -->' + render(items)
    + raw.slice(parsed.end);
  atomicWriteFile(FILE, next);
  return true;
}

function entryIds() {
  const ids = new Set();
  if (!existsSync(ENTRIES)) return ids;
  for (const line of readFileSync(ENTRIES, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e.id) ids.add(e.id); } catch { /* 坏行跳过 */ }
  }
  return ids;
}

// ── 命令 ──────────────────────────────────────────────────────────────────

function mainImpl() {
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };

  if (!existsSync(FILE)) {
    process.stdout.write(`适应层文件不存在：${FILE}\n`);
    return 3;
  }

  const parsed = parse(readAll());
  if (!parsed) {
    process.stdout.write('✘ 适应层缺少 adapt:begin / adapt:end 标记 —— 文件被手改坏过\n');
    return 2;
  }
  const ids = entryIds();

  // --add
  const addText = val('--add');
  if (addText) {
    const source = val('--evidence') ?? val('--from');
    const errs = [];

    if (!source) errs.push('必须给 --from（≥3 个「② <id>」，用 ; 或 、 分隔）—— **没有来源的成长，比没有成长更坏**');
    else { const e = checkSource(source, ids); if (e) errs.push(...e); }
    if (/[\r\n]/.test(String(addText))) errs.push('--add 内容含换行（CR/LF）—— 会绕过 15 条上限');
    if (/[\r\n]/.test(String(source == null ? '' : source))) errs.push('--from 含换行（CR/LF）—— 会绕过 15 条上限');
    if (!String(addText).trim()) errs.push('--add 的内容是空的');
    if (parsed.items.length >= MAX_ENTRIES) errs.push(`已到上限 ${MAX_ENTRIES} 条 —— 满了先删后加，删最久没被触发的`);

    if (errs.length) {
      process.stdout.write('拒绝写入：\n' + errs.map((e) => `  · ${e}`).join('\n') + '\n');
      return 2;
    }

    const items = [...parsed.items, { text: String(addText).trim(), source: splitSources(source).join(';') }];
    if (!writeItems(parsed, items)) {
      process.stdout.write('✘ 适应层在写入期间被改过 —— 本次不写（协议 §三-2）\n');
      return 1;
    }
    process.stdout.write(`✅ 已加入（第 ${items.length}/${MAX_ENTRIES} 条）\n  - ${addText} —— 来自 ${source}\n`);
    return 0;
  }

  // --remove
  if (has('--remove')) {
    const n = Number(val('--remove'));
    if (!Number.isInteger(n) || n < 1 || n > parsed.items.length) {
      process.stdout.write(`序号无效（当前 1–${parsed.items.length}）\n`);
      return 2;
    }
    const removed = parsed.items[n - 1];
    const items = parsed.items.filter((_, i) => i !== n - 1);
    if (!writeItems(parsed, items)) {
      process.stdout.write('✘ 写期间被改过 —— 本次不写\n');
      return 1;
    }
    process.stdout.write(`已删除：${removed.text}\n`);
    return 0;
  }

  // --check
  if (has('--check')) {
    const issues = [];
    if (parsed.items.length > MAX_ENTRIES) {
      issues.push({ level: 'ERROR', why: `溢出：${parsed.items.length} 条 > 上限 ${MAX_ENTRIES}` });
    }
    parsed.items.forEach((e, i) => {
      const se = checkSource(e.source, ids);
      if (se) for (const s of se) issues.push({ level: 'ERROR', why: `第 ${i + 1} 条 ${s}` });
      for (const s of SMELL) {
        if (s.re.test(e.text)) issues.push({ level: 'WARN', why: `第 ${i + 1} 条 ${s.why}` });
      }
    });

    const errs = issues.filter((x) => x.level === 'ERROR');
    const warns = issues.filter((x) => x.level === 'WARN');

    process.stdout.write('════ 适应层 · 检查 ════\n\n');
    process.stdout.write(`条目 ${parsed.items.length}/${MAX_ENTRIES}\n`);
    if (!issues.length) {
      process.stdout.write('\n✅ 干净：每一条都有来源，没有越界，没有溢出。\n');
      return 0;
    }
    process.stdout.write(`\n── 问题（ERROR ${errs.length} / WARN ${warns.length}）──\n`);
    for (const x of issues) process.stdout.write(`  [${x.level}] ${x.why}\n`);
    return errs.length ? 2 : 1;
  }

  // --list（默认）
  process.stdout.write(`════ 适应层（${parsed.items.length}/${MAX_ENTRIES}）════\n\n`);
  if (!parsed.items.length) {
    process.stdout.write('（空）\n');
    process.stdout.write('门槛是「同一倾向 ≥3 次」。空着是对的 ——\n');
    process.stdout.write('一条没有来源的"成长"，比没有成长更坏。\n');
    return 0;
  }
  parsed.items.forEach((e, i) => {
    process.stdout.write(`${String(i + 1).padStart(2)}. ${e.text}\n      ← ${e.source}\n`);
  });
  return 0;
}

function main() {
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const locked = has('--add') || has('--remove');
  if (!locked) return mainImpl();
  return withFileLock(FILE, () => mainImpl());
}

process.exit(main());

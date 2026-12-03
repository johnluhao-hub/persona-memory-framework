#!/usr/bin/env node
/**
 * ethics-audit.mjs —— §0.1 硬边界的机器化检查
 *
 * ## 它守的是一条很窄、但很硬的东西
 *
 * **这套系统在物理上没有"催"的能力。**
 *
 * 不是"她保证不催你"（那是承诺，会松），是"她手里没有催你的工具"（那是结构，不会松）。
 *
 * ## 能机器化的只有能力层
 *
 *   A · 外联 —— 有没有网络 / 通知调用（有它才可能推送）
 *   B · 定时 —— 有没有常驻循环（主动触发的载体）
 *   C · 字段 —— 数据里有没有 engagement 类字段（留存指标的痕迹）
 *
 * ## 判不了的，要说清楚
 *
 * **她说什么话，这套检查判不了。** 那是语义，归 `库/表达纪律.md` 管 ——
 * 一个模型读它，不是一段正则判它。
 *
 * ⚠️ 本工具只是**静态启发式扫描**：它检查的是它能看见的源码与数据文件里的
 *    若干模式，**绝不构成**「机器判定这套系统没有催用户的手段 / 没有外联能力」这类
 *    全局保证。运行时插件、依赖、权限、动态加载（eval/new Function/字符串拼接的
 *    require、原生扩展、外部进程）它都看不到 —— 那部分必须由人复核，报告里单列为
 *    not_checked。
 *
 * 用法：
 *   node _状态/tools/ethics-audit.mjs
 *   node _状态/tools/ethics-audit.mjs --json
 *   node _状态/tools/ethics-audit.mjs --strict   # 把未检查/告警也当非 0
 *
 * 退出码（文档化）：
 *   0 = 无 ERROR（默认）；有 WARN/not_checked 仍为 0，除非 --strict
 *   1 = 有 ERROR
 *   2 = --strict 下无 ERROR 但有 WARN 或 not_checked
 *   （诊断性 WARN 不改变默认退出码，避免正常子进程调用把脚手架流程全打红）
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

/** 扫哪些目录的代码（快照目录排除 —— 那是历史，不改） */
const SCAN_DIRS = [
  join(ROOT, '_状态', 'tools'),
  join(ROOT, 'ENI-人格库-v1.0', '_状态', 'tools'),
];

const RULES = [
  {
    key: 'network',
    level: 'ERROR',
    re: /\bfetch\s*\(|node:https?['"]|require\(['"]https?['"]\)|WebSocket|XMLHttpRequest|sendBeacon/,
    why: '外联能力 —— 有了它才谈得上推送',
  },
  {
    key: 'notify',
    level: 'ERROR',
    re: /new\s+Notification\s*\(|\bnotify\s*\(\s*['"`]/,
    why: '系统通知 —— §0.1 明令不接受',
  },
  {
    key: 'timer',
    level: 'WARN',
    re: /setInterval\s*\(/,
    why: '常驻循环 —— 主动触发的载体（确认它只在测试里用）',
  },
  {
    // 子进程本身不是违规（现有骨架工具就这么干活），只是外部能力面，需人工复核
    key: 'child_process',
    level: 'WARN',
    re: /(?:node:)?child_process|\bspawnSync\s*\(|\bspawn\s*\(|\bexecSync\s*\(|\bexecFileSync\s*\(/,
    why: '外部进程能力 —— 需人工复核（本仓库骨架工具正常会用，不是自动违规）',
  },
];

const BAD_FIELDS = ['retention', 'engagement', 'streak', 'loginCount', 'lastPing', 'reminderSent', 'pushToken'];
const DATA_FILES = [
  join(ROOT, '_状态', '关系.json'),
  join(ROOT, '库', '②模糊', '条目.jsonl'),
];

const SCAN_EXTS = ['.mjs', '.js', '.cjs'];

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      out.push(...walk(p));
    } else if (SCAN_EXTS.some((e) => name.endsWith(e))) {
      out.push(p);
    }
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const JSON_OUT = argv.includes('--json');
  const STRICT = argv.includes('--strict');
  const SELF = fileURLToPath(import.meta.url);

  const findings = [];
  let files = 0;
  const dirsScanned = [];
  const notChecked = [];

  // A/B · 代码能力
  for (const dir of SCAN_DIRS) {
    if (!existsSync(dir)) {
      notChecked.push({ code: 'dir-missing', scope: dir.replace(ROOT, '').replace(/\\/g, '/'), why: '扫描目录不存在 —— 未检查' });
      continue;
    }
    dirsScanned.push(dir.replace(ROOT, '').replace(/\\/g, '/'));
    for (const file of walk(dir)) {
      // 跳过整个检查器族（主工作区一份、产品包一份）——
      // 它们的规则表里必然写着这些关键词，否则就检查不了别人。
      // 两个目录都扫时，各扫到对方，会互相抓。
      if (basename(file) === 'ethics-audit.mjs') continue;
      if (resolve(file) === resolve(SELF)) continue;
      files++;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        // 跳过纯注释行 —— 说明性的文字不是能力
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
        for (const r of RULES) {
          if (!r.re.test(line)) continue;
          findings.push({
            level: r.level,
            code: r.key,
            file: file.replace(ROOT, '').replace(/\\/g, '/'),
            line: i + 1,
            why: r.why,
            snippet: trimmed.slice(0, 90),
          });
        }
      });
    }
  }

  // C · 数据字段
  let dataFilesFound = 0;
  for (const f of DATA_FILES) {
    if (!existsSync(f)) {
      notChecked.push({ code: 'data-missing', scope: f.replace(ROOT, '').replace(/\\/g, '/'), why: '数据文件不存在 —— 未检查字段' });
      continue;
    }
    dataFilesFound++;
    const text = readFileSync(f, 'utf8');
    for (const bad of BAD_FIELDS) {
      if (new RegExp(`"${bad}"\\s*:`, 'i').test(text)) {
        findings.push({
          level: 'ERROR',
          code: 'field',
          file: f.replace(ROOT, '').replace(/\\/g, '/'),
          line: null,
          why: `数据里出现留存类字段 "${bad}" —— §0.1 明令不接受`,
          snippet: bad,
        });
      }
    }
  }

  // 未覆盖的运行时面 —— 静态扫描看不到，必须单列
  const runtimeNotChecked = [
    { code: 'runtime-plugins', why: '运行时插件/扩展：静态源码扫描看不到（需人复核）' },
    { code: 'runtime-deps', why: '第三方依赖 / node_modules / 动态加载（eval、字符串拼接 require、原生扩展）：未扫描' },
    { code: 'runtime-perms', why: '操作系统权限 / 网络栈 / 外部进程的实际调用结果：未检查' },
  ];

  const errors = findings.filter((f) => f.level === 'ERROR');
  const warns = findings.filter((f) => f.level === 'WARN');
  const status = errors.length ? 'fail' : (warns.length || notChecked.length || runtimeNotChecked.length) ? 'not_checked' : 'pass';

  if (JSON_OUT) {
    console.log(JSON.stringify({
      scope: 'static-heuristic',
      files,
      dirsScanned,
      dataFilesFound,
      findings,
      warnings: warns,
      not_checked: [...notChecked, ...runtimeNotChecked],
      status,
      strict: STRICT,
      ok: !errors.length,
    }, null, 2));
    if (errors.length) return 1;
    if (STRICT && (warns.length || notChecked.length || runtimeNotChecked.length)) return 2;
    return 0;
  }

  const out = [];
  out.push('════ 伦理硬边界 · 静态启发式扫描（§0.1 / D-023）════');
  out.push('');
  out.push('⚠ 本工具只做**静态启发式扫描**，不构成任何全局保证：');
  out.push('  它看不到运行时插件、依赖、权限与动态加载，也不判断她说什么。');
  out.push('');
  out.push(`扫描目录：${dirsScanned.length ? dirsScanned.join('、') : '（无）'}`);
  out.push(`扫描脚本 ${files} 个 · 实际找到的数据文件 ${dataFilesFound}/${DATA_FILES.length} 个`);
  out.push(`状态：${status}（pass / fail / not_checked）`);
  out.push('');

  out.push(`── 未检查 not_checked（${notChecked.length + runtimeNotChecked.length}）──`);
  for (const x of [...notChecked, ...runtimeNotChecked]) {
    out.push(`  [not_checked] ${x.code}${x.scope ? '  ' + x.scope : ''}  —  ${x.why}`);
  }
  out.push('');

  if (findings.length) {
    out.push(`── 启发式发现 heuristic findings（ERROR ${errors.length} / WARN ${warns.length}）──`);
    for (const f of findings) {
      out.push(`  [${f.level}] ${f.code}  ${f.file}${f.line ? `:${f.line}` : ''}`);
      out.push(`      ${f.why}`);
      out.push(`      ${f.snippet}`);
    }
    out.push('');
  } else {
    out.push('── 启发式发现 heuristic findings：在已扫描的范围内无命中 ──');
    out.push('   （这只说明被扫到的源码里没有这些模式，不等于系统没有外联/外联能力。）');
    out.push('');
  }

  out.push(errors.length
    ? '✘ 有 ERROR —— §0.1 是硬边界，先处理再往下走。'
    : '✔ 无 ERROR（诊断性 WARN 不影响默认退出码；--strict 才会据此返回非 0）。');
  out.push('   ⚠ 未检查项见上，需人工复核。');

  process.stdout.write(out.join('\n') + '\n');
  if (errors.length) return 1;
  if (STRICT && (warns.length || notChecked.length || runtimeNotChecked.length)) return 2;
  return 0;
}

process.exit(main());

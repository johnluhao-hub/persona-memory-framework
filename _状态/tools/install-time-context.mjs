#!/usr/bin/env node
/**
 * install-time-context.mjs —— 给 DSH web profile 挂上官方 time-context 插件
 *
 * 干什么：往 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 末尾追加一条 insert 条目，
 *         让 DSH 每轮请求前自动注入「当前时间 + 距上一条模型可见消息过了多久」。
 *
 * 为什么不手改：patch 文件是 YAML，手改容易破缩进；而且改完不验证等于没改。
 *              这个脚本做四件事：查重 → 备份 → 追加 → 用官方 --dump-config 验证，失败自动回滚。
 *
 * 用法：
 *   node _状态/tools/install-time-context.mjs            # 预演（只打印要追加的内容）
 *   node _状态/tools/install-time-context.mjs --apply    # 真的写
 *   node _状态/tools/install-time-context.mjs --verify   # 只验证当前是否挂上了
 *
 * 生效条件：**必须重启 DSH**。cordis.patch.yml 只在启动时读一次。
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ── 定位 ────────────────────────────────────────────────────────────────────

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const PROFILE = process.env.DSH_PROFILE ?? 'web';
const PATCH = join(DSH_HOME, 'profiles', PROFILE, 'cordis.patch.yml');
const PLUGIN_ID = 'time-context';
const PLUGIN_NAME = '@deepseek-ai/dsh-time-context';

/** dsh CLI 入口，用来跑官方只读的 --dump-config */
function findCli() {
  // 优先问 profile 自己的 node_modules
  const direct = join(DSH_HOME, 'profiles', PROFILE, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (existsSync(direct)) return direct;
  // 退路：npx 缓存里找
  const npx = join(process.env.LOCALAPPDATA ?? '', 'npm-cache', '_npx');
  try {
    for (const d of readdirSync(npx)) {
      const p = join(npx, d, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(p)) return p;
    }
  } catch {
    /* 缓存目录读不到 */
  }
  return null;
}

// ── 要追加的 YAML ───────────────────────────────────────────────────────────

const BLOCK = `
# ── 时间上下文（2026-10-16 加）──────────────────────────────────────────────
# 每轮请求前注入「当前时间 + 距上一条模型可见消息的经过时长」。
# 为什么需要它：模型本身没有时钟，落盘时间戳只在主动动作时刷新；会话中间
# 用户离开 40 分钟再回来，从上下文里看不出来 —— 这会把"刚才"说错，破拟人感。
# refreshIntervalMs: 0 = 每个 eligible pre-step 都注入，不做 10 分钟节流。
# 代价：每轮多一条 user 消息，会累积到 compaction 为止。
- insert:
    - id: ${PLUGIN_ID}
      name: '${PLUGIN_NAME}'
      config:
        timeZone: Asia/Shanghai
        refreshIntervalMs: 0
`;

// ── 主流程 ──────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const VERIFY_ONLY = argv.includes('--verify');

const out = [];
const say = (s) => out.push(s);
const flush = () => process.stdout.write(out.join('\n') + '\n');

function verify() {
  const cli = findCli();
  if (!cli) return { ok: null, detail: '找不到 dsh CLI（bin.js），无法验证' };
  try {
    const dump = execFileSync(process.execPath, [cli, '--profile', PROFILE, '--dump-config'], {
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const hit = dump
      .split(/\r?\n/)
      .filter((l) => l.includes(PLUGIN_ID) || l.includes('dsh-time-context'));
    return { ok: hit.length > 0, detail: hit.length ? hit.slice(0, 4).join('\n      ') : '配置树里 0 命中' };
  } catch (err) {
    return { ok: null, detail: `dump-config 失败：${err.message}` };
  }
}

function main() {
  say(`DSH_HOME = ${DSH_HOME}`);
  say(`profile  = ${PROFILE}`);
  say(`patch    = ${PATCH}`);

  if (!existsSync(PATCH)) {
    say(`\n✖ 找不到 patch 文件。$DSH_HOME 或 profile 名不对。`);
    flush();
    return 1;
  }

  const original = readFileSync(PATCH, 'utf8');

  if (VERIFY_ONLY) {
    const v = verify();
    say(`\n验证：${v.ok === true ? '✅ 已挂载' : v.ok === false ? '○ 未挂载' : '? 无法判断'}`);
    say(`      ${v.detail}`);
    flush();
    return v.ok === false ? 1 : 0;
  }

  // 查重
  if (original.includes(PLUGIN_NAME) || new RegExp(`id:\\s*${PLUGIN_ID}\\b`).test(original)) {
    say(`\n○ 已经挂载过了，不重复追加。`);
    const v = verify();
    say(`  验证：${v.ok === true ? '✅ 在配置树里' : '○ 不在配置树里（可能没重启）'}`);
    flush();
    return 0;
  }

  const patched = original.replace(/\s*$/, '\n') + BLOCK;

  if (!APPLY) {
    say(`\n【预演】将要追加到文件末尾的内容：`);
    say('─'.repeat(70));
    say(BLOCK.trim());
    say('─'.repeat(70));
    say(`\n预演结束。确认无误后加 --apply 真写。`);
    say(`（写之前会自动备份成 ${PATCH.split(/[\\/]/).pop()}.bak-<时间戳>）`);
    flush();
    return 0;
  }

  // 备份 → 写 → 验证 → 失败回滚
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const backup = `${PATCH}.bak-${stamp}`;
  copyFileSync(PATCH, backup);
  say(`\n已备份 → ${backup}`);

  writeFileSync(PATCH, patched, 'utf8');
  say(`已写入 → ${PATCH}（${original.length} → ${patched.length} 字节）`);

  const v = verify();
  if (v.ok === false) {
    writeFileSync(PATCH, original, 'utf8');
    say(`\n✖ 验证失败：配置树里 0 命中 → 已回滚到原样。`);
    say(`  细节：${v.detail}`);
    say(`  可能原因：包未安装 / name 拼写不符 / YAML 结构不对。`);
    flush();
    return 2;
  }
  if (v.ok === null) {
    say(`\n? 无法验证（${v.detail}）`);
    say(`  文件已写入，但请手动确认。回滚命令：`);
    say(`  Copy-Item '${backup}' '${PATCH}' -Force`);
    flush();
    return 0;
  }

  say(`\n✅ 验证通过，插件已进配置树：`);
  say(`      ${v.detail}`);
  say(`\n【生效条件】必须重启 DSH —— cordis.patch.yml 只在启动时读一次。`);
  say(`  重启后每轮请求前会自动多一条 user 消息，形如：`);
  say(`    Time sampled while preparing turn <n>…`);
  say(`    Elapsed since the preceding model-visible message: 12m 04s.`);
  flush();
  return 0;
}

process.exit(main());

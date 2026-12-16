#!/usr/bin/env node
// 白名单纯净快照打包器。仅使用 Node 24 内置库。
// 用法: node create-pure-baseline.mjs --out <新目录> --source <源工作区> --version <版本名>
// 注意: 本文件不读取任何用户运行状态数据; 复制范围由 WHITELIST 显式限定。

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SELF_DIR = path.dirname(SELF);
const HERE = SELF_DIR;

const TOOLS = [
  'scripts/demo.mjs',
  '_状态/tools/memory-management.mjs',
  '_状态/tools/runtime/publication-audit.mjs',
  '_状态/tools/runtime/film-journal.mjs',
  '_状态/tools/runtime/compact-journal.mjs',
  '_状态/tools/runtime/fact-context.mjs',
  '_状态/tools/runtime/fuzzy-anchors.mjs',
  '_状态/tools/fading-preview.mjs',
  '_状态/tests/fuzzy-anchors.test.mjs',
  '_状态/tools/correct-observations.mjs',
  '_状态/tools/runtime/maintenance-contract.mjs',
  '_状态/tools/runtime/runtime-policy-view.mjs',
  '_状态/tests/direction-correction.test.mjs',
  '_状态/tools/runtime/review-checkpoints.mjs',
  '_状态/tools/runtime/model-spend-gate.mjs',
  '_状态/tools/model-test-entry.mjs',
  '_状态/tools/model-budget.mjs',
  '_状态/tests/offline-model-guard.mjs',
  '_状态/tests/offline-review.test.mjs',
  '_状态/tests/model-spend-gate.test.mjs',
  '_状态/tests/offline-network-guard.test.mjs',
  '_状态/tools/runtime/reconstruction-proof.mjs',
  '_状态/tools/runtime/reconstruction-protection.mjs',
  '_状态/tools/runtime/reconstruction-proof-review.mjs',
  '_状态/tools/runtime/reconstruction-proof-state.mjs',
  '_状态/tests/reconstruction-linked-review.test.mjs',
  '_状态/tests/reconstruction-budget-control.test.mjs',
  '_状态/tests/reconstruction-proof-essentials.test.mjs',
  '_状态/tests/reconstruction-proof-evidence.test.mjs',
  '_状态/tests/reconstruction-proof-integrity.test.mjs',
  '_状态/tests/reconstruction-proof-jobs.test.mjs',
  '_状态/tests/reconstruction-proof-repair.test.mjs',
  '_状态/tools/reconstruction-proof-audit.mjs',
  '_状态/tests/reconstruction-proof-fixtures.mjs',
  '_状态/tests/proof-test-grade.mjs',
  '_状态/tools/adapt.mjs',
  '_状态/tools/annotate-memory.mjs',
  '_状态/tools/reconstruction-acceptance.mjs',
  '_状态/tests/reconstruction-acceptance.test.mjs',
  '_状态/tools/ctx.mjs',
  '_状态/tools/ethics-audit.mjs',
  '_状态/tools/file-lock.mjs',
  '_状态/tools/film-connect.mjs',
  '_状态/tools/install-time-context.mjs',
  '_状态/tools/memory-claim.mjs',
  '_状态/tools/memory-distill.mjs',
  '_状态/tools/memory-select.mjs',
  '_状态/tools/relation.mjs',
  '_状态/tools/render-2.mjs',
  '_状态/tools/scan-session-peaks.mjs',
  '_状态/tools/signature-audit.mjs',
  '_状态/tools/task-context.mjs',
  '_状态/tools/time-audit.mjs',
  '_状态/tools/time-word.mjs',
  '_状态/tools/persona-runtime.mjs',
  '_状态/tools/connect-qq-owner.mjs',
  '_状态/tools/connect-qq-channels.mjs',
  '_状态/tools/handoff.mjs',
  '_状态/tools/runtime/reconstruction.mjs',
  '_状态/tools/runtime/reconstruction-jobs.mjs',
  '_状态/tests/reconstruction.test.mjs',
  '_状态/tests/reconstruction-review.test.mjs',
  '_状态/tools/runtime/storage.mjs',
  '_状态/tools/runtime/workspaces.mjs',
  '_状态/tools/runtime/workspace-registry.mjs',
  '_状态/tools/runtime/lock.mjs',
  '_状态/tools/runtime/mutex.ps1',
  '_状态/tools/runtime/oplog.mjs',
  '_状态/tools/runtime/transaction.mjs',
  '_状态/tools/runtime/view.mjs',
  '_状态/tools/runtime/archive.mjs',
  '_状态/tools/runtime/session-index.mjs',
  '_状态/tools/runtime/film-sync.mjs',
  '_状态/tools/runtime/staging.mjs',
  '_状态/tools/runtime/dsh-codec.mjs',
  '_状态/tools/runtime/source-provenance.mjs',
  '_状态/tools/runtime/source.mjs',
  '_状态/tools/runtime/domain.mjs',
  '_状态/tools/runtime/scheduler.mjs',
  '_状态/tools/runtime/prompts.mjs',
  '_状态/tools/runtime/maintenance-output.mjs',
  '_状态/tools/runtime/maintenance-context.mjs',
  '_状态/tools/runtime/maintenance-flow.mjs',
  '_状态/tools/runtime/maintenance-worker.mjs',
  '_状态/tools/runtime/dsh-adapter.mjs',
  '_状态/tools/runtime/context-transport.mjs',
  '_状态/tools/runtime/usage-ledger.mjs',
  '_状态/tools/runtime/deployment.mjs',
  '_状态/tools/runtime/code-manifest.mjs',
  '_状态/tools/runtime/code-source.mjs',
  '_状态/tools/runtime/durability.mjs',
  '_状态/tools/runtime/diagnostics.mjs',
  '_状态/tools/runtime/source-access.mjs',
  '_状态/tools/runtime/source-match.mjs',
  '_状态/tools/runtime/context-inspection.mjs',
  '_状态/tools/runtime/hmr-cooperative.mjs',
  '_状态/tools/runtime/budget-observation.mjs',
  '_状态/tools/runtime/relation-view.mjs',
  '_状态/tools/runtime/maintenance-policy.mjs',
  '_状态/tools/runtime/qq-channel.mjs',
  '_状态/tools/runtime/qq-foreground.mjs',
  '_状态/tools/runtime/qq-recall.mjs',
  '_状态/tools/runtime/qq-owner.mjs',
  '_状态/tools/runtime/qq-evidence-repair.mjs',
  '_状态/tests/persona-binding.test.mjs',
  '_状态/tests/qq-channel.test.mjs','_状态/tests/qq-owner.test.mjs',
  '_状态/tests/persona-wiring.test.mjs',
  '_状态/tests/qq-evidence-repair.test.mjs',
  '_状态/tests/regression.test.mjs',
  '_状态/tests/source-provenance.test.mjs',
  '_状态/tests/runtime.test.mjs',
  '_状态/tests/queue-recovery.test.mjs',
  '_状态/tests/maintenance-output.test.mjs',
  '_状态/tests/review-rejection-location.test.mjs',
  '_状态/tests/source-grounded-generation.test.mjs',
  '_状态/tests/incremental-maintenance.test.mjs',
  '_状态/tests/observability.test.mjs',
  '_状态/tests/packaging.test.mjs',
  '_状态/tests/handoff.test.mjs',
  '_状态/tests/platform.test.mjs',
  '_状态/tests/task-context.test.mjs',
  '_状态/tests/archive.test.mjs',
  '_状态/tests/film-journal.test.mjs',
  '_状态/tests/oplog.test.mjs',
  '_状态/tests/recovery-cache.test.mjs',
  '_状态/tests/session-index.test.mjs',
  '_状态/tests/memory-selection.test.mjs',
  '_状态/tests/workspaces.test.mjs',
  '_状态/tests/sandbox-permissions.test.mjs',
  '_状态/tests/view-continuity.test.mjs',
  '_状态/04-元规则/工作交接.md',
  '平台适配/DSH/persona-runtime/index.mjs',
  '平台适配/DSH/install-persona-runtime.mjs',
  '平台适配/DSH/host-profile.mjs',
  '平台适配/DSH/host-probe.mjs',
  '平台适配/DSH/install-usage-accounting.mjs',
  '平台适配/DSH/检查沙箱权限.mjs',
  '平台适配/DSH/修复沙箱目录权限.ps1',
  '平台适配/通用/session-start.mjs',
  '平台适配/通用/sync-runtime.mjs',
  '平台适配/通用/install.mjs',
  '平台适配/通用/check-environment.mjs',
  '平台适配/通用/接入说明.md',
];

// 本工具三件套(位于 source 的 框架基线/ 目录下), 递归复制到产物 框架基线/。
const BOOTSTRAP = [
  '框架基线/create-pure-baseline.mjs',
  '框架基线/verify-pure-baseline.mjs',
  '框架基线/pure-templates.mjs',
  '框架基线/pure-baseline.test.mjs',
];

const WHITELIST = [...TOOLS, ...BOOTSTRAP];

const RESERVED_TEMPLATE_BLOCK = new Set([
  'SOURCE.json',
  'VALIDATION.json',
  'VALIDATION-regression.log',
  'MANIFEST.md',
  'FILES.sha256',
]);

const MAX_FILE_BYTES = 32 * 1024 * 1024;

function die(msg) {
  process.stderr.write(`[create-pure-baseline] ${msg}\n`);
  process.exit(1);
}

function printResult(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sha256File(p) {
  const buf = fs.readFileSync(p);
  return createHash('sha256').update(buf).digest('hex');
}

function relPosix(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function toRel(...segments) {
  return path.posix.join(...segments.map((s) => s.split(path.sep).join('/')));
}

function isSafeRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.includes('/') === false && rel.includes('\\')) return false;
  if (rel.includes('\\')) return false;
  if (rel.includes(':')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rel)) return false;
  if (rel.startsWith('/') || rel.startsWith('\\')) return false;
  if (path.isAbsolute(rel)) return false;
  const segs = rel.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') return false;
    if (s === '.git') return false;
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
    if (s.includes(':')) return false;
    if (s.includes('\\')) return false;
  }
  return true;
}

function resolveInside(rootReal, rel) {
  if (!isSafeRel(rel)) throw new Error(`unsafe relative path: ${rel}`);
  const abs = path.resolve(rootReal, rel);
  const relBack = path.relative(rootReal, abs);
  if (relBack === '' || relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw new Error(`path escapes root: ${rel}`);
  }
  // 逐段检查既有组件不可是符号链接
  assertNoSymlinkComponents(rootReal, relBack);
  return abs;
}

function assertNoSymlinkComponents(rootReal, relBack) {
  const segs = relBack.split(path.sep);
  let cur = rootReal;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return; // 尚不存在, 安全
    }
    if (st.isSymbolicLink()) throw new Error(`symbolic link in path: ${relBack}`);
  }
}

function realpathOrNearest(p) {
  const abs = path.resolve(p);
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      let out = real;
      for (let i = tail.length - 1; i >= 0; i--) out = path.join(out, tail[i]);
      return out;
    } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isAncestorOrSelf(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseArgs(argv) {
  const out = { out: null, source: null, version: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out.out = argv[++i];
    else if (a.startsWith('--out=')) out.out = a.slice(6);
    else if (a === '--source') out.source = argv[++i];
    else if (a.startsWith('--source=')) out.source = a.slice(9);
    else if (a === '--version') out.version = argv[++i];
    else if (a.startsWith('--version=')) out.version = a.slice(10);
    else if (a === '--help' || a === '-h') {
      printResult({ usage: 'node create-pure-baseline.mjs --out <newDir> --source <src> --version <ver>' });
      process.exit(0);
    } else {
      die(`unknown argument: ${a}`);
    }
  }
  if (!out.out) die('--out is required');
  return out;
}

function readVersion(raw) {
  if (raw === null || raw === undefined) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  }
  const v = String(raw).trim();
  if (!v || v.length > 128) die('invalid --version');
  // 允许 Unicode 字母/数字/点/下划线/连字符(可含中文), 但不得含路径分隔或控制字符
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f/\\]/.test(v)) die('--version must not contain path separators or control chars');
  if (!/^v[\p{L}\p{N}._-]+$/u.test(v)) die('--version must start with v and contain only letters, numbers, dots, underscores or hyphens');
  return v;
}

function gitHead(cwd) {
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 15000 });
    if ((r.status === 0 || r.status === null) && typeof r.stdout === 'string') {
      const t = r.stdout.trim();
      return /^[0-9a-f]{7,64}$/i.test(t) ? t : null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function listFilesRecursive(root, relDir) {
  const out = [];
  const stack = [relDir];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (e) {
      throw new Error(`cannot stat ${rel}: ${e.message}`);
    }
    if (st.isSymbolicLink()) throw new Error(`symbolic link found: ${rel}`);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs)) stack.push(path.join(rel, name));
    } else if (st.isFile()) {
      out.push(relPosix(root, abs) === '' ? rel : rel.split(path.sep).join('/'));
    }
  }
  return out;
}

function mkdirpInside(rootReal, relDir) {
  if (!isSafeRel(relDir)) throw new Error(`unsafe dir: ${relDir}`);
  let cur = rootReal;
  for (const seg of relDir.split('/')) {
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) throw new Error(`symlink in mkdir path: ${relDir}`);
      if (!st.isDirectory()) throw new Error(`not a directory: ${relDir}`);
    } else {
      fs.mkdirSync(cur, { mode: 0o755 });
    }
  }
}

function writeFileInside(rootReal, rel, data, { exclusive = true } = {}) {
  const abs = resolveInside(rootReal, rel);
  const dir = path.posix.dirname(rel);
  if (dir && dir !== '.') mkdirpInside(rootReal, dir);
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  fs.writeFileSync(abs, buf, { flag: exclusive ? 'wx' : 'w', mode: 0o644 });
}

function copyFileInside(rootReal, rel, srcAbs) {
  const abs = resolveInside(rootReal, rel);
  const dir = path.posix.dirname(rel);
  if (dir && dir !== '.') mkdirpInside(rootReal, dir);
  fs.copyFileSync(srcAbs, abs, fs.constants.COPYFILE_EXCL);
  try {
    fs.chmodSync(abs, 0o644);
  } catch {
    /* ignore */
  }
}

function checkSourceFile(srcRootReal, rel) {
  if (!isSafeRel(rel)) throw new Error(`unsafe whitelist entry: ${rel}`);
  const abs = path.join(srcRootReal, rel);
  const relBack = path.relative(srcRootReal, abs);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) throw new Error(`whitelist escapes source: ${rel}`);
  assertNoSymlinkComponents(srcRootReal, relBack);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new Error(`source file is symlink: ${rel}`);
  if (!st.isFile()) throw new Error(`source entry not a regular file: ${rel}`);
  if (st.size > MAX_FILE_BYTES) throw new Error(`source file too large: ${rel}`);
  return { abs, size: st.size, sha: sha256File(abs) };
}

function runNodeCheck(outRoot, files, logLines) {
  let failed = 0;
  for (const rel of files) {
    if (!rel.endsWith('.mjs')) continue;
    const abs = path.join(outRoot, rel);
    const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) {
      failed++;
      logLines.push(`node --check FAIL ${rel}`);
      if (r.stderr) logLines.push(String(r.stderr).trim());
    }
  }
  return failed;
}

function runRegression(outRoot, logAbs, logLines) {
  const testRel = '_状态/tests/regression.test.mjs';
  const abs = path.join(outRoot, testRel);
  const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-baseline-validation-'));
  const relInIso = (...p) => path.join(isoRoot, ...p);
  const home = relInIso('home');
  const tmp = relInIso('tmp');
  const sessions = relInIso('sessions');
  const dshHome = relInIso('dsh-home');
  for (const d of [home, tmp, sessions, dshHome]) fs.mkdirSync(d, { recursive: true, mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: dshHome,
    DSH_SESSIONS_ROOT: sessions,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    PURE_BASELINE_SYNTHETIC: '1',
    NO_NETWORK: '1',
  };
  // A packager may itself be under node:test; the nested runner must actually execute.
  delete env.NODE_TEST_CONTEXT;
  const testFiles=[abs,path.join(outRoot,'_状态/tests/fuzzy-anchors.test.mjs'),path.join(outRoot,'_状态/tests/direction-correction.test.mjs'),path.join(outRoot,'_状态/tests/offline-review.test.mjs'),path.join(outRoot,'_状态/tests/model-spend-gate.test.mjs'),path.join(outRoot,'_状态/tests/offline-network-guard.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-linked-review.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-budget-control.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-proof-essentials.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-proof-evidence.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-proof-integrity.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-proof-jobs.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-proof-repair.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-acceptance.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction.test.mjs'),path.join(outRoot,'_状态/tests/reconstruction-review.test.mjs'),path.join(outRoot,'_状态/tests/source-provenance.test.mjs'),path.join(outRoot,'_状态/tests/runtime.test.mjs'),path.join(outRoot,'_状态/tests/queue-recovery.test.mjs'),path.join(outRoot,'_状态/tests/maintenance-output.test.mjs'),path.join(outRoot,'_状态/tests/review-rejection-location.test.mjs'),path.join(outRoot,'_状态/tests/source-grounded-generation.test.mjs'),path.join(outRoot,'_状态/tests/incremental-maintenance.test.mjs'),path.join(outRoot,'_状态/tests/observability.test.mjs'),path.join(outRoot,'_状态/tests/handoff.test.mjs'),path.join(outRoot,'_状态/tests/platform.test.mjs'),path.join(outRoot,'_状态/tests/packaging.test.mjs'),path.join(outRoot,'_状态/tests/task-context.test.mjs'),path.join(outRoot,'_状态/tests/archive.test.mjs'),path.join(outRoot,'_状态/tests/film-journal.test.mjs'),path.join(outRoot,'_状态/tests/oplog.test.mjs'),path.join(outRoot,'_状态/tests/recovery-cache.test.mjs'),path.join(outRoot,'_状态/tests/session-index.test.mjs'),path.join(outRoot,'_状态/tests/memory-selection.test.mjs'),path.join(outRoot,'_状态/tests/workspaces.test.mjs'),path.join(outRoot,'_状态/tests/persona-binding.test.mjs'),path.join(outRoot,'_状态/tests/qq-channel.test.mjs'),path.join(outRoot,'_状态/tests/qq-owner.test.mjs'),path.join(outRoot,'_状态/tests/persona-wiring.test.mjs'),path.join(outRoot,'_状态/tests/qq-evidence-repair.test.mjs'),path.join(outRoot,'_状态/tests/sandbox-permissions.test.mjs'),path.join(outRoot,'_状态/tests/view-continuity.test.mjs')];
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], {
    cwd: outRoot,
    encoding: 'utf8',
    // More partition/coverage regressions exercise additional disk-backed audit writes.
    // Test runner deadline only; provider token/time limits are unchanged.
    timeout: 600000,
    env,
  });
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  const part = [
    `# regression.test.mjs exit=${r.status === null ? 'null' : r.status}`,
    '# isolation: synthetic data in a separate temporary directory',
    '--- stdout ---',
    stdout,
    '--- stderr ---',
    stderr,
  ].join('\n');
  fs.writeFileSync(logAbs, part + '\n', { flag: 'wx', mode: 0o644 });
  if (r.status !== 0) {
    logLines.push(`regression exit ${r.status === null ? 'null(timeout/signal)' : r.status}`);
  }
  const tapCount = (label) => {
    const re = new RegExp('^# ' + label + ' (\\d+)$', 'm');
    const m = re.exec(stdout);
    return m ? Number(m[1]) : null;
  };
  const total = tapCount('tests');
  const pass = tapCount('pass');
  const fail = tapCount('fail');
  if (total === null || pass === null || fail === null) {
    logLines.push('regression TAP summary missing');
    return { ok: false, tests: 0, passed: 0, failed: 0 };
  }
  const ok = r.status === 0 && total >= 1 && total === pass && fail === 0;
  if (!ok) logLines.push(`regression TAP mismatch tests=${total} pass=${pass} fail=${fail}`);
  return { ok, tests: total, passed: pass, failed: fail };
}

function buildFileTable(outRoot) {
  const rels = listFilesRecursive(outRoot, '.').filter((r) => r !== 'FILES.sha256');
  rels.sort();
  return rels.map((rel) => ({ rel, sha: sha256File(path.join(outRoot, rel)) }));
}

function verifySourceParity(sourceRootReal, rels, expectedHashes, what) {
  for (const rel of rels) {
    let post;
    try {
      post = checkSourceFile(sourceRootReal, rel).sha;
    } catch (e) {
      return `${what} source disappeared: ${rel} (${e.message})`;
    }
    const want = expectedHashes.get(rel);
    if (want !== undefined && post !== want) return `${what} source hash drift: ${rel}`;
  }
  return null;
}

function writeFILES(outRoot, table, logLines) {
  const lines = table.map((e) => `${e.sha}  ${e.rel}`).join('\n') + '\n';
  fs.writeFileSync(path.join(outRoot, 'FILES.sha256'), lines, { flag: 'wx', mode: 0o644 });
  void logLines;
}

const COUNT_EXCLUDED = new Set(['FILES.sha256', 'MANIFEST.md']);

function countStats(root, table) {
  let bytes = 0;
  let files = 0;
  for (const e of table) {
    if (COUNT_EXCLUDED.has(e.rel)) continue;
    files++;
    bytes += fs.statSync(path.join(root, e.rel)).size;
  }
  return { files, bytes };
}

function makeManifestText(version, stats, sourceMeta) {
  return [
    '# 空状态原型基线 (Pure Baseline)',
    '',
    '> 这是**空状态原型基线**：仅有中性身份、空记忆/关系/审阅/检查点、白名单工具与测试。',
    '> 不包含任何用户运行数据、会话记录、个人记忆、关系状态、任务文件或活跃记忆库内容。',
    '',
    '## 元信息',
    '',
    `- version: ${version}`,
    `- git HEAD: ${sourceMeta.head || '(unavailable)'}`,
    `- 载荷文件数（不含本文件与 FILES.sha256）: ${stats.files}`,
    `- 载荷字节数（同范围）: ${stats.bytes}`,
    '',
    '## 校验说明',
    '',
    '- 全部 `.mjs` 已通过 `node --check`。',
    '- `_状态/tests/regression.test.mjs` 已在合成临时库上通过（`VALIDATION-regression.log`）。',
    '- 白名单机制保证：打包器从未读取、复制任何用户运行状态数据。',
    '- **未验证**：真实宿主长期运行、实际行为改善与跨平台效果；合成接口及恢复测试见`VALIDATION.json`。',
    '',
    '## 参见',
    '',
    '- `README.md` — 项目接口说明',
    '- `NOTES.md` — 使用与边界说明',
    '- `SOURCE.json` — 白名单文件路径/SHA256/HEAD 与版本',
    '- `VALIDATION.json` — 校验结果与范围声明',
    '- `FILES.sha256` — 全文件哈希清单 (不含清单自身)',
    '',
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = readVersion(args.version);

  const defaultSource = path.dirname(HERE);
  const sourceInput = args.source ? path.resolve(args.source) : defaultSource;

  let srcStat;
  try {
    srcStat = fs.statSync(sourceInput);
  } catch {
    die(`source not found: ${sourceInput}`);
  }
  if (!srcStat.isDirectory()) die(`source is not a directory: ${sourceInput}`);
  const sourceRootReal = fs.realpathSync(sourceInput);

  const outInput = path.resolve(args.out);
  const outParentInput = path.dirname(outInput);
  let parentReal;
  try {
    parentReal = fs.realpathSync(outParentInput);
  } catch {
    die(`out parent directory does not exist: ${outParentInput}`);
  }
  const outRealCandidate = path.join(parentReal, path.basename(outInput));

  if (fs.existsSync(outRealCandidate)) die(`out already exists: ${outRealCandidate}`);

  // 拒绝 out 是 source 或 source 的祖先
  if (isAncestorOrSelf(outRealCandidate, sourceRootReal)) {
    die('refusing: --out is source or an ancestor of source');
  }
  // 允许 out 在 source/框架基线 下, 但也要防 out 与已存在的 source 内部文件相撞
  if (isAncestorOrSelf(sourceRootReal, outRealCandidate)) {
    const relInsideSource = path.relative(sourceRootReal, outRealCandidate);
    if (!relInsideSource.startsWith('框架基线' + path.sep) && relInsideSource !== '框架基线') {
      die('refusing: --out inside source must be under 框架基线/');
    }
  }

  const logLines = [];

  // 0) 模板输入(规则原文) — 参与哈希但不原样复制
  const TEMPLATE_INPUTS = ['库/PROTOCOL.md', '库/表达纪律.md', '平台适配/DSH/运行时使用说明.md'];

  // 1) 校验白名单源文件全部存在且可读, 捕获复制前哈希
  const preHashes = new Map();
  for (const rel of WHITELIST) {
    let info;
    try {
      info = checkSourceFile(sourceRootReal, rel);
    } catch (e) {
      die(`whitelist source missing/invalid: ${rel} (${e.message})`);
    }
    preHashes.set(rel, info.sha);
  }

  // 1b) 模板输入源文件: 同样做符号链接/大小检查与复制前哈希
  const preInputHashes = new Map();
  for (const rel of TEMPLATE_INPUTS) {
    let info;
    try {
      info = checkSourceFile(sourceRootReal, rel);
    } catch (e) {
      die(`template input source missing/invalid: ${rel} (${e.message})`);
    }
    preInputHashes.set(rel, info.sha);
  }

  // 2) 构造模板
  const templatesModPath = path.join(sourceRootReal, '框架基线', 'pure-templates.mjs');
  if (!fs.existsSync(templatesModPath)) die(`pure-templates.mjs not found: ${templatesModPath}`);
  let makeTemplates;
  try {
    const mod = await import(pathToFileUrl(templatesModPath));
    makeTemplates = mod.makeTemplates || mod.default?.makeTemplates;
  } catch (e) {
    die(`failed to import pure-templates.mjs: ${e.message}`);
  }
  if (typeof makeTemplates !== 'function') die('pure-templates.mjs must export makeTemplates(sourceRoot,version)');

  let tpl;
  try {
    tpl = await makeTemplates(sourceRootReal, version);
  } catch (e) {
    die(`makeTemplates threw: ${e.message}`);
  }
  const tplEntries = tpl instanceof Map ? [...tpl.entries()] : Object.entries(tpl || {});
  if (!tplEntries.length) die('makeTemplates returned empty');

  // 3) 创建 out 目录
  fs.mkdirSync(outRealCandidate, { mode: 0o755 });
  const outRoot = outRealCandidate;

  // 4) 逐项安全写模板
  const codeRels = new Set(WHITELIST.map((r) => path.posix.normalize(r)));
  for (const [rawRel, content] of tplEntries) {
    if (!isSafeRel(rawRel)) die(`template unsafe path: ${rawRel}`);
    const rel = path.posix.normalize(rawRel);
    if (RESERVED_TEMPLATE_BLOCK.has(rel)) die(`template uses reserved name: ${rel}`);
    if (rel === 'FILES.sha256') die('template cannot provide FILES.sha256');
    if (codeRels.has(rel)) die(`template would overwrite whitelisted code: ${rel}`);
    if (rel === 'AGENTS.md') die('template must not provide active AGENTS.md (use AGENTS.md.frozen)');
    if (/\.(bak|tmp|lock)$/i.test(rel) || rel.includes('.bak/') || rel.includes('备份')) {
      die(`template path contains backup/lock pattern: ${rel}`);
    }
    if (typeof content !== 'string') die(`template content must be string for ${rel}`);
    if (rel === 'AGENTS.md') die('template must not provide active AGENTS.md');
    if (/(^|\/)AGENTS\.md$/.test(rel) && rel !== 'AGENTS.md.frozen') {
      die(`active AGENTS.md not allowed at any level: ${rel}`);
    }
    try {
      writeFileInside(outRoot, rel, content, { exclusive: true });
    } catch (e) {
      die(`write template failed at ${rel}: ${e.message}`);
    }
  }

  // 5) 白名单复制
  for (const rel of WHITELIST) {
    const srcAbs = path.join(sourceRootReal, rel);
    try {
      copyFileInside(outRoot, rel, srcAbs);
    } catch (e) {
      die(`copy failed at ${rel}: ${e.message}`);
    }
  }

  // 6) 复制前后哈希一致性 + 目标 hash == 源 hash (含模板输入)
  {
    const err1 = verifySourceParity(sourceRootReal, WHITELIST, preHashes, 'copy');
    if (err1) die('source hash parity check failed: ' + err1);
    const err2 = verifySourceParity(sourceRootReal, TEMPLATE_INPUTS, preInputHashes, 'template-input');
    if (err2) die('template input parity check failed: ' + err2);
    for (const rel of WHITELIST) {
      let destSha;
      try {
        destSha = sha256File(path.join(outRoot, rel));
      } catch (e) {
        die(`cannot hash copied file ${rel}: ${e.message}`);
      }
      if (destSha !== preHashes.get(rel)) die(`copied file hash != source hash: ${rel}`);
    }
  }

  // 7) SOURCE.json
  const sourceMeta = {
    version,
    gitHead: gitHead(sourceRootReal),
    files: [
      ...WHITELIST.map((rel) => ({ path: rel, sha256: preHashes.get(rel), mode: 'copy' })),
      ...TEMPLATE_INPUTS.map((rel) => ({ path: rel, sha256: preInputHashes.get(rel), mode: 'template-input' })),
    ],
  };
  writeFileInside(
    outRoot,
    'SOURCE.json',
    JSON.stringify(
      { version: sourceMeta.version, gitHead: sourceMeta.gitHead, files: sourceMeta.files },
      null,
      2
    ) + '\n'
  );

  // 8) node --check 全体 mjs
  const checkTargets = listFilesRecursive(outRoot, '.').filter((r) => r.endsWith('.mjs'));
  const checkFail = runNodeCheck(outRoot, checkTargets, logLines);
  if (checkFail > 0) die(`node --check failed for ${checkFail} file(s)`);

  // 9) 回归测试 (隔离临时目录在 out 之外)
  const logAbs = path.join(outRoot, 'VALIDATION-regression.log');
  const regResult = runRegression(outRoot, logAbs, logLines);
  if (!regResult.ok) die('regression.test.mjs failed; see VALIDATION-regression.log');

  // 9b) 封存前再次核对源未变 (含模板输入)
  {
    const err1 = verifySourceParity(sourceRootReal, WHITELIST, preHashes, 'seal');
    if (err1) die('source changed before seal: ' + err1);
    const err2 = verifySourceParity(sourceRootReal, TEMPLATE_INPUTS, preInputHashes, 'seal');
    if (err2) die('template input changed before seal: ' + err2);
  }

  // 9c) 封存前独立验证器(从产物导入)校验纯度, 失败不封存
  const verifyModPath = path.join(outRoot, '框架基线', 'verify-pure-baseline.mjs');
  let verifyMod;
  try {
    verifyMod = await import(pathToFileURL(verifyModPath).href);
  } catch (e) {
    die(`failed to import packaged verify module: ${e.message}`);
  }
  if (typeof verifyMod.verifyManifest !== 'function' || typeof verifyMod.verifyPurity !== 'function') {
    die('packaged verify module missing verifyManifest/verifyPurity');
  }
  const prePurity = await verifyMod.verifyPurity(outRoot);
  if (!prePurity.ok) die(`pre-seal verifyPurity failed: ${prePurity.errors.join('; ')}`);

  // 10) VALIDATION.json (封存前)
  const testedAt = new Date().toISOString();
  writeFileInside(
    outRoot,
    'VALIDATION.json',
    JSON.stringify(
      {
        status: 'passed',
        testedAt,
        nodeVersion: process.versions.node,
        regression: {
          testFiles: ['_状态/tests/fuzzy-anchors.test.mjs','_状态/tests/direction-correction.test.mjs','_状态/tests/offline-review.test.mjs','_状态/tests/model-spend-gate.test.mjs','_状态/tests/offline-network-guard.test.mjs','_状态/tests/reconstruction-linked-review.test.mjs','_状态/tests/reconstruction-budget-control.test.mjs','_状态/tests/reconstruction-proof-essentials.test.mjs','_状态/tests/reconstruction-proof-evidence.test.mjs','_状态/tests/reconstruction-proof-integrity.test.mjs','_状态/tests/reconstruction-proof-jobs.test.mjs','_状态/tests/reconstruction-proof-repair.test.mjs','_状态/tests/reconstruction-acceptance.test.mjs','_状态/tests/reconstruction.test.mjs','_状态/tests/reconstruction-review.test.mjs','_状态/tests/regression.test.mjs','_状态/tests/source-provenance.test.mjs','_状态/tests/runtime.test.mjs','_状态/tests/queue-recovery.test.mjs','_状态/tests/maintenance-output.test.mjs','_状态/tests/review-rejection-location.test.mjs','_状态/tests/source-grounded-generation.test.mjs','_状态/tests/incremental-maintenance.test.mjs','_状态/tests/observability.test.mjs','_状态/tests/handoff.test.mjs','_状态/tests/platform.test.mjs','_状态/tests/packaging.test.mjs','_状态/tests/task-context.test.mjs','_状态/tests/archive.test.mjs','_状态/tests/film-journal.test.mjs','_状态/tests/oplog.test.mjs','_状态/tests/recovery-cache.test.mjs','_状态/tests/session-index.test.mjs','_状态/tests/memory-selection.test.mjs','_状态/tests/workspaces.test.mjs','_状态/tests/persona-binding.test.mjs','_状态/tests/qq-channel.test.mjs','_状态/tests/qq-owner.test.mjs','_状态/tests/persona-wiring.test.mjs','_状态/tests/qq-evidence-repair.test.mjs','_状态/tests/sandbox-permissions.test.mjs','_状态/tests/view-continuity.test.mjs'],
          exitCode: 0,
          logFile: 'VALIDATION-regression.log',
          tests: regResult.tests,
          passed: regResult.passed,
          failed: regResult.failed,
        },
        sourceParity: true,
        note: '纯代码与空状态快照；已做合成接口、证据约束及故障恢复验收，真实宿主长期运行与实际行为改善仍待实测。',
      },
      null,
      2
    ) + '\n'
  );

  // 11) MANIFEST.md
  const preTable = buildFileTable(outRoot);
  const stats = countStats(outRoot, preTable);
  writeFileInside(
    outRoot,
    'MANIFEST.md',
    makeManifestText(version, stats, { head: sourceMeta.gitHead })
  );

  // 12) FILES.sha256
  const finalTable = buildFileTable(outRoot);
  writeFILES(outRoot, finalTable, logLines);

  // 13) 最终复验
  const mManifest = await verifyMod.verifyManifest(outRoot);
  if (!mManifest.ok) die(`verifyManifest failed: ${mManifest.errors.join('; ')}`);
  const mPurity = await verifyMod.verifyPurity(outRoot);
  if (!mPurity.ok) die(`verifyPurity failed: ${mPurity.errors.join('; ')}`);

  printResult({
    path: outRoot,
    files: finalTable.length + 1,
    status: 'passed',
  });
}

function pathToFileUrl(p) {
  return pathToFileURL(p);
}

function isMainEntry() {
  try {
    if (!process.argv[1]) return false;
    const argv1 = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(SELF);
    return argv1 === self;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  main().catch((e) => die(`fatal: ${e?.stack || e}`));
}

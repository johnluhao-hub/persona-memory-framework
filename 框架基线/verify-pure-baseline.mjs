#!/usr/bin/env node
// 独立验证器。用法: node verify-pure-baseline.mjs <目录>
// 默认根: 脚本上一级再上一级。
// export: verifyManifest(root), verifyPurity(root)

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function relPosix(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function isSafeRel(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  if (rel.includes('\\')) return false;
  if (rel.includes(':')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rel)) return false;
  if (path.isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\')) return false;
  for (const s of rel.split('/')) {
    if (s === '' || s === '.' || s === '..') return false;
    if (s.includes('\\') || s.includes(':')) return false;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  }
  return true;
}

function assertNoSymlinkAncestors(root, rel) {
  const segs = rel.split('/');
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      return `cannot stat ancestor ${segs.slice(0, i + 1).join('/')}: ${e.message}`;
    }
    if (st.isSymbolicLink()) return `symlink ancestor: ${segs.slice(0, i + 1).join('/')}`;
    if (!st.isDirectory()) return `ancestor not directory: ${segs.slice(0, i + 1).join('/')}`;
  }
  return null;
}

function listFiles(root) {
  const files = [];
  const dirs = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (e) {
      files.push({ rel, kind: 'error', message: e.message });
      continue;
    }
    if (st.isSymbolicLink()) {
      files.push({ rel, kind: 'symlink' });
      continue;
    }
    if (st.isDirectory()) {
      if (rel) dirs.push(rel);
      let names;
      try {
        names = fs.readdirSync(abs);
      } catch (e) {
        files.push({ rel, kind: 'error', message: e.message });
        continue;
      }
      for (const name of names) stack.push(rel ? path.join(rel, name) : name);
    } else if (st.isFile()) {
      files.push({ rel, kind: 'file' });
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, dirs };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function isZero(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

function exists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isNullish(v) {
  return v === null || v === undefined || v === '';
}

function isEmpty2(v) {
  return isNullish(v) || v === 0 || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && v !== null && Object.keys(v).length === 0);
}

async function verifyManifest(rootInput) {
  const errors = [];
  let root;
  try {
    root = fs.realpathSync(path.resolve(rootInput));
  } catch {
    return { ok: false, errors: [`root not found: ${rootInput}`], checkedCount: 0 };
  }
  const manifestPath = path.join(root, 'FILES.sha256');
  if (!exists(manifestPath)) return { ok: false, errors: ['FILES.sha256 missing'], checkedCount: 0 };
  {
    let st;
    try {
      st = fs.lstatSync(manifestPath);
    } catch (e) {
      return { ok: false, errors: [`cannot stat manifest: ${e.message}`], checkedCount: 0 };
    }
    if (st.isSymbolicLink()) return { ok: false, errors: ['FILES.sha256 is a symlink'], checkedCount: 0 };
    if (!st.isFile()) return { ok: false, errors: ['FILES.sha256 is not a regular file'], checkedCount: 0 };
  }

  let manifestText;
  try {
    manifestText = fs.readFileSync(manifestPath, 'utf8');
  } catch (e) {
    return { ok: false, errors: [`cannot read manifest: ${e.message}`], checkedCount: 0 };
  }

  const seen = new Set();
  const table = [];
  const lines = manifestText.split(/\r?\n/);
  let lineNo = 0;
  for (const raw of lines) {
    lineNo++;
    if (!raw.trim()) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(raw);
    if (!m) {
      errors.push(`line ${lineNo}: bad format`);
      continue;
    }
    const [, hash, rel] = m;
    if (!isSafeRel(rel)) {
      errors.push(`line ${lineNo}: unsafe path ${JSON.stringify(rel)}`);
      continue;
    }
    if (rel === 'FILES.sha256') {
      errors.push(`line ${lineNo}: manifest must not list itself`);
      continue;
    }
    if (seen.has(rel)) {
      errors.push(`line ${lineNo}: duplicate path ${rel}`);
      continue;
    }
    seen.add(rel);
    // 不信任路径, 自行用 join 并相对校验
    const abs = path.resolve(root, rel);
    const relBack = path.relative(root, abs).split(path.sep).join('/');
    if (relBack !== rel) {
      errors.push(`line ${lineNo}: path resolves elsewhere ${rel}`);
      continue;
    }
    const ancErr = assertNoSymlinkAncestors(root, rel);
    if (ancErr) {
      errors.push(`line ${lineNo}: ${ancErr}`);
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      errors.push(`missing file: ${rel}`);
      continue;
    }
    if (st.isSymbolicLink()) {
      errors.push(`symlink: ${rel}`);
      continue;
    }
    if (!st.isFile()) {
      errors.push(`not regular file: ${rel}`);
      continue;
    }
    let actual;
    try {
      actual = sha256File(abs);
    } catch (e) {
      errors.push(`cannot hash ${rel}: ${e.message}`);
      continue;
    }
    if (actual !== hash) errors.push(`hash mismatch: ${rel}`);
    table.push({ rel, hash });
  }

  if (seen.size === 0) errors.push('manifest lists no files');

  // 无清单外文件 (含符号链接与读取错误)
  const { files } = listFiles(root);
  for (const f of files) {
    const rel = f.rel.split(path.sep).join('/');
    if (rel === '' || rel === 'FILES.sha256') continue;
    if (f.kind === 'symlink') {
      errors.push(`unexpected symlink: ${rel}`);
      continue;
    }
    if (f.kind === 'error') {
      errors.push(`cannot list ${rel}: ${f.message}`);
      continue;
    }
    if (!seen.has(rel)) errors.push(`extra file not in manifest: ${rel}`);
  }

  return { ok: errors.length === 0, errors, checkedCount: table.length };
}

async function verifyPurity(rootInput) {
  const errors = [];
  let root;
  try {
    root = fs.realpathSync(path.resolve(rootInput));
  } catch {
    return { ok: false, errors: [`root not found: ${rootInput}`] };
  }
  const j = (rel) => path.join(root, rel);
  if(exists(j('_状态/runtime-config.json'))||exists(j('_状态/运行时')))errors.push('runtime identity, queue or receipts are forbidden in a pure baseline');

  // 0) 先枚举全部符号链接并立即失败, 防止父目录逃逸
  {
    const { files, dirs } = listFiles(root);
    let sawSymlink = false;
    for (const f of files) {
      if (f.kind === 'symlink') {
        sawSymlink = true;
        errors.push(`symbolic link present: ${f.rel || '.'}`);
      } else if (f.kind === 'error') {
        errors.push(`cannot list ${f.rel || '.'}: ${f.message}`);
      }
    }
    void dirs;
    if (sawSymlink) return { ok: false, errors };
  }

  const readText = (rel) => {
    try {
      return { ok: true, text: fs.readFileSync(j(rel), 'utf8') };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  const readJsonR = (rel) => {
    const r = readText(rel);
    if (!r.ok) return { ok: false, error: r.error };
    try {
      return { ok: true, value: JSON.parse(r.text) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // 1) 空状态文件
  const zeroFiles = [
    '库/②模糊/条目.jsonl',
    '库/底片/会话清单.jsonl',
    '_状态/记忆声明.jsonl',
  ];
  for (const rel of zeroFiles) {
    const p = j(rel);
    if (!exists(p)) errors.push(`missing: ${rel}`);
    else if (!isZero(p)) errors.push(`not zero bytes: ${rel}`);
  }

  // 底片 events 仅允许 .gitkeep
  const eventsDir = j('库/底片');
  if (exists(eventsDir)) {
    for (const name of fs.readdirSync(eventsDir)) {
      if (name === '.gitkeep') continue;
      // 只检查 "events" 相关目录内的文件; 其余顶层文件另计
    }
    const eventsEntry = path.join(eventsDir, 'events');
    if (!exists(eventsEntry)) {
      errors.push('missing: 库/底片/events');
    } else {
      const st = fs.lstatSync(eventsEntry);
      if (st.isSymbolicLink()) errors.push('库/底片/events is a symlink');
      else if (!st.isDirectory()) errors.push('库/底片/events is not a directory');
      else {
        for (const name of fs.readdirSync(eventsEntry)) {
          if (name !== '.gitkeep') errors.push(`底片/events contains unexpected entry: ${name}`);
          else if (!isZero(path.join(eventsEntry, name))) errors.push('底片/events/.gitkeep must be zero bytes');
        }
      }
    }
  } else {
    errors.push('missing: 库/底片');
  }

  // 2) 结构 JSON
  const distillPath = j('_状态/.distill.json');
  if (!exists(distillPath)) errors.push('missing: _状态/.distill.json');
  else {
    const r = readJsonR('_状态/.distill.json');
    if (!r.ok) errors.push(`.distill.json parse: ${r.error}`);
    else {
      const d = r.value;
      if (d.schema !== 1) errors.push('.distill.json schema must be 1');
      if (!Array.isArray(d.reviewed) || d.reviewed.length !== 0) errors.push('.distill.json reviewed must be []');
      const allowed = new Set(['schema', 'reviewed']);
      for (const k of Object.keys(d || {})) if (!allowed.has(k)) errors.push(`.distill.json unexpected key: ${k}`);
    }
  }

  const ckPath = j('_状态/.ctx-checkpoint.json');
  if (!exists(ckPath)) errors.push('missing: _状态/.ctx-checkpoint.json');
  else {
    const r = readJsonR('_状态/.ctx-checkpoint.json');
    if (!r.ok) errors.push(`.ctx-checkpoint.json parse: ${r.error}`);
    else {
      const c = r.value;
      if (c.schema !== 1) errors.push('.ctx-checkpoint.json schema must be 1');
      if (!Array.isArray(c.checkpoints) || c.checkpoints.length !== 0) errors.push('.ctx-checkpoint.json checkpoints must be []');
      const allowed = new Set(['schema', 'checkpoints']);
      for (const k of Object.keys(c || {})) if (!allowed.has(k)) errors.push(`.ctx-checkpoint.json unexpected key: ${k}`);
    }
  }

  const relPath = j('_状态/关系.json');
  if (!exists(relPath)) {
    errors.push('missing: _状态/关系.json');
  } else {
    const rr = readJsonR('_状态/关系.json');
    if (!rr.ok) {
      errors.push(`关系.json parse: ${rr.error}`);
    } else {
      const r = rr.value;
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        errors.push('关系.json must be an object');
      } else {
        const topAllowed = new Set(['_meta', 'state', 'dynamics', 'trail', 'milestones']);
        for (const k of Object.keys(r)) if (!topAllowed.has(k)) errors.push(`关系.json unexpected top-level key: ${k}`);

        const meta = r._meta;
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
          errors.push('关系.json _meta missing');
        } else {
          const metaAllowed = new Set(['schema', 'rev', 'updatedAt', 'updatedBy', 'lastKey', 'lastSettledSession', 'lastSettledDay', 'settled', 'evidenceSnapshot']);
          for (const k of Object.keys(meta)) if (!metaAllowed.has(k)) errors.push(`关系.json _meta unexpected key: ${k}`);
          if (meta.schema !== 1) errors.push('关系.json _meta.schema must be 1');
          if (meta.rev !== 0) errors.push('关系.json _meta.rev must be 0');
          if (!isNullish(meta.updatedAt)) errors.push('关系.json _meta.updatedAt must be empty');
          if (!isNullish(meta.updatedBy)) errors.push('关系.json _meta.updatedBy must be empty');
          for (const k of ['lastKey', 'lastSettledSession', 'lastSettledDay']) {
            if (!isNullish(meta[k])) errors.push(`关系.json _meta.${k} must be empty`);
          }
          if (!(meta.settled === undefined || (Array.isArray(meta.settled) && meta.settled.length === 0))) {
            errors.push('关系.json _meta.settled must be [] or absent');
          }
          const es = meta.evidenceSnapshot;
          if (!(es === undefined || es === null || (typeof es === 'object' && !Array.isArray(es) && Object.keys(es).length === 0))) {
            errors.push('关系.json _meta.evidenceSnapshot must be null/absent/empty object');
          }
        }

        const state = r.state;
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
          errors.push('关系.json state missing');
        } else {
          const stateAllowed = new Set([
            'affection',
            'stage',
            'branch',
            'pending',
            'pendingPhase',
            'pendingAttempts',
            'pendingClose',
          ]);
          for (const k of Object.keys(state)) if (!stateAllowed.has(k)) errors.push(`关系.json state unexpected key: ${k}`);
          for (const k of ['affection', 'pendingAttempts']) {
            if (state[k] !== 0) errors.push(`关系.json state.${k} must be 0`);
          }
          if (state.stage !== '陌生') errors.push('关系.json state.stage must be 陌生');
          for (const k of ['branch', 'pending', 'pendingPhase', 'pendingClose']) {
            if (state[k] !== null) errors.push(`关系.json state.${k} must be null`);
          }
        }

        for (const k of ['trail', 'milestones']) {
          const v = r[k];
          if (!(Array.isArray(v) && v.length === 0)) errors.push(`关系.json ${k} must be []`);
        }
        const dyn = r.dynamics;
        if (!dyn || typeof dyn !== 'object' || Array.isArray(dyn)) errors.push('关系.json dynamics missing');
        else {
          const keys = new Set(['decay', 'approach', 'revive', 'persistence']);
          for (const k of Object.keys(dyn)) if (!keys.has(k)) errors.push(`关系.json dynamics unexpected key: ${k}`);
          for (const k of keys) if (!Number.isFinite(dyn[k])) errors.push(`关系.json dynamics.${k} must be numeric`);
        }
      }
    }
  }

  // 3) 适应层.md adapt 区块为空 & STATUS 行数 <= 40
  const adaptPath = j('_状态/适应层.md');
  if (!exists(adaptPath)) errors.push('missing: _状态/适应层.md');
  else {
    const rt = readText('_状态/适应层.md');
    if (!rt.ok) {
      errors.push(`适应层.md read: ${rt.error}`);
    } else {
      const t = rt.text;
      const beginMarker = '<!-- adapt:begin -->';
      const endMarker = '<!-- adapt:end -->';
      const countOf = (hay, needle) => hay.split(needle).length - 1;
      const b = countOf(t, beginMarker);
      const e = countOf(t, endMarker);
      if (b !== 1 || e !== 1) {
        errors.push(`适应层.md adapt markers must each appear exactly once (begin=${b}, end=${e})`);
      } else {
        const i = t.indexOf(beginMarker) + beginMarker.length;
        const k = t.indexOf(endMarker);
        if (k < i) errors.push('适应层.md adapt:end precedes adapt:begin');
        else if (t.slice(i, k).trim() !== '') errors.push('适应层.md adapt block must be empty');
      }
    }
  }

  const statusCandidates = ['STATUS.md', '_状态/STATUS.md', '状态.md'];
  let statusFound = false;
  for (const rel of statusCandidates) {
    const p = j(rel);
    if (!exists(p)) continue;
    statusFound = true;
    const rt = readText(rel);
    if (!rt.ok) {
      errors.push(`${rel} read: ${rt.error}`);
    } else {
      const body = rt.text.endsWith('\n') ? rt.text.slice(0, -1) : rt.text;
      const n = body === '' ? 0 : body.split('\n').length;
      if (n > 40) errors.push(`${rel} exceeds 40 lines (${n})`);
    }
    break;
  }
  if (!statusFound) errors.push('STATUS file not found');

  // 4) 禁止项
  const { files, dirs } = listFiles(root);
  const forbiddenDirMarkers = [/\.bak$/, /备份$/, /^备份/];
  const activeAgents = new Set();
  for (const f of files) {
    const rel = f.rel.split(path.sep).join('/');
    if (!rel) continue;
    const base = rel.split('/').pop() || '';
    if (/\.bak($|-|\/)/i.test(rel) || /\.pre-restore(\.|-|\/)/i.test(rel)) errors.push(`forbidden backup: ${rel}`);
    if (/\.lock$/i.test(rel)) errors.push(`forbidden .lock: ${rel}`);
    if (/\.tmp$/i.test(rel)) errors.push(`forbidden .tmp: ${rel}`);
    if (base === 'AGENTS.md') activeAgents.add(rel);
    if (/(^|\/)原会话\//.test(rel) || /原会话-?events/.test(rel)) errors.push(`forbidden session dir: ${rel}`);
    if (base.startsWith('T-')) errors.push(`forbidden task file: ${rel}`);
  }
  for (const a of activeAgents) errors.push(`active AGENTS.md present: ${a}`);
  for (const d of dirs) {
    const rel = d.split(path.sep).join('/');
    for (const r of forbiddenDirMarkers) {
      if (r.test(rel)) errors.push(`forbidden backup dir: ${rel}`);
    }
    // 底片/events 只允许 .gitkeep 已在上面处理
  }

  // 任务目录仅允许 _模板.md 和 .gitkeep
  for (const taskDirRel of [
    '_状态/01-任务',
  ]) {
    const p = j(taskDirRel);
    if (!exists(p)) continue;
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) continue;
    for (const name of fs.readdirSync(p)) {
      if (name === '_模板.md' || name === '.gitkeep') continue;
      errors.push(`task dir contains unexpected entry: ${taskDirRel}/${name}`);
    }
  }

  // 只允许 AGENTS.md.frozen
  if (!exists(j('AGENTS.md.frozen'))) errors.push('missing: AGENTS.md.frozen');

  return { ok: errors.length === 0, errors };
}

async function cli() {
  const arg = process.argv[2];
  let root;
  if (arg) root = path.resolve(arg);
  else root = path.resolve(HERE, '..');
  const m = await verifyManifest(root);
  const p = await verifyPurity(root);
  const result = {
    root,
    ok: m.ok && p.ok,
    manifest: { ok: m.ok, errors: m.errors },
    purity: { ok: p.ok, errors: p.errors },
  };
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}

// CLI 安全: 仅在被直接执行时运行
function isMain() {
  try {
    const argv1 = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
    const self = fs.realpathSync(SELF);
    return argv1 === self;
  } catch {
    return false;
  }
}

if (isMain()) {
  cli().catch((e) => {
    process.stderr.write(`[verify-pure-baseline] error: ${e?.stack || e}\n`);
    process.exit(1);
  });
}

export { verifyManifest, verifyPurity };

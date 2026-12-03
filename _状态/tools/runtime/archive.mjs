#!/usr/bin/env node
/**
 * archive.mjs —— 瘦收据 + 可恢复归档（T-0006 M2 / R1·R2·R3）
 *
 * 为什么先做 jobs 而不是 commits：
 *   实测 jobs 5.84 MiB，其中 attempts 5.54 MiB（95%），单次尝试存了两份 60 KB 的模型输入。
 *   而 attempts 只在 REVISION 时被读一次（scheduler.mjs 的 candidate.json）。去重语义不在 jobs 里：
 *   现在由 `_状态/运行时/oplog/` 的瘦收据回答（见 oplog.mjs），正文才归 journal。
 *
 * 五条硬规则（前三条是原来的，后两条是本轮补的）：
 *   1. **只移，不删。** 归档落到 `_状态/运行时/archive/jobs/<id>`，随时可 restore。
 *   2. **没有收据不许归档。** `state.receipts[id]` 是「这批已经发布过」的唯一凭据；
 *      收据在，`pending()` 本来就不会再列它，移走目录不会改变队列行为。
 *   3. **先记账后搬。** manifest 先写 MOVING 再 rename；崩在中间时两边的盘面都能重新判断。
 *   4. **执行期自己再核一遍。** `plan()` 只是预演，不是执行时的许可证。真正的 archive
 *      在同库锁内重新读状态、重核租约与资格 —— 预演和真跑走的是同一个 eligibility()。
 *   5. **记录过的哈希必须能验。** verify 对归档区重算 digest；restore 先验后搬，
 *      对不上就拒绝，归档区原样保留。manifest 本身用原子写。
 *
 * 用法：
 *   node _状态/tools/runtime/archive.mjs receipts
 *   node _状态/tools/runtime/archive.mjs plan [--min-age-days 7]      # 只读预演
 *   node _状态/tools/runtime/archive.mjs archive <id...>              # 真移
 *   node _状态/tools/runtime/archive.mjs restore <id>
 *   node _状态/tools/runtime/archive.mjs verify [--shallow]           # 默认深查 digest
 *   node _状态/tools/runtime/archive.mjs repair                       # 续作所有 MOVING
 */

import fs from 'node:fs';
import path from 'node:path';
import {hash, readJson, atomic, runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';
import {recover} from './transaction.mjs';

const JOB_ID = /^ev-[a-f0-9]{64}$/;
const MOVING = 'MOVING';

const jobsRoot = root => path.join(runtimeDir(root), 'jobs');
const jobDir = (root, id) => path.join(jobsRoot(root), id);
const archiveRoot = root => path.join(runtimeDir(root), 'archive');
const archiveJobs = root => path.join(archiveRoot(root), 'jobs');
const manifestFile = root => path.join(archiveRoot(root), 'manifest.json');

function stateOf(root) {
  return readJson(path.join(runtimeDir(root), 'state.json'), {receipts: {}});
}
function readManifest(root) {
  const m = readJson(manifestFile(root), {schema: 1, moves: {}});
  if (m.schema !== 1) throw Error('invalid archive manifest');
  m.moves ??= {};
  return m;
}
// 普通覆盖写会在断电/强杀时留下半个 JSON，而 manifest 是唯一能解释盘面的账。
function saveManifest(root, manifest) {
  atomic(manifestFile(root), JSON.stringify(manifest, null, 1) + '\n');
}
function walk(dir, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const rel = prefix ? path.join(prefix, name) : name;
    const abs = path.join(dir, name);
    if (fs.statSync(abs).isDirectory()) out.push(...walk(abs, rel));
    else out.push(rel);
  }
  return out.sort();
}
function treeBytes(dir) {
  return walk(dir).reduce((n, rel) => n + fs.statSync(path.join(dir, rel)).size, 0);
}
function treeDigest(dir) {
  return hash(walk(dir).map(rel => rel + ':' + hash(fs.readFileSync(path.join(dir, rel)))).join('\n'));
}

/** 单批收据。作业目录被归档后仍可从 state.receipts 还原主要字段。 */
export function receipt(root, id) {
  if (!JOB_ID.test(id)) throw Error('bad job id: ' + id);
  const r = stateOf(root).receipts?.[id];
  if (!r) return null;
  const dir = jobDir(root, id), archivedDir = path.join(archiveJobs(root), id);
  const live = fs.existsSync(dir);
  // 归档之后货在归档区，不在原处。范围字段要从「货还在的那一边」读 ——
  // 不能因为源目录没了，就把一个还能回答的问题答成 null。
  const base = live ? dir : (fs.existsSync(archivedDir) ? archivedDir : null);
  const batch = base ? readJson(path.join(base, 'evidence.json'), null) : null;
  const accepted = base ? readJson(path.join(base, 'accepted.json'), null) : null;
  const status = live ? readJson(path.join(dir, 'status.json'), null) : null;
  const archived = readManifest(root).moves?.[id];
  // 范围字段优先问作业目录（活的、最权威），其次是收据自己记住的那份。
  // 归档之后目录没了，收据必须仍然回答得出「这批覆盖哪一段」。
  return {
    schema: 1,
    batchId: id,
    sessionId: batch?.sessionId ?? r.sessionId ?? null,
    fromSeq: batch?.fromSeq ?? r.fromSeq ?? null,
    throughSeq: batch?.throughSeq ?? r.throughSeq ?? null,
    prefixHash: batch?.prefixHash ?? r.prefixHash ?? null,
    evidenceHash: accepted?.evidenceHash ?? r.evidenceHash ?? null,
    draftHash: r.draftHash ?? accepted?.draftHash ?? null,
    at: r.at ?? null,
    author: r.author ?? null,
    review: r.review ?? null,
    relation: r.relation ?? null,
    state: status?.state ?? (archived?.state === 'ARCHIVED' ? 'ARCHIVED' : null),
    attempts: status?.attempts ?? null,
    events: Array.isArray(accepted?.draft?.events) ? accepted.draft.events.length : (r.events ?? null),
    relationDelta: accepted?.draft?.relation?.delta ?? r.relationDelta ?? null,
    archived: archived?.state === 'ARCHIVED',
  };
}

export function receipts(root) {
  return Object.keys(stateOf(root).receipts ?? {})
    .filter(id => JOB_ID.test(id))
    .map(id => receipt(root, id))
    .filter(Boolean);
}

/**
 * 资格判定 —— plan() 与 archive() 共用这一个函数。
 * 预演和执行读同一套规则，执行时再读一次盘，所以「预演说能移」不等于「执行时能移」。
 * 阻塞原因：BAD_ID / NO_RECEIPT / MISSING_SOURCE / ALREADY_ARCHIVED /
 *          RUNNING（有效租约）/ STALE_RUNNING（租约已过期但状态还挂着）。
 */
export function eligibility(root, id, {state = stateOf(root), manifest = readManifest(root), now = Date.now()} = {}) {
  if (!JOB_ID.test(id)) return {ok: false, reason: 'BAD_ID'};
  const src = jobDir(root, id), dst = path.join(archiveJobs(root), id);
  const hasSrc = fs.existsSync(src), hasDst = fs.existsSync(dst);
  if (hasDst && !hasSrc) return {ok: false, reason: 'ALREADY_ARCHIVED'};
  if (!hasSrc) return {ok: false, reason: 'MISSING_SOURCE'};

  const status = readJson(path.join(src, 'status.json'), null);
  const receipted = !!state.receipts?.[id];
  // 租约先于收据：一个正在跑的作业，收据随时会写出来，报 NO_RECEIPT 会
  // 让人以为「等一等就能归档」。先把「有人在跑」这条最强的拒绝理由说清楚。
  if (status?.state === 'RUNNING') {
    const leaseUntil = status.nextAt ?? 0;
    if (leaseUntil > now) return {ok: false, reason: 'RUNNING', leaseUntil};
    // 租约过期还挂着 RUNNING，但收据已经写了 —— 进程死在 commit 之后、写 DONE 之前。
    // 这批已经发布（pending() 会按 receipts 过滤掉），队列不会再取它，搬走是安全的。
    if (receipted) return {ok: true, state: 'RUNNING', staleCompleted: true};
    return {ok: false, reason: 'STALE_RUNNING', leaseUntil};
  }
  if (!receipted) return {ok: false, reason: 'NO_RECEIPT'};
  if (status?.state === 'PENDING') return {ok: false, reason: 'PENDING'};
  return {ok: true, state: status?.state ?? null};
}

/** 只读预演：列出哪些作业目录可以归档、各占多少。不移动任何东西。 */
export function plan(root, {minAgeMs = 0, now = Date.now()} = {}) {
  const base = jobsRoot(root);
  if (!fs.existsSync(base)) return [];
  const st = stateOf(root), manifest = readManifest(root);
  return fs.readdirSync(base)
    .filter(id => JOB_ID.test(id))
    .map(id => {
      const dir = path.join(base, id);
      const age = now - fs.statSync(dir).mtimeMs;
      const verdict = eligibility(root, id, {state: st, manifest, now});
      // minAgeMs=0 表示不限制年龄。必须显式判 0 —— mtimeMs 带亚毫秒小数而
      // Date.now() 是整数毫秒，刚建好的目录会算出 -0.7 这种负数，被 `age < 0` 误判成太年轻。
      const blocked = !verdict.ok ? verdict.reason : (minAgeMs > 0 && age < minAgeMs ? 'TOO_YOUNG' : null);
      return {id, state: readJson(path.join(dir, 'status.json'), null)?.state ?? null, bytes: treeBytes(dir), files: walk(dir).length, blocked, eligible: !blocked};
    })
    .sort((a, b) => b.bytes - a.bytes);
}

/**
 * MOVING 的幂等续作。它是「账写了、货还没确认」的唯一中间态，四种盘面各有确定答案：
 *   源在、归档区无 → 账写了没搬。校验源仍等于记录的 digest 后搬过去。
 *   源无、归档区在 → 货到了账没落。校验归档区等于记录的 digest 后补记 ARCHIVED。
 *   两边都无 → LOST；两边都有 → DUPLICATE。这两种只报告，绝不猜。
 * 校验不过就保持 MOVING 等人工 —— 宁可不收敛，也不拿坏货换一个好看的账。
 */
function resumeMove(root, id, m, manifest, state, {now = Date.now()} = {}) {
  const src = jobDir(root, id), dst = path.join(archiveJobs(root), id);
  const hasSrc = fs.existsSync(src), hasDst = fs.existsSync(dst);
  if (hasSrc && !hasDst) {
    // 源还在，这一步仍然是「搬」。中间态不是免检通行证：收据没了就不许搬。
    if (!state.receipts?.[id]) return {ok: false, reason: 'NO_RECEIPT'};
    const actual = treeDigest(src);
    if (m.digest && actual !== m.digest) return {ok: false, reason: 'SOURCE_CHANGED'};
    fs.mkdirSync(path.dirname(dst), {recursive: true});
    fs.renameSync(src, dst);
    manifest.moves[id] = {...m, state: 'ARCHIVED', resumed: 'MOVED', resumedAt: new Date(now).toISOString()};
    saveManifest(root, manifest);
    return {ok: true, id, resumed: 'MOVED'};
  }
  if (!hasSrc && hasDst) {
    // 货已经到了归档区，这一步只是补账 —— 不需要搬的资格，只需要内容对得上。
    const actual = treeDigest(dst);
    if (m.digest && actual !== m.digest) return {ok: false, reason: 'ARCHIVED_DIGEST_MISMATCH'};
    manifest.moves[id] = {...m, state: 'ARCHIVED', resumed: 'COMMITTED', resumedAt: new Date(now).toISOString()};
    saveManifest(root, manifest);
    return {ok: true, id, resumed: 'COMMITTED'};
  }
  if (!hasSrc && !hasDst) return {ok: false, reason: 'LOST'};
  return {ok: false, reason: 'DUPLICATE'};
}

/**
 * 真移。整批在一个同库锁里：先收尾未完成的提交，再逐条判资格、记账、搬。
 * 每条都从盘上重判，所以调用方传进来的「预演结果」不会被当成许可证。
 */
export function archive(root, ids, {now = Date.now(), author = 'runtime'} = {}) {
  return withLibraryLock(root, () => {
    // 一个 PREPARED 计划意味着上一次提交还没落地；先让它落完，收据才可能齐。
    const recovered = recover(root);
    const st = stateOf(root), manifest = readManifest(root);
    const done = [], skipped = [];
    for (const id of ids) {
      const prior = manifest.moves?.[id];
      if (prior?.state === MOVING) {
        const r = resumeMove(root, id, prior, manifest, st, {now});
        if (r.ok) done.push({id, ...r}); else skipped.push({id, reason: r.reason});
        continue;
      }
      const verdict = eligibility(root, id, {state: st, manifest, now});
      if (!verdict.ok) { skipped.push({id, reason: verdict.reason}); continue; }
      const src = jobDir(root, id), dst = path.join(archiveJobs(root), id);
      const rec = {bytes: treeBytes(src), files: walk(src).length, digest: treeDigest(src), at: new Date(now).toISOString(), author};
      manifest.moves[id] = {...rec, state: MOVING};
      saveManifest(root, manifest);              // 先记账
      fs.mkdirSync(path.dirname(dst), {recursive: true});
      fs.renameSync(src, dst);                   // 再搬
      manifest.moves[id] = {...rec, state: 'ARCHIVED'};
      saveManifest(root, manifest);
      done.push({id, ...rec});
    }
    return {done, skipped, recovered: recovered.length};
  });
}

/** 恢复。先验后搬：内容对不上就拒绝，归档区原样留着当证据。 */
export function restore(root, id, {now = Date.now()} = {}) {
  if (!JOB_ID.test(id)) throw Error('bad job id: ' + id);
  return withLibraryLock(root, () => {
    const manifest = readManifest(root);
    const m = manifest.moves?.[id];
    if (!m) throw Error('not archived: ' + id);
    if (m.state === 'RESTORED') throw Error('already restored: ' + id);
    const src = path.join(archiveJobs(root), id), dst = jobDir(root, id);
    if (!fs.existsSync(src)) throw Error('archive payload missing: ' + id);
    if (fs.existsSync(dst)) throw Error('restore target exists: ' + id);
    const actual = treeDigest(src);
    if (m.digest && actual !== m.digest) {
      throw Object.assign(Error('archive payload corrupted: ' + id), {code: 'DIGEST_MISMATCH', expected: m.digest, actual});
    }
    fs.mkdirSync(path.dirname(dst), {recursive: true});
    fs.renameSync(src, dst);
    // rename 不改内容；这一句是断言，不是校验流程的替代。真失败说明盘出了问题。
    const after = treeDigest(dst);
    if (m.digest && after !== m.digest) {
      throw Object.assign(Error('restored bytes differ from record: ' + id), {code: 'DIGEST_MISMATCH', expected: m.digest, actual: after});
    }
    manifest.moves[id] = {...m, state: 'RESTORED', restoredAt: new Date(now).toISOString()};
    saveManifest(root, manifest);
    return {id, digest: after, restoredAt: manifest.moves[id].restoredAt};
  });
}

/** 账与盘对账。默认深查归档区的内容哈希；不改任何东西。 */
export function verify(root, {deep = true} = {}) {
  const manifest = readManifest(root);
  const issues = [];
  for (const [id, m] of Object.entries(manifest.moves)) {
    const src = jobDir(root, id), dst = path.join(archiveJobs(root), id);
    const hasSrc = fs.existsSync(src), hasDst = fs.existsSync(dst);
    if (m.state === MOVING) {
      if (hasSrc && !hasDst) issues.push({id, code: 'MANIFEST_ONLY', reason: '记录已写、目录未动；源完整，可重新执行'});
      else if (!hasSrc && hasDst) issues.push({id, code: 'MOVED_NOT_COMMITTED', reason: '目录已到归档区，账仍写 MOVING；可用 repair 补记'});
      else if (!hasSrc && !hasDst) issues.push({id, code: 'LOST', reason: '源与归档区都没有，需人工确认'});
      else issues.push({id, code: 'DUPLICATE', reason: '源与归档区同时存在'});
      continue;
    }
    if (m.state === 'ARCHIVED') {
      if (!hasDst) {
        // 源在、归档区空：restore 的 rename 完成了，但写 RESTORED 之前崩了。
        // 货没丢，只是账没追上 —— 报可修的码，别报成丢失。
        if (hasSrc) issues.push({id, code: 'RESTORED_NOT_COMMITTED', reason: '目录已回到源位、账仍写 ARCHIVED；可用 repair 补记'});
        else issues.push({id, code: 'ARCHIVE_MISSING', reason: '账写已归档、归档区没有'});
      }
      else if (hasSrc) issues.push({id, code: 'DUPLICATE', reason: '源与归档区同时存在'});
      else if (deep && m.digest) {
        const actual = treeDigest(dst);
        if (actual !== m.digest) issues.push({id, code: 'DIGEST_MISMATCH', reason: '归档内容与记录不符；restore 会拒绝恢复', expected: m.digest, actual});
      }
    } else if (m.state === 'RESTORED') {
      if (!hasSrc) issues.push({id, code: 'RESTORE_MISSING', reason: '账写已恢复、源目录没有'});
      if (hasDst) issues.push({id, code: 'RESTORE_DUPLICATE', reason: '已恢复但归档区仍有副本'});
    }
  }
  return {ok: issues.length === 0, issues};
}

/** 续作所有停在中间态的条目：能确定的补账，不能确定的留在原地报原因。 */
export function repair(root, {now = Date.now()} = {}) {
  return withLibraryLock(root, () => {
    recover(root);
    const manifest = readManifest(root), st = stateOf(root);
    const fixed = [], stuck = [];
    for (const [id, m] of Object.entries(manifest.moves)) {
      if (m.state === MOVING) {
        const r = resumeMove(root, id, m, manifest, st, {now});
        if (r.ok) fixed.push({id, resumed: r.resumed}); else stuck.push({id, reason: r.reason});
        continue;
      }
      // restore 的 rename 已落、写 RESTORED 之前崩了：货在源位，补账即可，不重搬。
      if (m.state === 'ARCHIVED' && fs.existsSync(jobDir(root, id)) && !fs.existsSync(path.join(archiveJobs(root), id))) {
        const actual = treeDigest(jobDir(root, id));
        if (m.digest && actual !== m.digest) { stuck.push({id, reason: 'RESTORE_DIGEST_MISMATCH'}); continue; }
        manifest.moves[id] = {...m, state: 'RESTORED', restoredAt: new Date(now).toISOString(), repaired: 'RESTORE_COMMITTED'};
        saveManifest(root, manifest);
        fixed.push({id, resumed: 'RESTORED'});
      }
    }
    return {fixed, stuck, verify: verify(root)};
  });
}

function cli(argv) {
  const root = process.cwd();
  const [cmd, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[++i] ?? true;
  if (cmd === 'receipts') {
    const list = receipts(root);
    return console.log(JSON.stringify({count: list.length, items: list}, null, 1));
  }
  if (cmd === 'plan') {
    const minAgeMs = opt['min-age-days'] ? Number(opt['min-age-days']) * 86400000 : 0;
    const list = plan(root, {minAgeMs});
    const eligible = list.filter(x => x.eligible);
    return console.log(JSON.stringify({scanned: list.length, eligible: eligible.length, bytes: eligible.reduce((n, x) => n + x.bytes, 0), items: list}, null, 1));
  }
  if (cmd === 'archive') {
    const ids = rest.filter(x => !x.startsWith('--'));
    if (!ids.length) throw Error('archive requires at least one job id');
    return console.log(JSON.stringify(archive(root, ids), null, 1));
  }
  if (cmd === 'restore') {
    if (!rest.length) throw Error('restore requires a job id');
    return console.log(JSON.stringify(restore(root, rest[0]), null, 1));
  }
  if (cmd === 'verify') return console.log(JSON.stringify(verify(root, {deep: !opt.shallow}), null, 1));
  if (cmd === 'repair') return console.log(JSON.stringify(repair(root), null, 1));
  console.log('usage: archive.mjs <receipts|plan|archive|restore|verify|repair> [--min-age-days N] [--shallow] [ids...]');
  process.exitCode = 2;
}

const isMain = !!process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) cli(process.argv.slice(2));

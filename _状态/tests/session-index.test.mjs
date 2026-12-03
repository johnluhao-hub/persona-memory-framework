import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {
  latest, writeIndex, readIndex, readManifest, snapshot, inspectDoc, rejectCodes,
  SOURCE, INDEX, RULINGS, SCHEMA,
} from '../tools/runtime/session-index.mjs';
import {readLastSeen, settleSessionIndex, ingest} from '../tools/film-connect.mjs';
import {touchSessionIndex} from '../tools/runtime/scheduler.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '../tools/runtime/session-index.mjs');

function fixture(lines, {eol = '\n'} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-'));
  const file = path.join(root, SOURCE);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join(eol) + eol, 'utf8');
  return {root, file};
}
/** 精确控制字节：半行、跨字节切割、坏 UTF-8 尾巴都要靠它。 */
function fixtureBytes(chunks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-bytes-'));
  const file = path.join(root, SOURCE);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, Buffer.concat(chunks.map(c => (Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8')))));
  return {root, file};
}
function append(file, lines, {eol = '\n'} = {}) {
  fs.appendFileSync(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join(eol) + eol, 'utf8');
}
const row = (id, {
  eventCount = 10, lastTime = '2026-10-20T00:00:00.000Z', bytes = 100, ingestedAt = lastTime,
  frameFailures = 0, badLines = 0, valid = true, complete = true, p = null,
} = {}) => ({
  id, path: p ?? ('C:/s/' + id + '/session.v4.jsonl.zstd'), bytes, frames: 5,
  frameFailures, badLines, valid, complete,
  mtime: lastTime, eventCount, firstTime: '2026-10-19T00:00:00.000Z', lastTime, ingestedAt,
});
/** 测试里源文件都不存在，别让 SOURCE_GONE 把不相关的断言淹掉。 */
const idx = (root, opts = {}) => latest(root, {checkSource: false, ...opts});
/** 走**真实 CLI**（不是直接改裁定 JSON）：接受命令本身才是被测对象。 */
function cli(root, args) {
  const r = spawnSync(process.execPath, [TOOL, ...args], {cwd: root, encoding: 'utf8', timeout: 60000});
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 失败时留 null，用原文断言 */ }
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, json};
}
const readIndexDoc = root => JSON.parse(fs.readFileSync(path.join(root, INDEX), 'utf8'));

function samePathRows(root) {
  const a = path.join(root, 'a.zstd'), b = path.join(root, 'b.zstd'), c = path.join(root, 'c.zstd');
  let tick = 0;
  return {a, b, c, add: (p, n) => row('same-session', {p, eventCount: n, lastTime: new Date(Date.UTC(2026, 9, 20) + ++tick * 1000).toISOString()})};
}
function stableAdoption(root, p, n) {
  const original = fs.readFileSync(path.join(root, SOURCE));
  writeIndex(root, {checkSource: false});
  const inc = idx(root), full = idx(root, {previous: null});
  assert.deepEqual(inc.sessions, full.sessions);
  assert.equal(inc.sessions[0].adopted.path, p);
  assert.equal(inc.sessions[0].adopted.eventCount, n);
  assert.equal(inc.sessions[0].candidatePath.keptEventCount, n, '诊断保留数必须等于最终受保护投影');
  assert.equal(readLastSeen(root).get('same-session').eventCount, n);
  fs.unlinkSync(path.join(root, INDEX));
  assert.deepEqual(idx(root).sessions, full.sessions, '删索引不能恢复旧裁定快照');
  assert.deepEqual(fs.readFileSync(path.join(root, SOURCE)), original);
}

test('P2-path · an unapproved path cannot roll back growth on the accepted path', () => {
  const {root, file} = fixture([]), {a, b, c, add} = samePathRows(root);
  append(file, [add(a, 100), add(b, 40)]);
  assert.equal(cli(root, ['--accept-path', 'same-session']).status, 0);
  append(file, [add(b, 60), add(c, 200)]);
  stableAdoption(root, b, 60);
  append(file, [add(b, 75), add(a, 300)]);
  stableAdoption(root, b, 75);
});

test('P2-path · path conflict preserves the new shrink epoch and public ingest accepts its valid source', () => {
  const {root, file} = fixture([]), {a, b, c, add} = samePathRows(root);
  append(file, [add(a, 100), add(b, 40)]);
  assert.equal(cli(root, ['--accept-path', 'same-session']).status, 0);
  append(file, [add(b, 3)]);
  assert.equal(cli(root, ['--accept-shrink', 'same-session']).status, 0);
  append(file, [add(b, 12)]); writeIndex(root, {checkSource: false});
  append(file, [add(b, 8), add(a, 200)]);
  stableAdoption(root, b, 12);
  const s = idx(root).sessions[0];
  assert.equal(s.suspect, 'PATH_CONFLICT');
  assert.equal(s.candidateShrink.row.eventCount, 8);
  assert.equal(s.candidatePath.row.path, a);
  fs.writeFileSync(b, zstdCompressSync(Buffer.from(Array.from({length: 12}, (_, i) => JSON.stringify({type: i ? 'synthetic-event' : 'session', seq: i, time: Date.UTC(2026, 9, 20) + i})).join('\n') + '\n')));
  const received = readLastSeen(root).get('same-session'), accepted = ingest({id: 'same-session', path: b, format: 'v4'}, false, received);
  assert.equal(received.eventCount, 12); assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.record.eventCount, 12);
  assert.equal(cli(root, ['--check']).status, 0);
  assert.equal(cli(root, ['--accept-shrink', 'same-session']).status, 0);
  append(file, [add(b, 10), add(c, 500)]);
  stableAdoption(root, b, 10);
});

test('P2-path · explicitly accepting a third path still applies that paths own shrink ruling', () => {
  const {root, file} = fixture([]), {a, b, c, add} = samePathRows(root);
  append(file, [add(a, 100), add(b, 40)]);
  assert.equal(cli(root, ['--accept-path', 'same-session']).status, 0);
  append(file, [add(b, 3)]); assert.equal(cli(root, ['--accept-shrink', 'same-session']).status, 0);
  append(file, [add(b, 12), add(c, 500)]); stableAdoption(root, b, 12);
  assert.equal(cli(root, ['--accept-path', 'same-session']).status, 0);
  assert.equal(idx(root).sessions[0].adopted.path, c);
  append(file, [add(c, 100)]); assert.equal(cli(root, ['--accept-shrink', 'same-session']).status, 0);
  append(file, [add(b, 1000)]); stableAdoption(root, c, 100);
});

test('B-R · accepted shrink protects subsequent growth across incremental and full rebuilds', () => {
  const {root, file} = fixture([
    row('s1', {eventCount: 40}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T01:00:00Z'}),
  ]);
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  append(file, [row('s1', {eventCount: 12, lastTime: '2026-10-20T02:00:00Z'})]);
  writeIndex(root, {checkSource: false});
  append(file, [row('s1', {eventCount: 8, lastTime: '2026-10-20T03:00:00Z'})]);
  const incremental = idx(root), full = idx(root, {previous: null});
  assert.deepEqual(incremental.sessions, full.sessions);
  assert.equal(incremental.sessions[0].adopted.eventCount, 12);
  assert.equal(incremental.sessions[0].candidateShrink.row.eventCount, 8);
  assert.equal(incremental.sessions[0].suspect, 'SHRUNK');
  fs.unlinkSync(path.join(root, INDEX));
  assert.deepEqual(idx(root).sessions, full.sessions, '删除缓存不改变新基线');
});

test('B-R · a second explicit ruling resets the epoch and invalidates an older cached ruling', () => {
  const {root, file} = fixture([row('s1', {eventCount: 40}), row('s1', {eventCount: 3, lastTime: '2026-10-20T01:00:00Z'})]);
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  append(file, [row('s1', {eventCount: 12, lastTime: '2026-10-20T02:00:00Z'}), row('s1', {eventCount: 8, lastTime: '2026-10-20T03:00:00Z'})]);
  writeIndex(root, {checkSource: false});
  const old = readIndexDoc(root);
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  const changed = idx(root, {previous: old});
  assert.equal(changed.cost.resumeWhy, 'RULINGS_CHANGED');
  assert.equal(changed.sessions[0].adopted.eventCount, 8);
  append(file, [row('s1', {eventCount: 10, lastTime: '2026-10-20T04:00:00Z'}), row('s1', {eventCount: 9, lastTime: '2026-10-20T05:00:00Z'})]);
  assert.equal(idx(root).sessions[0].adopted.eventCount, 10, '不能恢复旧时期的40或12');
});

test('B-R · a rewritten acceptance target cannot authorize a different row at the same line', () => {
  const original = row('s1', {eventCount: 40});
  const {root, file} = fixture([original, row('s1', {eventCount: 3, lastTime: '2026-10-20T01:00:00Z'})]);
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  fs.writeFileSync(file, [original, row('s1', {eventCount: 4, lastTime: '2026-10-20T02:00:00Z'})].map(JSON.stringify).join('\n')+'\n');
  const d = idx(root);
  assert.equal(d.sessions[0].adopted.eventCount, 40);
  assert.ok(d.issues.some(i => i.code === 'RULING_TARGET_MISSING'));
});

test('B-R · the new shrink baseline is scoped to its accepted path', () => {
  const a = 'C:/a/session.zstd', b = 'C:/b/session.zstd';
  const {root, file} = fixture([row('s1', {p: a, eventCount: 40}), row('s1', {p: a, eventCount: 3, lastTime: '2026-10-20T01:00:00Z'})]);
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  append(file, [row('s1', {p: a, eventCount: 12, lastTime: '2026-10-20T02:00:00Z'}), row('s1', {p: b, eventCount: 20, lastTime: '2026-10-20T03:00:00Z'})]);
  assert.equal(idx(root).sessions[0].adopted.eventCount, 12);
  assert.equal(cli(root, ['--accept-path', 's1']).status, 0);
  append(file, [row('s1', {p: b, eventCount: 8, lastTime: '2026-10-20T04:00:00Z'})]);
  const d = idx(root);
  assert.equal(d.sessions[0].adopted.path, b);
  assert.equal(d.sessions[0].adopted.eventCount, 20);
  assert.deepEqual(d.sessions, idx(root, {previous: null}).sessions);
});

test('C-R · malformed nested aggregates and projections force a full safe consumer rebuild', () => {
  const corruptions = [
    s => s.agg.best.eventCount = 'broken',
    s => delete s.agg.max.eventCount,
    s => s.agg.rows = '1',
    s => s.agg.byPath = [],
    s => s.agg.maxByPath[s.adopted.path] = 4,
    s => s.agg.paths = [null],
    s => s.agg.seen = {},
    s => s.agg.rejected = 2,
    s => s.agg.best.id = 'other-session',
    s => s.agg.best.line = 100,
    s => s.agg.best.lastTime = 'not-a-time',
    s => delete s.adopted.eventCount,
    s => s.adopted.eventCount = -4,
  ];
  for (const corrupt of corruptions) {
    const {root} = fixture([row('s1', {eventCount: 40})]);
    writeIndex(root, {checkSource: false});
    const d = readIndexDoc(root); corrupt(d.sessions[0]);
    // 摘要单独验之外，坏结构本身也必须被拒绝。
    d.sessionsDigest = createHash('sha256').update(JSON.stringify(d.sessions)).digest('hex');
    fs.writeFileSync(path.join(root, INDEX), JSON.stringify(d));
    assert.equal(inspectDoc(d).ok, false);
    const seen = readLastSeen(root);
    assert.equal(seen.via, 'recomputed');
    assert.equal(seen.get('s1').eventCount, 40);
    assert.equal(seen.data.cost.incremental, false);
  }
});

test('C-R · a well-typed partial cache edit fails its internal digest', () => {
  const {root} = fixture([row('s1', {eventCount: 40})]);
  writeIndex(root, {checkSource: false});
  const d = readIndexDoc(root); d.sessions[0].agg.max.eventCount = 41;
  fs.writeFileSync(path.join(root, INDEX), JSON.stringify(d));
  assert.equal(inspectDoc(d).why, 'SESSIONS_DIGEST_MISMATCH');
  assert.equal(readLastSeen(root).get('s1').eventCount, 40);
});

// ── 基础投影 ────────────────────────────────────────────────────────────
test('one row per session, newest adopted, duplicates counted not merged', () => {
  const {root} = fixture([
    row('s1', {eventCount: 10}),
    row('s1', {eventCount: 10}),
    row('s1', {eventCount: 20, lastTime: '2026-10-20T06:00:00.000Z'}),
    row('s2', {eventCount: 5}),
  ]);
  const d = idx(root);
  assert.equal(d.sessions.length, 2);
  assert.equal(d.source.rows, 4);
  const s1 = d.sessions.find(s => s.id === 's1');
  assert.equal(s1.adopted.eventCount, 20);
  assert.equal(s1.rows, 3);
  assert.equal(s1.distinct, 2);
  assert.equal(s1.duplicates, 1);
  assert.equal(d.issues.length, 0);
});

test('same lastTime falls back to the larger eventCount', () => {
  const {root} = fixture([row('s1', {eventCount: 8}), row('s1', {eventCount: 12})]);
  assert.equal(idx(root).sessions[0].adopted.eventCount, 12);
});

// 这一条是本轮的核心行为变化：上一版把「更晚但更差」的那行当成投影。
test('a newer row with fewer events keeps the older valid projection and reports SHRUNK', () => {
  const {root} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T05:00:00.000Z'}),
  ]);
  const d = idx(root);
  const s1 = d.sessions[0];
  assert.equal(s1.adopted.eventCount, 40, '保留已知有效投影，不拿缩小行顶上去');
  assert.equal(s1.adoptedFrom, 'previous-valid');
  assert.equal(s1.suspect, 'SHRUNK');
  assert.equal(s1.candidateShrink.row.eventCount, 3, '被挡住的那个候选要能拿得出来');
  const issue = d.issues.find(i => i.code === 'EVENT_COUNT_SHRUNK');
  assert.equal(issue.kept, 40);
  assert.equal(issue.newer, 3);
});

// 新坏记录（解压失败 / 坏行）不参与选优，也绝不覆盖旧的有效结果。
test('a newer but rejected row never becomes the projection', () => {
  const {root} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 60, lastTime: '2026-10-20T09:00:00.000Z', frameFailures: 2}),
    row('s1', {eventCount: 70, lastTime: '2026-10-20T10:00:00.000Z', badLines: 3}),
    row('s1', {eventCount: 80, lastTime: '2026-10-20T11:00:00.000Z', valid: false}),
  ]);
  const d = idx(root);
  const s1 = d.sessions[0];
  assert.equal(s1.adopted.eventCount, 40, '坏行的事件数再大也不算数');
  assert.equal(s1.rejected, 3);
  assert.deepEqual([...s1.rejectedCodes].sort(), ['BAD_LINES', 'FRAME_FAILURES', 'INVALID']);
  assert.equal(d.issues.filter(i => i.code === 'SOURCE_MISSING').length, 0);
});

test('a session with only rejected rows has no projection and says so', () => {
  const {root} = fixture([row('s1', {frameFailures: 1}), row('s1', {badLines: 1})]);
  const d = idx(root);
  assert.equal(d.sessions[0].adopted, null);
  assert.equal(d.sessions[0].suspect, 'NO_VALID_ROW');
  assert.ok(d.issues.some(i => i.code === 'NO_VALID_ROW'));
});

test('bad lines and a missing manifest are reported, not thrown', () => {
  const {root} = fixture([row('s1'), '{not json', '']);
  const d = idx(root);
  assert.equal(d.sessions.length, 1);
  assert.equal(d.issues[0].code, 'BAD_LINE');
  assert.equal(d.source.badLines, 1);
  assert.equal(d.source.rows, 3, '物理行数：一条好行、一条坏行、一条空行（空行不算内容，但算行）');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-empty-'));
  const m = idx(empty);
  assert.equal(m.sessions.length, 0);
  assert.equal(m.issues[0].code, 'SOURCE_MISSING');
});

test('a vanished source file keeps the projection and reports SOURCE_GONE', () => {
  const {root} = fixture([row('s1', {p: 'C:/definitely/not/here/session.v4.jsonl.zstd'})]);
  const d = latest(root);           // checkSource 打开
  assert.equal(d.sessions[0].adopted.eventCount, 10, '投影记的是历史事实，文件没了不等于没发生');
  assert.equal(d.sessions[0].sourcePresent, false);
  assert.ok(d.issues.some(i => i.code === 'SOURCE_GONE'));
});

test('writeIndex leaves the manifest byte-identical and records a prefix', () => {
  const {root, file} = fixture([row('s1'), row('s1', {eventCount: 11, lastTime: '2026-10-20T02:00:00.000Z'})]);
  const before = fs.readFileSync(file);
  const out = writeIndex(root, {checkSource: false});
  assert.equal(out.sessions, 1);
  const written = readIndexDoc(root);
  assert.equal(written.schema, SCHEMA);
  assert.equal(written.sessions[0].adopted.eventCount, 11);
  assert.equal(written.source.prefix.bytes, fs.statSync(file).size);
  assert.equal(written.source.prefix.rows, 2);
  assert.deepEqual(fs.readFileSync(file), before, 'source manifest must not change');
  assert.equal(readManifest(root).rows.length, 2);
});

// ── R4-A · 增量与全量必须等价 ──────────────────────────────────────────
// A1：旧版在 projectSession 的无投影分支漏了 agg，下一次 resumeState 跳过整个会话，
// 「只有坏行」的会话从增量结果里消失 —— 看起来像没有问题。
test('A1 · a session with only rejected rows survives the next incremental round', () => {
  const {root} = fixture([row('good'), row('all-bad', {frameFailures: 1})]);
  writeIndex(root, {checkSource: false});
  const inc = idx(root);
  assert.equal(inc.cost.incremental, true);
  assert.deepEqual(inc.sessions.map(s => s.id).sort(), ['all-bad', 'good'], '坏会话不能从派生状态里消失');
  const bad = inc.sessions.find(s => s.id === 'all-bad');
  assert.equal(bad.adopted, null);
  assert.equal(bad.suspect, 'NO_VALID_ROW');
  assert.ok(inc.issues.some(i => i.code === 'NO_VALID_ROW'), '不可用诊断也要一起恢复');
  assert.deepEqual(inc.sessions, idx(root, {previous: null}).sessions);
  assert.equal(inc.issues.length, idx(root, {previous: null}).issues.length);
});

// A2：旧版把前缀推到文件末尾，末尾那条半截 JSON 被算进已验证范围；
// 补完后半段之后，增量从那半行之后开始，那半行被永久跳过。
test('A2 · a half line completed later is picked up by the next incremental round', () => {
  const good = JSON.stringify(row('good')) + '\n';
  const target = JSON.stringify(row('completed-later', {eventCount: 5}));
  const all = Buffer.from(good + target, 'utf8');
  const cut = Buffer.byteLength(good) + 20;              // 停在半行中间
  const {root, file} = fixtureBytes([all.subarray(0, cut)]);

  const first = writeIndex(root, {checkSource: false});
  const doc1 = readIndexDoc(root);
  assert.equal(doc1.source.prefix.bytes, Buffer.byteLength(good), '前缀只能停在行尾');
  assert.ok(doc1.source.partial, '半行要报出来，不能算坏行');
  assert.equal(first.rows, 1, '半行不算行');

  // 没有新字节时再写一次：结论稳定，不能把半行吞进前缀。
  writeIndex(root, {checkSource: false});
  const doc2 = readIndexDoc(root);
  assert.equal(doc2.source.prefix.bytes, Buffer.byteLength(good));
  assert.ok(doc2.source.partial);

  // 补完后半段并加换行。
  fs.appendFileSync(file, Buffer.concat([all.subarray(cut), Buffer.from('\n')]));
  const inc = idx(root);
  assert.ok(inc.sessions.some(s => s.id === 'completed-later'), '补完的半行必须被解析');
  assert.equal(inc.source.partial, null);
  assert.equal(inc.source.rows, 2);
  assert.deepEqual(inc.sessions, idx(root, {previous: null}).sessions);
});

// A2 的另半条：好行 / 坏行 / 半行混在一起，行号与计数在增量与全量之间必须一致。
test('A2 · good, bad and half lines keep identical line numbers in both modes', () => {
  const l1 = JSON.stringify(row('s1')) + '\n';
  const l2 = '{broken\n';
  const l3 = JSON.stringify(row('s2'));
  const {root, file} = fixtureBytes([l1, l2, l3]);
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  assert.equal(doc.source.prefix.bytes, Buffer.byteLength(l1 + l2), '坏行是完整行，照样进前缀');
  assert.equal(doc.source.rows, 2);
  assert.equal(doc.source.badLines, 1);
  assert.ok(doc.source.partial);

  const inc = idx(root);
  const full = idx(root, {previous: null});
  assert.deepEqual(inc.sessions, full.sessions);
  assert.equal(inc.source.rows, full.source.rows);
  assert.equal(inc.source.badLines, full.source.badLines);
  assert.deepEqual(inc.source.partial, full.source.partial);
  const badInc = inc.issues.find(i => i.code === 'BAD_LINE');
  const badFull = full.issues.find(i => i.code === 'BAD_LINE');
  assert.equal(badInc.line, badFull.line, '坏行行号要能重建一致');

  // 追加一条新行：行号从 4 起算，不能被半行搅乱。
  fs.appendFileSync(file, Buffer.from(''));
  const {root: r2, file: f2} = fixtureBytes([l1, l2, l3 + '\n']);
  writeIndex(r2, {checkSource: false});
  append(f2, [row('s3')]);
  const inc2 = idx(r2);
  assert.equal(inc2.sessions.find(s => s.id === 's3').adopted.line, 4);
});

test('A2 · a half line cut inside a multi-byte character is decoded once completed', () => {
  const good = JSON.stringify(row('good')) + '\n';
  const target = JSON.stringify(row('会话-中文', {eventCount: 3}));
  const tbuf = Buffer.from(target, 'utf8');
  const cut = tbuf.indexOf(Buffer.from('中', 'utf8')) + 1;   // 切在三字节字符中间
  const {root, file} = fixtureBytes([good, tbuf.subarray(0, cut)]);
  writeIndex(root, {checkSource: false});
  assert.ok(readIndexDoc(root).source.partial);
  fs.appendFileSync(file, Buffer.concat([tbuf.subarray(cut), Buffer.from('\n')]));
  const inc = idx(root);
  assert.ok(inc.sessions.some(s => s.id === '会话-中文'), '跨字节的半行补全后要能解析');
  assert.deepEqual(inc.sessions, idx(root, {previous: null}).sessions);
});

test('A2 · CRLF manifests keep the same rows and line numbers', () => {
  const {root, file} = fixture([row('s1'), row('s2')], {eol: '\r\n'});
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  assert.equal(doc.source.prefix.bytes, fs.statSync(file).size);
  assert.equal(doc.source.rows, 2);
  append(file, [row('s3')], {eol: '\r\n'});
  const inc = idx(root);
  const full = idx(root, {previous: null});
  assert.equal(inc.sessions.length, 3);
  assert.equal(inc.sessions.find(s => s.id === 's3').adopted.line, 3);
  assert.deepEqual(inc.sessions, full.sessions);
});

test('A2 · repeated empty tails are stable and do not shift line numbers', () => {
  const {root, file} = fixture([row('s1')]);
  writeIndex(root, {checkSource: false});
  fs.appendFileSync(file, '\n\n\n');
  const a = idx(root);
  writeIndex(root, {checkSource: false});
  const b = idx(root);
  assert.deepEqual(b.sessions, a.sessions);
  assert.equal(b.cost.rowsParsed, 0);
  append(file, [row('s2')]);
  assert.equal(idx(root).sessions.find(s => s.id === 's2').adopted.line, 5);
});

test('A2 · a rewritten manifest invalidates the prefix and falls back to a full rebuild', () => {
  const {root, file} = fixture([row('s1'), row('s2')]);
  writeIndex(root, {checkSource: false});
  fs.writeFileSync(file, [row('s9'), row('s2')].map(r => JSON.stringify(r)).join('\n') + '\n');
  const d = idx(root);
  assert.equal(d.cost.incremental, false);
  assert.equal(d.cost.resumeWhy, 'PREFIX_MISMATCH');
  assert.equal(d.sessions.length, 2);
  assert.ok(d.sessions.some(s => s.id === 's9'));
});

test('A2 · a prefix that does not end on a line boundary is refused, not repaired in place', () => {
  const {root, file} = fixture([row('s1'), row('s2')]);
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  doc.source.prefix.bytes = doc.source.prefix.bytes - 5;    // 手改到半行上
  fs.writeFileSync(path.join(root, INDEX), JSON.stringify(doc));
  const d = idx(root);
  assert.equal(d.cost.incremental, false);
  assert.equal(d.cost.resumeWhy, 'PREFIX_UNALIGNED');
  assert.equal(d.sessions.length, 2);
});

test('A · deleting the index and rebuilding gives the same sessions', () => {
  const {root} = fixture([row('s1'), row('s1', {eventCount: 30}), row('s2')]);
  writeIndex(root, {checkSource: false});
  const first = readIndexDoc(root).sessions;
  fs.rmSync(path.join(root, INDEX));
  writeIndex(root, {checkSource: false});
  assert.deepEqual(readIndexDoc(root).sessions, first, '索引是派生数据：删了重建，结果不能变');
});

test('A · --check compares sessions, issues, bad lines and the pending half line', () => {
  const {root, file} = fixture([row('s1'), row('s2')]);
  writeIndex(root, {checkSource: false});
  append(file, [row('s3')]);
  const ok = cli(root, ['--check']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.same, true);
  assert.equal(ok.json.rows.incremental, 3);
  assert.equal(ok.json.rows.full, 3);

  // 半行状态也要两边一致，不能只比一组全好样本。
  const half = fixtureBytes([Buffer.from(JSON.stringify(row('s1')) + '\n'), Buffer.from('{"id":"x"')]);
  const halfOut = cli(half.root, ['--check']);
  assert.equal(halfOut.status, 0, halfOut.stdout + halfOut.stderr);
  assert.equal(halfOut.json.same, true);
  assert.ok(halfOut.json.partial.incremental);
  assert.deepEqual(halfOut.json.partial.incremental, halfOut.json.partial.full);
});

// ── R4-B · 裁定必须作用在候选上 ────────────────────────────────────────
// 旧版从 adopted 取候选，而 adopted 正是保护逻辑留下的旧证据 —— 于是 accept 写进去的是旧值。
test('B1 · --accept-shrink accepts the candidate and the projection really changes', () => {
  const {root} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T05:00:00.000Z'}),
  ]);
  writeIndex(root, {checkSource: false});
  const out = cli(root, ['--accept-shrink', 's1', '--by', 'test-cli']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.json.accepted.acceptShrink.row.eventCount, 3, '裁定记的是候选，不是被保持的旧投影');
  assert.equal(out.json.verified.adoptedEventCount, 3);
  assert.equal(out.json.verified.suspect, null);
  assert.deepEqual(out.json.verified.issues.filter(c => c === 'EVENT_COUNT_SHRUNK'), []);

  const doc = readIndexDoc(root);
  assert.equal(doc.sessions[0].adopted.eventCount, 3);
  assert.equal(doc.issues.filter(i => i.code === 'EVENT_COUNT_SHRUNK').length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, RULINGS), 'utf8')).schema, 2);

  // 接受之后，历史最大值不再回来顶这个会话；增量与全量仍然一致。
  assert.equal(idx(root).sessions[0].adopted.eventCount, 3);
  assert.deepEqual(idx(root).sessions, idx(root, {previous: null}).sessions);
});

// 接受是「承认更小的数成为新基线」，不是「这次放行、下次还跟历史最大值比」。
test('B1 · accepting a shrink moves the baseline; a later shrink is reported again', () => {
  const {root, file} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T05:00:00.000Z'}),
  ]);
  writeIndex(root, {checkSource: false});
  assert.equal(cli(root, ['--accept-shrink', 's1']).status, 0);
  append(file, [row('s1', {eventCount: 2, lastTime: '2026-10-20T09:00:00.000Z'})]);
  const d = idx(root);
  assert.ok(d.issues.some(i => i.code === 'EVENT_COUNT_SHRUNK'), '新变化不能被旧裁定永久豁免');
  assert.equal(d.sessions[0].adopted.eventCount, 3, '仍站在上次接受的基线上');
  assert.equal(d.sessions[0].candidateShrink.row.eventCount, 2);
});

test('B2 · --accept-path accepts the new path and the projection really changes', () => {
  const {root} = fixture([
    row('s1', {eventCount: 10, lastTime: '2026-10-20T01:00:00.000Z', p: 'C:/a/x.zstd'}),
    row('s1', {eventCount: 12, lastTime: '2026-10-20T02:00:00.000Z', p: 'C:/b/x.zstd'}),
  ]);
  writeIndex(root, {checkSource: false});
  const before = idx(root).sessions[0];
  assert.equal(before.adopted.path, 'C:/a/x.zstd', '晚出现的新路径不自动可信');
  assert.equal(before.suspect, 'PATH_CONFLICT');

  const out = cli(root, ['--accept-path', 's1', '--by', 'test-cli']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.json.accepted.acceptPath.row.path, 'C:/b/x.zstd');
  assert.equal(out.json.verified.adoptedPath, 'C:/b/x.zstd');
  assert.equal(out.json.verified.suspect, null);
  assert.equal(idx(root).sessions[0].adopted.path, 'C:/b/x.zstd');
});

test('B2 · a third path is not covered by the old path ruling', () => {
  const {root, file} = fixture([
    row('s1', {eventCount: 10, lastTime: '2026-10-20T01:00:00.000Z', p: 'C:/a/x.zstd'}),
    row('s1', {eventCount: 12, lastTime: '2026-10-20T02:00:00.000Z', p: 'C:/b/x.zstd'}),
  ]);
  writeIndex(root, {checkSource: false});
  assert.equal(cli(root, ['--accept-path', 's1']).status, 0);
  assert.equal(idx(root).sessions[0].adopted.path, 'C:/b/x.zstd');
  append(file, [row('s1', {eventCount: 13, lastTime: '2026-10-20T03:00:00.000Z', p: 'C:/c/x.zstd'})]);
  const d = idx(root);
  assert.ok(d.issues.some(i => i.code === 'PATH_CONFLICT'), '第三条路径要重新报');
  assert.equal(d.sessions[0].adopted.path, 'C:/b/x.zstd', '站在上次接受的那条路径上');
  assert.equal(d.sessions[0].candidatePath.row.path, 'C:/c/x.zstd');
});

test('B · a command without a candidate fails loudly instead of writing an empty ruling', () => {
  const {root} = fixture([row('s1')]);
  writeIndex(root, {checkSource: false});
  const out = cli(root, ['--accept-shrink', 's1']);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /没有被挡住的/);
  assert.equal(fs.existsSync(path.join(root, RULINGS)), false, '不许写一份空裁定');
});

test('B · a legacy (schema 1) ruling is reported and not interpreted', () => {
  const {root} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T05:00:00.000Z'}),
  ]);
  fs.mkdirSync(path.join(root, '_状态/运行时'), {recursive: true});
  fs.writeFileSync(path.join(root, RULINGS), JSON.stringify({
    schema: 1,
    byId: {s1: {acceptEventCount: 40, acceptLastTime: '2026-10-20T01:00:00.000Z'}},
  }));
  const d = idx(root);
  assert.ok(d.issues.some(i => i.code === 'RULINGS_FORMAT_OUTDATED'));
  assert.equal(d.sessions[0].adopted.eventCount, 40, '旧裁定语义是错的，不假装认它');
  assert.ok(d.issues.some(i => i.code === 'EVENT_COUNT_SHRUNK'));
});

test('an unreadable rulings file is reported, not silently treated as no rulings', () => {
  const {root} = fixture([row('s1')]);
  fs.mkdirSync(path.join(root, '_状态/运行时'), {recursive: true});
  fs.writeFileSync(path.join(root, RULINGS), '{broken');
  assert.ok(idx(root).issues.some(i => i.code === 'RULINGS_UNREADABLE'));
});

// ── R4-C · 缓存不可用时的读取必须等价 ─────────────────────────────────
// 旧版回退只滤 valid===false 然后后写覆盖：删掉派生缓存就改变了证据采用结论。
test('C · without an index, the reading path still rejects bad frames and shrinks', () => {
  const {root} = fixture([
    row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'}),
    row('s1', {eventCount: 3, lastTime: '2026-10-20T05:00:00.000Z'}),
    row('s1', {eventCount: 80, lastTime: '2026-10-20T09:00:00.000Z', frameFailures: 2}),
    row('all-bad', {frameFailures: 1}),
  ]);
  const noIndex = readLastSeen(root);
  assert.equal(noIndex.via, 'recomputed');
  assert.equal(noIndex.get('s1').eventCount, 40, '坏帧的 80 条不能被当成最新');
  assert.equal(noIndex.has('all-bad'), false, '没有可用投影的会话不进 lastSeen');

  writeIndex(root, {checkSource: false});
  const viaIndex = readLastSeen(root);
  assert.equal(viaIndex.via, 'index');
  assert.deepEqual([...viaIndex.keys()], [...noIndex.keys()], '两条路的采用结论必须一致');
  assert.equal(viaIndex.get('s1').eventCount, noIndex.get('s1').eventCount);
});

test('C · a corrupted index falls back instead of throwing', () => {
  const {root} = fixture([row('s1', {eventCount: 40, lastTime: '2026-10-20T01:00:00.000Z'})]);
  writeIndex(root, {checkSource: false});
  fs.writeFileSync(path.join(root, INDEX), '{broken');
  assert.equal(readIndex(root), null);
  const seen = readLastSeen(root);
  assert.equal(seen.via, 'recomputed');
  assert.equal(seen.get('s1').eventCount, 40);
});

// 前缀吻合只能证明源前缀没被改过，不能证明缓存结构完好。
test('C · a parsable index with null sessions is refused at the structure check', () => {
  const {root} = fixture([row('s1', {eventCount: 40})]);
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  doc.sessions = null;
  fs.writeFileSync(path.join(root, INDEX), JSON.stringify(doc));
  assert.equal(readIndex(root), null, '结构坏了就不许返回');
  const seen = readLastSeen(root);
  assert.equal(seen.via, 'recomputed');
  assert.equal(seen.get('s1').eventCount, 40, '不许把坏缓存当有效输入');
});

test('C · an index whose session has no aggregation is refused, not silently skipped', () => {
  const {root} = fixture([row('s1', {eventCount: 40}), row('all-bad', {frameFailures: 1})]);
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  doc.sessions = doc.sessions.map(s => (s.id === 'all-bad' ? {id: s.id, adopted: null} : s));
  fs.writeFileSync(path.join(root, INDEX), JSON.stringify(doc));
  const v = inspectDoc(JSON.parse(fs.readFileSync(path.join(root, INDEX), 'utf8')));
  assert.equal(v.ok, false);
  assert.equal(v.why, 'AGG_MISSING');
  assert.equal(readIndex(root), null);
  const seen = readLastSeen(root);
  assert.equal(seen.via, 'recomputed');
  assert.equal(seen.size, 1, '坏会话仍然没有可用投影');
});

test('C · an index whose adopted projection is malformed is refused', () => {
  const {root} = fixture([row('s1', {eventCount: 40})]);
  writeIndex(root, {checkSource: false});
  const doc = readIndexDoc(root);
  doc.sessions[0].adopted = 'C:/looks/like/a/path';
  fs.writeFileSync(path.join(root, INDEX), JSON.stringify(doc));
  const v = inspectDoc(JSON.parse(fs.readFileSync(path.join(root, INDEX), 'utf8')));
  assert.equal(v.ok, false);
  assert.equal(v.why, 'ADOPTED_MALFORMED');
  assert.equal(readIndex(root), null);
  assert.equal(readLastSeen(root).get('s1').eventCount, 40, '坏形状不许当成 lastSeen');
});

test('C · a prefix mismatch falls back and reports why', () => {
  const {root, file} = fixture([row('s1')]);
  writeIndex(root, {checkSource: false});
  fs.writeFileSync(file, [row('s2', {eventCount: 99})].map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(readIndex(root), null, '前缀摘要对不上 → 索引不可用');
  const seen = readLastSeen(root);
  assert.equal(seen.via, 'recomputed');
  assert.equal(seen.resumeWhy, 'PREFIX_MISMATCH');
  assert.ok(seen.get('s2'));
});

test('C · degraded reasons are visible to the consumer', () => {
  const {root} = fixture([row('s1'), '{broken', row('all-bad', {frameFailures: 1})]);
  writeIndex(root, {checkSource: false});
  const seen = readLastSeen(root);
  assert.ok(seen.issueCodes.includes('BAD_LINE'));
  assert.ok(seen.issueCodes.includes('NO_VALID_ROW'));
  assert.equal(seen.badLines, 1);
});

// ── R4-D · 实际后台追平 ───────────────────────────────────────────────
test('D · the derived index is caught up on the scheduler path and unchanged manifests are skipped', () => {
  const {root, file} = fixture([row('s1')]);
  const first = touchSessionIndex(root);
  assert.equal(first.written, true);
  assert.equal(first.rows, 1);
  const second = touchSessionIndex(root);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'UNCHANGED', '同一份清单不要重复重算');
  append(file, [row('s2')]);
  const third = touchSessionIndex(root);
  assert.equal(third.written, true);
  assert.equal(third.rows, 2);
  assert.ok(readIndexDoc(root).sessions.some(s => s.id === 's2'), '真实后台写完就要追平');
});

test('D · a lagging index is merged on read and settled afterwards', () => {
  const {root, file} = fixture([row('s1')]);
  writeIndex(root, {checkSource: false});
  append(file, [row('s2', {eventCount: 7, lastTime: '2026-10-20T09:00:00.000Z'})]);
  const lagged = readLastSeen(root);
  assert.equal(lagged.via, 'index');
  assert.ok(lagged.lagBytes > 0, '落后多少要说出来');
  assert.ok(lagged.get('s2'), '落后时也要把已验证的新尾合并进来');
  const settled = settleSessionIndex(root);
  assert.equal(settled.written, true);
  assert.equal(readLastSeen(root).lagBytes, 0, '消费一次之后索引应已追平');
  assert.equal(touchSessionIndex(root).written, true, '本进程第一次碰这份清单：算一次');
  assert.equal(touchSessionIndex(root).skipped, true, '同一份清单第二次才跳过');
});

test('D · a failed derived write is reported and does not change the reading result', () => {
  const {root} = fixture([row('s1')]);
  const saved = path.join(root, INDEX);
  fs.mkdirSync(path.dirname(saved), {recursive: true});
  fs.mkdirSync(saved, {recursive: true});            // 让 rename 目标是个目录，写必失败
  const out = settleSessionIndex(root);
  assert.equal(out.written, false);
  assert.ok(out.error);
  assert.equal(readLastSeen(root).get('s1').eventCount, 10, '派生写失败不影响读取结论');
});

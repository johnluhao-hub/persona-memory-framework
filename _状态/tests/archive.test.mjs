import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {plan, archive, restore, verify, receipt, receipts, repair, eligibility} from '../tools/runtime/archive.mjs';

const ID_A = 'ev-' + 'a'.repeat(64);
const ID_B = 'ev-' + 'b'.repeat(64);

function fixture({withReceipt = true, state = 'DONE', id = ID_A, nextAt = 0, range = false} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-test-'));
  const rt = path.join(root, '_状态/运行时');
  const dir = path.join(rt, 'jobs', id);
  fs.mkdirSync(path.join(dir, 'attempts', 'tok'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify({id, sessionId: 's1', fromSeq: 1, throughSeq: 4, prefixHash: 'p', capturedAt: '2026-10-20T00:00:00Z'}));
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({state, attempts: 1, nextAt}));
  fs.writeFileSync(path.join(dir, 'accepted.json'), JSON.stringify({evidenceHash: 'e', draftHash: 'd', draft: {events: [{}, {}], relation: {delta: 0}}}));
  fs.writeFileSync(path.join(dir, 'attempts', 'tok', 'generation-input.json'), 'x'.repeat(2000));
  fs.mkdirSync(rt, {recursive: true});
  const base = {review: '范围内无真人新消息', relation: '无真人新证据', at: '2026-10-20T00:00:00.000Z', author: 'tester', draftHash: 'd'};
  // range=true 模拟新收据：范围字段自己记着，不靠作业目录。
  const scoped = range ? {...base, sessionId: 's1', fromSeq: 1, throughSeq: 4, prefixHash: 'p', evidenceHash: 'e', events: 2, relationDelta: 0} : base;
  const receiptsMap = withReceipt ? {[id]: scoped} : {};
  fs.writeFileSync(path.join(rt, 'state.json'), JSON.stringify({receipts: receiptsMap}));
  return {root, id, dir};
}

test('plan is read-only and reports what could be reclaimed', () => {
  const {root, id, dir} = fixture();
  const items = plan(root);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, id);
  assert.equal(items[0].eligible, true);
  assert.ok(items[0].bytes > 2000);
  assert.ok(items[0].files >= 4);
  assert.equal(fs.existsSync(dir), true, 'plan must not move anything');
});

test('plan refuses unreceipted and running jobs', () => {
  const noReceipt = fixture({withReceipt: false});
  assert.equal(plan(noReceipt.root)[0].blocked, 'NO_RECEIPT');
  // 有效租约和过期租约都拒，但理由必须分开：一个是有人在跑，一个是崩溃残留。
  const running = fixture({state: 'RUNNING', nextAt: Date.now() + 180000});
  assert.equal(plan(running.root)[0].blocked, 'RUNNING');
  // 没收据的过期 RUNNING 才是崩溃残留；有收据的那种已在别处单测「可归档」。
  const stale = fixture({state: 'RUNNING', nextAt: 0, withReceipt: false});
  assert.equal(plan(stale.root)[0].blocked, 'STALE_RUNNING');
  const young = fixture({state: 'DONE'});
  assert.equal(plan(young.root, {minAgeMs: 86400000 * 365})[0].blocked, 'TOO_YOUNG');
});

test('archive moves the directory, keeps the receipt, and verifies clean', () => {
  const {root, id, dir} = fixture();
  const out = archive(root, [id]);
  assert.equal(out.done.length, 1);
  assert.deepEqual(out.skipped, []);
  assert.equal(fs.existsSync(dir), false);
  const archived = path.join(root, '_状态/运行时/archive/jobs', id);
  assert.equal(fs.existsSync(path.join(archived, 'accepted.json')), true);
  assert.deepEqual(verify(root), {ok: true, issues: []});

  // 收据不依赖作业目录：目录不在了，仍能回答「做过没有、结果是什么」。
  const r = receipt(root, id);
  assert.equal(r.archived, true);
  assert.equal(r.at, '2026-10-20T00:00:00.000Z');
  assert.equal(r.author, 'tester');
  assert.equal(r.draftHash, 'd');
  assert.equal(receipts(root).length, 1);
});

test('restore puts the exact bytes back', async () => {
  const {root, id, dir} = fixture();
  const before = fs.readFileSync(path.join(dir, 'attempts', 'tok', 'generation-input.json'), 'utf8');
  archive(root, [id]);
  const back = restore(root, id);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(fs.readFileSync(path.join(dir, 'attempts', 'tok', 'generation-input.json'), 'utf8'), before);
  assert.ok(back.digest);
  assert.deepEqual(verify(root), {ok: true, issues: []});
});

test('archive skips bad ids, missing receipts and double moves without throwing', () => {
  const {root, id} = fixture();
  const out = archive(root, ['not-a-job', id, id]);
  assert.equal(out.done.length, 1);
  assert.deepEqual(out.skipped.map(s => s.reason).sort(), ['ALREADY_ARCHIVED', 'BAD_ID']);
  // 第二次对同一条：源已不在、货已在归档区，报 ALREADY_ARCHIVED，而不是把归档区覆盖掉。
  const again = archive(root, [id]);
  assert.equal(again.done.length, 0);
  assert.deepEqual(verify(root), {ok: true, issues: []});
});

test('a move interrupted between manifest and rename is reported, source intact', () => {
  const {root, id, dir} = fixture();
  const manifestFile = path.join(root, '_状态/运行时/archive/manifest.json');
  fs.mkdirSync(path.dirname(manifestFile), {recursive: true});
  fs.writeFileSync(manifestFile, JSON.stringify({schema: 1, moves: {[id]: {bytes: 1, files: 1, digest: 'x', at: '2026-10-20T00:00:00.000Z', author: 'tester', state: 'MOVING'}}}));
  const v = verify(root);
  assert.equal(v.ok, false);
  assert.equal(v.issues[0].code, 'MANIFEST_ONLY');
  assert.equal(fs.existsSync(dir), true);
});

test('unreceipted job cannot be archived even if asked directly', () => {
  const {root, id, dir} = fixture({withReceipt: false});
  const out = archive(root, [id]);
  assert.equal(out.done.length, 0);
  assert.equal(out.skipped[0].reason, 'NO_RECEIPT');
  assert.equal(fs.existsSync(dir), true);
});

// —— 以下是 T-0006 独立验收点名的反例，修复后必须一直绿着 ——

test('execution re-reads the job instead of trusting the preview', () => {
  const {root, id, dir} = fixture();
  assert.equal(plan(root)[0].eligible, true, 'preview says eligible');
  // 预演之后作业被重新领取：执行期必须自己看见，而不是拿预演的结论当许可证。
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({state: 'RUNNING', attempts: 1, nextAt: Date.now() + 180000}));
  const out = archive(root, [id]);
  assert.equal(out.done.length, 0);
  assert.equal(out.skipped[0].reason, 'RUNNING');
  assert.equal(fs.existsSync(dir), true);
});

test('an expired lease still counts as unfinished, not as archivable', () => {
  // 没有收据 = 这批从未发布完成，租约过期只是崩溃残留，必须先 retry。
  const {root, id, dir} = fixture({state: 'RUNNING', nextAt: Date.now() - 1000, withReceipt: false});
  assert.equal(eligibility(root, id).reason, 'STALE_RUNNING');
  assert.equal(archive(root, [id]).skipped[0].reason, 'STALE_RUNNING');
  assert.equal(fs.existsSync(dir), true);
});

test('a tampered archive is reported by verify and refused by restore', () => {
  const {root, id} = fixture();
  archive(root, [id]);
  const accepted = path.join(root, '_状态/运行时/archive/jobs', id, 'accepted.json');
  fs.writeFileSync(accepted, JSON.stringify({evidenceHash: 'tampered'}));
  const v = verify(root);
  assert.equal(v.ok, false);
  assert.equal(v.issues[0].code, 'DIGEST_MISMATCH');
  const before = fs.readFileSync(accepted, 'utf8');
  assert.throws(() => restore(root, id), e => e.code === 'DIGEST_MISMATCH');
  // 拒绝恢复时归档区必须原样留着：证据不能被一次失败的恢复销毁。
  assert.equal(fs.readFileSync(accepted, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(root, '_状态/运行时/jobs', id)), false);
});

test('a crash between rename and the committed record converges on the next run', () => {
  const {root, id} = fixture();
  archive(root, [id]);
  const manifestFile = path.join(root, '_状态/运行时/archive/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.moves[id].state = 'MOVING';                 // rename 完成、ARCHIVED 未落盘
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.equal(verify(root).issues[0].code, 'MOVED_NOT_COMMITTED');

  const again = archive(root, [id]);
  assert.equal(again.done.length, 1);
  assert.equal(again.done[0].resumed, 'COMMITTED');
  assert.deepEqual(verify(root), {ok: true, issues: []});
  // 重跑只补账，不重搬、不复制。
  assert.equal(fs.existsSync(path.join(root, '_状态/运行时/jobs', id)), false);
});

test('repair converges every MOVING entry it can verify', () => {
  const {root, id} = fixture();
  archive(root, [id]);
  const manifestFile = path.join(root, '_状态/运行时/archive/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.moves[id].state = 'MOVING';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const out = repair(root);
  assert.equal(out.fixed.length, 1);
  assert.equal(out.stuck.length, 0);
  assert.deepEqual(out.verify, {ok: true, issues: []});
});

test('repair refuses to commit a MOVING record whose payload no longer matches', () => {
  const {root, id} = fixture();
  archive(root, [id]);
  const manifestFile = path.join(root, '_状态/运行时/archive/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.moves[id].state = 'MOVING';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, '_状态/运行时/archive/jobs', id, 'accepted.json'), '{"evidenceHash":"broken"}');
  const out = repair(root);
  assert.equal(out.fixed.length, 0);
  assert.equal(out.stuck[0].reason, 'ARCHIVED_DIGEST_MISMATCH');
  // 宁可停在 MOVING，也不拿坏货换一个好看的账。
  assert.equal(JSON.parse(fs.readFileSync(manifestFile, 'utf8')).moves[id].state, 'MOVING');
});

test('the receipt keeps the source range after the job directory is gone', () => {
  const {root, id} = fixture({range: true});
  archive(root, [id]);
  const r = receipt(root, id);
  assert.equal(r.sessionId, 's1');
  assert.equal(r.fromSeq, 1);
  assert.equal(r.throughSeq, 4);
  assert.equal(r.prefixHash, 'p');
  assert.equal(r.evidenceHash, 'e');
  assert.equal(r.events, 2);
  assert.equal(r.relationDelta, 0);
});

// —— 以下是 2026-10-20 17:19 那轮复验点名的四种边界 ——

test('an old receipt still answers its source range after the job moves', () => {
  // 迁移前写下的收据没有范围字段。归档后源目录没了，但归档区里的
  // evidence/accepted 还在 —— 答案该从那边读，不是答成 null。
  const {root, id} = fixture();
  archive(root, [id]);
  const r = receipt(root, id);
  assert.equal(r.sessionId, 's1');
  assert.equal(r.fromSeq, 1);
  assert.equal(r.throughSeq, 4);
  assert.equal(r.prefixHash, 'p');
  assert.equal(r.evidenceHash, 'e');
});

test('a half-moved directory cannot be resumed without a receipt', () => {
  const {root, id, dir} = fixture();
  const manifestFile = path.join(root, '_状态/运行时/archive/manifest.json');
  // 「预演过了、rename 之前崩了」：账写 MOVING，货还在源位，收据随后被删。
  fs.mkdirSync(path.dirname(manifestFile), {recursive: true});
  fs.writeFileSync(manifestFile, JSON.stringify({schema: 1, moves: {[id]: {bytes: 1, files: 1, digest: null, at: '2026-10-20T00:00:00.000Z', author: 'tester', state: 'MOVING'}}}));
  fs.writeFileSync(path.join(root, '_状态/运行时/state.json'), JSON.stringify({receipts: {}}));

  assert.equal(plan(root)[0].blocked, 'NO_RECEIPT');
  const out = archive(root, [id]);
  assert.equal(out.done.length, 0);
  assert.equal(out.skipped[0].reason, 'NO_RECEIPT');
  assert.equal(fs.existsSync(dir), true, 'source must not move');
});

test('a restore that renamed but died before the record is repaired, not reported lost', () => {
  const {root, id, dir} = fixture();
  archive(root, [id]);
  const archivedDir = path.join(root, '_状态/运行时/archive/jobs', id);
  // restore 的 rename 完成了，写 RESTORED 之前进程死掉。
  fs.mkdirSync(path.dirname(dir), {recursive: true});
  fs.renameSync(archivedDir, dir);

  const v = verify(root);
  assert.equal(v.ok, false);
  assert.equal(v.issues[0].code, 'RESTORED_NOT_COMMITTED');

  const out = repair(root);
  assert.equal(out.fixed.length, 1);
  assert.equal(out.fixed[0].resumed, 'RESTORED');
  assert.deepEqual(out.verify, {ok: true, issues: []});
  assert.equal(fs.existsSync(dir), true, 'the payload stays where the rename put it');
});

test('a receipt already written makes an expired RUNNING job archivable', () => {
  // 进程死在 commit 之后、写 DONE 之前：收据在，状态还挂 RUNNING，租约早已过期。
  // 这批已经发布过，队列不会再取它 —— 该允许归档，而不是和 retry 一起锁死。
  const {root, id, dir} = fixture({state: 'RUNNING', nextAt: 0});
  assert.equal(plan(root)[0].blocked, null);
  const out = archive(root, [id]);
  assert.equal(out.done.length, 1);
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(verify(root), {ok: true, issues: []});
});

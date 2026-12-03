import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {commit} from '../tools/runtime/transaction.mjs';
import {readOp, recordOp, hasEffect, migrate, opId, listOps} from '../tools/runtime/oplog.mjs';
import {json, hash} from '../tools/runtime/storage.mjs';

function fixture({libraryId = null} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oplog-test-'));
  const save = (p, v) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), {recursive: true});
    fs.writeFileSync(path.join(root, p), typeof v === 'string' ? v : json(v));
  };
  save('库/②模糊/条目.jsonl', '');
  save('库/②模糊/②模糊.md', 'old-memory');
  save('_状态/适应层.md', '# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n');
  save('库/底片/会话清单.jsonl', '');
  save('_状态/关系.json', {
    _meta: {schema: 1, rev: 0},
    state: {affection: 20, stage: '熟人', branch: null, pending: null, pendingPhase: null, pendingAttempts: 0, pendingClose: null},
    dynamics: {decay: 1, approach: 1, revive: 1, persistence: 1},
    trail: [], milestones: [],
  });
  if (libraryId) save('_状态/runtime-config.json', {
    schema: 1, enabled: true, libraryId, personaPresets: ['synthetic'],
    workspaceRoot: root, sessionsRoot: path.join(root, 'source'),
  });
  return root;
}

const KEY = 'batch:' + 'f'.repeat(64);

test('a committed operation leaves a slim receipt that does not carry the plan body', () => {
  const root = fixture();
  const id = commit(root, {key: KEY, changes: {'库/②模糊/②模糊.md': 'after-memory'}});
  assert.equal(id, opId(KEY));
  const rec = readOp(root, id);
  assert.ok(rec, 'receipt must exist after commit');
  assert.equal(rec.id, id);
  assert.equal(rec.key, KEY);
  assert.equal(rec.status, 'DONE');
  assert.equal(rec.commitId, id);
  assert.equal(rec.changed, 1);
  assert.equal(rec.effects[0].path, '库/②模糊/②模糊.md');
  assert.ok(rec.effects[0].afterHash);
  // 瘦：收据里不能出现正文。
  assert.equal(JSON.stringify(rec).includes('after-memory'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(rec)) < 2000, 'receipt must stay small');
});

test('moving the journal body away does not lose deduplication or input binding', () => {
  const root = fixture();
  const id = commit(root, {key: KEY, changes: {'库/②模糊/②模糊.md': 'after-memory'}});
  const journal = path.join(root, '_状态/运行时/commits', id + '.json');
  assert.equal(fs.existsSync(journal), true);
  // 模拟「大正文被归档搬走」：journal 不在了，只剩收据。
  fs.renameSync(journal, journal + '.archived');
  assert.equal(hasEffect(root, KEY), true);

  // 同一 key、同一输入：重放不重新应用，返回同一 id。
  const again = commit(root, {key: KEY, changes: {'库/②模糊/②模糊.md': 'after-memory'}});
  assert.equal(again, id);
  assert.equal(fs.existsSync(journal), false, 'replay must not write a new plan');

  // 同一 key、不同输入：必须拒绝，否则后一次的内容会被静默当成已做过。
  assert.throws(
    () => commit(root, {key: KEY, changes: {'库/②模糊/②模糊.md': 'different-memory'}}),
    /effect key reused for different content/,
  );
});

test('migration backfills receipts from done journals and is idempotent', () => {
  const root = fixture();
  const id = commit(root, {key: KEY, changes: {'库/②模糊/②模糊.md': 'after-memory'}});
  const receiptFile = path.join(root, '_状态/运行时/oplog', id + '.json');
  fs.unlinkSync(receiptFile);                       // 模拟旧库：只有 journal，没有瘦收据
  assert.equal(fs.existsSync(receiptFile), false);
  assert.equal(hasEffect(root, KEY), true, 'old journal is the fallback proof');

  const first = migrate(root);
  assert.equal(first.recorded, 1);
  assert.equal(fs.existsSync(receiptFile), true);

  const second = migrate(root);
  assert.equal(second.recorded, 0);
  assert.equal(second.present, 1);
  assert.equal(listOps(root).length, 1);
});

test('a prepared journal is not migrated as if it were done', () => {
  const root = fixture();
  const id = opId(KEY);
  const dir = path.join(root, '_状态/运行时/commits');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, id + '.json'), json({schema: 1, id, key: KEY, inputHash: 'x', status: 'PREPARED', changes: []}));
  const out = migrate(root);
  assert.equal(out.recorded, 0);
  assert.equal(readOp(root, id), null);
});

test('recordOp keeps the first writer and refuses to rewrite a different input', () => {
  const root = fixture();
  const plan = {schema:1, id: opId('k'), key: 'k', inputHash: hash('i1'), status: 'DONE', changes: [{path: 'a', afterHash: hash('h1')}]};
  recordOp(root, plan);
  // 同 key 不同输入：不是「先到先得地覆盖」，而是拒绝写 —— 原记录必须原样留着。
  const second = recordOp(root, {...plan, inputHash: hash('i2'), changes: [{path: 'a', afterHash: hash('h2')}]});
  assert.equal(second, null);
  assert.equal(readOp(root, plan.id).inputHash, hash('i1'));
});

// —— 以下是 2026-10-20 17:19 那轮复验点名的四类伪证 ——

test('an empty or half-written receipt requires inspection rather than a replay', () => {
  const root = fixture();
  const file = path.join(root, '_状态/运行时/oplog', opId('missing') + '.json');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '');
  assert.throws(() => hasEffect(root, 'missing'), e => e.code === 'RECEIPT_CONFLICT');
  fs.writeFileSync(file, '{"schema":1,"status":"DO');
  assert.throws(() => hasEffect(root, 'missing'), e => e.code === 'RECEIPT_CONFLICT');
});

test('a prepared plan is never recorded and never counts as done', () => {
  const root = fixture();
  const plan = {id: opId('k'), key: 'k', inputHash: 'i', status: 'PREPARED', changes: []};
  const rec = recordOp(root, plan);
  assert.equal(rec.recorded, false);
  assert.equal(rec.reason, 'NOT_DONE');
  assert.equal(readOp(root, plan.id), null);

  // 旧的 PREPARED 计划躺在 journal 里也不算做过：它的效果可能一件都没落。
  const dir = path.join(root, '_状态/运行时/commits');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, plan.id + '.json'), json({...plan, status: 'PREPARED'}));
  assert.equal(hasEffect(root, 'k'), false);
});

test('a receipt copied from another library does not stand in for this one', () => {
  const a = fixture({libraryId: 'synthetic-library-aaaaaaaa'});
  const b = fixture({libraryId: 'synthetic-library-bbbbbbbb'});
  const id = commit(a, {key: 'shared', changes: {'库/②模糊/②模糊.md': 'from-a'}});
  assert.equal(readOp(a, id).libraryId, 'synthetic-library-aaaaaaaa');

  const dir = path.join(b, '_状态/运行时/oplog');
  fs.mkdirSync(dir, {recursive: true});
  fs.copyFileSync(path.join(a, '_状态/运行时/oplog', id + '.json'), path.join(dir, id + '.json'));

  // 外库凭据既不能代表本库完成，也不能证明本库没做过。先报冲突，不能猜。
  assert.throws(() => commit(b, {key: 'shared', changes: {'库/②模糊/②模糊.md': 'from-a'}}), e => e.code === 'RECEIPT_CONFLICT');
  assert.equal(fs.readFileSync(path.join(b, '库/②模糊/②模糊.md'), 'utf8'), 'old-memory');
  assert.equal(fs.existsSync(path.join(b, '_状态/运行时/commits', id + '.json')), false);
  // 显式隔离外来文件后，清晰的新操作仍然可以执行。
  fs.renameSync(path.join(dir, id + '.json'), path.join(dir, id + '.quarantined'));
  commit(b, {key: 'shared', changes: {'库/②模糊/②模糊.md': 'from-a'}});
  assert.equal(fs.readFileSync(path.join(b, '库/②模糊/②模糊.md'), 'utf8'), 'from-a');
  assert.equal(fs.existsSync(path.join(b, '_状态/运行时/commits', id + '.json')), true);
});

test('migration replaces an unreadable receipt instead of counting it as present', () => {
  const root = fixture();
  const id = commit(root, {key: 'm', changes: {'库/②模糊/②模糊.md': 'x'}});
  fs.writeFileSync(path.join(root, '_状态/运行时/oplog', id + '.json'), '');
  const out = migrate(root);
  assert.equal(out.recorded, 1);
  assert.equal(readOp(root, id).status, 'DONE');
});

test('corrupt receipts cannot replay an archived operation over a newer result', () => {
  const root=fixture(),target='库/②模糊/②模糊.md';
  const id=commit(root,{key:'stable',changes:{[target]:'older'}});
  commit(root,{key:'newer',changes:{[target]:'newer'}});
  const journal=path.join(root,'_状态/运行时/commits',id+'.json');
  fs.renameSync(journal,journal+'.archived');
  const file=path.join(root,'_状态/运行时/oplog',id+'.json'),rec=readOp(root,id);
  const bad=['','{"schema":1', {...rec,status:'PREPARED'}, {...rec,id:opId('other')}, {...rec,key:'other'}, {...rec,inputHash:'invalid'}];
  for(const value of bad){
    fs.writeFileSync(file,typeof value==='string'?value:json(value));
    assert.throws(()=>hasEffect(root,'stable'),e=>e.code==='RECEIPT_CONFLICT');
    assert.throws(()=>commit(root,{key:'stable',changes:{[target]:'older'}}),e=>e.code==='RECEIPT_CONFLICT');
    assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'newer');
    assert.equal(fs.existsSync(journal),false,'a failed lookup must not create a new plan');
  }
});

test('migration verifies existing receipts and refuses two conflicting valid inputs', () => {
  const root=fixture({libraryId:'synthetic-library-local'}),target='库/②模糊/②模糊.md';
  const id=commit(root,{key:'migrate',changes:{[target]:'value'}}),file=path.join(root,'_状态/运行时/oplog',id+'.json');
  const rec=readOp(root,id);
  fs.writeFileSync(file,json({...rec,libraryId:'synthetic-library-foreign'}));
  assert.equal(migrate(root).recorded,1);
  assert.equal(readOp(root,id).libraryId,'synthetic-library-local');
  fs.writeFileSync(file,json({...rec,inputHash:hash('different valid input')}));
  assert.throws(()=>migrate(root),e=>e.code==='RECEIPT_CONFLICT');
  assert.equal(readOp(root,id).inputHash,hash('different valid input'));
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'value');
});

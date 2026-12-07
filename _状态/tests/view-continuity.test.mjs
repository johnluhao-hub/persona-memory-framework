/**
 * view-continuity.test.mjs —— 发布视图的**写入契约**回归
 *
 * 病灶（2026-10-22 独立复核 P1）：`commit` 默认 `view=null`。工作区登记、
 * 适配层 suspend、旧 CLI、初始化这些入口都不传 view，于是上一代的 schema2
 * 视图被降成 null —— 业务字节一个不少，读取端却从此失去跨日重算、主题加权
 * 与预算诊断。独立空库已复现：发布一笔关系变化，十天后仍重放冻结正文。
 *
 * 前半验证中央写入契约；末尾实际调用四个入口，并覆盖独立复核 V1—V4：
 *   · 元数据提交（workspace-registry / persona-runtime suspend 同款）
 *   · 初始化（scheduler.initialize 同款）
 *   · 旧 CLI（staging 同款：改 ② 正文）
 *   · 旧 PREPARED 计划的重放（recover）
 *
 * 判据不只看 view 非空：跨日文本必须真的变、主题必须真的能定位、预算必须真的生效。
 * 全部在系统临时目录的合成库执行，不碰真实库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

import {commit, recover, published, locateByTopic, locateEntry, locateShard} from '../tools/runtime/transaction.mjs';
import {composeView} from '../tools/runtime/domain.mjs';
import {admitAnchors} from '../tools/runtime/fuzzy-anchors.mjs';
import {reconstructionStore,setAnchorTier,setReconstruction} from '../tools/runtime/reconstruction-jobs.mjs';
import {semanticHash} from '../tools/runtime/reconstruction.mjs';
import {initialize} from '../tools/runtime/scheduler.mjs';
import {changeWorkspace} from '../tools/runtime/workspace-registry.mjs';
import {memoryTimeText, hasRelativeTimeWord} from '../tools/time-word.mjs';
import {renderView} from '../tools/runtime/view.mjs';
import {config, digest, hash, json, readJson, atomic} from '../tools/runtime/storage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-view-continuity-'));
let serial = 0;

const NOW = Date.parse('2026-10-22T12:00:00+08:00');
const DAY = 86400e3;
const iso = (ms) => new Date(ms).toISOString();

function save(rel, value) {
  const file = path.isAbsolute(rel) ? rel : path.join(TEMP, rel);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, typeof value === 'string' ? value : json(value));
}

function fixture({entries = []} = {}) {
  const root = path.join(TEMP, String(++serial));
  fs.mkdirSync(path.join(root, '_状态/运行时'), {recursive: true});
  save(path.join(root, '库/②模糊/条目.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
  save(path.join(root, '库/②模糊/②模糊.md'), '# ② 模糊记忆（运行时完整发布）\n');
  save(path.join(root, '_状态/适应层.md'), '# 适应层\n<!-- adapt:begin -->\n<!-- adapt:end -->\n');
  save(path.join(root, '库/底片/会话清单.jsonl'), '');
  save(path.join(root, '_状态/关系.json'), {
    _meta: {schema: 1, rev: 0},
    state: {affection: 20, stage: '熟人', branch: null, pending: null, pendingPhase: null, pendingAttempts: 0, pendingClose: null},
    dynamics: {decay: 1, approach: 1, revive: 1, persistence: 1},
    trail: [],
    milestones: [],
  });
  return root;
}

function mem(id, text, ageHours = 1, extra = {}) {
  const at = iso(NOW - ageHours * 3600e3);
  return {id, text, type: 'shi', arousal: '中', direction: '中', createdAt: at, lastSeen: at, occurredAt: at, ...extra};
}

/** 等价于 batch 路径：显式给出一代视图与分片。 */
function publishSeed(root, entries, key = 'seed') {
  const built = composeView({entries, now: NOW, seed: 1234, countPicks: false});
  commit(root, {
    key,
    changes: {
      '库/②模糊/条目.jsonl': entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''),
      '库/②模糊/②模糊.md': '# 种子代正文\n',
    },
    view: built.view,
    shards: built.shards,
  });
  return {view: built.view, shards: built.shards, id: readJson(path.join(root, '_状态/运行时/current.json'))?.id};
}

const relation2 = () => ({
  _meta: {schema: 1, rev: 7, updatedAt: iso(NOW), updatedBy: 'test'},
  state: {affection: 61, stage: '熟人', branch: 'work', pending: null, pendingPhase: null, pendingAttempts: 0, pendingClose: null},
  dynamics: {decay: 0.5, approach: 1, revive: 1, persistence: 1},
  trail: [],
  milestones: [],
});

/** 只改关系 —— workspace-registry / suspend / 任何元数据提交的形状。 */
const metaChanges = () => ({'_状态/关系.json': json(relation2())});

const body = (root, now) => published(root, {now}).files['库/②模糊/②模糊.md'];

// ───────────────────────────────────────────────────────────────────────────
// 1 · 元数据提交继承视图，读取端能力一个不少
// ───────────────────────────────────────────────────────────────────────────

test('a metadata-only commit inherits the published view instead of dropping it', () => {
  const root = fixture();
  const seed = publishSeed(root, [mem('e1', '把索引缺口补上了', 2)]);
  commit(root, {key: 'meta-1', changes: metaChanges()});

  const bundle = published(root, {now: NOW});
  assert.ok(bundle.view, '元数据提交不许把视图降成 null');
  assert.equal(bundle.view.schema, 2);
  assert.equal(bundle.viewMeta.mode, 'inherit');
  assert.equal(bundle.viewMeta.parent, seed.id, '继承要能指回父代，不能只说「有视图」');
  assert.equal(bundle.view.shards.setId, seed.shards.meta.setId, '分片引用必须是同一套，不是新造一套');
  assert.equal(bundle.view.at, NOW, 'at 是选择发生的时刻，继承不推进它');
  assert.deepEqual(readJson(path.join(root, '_状态/关系.json')).state.affection, 61, '业务字节照常生效');
});

test('the inherited generation still recomputes time words at read time', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', '把索引缺口补上了', 1)]);
  commit(root, {key: 'meta-1', changes: metaChanges()});

  const today = body(root, NOW);
  const later = body(root, NOW + 10 * DAY);
  assert.match(today, /今天，/);
  assert.match(later, /前阵子，/);
  assert.notEqual(today, later, '跨日重算真的发生了，不是重放冻结正文');
});

// ───────────────────────────────────────────────────────────────────────────
// 2 · 无视图代必须显式，而且读得到原因（旧格式兼容不算退化）
// ───────────────────────────────────────────────────────────────────────────

test('an explicit viewless commit demands a reason and exposes it', () => {
  const root = fixture();
  assert.throws(
    () => commit(root, {key: 'naked', changes: metaChanges(), view: null}),
    (e) => e.code === 'VIEW_REBUILD_REQUIRED',
    '显式 null 不能靠默认值溜过去',
  );
  commit(root, {
    key: 'legacy',
    changes: metaChanges(),
    view: null,
    allowViewless: true,
    viewlessReason: 'legacy-migration: 旧数据还没有可重算的候选池',
  });
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.view, null);
  assert.equal(bundle.viewMeta.mode, 'none');
  assert.match(bundle.viewMeta.reason, /legacy-migration/);
});

test('a viewless generation keeps its frozen text, and that is why it must stay rare', () => {
  const root = fixture();
  commit(root, {
    key: 'legacy',
    changes: {'库/②模糊/②模糊.md': '# 冻结代正文\n', ...metaChanges()},
    view: null,
    allowViewless: true,
    viewlessReason: 'no-pool-yet',
  });
  assert.equal(body(root, NOW), body(root, NOW + 10 * DAY), '没有视图就没有跨日重算 —— 这正是要修掉的东西');
});

// ───────────────────────────────────────────────────────────────────────────
// 3 · 初始化与旧库升级：空库允许无视图，有池就顺手建一代
// ───────────────────────────────────────────────────────────────────────────

test('initializing an empty library is viewless but says so', () => {
  const root = fixture();
  commit(root, {key: 'initialize:lib', changes: {'_状态/运行时/state.json': json({schema: 1})}});
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.view, null);
  assert.equal(bundle.viewMeta.mode, 'none');
  assert.equal(bundle.viewMeta.reason, 'initial-empty');
});

test('initializing a library that already has entries builds a view instead of skipping it', () => {
  const root = fixture({entries: [mem('e1', '旧库里已经有一条经历', 5)]});
  commit(root, {key: 'initialize:lib', changes: {'_状态/运行时/state.json': json({schema: 1})}});
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.viewMeta.mode, 'rebuild');
  assert.equal(bundle.viewMeta.reason, 'initial-from-entries');
  assert.ok(bundle.view, '旧库升级不该从「没有视图」开始');
  assert.equal(bundle.view.schema, 2);
});

test('a parent generation without a view stays viewless, without inventing one', () => {
  const root = fixture();
  commit(root, {
    key: 'legacy',
    changes: {'库/②模糊/②模糊.md': '# 冻结代正文\n', ...metaChanges()},
    view: null,
    allowViewless: true,
    viewlessReason: 'legacy',
  });
  commit(root, {key: 'meta-2', changes: metaChanges()});
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.view, null, '不凭空造一代视图');
  assert.equal(bundle.viewMeta.reason, 'parent-viewless', '也不假装这一代有');
});

// ───────────────────────────────────────────────────────────────────────────
// 4 · 旧 CLI 改了正文：必须重建，且重建后能连续跑
// ───────────────────────────────────────────────────────────────────────────

test('a legacy CLI rewrite rebuilds the view from the committed entries', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', 'alpha 项目的索引修完了', 3), mem('e2', 'beta 项目的预算也接上了', 4)]);
  // 旧 CLI 只写正文，不带视图 —— 这就是 staging.mjs 的提交形状。
  commit(root, {key: 'cli-render', changes: {'库/②模糊/②模糊.md': 'stale legacy render'}});

  const bundle = published(root, {now: NOW});
  assert.equal(bundle.viewMeta.mode, 'rebuild');
  assert.equal(bundle.viewMeta.reason, 'view-source-changed');
  assert.deepEqual(bundle.viewMeta.sources, ['库/②模糊/②模糊.md']);
  assert.ok(bundle.view, '改正文不重新算视图，等于让读取端读一份对不上的正文');
  assert.equal(bundle.view.schema, 2);
  assert.doesNotMatch(bundle.files['库/②模糊/②模糊.md'], /stale legacy render/, '盘上的旧正文不得盖过重建的视图');

  // 重建后的新一代要能继续接受元数据提交 —— 否则修一次只顶一次。
  commit(root, {key: 'meta-3', changes: metaChanges()});
  assert.equal(published(root, {now: NOW}).viewMeta.mode, 'inherit');
});

// ───────────────────────────────────────────────────────────────────────────
// 5 · 继承代的读取端能力：主题定位、预算、分片
// ───────────────────────────────────────────────────────────────────────────

test('topic location still works across an inherited generation', () => {
  const root = fixture();
  publishSeed(root, [
    mem('e1', 'alpha 项目的索引修完了', 3),
    mem('e2', 'beta 项目的预算也接上了', 4),
    mem('e3', '周末去山里走了走，风大', 5),
  ]);
  commit(root, {key: 'meta-1', changes: metaChanges()});

  const bundle = published(root, {now: NOW});
  const alpha = locateByTopic(root, bundle, 'alpha');
  assert.equal(alpha.entries.length >= 1, true, '继承代不能丢掉按主题定位的通路');
  assert.equal(alpha.entries[0].entryId, 'e1');
  assert.equal(alpha.truncated, false, '三条池只该有一片，不许谎报未扫');
});

test('the character budget still applies across an inherited generation', () => {
  const root = fixture();
  const long = '这一条故意写得很长，用来确认字符预算在继承代里仍然生效，而不是只剩一个参数名'.repeat(4);
  publishSeed(root, [mem('e1', long, 2), mem('e2', long, 3)]);
  commit(root, {key: 'meta-1', changes: metaChanges()});

  const bundle = published(root, {now: NOW, budgetChars: 80});
  assert.ok(bundle.viewRender, '有视图就该有渲染诊断');
  assert.equal(bundle.viewRender.budgetChars, 80);
  assert.ok(bundle.viewRender.omittedByBudget >= 1, '预算真的裁了，不是只写在诊断里');
  assert.ok(bundle.viewRender.chars.total <= 80);
});

// ───────────────────────────────────────────────────────────────────────────
// 6 · 旧 PREPARED 计划重放：迁移或可审计拒绝，不吞成无视图成功
// ───────────────────────────────────────────────────────────────────────────

function legacyPlan(root, {key, changes}) {
  const id = hash(key);
  save(path.join(root, '_状态/运行时/commits', id + '.json'), {
    schema: 1,
    id,
    key,
    inputHash: 'legacy',
    status: 'PREPARED',
    at: iso(NOW),
    changes,
    context: {
      '库/②模糊/②模糊.md': fs.readFileSync(path.join(root, '库/②模糊/②模糊.md'), 'utf8'),
      '_状态/适应层.md': fs.readFileSync(path.join(root, '_状态/适应层.md'), 'utf8'),
      '_状态/关系.json': fs.readFileSync(path.join(root, '_状态/关系.json'), 'utf8'),
    },
    rules: [],
    view: null,
  });
  return id;
}

function changeFor(root, rel, next) {
  const before = fs.readFileSync(path.join(root, rel));
  const after = Buffer.from(next);
  return {path: rel, beforeHash: digest(before), afterHash: digest(after), after: after.toString('base64')};
}

test('replaying a legacy PREPARED plan inherits the view instead of degrading it', () => {
  const root = fixture();
  const seed = publishSeed(root, [mem('e1', '把索引缺口补上了', 2)]);
  const planId = legacyPlan(root, {
    key: 'legacy-plan',
    changes: [changeFor(root, '_状态/关系.json', json(relation2()))],
  });

  const done = recover(root);
  assert.deepEqual(done, [planId], '重放要真的完成');
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.viewMeta.mode, 'inherit', '旧计划也不该把新代降成 null');
  assert.equal(bundle.viewMeta.parent, seed.id);
  assert.ok(bundle.view?.shards?.setId);
  assert.match(body(root, NOW + 10 * DAY), /前阵子，/, '重放后跨日重算还在');
});

test('invalid legacy entry data is rejected without publishing a viewless success', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', '把索引缺口补上了', 2)]);
  const pointerBefore = readJson(path.join(root, '_状态/运行时/current.json'));
  const relationBefore = fs.readFileSync(path.join(root, '_状态/关系.json'), 'utf8');
  const planId = legacyPlan(root, {
    key: 'legacy-plan-bad-entry',
    changes: [
      changeFor(root, '库/②模糊/条目.jsonl', '{not json'),
      changeFor(root, '_状态/关系.json', json(relation2())),
    ],
  });

  const rejected = [], retry = [];
  const done = recover(root, {rejected, retry});
  assert.deepEqual(done, []);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].kind, 'invalid');
  assert.equal(retry.length, 0);
  assert.equal(readJson(path.join(root, '_状态/运行时/commits', planId + '.json')).status, 'REJECTED');
  const bundle = published(root, {now: NOW});
  assert.equal(bundle.view.schema, 2);
  assert.deepEqual(readJson(path.join(root, '_状态/运行时/current.json')), pointerBefore);
  assert.equal(fs.readFileSync(path.join(root, '_状态/关系.json'), 'utf8'), relationBefore);
});

// ───────────────────────────────────────────────────────────────────────────
// 7 · 幂等：同一个 key 重放不重算视图、也不换分片
// ───────────────────────────────────────────────────────────────────────────

test('replaying the same key does not publish a second generation', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', '把索引缺口补上了', 2)]);
  const first = readJson(path.join(root, '_状态/运行时/current.json')).id;
  commit(root, {key: 'meta-1', changes: metaChanges()});
  const second = readJson(path.join(root, '_状态/运行时/current.json')).id;
  commit(root, {key: 'meta-1', changes: metaChanges()});
  assert.equal(readJson(path.join(root, '_状态/运行时/current.json')).id, second, '同 key 同一份输入不许再发一代');
  assert.notEqual(first, second);
});

// ───────────────────────────────────────────────────────────────────────────
// 8 · 结构坏的旧计划：补视图不许把它先崩一次（N2 那条反例的回归）
// ───────────────────────────────────────────────────────────────────────────

test('a PREPARED plan with a non-array changes block is rejected, not crashed by view hydration', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', '把索引缺口补上了', 2)]);
  const publishedBefore = readJson(path.join(root, '_状态/运行时/current.json')).id;
  const planId = legacyPlan(root, {key: 'legacy-bad-changes', changes: {not: 'an array'}});

  const rejected = [];
  assert.deepEqual(recover(root, {rejected}), [], '坏计划要被拒绝，而不是让 recover 抛出去');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].kind, 'invalid');
  assert.equal(rejected[0].disposition, 'unknown', '不确定不等于「确定没效果」');

  const receipt = readJson(path.join(root, '_状态/运行时/commits', planId + '.json'));
  assert.equal(receipt.status, 'REJECTED');
  assert.match(receipt.rejectReason, /invalid prepared plan: changes/);
  assert.equal(readJson(path.join(root, '_状态/运行时/current.json')).id, publishedBefore, '拒绝一份坏计划不该动已发布的这一代');
  assert.equal(published(root, {now: NOW}).viewMeta.mode, 'explicit');
});

// V1—V4：全部使用独立库，异常注入在 finally 恢复；不会重试真实待办。
const receiptFile = (root, id) => path.join(root, '_状态/运行时/commits', id + '.json');
const pointer = root => readJson(path.join(root, '_状态/运行时/current.json'));
const atClock = (now, fn) => {const native = Date.now; try {Date.now = () => now; return fn();} finally {Date.now = native;}};

test('V1: malformed change members are rejected before hydration, with no business or publication writes', () => {
  for (const bad of ['missing', 7, {}, null, 'bad-bytes']) {
    const root = fixture();
    publishSeed(root, [mem('e1', 'alpha 索引', 2)]);
    const before = pointer(root), raw = fs.readFileSync(path.join(root, '_状态/关系.json'), 'utf8');
    const change = changeFor(root, '_状态/关系.json', json(relation2()));
    if (bad === 'missing') delete change.after;
    else if (bad === 'bad-bytes') change.after = Buffer.from('tampered').toString('base64');
    else if (bad !== null) change.after = bad;
    const id = legacyPlan(root, {key: 'bad-member', changes: [changeFor(root, '_状态/适应层.md', '# untouched\n'), bad === null ? null : change]});
    const rejected = [];
    assert.deepEqual(recover(root, {rejected}), []);
    assert.equal(rejected[0].kind, 'invalid');
    assert.equal(readJson(receiptFile(root, id)).status, 'REJECTED');
    assert.equal(fs.readFileSync(path.join(root, '_状态/关系.json'), 'utf8'), raw);
    assert.doesNotMatch(fs.readFileSync(path.join(root, '_状态/适应层.md'), 'utf8'), /untouched/);
    assert.deepEqual(pointer(root), before);
  }
});

test('V2: migrated view is durable before effects and replays identically across six crash positions and a fresh process', () => {
  for (const phase of ['after-view-migration', 'before-write-0', 'after-write-0', 'before-publish', 'after-publish', 'before-done']) {
    const root = fixture(), entries = [mem('e1', 'alpha 索引'), mem('e2', 'beta 预算')];
    publishSeed(root, entries.slice(0, 1));
    const id = legacyPlan(root, {key: 'legacy-' + phase, changes: [changeFor(root, '库/②模糊/条目.jsonl', entries.map(JSON.stringify).join('\n') + '\n')]});
    const retry = [];
    assert.deepEqual(atClock(NOW + DAY, () => recover(root, {retry, fault: p => {if (p === phase) throw Error('CONTROLLED_CRASH_' + phase);}})), []);
    assert.equal(retry.length, 1, phase);
    const frozen = readJson(receiptFile(root, id));
    assert.equal(frozen.status, 'PREPARED');
    assert.equal(frozen.view.at, NOW, '使用计划原时钟，而非恢复日期');
    assert.equal(frozen.viewMeta.mode, 'rebuild');
    const beforeReplay = ['after-publish', 'before-done'].includes(phase) ? pointer(root) : null;
    const code = `import {recover} from ${JSON.stringify(new URL('../tools/runtime/transaction.mjs', import.meta.url).href)}; Date.now=()=>${NOW + 10 * DAY}; console.log(JSON.stringify(recover(process.argv[1])));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, root], {encoding: 'utf8', windowsHide: true, timeout: 30000});
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), [id]);
    const done = readJson(receiptFile(root, id));
    assert.equal(done.status, 'DONE');
    assert.deepEqual(done.view, frozen.view);
    assert.deepEqual(done.viewMeta, frozen.viewMeta);
    assert.deepEqual(published(root, {now: NOW}).view, frozen.view);
    if (beforeReplay) assert.deepEqual(pointer(root), beforeReplay, '同提交重放不换发布内容');
    assert.equal(locateByTopic(root, published(root), 'beta').entries[0].entryId, 'e2');
  }
});

test('V2: a failure before persisting migration leaves the old plan intact and keeps its original time anchor', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', 'alpha 索引')]);
  const id = legacyPlan(root, {key: 'before-migrate', changes: [changeFor(root, '库/②模糊/②模糊.md', '# request rebuild\n')]});
  const raw = fs.readFileSync(receiptFile(root, id)), before = pointer(root), retry = [];
  atClock(NOW + DAY, () => recover(root, {retry, fault: p => {if (p === 'before-view-migration') throw Error('CONTROLLED_BEFORE_MIGRATION');}}));
  assert.equal(retry.length, 1);
  assert.deepEqual(fs.readFileSync(receiptFile(root, id)), raw);
  assert.deepEqual(pointer(root), before);
  assert.deepEqual(atClock(NOW + 10 * DAY, () => recover(root)), [id]);
  assert.equal(published(root).view.at, NOW);
});

test('V2: replay after publication keeps the original inherited parent instead of inheriting itself', () => {
  const root = fixture();
  const seed = publishSeed(root, [mem('e1', 'alpha 索引')]);
  const id = legacyPlan(root, {key: 'inherited-after-publish', changes: [changeFor(root, '_状态/关系.json', json(relation2()))]});
  const retry = [];
  recover(root, {retry, fault: p => {if (p === 'before-done') throw Error('CONTROLLED_AFTER_PUBLICATION');}});
  assert.equal(retry.length, 1);
  const first = pointer(root), frozen = readJson(receiptFile(root, id));
  assert.deepEqual(frozen.viewMeta, {mode: 'inherit', parent: seed.id});
  assert.deepEqual(atClock(NOW + 10 * DAY, () => recover(root)), [id]);
  assert.deepEqual(pointer(root), first);
  assert.deepEqual(published(root).viewMeta, frozen.viewMeta);
});

test('V3: temporary source read failure retains PREPARED, blocks a second commit visibly, and later completes with a view', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', 'alpha 索引')]);
  const id = legacyPlan(root, {key: 'source-io', changes: [changeFor(root, '库/②模糊/②模糊.md', '# request rebuild\n')]});
  const before = pointer(root), raw = fs.readFileSync(receiptFile(root, id));
  const target = path.resolve(root, '库/②模糊/条目.jsonl'), native = fs.readFileSync, retry = [];
  fs.readFileSync = function(file, ...args) {
    if (path.resolve(String(file)) === target) throw Object.assign(Error('CONTROLLED_EACCES'), {code: 'EACCES'});
    return native.call(this, file, ...args);
  };
  try {
    assert.deepEqual(recover(root, {retry}), []);
    assert.throws(() => commit(root, {key: 'must-not-open', changes: metaChanges()}), e => e.code === 'PENDING_RECOVERY' && /CONTROLLED_EACCES/.test(e.message));
  } finally {fs.readFileSync = native;}
  assert.equal(retry.length, 1);
  assert.equal(retry[0].kind, 'io');
  assert.deepEqual(fs.readFileSync(receiptFile(root, id)), raw);
  assert.equal(fs.existsSync(receiptFile(root, hash('must-not-open'))), false);
  assert.deepEqual(pointer(root), before);
  assert.deepEqual(recover(root), [id]);
  assert.equal(published(root).view.schema, 2);
  assert.equal(readJson(receiptFile(root, id)).status, 'DONE');
});

test('V3: real rename EBUSY while freezing migration preserves the original receipt and business bytes', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', 'alpha 索引')]);
  const target = '库/②模糊/②模糊.md', raw = fs.readFileSync(path.join(root, target));
  const id = legacyPlan(root, {key: 'migration-write-io', changes: [changeFor(root, target, '# request rebuild\n')]});
  const file = receiptFile(root, id), original = fs.readFileSync(file), before = pointer(root), native = fs.renameSync, retry = [];
  fs.renameSync = function(from, to) {
    if (path.resolve(String(to)) === path.resolve(file)) throw Object.assign(Error('CONTROLLED_RENAME_EBUSY'), {code: 'EBUSY'});
    return native.call(this, from, to);
  };
  try {assert.deepEqual(recover(root, {retry}), []);} finally {fs.renameSync = native;}
  assert.equal(retry[0].kind, 'io');
  assert.match(retry[0].reason, /CONTROLLED_RENAME_EBUSY/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(path.join(root, target)), raw);
  assert.deepEqual(pointer(root), before);
  assert.deepEqual(recover(root), [id]);
  assert.equal(published(root).view.schema, 2);
});

test('V3: shard persistence failure cannot publish or freeze a view whose shards were not written', () => {
  const root = fixture();
  publishSeed(root, [mem('e1', 'alpha 索引')]);
  const target = '库/②模糊/条目.jsonl', entries = [mem('e1', 'alpha 索引'), mem('e2', 'beta 预算')];
  const id = legacyPlan(root, {key: 'shard-io', changes: [changeFor(root, target, entries.map(JSON.stringify).join('\n') + '\n')]});
  const file = receiptFile(root, id), original = fs.readFileSync(file), raw = fs.readFileSync(path.join(root, target)), before = pointer(root);
  const native = fs.renameSync, retry = [], prefix = path.resolve(root, '_状态/运行时/published/shards') + path.sep;
  fs.renameSync = function(from, to) {
    if (path.resolve(String(to)).startsWith(prefix)) throw Object.assign(Error('CONTROLLED_SHARD_ENOSPC'), {code: 'ENOSPC'});
    return native.call(this, from, to);
  };
  try {assert.deepEqual(recover(root, {retry}), []);} finally {fs.renameSync = native;}
  assert.equal(retry[0].kind, 'io');
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(path.join(root, target)), raw);
  assert.deepEqual(pointer(root), before);
  assert.deepEqual(recover(root), [id]);
  assert.equal(locateByTopic(root, published(root), 'beta').entries[0].entryId, 'e2');
});

test('V4: explicit null and its reason survive prepared, partial-write and post-publication crashes', () => {
  for (const phase of ['prepared', 'after-write-0', 'after-publish', 'before-done']) {
    const root = fixture();
    publishSeed(root, [mem('e1', 'alpha 索引')]);
    const key = 'explicit-none-' + phase, id = hash(key);
    assert.throws(() => commit(root, {key, changes: metaChanges(), view: null, allowViewless: true, viewlessReason: 'controlled-explicit-none', fault: p => {if (p === phase) throw Error('CONTROLLED_CRASH');}}), /CONTROLLED_CRASH/);
    const original = readJson(receiptFile(root, id));
    assert.equal(original.view, null);
    assert.deepEqual(recover(root), [id]);
    const done = readJson(receiptFile(root, id)), bundle = published(root);
    assert.equal(done.view, null);
    assert.deepEqual(done.viewMeta, original.viewMeta);
    assert.equal(bundle.view, null);
    assert.deepEqual(bundle.viewMeta, {mode: 'none', reason: 'controlled-explicit-none'});
  }
});

test('V4: inconsistent resolved contracts are rejected instead of treated as legacy missing metadata', () => {
  for (const meta of [{mode: 'inherit'}, {mode: 'none', reason: ''}]) {
    const root = fixture();
    publishSeed(root, [mem('e1', 'alpha 索引')]);
    const id = legacyPlan(root, {key: 'bad-contract', changes: [changeFor(root, '_状态/关系.json', json(relation2()))]});
    const file = receiptFile(root, id), plan = readJson(file), before = pointer(root);
    plan.viewMeta = meta; save(file, plan);
    const rejected = [];
    assert.deepEqual(recover(root, {rejected}), []);
    assert.equal(rejected[0].kind, 'invalid');
    assert.equal(readJson(file).status, 'REJECTED');
    assert.deepEqual(pointer(root), before);
  }
});

test('legacy explicit views gain metadata without changing the frozen view', () => {
  const root = fixture();
  const seed = publishSeed(root, [mem('e1', 'alpha 索引')]);
  const id = legacyPlan(root, {key: 'explicit-old', changes: [changeFor(root, '_状态/关系.json', json(relation2()))]});
  const file = receiptFile(root, id), plan = readJson(file);
  plan.view = seed.view; save(file, plan);
  assert.deepEqual(recover(root), [id]);
  assert.deepEqual(published(root).view, seed.view);
  assert.deepEqual(readJson(file).viewMeta, {mode: 'explicit'});
});

// 实际入口：直接调用 initialize/changeWorkspace；CLI 在复制代码的合成根运行。
function initializedFixture(copy = false) {
  const root = fixture({entries: [mem('e1', 'alpha 项目的索引修完了', 2)]});
  if (copy) fs.cpSync(path.join(ROOT, '_状态/tools'), path.join(root, '_状态/tools'), {recursive: true});
  initialize(root, {personaPresets: ['gentle'], sessionsRoot: path.join(root, 'sessions')});
  return root;
}
function cli(root, name, args) {
  const result = spawnSync(process.execPath, [path.join(root, '_状态/tools', name + '.mjs'), ...args], {cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true});
  assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
  return result;
}

test('reviewed tier reaches physical markdown, preview and staged render without rewriting the original', () => {
  const root=initializedFixture(true),libraryId=config(root).libraryId;
  const text='我说这份笔记由我整理。',safe='群聊笔记',anchors={schema:2,event:text,attitude:'',details:[],warm:'我整理了笔记。',keywords:{event:safe,attitude:''}};
  const prior=mem('synthetic-tier',text,1,{anchors,mentions:[],selectedCount:0});
  const draft={schema:3,events:[{memory:prior}]};
  const entry=admitAnchors(prior,draft,{accept:true,anchorChecks:[{eventIndex:0,ok:true}]},{libraryId});
  publishSeed(root,[entry]);const author='synthetic-test',reason='synthetic attribution correction';
  setReconstruction(root,{enabled:true,automatic:false,author,reason});
  setAnchorTier(root,entry.id,{sourceHash:semanticHash(entry),tier:'cold',author,reason});
  const file=path.join(root,'库/②模糊/②模糊.md');
  const checkText=content=>{assert.ok(content.includes(safe));assert.ok(!content.includes(text));assert.ok(!content.includes(anchors.warm));};
  checkText(fs.readFileSync(file,'utf8'));
  checkText(cli(root,'render-2',['--seed','7']).stdout);
  cli(root,'render-2',['--out','库/②模糊/②模糊.md','--seed','7','--runtime-key','synthetic-pin-render']);
  checkText(fs.readFileSync(file,'utf8'));
  const original=JSON.parse(fs.readFileSync(path.join(root,'库/②模糊/条目.jsonl'),'utf8').trim());
  assert.equal(original.text,text);assert.equal(original.selectedCount,1);
  const view=composeView({entries:[original],now:NOW,seed:7,countPicks:true,granularity:reconstructionStore(root)});
  checkText(renderView(view.view,NOW));
  assert.equal(original.selectedCount,2);assert.equal(original.text,text);
});

test('a withdrawn memory is absent from active markdown, topic and shard reads while its ledger and archived publication survive',()=>{
  const root=initializedFixture(true),libraryId=config(root).libraryId;
  const hot='我认错了月球照片。',warm='我认错月球。',cold='月球';
  const raw=mem('withdraw-me',hot,1,{anchors:{schema:2,event:hot,attitude:'',details:[],warm,keywords:{event:cold,attitude:''}},mentions:[],selectedCount:0});
  const entry=admitAnchors(raw,{schema:3,events:[{memory:raw}]},{accept:true,reason:'synthetic'},{libraryId});
  const keep=mem('keep-me','山里的积雪还没化。',1,{mentions:[],selectedCount:0});
  publishSeed(root,[entry,keep]);
  setReconstruction(root,{enabled:false,automatic:false,author:'test',reason:'synthetic'});
  const ledger=path.join(root,'库/②模糊/条目.jsonl'),before=fs.readFileSync(ledger),original=published(root);
  const options={sourceHash:semanticHash(entry),author:'test',reason:'the speaker was another group member',tier:'hidden'};
  const preview=setAnchorTier(root,entry.id,{...options,preview:true});assert.equal(preview.representationId,null);
  assert.deepEqual(published(root).view,original.view);
  const decision=setAnchorTier(root,entry.id,options);assert.ok(decision.decisionId);assert.ok(setAnchorTier(root,entry.id,options).unchanged);
  const b=published(root),control={...keep},rows=[{...entry},control];
  assert.throws(()=>locateEntry(root,b,entry.id),e=>e.code==='NOT_FOUND');
  assert.equal(locateEntry(root,b,keep.id).text,keep.text);assert.equal(locateEntry(root,original,entry.id).entryId,entry.id);
  assert.ok(!JSON.stringify(b.view).includes(entry.id));assert.ok(!JSON.stringify(b.view).includes(cold));
  assert.equal(locateByTopic(root,b,cold).entries.length,0);
  for(let i=0;i<b.view.shards.count;i++)assert.ok(locateShard(root,b,i).every(e=>e.entryId!==entry.id));
  for(const days of [0,4,10])assert.ok(!published(root,{now:NOW+days*DAY,topic:cold}).files['库/②模糊/②模糊.md'].includes(cold));
  assert.ok(!cli(root,'render-2',['--seed','7','--json']).stdout.includes(entry.id));
  cli(root,'render-2',['--out','库/②模糊/②模糊.md','--seed','7','--no-writeback','--runtime-key','withdrawn-render']);
  assert.ok(!fs.readFileSync(path.join(root,'库/②模糊/②模糊.md'),'utf8').includes(cold));
  composeView({entries:rows,now:NOW,seed:7,countPicks:true,granularity:reconstructionStore(root)});
  assert.equal(rows[0].selectedCount,0);assert.equal(control.selectedCount,1);
  assert.deepEqual(fs.readFileSync(ledger),before);
  setAnchorTier(root,entry.id,{...options,tier:null});
  assert.equal(locateEntry(root,published(root),entry.id).entryId,entry.id);
});

test('actual initialize builds a view from existing entries and keeps read-time time, topic and budget behavior', () => {
  const root = initializedFixture(), bundle = published(root, {now: NOW + 10 * DAY, budgetChars: 80});
  assert.equal(bundle.view.schema, 2);
  assert.equal(bundle.viewMeta.reason, 'initial-from-entries');
  assert.equal(bundle.viewRender.budgetChars, 80);
  assert.match(body(root, NOW + 10 * DAY), /前阵子，/);
  assert.equal(locateByTopic(root, bundle, 'alpha').entries[0].entryId, 'e1');
});

test('actual changeWorkspace preserves the existing view and shard references', () => {
  const root = initializedFixture(), before = published(root), workspace = path.join(root, 'external-project');
  fs.mkdirSync(workspace);
  const result = changeWorkspace(root, {action: 'add', id: 'alpha-external', workspaceRoot: workspace, factRoot: workspace, projectId: 'alpha-external'});
  assert.ok(result.workspaces.some(w => w.id === 'alpha-external'));
  const after = published(root);
  assert.equal(after.viewMeta.mode, 'inherit');
  assert.deepEqual(after.view, before.view);
  assert.equal(locateByTopic(root, after, 'alpha').entries[0].entryId, 'e1');
});

test('actual suspend CLI preserves the view while suspending the reflection', () => {
  const root = initializedFixture(true), before = published(root), file = path.join(root, '_状态/运行时/reflections.json');
  const registry = readJson(file); registry.patterns['view-check'] = {key: 'view-check', version: 1, status: 'active'}; save(file, registry);
  save(path.join(root, '_状态/适应层.md'), '# 适应层\n<!-- reflection view-check@1 -->\n');
  cli(root, 'persona-runtime', ['suspend', 'view-check']);
  assert.equal(readJson(file).patterns['view-check'].status, 'suspended');
  assert.doesNotMatch(fs.readFileSync(path.join(root, '_状态/适应层.md'), 'utf8'), /reflection view-check@/);
  assert.equal(published(root).viewMeta.mode, 'inherit');
  assert.deepEqual(published(root).view, before.view);
});

test('actual staged render CLI rebuilds the view and is idempotent under its stable runtime key', () => {
  const root = initializedFixture(true), args = ['--out', '库/②模糊/②模糊.md', '--seed', '17', '--no-writeback', '--runtime-key', 'view-contract-cli'];
  cli(root, 'render-2', args);
  const first = pointer(root), bundle = published(root, {now: NOW + 10 * DAY});
  assert.equal(bundle.view.schema, 2);
  assert.equal(bundle.viewMeta.mode, 'rebuild');
  assert.match(bundle.files['库/②模糊/②模糊.md'], /前阵子，/);
  assert.equal(locateByTopic(root, bundle, 'alpha').entries[0].entryId, 'e1');
  cli(root, 'render-2', args);
  assert.deepEqual(pointer(root), first);
});

test('legacy relative wording is scoped as historical speech across days without rewriting the original text', () => {
  const text = '今天一整天在修边界，他说有点累，我却觉得值得';
  const anchor = NOW - DAY;
  assert.equal(memoryTimeText(text, anchor, NOW), '昨天的原话：' + text);
  assert.equal(memoryTimeText(text, anchor, NOW + 3 * DAY), '几天前的原话：' + text);
  assert.equal(memoryTimeText(text, anchor, NOW + 10 * DAY), '前阵子的原话：' + text);
  assert.equal(memoryTimeText(text, anchor, NOW + 40 * DAY), '旧记录原话：' + text);
  assert.equal(text, '今天一整天在修边界，他说有点累，我却觉得值得');
});

test('relative words inside balanced quotations keep their literal meaning and do not suppress the outer event date', () => {
  for (const quoted of ['“今天开始”', '「昨天开始」', '『前天开始』', '‘刚才开始’', '"上周开始"', "'最近开始'", '`3天前`', '“他说「今天开始」”', '"他说\\"昨天\\"开始"']) {
    const text = '他问' + quoted + '是什么意思，我回答了';
    assert.equal(memoryTimeText(text, NOW - DAY, NOW), '昨天，' + text, quoted);
    assert.equal(hasRelativeTimeWord(text), true, '新草稿的禁相对词规则未被兼容投影放宽');
  }
});

test('unquoted words outside a quotation and unmatched quotations still receive historical scope', () => {
  for (const text of ['昨天，他问“今天开始吗”', '他说“今天要开始', "I don't know 今天要不要开始", '“他说「今天开始”']) {
    assert.equal(memoryTimeText(text, NOW - DAY, NOW), '昨天的原话：' + text);
  }
});

test('legacy yesterday and hour offsets are not guessed from an unrelated occurrence timestamp', () => {
  for (const word of ['今天', '昨天', '前天', '前两天', '前阵子', '刚刚', '刚才', '上周', '这周', '本周', '最近', '几天前', '3天前', '2 小时前']) {
    const text = word + '，他把这件事又提了一遍';
    assert.equal(memoryTimeText(text, NOW - 5 * DAY, NOW), '几天前的原话：' + text);
  }
});

test('invalid and future anchors remain visibly invalid rather than converting legacy words into a plausible date', () => {
  const text = '今天刚弄好';
  assert.equal(memoryTimeText(text, 'bad-time', NOW), '（时间戳无效）原话：' + text);
  assert.equal(memoryTimeText(text, NOW + DAY, NOW), '（时间戳在未来）原话：' + text);
  assert.equal(memoryTimeText(text, NOW, NaN), '（当前时间无效）原话：' + text);
});

test('schema1 and schema2 snapshots use the shared projection regardless of the old relative flag, without mutating the snapshot', () => {
  for (const schema of [1, 2]) {
    for (const relative of [true, false, undefined]) {
      const text = '今天一整天在核对边界';
      const view = {schema, at: NOW, items: [{text, direction: '亮', occurredAt: iso(NOW - DAY), relative}], about: ['他问过“今天”指哪一天']};
      const before = JSON.stringify(view);
      const out = renderView(view, NOW);
      assert.match(out, /^- 昨天的原话：今天一整天在核对边界$/mu);
      assert.equal(view.items[0].direction,'亮');
      assert.ok(out.includes('- 他问过“今天”指哪一天'), '画像不加事件时间投影');
      assert.equal(JSON.stringify(view), before);
    }
  }
});

test('topic pool reads apply legacy scoping to newly selected candidates as well as initial items', () => {
  const root = fixture(), entries = [mem('legacy', '今天把 alpha 缺口核清了', 30), mem('plain', 'beta 预算接上了', 2)];
  publishSeed(root, entries);
  const first = pointer(root);
  const out = published(root, {now: NOW, topic: 'alpha'});
  assert.equal(out.viewRender.poolUsed, true);
  assert.match(out.files['库/②模糊/②模糊.md'], /昨天的原话：今天把 alpha 缺口核清了/);
  assert.deepEqual(pointer(root), first);
});

test('actual legacy preview shares the projection and leaves the entry ledger byte-for-byte unchanged', () => {
  const entry = mem('legacy-preview', '今天一整天在确认边界', 30), root = fixture({entries: [entry]});
  fs.cpSync(path.join(ROOT, '_状态/tools'), path.join(root, '_状态/tools'), {recursive: true});
  const file = path.join(root, '库/②模糊/条目.jsonl'), before = fs.readFileSync(file);
  const result = cli(root, 'render-2', ['--seed', '17']);
  assert.ok(result.stdout.includes(memoryTimeText(entry.text, entry.occurredAt, Date.now())));
  assert.deepEqual(fs.readFileSync(file), before);
});

test('actual staged render preserves source text while the published view and CLI use the same historical scope', () => {
  const root = initializedFixture(true), entry = mem('legacy-staged', '今天把这个边界补齐了', 30);
  const file = path.join(root, '库/②模糊/条目.jsonl');
  save(file, JSON.stringify(entry) + '\n');
  const before = fs.readFileSync(file);
  cli(root, 'render-2', ['--out', '库/②模糊/②模糊.md', '--seed', '17', '--no-writeback', '--runtime-key', 'legacy-relative-cli']);
  const expected = memoryTimeText(entry.text, entry.occurredAt, Date.now());
  assert.ok(fs.readFileSync(path.join(root, '库/②模糊/②模糊.md'), 'utf8').includes(expected));
  assert.ok(published(root).files['库/②模糊/②模糊.md'].includes(expected));
  assert.deepEqual(fs.readFileSync(file), before);
});

test('ordinary memories keep the existing time projection and quoted content remains unchanged after one month', () => {
  const ordinary = '他把这件事做完了，我挺欣慰';
  assert.equal(memoryTimeText(ordinary, NOW - DAY, NOW), '昨天，' + ordinary);
  assert.equal(memoryTimeText(ordinary, NOW - DAY, NOW + 40 * DAY), ordinary);
  const quoted = '他问“今天与昨天有什么区别”，我答了';
  assert.equal(memoryTimeText(quoted, NOW - DAY, NOW + 40 * DAY), quoted);
});

test('natural language preserves calendar-day order across the first week',async()=>{
  const {timeWord}=await import('../tools/time-word.mjs');
  const date=d=>new Date(2030,4,d,12).getTime();
  for(const [d,term] of [[1,'昨天'],[2,'前两天'],[3,'前两天'],[4,'几天前'],[7,'几天前'],[8,'前阵子']])assert.equal(timeWord(date(15-d),date(15)),term);
});

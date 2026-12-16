/**
 * memory-selection.test.mjs —— R6/R7：选择、预算、覆盖簇与发布视图
 *
 * 这些测试只碰纯函数：memory-select.mjs 的打分与选择、view.mjs 的投影与渲染。
 * 不碰文件系统，不碰真实库，不依赖宿主。事务与发布指针的完整性另有 runtime 测试。
 *
 * 每条断言对应执行单第三阶段的一项验收，注释里写明是哪一项。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  selectMemories, selectBudgeted, scoreMemories, baseScore, makeRng, charCount,
  TOPIC_BONUS, CHAR_BUDGET, makeTopicScorer, mentionScore, MENTION_CAP,
} from '../tools/memory-select.mjs';
import {
  buildView, renderPlan, renderView, rankCandidates, coverageOf, buildShards, shardOf,
  POOL_MAX, COVERAGE_MAX, COVERAGE_PER_CLUSTER, VIEW_SCHEMA, SHARD_SIZE, SHARD_SCHEMA,
} from '../tools/runtime/view.mjs';

const NOW = Date.parse('2026-10-21T12:00:00+08:00');
const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();

test('ACT-R uses each dated mention at the supplied clock, with legacy fallback and a bounded score',()=>{
  const score=mentions=>mentionScore({mentions},NOW);
  const hours=[24,72,120];
  const expected=Math.log1p(hours.reduce((s,t)=>s+1/Math.sqrt(t),0))/Math.log1p(MENTION_CAP);
  assert.equal(score(hours.map(h=>iso(NOW-h*HOUR))),expected);
  assert.equal(score(['bad',null,iso(NOW-HOUR)]),score([iso(NOW)]));
  assert.equal(score(['bad',null]),Math.log1p(2)/Math.log1p(MENTION_CAP));
  assert.equal(score(Array(20).fill(NOW)),1);
  assert.equal(score([]),0);
});

function mem(id, text, ageHours, extra = {}) {
  const at = iso(NOW - ageHours * HOUR);
  return {
    id, text, type: 'shi', arousal: '中', direction: '中',
    createdAt: at, lastSeen: at, occurredAt: at, ...extra,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// R6-1 · 主题是加法，不是替代
// ───────────────────────────────────────────────────────────────────────────

test('topic bonus is bounded and the base score is untouched by it', () => {
  const e = mem('a', '记忆容量与多线路由的主题索引做完了，字符预算也接上', 48);
  const plain = scoreMemories([e], NOW)[0];
  const themed = scoreMemories([e], NOW, { topic: '记忆容量与多线路由' })[0];

  // 基础分与唤醒分逐位相同：主题不参与、也不替换原来的五项。
  assert.equal(themed.base, plain.base);
  assert.equal(themed.wake, plain.wake);
  assert.ok(themed.topic >= 0 && themed.topic <= TOPIC_BONUS.max, '主题奖励必须落在 [0, max]');
  assert.equal(themed.total, themed.base + themed.wake + themed.topic);
  assert.equal(plain.topic, 0);
  assert.equal(e.text, '记忆容量与多线路由的主题索引做完了，字符预算也接上', '打分不改正文');
});

test('an unrelated memory keeps exactly its old score when a topic is present', () => {
  const off = mem('b', '周末去山里走了走，风大，回来睡得早', 30);
  const plain = scoreMemories([off], NOW)[0];
  const themed = scoreMemories([off], NOW, { topic: '记忆容量与多线路由' })[0];
  assert.equal(themed.topic, 0, '没命中就没有奖励，不是给个底分');
  assert.equal(themed.total, plain.total);
});

test('strong topical hits cannot starve the rest of the pool of slots', () => {
  // 30 条强相关 + 5 条无关；相关条目都在刷新窗口之外，避免刷新通道占满名额。
  const entries = [
    ...Array.from({ length: 30 }, (_, i) =>
      mem('rel' + i, `记忆容量与多线路由第${i}次排查，主题索引和字符预算都过了`, 30 + i)),
    ...Array.from({ length: 5 }, (_, i) =>
      mem('off' + i, `周末去山里走了走，风很大，回来睡得早，第${i}回`, 40 + i)),
  ];
  const picked = selectMemories(entries, 11, NOW, { rng: makeRng(7), topic: '记忆容量与多线路由的主题索引与字符预算' });
  assert.equal(picked.length, 11);
  const off = picked.filter((p) => p.topic === 0);
  assert.ok(off.length >= 1, `未命中主题的条目必须仍有名额，实际 ${off.length}`);
  // 同时强相关条目确实占了多数 —— 奖励生效，而不是被探索名额架空。
  assert.ok(picked.filter((p) => p.topic > 0).length >= 9);
});

test('topic weighting only reorders candidates, never rewrites their identity fields', () => {
  const a = mem('a', '记忆容量与多线路由的主题索引做完了', 100, {
    incidentId: 'inc-1', attitudeVersion: 2, revisionOf: 'prev-1', sourceSession: 'session-abc',
  });
  const b = mem('b', '周末去山里走了走，风很大', 100);
  const view = buildView({ picked: [], about: [], now: NOW, pool: [a, b] });
  const ranked = rankCandidates(view, '记忆容量与多线路由');
  assert.equal(ranked[0].entryId, 'a');
  assert.equal(ranked[0].incidentId, 'inc-1');
  assert.equal(ranked[0].attitudeVersion, 2);
  assert.equal(ranked[0].revisionOf, 'prev-1');
  assert.equal(ranked[0].sourceSession, 'session-abc');
  assert.equal(ranked[0].text, '记忆容量与多线路由的主题索引做完了');
});

test('same generation, same clock, same seed reproduces the same selection', () => {
  const entries = Array.from({ length: 40 }, (_, i) =>
    mem('m' + i, `第${i}次回归：${i % 3 === 0 ? '记忆容量' : '别的事情'}`, 10 + (i * 7) % 60));
  const args = { rng: makeRng(1234), topic: '记忆容量' };
  const first = selectMemories(entries, 11, NOW, { ...args, rng: makeRng(1234) });
  const second = selectMemories(entries, 11, NOW, { ...args, rng: makeRng(1234) });
  assert.deepEqual(first.map((p) => p.entry.id), second.map((p) => p.entry.id));
});

// ───────────────────────────────────────────────────────────────────────────
// R6-2 · 字符预算
// ───────────────────────────────────────────────────────────────────────────

test('the character budget drops whole entries and never truncates one', () => {
  const long = Array.from({ length: 9 }, (_, i) => mem('L' + i, '字'.repeat(100), 1));
  const sel = selectBudgeted({ entries: long, about: [], k: 9, now: NOW, rng: () => 0.5 });

  assert.equal(sel.diagnostics.mode, 'budgeted');
  assert.equal(CHAR_BUDGET.total,800);
  assert.equal(sel.picked.length, 8, '800 / 100 = 8 条整条');
  assert.equal(sel.diagnostics.omittedByBudget, 1);
  assert.equal(sel.diagnostics.omittedIds.length, 1);
  assert.deepEqual(sel.diagnostics.chars, { events: 800, about: 0, total: 800 });
  for (const p of sel.picked) assert.equal(p.entry.text.length, 100, '正文必须原样保留');
  assert.match(sel.diagnostics.countedAs, /Unicode 码点/);
});

test('a portrait over budget is reported, not silently deleted', () => {
  const about = [{ text: '像'.repeat(4500) }];
  const entries = [mem('x', '一条普通经历', 5)];
  const sel = selectBudgeted({ entries, about, k: 11, now: NOW, rng: makeRng(1) });

  assert.equal(sel.picked.length, 0, '画像占满预算时事件零条');
  assert.equal(sel.diagnostics.overBudget, 'about');
  assert.equal(sel.diagnostics.chars.about, 4500);
  assert.equal(sel.diagnostics.omittedByBudget, 1);
  assert.equal(about[0].text.length, 4500, '画像一个字都不改');
});

test('charCount counts code points, not UTF-16 units', () => {
  assert.equal(charCount('ab'), 2);
  assert.equal(charCount('🧪'), 1, '代理对算一个字');
  assert.equal(charCount('记忆容量'), 4);
  assert.equal(charCount(''), 0);
  assert.equal(charCount(null), 0);
});

test('the renderer re-checks the same budget and reports what it dropped', () => {
  const many = Array.from({ length: 11 }, (_, i) =>
    mem('p' + i, '句'.repeat(500), 5 + i));
  const view = buildView({ picked: many.map((entry) => ({ entry })), about: [{ text: '像'.repeat(100) }], now: NOW, pool: many });
  const plan = renderPlan(view, NOW, { topic: '句' });

  assert.equal(plan.diagnostics.budgetChars, CHAR_BUDGET.total);
  assert.ok(plan.diagnostics.chars.total <= CHAR_BUDGET.total);
  assert.ok(plan.diagnostics.omittedByBudget > 0, '超预算必须报出来');
  assert.equal(plan.diagnostics.countedAs, 'Unicode 码点；只数正文 text，不含时间词、方向标记与列表符号');
  // 预算裁掉的是整条，不是正文里的半句。
  for (const item of plan.items) assert.equal(item.text.length, 500);
});

// ───────────────────────────────────────────────────────────────────────────
// R6-3 · 超过候选池容量后，旧工作线仍可定位
// ───────────────────────────────────────────────────────────────────────────

test('coverage keeps an old work line that the time-ordered pool drops', () => {
  const old = Array.from({ length: 300 }, (_, i) =>
    mem('old' + i, `那本长篇第${i}章还在改，人物的动机终于立住了`, 24 * 200 + i));
  const fresh = Array.from({ length: 120 }, (_, i) =>
    mem('new' + i, `今天在做记忆容量的第${i}个回归，路由和预算都跑通了`, i * 0.5));

  const view = buildView({ picked: [], about: [], now: NOW, pool: [...fresh, ...old] });

  // 时间倒序的 pool 一条旧工作线都没有 —— 这正是下面要修的病灶。
  assert.equal(view.pool.length, POOL_MAX);
  assert.equal(view.pool.filter((x) => String(x.entryId).startsWith('old')).length, 0);
  assert.equal(view.poolTruncated, true);

  // 覆盖簇把它留住了。
  const kept = view.coverage.filter((x) => String(x.entryId).startsWith('old'));
  assert.ok(kept.length >= 1, '旧工作线必须还在同一发布代的候选里');
  assert.ok(view.coverage.length <= COVERAGE_MAX * COVERAGE_PER_CLUSTER, '覆盖总量必须有界');
  assert.equal(view.coverageDropped > 0, true, '压缩比要能看见');
  // 覆盖簇不是全量拷贝：总量远小于库。
  assert.ok(view.coverage.length < fresh.length + old.length);
});

test('coverage groups near-duplicates into one cluster and keeps bounded representatives', () => {
  const same = `记忆容量的主题索引和字符预算，路由也通了`;
  const pool = Array.from({ length: 50 }, (_, i) => mem('s' + i, `${same}，第${i}回`, i));
  const cov = coverageOf(pool);
  assert.equal(cov.clusters, 1, '同一摊叙述应聚成一簇');
  assert.equal(cov.entries.length, COVERAGE_PER_CLUSTER);
  assert.equal(cov.dropped, 47, '50 条里 3 条进代表，其余按容量计代价');
});

test('coverage is capped: new content never evicts the oldest representatives', () => {
  // 每条都是互不相似的随机汉字序列 → 每条自成一簇，撞到上限后新内容只能被丢。
  const rand = (i) => Array.from({ length: 10 }, (_, k) =>
    String.fromCharCode(0x4e00 + ((i * 7919 + k * 104729) % 20902))).join('');
  const pool = Array.from({ length: COVERAGE_MAX + 20 }, (_, i) => mem('u' + i, rand(i), i));
  const cov = coverageOf(pool);
  assert.equal(cov.clusters, COVERAGE_MAX);
  assert.equal(cov.entries.length, COVERAGE_MAX);
  assert.equal(cov.dropped, 20);
  // 触顶时保留的是较早（时间倒序更靠前… 即更新）的那些，不因后续内容换掉。
  assert.equal(cov.entries[0].id, 'u0');
});

// ───────────────────────────────────────────────────────────────────────────
// R6-4 / R6-6 · 投影保留身份与版本；发布代完整
// ───────────────────────────────────────────────────────────────────────────

test('candidate projection keeps entryId, incidentId, attitude version and absolute anchor', () => {
  const v1 = mem('e1', '同一件事的旧态度', 20, { incidentId: 'inc-9', attitudeVersion: 1 });
  const v2 = mem('e2', '同一件事的新态度', 10, {
    incidentId: 'inc-9', attitudeVersion: 2, revisionOf: 'e1', sourceSession: 'session-x',
  });
  const view = buildView({ picked: [{ entry: v2 }], about: [], now: NOW, pool: [v1, v2] });

  for (const item of [...view.items, ...view.pool]) {
    assert.ok('entryId' in item);
    assert.ok('incidentId' in item);
    assert.ok('attitudeVersion' in item);
    assert.ok('occurredAt' in item, '候选要带绝对时间锚，读取端才算得出时间词');
  }
  const versions = view.pool.filter((x) => x.incidentId === 'inc-9').map((x) => x.attitudeVersion).sort();
  assert.deepEqual(versions, [1, 2], '新旧态度并存，不是覆盖');
  assert.equal(view.schema, VIEW_SCHEMA);
});

test('selection diagnostics travel with the published view', () => {
  const entries = [mem('a', '一条经历', 3)];
  const sel = selectBudgeted({ entries, about: [], k: 11, now: NOW, rng: makeRng(3) });
  const view = buildView({ picked: sel.picked, about: [], now: NOW, pool: entries, diagnostics: { ...sel.diagnostics, seed: 99 } });

  assert.equal(view.selection.mode, 'budgeted');
  assert.equal(view.selection.seed, 99);
  assert.equal(view.selection.selected, 1);
  assert.equal(view.selection.countedAs, sel.diagnostics.countedAs);
});

// ───────────────────────────────────────────────────────────────────────────
// R7 · 旧 bundle 兼容与损坏诊断
// ───────────────────────────────────────────────────────────────────────────

test('a legacy view without pool or coverage still renders its items byte for byte', () => {
  const legacy = {
    schema: 1, at: NOW,
    items: [{ text: '旧条目', direction: '中', occurredAt: '2026-10-19T10:00:00+08:00', relative: false }],
    about: ['一句画像'],
  };
  const out = renderView(legacy, NOW, { topic: '任何主题' });
  assert.match(out, /旧条目/);
  assert.match(out, /一句画像/);
  const plan = renderPlan(legacy, NOW, { topic: '任何主题' });
  assert.equal(plan.diagnostics.poolUsed, false, '没有池就不假装用了池');
  assert.equal(plan.diagnostics.viewSchema, 1);
});

test('a damaged coverage array is rejected instead of being silently ignored', () => {
  const broken = {
    schema: VIEW_SCHEMA, at: NOW, items: [], about: [], pool: [], coverage: { not: 'an array' },
  };
  assert.throws(() => renderView(broken, NOW), /incomplete view: coverage/);
});

test('switching topic and switching back does not manufacture or lose entries', () => {
  const a = mem('a', '记忆容量与多线路由的索引', 40);
  const b = mem('b', '周末去山里走了走', 40);
  const view = buildView({ picked: [], about: [], now: NOW, pool: [a, b] });

  const topicA = '记忆容量与多线路由';
  const topicB = '山里散步';
  const firstA = renderView(view, NOW, { topic: topicA });
  const atB = renderView(view, NOW, { topic: topicB });
  const secondA = renderView(view, NOW, { topic: topicA });

  assert.equal(firstA, secondA, 'A→B→A 必须回到同一正文');
  assert.notEqual(firstA, atB);
  // 渲染是纯函数：同一个 view 反复读，候选总量不变。
  assert.equal(view.pool.length, 2);
});

test('reading with a reader clock keeps the stored absolute anchor intact', () => {
  // 正文自己不带相对时间词，时间词由读取端的钟算。
  const e = mem('a', '一条在山里走的事', 20);
  const view = buildView({ picked: [{ entry: e }], about: [], now: NOW, pool: [e] });
  const before = JSON.stringify(view);

  const sameDay = renderView(view, NOW);
  assert.match(sameDay, /昨天，一条在山里走的事/);

  renderView(view, NOW + 10 * 24 * HOUR);
  assert.equal(JSON.stringify(view), before, '读取不能回写快照');

  const later = renderView(view, NOW + 10 * 24 * HOUR);
  assert.match(later, /前阵子，一条在山里走的事/, '跨日之后时间词必须重算');
  // 快照里的绝对锚点一个字都没动。
  assert.equal(view.items[0].occurredAt, iso(NOW - 20 * HOUR));
});

// ───────────────────────────────────────────────────────────────────────────
// M2 · 探索保底必须接在实际读取路径上，不能只活在辅助函数里
// ───────────────────────────────────────────────────────────────────────────

test('the reader path itself keeps explore slots, not just the selector', () => {
  const rel = Array.from({ length: 30 }, (_, i) => mem('r' + i, `记忆容量与多线路由第${i}次排查`, 3));
  const off = Array.from({ length: 5 }, (_, i) => mem('o' + i, `周末去山里走了走，风很大，第${i}回`, 3));
  const view = buildView({ picked: [], about: [], now: NOW, pool: [...rel, ...off] });

  // 纯选择器能保住名额（上一轮已验）。
  const picked = selectMemories(rel.concat(off), 11, NOW, { rng: makeRng(7), topic: '记忆容量与多线路由' });
  assert.ok(picked.filter((p) => p.topic === 0).length >= 1);

  // 实际读取路径（published → renderPlan → rankCandidates）也必须保住。
  const plan = renderPlan(view, NOW, { topic: '记忆容量与多线路由' });
  assert.equal(plan.items.length, 11);
  const offCount = plan.items.filter((it) => !it.text.includes('记忆容量')).length;
  assert.ok(offCount >= 1, `读取端必须留探索名额，实际 ${offCount}`);
  assert.ok(plan.diagnostics.explore.offTopic >= 1, '诊断要报出实际留了几条未命中');
  assert.ok(Number.isInteger(plan.diagnostics.explore.seed), '探索的种子要能记录并重放');
});

test('reader exploration replays from the same view, topic and seed', () => {
  const rel = Array.from({ length: 20 }, (_, i) => mem('r' + i, `记忆容量与多线路由第${i}次`, 3));
  const off = Array.from({ length: 8 }, (_, i) => mem('o' + i, `山里散步第${i}回`, 3));
  const view = buildView({ picked: [], about: [], now: NOW, pool: [...rel, ...off] });
  const one = renderPlan(view, NOW, { topic: '记忆容量与多线路由', seed: 4242 }).items.map((x) => x.entryId);
  const two = renderPlan(view, NOW, { topic: '记忆容量与多线路由', seed: 4242 }).items.map((x) => x.entryId);
  assert.deepEqual(one, two);
  // 换主题不写库、不增经历：渲染是纯函数，published 候选一个字都不长。
  const before = JSON.stringify(view);
  renderPlan(view, NOW, { topic: '山里散步' });
  assert.equal(JSON.stringify(view), before);
});

// ───────────────────────────────────────────────────────────────────────────
// M3 · 互异新主题压满后，孤立的旧工作线仍要被覆盖
// ───────────────────────────────────────────────────────────────────────────

test('an isolated old work line survives when every newer topic is distinct', () => {
  // 80 条互不相似的新主题 + 1 条很早的独立旧线（时间倒序时它排在最后）。
  const rand = (i) => Array.from({ length: 10 }, (_, k) =>
    String.fromCharCode(0x4e00 + ((i * 7919 + k * 104729) % 20902))).join('');
  const fresh = Array.from({ length: 80 }, (_, i) => mem('n' + i, rand(i), i));
  const old = mem('old-1', '半年还在写的那本长篇，卡在人物动机上', 24 * 200);
  const view = buildView({ picked: [], about: [], now: NOW, pool: [...fresh, old] });

  assert.equal(view.pool.filter((x) => x.entryId === 'old-1').length, 0, '时间倒序池里没有它');
  assert.ok(view.coverage.some((x) => x.entryId === 'old-1'), '时间轴分层覆盖必须给旧线留代表');

  const out = renderView(view, NOW, { topic: '那本长篇人物动机' });
  assert.match(out, /那本长篇/, '按它的主题读，必须能读出这条旧线');
});

test('coverage truncation reaches the renderer diagnostics', () => {
  const rand = (i) => Array.from({ length: 10 }, (_, k) =>
    String.fromCharCode(0x4e00 + ((i * 7919 + k * 104729) % 20902))).join('');
  const pool = Array.from({ length: 200 }, (_, i) => mem('u' + i, rand(i), i));
  const cov = coverageOf(pool);
  assert.ok(cov.dropped > 0, '有界覆盖一定有代价，要能看见');
  assert.ok(cov.bands <= COVERAGE_MAX);

  const view = buildView({ picked: [], about: [], now: NOW, pool });
  assert.equal(view.coverageTruncated, true);
  const plan = renderPlan(view, NOW, { topic: '任何主题' });
  assert.equal(plan.diagnostics.coverageTruncated, true);
  assert.equal(plan.diagnostics.coverageDropped, view.coverageDropped);
});

// ───────────────────────────────────────────────────────────────────────────
// M4 · 新证据的显式可选多主题关联
// ───────────────────────────────────────────────────────────────────────────

test('an explicit topic link works even when the text never contains the title', () => {
  const linked = mem('t1', '那天把三件事的先后理顺了', 10, { topics: ['记忆容量与多线路由'] });
  const plain = mem('t2', '那天把三件事的先后理顺了', 10);
  const view = buildView({ picked: [], about: [], now: NOW, pool: [linked, plain] });

  const proj = view.pool.find((x) => x.entryId === 't1');
  assert.deepEqual(proj.topics, ['记忆容量与多线路由']);

  const ranked = rankCandidates(view, '记忆容量与多线路由');
  assert.equal(ranked[0].entryId, 't1', '正文不含标题，靠显式关联也要能命中');
});

test('entries without an explicit link keep unknown instead of guessing', () => {
  const e = mem('no-topic', '一条老经历', 10);
  const view = buildView({picked: [], about: [], now: NOW, pool: [e] });
  assert.equal(view.pool[0].topics, null);
});

// ───────────────────────────────────────────────────────────────────────────
// M2-R · 探索名额要补满，而且不能只在「无关子池」里抽
// ───────────────────────────────────────────────────────────────────────────

test('M2-R: unrelated candidates never cost a slot, whatever their count', () => {
  const rel = Array.from({ length: 30 }, (_, i) =>
    mem('r' + i, `记忆容量与多线路由第${i}次排查，主题索引和预算都过了`, 3));
  for (const offCount of [0, 1, 2, 5]) {
    const off = Array.from({ length: offCount }, (_, i) =>
      mem('o' + i, `周末去山里走了走，风很大，第${i}回`, 3));
    const view = buildView({ picked: [], about: [], now: NOW, pool: [...rel, ...off] });
    const plan = renderPlan(view, NOW, { topic: '记忆容量与多线路由的主题索引与预算' });
    // 上一版：30 强 + 1 无关只选出 10 条（head 9 + off 1），名额白白空着。
    assert.equal(plan.items.length, 11, `无关候选 ${offCount} 条时也必须选满 11 条`);
    assert.equal(plan.diagnostics.shortfall, 0, '没有短少就不许报短少');
    if (offCount > 0) {
      assert.ok(plan.diagnostics.explore.offTopic >= 1, '硬保底至少留一条无关候选');
    }
  }
});

test('M2-R: an unrelated candidate sitting inside the head does not leave holes', () => {
  // 无关条目很新、唤醒满档 → 分数高，按分数本来就会进头部。旧版这时 rest 的 off 为空，
  // 两个探索名额直接丢掉，只选出 9 条。
  const rel = Array.from({ length: 12 }, (_, i) =>
    mem('r' + i, `记忆容量与多线路由第${i}次排查`, 40 + i, { arousal: '弱' }));
  const hot = mem('hot-off', '周末去山上住了一晚，雾很大', 1, { arousal: '刻' });
  const view = buildView({ picked: [], about: [], now: NOW, pool: [...rel, hot] });
  const plan = renderPlan(view, NOW, { topic: '记忆容量与多线路由' });
  assert.equal(plan.items.length, 11, '名额必须补满，不管无关候选落在哪');
  assert.ok(plan.items.some((it) => it.entryId === 'hot-off'), '高分无关条目本来就该在');
});

test('M2-R: candidates behind the head stay reachable across seeds', () => {
  // 30 条强相关、零无关候选。旧版只从 off 子池抽，后 21 条永远进不了抽样 ——
  // 128 个 seed 都一样。现在探索名额从「head 之外的全部候选」里按权重抽。
  const rel = Array.from({ length: 30 }, (_, i) =>
    mem('r' + i, `记忆容量与多线路由第${i}次排查`, 3));
  const view = buildView({ picked: [], about: [], now: NOW, pool: rel });
  const headOnly = new Set(renderPlan(view, NOW, { topic: '记忆容量与多线路由', seed: 1 })
    .items.slice(0, 9).map((it) => it.entryId));

  const seen = new Set();
  for (let seed = 1; seed <= 64; seed++) {
    for (const it of renderPlan(view, NOW, { topic: '记忆容量与多线路由', seed }).items) seen.add(it.entryId);
  }
  const beyond = [...seen].filter((id) => !headOnly.has(id));
  assert.ok(beyond.length > 0, 'head 之外的合法候选必须真的能被探索到，不是"理论上有概率"');
  assert.ok(seen.size > 11, '64 个 seed 合计见到的不该只是同一批 11 条');
});

test('M2-R: a tight budget reports how many were kept and why', () => {
  const many = Array.from({ length: 20 }, (_, i) => mem('p' + i, '句'.repeat(500), 3 + i));
  const view = buildView({ picked: [], about: [], now: NOW, pool: many });
  const plan = renderPlan(view, NOW, { topic: '句', budgetChars: 3200 });
  assert.ok(plan.items.length < 11);
  assert.equal(plan.diagnostics.shortfall, 11 - plan.items.length);
  assert.ok(plan.diagnostics.degraded.some((d) => d.startsWith('budget:')), '缺口的理由要能读到');
  for (const item of plan.items) assert.equal(item.text.length, 500, '整条跳过，不截半句');
});

// ───────────────────────────────────────────────────────────────────────────
// M3-R · 层内采样要含两端；同代要有按需定位通路
// ───────────────────────────────────────────────────────────────────────────

const randText = (i) => Array.from({ length: 10 }, (_, k) =>
  String.fromCharCode(0x4e00 + ((i * 7919 + k * 104729) % 20902))).join('');

test('M3-R: the oldest entry of every band is probed, at 81 and at 1024', () => {
  for (const total of [81, 512, 1024]) {
    const fresh = Array.from({ length: total - 1 }, (_, i) => mem('n' + i, randText(i), i));
    const old = mem('old-1', '半年还在写的那本长篇，卡在人物动机上', 24 * 400);
    const view = buildView({ picked: [], about: [], now: NOW, pool: [...fresh, old] });
    // 旧版按 floor(k*len/probe) 取样，层尾下标进不了样本；1024 条时最旧的工作线就此消失。
    assert.ok(view.coverage.some((x) => x.entryId === 'old-1'),
      `${total} 条时最旧的独立工作线必须被采到`);
    assert.ok(view.coverageBands <= COVERAGE_MAX);
    const out = renderView(view, NOW, { topic: '那本长篇人物动机' });
    assert.match(out, /那本长篇/, `${total} 条时按它的主题必须读得出来`);
  }
});

test('M3-R: a shard set covers the whole pool and locates by stable key', () => {
  const pool = Array.from({ length: 1024 }, (_, i) => mem('s' + i, `第${i}条互不相同的记录`, i));
  const shards = buildShards(pool, { now: NOW });

  assert.equal(shards.meta.schema, SHARD_SCHEMA);
  assert.equal(shards.meta.entries, 1024);
  assert.equal(shards.meta.count, Math.ceil(1024 / SHARD_SIZE));
  assert.equal(shards.meta.digests.length, shards.meta.count);
  assert.equal(new Set(shards.meta.digests).size, shards.meta.count, '每片有自己的摘要');

  const bodies = shards.payloads.map((p) => JSON.parse(p));
  assert.equal(bodies.reduce((a, b) => a + b.length, 0), 1024, '全池每条都要有位置，不只是代表');
  for (const n of [0, shards.meta.count - 1]) {
    const id = 's' + (n === 0 ? 0 : 1023);
    const at = shardOf(id, shards.meta.count);
    assert.ok(bodies[at].some((x) => x.entryId === id), '片号必须能由 entryId 复算出来');
  }
  // 同一份池再建一次：setId 逐字相同，不会为新发布代复制一套片。
  assert.equal(buildShards(pool, { now: NOW }).meta.setId, shards.meta.setId);
});

test('same activity takes two places across fresh and mixed draws; full fallback only if alternatives run out',()=>{
  const game=Array.from({length:5},(_,i)=>mem('game'+i,'《星舟》对局截图与阵容 '+i,1,{sourceSession:'game-session',anchors:{keywords:{event:'星舟对局'}}}));
  const other=[mem('tea','在屋里烘焙茶叶',300),mem('river','渡江看落日',400),mem('opera','请朋友听戏',500)];
  for(const age of [0,72])for(const topic of ['', '星舟']){
    const entries=[...game.map(e=>({...e,lastSeen:iso(NOW-age*HOUR)})),...other];
    const picked=selectMemories(entries,5,NOW,{rng:makeRng(31),topic});
    assert.equal(picked.length,5);
    assert.equal(picked.filter(x=>x.entry.id.startsWith('game')).length,2);
  }
  assert.equal(selectMemories(game,4,NOW,{rng:makeRng(4)}).length,4);
  const second=mem('other-game','《月影》对局出现独立转折',30,{sourceSession:'game-session'});
  assert.ok(selectMemories([...game,second],3,NOW,{rng:makeRng(1)}).some(s=>s.entry.id==='other-game'));
});

test('short same-session continuations share one seat for six hours without collapsing other sessions',()=>{
  const entry=(id,event,hours,s='group-a')=>mem(id,event,hours,{sourceSession:s,anchors:{keywords:{event}}});
  const a=entry('a','牛腩饭配白饭',1),b=entry('b','群聊报番茄牛腩饭',7);
  const count=(rows,topic='')=>selectMemories(rows,5,NOW,{rng:makeRng(11),topic}).length;
  for(const topic of ['','牛腩饭']){
    assert.equal(count([a,b],topic),1);
    assert.equal(count([a,{...b,sourceSession:'group-b'}],topic),2);
    assert.equal(count([a,{...b,occurredAt:iso(NOW-7*HOUR-1)}],topic),2);
    assert.equal(count([entry('c','刷锅接龙',3),entry('d','刷锅记账',2)],topic),1);
    assert.equal(count([entry('e','群友分享西瓜',3),entry('f','群友分享电脑',2)],topic),2);
    assert.equal(count([a,b,entry('x','露营打牌',7),entry('y','公园赏花',8)],topic),3);
  }
});

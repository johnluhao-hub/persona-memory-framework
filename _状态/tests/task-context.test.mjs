import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {
  resolve, bind, loadBinding, taskIndex, loadProjects, init, describe, topicForSession,
  resolveAndBind, packetFor, projectHits, bindingKey, suspend, adoptLegacy, negatedTasks,
  REGISTRY, SESSION_DIR,
} from '../tools/task-context.mjs';
import {createRouter, scopeLineFor} from '../tools/runtime/dsh-adapter.mjs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'task-context.mjs');
function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], {encoding: 'utf8'});
}

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'task-context-test-'));
let serial = 0;

function save(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 1));
}
const DEFAULT_TASKS = {
  'dsh-desktop': [
    ['T-0001', '大肥鱼分享包'],
    ['T-0003', '拟真人格架构（设计）'],
    ['T-0004', '人格库引擎框架（搭建）'],
    ['T-0006', '记忆容量与多工作线路由'],
  ],
};
function fixture({projects, tasks = DEFAULT_TASKS} = {}) {
  const root = path.join(TEMP, String(++serial));
  fs.mkdirSync(root, {recursive: true});
  const list = projects ?? [{projectId: 'dsh-desktop', factRoot: '.', tasksDir: '_状态/01-任务'}];
  save(path.join(root, REGISTRY), {schema: 1, projects: list});
  for (const p of list) {
    const dir = path.join(root, p.factRoot ?? '.', p.tasksDir ?? '_状态/01-任务');
    for (const [id, title] of tasks[p.projectId] ?? []) {
      const slug = title.replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
      save(path.join(dir, `${id}-${slug}.md`), `# ${id} · ${title}\n状态：测试\n`);
    }
  }
  return root;
}

test('explicit task id wins, including two parallel ranges', () => {
  const root = fixture();
  const one = resolve(root, {sessionId: 'sess-aaaaaa', text: '继续修 T-0004'});
  assert.equal(one.decision, 'explicit');
  assert.equal(one.projectId, 'dsh-desktop');
  assert.equal(one.taskId, 'T-0004');
  assert.deepEqual(one.taskSet, ['T-0004']);
  const two = resolve(root, {sessionId: 'sess-aaaaaa', text: 'T-0004 和 T-0006 一起弄'});
  assert.equal(two.decision, 'explicit');
  assert.equal(two.taskId, null);
  assert.deepEqual(two.taskSet, ['T-0004', 'T-0006']);
  assert.ok(two.candidates.every(c => c.projectId === 'dsh-desktop'));
});

test('unknown task id is reported, never guessed onto a nearby task', () => {
  const root = fixture();
  const r = resolve(root, {sessionId: 'sess-bbbbbb', text: '看看 T-0099'});
  assert.equal(r.decision, 'unknown');
  assert.match(r.note, /T-0099/);
});

test('continued binding is per session and re-reads after restart', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-cccccc', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const again = loadBinding(root, 'sess-cccccc');              // 模拟压缩/恢复后重读
  assert.equal(again.taskId, 'T-0004');
  const r = resolve(root, {sessionId: 'sess-cccccc', text: '接着刚才那个'});
  assert.equal(r.decision, 'continued');
  assert.equal(r.taskId, 'T-0004');
  assert.equal(r.projectId, 'dsh-desktop');
});

test('another session does not inherit a binding', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-dddddd', projectId: 'dsh-desktop', taskSet: ['T-0004']});
  const r = resolve(root, {sessionId: 'sess-eeeeee', text: '接着刚才那个'});
  assert.notEqual(r.decision, 'continued');
  assert.equal(r.decision, 'unknown');
});

test('a unique title match is adopted automatically; a weak or split match asks instead', () => {
  const root = fixture();
  const auto = resolve(root, {sessionId: 'sess-ffffff', text: '拟真人格架构那块'});
  assert.equal(auto.decision, 'auto');
  assert.equal(auto.taskId, 'T-0003');
  const weak = resolve(root, {sessionId: 'sess-ffffff', text: '记忆'});
  assert.equal(weak.decision, 'ambiguous');
  assert.ok(weak.candidates.length >= 1);
  const none = resolve(root, {sessionId: 'sess-ffffff', text: '今天天气不错'});
  assert.equal(none.decision, 'unknown');
});

test('same-named task in two projects is ambiguous without a project', () => {
  const root = fixture({
    projects: [
      {projectId: 'alpha', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
      {projectId: 'beta', factRoot: 'beta', tasksDir: '_状态/01-任务'},
    ],
    tasks: {alpha: [['T-0004', '甲项目引擎']], beta: [['T-0004', '乙项目引擎']]},
  });
  const r = resolve(root, {sessionId: 'sess-gggggg', text: '继续 T-0004'});
  assert.equal(r.decision, 'ambiguous');
  assert.match(r.note, /跨项目/);
  assert.equal(r.candidates.length, 2);
});

test('two agents keep independent bindings', () => {
  const root = fixture();
  bind(root, {sessionId: 'agent-one-01', projectId: 'dsh-desktop', taskSet: ['T-0004']});
  bind(root, {sessionId: 'agent-two-02', projectId: 'dsh-desktop', taskSet: ['T-0006']});
  assert.equal(loadBinding(root, 'agent-one-01').taskId, 'T-0004');
  assert.equal(loadBinding(root, 'agent-two-02').taskId, 'T-0006');
  const r = resolve(root, {sessionId: 'agent-one-01', text: '往下做'});
  assert.equal(r.taskId, 'T-0004');
});

test('binding refuses missing session, unknown task or project, and unsafe session ids', () => {
  const root = fixture();
  assert.throws(() => bind(root, {projectId: 'dsh-desktop', taskSet: ['T-0004']}), /session id/);
  assert.throws(() => bind(root, {sessionId: 'sess-hhhhhh', projectId: 'dsh-desktop', taskSet: ['T-9999']}), /not in project index/);
  assert.throws(() => bind(root, {sessionId: 'sess-hhhhhh', projectId: 'nope', taskSet: ['T-0004']}), /unknown projectId/);
  assert.throws(() => bind(root, {sessionId: '../../etc/passwd', projectId: 'dsh-desktop', taskSet: ['T-0004']}), /invalid session id/);
});

test('init registers only the current project and never invents others', () => {
  const root = path.join(TEMP, String(++serial));
  fs.mkdirSync(root, {recursive: true});
  const reg = init(root);
  assert.equal(reg.projects.length, 1);
  assert.equal(reg.projects[0].projectId, 'dsh-desktop');
  assert.equal(reg.projects[0].factRoot, '.');
  const again = init(root);
  assert.equal(again.projects.length, 1);
  assert.deepEqual(loadProjects(root).map(p => p.projectId), ['dsh-desktop']);
  assert.equal(taskIndex(root, loadProjects(root)[0]).length, 0);
});

test('topic for a bound session is the task title, and empty without a binding', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-jjjjjj', projectId: 'dsh-desktop', taskSet: ['T-0006']});
  assert.match(topicForSession(root, 'sess-jjjjjj'), /记忆容量/);
  assert.equal(topicForSession(root, 'sess-nobody'), '');
  assert.equal(topicForSession(root, '../../etc'), '');
});

test('describe states the decision without leaking repeated internal ids', () => {
  const root = fixture();
  const auto = resolve(root, {sessionId: 'sess-iiiiii', text: '拟真人格架构那块'});
  assert.match(describe(auto), /T-0003/);
  const amb = resolve(root, {sessionId: 'sess-iiiiii', text: '记忆'});
  assert.match(describe(amb), /确认一下|你说是哪个/);
  const unknown = resolve(root, {sessionId: 'sess-iiiiii', text: '随便聊聊'});
  assert.match(describe(unknown), /unknown/);
});

// ───────────────────────── R5 返工：明确目标先于延续关键词 ─────────────────────────

test('an explicit switch beats a continuation keyword (R5 counterexample)', () => {
  const tasks = {...DEFAULT_TASKS, 'dsh-desktop': [...DEFAULT_TASKS['dsh-desktop'], ['T-0007', '小说创作']]};
  const root = fixture({tasks});
  bind(root, {sessionId: 'sess-kkkkkk', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const r = resolve(root, {sessionId: 'sess-kkkkkk', text: '先不做引擎了，继续弄小说创作'});
  assert.equal(r.decision, 'auto');
  assert.equal(r.taskId, 'T-0007');
  assert.equal(r.projectId, 'dsh-desktop');
});

test('a refused target is not pulled back by 继续 when no new target exists', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-llllll', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const r = resolve(root, {sessionId: 'sess-llllll', text: '先不做引擎了，继续弄小说创作'});
  assert.equal(r.decision, 'unknown');
  assert.ok(Array.isArray(r.negated) && r.negated.some(t => t.taskId === 'T-0004'));
  assert.match(r.note, /放下/);
  // 绑定本身不被改写：否定只影响这一句的判定，不偷偷替用户解绑。
  assert.equal(loadBinding(root, 'sess-llllll').taskId, 'T-0004');
});

test('a plain continuation with no target words still continues', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-llllll2', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const r = resolve(root, {sessionId: 'sess-llllll2', text: '接着来，往下做'});
  assert.equal(r.decision, 'continued');
  assert.equal(r.taskId, 'T-0004');
});

test('project name or alias disambiguates the same task id across projects (R5 counterexample)', () => {
  const root = fixture({
    projects: [
      {projectId: 'alpha', name: '甲项目', aliases: ['阿尔法'], factRoot: 'alpha', tasksDir: '_状态/01-任务'},
      {projectId: 'beta', name: '乙项目', aliases: ['贝塔'], factRoot: 'beta', tasksDir: '_状态/01-任务'},
    ],
    tasks: {alpha: [['T-0001', '引擎搭建']], beta: [['T-0001', '小说连载']]},
  });
  const byId = resolve(root, {sessionId: 'sess-mmmmmm', text: '甲项目alpha的T-0001'});
  assert.equal(byId.decision, 'explicit');
  assert.equal(byId.projectId, 'alpha');
  assert.equal(byId.taskId, 'T-0001');
  const byAlias = resolve(root, {sessionId: 'sess-mmmmmm', text: '贝塔那边的 T-0001'});
  assert.equal(byAlias.projectId, 'beta');
  const plain = resolve(root, {sessionId: 'sess-mmmmmm', text: 'T-0001'});
  assert.equal(plain.decision, 'ambiguous');
  const hits = projectHits('甲项目alpha的T-0001', loadProjects(root));
  assert.ok(hits.some(h => h.projectId === 'alpha'));
});

test('the same session id on two platforms keeps two independent bindings', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-nnnnnn', projectId: 'dsh-desktop', taskSet: ['T-0004'], platform: 'dsh'});
  bind(root, {sessionId: 'sess-nnnnnn', projectId: 'dsh-desktop', taskSet: ['T-0006'], platform: 'zcode'});
  assert.equal(loadBinding(root, 'sess-nnnnnn', {platform: 'dsh'}).taskId, 'T-0004');
  assert.equal(loadBinding(root, 'sess-nnnnnn', {platform: 'zcode'}).taskId, 'T-0006');
  assert.equal(resolve(root, {sessionId: 'sess-nnnnnn', text: '接着来', platform: 'zcode'}).taskId, 'T-0006');
  assert.equal(resolve(root, {sessionId: 'sess-nnnnnn', text: '接着来', platform: 'dsh'}).taskId, 'T-0004');
  assert.equal(bindingKey('dsh', 'sess-nnnnnn'), 'dsh__sess-nnnnnn');
  assert.ok(fs.existsSync(path.join(root, SESSION_DIR, 'dsh__sess-nnnnnn.json')));
  assert.ok(fs.existsSync(path.join(root, SESSION_DIR, 'zcode__sess-nnnnnn.json')));
});

test('a child agent binds its own scope without touching the parent', () => {
  const root = fixture();
  bind(root, {sessionId: 'parent-aaaaaa', projectId: 'dsh-desktop', taskSet: ['T-0004']});
  bind(root, {
    sessionId: 'child-bbbbbb', projectId: 'dsh-desktop', taskSet: ['T-0006'],
    scope: 'child', parentSessionId: 'parent-aaaaaa',
  });
  assert.equal(loadBinding(root, 'parent-aaaaaa').taskId, 'T-0004');
  const child = loadBinding(root, 'child-bbbbbb');
  assert.equal(child.scope, 'child');
  assert.equal(child.parentSessionId, 'parent-aaaaaa');
  assert.match(resolve(root, {sessionId: 'child-bbbbbb', text: '接着来'}).note, /子任务/);
});

test('A → B → A keeps the right line each time', () => {
  const root = fixture();
  const s = 'sess-oooooo';
  assert.equal(resolveAndBind(root, {sessionId: s, text: '接着修 T-0004'}).binding.taskId, 'T-0004');
  assert.equal(resolve(root, {sessionId: s, text: '接着来'}).taskId, 'T-0004');
  const b = resolveAndBind(root, {sessionId: s, text: '记忆容量那块'});
  assert.equal(b.changed, true);
  assert.equal(b.binding.taskId, 'T-0006');
  assert.equal(resolve(root, {sessionId: s, text: '接着来'}).taskId, 'T-0006');
  const a = resolveAndBind(root, {sessionId: s, text: '回到人格库引擎'});
  assert.equal(a.binding.taskId, 'T-0004');
  assert.equal(resolve(root, {sessionId: s, text: '接着来'}).taskId, 'T-0004');
});

test('resolveAndBind does not write on ambiguous or unknown', () => {
  const root = fixture();
  const s = 'sess-pppppp';
  const amb = resolveAndBind(root, {sessionId: s, text: '记忆'});
  assert.equal(amb.changed, false);
  assert.equal(loadBinding(root, s), null);
  const unk = resolveAndBind(root, {sessionId: s, text: '今天天气不错'});
  assert.equal(unk.changed, false);
  assert.equal(loadBinding(root, s), null);
});

// ───────────────────────── R5 返工：绑定 → ③ 精确工作包 ─────────────────────────

function factsFixture() {
  const root = path.join(TEMP, String(++serial));
  fs.mkdirSync(root, {recursive: true});
  save(path.join(root, REGISTRY), {schema: 1, projects: [{projectId: 'dsh-desktop', factRoot: '.', tasksDir: '_状态/01-任务'}]});
  const dir = path.join(root, '_状态/01-任务');
  save(path.join(dir, 'T-0004-人格库引擎框架.md'), [
    '# T-0004 · 人格库引擎框架（搭建）',
    '状态：测试',
    '',
    '<!-- handoff:begin -->',
    'updated: 2026-10-21T00:00:00+08:00',
    'author: dsh-flash/abc',
    '状态：测试中',
    'depends: []',
    '',
    '## 目标',
    '验证工作包取用',
    '<!-- handoff:end -->',
    '',
  ].join('\n'));
  return root;
}

test('a binding resolves to the exact ③ work packet, and a missing binding is reported', () => {
  const root = factsFixture();
  bind(root, {sessionId: 'sess-qqqqqq', projectId: 'dsh-desktop', taskSet: ['T-0004']});
  const packet = packetFor(root, {sessionId: 'sess-qqqqqq'});
  assert.equal(packet.ok, true);
  assert.equal(packet.projectId, 'dsh-desktop');
  assert.equal(packet.tasks.length, 1);
  assert.equal(packet.tasks[0].taskId, 'T-0004');
  assert.ok(packet.tasks[0].sources.some(s => s.text.includes('验证工作包取用')));
  const nullCase = packetFor(root, {sessionId: 'sess-zzzzzz'});
  assert.equal(nullCase.ok, false);
  assert.equal(nullCase.code, 'NO_BINDING');
});

// ───────────────────── R5 第二轮返工：执行单验收矩阵 ─────────────────────

test('R5-A: --and-bind works at head/middle/tail and bad values fail loudly', () => {
  const root = fixture();
  const variants = [
    ['--and-bind', '--session', 'cli-aaaaaa', '--root', root, '--text', 'T-0004'],
    ['--session', 'cli-aaaaaa', '--and-bind', '--root', root, '--text', 'T-0004'],
    ['--session', 'cli-aaaaaa', '--root', root, '--text', 'T-0004', '--and-bind'],
  ];
  for (const [i, args] of variants.entries()) {
    const out = JSON.parse(runCli(['resolve', ...args]));
    assert.equal(out.taskId, 'T-0004');
    if (i === 0) assert.equal(out.changed, true);
  }
  assert.throws(() => runCli(['resolve', '--session', 'cli-aaaaaa', '--root', root, '--text']), /missing value/);
  assert.throws(() => runCli(['resolve', '--session', 'cli-aaaaaa', '--root', root, '--text', '--and-bind']), /missing value/);
  assert.throws(() => runCli(['resolve', '--session', 'cli-aaaaaa', '--root', root, '--text', 'x', '--nope', '1']), /unknown option/);
});

test('R5-C: a negated full title is not auto-adopted, and negation splits a two-task sentence', () => {
  const root = fixture();
  const refused = resolve(root, {sessionId: 'sess-neg-1', text: '先不做引擎框架搭建了'});
  assert.notEqual(refused.decision, 'auto');
  assert.equal(refused.taskId, null);
  assert.ok(refused.negated.some(t => t.taskId === 'T-0004'));
  const split = resolve(root, {sessionId: 'sess-neg-2', text: '不做 T-0001，改做 T-0004'});
  assert.equal(split.decision, 'explicit');
  assert.deepEqual(split.taskSet, ['T-0004']);
  const negated = negatedTasks(taskIndex(root, loadProjects(root)[0]), '先不做引擎框架搭建了');
  assert.deepEqual(negated.map(t => t.taskId), ['T-0004']);
});

test('R5-D: negating the bound task suspends it; 继续 cannot revive, naming it can', () => {
  const root = fixture();
  bind(root, {sessionId: 'sess-sus-1', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const first = resolveAndBind(root, {sessionId: 'sess-sus-1', text: '先不做引擎了，继续弄小说创作'});
  assert.equal(first.result.decision, 'unknown');
  assert.equal(first.suspended, true);
  assert.equal(loadBinding(root, 'sess-sus-1').status, 'suspended');
  assert.equal(topicForSession(root, 'sess-sus-1'), '');
  assert.equal(packetFor(root, {sessionId: 'sess-sus-1'}).code, 'BINDING_SUSPENDED');
  const again = resolve(root, {sessionId: 'sess-sus-1', text: '继续吧'});
  assert.notEqual(again.decision, 'continued');
  assert.match(again.note, /挂起/);
  const back = resolveAndBind(root, {sessionId: 'sess-sus-1', text: '回到 T-0004'});
  assert.equal(back.binding.status, 'active');
  assert.equal(topicForSession(root, 'sess-sus-1').length > 0, true);
});

test('R5-E: a named project constrains every specified id and reports the missing one', () => {
  const root = fixture({
    projects: [
      {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
      {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
    ],
    tasks: {alpha: [['T-0001', '引擎搭建']], beta: [['T-0002', '小说连载']]},
  });
  const wrong = resolve(root, {sessionId: 'sess-e-1', text: '乙项目beta的T-0001'});
  assert.equal(wrong.decision, 'unknown');
  assert.match(wrong.note, /beta/);
  const partial = resolve(root, {sessionId: 'sess-e-1', text: '甲项目alpha的T-0001和T-0002'});
  assert.equal(partial.decision, 'unknown');
  assert.match(partial.note, /T-0002/);
  const ok = resolve(root, {sessionId: 'sess-e-1', text: '甲项目alpha的T-0001'});
  assert.equal(ok.decision, 'explicit');
  assert.equal(ok.projectId, 'alpha');
});

test('R5-F: a legacy binding without platform is unverified until explicitly adopted', () => {
  const root = fixture();
  const id = 'sess-legacy-01';
  save(path.join(root, SESSION_DIR, id + '.json'), {
    schema: 1, sessionId: id, projectId: 'dsh-desktop', taskId: 'T-0004', taskSet: ['T-0004'],
    factRoot: '.', basis: 'explicit', status: 'active', updatedAt: '2026-10-20T00:00:00.000Z',
  });
  for (const platform of ['dsh', 'zcode']) {
    const b = loadBinding(root, id, {platform});
    assert.equal(b.legacy, true);
    assert.equal(b.status, 'unverified');
    assert.equal(b.platform, null);
  }
  assert.equal(packetFor(root, {sessionId: id}).code, 'UNVERIFIED_BINDING');
  assert.equal(topicForSession(root, id), '');
  assert.notEqual(resolve(root, {sessionId: id, text: '继续'}).decision, 'continued');
  const adopted = adoptLegacy(root, {sessionId: id, platform: 'zcode'});
  assert.equal(adopted.platform, 'zcode');
  assert.equal(adopted.migratedFrom, id + '.json');
  assert.equal(loadBinding(root, id, {platform: 'zcode'}).status, 'active');
  assert.equal(loadBinding(root, id, {platform: 'dsh'}).status, 'unverified');
});

test('R5-B: router reads real payload messages, batches by id, and ignores plugin injections', () => {
  const root = fixture();
  const router = createRouter({root, platform: 'dsh'});
  const user = (id, text) => ({id, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}]});
  const injected = {id: 'inj-1', role: 'user', source: {kind: 'persona-runtime'}, content: [{type: 'text', text: '先做 T-0006'}]};
  const first = router.step({sessionId: 'sess-b-1', messages: [injected, user('m1', '做 T-0004')]});
  assert.equal(first.input.text, '做 T-0004');
  assert.equal(first.active, true);
  assert.equal(first.binding.taskId, 'T-0004');
  const replay = router.step({sessionId: 'sess-b-1', messages: [injected, user('m1', '做 T-0004')]});
  assert.equal(replay.routed.skipped, true);
  const sameTextNewId = router.step({sessionId: 'sess-b-1', messages: [user('m2', '做 T-0004')]});
  assert.equal(sameTextNewId.routed.skipped, undefined);
  const switched = router.step({sessionId: 'sess-b-1', messages: [user('m3', '改做 T-0006')]});
  assert.equal(switched.binding.taskId, 'T-0006');
  const steer = router.step({sessionId: 'sess-b-1', messages: [user('m3', '改做 T-0006'), user('m4', '还是 T-0004 吧')]});
  assert.equal(steer.input.text, '还是 T-0004 吧');
  assert.equal(steer.binding.taskId, 'T-0004');
});

// ───────────────── R5 第二轮独立复核 Q1–Q5 ─────────────────

const userMessage = (id, text) => ({id, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}]});
const pluginMessage = (kind, id, text) => ({id, role: 'user', source: {kind}, content: [{type: 'text', text}]});

function snapshotTree(dir) {
  const out = {};
  const walk = d => {
    for (const entry of fs.readdirSync(d, {withFileTypes: true})) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else out[path.relative(dir, p).split(path.sep).join('/')] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

test('Q1: a two-message batch lets the continuation follow the target this batch just set', () => {
  const root = fixture();
  const s = 'sess-q1-a';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0001'], basis: 'explicit'});
  const router = createRouter({root, platform: 'dsh'});
  const messages = [userMessage('m1', '改做 T-0004'), userMessage('m2', '继续按这个做')];
  const first = router.step({sessionId: s, messages});
  assert.equal(first.input.texts.length, 2);
  assert.equal(first.input.batchId, 'm1|m2');
  assert.equal(first.routed.result.decision, 'continued');
  assert.deepEqual(first.binding.taskSet, ['T-0004']);
  assert.equal(loadBinding(root, s).taskId, 'T-0004');
  // 同一批次重复 pre-step 不再解析
  const replay = router.step({sessionId: s, messages});
  assert.equal(replay.routed.skipped, true);
  assert.equal(router.stats.attempts, 1);
});

test('Q1: a later correction in the same batch overrides the earlier goal', () => {
  const root = fixture();
  const s = 'sess-q1-b';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0006'], basis: 'explicit'});
  const router = createRouter({root, platform: 'dsh'});
  const step = router.step({sessionId: s, messages: [
    userMessage('n1', '改做 T-0004'),
    userMessage('n2', '还是 T-0001 吧'),
  ]});
  assert.equal(step.routed.intent, 'switch');
  assert.deepEqual(step.binding.taskSet, ['T-0001']);
});

test('Q1: plugin content does not join the batch identity, and a trailing thanks keeps the goal', () => {
  const root = fixture();
  const s = 'sess-q1-c';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0001'], basis: 'explicit'});
  const router = createRouter({root, platform: 'dsh'});
  const step = router.step({sessionId: s, messages: [
    pluginMessage('persona-runtime', 'inj-1', '先做 T-0006'),
    userMessage('p1', '改做 T-0004'),
    userMessage('p2', '谢谢，辛苦了'),
  ]});
  assert.deepEqual(step.input.texts, ['改做 T-0004', '谢谢，辛苦了']);
  assert.equal(step.input.batchId, 'p1|p2');
  assert.equal(step.routed.intent, 'switch');
  assert.deepEqual(step.binding.taskSet, ['T-0004']);
});

test('Q2: resolve without --and-bind is read-only, and an unknown word does not suspend', () => {
  const root = fixture();
  const s = 'cli-readonly-01';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const before = snapshotTree(root);

  const ambiguous = JSON.parse(runCli(['resolve', '--session', s, '--root', root, '--text', '记忆']));
  assert.equal(ambiguous.changed, false);
  assert.equal(ambiguous.preview, true);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(loadBinding(root, s).status, 'active');

  const smalltalk = JSON.parse(runCli(['resolve', '--session', s, '--root', root, '--text', '谢谢，辛苦了']));
  assert.equal(smalltalk.intent, 'none');
  assert.equal(smalltalk.changed, false);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(loadBinding(root, s).status, 'active');
  assert.equal(loadBinding(root, s).taskId, 'T-0004');

  // 带开关才写
  const switched = JSON.parse(runCli(['resolve', '--session', s, '--root', root, '--text', 'T-0006', '--and-bind']));
  assert.equal(switched.changed, true);
  assert.equal(loadBinding(root, s).taskId, 'T-0006');
});

test('Q3: thanks and greetings keep the live binding, so 继续 still lands on it', () => {
  const root = fixture();
  const s = 'sess-q3-a';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const thanks = resolveAndBind(root, {sessionId: s, text: '谢谢，辛苦了'});
  assert.equal(thanks.changed, false);
  assert.equal(thanks.result.intent, 'none');
  assert.equal(thanks.result.decision, 'unknown');
  assert.equal(loadBinding(root, s).status, 'active');
  const hello = resolveAndBind(root, {sessionId: s, text: '你好呀'});
  assert.equal(hello.changed, false);
  assert.equal(loadBinding(root, s).status, 'active');
  const continued = resolve(root, {sessionId: s, text: '继续吧'});
  assert.equal(continued.decision, 'continued');
  assert.equal(continued.taskId, 'T-0004');
  // 反向要求仍然成立：明确否定必须挂起，不能被这批放宽一起修回去
  const negated = resolveAndBind(root, {sessionId: s, text: '先不做引擎了'});
  assert.equal(negated.suspended, true);
  assert.equal(loadBinding(root, s).status, 'suspended');
  assert.notEqual(resolve(root, {sessionId: s, text: '继续'}).decision, 'continued');
});

test('Q4: a failed batch is cached by identity, retried only on a new batch or explicit reset', () => {
  const root = fixture();
  const restored = {schema: 1, projects: [{projectId: 'dsh-desktop', factRoot: '.', tasksDir: '_状态/01-任务'}]};
  bind(root, {sessionId: 'sess-q4-a', projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const bindingsBefore = snapshotTree(path.join(root, SESSION_DIR));
  save(path.join(root, REGISTRY), {schema: 2, projects: []});   // 让 loadProjects 明确失败
  const router = createRouter({root, platform: 'dsh'});
  const s = 'sess-q4-a';
  const batch = [userMessage('f1', '做 T-0006')];

  const first = router.step({sessionId: s, messages: batch});
  assert.equal(first.failed, true);
  assert.equal(first.routed.failed, true);
  assert.equal(router.stats.attempts, 1);
  assert.equal(router.stats.failures, 1);

  const second = router.step({sessionId: s, messages: batch});
  const third = router.step({sessionId: s, messages: batch});
  assert.equal(second.routed.skipped, true);
  assert.equal(third.routed.skipped, true);
  assert.equal(second.routed.error.message, first.routed.error.message);
  assert.equal(router.stats.attempts, 1, 'the same batch must not be parsed again');
  assert.equal(router.stats.skipped, 2);
  // 失败不新增目标，但旧绑定必须退出「已核实」：盘上留下 stale，历史还在
  const afterFailure = loadBinding(root, s);
  assert.equal(afterFailure.status, 'stale');
  assert.equal(afterFailure.taskId, 'T-0004');
  assert.ok(bindingsBefore[`dsh__${s}.json`]);

  // 故障解除 + 新批次 → 重新尝试并成功
  save(path.join(root, REGISTRY), restored);
  const recovered = router.step({sessionId: s, messages: [userMessage('f2', '做 T-0006')]});
  assert.equal(recovered.failed, false);
  assert.equal(recovered.binding.taskId, 'T-0006');
  assert.equal(router.stats.attempts, 2);

  // 显式重置同一批次 → 允许再试一次
  const forced = router.step({sessionId: s, messages: batch, force: true});
  assert.equal(router.stats.attempts, 3);
  assert.equal(forced.binding.taskId, 'T-0006');
  router.reset(s);
  assert.equal(router.cache.size, 0);
});

test('Q5: negating a full title does not swallow a different explicit id that shares a word', () => {
  const root = fixture({tasks: {'dsh-desktop': [
    ['T-0001', '引擎框架搭建'],
    ['T-0002', '引擎验收测试'],
    ['T-0004', '文档整理'],
  ]}});
  const r = resolve(root, {sessionId: 'sess-q5-a', text: '不做 T-0001 引擎框架搭建，改做 T-0002 引擎验收测试'});
  assert.equal(r.decision, 'explicit');
  assert.deepEqual(r.taskSet, ['T-0002']);
  assert.deepEqual(r.negated.map(t => t.taskId), ['T-0001']);
  assert.equal(r.intent, 'switch');
  const index = taskIndex(root, loadProjects(root)[0]);
  // 只写了标题、没写编号时，也不能拿一个共享词把另一个任务判成否定
  const byTitle = negatedTasks(index, '不做引擎框架搭建');
  assert.deepEqual(byTitle.map(t => t.taskId), ['T-0001']);
});

test('Q5: negating a shared id only covers the project the sentence named', () => {
  const root = fixture({
    projects: [
      {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
      {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
    ],
    tasks: {alpha: [['T-0001', '甲项目引擎']], beta: [['T-0001', '乙项目小说']]},
  });
  const r = resolve(root, {sessionId: 'sess-q5-b', text: '甲项目先不做 T-0001'});
  assert.deepEqual(r.negated.map(t => t.projectId + '/' + t.taskId), ['alpha/T-0001']);
  assert.equal(r.decision, 'unknown');
  assert.equal(r.intent, 'negate');
});

// ───────────────── R5 第三轮独立复核 S1/S2 ─────────────────

const restoredRegistry = {schema: 1, projects: [{projectId: 'dsh-desktop', factRoot: '.', tasksDir: '_状态/01-任务'}]};

test('S1: a failed batch retires the old binding; 继续 does not revive it, naming does', () => {
  const root = fixture();
  const s = 'sess-s1-a';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const router = createRouter({root, platform: 'dsh'});
  save(path.join(root, REGISTRY), {schema: 2, projects: []});

  const failed = router.step({sessionId: s, messages: [userMessage('s1-1', '改做 T-0006')]});
  assert.equal(failed.failed, true);
  assert.equal(failed.active, false, 'the failed batch must not publish the old scope');
  assert.equal(failed.topic, '', 'nor the old topic');
  assert.equal(failed.degraded, true);
  const stale = router.staleness(s);
  assert.equal(stale.persisted, true);
  assert.equal(loadBinding(root, s).status, 'stale');

  const replay = router.step({sessionId: s, messages: [userMessage('s1-1', '改做 T-0006')]});
  assert.equal(replay.routed.skipped, true);
  assert.equal(router.stats.attempts, 1);

  save(path.join(root, REGISTRY), restoredRegistry);
  const next = router.step({sessionId: s, messages: [userMessage('s1-2', '继续吧')]});
  assert.equal(next.failed, false);
  assert.notEqual(next.routed.result.decision, 'continued');
  assert.equal(next.active, false);
  assert.equal(next.binding.status, 'stale');
  assert.equal(next.binding.taskId, 'T-0004');
  assert.equal(topicForSession(root, s), '');
  assert.equal(packetFor(root, {sessionId: s}).code, 'BINDING_STALE');

  const back = router.step({sessionId: s, messages: [userMessage('s1-3', '改做 T-0006')]});
  assert.equal(back.routed.result.decision, 'explicit');
  assert.equal(back.binding.taskId, 'T-0006');
  assert.equal(back.binding.status, 'active');
  assert.equal(back.active, true);
  assert.equal(router.staleness(s), null);
});

test('S1: a transient read failure retires the binding too', () => {
  const root = fixture();
  const s = 'sess-s1-b';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const tasksDir = path.join(root, '_状态', '01-任务');
  const parked = tasksDir + '.parked';
  fs.renameSync(tasksDir, parked);
  fs.writeFileSync(tasksDir, 'not a directory');
  const router = createRouter({root, platform: 'dsh'});
  try {
    const failed = router.step({sessionId: s, messages: [userMessage('s1b-1', '改做 T-0006')]});
    assert.equal(failed.failed, true);
    assert.equal(failed.active, false);
    assert.equal(failed.topic, '');
  } finally {
    fs.unlinkSync(tasksDir);
    fs.renameSync(parked, tasksDir);
  }
  assert.equal(loadBinding(root, s).status, 'stale');
  const next = router.step({sessionId: s, messages: [userMessage('s1b-2', '继续吧')]});
  assert.notEqual(next.active, true);
  assert.notEqual(next.routed.result.decision, 'continued');
});

test('S1: when the stale mark cannot be written, the runtime still refuses the old scope', () => {
  const root = fixture();
  const s = 'sess-s1-c';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  const bindingFile = path.join(root, SESSION_DIR, `dsh__${s}.json`);
  fs.mkdirSync(bindingFile + '.tmp', {recursive: true});   // 让原子写的临时文件无法创建
  save(path.join(root, REGISTRY), {schema: 2, projects: []});
  const router = createRouter({root, platform: 'dsh'});

  const failed = router.step({sessionId: s, messages: [userMessage('s1c-1', '改做 T-0006')]});
  assert.equal(failed.failed, true);
  assert.equal(failed.active, false);
  assert.equal(failed.topic, '');
  const stale = router.staleness(s);
  assert.equal(stale.persisted, false, 'must not pretend it was persisted');
  assert.ok(stale.persistError);
  assert.equal(loadBinding(root, s).status, 'active', 'the file really was not changed');

  save(path.join(root, REGISTRY), restoredRegistry);
  const next = router.step({sessionId: s, messages: [userMessage('s1c-2', '继续吧')]});
  assert.equal(next.active, false, 'a 继续 must not clear the in-memory refusal');
  assert.equal(router.staleness(s).persisted, false);

  fs.rmdirSync(bindingFile + '.tmp');
  const back = router.step({sessionId: s, messages: [userMessage('s1c-3', '改做 T-0006')]});
  assert.equal(back.active, true);
  assert.equal(back.binding.taskId, 'T-0006');
});

test('S2: the same task id in two projects is told apart by each mention', () => {
  const root = fixture({
    projects: [
      {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
      {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
    ],
    tasks: {alpha: [['T-0001', '引擎搭建']], beta: [['T-0001', '小说连载']]},
  });
  const text = '不做甲项目的 T-0001，改做乙项目的 T-0001';
  const r = resolve(root, {sessionId: 'sess-s2-a', text});
  assert.equal(r.decision, 'explicit');
  assert.equal(r.projectId, 'beta');
  assert.deepEqual(r.taskSet, ['T-0001']);
  assert.deepEqual(r.negated.map(t => t.projectId + '/' + t.taskId), ['alpha/T-0001']);
  assert.ok(!r.negated.some(t => t.projectId === 'beta'), 'beta must not be reported as negated');
  const applied = resolveAndBind(root, {sessionId: 'sess-s2-a', text});
  assert.equal(applied.binding.projectId, 'beta');
  assert.equal(applied.changed, true);
});

// ───────────────── R5 第四轮独立复核 S1-R / S2-R ─────────────────

const packetProject = [{projectId: 'dsh-desktop', factRoot: '.', tasksDir: '_状态/01-任务'}];
const packetTasks = {'dsh-desktop': [
  ['T-0001', '大肥鱼分享包'],
  ['T-0004', '人格库引擎框架（搭建）'],
  ['T-0006', '记忆容量与多工作线路由'],
]};

/** 带完整 handoff 块的任务文件，packetFor 才能真的取出 ③ 工作包。 */
function packetFixture(projects = packetProject, tasks = packetTasks) {
  const root = path.join(TEMP, String(++serial));
  fs.mkdirSync(root, {recursive: true});
  save(path.join(root, REGISTRY), {schema: 1, projects});
  for (const p of projects) {
    const dir = path.join(root, p.factRoot ?? '.', p.tasksDir ?? '_状态/01-任务');
    for (const [id, title] of tasks[p.projectId] ?? []) {
      save(path.join(dir, `${id}-${title}.md`), [
        `# ${id} · ${title}`,
        '状态：测试',
        '',
        '<!-- handoff:begin -->',
        'updated: 2026-10-21T00:00:00+08:00',
        'author: dsh-flash/abc',
        '状态：测试中',
        'depends: []',
        '',
        '## 目标',
        `验证 ${p.projectId} 的工作包取用`,
        '<!-- handoff:end -->',
        '',
      ].join('\n'));
    }
  }
  return root;
}

function refusal(router, root, s, id) {
  const failed = router.step({sessionId: s, messages: [userMessage(id, '改做 T-0006')]});
  assert.equal(failed.failed, true);
  assert.equal(failed.active, false);
  assert.equal(router.staleness(s).persisted, true);
  assert.equal(loadBinding(root, s).status, 'stale');
}

test('S1-R: naming a target and then continuing in the same batch restores the range', () => {
  const root = packetFixture();
  const s = 'sess-s1r-a';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  save(path.join(root, REGISTRY), {schema: 2, projects: []});
  const router = createRouter({root, platform: 'dsh'});
  refusal(router, root, s, 's1r-a0');
  save(path.join(root, REGISTRY), {schema: 1, projects: packetProject});

  const out = router.step({sessionId: s, messages: [userMessage('s1r-a1', '改做 T-0006'), userMessage('s1r-a2', '继续按这个做')]});
  assert.equal(out.failed, false);
  assert.equal(out.routed.confirmed, true, 'the batch itself named the target; a trailing 继续 must not hide it');
  assert.equal(out.degraded, false);
  assert.equal(out.active, true);
  assert.equal(out.binding.status, 'active');
  assert.equal(out.binding.taskId, 'T-0006');
  assert.equal(out.topic, 'T-0006 · 记忆容量与多工作线路由');
  assert.equal(router.staleness(s), null);
  assert.equal(loadBinding(root, s).status, 'active');
  const packet = packetFor(root, {sessionId: s});
  assert.equal(packet.ok, true);
  assert.equal(packet.projectId, 'dsh-desktop');
  assert.deepEqual(packet.taskSet, ['T-0006']);
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【当前工作范围】dsh-desktop \/ T-0006/);
  assert.doesNotMatch(line, /未核实/);

  // 同一批次重复 pre-step 不重新解析，也不把刚恢复的资格丢掉。
  const replay = router.step({sessionId: s, messages: [userMessage('s1r-a1', '改做 T-0006'), userMessage('s1r-a2', '继续按这个做')]});
  assert.equal(replay.routed.skipped, true);
  assert.equal(replay.active, true);
  assert.equal(router.stats.attempts, 2);
});

test('S1-R: naming a target and then thanking in the same batch also restores the range', () => {
  const root = packetFixture();
  const s = 'sess-s1r-b';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  save(path.join(root, REGISTRY), {schema: 2, projects: []});
  const router = createRouter({root, platform: 'dsh'});
  refusal(router, root, s, 's1r-b0');
  save(path.join(root, REGISTRY), {schema: 1, projects: packetProject});

  const out = router.step({sessionId: s, messages: [userMessage('s1r-b1', '改做 T-0006'), userMessage('s1r-b2', '谢谢，辛苦了')]});
  assert.equal(out.routed.confirmed, true);
  assert.equal(out.degraded, false);
  assert.equal(out.active, true);
  assert.equal(out.binding.taskId, 'T-0006');
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【当前工作范围】dsh-desktop \/ T-0006/);
});

test('S1-R: a bare 继续 does not clear the refusal, and neither does replaying it', () => {
  const root = packetFixture();
  const s = 'sess-s1r-c';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  save(path.join(root, REGISTRY), {schema: 2, projects: []});
  const router = createRouter({root, platform: 'dsh'});
  refusal(router, root, s, 's1r-c0');
  save(path.join(root, REGISTRY), {schema: 1, projects: packetProject});

  const out = router.step({sessionId: s, messages: [userMessage('s1r-c1', '继续吧')]});
  assert.equal(out.routed.confirmed, false);
  assert.equal(out.degraded, true);
  assert.equal(out.active, false);
  assert.equal(out.topic, '');
  assert.equal(loadBinding(root, s).status, 'stale');
  assert.equal(packetFor(root, {sessionId: s}).code, 'BINDING_STALE');
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【工作范围未核实】/);
});

test('S1-R: naming a target and then negating it leaves the range unpublished', () => {
  const root = packetFixture();
  const s = 'sess-s1r-d';
  bind(root, {sessionId: s, projectId: 'dsh-desktop', taskSet: ['T-0004'], basis: 'explicit'});
  save(path.join(root, REGISTRY), {schema: 2, projects: []});
  const router = createRouter({root, platform: 'dsh'});
  refusal(router, root, s, 's1r-d0');
  save(path.join(root, REGISTRY), {schema: 1, projects: packetProject});

  const out = router.step({sessionId: s, messages: [userMessage('s1r-d1', '改做 T-0006'), userMessage('s1r-d2', '不做 T-0006')]});
  assert.equal(out.routed.confirmed, false, 'the later negation withdraws the earlier confirmation');
  assert.equal(out.routed.suspended, true);
  assert.equal(out.active, false);
  assert.equal(out.topic, '');
  assert.equal(loadBinding(root, s).status, 'suspended');
  assert.equal(packetFor(root, {sessionId: s}).code, 'BINDING_SUSPENDED');
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【工作范围待确认】/);
  assert.doesNotMatch(line, /【当前工作范围】/);
});

test('S2-R: a project named before the negation verb stays the only negated target', () => {
  const projects = [
    {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
    {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
  ];
  const tasks = {alpha: [['T-0001', '引擎搭建']], beta: [['T-0001', '小说连载']]};
  const root = packetFixture(projects, tasks);
  const index = taskIndex(root, loadProjects(root)[0]);
  // 同一个否定动作，只换项目名的位置：动作之后 / 动作之前
  const after = negatedTasks(index, '不做甲项目的 T-0001', {scopedIds: ['alpha', 'beta'], projects});
  const before = negatedTasks(index, '甲项目先不做 T-0001', {scopedIds: ['alpha', 'beta'], projects});
  assert.deepEqual(after.map(t => t.projectId + '/' + t.taskId), ['alpha/T-0001']);
  assert.deepEqual(before.map(t => t.projectId + '/' + t.taskId), ['alpha/T-0001']);

  const s = 'sess-s2r-a';
  const text = '甲项目先不做 T-0001，改做乙项目的 T-0001';
  const r = resolve(root, {sessionId: s, text});
  assert.equal(r.decision, 'explicit');
  assert.equal(r.projectId, 'beta');
  assert.deepEqual(r.taskSet, ['T-0001']);
  assert.deepEqual(r.negated.map(t => t.projectId + '/' + t.taskId), ['alpha/T-0001']);
  assert.ok(!r.negated.some(t => t.projectId === 'beta'), 'beta must not be reported as negated');
  assert.doesNotMatch(r.note, /T-0001、T-0001/);

  const applied = resolveAndBind(root, {sessionId: s, text});
  assert.equal(applied.binding.projectId, 'beta');
  assert.deepEqual(applied.binding.taskSet, ['T-0001']);
  assert.equal(applied.confirmed, true);
  const packet = packetFor(root, {sessionId: s});
  assert.equal(packet.ok, true);
  assert.equal(packet.projectId, 'beta');
  assert.equal(packet.tasks[0].taskId, 'T-0001');
  assert.match(packet.tasks[0].sources.map(x => x.text).join('\n'), /验证 beta 的工作包取用/);
  assert.equal(topicForSession(root, s), 'T-0001 · 小说连载');
  const line = scopeLineFor({binding: loadBinding(root, s), active: true, degraded: false, stale: null, intent: 'switch'});
  assert.match(line, /【当前工作范围】beta \/ T-0001/);
});

// ───────────────── R5 第五轮独立复核 N1：跨分句重复否定 ─────────────────

const n1Projects = [{projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'}];
const n1Tasks = {alpha: [['T-0001', '引擎搭建'], ['T-0002', '小说连载']]};

test('N1: the same task negated twice is never adopted, and no binding is created', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n1-a';
  const text = '不做 T-0001，也不做 T-0001';
  const index = loadProjects(root).flatMap(p => taskIndex(root, p));
  // 两次否定是两个事件：位置不同，都要留在内部。
  const neg = negatedTasks(index, text, {scopedIds: ['alpha'], projects: loadProjects(root)});
  assert.equal(neg.length, 2, 'the second negation must not be swallowed by the first');
  assert.equal(new Set(neg.map(n => n.negatedAt)).size, 2);
  assert.ok(neg.every(n => n.taskId === 'T-0001'));

  const r = resolve(root, {sessionId: s, text});
  assert.equal(r.decision, 'unknown');
  assert.equal(r.intent, 'negate');
  assert.deepEqual(r.taskSet, [], 'a rejected task must never become the current range');
  assert.match(r.note, /T-0001/);
  assert.equal(r.candidates.length, 1, 'the human-facing summary stays deduplicated');

  const applied = resolveAndBind(root, {sessionId: s, text});
  assert.equal(applied.changed, false);
  assert.equal(applied.confirmed, false);
  assert.equal(loadBinding(root, s), null, 'a pure repeated negation must not create an active binding');
  assert.equal(packetFor(root, {sessionId: s}).code, 'NO_BINDING');
  assert.equal(topicForSession(root, s), '');
});

test('N1: a repeated negation followed by a new target adopts only the new target', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n1-b';
  const text = '不做 T-0001，也不做 T-0001，改做 T-0002';
  const r = resolve(root, {sessionId: s, text});
  assert.equal(r.decision, 'explicit');
  assert.equal(r.projectId, 'alpha');
  assert.deepEqual(r.taskSet, ['T-0002'], 'the rejected T-0001 must not ride along with T-0002');
  assert.equal(r.negated.filter(n => n.taskId === 'T-0001').length, 2);
  assert.doesNotMatch(r.note, /T-0001、T-0001/);

  const applied = resolveAndBind(root, {sessionId: s, text});
  assert.equal(applied.confirmed, true);
  assert.equal(applied.binding.projectId, 'alpha');
  assert.deepEqual(applied.binding.taskSet, ['T-0002']);

  const disk = loadBinding(root, s);
  assert.equal(disk.status, 'active');
  assert.deepEqual(disk.taskSet, ['T-0002']);
  assert.equal(topicForSession(root, s), 'T-0002 · 小说连载');

  const packet = packetFor(root, {sessionId: s});
  assert.equal(packet.ok, true);
  assert.deepEqual(packet.taskSet, ['T-0002']);
  assert.equal(packet.tasks.length, 1);
  assert.equal(packet.tasks[0].taskId, 'T-0002');
  assert.match(packet.tasks[0].sources.map(x => x.text).join('\n'), /验证 alpha 的工作包取用/);

  const line = scopeLineFor({binding: disk, active: true, degraded: false, stale: null, intent: 'switch'});
  assert.match(line, /【当前工作范围】alpha \/ T-0002/);
  assert.doesNotMatch(line, /T-0001/);
});

test('N1: 还是做 switches the same id back on, and a repeated negation does not swallow another id', () => {
  const projects = [
    {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
    {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
  ];
  const tasks = {
    alpha: [['T-0001', '引擎搭建'], ['T-0002', '小说连载']],
    beta: [['T-0001', '乙项目引擎']],
  };
  const root = packetFixture(projects, tasks);

  // 正向改口对照：否掉之后又明确要回来，仍旧采用。单项目做，避开同名编号的跨项目歧义。
  const backRoot = packetFixture(n1Projects, n1Tasks);
  const back = resolve(backRoot, {sessionId: 'sess-n1-c1', text: '不做 T-0001，还是做 T-0001'});
  assert.equal(back.decision, 'explicit');
  assert.deepEqual(back.taskSet, ['T-0001']);
  assert.equal(back.negated.length, 1);

  // 两个编号各被否定一次，换项目后只采用新的那一个，别的项目不被误吞。
  const crossText = '不做甲项目的 T-0001，也不做甲项目的 T-0002，改做乙项目的 T-0001';
  const cross = resolve(root, {sessionId: 'sess-n1-c2', text: crossText});
  assert.equal(cross.decision, 'explicit');
  assert.equal(cross.projectId, 'beta');
  assert.deepEqual(cross.taskSet, ['T-0001']);
  assert.deepEqual(cross.negated.map(n => n.projectId + '/' + n.taskId), ['alpha/T-0001', 'alpha/T-0002']);
  const crossApplied = resolveAndBind(root, {sessionId: 'sess-n1-c2', text: crossText});
  assert.equal(crossApplied.binding.projectId, 'beta');
  assert.deepEqual(crossApplied.binding.taskSet, ['T-0001']);
});

test('N1: the runtime publishes only the surviving target and parses the batch once', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n1-d';
  const router = createRouter({root, platform: 'dsh'});
  const batch = [userMessage('n1-d1', '不做 T-0001，也不做 T-0001，改做 T-0002')];
  const out = router.step({sessionId: s, messages: batch});
  assert.equal(out.failed, false);
  assert.equal(out.active, true);
  assert.equal(out.binding.projectId, 'alpha');
  assert.deepEqual(out.binding.taskSet, ['T-0002']);
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【当前工作范围】alpha \/ T-0002/);
  assert.doesNotMatch(line, /T-0001/);
  assert.equal(topicForSession(root, s), 'T-0002 · 小说连载');

  // 同一批次重复 pre-step 不重新解析、不重复提交。
  const replay = router.step({sessionId: s, messages: batch});
  assert.equal(replay.routed.skipped, true);
  assert.equal(router.stats.attempts, 1);
});

// ───────────────── R5 第六轮独立复核 N2：单条消息内的选择 / 撤回顺序 ─────────────────

test('N2: selecting then withdrawing the same task leaves no current range', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n2-a';
  const text = '改做 T-0001，不做 T-0001';
  const r = resolve(root, {sessionId: s, text});
  assert.equal(r.decision, 'unknown', 'the later withdrawal must cancel the earlier choice');
  assert.equal(r.intent, 'negate');
  assert.deepEqual(r.taskSet, []);
  const applied = resolveAndBind(root, {sessionId: s, text});
  assert.equal(applied.changed, false);
  assert.equal(applied.confirmed, false);
  assert.equal(loadBinding(root, s), null, 'a withdrawn task must not be written as active');
  assert.equal(packetFor(root, {sessionId: s}).code, 'NO_BINDING');
  assert.equal(topicForSession(root, s), '');

  // 选择→撤回→选择→撤回：两个都不能残留。
  const twice = '改做 T-0001，不做 T-0001，改做 T-0002，不做 T-0002';
  const r2 = resolve(root, {sessionId: 'sess-n2-a2', text: twice});
  assert.equal(r2.decision, 'unknown');
  assert.deepEqual(r2.taskSet, []);
  assert.match(r2.note, /T-0001、T-0002/);
  const applied2 = resolveAndBind(root, {sessionId: 'sess-n2-a2', text: twice});
  assert.equal(loadBinding(root, 'sess-n2-a2'), null);
  assert.equal(applied2.binding, null);
});

test('N2: a later withdrawal cancels the earlier choice; only the surviving target is published', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n2-b';
  const text = '改做 T-0001，不做 T-0001，改做 T-0002';
  const r = resolve(root, {sessionId: s, text});
  assert.equal(r.decision, 'explicit');
  assert.equal(r.projectId, 'alpha');
  assert.deepEqual(r.taskSet, ['T-0002'], 'the withdrawn T-0001 must not ride along with T-0002');
  assert.doesNotMatch(r.note, /T-0001、T-0002/);

  const applied = resolveAndBind(root, {sessionId: s, text});
  assert.equal(applied.confirmed, true);
  assert.deepEqual(applied.binding.taskSet, ['T-0002']);

  const disk = loadBinding(root, s);
  assert.equal(disk.status, 'active');
  assert.deepEqual(disk.taskSet, ['T-0002']);
  assert.equal(topicForSession(root, s), 'T-0002 · 小说连载');
  const packet = packetFor(root, {sessionId: s});
  assert.equal(packet.ok, true);
  assert.deepEqual(packet.taskSet, ['T-0002']);
  const line = scopeLineFor({binding: disk, active: true, degraded: false, stale: null, intent: 'switch'});
  assert.match(line, /【当前工作范围】alpha \/ T-0002/);
  assert.doesNotMatch(line, /T-0001/);

  // 相反顺序：先撤后选，最后一次明确指定仍然可采用。
  const backRoot = packetFixture(n1Projects, n1Tasks);
  const back = resolve(backRoot, {sessionId: 'sess-n2-b2', text: '不做 T-0001，还是做 T-0001'});
  assert.equal(back.decision, 'explicit');
  assert.deepEqual(back.taskSet, ['T-0001']);
});

test('N2: one message and several messages reach the same range; only the named project is updated', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const single = resolveAndBind(root, {sessionId: 'sess-n2-c1', text: '改做 T-0001，不做 T-0001，改做 T-0002'});
  const multi = resolveAndBind(root, {sessionId: 'sess-n2-c2', texts: ['改做 T-0001', '不做 T-0001', '改做 T-0002']});
  assert.equal(single.binding.status, multi.binding.status);
  assert.deepEqual(single.binding.taskSet, multi.binding.taskSet);
  assert.equal(single.confirmed, multi.confirmed);

  // 跨项目同编号：只更新被点名项目里的那一个，别的项目不被顺带撤掉。
  const projects = [
    {projectId: 'alpha', name: '甲项目', factRoot: 'alpha', tasksDir: '_状态/01-任务'},
    {projectId: 'beta', name: '乙项目', factRoot: 'beta', tasksDir: '_状态/01-任务'},
  ];
  const tasks = {alpha: [['T-0001', '引擎搭建']], beta: [['T-0001', '小说连载']]};
  const crossRoot = packetFixture(projects, tasks);
  const cross = resolve(crossRoot, {sessionId: 'sess-n2-c3', text: '改做甲项目的 T-0001，不做乙项目的 T-0001'});
  assert.equal(cross.decision, 'explicit');
  assert.equal(cross.projectId, 'alpha');
  assert.deepEqual(cross.taskSet, ['T-0001']);
  assert.ok(!cross.negated.some(n => n.projectId === 'alpha'), 'the chosen alpha task must not be reported as withdrawn');
});

test('N2: the runtime injects only the surviving target for a single message', () => {
  const root = packetFixture(n1Projects, n1Tasks);
  const s = 'sess-n2-d';
  const router = createRouter({root, platform: 'dsh'});
  const batch = [userMessage('n2-d1', '改做 T-0001，不做 T-0001，改做 T-0002')];
  const out = router.step({sessionId: s, messages: batch});
  assert.equal(out.failed, false);
  assert.equal(out.active, true);
  assert.deepEqual(out.binding.taskSet, ['T-0002']);
  const line = scopeLineFor({binding: out.binding, active: out.active, degraded: out.degraded, stale: router.staleness(s), intent: out.routed.intent});
  assert.match(line, /【当前工作范围】alpha \/ T-0002/);
  assert.doesNotMatch(line, /T-0001/);
  assert.equal(topicForSession(root, s), 'T-0002 · 小说连载');
  assert.equal(packetFor(root, {sessionId: s}).ok, true);

  // 同批重放不重新解析，也不重复提交。
  const replay = router.step({sessionId: s, messages: batch});
  assert.equal(replay.routed.skipped, true);
  assert.equal(router.stats.attempts, 1);
});




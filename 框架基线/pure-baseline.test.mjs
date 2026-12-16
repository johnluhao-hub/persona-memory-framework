import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { verifyManifest, verifyPurity } from './verify-pure-baseline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-pack-regression-'));
const PACK = ['create-pure-baseline.mjs', 'verify-pure-baseline.mjs', 'pure-templates.mjs', 'pure-baseline.test.mjs'];
const MARKER = 'SYNTHETIC_PRIVATE_HISTORY_' + randomUUID();
let counter = 0;
const hash = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const save = (p, value) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, value); };
function fixture() {
  const src = path.join(TEMP, 'source-' + ++counter);
  save(path.join(src,'scripts/demo.mjs'),fs.readFileSync(path.join(ROOT,'scripts/demo.mjs')));
  fs.cpSync(path.join(ROOT, '_状态/tools'), path.join(src, '_状态/tools'), { recursive: true });
  fs.cpSync(path.join(ROOT, '_状态/tests'), path.join(src, '_状态/tests'), { recursive: true });
  save(path.join(src,'_状态/04-元规则/工作交接.md'),fs.readFileSync(path.join(ROOT,'_状态/04-元规则/工作交接.md')));
  fs.cpSync(path.join(ROOT, '平台适配'), path.join(src, '平台适配'), { recursive: true });
  for (const f of PACK) save(path.join(src, '框架基线', f), fs.readFileSync(path.join(ROOT, '框架基线', f)));
  for (const f of ['PROTOCOL.md', '表达纪律.md']) save(path.join(src, '库', f), fs.readFileSync(path.join(ROOT, '库', f)));
  for (const f of ['_状态/关系.json', '_状态/关系.json.bak-20260101', '_状态/.distill.json', '_状态/.ctx-checkpoint.json', '_状态/记忆声明.jsonl', '库/②模糊/条目.jsonl', '库/底片/events/real-session.jsonl', '_状态/01-任务/T-9999-private.md','_状态/runtime-config.json','_状态/运行时/jobs/private/evidence.json']) save(path.join(src, f), MARKER);
  save(path.join(src,'_状态/运行时/workspaces.json'),MARKER);
  fs.appendFileSync(path.join(src,'平台适配/DSH/运行时使用说明.md'),'\n## 本机运行记录（合成夹具）\n'+MARKER+'\n');
  fs.appendFileSync(path.join(src,'_状态/tests/README.md'),'\n'+MARKER+'\n');
  return src;
}
function run(src, out, extra = []) {
  return spawnSync(process.execPath, [path.join(src, '框架基线/create-pure-baseline.mjs'), '--source', src, '--out', out, '--version', 'v0.2-纯净测试', ...extra], { cwd: TEMP, encoding: 'utf8', timeout: 720000 });
}
let original;
function workingCopy() {
  assert.ok(original, 'positive build must run first');
  const copy = path.join(TEMP, 'copy-' + ++counter);
  fs.cpSync(original, copy, { recursive: true });
  return copy;
}
function walk(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(root, e.name)) : [path.join(root, e.name)]);
}

test('allowlist build ships zero live history and passes all existing runtime regressions', async () => {
  const src = fixture(), out = path.join(TEMP, 'positive');
  const before = hash(path.join(src, '_状态/关系.json'));
  const r = run(src, out); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(hash(path.join(src, '_状态/关系.json')), before);
  for (const f of walk(out)) assert.ok(!fs.readFileSync(f, 'utf8').includes(MARKER), 'leaked ' + f);
  assert.equal((await verifyManifest(out)).ok, true);
  assert.equal((await verifyPurity(out)).ok, true);
  const validation = JSON.parse(fs.readFileSync(path.join(out, 'VALIDATION.json'), 'utf8'));
  assert.equal(validation.status, 'passed'); assert.equal(validation.regression.exitCode, 0);
  assert.ok(validation.regression.tests>26); assert.equal(validation.regression.passed, validation.regression.tests);
  for(const f of ['_状态/tests/runtime.test.mjs','_状态/tests/source-provenance.test.mjs','_状态/tests/handoff.test.mjs','_状态/tools/handoff.mjs','_状态/04-元规则/工作交接.md','平台适配/DSH/persona-runtime/index.mjs'])assert.ok(fs.existsSync(path.join(out,f)));
  for(const f of ['_状态/tests/platform.test.mjs','_状态/tests/persona-wiring.test.mjs','_状态/tools/runtime/film-sync.mjs','平台适配/通用/session-start.mjs','平台适配/通用/sync-runtime.mjs','平台适配/通用/install.mjs','平台适配/通用/接入说明.md'])assert.ok(fs.existsSync(path.join(out,f)));
  assert.match(fs.readFileSync(path.join(out,'AGENTS.md.frozen'),'utf8'),/索引不可用/);
  assert.ok(!fs.existsSync(path.join(out,'_状态/runtime-config.json')));assert.ok(!fs.existsSync(path.join(out,'_状态/运行时')));
  assert.equal(hash(path.join(src, '_状态/tools/relation.mjs')), hash(path.join(out, '_状态/tools/relation.mjs')));
  const guide=fs.readFileSync(path.join(out,'交给目标机agent.md'),'utf8'),readme=fs.readFileSync(path.join(out,'README.md'),'utf8');
  assert.match(guide,/^# v0\.2 导入与验收说明/m);assert.ok(guide.includes('冷档事件关键词与最终态度印象'));
  assert.ok(readme.includes('anchors.schema=2'));assert.ok(readme.includes('anchor-keywords'));assert.ok(!readme.includes('事件与态度不改'));
  assert.ok(readme.includes('seq 与 quote')&&readme.includes('quoteRef'));
  assert.ok(readme.includes('同一证据哈希')&&readme.includes('常规30分钟扫描间隔'));
  assert.ok(guide.includes('证据变化不复用')&&guide.includes('最多三次自动尝试'));
  const manual=fs.readFileSync(path.join(out,'平台适配/DSH/运行时使用说明.md'),'utf8');
  const notes=fs.readFileSync(path.join(out,'NOTES.md'),'utf8');
  for(const doc of [readme,guide,manual,notes]){
    for(const term of ['jingyu','【此刻状态】','aboutYou','两次独立反证','群聊按需独审','真人重提','常驻防刷屏','6 小时','12 小时','视图时刻','800 个 Unicode','botMemberIds','sync-runtime.mjs','ACT-R','--apply --preview'])assert.ok(doc.includes(term),term);
  }
  const sync='平台适配/通用/sync-runtime.mjs';
  assert.equal(hash(path.join(src,sync)),hash(path.join(out,sync)));
  const {syncPlan}=await import(pathToFileURL(path.join(out,sync)).href);
  const preview=syncPlan(src,out);assert.equal(preview.changed.length,0);assert.ok(preview.count>0);
  const {initialReflections}=await import(pathToFileURL(path.join(out,'_状态/tools/runtime/domain.mjs')).href);
  assert.deepEqual(initialReflections().aboutYou,{});
  assert.ok(readme.includes('实际说话人')||readme.includes('真实成员行'));
  const persona=fs.readFileSync(path.join(out,'库/①人格.md'),'utf8');
  assert.match(persona,/^## 你的波动光谱$/m);assert.doesNotMatch(persona,/鲸尾|尾巴/);
  assert.ok(guide.includes('node scripts/create-workspace.mjs'));
  assert.ok(guide.includes('实际群友与助手发言')&&guide.includes('unpin-tier'));
  assert.ok(manual.includes('hold-warm')&&manual.includes('pin-tier')&&manual.includes('--preview'));
  for(const doc of [readme,guide,manual]){
    assert.match(doc,/态度可以由当前人格表达/);
    assert.match(doc,/通过只返回 accept 和简短 reason。拒绝追加 findings，每项写明实际字段 path 与原因 reason/);
    assert.match(doc,/群里须对应真实成员行/);
    assert.doesNotMatch(doc,/anchorChecks|speakerRef、speakerId 和引文必须|scope、status 每项/);
  }
  assert.ok(manual.includes('--discard-draft')&&manual.includes('空库无需先建派生.json'));
  assert.ok(manual.includes('--desktop --check')&&manual.includes('receipt.json')&&manual.includes('doctor --deep'));
  const {makeTemplates}=await import('./pure-templates.mjs');
  const rebuilt=makeTemplates(out,'v0.2-纯净测试');
  for(const name of ['README.md','NOTES.md','交给目标机agent.md','_状态/tests/README.md','平台适配/DSH/运行时使用说明.md'])assert.equal(rebuilt[name],fs.readFileSync(path.join(out,name),'utf8'));
  original = out;
});

test('existing output is rejected without overwriting it', () => {
  const src = fixture(), out = path.join(TEMP, 'existing'); save(path.join(out, 'keep.txt'), MARKER);
  const r = run(src, out); assert.notEqual(r.status, 0); assert.equal(fs.readFileSync(path.join(out, 'keep.txt'), 'utf8'), MARKER);
  assert.deepEqual(fs.readdirSync(out), ['keep.txt']);
});

test('a missing required tool aborts before creating an output tree', () => {
  const src = fixture(), out = path.join(TEMP, 'missing-tool');
  fs.unlinkSync(path.join(src, '_状态/tools/file-lock.mjs'));
  const r = run(src, out); assert.notEqual(r.status, 0); assert.ok(!fs.existsSync(out));
});

test('pure-state validator catches relation history, watermarks, adaptation and backups', async () => {
  const cases = [
    ['_状态/关系.json', x => { x.trail = [{ why: MARKER }]; }],
    ['_状态/关系.json', x => { x.state.pendingPhase = 'probe'; }],
    ['_状态/.distill.json', x => { x.reviewed = [{ session: MARKER }]; }],
    ['_状态/.ctx-checkpoint.json', x => { x.checkpoints = [{ session: MARKER }]; }],
  ];
  for (const [rel, mutate] of cases) {
    const copy = workingCopy(), f = path.join(copy, rel), x = JSON.parse(fs.readFileSync(f, 'utf8')); mutate(x); save(f, JSON.stringify(x));
    assert.equal((await verifyPurity(copy)).ok, false, rel);
  }
  for (const rel of ['_状态/关系.json.bak-20260101', '_状态/关系.json.pre-restore-test.json', '_状态/01-任务/private.md', '库/底片/events/history.jsonl']) {
    const copy = workingCopy(); save(path.join(copy, rel), MARKER); assert.equal((await verifyPurity(copy)).ok, false, rel);
  }
  const copy = workingCopy(), f = path.join(copy, '_状态/适应层.md');
  save(f, fs.readFileSync(f, 'utf8').replace('<!-- adapt:begin -->', '<!-- adapt:begin -->\n' + MARKER));
  assert.equal((await verifyPurity(copy)).ok, false);
});

test('manifest detects changed and extra files, and supports CRLF', async () => {
  let copy = workingCopy(); fs.appendFileSync(path.join(copy, 'README.md'), '\nchanged\n'); assert.equal((await verifyManifest(copy)).ok, false);
  copy = workingCopy(); save(path.join(copy, 'unlisted.txt'), MARKER); assert.equal((await verifyManifest(copy)).ok, false);
  copy = workingCopy(); const f = path.join(copy, 'FILES.sha256'); save(f, fs.readFileSync(f, 'utf8').replace(/\r?\n/g, '\r\n')); assert.equal((await verifyManifest(copy)).ok, true);
});

test('traversal in templates or a checksum manifest is rejected', async () => {
  const src = fixture(), out = path.join(TEMP, 'unsafe-template');
  save(path.join(src, '框架基线/pure-templates.mjs'), "export function makeTemplates(){return {'../escaped.txt':'unsafe'};}\n");
  const r = run(src, out); assert.notEqual(r.status, 0); assert.ok(!fs.existsSync(path.join(TEMP, 'escaped.txt')));
  const copy = workingCopy(); fs.appendFileSync(path.join(copy, 'FILES.sha256'), '0'.repeat(64) + '  ../outside.txt\n');
  const result = await verifyManifest(copy); assert.equal(result.ok, false); assert.match(result.errors.join(' '), /unsafe|path|escape/i);
});

test('directory links cannot be used to read outside a packaged tree', async () => {
  const copy = workingCopy(), outside = path.join(TEMP, 'outside'); save(path.join(outside, 'private.txt'), MARKER);
  fs.symlinkSync(outside, path.join(copy, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.appendFileSync(path.join(copy, 'FILES.sha256'), hash(path.join(outside, 'private.txt')) + '  linked/private.txt\n');
  assert.equal((await verifyManifest(copy)).ok, false); assert.equal((await verifyPurity(copy)).ok, false);
});

test('CLI modules import without running and verifier defaults to its package root', () => {
  for (const f of ['create-pure-baseline.mjs', 'verify-pure-baseline.mjs']) {
    const url = pathToFileURL(path.join(ROOT, '框架基线', f)).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)}); console.log('import-safe');`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(r.stdout.trim(), 'import-safe');
  }
  const r = spawnSync(process.execPath, [path.join(original, '框架基线/verify-pure-baseline.mjs')], { cwd: TEMP, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// A local deployment appendix must never become a new user's identity/history.
test('neutral protocol excludes local deployment notes while retaining later shared rules', async () => {
  const src = fixture(), p = path.join(src, '库/PROTOCOL.md');
  const before = fs.readFileSync(p, 'utf8');
  fs.appendFileSync(p, '\n## 本机部署补记（合成隐私夹具）\n\n' + MARKER + '\n\n## 共享补充规则\nKEEP_SHARED_RULE\n');
  const sourceHash = hash(p);
  const { makeTemplates } = await import('./pure-templates.mjs');
  const generated = makeTemplates(src, 'v-test')['库/PROTOCOL.md'];
  assert.ok(!generated.includes(MARKER));
  assert.ok(!generated.includes('## 本机部署补记'));
  assert.ok(generated.includes('KEEP_SHARED_RULE'));
  assert.ok(generated.includes('态度不改'));
  assert.equal(hash(p), sourceHash);
  assert.ok(before.length > 0);
});

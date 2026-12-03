#!/usr/bin/env node
/**
 * task-context.mjs —— 当前项目/任务的确定与绑定（T-0006 阶段2，R5 返工第二轮）
 *
 * 只做一件事：把「用户这句话指的是哪一摊工作」变成一个可审计、可按会话保存的绑定。
 * 不调用模型、不读 ②、不扫 RAW；目标理解归前台，这里只消费已核实的范围。
 *
 * 判定顺序（2026-10-21 R5-C 之后）：
 *   0. 先抽出「被否定的提及」——「不做 T-0001」「先不做引擎框架搭建了」
 *   1. 明确编号（T-####，可多个）；项目名/别名约束**全部**指定编号
 *   2. 明确项目 + 标注标题
 *   3. 标题强命中（唯一且够强）
 *   4. 只剩下否定/冲突/歧义 —— 返回待澄清，旧绑定挂起，不再当当前范围
 *   5. 延续 —— 只有本会话本平台仍**有效（active）**的绑定才可延续
 *   6. 弱命中/无匹配 —— ambiguous / unknown，不猜
 *
 * 否定必须排在任何「命中」之前：旧版把强命中放在否定前，「先不做引擎框架搭建了」
 * 仍会被标题匹配拉回去，这正是 R5-C 的病灶。
 *
 * 绑定按 `平台__会话` 分开落盘：同一 sessionId 在 Codex 与 ZCode 上是两条线。
 * 旧的无 platform 文件**不再被任何平台认领**，读出来是 `unverified`；
 * 需要认领时显式 `--adopt-legacy`，迁移会写 `migratedFrom`，可追溯。
 *
 * 用法：
 *   node _状态/tools/task-context.mjs resolve --session <id> --platform <平台> --text "..." [--and-bind]
 *   node _状态/tools/task-context.mjs bind    --session <id> --platform <平台> --task T-0004
 *   node _状态/tools/task-context.mjs show    --session <id> --platform <平台>
 *   node _状态/tools/task-context.mjs packet  --session <id> --platform <平台>
 *   node _状态/tools/task-context.mjs adopt-legacy --session <id> --platform <平台>
 *   node _状态/tools/task-context.mjs projects
 *   node _状态/tools/task-context.mjs init
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {taskPacket} from './handoff.mjs';
import {config as runtimeConfig} from './runtime/storage.mjs';
import {workspaceBindings,realDirectory} from './runtime/workspaces.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STATE_DIR = '_状态/任务上下文';
export const REGISTRY = STATE_DIR + '/项目.json';
export const SESSION_DIR = STATE_DIR + '/sessions';

const TASK_ID = /\bT-(\d{4})\b/gi;
// 「继续」类词只证明「还在同一摊」，不证明「是哪一摊」——所以它排在最后一段。
const CONTINUE = /(继续|接着|刚才|上次|那一摊|同一件事|还没做完|往下做|回到刚才|接着弄)/;
// 否定必须带动作，避免「不知道」「不错」这类误伤。
const NEGATE = /(?:先不|不再)(?:做|弄|搞|管|碰|动|看|继续|修|写)|不做|不弄|不搞|不用管|别管|别碰|别动|放下|搁置|先放|暂停/g;

function terms(text) {
  const out = new Set();
  const s = String(text).toLowerCase();
  for (const w of s.match(/[a-z0-9-]{2,}/g) ?? []) out.add(w);
  const cjk = (s.match(/[\u3400-\u9fff]+/g) ?? []).join('');
  for (const n of [3, 2]) for (let i = 0; i + n <= cjk.length; i++) out.add(cjk.slice(i, i + n));
  return out;
}

// 3-gram 命中比 2-gram 更能说明「就是这摊」；2-gram 单独命中只算弱信号。
function score(title, text) {
  const t = terms(title), h = terms(text);
  let s = 0;
  for (const gram of h) {
    if (!t.has(gram)) continue;
    s += [...gram].length >= 3 ? 2 : 1;
  }
  return s;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}
function safeSession(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{6,120}$/.test(id)) throw Error('invalid session id');
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}
function safePlatform(p) {
  return String(p ?? 'dsh').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 24) || 'dsh';
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** 绑定文件名：平台与会话分开，同一 sessionId 在两个宿主上不互相覆盖。 */
export function bindingKey(platform, sessionId) {
  return safePlatform(platform) + '__' + safeSession(sessionId);
}

export function loadProjects(root = ROOT) {
  const reg = readJson(path.join(root, REGISTRY), {schema: 1, projects: []});
  if (reg.schema !== 1 || !Array.isArray(reg.projects)) throw Error('invalid project registry');
  const c=runtimeConfig(root),workspaces=c?workspaceBindings(c).filter(w=>w.enabled&&w.projectId):[];
  const ids=new Set(reg.projects.map(p=>p.projectId));
  for(const w of workspaces){if(ids.has(w.projectId))throw Error('duplicate project identity: '+w.projectId);ids.add(w.projectId);}
  return [...reg.projects.filter(p => p && typeof p.projectId === 'string' && isDir(path.resolve(root, p.factRoot ?? '.'))),
    ...workspaces.map(w=>({projectId:w.projectId,name:w.name,aliases:[],factRoot:w.factRoot,workspaceId:w.id}))];
}

// External fact roots are grants, not an escape from the per-project reader boundary.
export function projectFactRoot(root,project){
  if(project.workspaceId){
    const c=runtimeConfig(root),w=c&&workspaceBindings(c).find(w=>w.enabled&&w.id===project.workspaceId&&w.projectId===project.projectId);
    if(!w||w.factRoot!==project.factRoot)throw Error('project fact root is no longer authorized');
    return realDirectory(w.factRoot);
  }
  const relative=project.factRoot??'.',target=path.resolve(root,relative),rel=path.relative(path.resolve(root),target);
  if(path.isAbsolute(relative)||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('unregistered external fact root');
  return realDirectory(target);
}

/** 任务索引只读 `T-####-*.md` 的第一行标题与状态行；不解析正文。 */
export function taskIndex(root = ROOT, project) {
  const factRoot=projectFactRoot(root,project),tasksDir=project.tasksDir??'_状态/01-任务';
  if(path.isAbsolute(tasksDir)||tasksDir.split(/[\\/]/).includes('..'))throw Error('unsafe tasks directory');
  const dir = path.join(factRoot,tasksDir);
  if(fs.existsSync(dir))realDirectory(dir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(n => /^T-\d{4}-.+\.md$/.test(n))
    .map(n => {
      const file = path.join(dir, n);
      const head = fs.readFileSync(file, 'utf8').split(/\r?\n/, 40);
      const id = (n.match(/^(T-\d{4})/) || [])[1];
      const title = (head.find(l => l.startsWith('# ')) ?? '').replace(/^#\s*/, '');
      const status = (head.find(l => l.startsWith('状态：')) ?? '').replace(/^状态：/, '');
      return {projectId: project.projectId, taskId: id, title, status, file: path.relative(root, file).split(path.sep).join('/')};
    })
    .filter(t => t.taskId);
}

/**
 * 读本平台本会话的绑定。
 * 旧的无 platform 文件不再被任何平台认领：返回 `status:'unverified'`、`platform:null`，
 * 消费方（主题、范围行、packet）一律不得把它当当前范围。
 * @param {string} sessionId
 * @param {{platform?:string}} [opts]
 */
export function loadBinding(root, sessionId, opts = {}) {
  if (!sessionId) return null;
  const platform = safePlatform(opts.platform);
  const dir = path.join(root, SESSION_DIR);
  const fresh = readJson(path.join(dir, bindingKey(platform, sessionId) + '.json'), null);
  if (fresh && fresh.schema === 1 && fresh.sessionId === sessionId && safePlatform(fresh.platform) === platform) return fresh;
  const legacyName = safeSession(sessionId) + '.json';
  const legacy = readJson(path.join(dir, legacyName), null);
  if (legacy && legacy.schema === 1 && legacy.sessionId === sessionId && legacy.platform === undefined) {
    return {...legacy, platform: null, legacy: true, legacyFile: legacyName, status: 'unverified'};
  }
  return null;
}

/** 显式认领一份无 platform 的旧绑定：写入本平台新键，保留 migratedFrom 与旧记录。 */
export function adoptLegacy(root, {sessionId, platform = 'dsh', now = Date.now()}) {
  const dir = path.join(root, SESSION_DIR);
  const legacyName = safeSession(sessionId) + '.json';
  const legacy = readJson(path.join(dir, legacyName), null);
  if (!legacy || legacy.schema !== 1 || legacy.sessionId !== sessionId || legacy.platform !== undefined) return null;
  const record = {
    ...legacy,
    schema: 1,
    platform: safePlatform(platform),
    status: 'active',
    basis: legacy.basis ?? 'legacy-adopted',
    migratedFrom: legacyName,
    migratedAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  writeJson(path.join(dir, bindingKey(platform, sessionId) + '.json'), record);
  return record;
}

/** 句子里点到了哪个项目（项目名/别名/projectId）。同名长串优先，拉丁字按词边界。 */
export function projectHits(text, projects) {
  const s = String(text ?? ''), lower = s.toLowerCase(), found = [];
  for (const p of projects) {
    const names = [p.projectId, p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])]
      .filter(x => typeof x === 'string' && x.trim().length >= 2);
    for (const name of new Set(names)) {
      const n = name.toLowerCase();
      let from = 0;
      for (;;) {
        const at = lower.indexOf(n, from);
        if (at < 0) break;
        const before = at > 0 ? lower[at - 1] : '';
        const after = lower[at + n.length] ?? '';
        const latin = /[a-z0-9]/.test(n);
        const boundary = !latin || (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after));
        if (boundary) found.push({projectId: p.projectId, matched: name, at, len: n.length});
        from = at + n.length;
      }
    }
  }
  found.sort((a, b) => a.at - b.at || b.len - a.len);
  const out = [];
  for (const f of found) {
    if (out.some(o => o.projectId === f.projectId && o.at <= f.at && o.at + o.len > f.at)) continue;
    if (out.some(o => o.at === f.at && o.len > f.len)) continue;
    out.push(f);
  }
  return out;
}

function rankTasks(index, text) {
  return index
    .map(t => ({...t, score: score(t.title, text)}))
    .filter(t => t.score > 0)
    .sort((a, b) => b.score - a.score || a.projectId.localeCompare(b.projectId) || a.taskId.localeCompare(b.taskId));
}

const SENTENCE_BREAKS = ['，', '。', '；', '！', '？', '、', ',', ';', '!', '?', '\n'];

/** 否定动作所在的分句边界。项目名可以写在动作前面，作用域不能只看动作之后。 */
function sentenceBounds(raw, at) {
  let start = 0;
  for (const c of SENTENCE_BREAKS) {
    const i = raw.lastIndexOf(c, Math.max(0, at - 1));
    if (i + 1 > start) start = i + 1;
  }
  let end = raw.length;
  for (const c of SENTENCE_BREAKS) {
    const i = raw.indexOf(c, at);
    if (i >= 0 && i < end) end = i;
  }
  return {start, end};
}

/**
 * 句子里被否定掉的任务：否定词到标点的短窗口里认「具体提及」。
 *
 * 两条判据分开，是因为「否定」的对象必须能被指出来，不能靠一个共享词推断：
 *  · 窗口里点了编号 → 否定对象就是这个编号。标题词不再向外扩张，否则
 *    「不做 T-0001 引擎框架搭建，改做 T-0002 引擎验收测试」会因为共享「引擎」
 *    把后半句明确要的 T-0002 一起吞掉。
 *  · 窗口里没有编号 → 才按标题相似度判断，且只取最像的那一组。共享一个词
 *    不足以说「用户否定了它」；真的分不出来时并列，留待澄清。
 *
 * 作用域按**这次否定自己所在的分句**算，动作前后的项目名都算数：
 * 「甲项目先不做 T-0001，改做乙项目的 T-0001」的项目在「先不做」之前，
 * 只看动作之后的窗口会落空，再回退到整句就把后半句的乙也划进了否定。
 * 本分句没有项目名时，才回退到整句（「先不做引擎框架搭建了」这类无项目句）。
 *
 * 每条结果带 `negatedAt / sentenceStart / sentenceEnd`：判定某次提及是否落在
 * 这次否定的分句里，由提及自己算，不靠全局按编号过滤——另一个分句里点了
 * 同一个编号，不该把本分句的正向目标一起删掉。
 */
export function negatedTasks(index, text, opts = {}) {
  const raw = String(text ?? '');
  const projects = Array.isArray(opts.projects) ? opts.projects : [];
  const scoped = Array.isArray(opts.scopedIds) ? opts.scopedIds : [];
  const hits = [];
  // 去重键必须带上「这次否定动作自己的位置」。同一个任务在两句里各被否定一次，
  // 是两件事：只按 项目+任务 去重会把第二次丢掉，那个分句里的提及随后找不到
  // 覆盖它的否定，就被当成正向目标采用（N1）。面向人的摘要可以去重，内部事实不能先丢。
  const push = (t, meta) => {
    if (!hits.some(h => h.taskId === t.taskId && h.projectId === t.projectId && h.negatedAt === meta.negatedAt)) {
      hits.push({...t, ...meta});
    }
  };
  for (const m of raw.matchAll(NEGATE)) {
    const at = m.index;
    const actionEnd = at + m[0].length;
    const {start, end} = sentenceBounds(raw, at);
    // 窗口仍从动作之后算到本分句结束；本分句没有收尾标点时维持原来的 20 字符上限。
    const tail = raw.slice(actionEnd, end);
    const window = end === raw.length && tail.length > 20 ? tail.slice(0, 20) : tail;
    if (!window.trim()) continue;
    const localIds = projects.length ? [...new Set(projectHits(window, projects).map(h => h.projectId))] : [];
    const sentenceIds = projects.length
      ? [...new Set(projectHits(raw.slice(start, Math.max(end, actionEnd)), projects).map(h => h.projectId))]
      : [];
    const scope = localIds.length ? localIds : (sentenceIds.length ? sentenceIds : scoped);
    const meta = {negatedAt: at, sentenceStart: start, sentenceEnd: end};
    const ids = [...new Set([...window.matchAll(/\bT-(\d{4})\b/gi)].map(x => 'T-' + x[1]))];
    if (ids.length) {
      for (const tid of ids) {
        const sameId = index.filter(t => t.taskId === tid);
        const inScope = sameId.filter(t => scope.includes(t.projectId));
        // 分句点了项目、但那个项目里没有这个编号：不把否定的帽子扣到别的项目头上。
        const targets = scope.length ? inScope : sameId;
        for (const t of targets) push(t, meta);
      }
      continue;
    }
    const pool = scope.length ? index.filter(t => scope.includes(t.projectId)) : index;
    const scored = pool.map(t => ({...t, negScore: score(t.title, window)})).filter(t => t.negScore > 0);
    if (!scored.length) continue;
    const top = Math.max(...scored.map(t => t.negScore));
    for (const t of scored) if (t.negScore === top) push(t, meta);
  }
  return hits;
}

/** 这一次提及是否落在某次否定的分句范围内（项目归属另判）。 */
function withinNegation(negation, mention) {
  if (typeof negation.sentenceStart !== 'number' || typeof negation.sentenceEnd !== 'number') return true;
  return mention.at >= negation.sentenceStart && mention.at < negation.sentenceEnd;
}

/**
 * 句子里每一次任务编号提及，各自带局部项目归属。
 *
 * 「不做甲的 T-0001，改做乙的 T-0001」有两个 T-0001，一次被否定、一次是正向目标。
 * 先把整句编号去重再统一判断，会把它们并成一条，然后连正向目标一起抹掉。
 *
 * 项目归属就近取：编号前同一分句里最近的项目名；没有就继承前面最近一次带项目的提及；
 * 再没有才用整句点到的项目。
 */
export function taskMentions(raw, projects, scopedIds = []) {
  const text = String(raw ?? '');
  const out = [];
  let inherited = [];
  for (const m of text.matchAll(TASK_ID)) {
    const at = m.index;
    const before = text.slice(Math.max(0, at - 24), at);
    const cut = Math.max(...['，', '。', '；', '、', ',', ';', '!', '?', '\n'].map(c => before.lastIndexOf(c)));
    const local = cut >= 0 ? before.slice(cut + 1) : before;
    const localIds = projects.length ? [...new Set(projectHits(local, projects).map(h => h.projectId))] : [];
    if (localIds.length) inherited = localIds;
    out.push({taskId: 'T-' + m[1], at, projectIds: localIds.length ? localIds : (inherited.length ? inherited : scopedIds)});
  }
  return out;
}

/** 该会话当前**有效**工作范围的标题串，供 ② 主题加权用；挂起/未确认都返回空串。 */
export function topicForSession(root, sessionId, opts = {}) {
  try {
    const binding = loadBinding(root, sessionId, opts);
    if (!binding || binding.status !== 'active') return '';
    const project = loadProjects(root).find(p => p.projectId === binding.projectId);
    if (!project) return '';
    return taskIndex(root, project)
      .filter(t => binding.taskSet.includes(t.taskId))
      .map(t => t.title)
      .join(' ');
  } catch {
    return '';
  }
}

/**
 * 构造绑定记录，不落盘。多消息批次要先把整批 fold 完再写一次，
 * 所以「造记录」必须能从「写记录」里拆出来。
 */
export function buildBindingRecord(root, input) {
  const {sessionId, projectId, taskId, taskSet, basis, platform = 'dsh', scope = 'parent', parentSessionId, now = Date.now()} = input;
  if (!sessionId) throw Error('binding requires a real session id');
  const projects = loadProjects(root);
  const project = projects.find(p => p.projectId === projectId);
  if (!project) throw Error('unknown projectId: ' + projectId);
  const ids = taskSet?.length ? [...new Set(taskSet)] : taskId ? [taskId] : [];
  if (!ids.length) throw Error('binding requires a task id');
  const known = new Set(taskIndex(root, project).map(t => t.taskId));
  for (const id of ids) if (!known.has(id)) throw Error('task not in project index: ' + project.projectId + '/' + id);
  const record = {
    schema: 1,
    platform: safePlatform(platform),
    sessionId,
    projectId: project.projectId,
    taskId: ids.length === 1 ? ids[0] : null,
    taskSet: ids,
    factRoot: project.factRoot,
    basis: basis ?? 'explicit',
    scope: scope === 'child' ? 'child' : 'parent',
    status: 'active',
    updatedAt: new Date(now).toISOString(),
  };
  if (scope === 'child' && parentSessionId) record.parentSessionId = parentSessionId;
  return record;
}

/**
 * 写绑定。platform 参与文件名；子 agent 用自己的 sessionId 绑，父绑定不动。
 */
export function bind(root, input) {
  const record = buildBindingRecord(root, input);
  writeJson(path.join(root, SESSION_DIR, bindingKey(input.platform ?? 'dsh', input.sessionId) + '.json'), record);
  return record;
}

/** 把一份绑定记录改成挂起态，不落盘。 */
export function suspendedRecord(binding, {reason = 'unresolved', now = Date.now()} = {}) {
  const record = {...binding, status: 'suspended', suspendedReason: String(reason), suspendedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()};
  delete record.legacy;
  delete record.legacyFile;
  return record;
}

/**
 * 把当前绑定挂起：保留历史，但不再当作本轮已核实范围。
 * 明确否定旧任务、切换项目、冲突/歧义时调用；下一句只说「继续」不能复活它。
 */
export function suspend(root, {sessionId, platform = 'dsh', reason = 'unresolved', now = Date.now()}) {
  const b = loadBinding(root, sessionId, {platform});
  if (!b || b.legacy || b.status === 'suspended') return b;
  const record = suspendedRecord(b, {reason, now});
  writeJson(path.join(root, SESSION_DIR, bindingKey(platform, sessionId) + '.json'), record);
  return record;
}

/** 把一份绑定记录标成「未核实」，不落盘。与挂起分开：这不是用户的判断，是解析没做成。 */
export function staleRecord(binding, {reason = 'resolve-failed', batchId = null, now = Date.now()} = {}) {
  const record = {...binding, status: 'stale', staleReason: String(reason), staleBatchId: batchId, staleAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString()};
  delete record.legacy;
  delete record.legacyFile;
  return record;
}

/**
 * 把一个仍 active 的绑定标成「未核实」。
 *
 * 本批的解析失败了，我们就不知道这句话要去哪一摊。旧绑定留着看历史，
 * 但它不能再被当成当前范围：范围行、主题、`packet`、下一句「继续」都不认它。
 * 这和 `suspend` 不是一回事——挂起是「用户否定了」，stale 是「我们没判断出来」。
 */
export function markStale(root, {sessionId, platform = 'dsh', reason = 'resolve-failed', batchId = null, now = Date.now()}) {
  const b = loadBinding(root, sessionId, {platform});
  if (!b || b.legacy || b.status !== 'active') return b;
  const record = staleRecord(b, {reason, batchId, now});
  writeJson(path.join(root, SESSION_DIR, bindingKey(platform, sessionId) + '.json'), record);
  return record;
}

/**
 * 解析一句话指向哪一摊工作。纯函数：不写盘。
 *
 * `binding` 可以显式传入：一批消息要按顺序 fold 时，后一句必须看到前一句刚落下的目标，
 * 而不是盘上那一条。不传才读盘。
 *
 * `intent` 说明这一句在做什么，供调用方决定要不要改绑定：
 *   switch    — 明确指向某个目标（解析成没成，另有 decision）
 *   unsettled — 有工作信号但指向不清（项目已定任务未定、多个候选）
 *   negate    — 明确否定
 *   continue  — 只是延续
 *   none      — 不含工作信号（问候、道谢、闲聊），不该动绑定
 */
export function resolve(root, options = {}) {
  const {sessionId, text, platform = 'dsh', now = Date.now()} = options;
  if (!sessionId) throw Error('resolve requires a real session id');
  const raw = String(text ?? '');
  const projects = loadProjects(root);
  const index = projects.flatMap(p => taskIndex(root, p));
  const empty = {projectId: null, taskId: null, taskSet: [], candidates: [], note: ''};
  const scope = projectHits(raw, projects);
  const scopedIds = [...new Set(scope.map(s => s.projectId))];
  const effectiveIds=scopedIds.length?scopedIds:options.defaultProjectId?[options.defaultProjectId]:[];
  const negated = negatedTasks(index, raw, {scopedIds:effectiveIds, projects});
  const negKeys = new Set(negated.map(t => t.projectId + '/' + t.taskId));
  // `negated` 保留每一次否定事件（同一个任务被否定两次就是两条，位置各自可查）。
  // 下面要给人看的候选与措辞按任务去重，免得「T-0001、T-0001」这样的重复摘要。
  const negatedBrief = [...new Map(negated.map(t => [t.projectId + '/' + t.taskId, t])).values()];
  const binding = Object.prototype.hasOwnProperty.call(options, 'binding')
    ? options.binding
    : loadBinding(root, sessionId, {platform});

  // 1. 明确编号：先抽出每一次「提及」和每一次「否定」，再按原文位置依次应用。
  //    只把正向提及汇总成集合会丢掉顺序：「改做 T-0001，不做 T-0001，改做 T-0002」里
  //    T-0001 先被选中、又被撤回，汇总做法会把它跟 T-0002 一起留下（N2）。
  //    顺序里每个事件只做一件事：正向指定把目标放进当前集合，否定把对应目标撤出，
  //    之后再次指定可以恢复。项目归属仍取每次提及自己的局部项目，不借机猜项目。
  const mentions = taskMentions(raw, projects, effectiveIds);
  if (mentions.length) {
    const events = [
      ...negated.map(n => ({at: n.negatedAt, rank: 0, negation: n})),
      ...mentions.map(m => ({at: m.at, rank: 1, mention: m})),
    ].sort((a, b) => a.at - b.at || a.rank - b.rank);
    const picked = new Map();
    const missing = [];
    for (const event of events) {
      if (event.negation) {
        picked.delete(event.negation.projectId + '/' + event.negation.taskId);
        continue;
      }
      const mention = event.mention;
      const sameId = index.filter(t => t.taskId === mention.taskId);
      if (!sameId.length) { missing.push(mention.taskId); continue; }
      const scoped = mention.projectIds.length ? sameId.filter(t => mention.projectIds.includes(t.projectId)) : sameId;
      if (!scoped.length) { missing.push(mention.taskId); continue; }
      // 落在否定分句里的提及是被否定的对象，不是一次选择；撤回由同一分句的否定事件负责。
      const negatedHere = negated.some(n => n.taskId === mention.taskId && withinNegation(n, mention) &&
        (!mention.projectIds.length || mention.projectIds.includes(n.projectId)));
      if (negatedHere) continue;
      for (const t of scoped) picked.set(t.projectId + '/' + t.taskId, t);
    }
    const kept = [...picked.values()];
    // 「已排除」只报这一次结果里真正没被采用的编号：先选后撤回、撤回后又选回来的，
    // 都不该出现在这句摘要里。
    const excludedIds = [...new Set(negated.filter(n => !picked.has(n.projectId + '/' + n.taskId)).map(n => n.taskId))];
    if (!kept.length) {
      if (missing.length) {
        return {...empty, decision: 'unknown', intent: 'switch', negated, note: (scopedIds.length ? '项目 ' + scopedIds.join('/') + ' 里没有：' : '任务编号不在已登记项目索引内：') + [...new Set(missing)].join('、')};
      }
      return {
        ...empty,
        decision: 'unknown',
        intent: 'negate',
        negated,
        candidates: negatedBrief,
        note: excludedIds.length
          ? '你否定了 ' + excludedIds.join('、') + '，没给出新的目标；要接的是哪一摊？'
          : '这条消息里没有留下还在的目标；要接的是哪一摊？',
      };
    }
    if (missing.length) {
      return {...empty, decision: 'unknown', intent: 'switch', negated, note: '有编号对不上：' + [...new Set(missing)].join('、')};
    }
    const projectsHit = [...new Set(kept.map(t => t.projectId))];
    if (projectsHit.length > 1) {
      return {...empty, decision: 'ambiguous', intent: 'unsettled', candidates: kept, negated, note: '跨项目的多个任务：' + projectsHit.join(' / ') + '，需指定项目'};
    }
    const chosen = kept;
    return {
      ...empty,
      decision: 'explicit',
      intent: 'switch',
      projectId: projectsHit[0],
      taskId: chosen.length === 1 ? chosen[0].taskId : null,
      taskSet: [...new Set(chosen.map(t => t.taskId))],
      candidates: chosen,
      negated,
      note: (excludedIds.length ? '已排除你否定的：' + excludedIds.join('、') + '；' : '') + '用户明确指定',
    };
  }

  // 2. 明确项目：项目已定，在项目内挑任务；挑不出就交回前台问。
  if (scopedIds.length) {
    const pool = index.filter(t => scopedIds.includes(t.projectId) && !negKeys.has(t.projectId + '/' + t.taskId));
    const ranked = rankTasks(pool, raw);
    if (ranked.length && ranked[0].score >= 3) {
      const top = ranked[0].score, best = ranked.filter(t => t.score === top);
      if (best.length === 1) {
        return {...empty, decision: 'auto', intent: 'switch', projectId: best[0].projectId, taskId: best[0].taskId, taskSet: [best[0].taskId], candidates: best, negated, note: '项目内标题唯一命中（' + top + ' 个词）'};
      }
      return {...empty, decision: 'ambiguous', intent: 'unsettled', candidates: best, negated, note: '项目内多个合理候选，需澄清'};
    }
    if (scopedIds.length === 1) return {...empty, decision: 'project', intent: 'unsettled', projectId: scopedIds[0], candidates: pool.slice(0, 5), negated, note: '项目已定，任务未定'};
    return {...empty, decision: 'ambiguous', intent: 'unsettled', candidates: pool.slice(0, 5), negated, note: '同时点到多个项目：' + scopedIds.join(' / ')};
  }

  // 3. 标题强命中：唯一且够强才采用；被否定的候选先剔掉。
  const rankedAll = rankTasks(index.filter(t => (!options.defaultProjectId||t.projectId===options.defaultProjectId)&&!negKeys.has(t.projectId + '/' + t.taskId)), raw);
  if (rankedAll.length && rankedAll[0].score >= 3) {
    const top = rankedAll[0].score, best = rankedAll.filter(t => t.score === top);
    if (best.length === 1) {
      return {...empty, decision: 'auto', intent: 'switch', projectId: best[0].projectId, taskId: best[0].taskId, taskSet: [best[0].taskId], candidates: best, negated, note: '标题唯一命中（' + top + ' 个词）'};
    }
    return {...empty, decision: 'ambiguous', intent: 'unsettled', candidates: best, negated, note: '多个合理候选（' + top + ' 个词），需澄清'};
  }

  // 4. 只剩否定：明确说了不做哪一摊，必须交回澄清，不能被「继续」拉回。
  if (negated.length) {
    const dropped = binding && binding.status === 'active'
      ? negated.filter(t => t.projectId === binding.projectId && binding.taskSet.includes(t.taskId))
      : [];
    return {
      ...empty,
      decision: 'unknown',
      intent: 'negate',
      negated,
      candidates: negatedBrief,
      note: '你说先放下「' + negatedBrief.map(t => t.title).join('」「') + '」' + (dropped.length ? '；那一摊先挂起' : '') + '。要接的是哪一摊？',
    };
  }

  // 5. 延续：只认本会话本平台仍然有效（active）的绑定；挂起与未核实都不能复活。
  if (binding && CONTINUE.test(raw)) {
    if (binding.status !== 'active') {
      const note = binding.status === 'suspended'
        ? '上一摊已挂起（' + (binding.suspendedReason ?? '待澄清') + '）；要恢复请点名'
        : binding.status === 'stale'
          ? '上一批的范围解析失败了，旧目标没被确认（' + (binding.staleReason ?? 'resolve-failed') + '）；说清是哪一摊再继续，别按旧的来'
          : '上一份绑定未确认来源，不能直接沿用';
      return {...empty, decision: 'unknown', intent: 'continue', note};
    }
    const project = projects.find(p => p.projectId === binding.projectId);
    if (project) {
      const alive = binding.taskSet.filter(id => taskIndex(root, project).some(t => t.taskId === id));
      if (alive.length === binding.taskSet.length) {
        return {
          ...empty,
          decision: 'continued',
          intent: 'continue',
          projectId: binding.projectId,
          taskId: alive.length === 1 ? alive[0] : null,
          taskSet: alive,
          candidates: index.filter(t => t.projectId === binding.projectId && alive.includes(t.taskId)),
          note: '沿用本会话绑定（依据：' + binding.basis + (binding.scope === 'child' ? ' · 子任务' : '') + '）',
        };
      }
      return {...empty, decision: 'unknown', intent: 'continue', note: '旧绑定里有任务已不在索引内：' + binding.taskSet.filter(id => !alive.includes(id)).join('、')};
    }
  }

  // 6. 弱命中：给候选让人选，但不自动采用。
  if (rankedAll.length) return {...empty, decision: 'ambiguous', intent: 'unsettled', candidates: rankedAll.slice(0, 5), negated, note: '命中过弱，需澄清'};

  // 7. 无匹配、也没有任何工作信号：问候与闲聊走这里，不能因此挂起已有范围。
  return {...empty, decision: 'unknown', intent: 'none', negated, note: '未命中任何已登记任务，标 unknown 或按新任务流程建立'};
}

/** 结论落成一句自然话；内部 ID 只在首次采用或切换时说一次。 */
export function describe(result) {
  switch (result.decision) {
    case 'explicit': return '按你点的这摊来：' + (result.taskSet.join('、') || (result.taskId ?? ''));
    case 'continued': return '接着上一摊：' + result.taskSet.join('、');
    case 'auto': return '看起来是 ' + result.taskId + '，先按这个走。';
    case 'project': return '项目定了，是哪个任务你说一声。';
    case 'ambiguous': {
      const n = result.candidates.length;
      return n === 1
        ? '只有一个弱匹配：' + result.candidates[0].taskId + '，你确认一下。'
        : '这几个都像：' + result.candidates.map(c => c.taskId).join('、') + '。你说是哪个。';
    }
    default: return result.negated?.length ? result.note : '对不上已登记的任务，先记成 unknown。';
  }
}

/**
 * 一句话的结果落成「下一份绑定」，不写盘。
 * · explicit / auto → 换成这份绑定（覆盖挂起状态，等于恢复）；
 * · 否定 / 明确要切到别处 / 指向不清，且旧绑定仍 active → 挂起旧绑定；
 * · 不含工作信号的输入（问候、道谢、闲聊）一律不动绑定。
 */
function applyResolved(root, {sessionId, platform, now, current, result}) {
  const usable = result.decision === 'explicit' || result.decision === 'auto';
  if (usable && result.projectId && result.taskSet.length) {
    const same = current && current.status === 'active' && current.projectId === result.projectId && current.taskSet.join() === result.taskSet.join();
    if (same) return {result, binding: current, changed: false, intent: result.intent};
    const binding = buildBindingRecord(root, {
      sessionId,
      projectId: result.projectId,
      taskSet: result.taskSet,
      basis: result.decision === 'auto' ? 'auto' : 'explicit',
      platform,
      scope: current?.scope === 'child' ? 'child' : 'parent',
      parentSessionId: current?.parentSessionId,
      now,
    });
    return {result, binding, changed: true, intent: result.intent};
  }
  const suspendable = result.intent === 'negate' || result.intent === 'switch' || result.intent === 'unsettled';
  if (suspendable && current && current.status === 'active' && !current.legacy) {
    const reason = result.intent + (result.negated?.length ? ':negated' : '');
    return {result, binding: suspendedRecord(current, {reason, now}), changed: true, suspended: true, intent: result.intent};
  }
  return {result, binding: current, changed: false, intent: result.intent};
}

/**
 * 前台解析 + 落绑定。
 *
 * `texts` 给一整批真人输入时，按顺序一句一句往下走，后一句看见的是前一句刚定下的目标
 * ——「改做 T-0002」再「继续按这个做」必须落在 T-0002，不能因为只读最后一句而沿用旧绑定。
 * 整批只写一次盘：中途不落半成品，调用方拿到的永远是这一批结束时的状态。
 *
 * `bind:false` 是纯读预览：只解析，不写绑定也不挂起。CLI 的 `resolve` 不带 --and-bind 走这条。
 */
export function resolveAndBind(root, options = {}) {
  const {sessionId, platform = 'dsh', now = Date.now()} = options;
  const shouldBind = options.bind !== false;
  const series = Array.isArray(options.texts) && options.texts.length ? options.texts : [options.text];
  const initial = loadBinding(root, sessionId, {platform});
  let current = initial, result = null, changed = false, suspended = false, intent = 'none';
  // 本批最近一次「明确目标」落在哪一摊。收尾的那句「继续」/「谢谢」不会写进这里，
  // 但也不会把它抹掉；只有后句又把目标否定/挂起，才收回这次确认。
  let explicitKey = null;
  const activeKey = binding => binding && binding.status === 'active' && binding.projectId && Array.isArray(binding.taskSet) && binding.taskSet.length
    ? binding.projectId + '|' + binding.taskSet.join('、')
    : null;
  for (const text of series) {
    const step = applyResolved(root, {
      sessionId, platform, now, current,
      result: resolve(root, {sessionId, text, platform, now, binding: current,defaultProjectId:options.defaultProjectId}),
    });
    const usable = step.result.decision === 'explicit' || step.result.decision === 'auto';
    if (usable) explicitKey = activeKey(step.binding);
    else if (step.suspended) explicitKey = null;
    // 整批的意图取最后一句有工作信号的那句：一句「谢谢」不该把前面刚落下的目标抹成闲聊。
    if (step.result.intent && step.result.intent !== 'none') intent = step.result.intent;
    current = step.binding;
    result = step.result;
    changed = changed || step.changed;
    suspended = suspended || !!step.suspended;
  }
  // 解除「未核实」的判据不是尾句 decision，也不是盘上碰巧还是 active：
  // 本批确实明确确认过一个目标，且那个目标就是最终生效的绑定。只看尾句会把
  // 「改做 T-0002」+「继续」误判成没确认；只看 active 又会把写不下 stale 的旧目标放回来。
  const finalKey = activeKey(current);
  const confirmed = !!(explicitKey && finalKey && explicitKey === finalKey);
  if (!shouldBind) return {result, binding: initial, changed: false, suspended: false, intent, confirmed, preview: true};
  if (changed && current) writeJson(path.join(root, SESSION_DIR, bindingKey(platform, sessionId) + '.json'), current);
  return {result, binding: current, changed, ...(suspended ? {suspended: true} : {}), intent, confirmed};
}

/**
 * 绑定 → ③ 精确工作包。只认已核实、未挂起的绑定。
 */
export function packetFor(root, {sessionId, platform = 'dsh', limit = 6000} = {}) {
  const binding = loadBinding(root, sessionId, {platform});
  if (!binding) return {ok: false, code: 'NO_BINDING', note: '本会话还没有绑定工作范围'};
  if (binding.legacy) return {ok: false, code: 'UNVERIFIED_BINDING', note: '旧绑定没有平台来源，先 task-context.mjs adopt-legacy 显式认领'};
  if (binding.status === 'stale') return {ok: false, code: 'BINDING_STALE', note: '上一批范围解析失败，旧目标没有被确认（' + (binding.staleReason ?? 'resolve-failed') + '）；要恢复请明确点名任务'};
  if (binding.status !== 'active') return {ok: false, code: 'BINDING_SUSPENDED', note: '本会话工作范围已挂起（' + (binding.suspendedReason ?? '待澄清') + '）'};
  const project = loadProjects(root).find(p => p.projectId === binding.projectId);
  if (!project) return {ok: false, code: 'PROJECT_GONE', note: '绑定里的项目已不在注册表：' + binding.projectId};
  const factRoot = projectFactRoot(root,project);
  const tasks = [];
  for (const taskId of binding.taskSet) {
    try {
      const packet = taskPacket(factRoot, taskId, {limit});
      tasks.push({taskId, ok: true, ...packet});
    } catch (error) {
      tasks.push({taskId, ok: false, code: 'PACKET_FAILED', error: error.message});
    }
  }
  return {
    ok: tasks.every(t => t.ok),
    projectId: binding.projectId,
    factRoot: project.factRoot ?? '.',
    taskSet: binding.taskSet,
    basis: binding.basis,
    platform: binding.platform,
    tasks,
  };
}

export function init(root = ROOT) {
  const reg = path.join(root, REGISTRY);
  if (fs.existsSync(reg)) return readJson(reg, null);
  const project = {
    projectId: 'dsh-desktop',
    name: 'DSH 桌面版',
    factRoot: '.',
    tasksDir: '_状态/01-任务',
    aliases: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeJson(reg, {schema: 1, projects: [project]});
  return {schema: 1, projects: [project]};
}

// ───────────────────────── CLI ─────────────────────────
// 布尔开关不消费下一项；带值选项缺值/未知参数明确失败；位置不影响结果。
const FLAGS = new Set(['and-bind', 'adopt-legacy']);
const VALUED = new Set(['session', 'text', 'task', 'project', 'platform', 'limit', 'root']);

function parseArgs(argv) {
  const [, ...rest] = argv;
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) throw Error('unexpected argument: ' + token);
    const key = token.slice(2);
    if (FLAGS.has(key)) { opt[key] = true; continue; }
    if (!VALUED.has(key)) throw Error('unknown option: ' + token);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw Error('missing value for ' + token);
    opt[key] = value;
    i++;
  }
  return opt;
}

function cli(argv) {
  const [cmd] = argv;
  const opt = parseArgs(argv);
  const platform = opt.platform ?? 'dsh';
  const root = opt.root ? path.resolve(opt.root) : ROOT;
  if (cmd === 'init') return console.log(JSON.stringify(init(root), null, 1));
  if (cmd === 'projects') return console.log(JSON.stringify(loadProjects(root), null, 1));
  if (cmd === 'resolve') {
    if (!opt.session) throw Error('resolve requires --session');
    if (opt.text === undefined) throw Error('resolve requires --text');
    // 不带 --and-bind 是纯读：只回答「这句话指哪一摊」，不落绑定、不挂起。
    // 想预览却顺手改了本会话范围，是这一条要挡的事。
    if (!opt['and-bind']) {
      const result = resolve(root, {sessionId: opt.session, text: opt.text, platform});
      const binding = loadBinding(root, opt.session, {platform});
      return console.log(JSON.stringify({...result, say: describe(result), binding, changed: false, preview: true}, null, 1));
    }
    const {result, binding, changed, suspended} = resolveAndBind(root, {sessionId: opt.session, text: opt.text, platform});
    return console.log(JSON.stringify({...result, say: describe(result), binding, changed, ...(suspended ? {suspended: true} : {})}, null, 1));
  }
  if (cmd === 'bind') {
    if (!opt.session) throw Error('bind requires --session');
    const ids = String(opt.task ?? '').toUpperCase().match(/T-\d{4}/g) ?? [];
    return console.log(JSON.stringify(bind(root, {sessionId: opt.session, projectId: opt.project ?? 'dsh-desktop', taskSet: ids, basis: 'explicit', platform}), null, 1));
  }
  if (cmd === 'show') {
    if (!opt.session) throw Error('show requires --session');
    return console.log(JSON.stringify(loadBinding(root, opt.session, {platform}), null, 1));
  }
  if (cmd === 'packet') {
    if (!opt.session) throw Error('packet requires --session');
    return console.log(JSON.stringify(packetFor(root, {sessionId: opt.session, platform, limit: Number(opt.limit) || 6000}), null, 1));
  }
  if (cmd === 'adopt-legacy') {
    if (!opt.session) throw Error('adopt-legacy requires --session');
    return console.log(JSON.stringify(adoptLegacy(root, {sessionId: opt.session, platform}), null, 1));
  }
  throw Error('usage: task-context.mjs <init|projects|resolve|bind|show|packet|adopt-legacy> [--session id] [--platform p] [--root dir] [--text ...] [--task T-0004] [--project id] [--and-bind]');
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error('error: ' + error.message);
    process.exitCode = 2;
  }
}

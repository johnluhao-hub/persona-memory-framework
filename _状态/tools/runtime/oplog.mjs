#!/usr/bin/env node
/**
 * oplog.mjs —— 稳定操作瘦收据（T-0006 R3）
 *
 * 为什么要有它：
 *   去重凭据现在是 `commits/<hash(key)>.json` 这个文件本身 —— 但它同时是一份
 *   完整的 before/after 计划，几 MB。想回收正文就得先回答「这个 key 做过没有」，
 *   而那个答案只占几十字节。把答案抽出来，大正文才有资格被搬走。
 *
 * 收据里只放四样东西，别的都不放：
 *   1. 操作 ID（与 journal 同名，= hash(key)）
 *   2. 输入哈希（同键异输入必须拒绝）
 *   3. 已完成状态与完成时刻
 *   4. 关联提交：每个 effect 的路径与 afterHash（不存正文）
 *
 * 位置 `_状态/运行时/oplog/` —— 不在 jobs、不在 commits。
 * 归档 jobs 或 commits 都不影响它，归档之后 `hasEffect()` 照样答得出来。
 *
 * 旧日志回退：没有瘦收据时，仍认活跃的 `commits/<id>.json`（`hasEffect`）。
 * 迁移是幂等的、可中断的 —— `migrate()` 只补缺的，从不改已有的。
 *
 * 用法：
 *   node _状态/tools/runtime/oplog.mjs list
 *   node _状态/tools/runtime/oplog.mjs show <key 或 id>
 *   node _状态/tools/runtime/oplog.mjs migrate          # 扫 commits 补收据，幂等
 */

import fs from 'node:fs';
import path from 'node:path';
import {hash, json, readJson, atomic, config, runtimeDir} from './storage.mjs';
import {withLibraryLock} from './lock.mjs';

const ID = /^[a-f0-9]{64}$/;
const conflict = (id, reason) => Object.assign(Error('operation receipt conflict: '+id+' ('+reason+')'), {code:'RECEIPT_CONFLICT', operationId:id});
const identityMatches = (r, id) => r?.schema === 1 && r.id === id && typeof r.key === 'string' && r.key.length > 0 && hash(r.key) === id && ID.test(r.inputHash ?? '');
function checkedDonePlan(plan, id) {
  if (!identityMatches(plan, id) || plan.status !== 'DONE' || !Array.isArray(plan.changes)) throw conflict(id, 'invalid DONE plan');
  return plan;
}

const oplogRoot = root => path.join(runtimeDir(root), 'oplog');
const opFile = (root, id) => path.join(oplogRoot(root), id + '.json');
const journalFile = (root, id) => path.join(runtimeDir(root), 'commits', id + '.json');

/** 由操作 key 得到与 journal 同名的 id。 */
export const opId = key => hash(key);

function slim(root, plan) {
  const c = config(root);
  const effects = (plan.changes ?? []).map(x => ({path: x.path, afterHash: x.afterHash ?? null}));
  return {
    schema: 1,
    id: plan.id,
    key: plan.key ?? null,
    inputHash: plan.inputHash ?? null,
    status: plan.status ?? 'DONE',
    at: plan.at ?? null,
    // 同库绑定：换了库，同一 key 也不该被当成同一个操作。
    libraryId: c?.libraryId ?? null,
    commitId: plan.id,
    changed: effects.length,
    effects,
  };
}

/** 读瘦收据。文件不在或内容坏掉都返回 null —— 空文件、半截 JSON 不是证据。 */
export function readOp(root, id) {
  if (!ID.test(id)) throw Error('bad operation id: ' + id);
  const file = opFile(root, id);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 读一条**有效**收据：文件在、能解析、schema 对、状态是 DONE、且属于这个库。
 *
 * 缺失返回null；已有但损坏、未完成、身份不符则抛RECEIPT_CONFLICT。
 * 无效凭据既不能证明做过，也不能证明没做过，必须保留现场供核验。
 * libraryId 为 null 表示「当前库没有身份」（测试库），此时只接受同样没有身份的收据；
 * 真实库两边都有 id，必须相等才算同一个操作。
 */
export function validOp(root, id, {libraryId} = {}) {
  if (!ID.test(id)) return null;
  if (!fs.existsSync(opFile(root, id))) return null;
  const rec = readOp(root, id);
  const wanted = libraryId !== undefined ? libraryId : (config(root)?.libraryId ?? null);
  // A damaged receipt is uncertainty, not proof that the operation never ran.
  // Replaying here can overwrite a newer result after the large plan was archived.
  if (!identityMatches(rec, id) || rec.status !== 'DONE' || rec.commitId !== id ||
      !Array.isArray(rec.effects) || rec.changed !== rec.effects.length ||
      rec.effects.some(e => !e || typeof e.path !== 'string' || !(e.afterHash === null || ID.test(e.afterHash ?? '')))) throw conflict(id, 'invalid receipt');
  if ((rec.libraryId ?? null) !== (wanted ?? null)) throw conflict(id, 'different library');
  return rec;
}

/**
 * 写瘦收据。只有完成态才配留下来：
 *   - 没有完成的计划（PREPARED/RUNNING）写进来会造成「没做过却像做过」，一律拒绝；
 *   - 已有同库同输入的收据：先到先得，不覆盖；
 *   - 已有但坏掉、未完成或属于别的库：默认报冲突，不覆盖、不推断未执行；
 *     replace=true 时才重写（调用方刚提交完，这条收据本来就该属于本库）。
 */
export function recordOp(root, plan, {replace = false} = {}) {
  if (!plan?.id || !ID.test(plan.id)) throw Error('recordOp requires a plan with an id');
  if (plan.status !== 'DONE') {
    // 不抛错：调用方可能正处在一批操作里，一条未完成不该打断整批。
    return {schema: 1, id: plan.id, status: plan.status ?? null, recorded: false, reason: 'NOT_DONE'};
  }
  checkedDonePlan(plan, plan.id);
  const file = opFile(root, plan.id);
  if (fs.existsSync(file) && !replace) {
    const existing = validOp(root, plan.id);
    if (existing && existing.status === 'DONE' && existing.inputHash === plan.inputHash) return existing;
    return null;
  }
  const rec = slim(root, plan);
  atomic(file, json(rec));
  return rec;
}

/**
 * 这个稳定操作做过了没有。只认**有效**证据：
 *   瘦收据（归档后仍在，需 DONE 且属本库）→ 活跃 journal（只认 DONE 计划）。
 * 未完成计划不算完成；异常既存收据报冲突，不能当成不存在而重放。
 */
export function lookupEffect(root, key) {
  const id = hash(key);
  const receipt = validOp(root, id);
  if (receipt) return receipt;
  const legacy = journalFile(root, id);
  if (!fs.existsSync(legacy)) return null;
  let plan;
  try { plan = JSON.parse(fs.readFileSync(legacy, 'utf8')); } catch { throw conflict(id, 'unreadable journal'); }
  if (plan?.status === 'PREPARED') return null;
  return checkedDonePlan(plan, id);
}
export const hasEffect = (root, key) => lookupEffect(root, key) !== null;

/**
 * 迁移：扫活跃 commits，给每个已完成的计划补一条瘦收据。
 * 幂等 —— 相同有效收据不覆盖；凭可信DONE计划修复异常收据，两份有效输入冲突则停止。
 * PREPARED不补（它还没完成，recover()负责它）。
 * 返回 {scanned, recorded, present}，调用方可据此判断有没有账外计划。
 */
export function migrate(root) {
  const dir = path.join(runtimeDir(root), 'commits');
  const out = {scanned: 0, recorded: 0, present: 0};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const plan = readJson(path.join(dir, name), null);
    if (!plan?.id) continue;
    out.scanned++;
    if (plan.status !== 'DONE') continue;
    checkedDonePlan(plan, path.basename(name, '.json'));
    let existing;
    try { existing = validOp(root, plan.id); } catch (e) { if (e.code !== 'RECEIPT_CONFLICT') throw e; }
    if (existing) {
      if (existing.inputHash !== plan.inputHash) throw conflict(plan.id, 'receipt and DONE plan disagree');
      out.present++; continue;
    }
    // 坏文件或缺失都重写：这是从 DONE 计划回填，本来就该覆盖掉不可用的那一份。
    recordOp(root, plan, {replace: true});
    if (readOp(root, plan.id)?.status === 'DONE') out.recorded++;
  }
  return out;
}

export function listOps(root) {
  const dir = oplogRoot(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => n.endsWith('.json'))
    .map(n => readJson(path.join(dir, n), null)).filter(Boolean)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function cli(argv) {
  const root = process.cwd();
  const [cmd, ...rest] = argv;
  if (cmd === 'list') {
    const items = listOps(root);
    return console.log(JSON.stringify({count: items.length, items}, null, 1));
  }
  if (cmd === 'show') {
    if (!rest[0]) throw Error('show requires a key or an id');
    const id = ID.test(rest[0]) ? rest[0] : opId(rest[0]);
    const rec = readOp(root, id);
    if (!rec) return console.log(JSON.stringify({found: false, id}, null, 1));
    return console.log(JSON.stringify({found: true, ...rec}, null, 1));
  }
  if (cmd === 'migrate') {
    return withLibraryLock(root, () => console.log(JSON.stringify(migrate(root), null, 1)));
  }
  console.log('usage: oplog.mjs <list|show|migrate> [key|id]');
  process.exitCode = 2;
}

const isMain = !!process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) cli(process.argv.slice(2));

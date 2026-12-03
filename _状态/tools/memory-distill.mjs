#!/usr/bin/env node
/**
 * memory-distill.mjs —— ② 的生长通道（会话 → 一条记忆）
 *
 * ## 它补的是哪一格
 *
 * 2026-10-16 GLM 第十补的判定：**"规矩在跑，记忆没活。"**
 * ② 的三件事全未通电 —— **生长**（没有写入通道，5 条静态）/ **常驻**（不在注入管道）/
 * **回写**（`lastPickedAt` 不回写，唤醒与加权随机空转）。
 * 本文件解决**生长**；常驻在 `AGENTS.md` 的续接清单里；回写在 `render-2.mjs` 的 `writeBack()`。
 *
 * ## 为什么"蒸馏"不能全自动
 *
 * 协议 §二-3：**② 每条记录里的态度措辞是她的 —— 由 ① 的人格当场生成，不从固定词表里挑**
 * （生成时若在翻"该用哪个词"，就已经错了）。
 *
 * 所以这个工具的边界是硬的：
 *   · **它做**：找出上次会话、把正文摘出来、摆到面前、给一个格式正确的追加命令
 *   · **它不做**：写那句话。**它一个字都不生成。**
 * 脚本能算"发生了什么"，算不出"这事对她是什么分量" —— 后者才是 ② 的内容。
 *
 * ## 取正文的两道判据（都是实测校准出来的，别改松）
 *
 * 1. **`assistant/message` 的 content 里混着三类**：`reasoning`（思考）/ `text`（说出口）/
 *    `tool-call`（动作）。**只取 `text`** —— 她的话和她的思考是两回事。
 * 2. **`user/message` 这个 type 被系统注入大量复用**。2026-10-16 扫全部 60 个会话的实测分布：
 *
 *      user 291 ｜ runtime-context 57 ｜ skill-catalog 33 ｜ time-context 32 ｜ tool-jobs 17
 *      agent-instructions 15 ｜ dsh-mnemon 13 ｜ plugin 6 ｜ agent-message 6 ｜ user-approval 6 ｜ subagent-settled 4
 *
 *    **只有 `kind === 'user'` 是真的他说的**。判据走 `source.kind` 这个**结构化字段**，
 *    不走文本模式匹配 —— 后者要维护一张"注入长什么样"的清单，而那张清单永远不全。
 *
 * ## 写入时机（T-0004 决策 2）
 *
 * **下次开场补写，没有常驻进程。** 会话 A 结束时不知道自己做了什么值得记；
 * 会话 B 开场时回头看 A，才是"回忆"该有的位置。
 * （代价：A 到 B 之间若隔很久，A 的经历就悬着 —— 底片新鲜度是**最终一致**，不是实时，GLM 第九补已记。）
 *
 * ## 用法
 *
 *   node _状态/tools/memory-distill.mjs                      # 列出待补写的会话（+ ② 现有条目供对照）
 *   node _状态/tools/memory-distill.mjs --session d70e28de   # 看某个会话的正文摘录
 *   node _状态/tools/memory-distill.mjs --session d70e28de --full   # 不截断
 *
 *   # 写完追加（**这一步才是真正的写入**；上面两条都只读）
 *   node _状态/tools/memory-distill.mjs --append \
 *     --type shi --arousal 中 --direction 亮 \
 *     --id settle-002 --text "那句话本身" --source session-d70e28de \
 *     --has-outcome --confirmed
 *
 *   node _状态/tools/memory-distill.mjs --normalize-timestamps   # 把元数据时间戳统一成 +HH:MM（只改表示法，值不变）
 *   node _状态/tools/memory-distill.mjs --selftest               # 验提取逻辑
 *
 * 退出码：0 = 正常 ｜ 1 = 出错（含"刻"超名额、缺必填项）
 */

import { routeCli } from './runtime/staging.mjs';
routeCli(import.meta.url);
import { readFileSync, writeFileSync, appendFileSync, existsSync, statSync, renameSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { decodeFrames, listSessions, SESSIONS_ROOT } from './film-connect.mjs';
import { CARVED_CAP, localIso } from './memory-select.mjs';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');
const DATA = join(ROOT, '库', '②模糊', '条目.jsonl');
const INDEX = join(ROOT, '库', '底片', '会话清单.jsonl');
const FILM_CONNECT = join(here, 'film-connect.mjs');
const REVIEWED = join(here, '..', '.distill.json');

const TYPES = ['ren', 'shi', 'tai'];
const AROUSALS = ['弱', '中', '强', '刻'];
const DIRECTIONS = ['亮', '中', '淡'];

const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', {
  hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

// ═══════════════════════════════════════════════════════════════════════════
// 一、读
// ═══════════════════════════════════════════════════════════════════════════

export function loadEntries(path = DATA) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** 会话清单 → 唯一会话（按 ingestedAt 取最新快照，链和不算数） */
export function loadSessions(path = INDEX) {
  if (!existsSync(path)) return [];
  const latest = new Map();
  for (const l of readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean)) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    const prev = latest.get(r.id);
    if (!prev || String(r.ingestedAt ?? '') >= String(prev.ingestedAt ?? '')) latest.set(r.id, r);
  }
  return [...latest.values()];
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、从事件流里取"他说的话"与"她做的事"
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 取一条消息里**说出口的话**（user 与 assistant 的路径不同，这里一次抹平）。
 *
 * ⚠️ assistant 的 content 里混着三类：`reasoning`（思考）/ `text`（说出口）/ `tool-call`（动作）。
 *    **只取 `text`** —— 协议里"她的话"和"她的思考"是两回事：思考层是后台，
 *    摘录进记忆的应当是她说出口的那句。
 *    （2026-10-16 实测：把 reasoning 一起算进去，摘录会胀成十倍，且读起来像日记草稿。）
 */
export function spokenText(o) {
  const c = o?.type === 'user/message' ? o.data?.content
    : o?.type === 'assistant/message' ? o.data?.message?.content
    : null;
  if (!Array.isArray(c)) return null;
  const t = c.filter((x) => x?.type === 'text').map((x) => x.text).join('\n').trim();
  return t || null;
}

/** 取一条 assistant/message 里的工具调用名（只知道"做了什么"，不取参数） */
export function toolNames(o) {
  const c = o?.data?.message?.content;
  if (!Array.isArray(c)) return [];
  return c.filter((x) => x?.type === 'tool-call' && x.name).map((x) => x.name);
}

/**
 * 这条 `user/message` 是不是**他真的说了话**。
 *
 * ⚠️ 会话记录里 `user/message` 这个 type 被**系统注入**大量复用（分布见文件头）。
 *    **只有 `kind === 'user'` 是真的他说的**，其余是注入、通知、别的 agent 的消息。
 *    只按 `type === 'user/message'` 取正文，摘录里会混进 AGENTS.md 全文、技能目录、每轮时间戳 ——
 *    第一版就是这样，63 条"他说的"里一大半是系统注入。
 *
 * 判据用**结构化字段** `source.kind`，**不用文本模式匹配** ——
 * 模式匹配要维护一张"注入长什么样"的清单，而那张清单永远不全（本身就是实测出来的）。
 *
 * `user-approval` 是**他的动作**不是他的话（批准/拒绝某个操作），保守起见不算"他说的"。
 */
export function isHumanMessage(o) {
  return o?.data?.source?.kind === 'user';
}

/**
 * 解码一个会话文件，返回摘录用的三组东西。
 * 读的是**源文件**（`~/.dsh/sessions/...`），**不落任何盘** —— 底片仍然不含正文。
 */
export function readSession(sessionPath) {
  const decoded = decodeFrames(readFileSync(sessionPath));
  const { text, frames, failed } = decoded;
  if (!decoded.complete) throw new Error(`会话解码不完整（失败帧 ${failed}），不能按完整会话审阅`);
  const lines = text.split('\n').filter(Boolean);

  const turns = [];              // { seq, time, role, text }
  const toolCounts = {};
  const counts = {};
  let injected = 0;              // user/message 里"不是他说的"那部分（注入 / 通知 / 别的 agent）
  let first = null, last = null;

  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch { throw new Error('会话正文含不可解析的记录，不能确认覆盖范围'); }
    const t = o.type ?? 'unknown';
    counts[t] = (counts[t] ?? 0) + 1;
    const time = o.time ?? (o.createdAt ? Number(o.createdAt) : null);
    if (time) { if (first === null) first = time; last = time; }

    if (t === 'user/message') {
      if (!isHumanMessage(o)) { injected++; continue; }   // ← 系统注入，不是他说的
      const s = spokenText(o);
      if (s) turns.push({ seq: o.seq ?? null, time, role: '他', text: s });
    } else if (t === 'assistant/message') {
      const s = spokenText(o);
      if (s) turns.push({ seq: o.seq ?? null, time, role: '她', text: s });
      for (const n of toolNames(o)) toolCounts[n] = (toolCounts[n] ?? 0) + 1;
    }
  }
  return { turns, toolCounts, counts, first, last, frames, failed, injected };
}

// ═══════════════════════════════════════════════════════════════════════════
// 二·五、已审水位（D-038 修订：完整 ID + 覆盖快照）
// ═══════════════════════════════════════════════════════════════════════════
//
// ## 与首版的差别（2026-10-18 复审）
//
// 首版按 8 位短 ID 记水位、且**记一次就永久算审过**。后果：一个会话先被审了前 10 个事件，
// 之后长到 11 个事件，pending() 仍判它「已审」—— 新增的那段永远不会被看见。
// 一条水位把整场会话永久封死，这不是水位该有的语义。
//
// 现在：
//   · **按完整 session id 记**（短 ID 只用于显示），
//   · 每条水位带 `cover: { eventCount, lastTime }`，说明「审到哪儿为止」，
//   · `pending()` 拿**当前清单**的快照跟水位比：eventCount 涨了、或 lastTime 变新了，
//     就重新进待审，并把当前快照报出来（水位可继续推进），不因短 ID 相同而误判。
//   · 旧记录（老 reviewed / 老条目）**没有 cover** ⇒ 覆盖范围未知 ⇒ 一律当「待复核」，
//     但不回写、不改旧文本；只需再跑一次 --review/--append 补上快照。
//
// 写入一律走 `withFileLock` + `atomicWriteFile`：锁内重读当前数据再改，避免并发丢写。

export function readReviewed() {
  if (!existsSync(REVIEWED)) return [];
  let s;
  try { s = JSON.parse(readFileSync(REVIEWED, 'utf8')); }
  catch (e) {
    // ⚠️ 损坏的 review JSON **不能吞错当空覆盖** —— 那等于把所有已审水位清零，
    //    下一次 --review 就会以为全都没审过。这里抛出去，让调用方看到并修文件。
    throw new Error(`已审水位文件损坏：${REVIEWED} —— ${e.message}`);
  }
  if (!s || !Array.isArray(s.reviewed)) throw new Error('已审水位结构损坏，原文件保留');
  return s.reviewed;
}

/** 完整 ID 归一：只抹掉 `session-` 前缀，不解短。 */
export const fullId = (s) => String(s ?? '').trim().replace(/^session-/, '').toLowerCase();
/** 显示用短 ID。 */
export const shortId = (s) => fullId(s).slice(0, 8);

/**
 * 从一份会话清单里**唯一解析**会话 id。
 * 完整 id 相等，或短 id 前缀唯一命中，才算解析成功；0 个或 ≥2 个都拒绝。
 * @returns {{ok:true, session:object} | {ok:false, why:string}}
 */
export function resolveSession(id, sessions) {
  const want = fullId(id);
  if (!want) return { ok: false, why: '没有给会话 id' };
  const exact = sessions.filter((s) => fullId(s.id) === want);
  if (exact.length === 1) return { ok: true, session: exact[0] };
  if (exact.length > 1) return { ok: false, why: `会话 id ${want} 在清单里有 ${exact.length} 个快照，无法唯一确定` };
  if (want.length >= 6) {
    const pref = sessions.filter((s) => fullId(s.id).startsWith(want));
    if (pref.length === 1) return { ok: true, session: pref[0] };
    if (pref.length > 1) {
      return { ok: false, why: `会话 id ${want} 有歧义，匹配到 ${pref.length} 个：${pref.map((s) => shortId(s.id)).join(' / ')}` };
    }
  }
  return { ok: false, why: `清单里没有会话 ${want}` };
}

/** 清单记录的当前快照 —— 只认清单里**已知**的字段，不去读源文件“未来”的内容。 */
export function snapshotOf(session) {
  if (!session) return null;
  const n = Number(session.eventCount);
  return {
    eventCount: Number.isFinite(n) ? n : null,
    lastTime: session.lastTime ?? null,
  };
}

/**
 * 判断某会话的当前快照是否已越过水位覆盖范围。
 * @returns {'new'|'stale'|'fresh'}  new = 没审过；stale = 审过但已增长/未知；fresh = 覆盖到了
 */
export function coverageState(rec, current) {
  if (!rec) return 'new';
  const cover = rec.cover ?? null;
  if (!cover || cover.eventCount === null || cover.eventCount === undefined) return 'stale'; // 旧记录：无覆盖范围
  const cur = current?.eventCount;
  if (cur === null || cur === undefined) return 'stale';
  if (cur > Number(cover.eventCount)) return 'stale';
  // lastTime 变新也算增长（事件数可能因压缩不变，但时刻变了）
  if (cover.lastTime != null && current.lastTime != null &&
      Date.parse(current.lastTime) > Date.parse(cover.lastTime)) return 'stale';
  return 'fresh';
}

/**
 * 记一个会话为「已审」。按完整 id 更新；重复调用推进覆盖快照，不重复建条目。
 * @param {object} opt { session, note, wrote, throughEvents }
 */
export function markReviewed(session, note, wrote = false, opt = {}) {
  const resolved = resolveSession(session, loadSessions());
  if (!resolved.ok) return resolved;
  const id = fullId(resolved.session.id);

  // 当前清单快照（调用方给了就按给的，否则读清单；都只取已知快照）
  const current = opt.current ?? snapshotOf(resolved.session);

  return withFileLock(REVIEWED, () => {
    const all = readReviewed();
    const matches = all.filter(r => fullId(r.sessionFull ?? r.session) === id && r.cover);
    const prev = matches.length ? matches[matches.length - 1] : null;

    let through = opt.throughEvents != null ? Number(opt.throughEvents) : null;
    if (through !== null && (!Number.isInteger(through) || through < 0)) {
      return { ok: false, why: `--through-events 必须是非负整数：${opt.throughEvents}` };
    }
    if (through !== null && current?.eventCount != null && through > current.eventCount) {
      return { ok: false, why: `--through-events ${through} 大于当前清单快照 ${current.eventCount}（不能预估未来事件）` };
    }
    if (through === null) through = current?.eventCount ?? null;
    if (through === null) return { ok: false, why: '清单里查不到该会话，无法确定覆盖范围' };

    const prevN = prev?.cover?.eventCount;
    if (Number.isInteger(prevN) && through < prevN) return { ok: false, why: `覆盖范围不能从 ${prevN} 倒退到 ${through}` };
    const coverTime = through === current.eventCount ? current.lastTime : null;
    if (prevN === through && prev.cover.lastTime === coverTime) return { ok: true, session: id, already: true, cover: prev.cover, total: all.length };

    all.push({
      session: id,
      sessionFull: id,
      at: localIso(),
      note: String(note ?? '').trim(),
      wrote: !!wrote,
      cover: { eventCount: through, lastTime: coverTime },
    });
    atomicWriteFile(REVIEWED, JSON.stringify({ schema: 2, reviewed: all }, null, 2) + '\n');
    return { ok: true, session: id, cover: { eventCount: through, lastTime: coverTime }, total: all.length };
  });
}
// ═══════════════════════════════════════════════════════════════════════════
// 三、谁还没被写进 ②
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 判断一个会话是否已经被补写过 —— 认两条：条目的 `sourceSession`，和已审水位。
 *
 * ⚠️ 现有 6 条**没有** `sourceSession`（它们是手工建的），所以光靠条目判不出来。
 *    这是刻意的：**不为对齐工具去改旧行的文本层**（§二-3 不回溯改写）。
 *    它们的会话靠 `--review` 推进水位，而不是靠伪造字段。
 */
export function pending(entries, sessions, selfId, reviewed = []) {
  const covered = new Map();
  for (const r of reviewed) {
    if (!r?.cover || !Number.isInteger(r.cover.eventCount)) continue;
    const id = fullId(r.sessionFull ?? r.session);
    if (id.length > 8) covered.set(id, r);
  }
  for (const e of entries) {
    if (!e.sourceSession || !e.sourceCoverage) continue;
    const id = fullId(e.sourceSession), prev = covered.get(id);
    if (!prev || e.sourceCoverage.eventCount > prev.cover.eventCount) covered.set(id, { cover: e.sourceCoverage });
  }
  return sessions
    .filter((s) => {
      const id = fullId(s.id), self = fullId(selfId);
      if (self && (id === self || (self.length === 8 && id.startsWith(self)))) return false;
      return coverageState(covered.get(id), snapshotOf(s)) !== 'fresh';
    })
    .sort((a, b) => Date.parse(b.lastTime ?? 0) - Date.parse(a.lastTime ?? 0));
}

// ═══════════════════════════════════════════════════════════════════════════
// 四、写入（唯一有副作用的那一步）
// ═══════════════════════════════════════════════════════════════════════════

export function nextId(entries, slug) {
  const n = entries.filter((e) => String(e.id ?? '').startsWith(slug + '-')).length + 1;
  return `${slug}-${String(n).padStart(3, '0')}`;
}

/**
 * 追加一条 ② 条目。**只追加，永不改旧行**（文本层按 §二-3 不回溯改写）。
 * @returns {{ok:boolean, id?:string, why?:string}}
 */
export function appendEntry(opt) {
  return withFileLock(DATA, () => appendEntryUnlocked(opt));
}

function appendEntryUnlocked(opt) {
  const entries = loadEntries();
  const { type, arousal = '中', direction, text, source, slug, id, evidence } = opt;

  if (!TYPES.includes(type)) return { ok: false, why: `类型必须是 ${TYPES.join(' / ')} 之一` };
  if (!AROUSALS.includes(arousal)) return { ok: false, why: `强度档必须是 ${AROUSALS.join(' / ')} 之一` };
  if (!DIRECTIONS.includes(direction)) return { ok: false, why: `方向必须是 ${DIRECTIONS.join(' / ')} 之一` };
  if (!text || !text.trim()) return { ok: false, why: '没有 --text：② 的文本是唯一的必填内容' };
  let origin = null;
  let cover = null;
  if (source) {
    const resolved = resolveSession(source, loadSessions());
    if (!resolved.ok) return resolved;
    origin = resolved.session;
    const count = opt.throughEvents == null ? origin.eventCount : Number(opt.throughEvents);
    if (!Number.isInteger(count) || count < 0 || count > origin.eventCount) return { ok: false, why: '--through-events 必须处于当前快照范围内' };
    cover = { eventCount: count, lastTime: count === origin.eventCount ? origin.lastTime : null };
  }
  if (opt.occurredAt && !Number.isFinite(Date.parse(opt.occurredAt))) return { ok: false, why: '--occurred-at 时间不可解析' };

  // 「刻」是**晋升档**，带名额上限 —— 超了要先降档，不能靠再写一条顶上去
  if (arousal === '刻') {
    const carved = entries.filter((e) => e.arousal === '刻').length;
    if (carved >= CARVED_CAP.count) {
      return { ok: false, why: `「刻」已有 ${carved} 条，达到名额上限 ${CARVED_CAP.count}。先把旧的降回「强」，或者这条就用「强」。` };
    }
  }

  // ⚠️ 用 localIso 而不是 toISOString() —— 后者给 UTC（`…Z`），而库里元数据一律 `+08:00` 本地偏移。
  //    混用两种约定会让每个解析器都要加分支（2026-10-16 GLM 第十一补抓出的正是这个）。
  const iso = localIso();
  const finalId = id || nextId(entries, slug || String(source ?? 'memo').replace(/^session-/, '').slice(0, 8));

  if (entries.some((e) => e.id === finalId)) return { ok: false, why: `id 已存在：${finalId}` };

  const entry = {
    id: finalId,
    type,
    arousal,
    createdAt: iso,
    lastSeen: iso,
    lastPickedAt: null,
    selectedCount: 0,
    mentions: [iso],
    evidence: {
      hasOutcome: !!evidence?.hasOutcome,
      confirmed: !!evidence?.confirmed,
      corrected: !!evidence?.corrected,
    },
    direction,
    directionTrail: [direction],
    text: text.trim(),
  };
  if (origin) {
    entry.sourceSession = origin.id;
    entry.sourceCoverage = cover;
    if (opt.occurredAt || cover.lastTime) entry.occurredAt = opt.occurredAt || cover.lastTime;
  }

  appendFileSync(DATA, JSON.stringify(entry) + '\n');
  return { ok: true, id: finalId, sourceSession: origin?.id, cover };
}

/**
 * 规范化元数据时间戳格式 —— **只动表示法，不动值，不动文本**。
 *
 * 背景（2026-10-16 GLM 第十一补抓出）：`appendEntry` 早先用 `toISOString()` 写出了
 * `…Z` 结尾的 UTC，而库里旧条目是 `+08:00` 本地偏移 —— **同一个存储文件两种钟**。
 * 值本身没歧义（`toMs` 两种都解析得了），但混用是债：每个读它的工具都得分支。
 *
 * 为什么这不算"涂改历史"：`08:30:21.649Z` 与 `16:30:21.649+08:00` 是**同一时刻**，
 * 改的是**写法的表示法**，不是事实。而且**只碰元数据字段**，`text` 一个字节不动 ——
 * 协议 §三-3：「钟在元数据，人在文本，谁也不许覆盖谁」。见 D-019。
 *
 * 幂等：已合规的行**原样放回**（不解析、不重排）。
 */
export function normalizeTimestamps() {
  return withFileLock(DATA, () => normalizeTimestampsUnlocked());
}

function normalizeTimestampsUnlocked() {
  if (!existsSync(DATA)) return { ok: false, changed: 0, why: '条目.jsonl 不存在' };
  const before = statSync(DATA).mtimeMs;
  const lines = readFileSync(DATA, 'utf8').split(/\r?\n/);
  const FIELDS = ['createdAt', 'lastSeen', 'lastPickedAt'];
  // 合规 = 以 `+HH:MM` / `-HH:MM` 结尾。`Z` 结尾（UTC）与无时区的都要归一。
  const bad = (v) => typeof v === 'string' && !/[+-]\d{2}:\d{2}$/.test(v);
  let changed = 0;

  const outLines = lines.map((line) => {
    if (!line.trim()) return line;
    let e; try { e = JSON.parse(line); } catch { return line; }
    let hit = false;
    for (const f of FIELDS) {
      if (bad(e[f])) {
        const t = toMsSafe(e[f]);
        if (t !== null) { e[f] = localIso(t); hit = true; }
      }
    }
    if (Array.isArray(e.mentions)) {
      e.mentions = e.mentions.map((m) => {
        if (!bad(m)) return m;
        const t = toMsSafe(m);
        if (t === null) return m;
        hit = true;
        return localIso(t);
      });
    }
    if (!hit) return line;
    changed++;
    return JSON.stringify(e);
  });

  if (!changed) return { ok: true, changed: 0 };
  const after = statSync(DATA).mtimeMs;
  if (after !== before) {
    return { ok: false, changed: 0, why: '条目.jsonl 在规范化期间被别的会话改过 —— 中止（协议 §三-2：写前看 mtime）' };
  }
  atomicWriteFile(DATA, outLines.join('\n'), 'utf8');
  return { ok: true, changed };
}

/** 宽容解析：坏值返回 null 而不是抛（规范化是"能修才修"，不是"修不了就炸"） */
function toMsSafe(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、CLI
// ═══════════════════════════════════════════════════════════════════════════

function runCli() {
  const argv = process.argv.slice(2);
  const val = (k) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : null);
  const has = (k) => argv.includes(k);

  if (has('--selftest')) return runSelftest();

  // ── 规范化时间戳格式（只改表示法）──
  if (has('--normalize-timestamps')) {
    const r = normalizeTimestamps();
    if (!r.ok) { console.log('✘ ' + r.why); return 1; }
    console.log(r.changed
      ? `✅ 规范化 ${r.changed} 条的时间戳格式（值未变，只改表示法）`
      : '✅ 无需规范化：所有元数据时间戳已是本地偏移格式');
    return 0;
  }

  // ── 写入 ──
  if (has('--append')) {
    const r = appendEntry({
      type: val('--type'), arousal: val('--arousal') ?? '中', direction: val('--direction'),
      text: val('--text'), source: val('--source'), slug: val('--id'), id: val('--id'),
      throughEvents: val('--through-events'), occurredAt: val('--occurred-at'),
      evidence: { hasOutcome: has('--has-outcome'), confirmed: has('--confirmed'), corrected: has('--corrected') },
    });
    if (!r.ok) { console.log('✘ ' + r.why); return 1; }
    console.log(`✅ 已追加 ${r.id}`);
    // 写了也算审过 —— 否则这条会话会一直挂在"未补写"里（水位跟条目是两条腿）
    if (val('--source')) {
      let m;
      try { m = markReviewed(r.sourceSession, `写入 ②：${r.id}`, true, { current: r.cover, throughEvents: r.cover.eventCount }); }
      catch (e) { console.error(`部分完成：记忆 ${r.id} 已追加，水位未推进。不要重复追加；修复水位后仅运行 --review。${e.message}`); return 1; }
      if (!m.ok) { console.error(`部分完成：记忆已追加，已审水位未推进：${m.why}`); return 1; }
      if (m.ok && !m.already) console.log(`   已审水位 +1（${m.session} · 共 ${m.total} 场）`);
    }
    console.log('   下一步：重渲染常驻层（落盘即回写元数据）——');
    console.log(`   node _状态/tools/render-2.mjs --out '库/②模糊/②模糊.md' --json`);
    return 0;
  }

  // ── 看过了，决定不写（推进水位，不产条目）──
  //
  // 这是"未补写"列表能消下去的另一半。没有它，列表永远全红（D-038）。
  if (has('--review')) {
    const who = val('--review');
    const note = val('--note');
    if (!who) {
      console.log('✘ --review 需要会话 id，例：--review d70e28de --note "审过，不值得记"');
      return 2;
    }
    if (!note) {
      console.log('✘ --review 需要 --note —— 说清为什么这场不值得记');
      return 2;
    }
    const r = markReviewed(who, note, false, { throughEvents: val('--through-events') });
    if (!r.ok) { console.log('✘ ' + r.why); return 2; }
    console.log(r.already
      ? `· ${r.session} 之前审过了，没重复记`
      : `✅ 记为已审（不写 ②）：${r.session}  共 ${r.total} 场`);
    console.log(`   ${note}`);
    return 0;
  }

  // ── 刷新底片（要找"上次会话"，清单必须是新的）──
  if (!has('--no-refresh') && existsSync(FILM_CONNECT)) {
    const r = spawnSync(process.execPath, [FILM_CONNECT], { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) console.log('⚠️ 底片刷新失败 —— 下面的"未补写"可能漏掉最近的会话');
  }

  const entries = loadEntries();
  const sessions = loadSessions();
  const selfId = (process.env.DSH_SESSION_ID ?? '').replace(/^session-/, '').slice(0, 8) || null;

  // ── 看某一个会话的正文 ──
  const want = val('--session');
  if (want) {
    const resolved = resolveSession(want, sessions);
    if (!resolved.ok) { console.log(`✘ ${resolved.why}`); return 1; }
    const rec = resolved.session;
    const short = shortId(rec.id);
    const path = rec.path;
    if (!existsSync(path)) { console.log(`✘ 源文件不在了：${path}`); return 1; }

    const { turns, toolCounts, frames, failed, injected } = readSession(path);
    const full = has('--full');
    const clip = (s) => (full || s.length <= 300 ? s : s.slice(0, 300) + ' …');

    const out = [];
    out.push(`════ ${short} 正文摘录 ════`);
    out.push(`区间 ${fmt(Date.parse(rec.firstTime))} – ${fmt(Date.parse(rec.lastTime))} · ${rec.eventCount.toLocaleString('en-US')} 事件 · ${frames} 帧（失败 ${failed}）`);
    out.push(`来源 ${path}`);
    out.push(`⚠️ 这是**源文件**里的正文，只读不落盘 —— 底片本身仍然不含正文。`);
    out.push(`覆盖快照：${rec.eventCount} 事件。确认审完该范围后用 --through-events ${rec.eventCount}。`);
    if (!full) out.push('⚠️ 仅显示各方末尾40条，每条最多300字；用 --full 看完整正文，不能凭截断摘录确认全场已审。');
    out.push('');

    const his = turns.filter((t) => t.role === '他');
    const hers = turns.filter((t) => t.role === '她');
    out.push(`── 他说的（${his.length} 条）──`);
    if (injected) {
      out.push(`   （另有 ${injected} 条 ` + '`user/message`' + ` 不是他说的：系统注入 / 通知 / 别的 agent —— 已滤掉）`);
    }
    for (const t of (full ? his : his.slice(-40))) out.push(`[${fmt(t.time)}] ${clip(t.text)}`);
    out.push('');
    out.push(`── 她说的（${hers.length} 条）──`);
    for (const t of (full ? hers : hers.slice(-40))) out.push(`[${fmt(t.time)}] ${clip(t.text)}`);
    out.push('');

    const tc = Object.entries(toolCounts).sort((a, b) => b[1] - a[1]);
    out.push(`── 她做了什么（${tc.reduce((a, [, n]) => a + n, 0)} 次工具调用）──`);
    out.push('   ' + tc.map(([n, c]) => `${n}×${c}`).join(' · '));
    out.push('');
    out.push('──────────────────────────────────────────────');
    out.push('按协议 §三-3 写**一条**：类型(人/事/态) + 强度档(弱/中/强，刻 是晋升档且名额 3)');
    out.push('+ 证据三问 + 方向(亮/中/淡) + 那句话本身。');
    out.push('判据是「**够认出、不够开工**」—— 一行一件事，不写成纪要。');
    out.push('');
    out.push('   node _状态/tools/memory-distill.mjs --append \\');
    out.push(`     --type shi --arousal 中 --direction 亮 \\`);
    out.push(`     --text "……" --source session-${short}`);
    out.push('');
    out.push('② 现有条目（**对照去重**：同一件事别记两遍）：');
    for (const e of entries) out.push(`   [${e.id}] ${e.text}`);

    console.log(out.join('\n'));
    return 0;
  }

  // ── 列出待补写的会话 ──
  const reviewed = readReviewed();
  const list = pending(entries, sessions, selfId, reviewed);
  const out = [];
  out.push('════ ② 待补写（会话 → 记忆）════');
  out.push(`② 现有 ${entries.length} 条 · 底片 ${sessions.length} 个会话 · 审阅水位 ${reviewed.length} 条（旧水位无覆盖范围时需复核）` +
    (selfId ? ` · 本会话 ${selfId}（跳过，不补写自己）` : ''));
  out.push('');
  out.push('② 现有条目（对照去重）：');
  for (const e of entries) out.push(`   [${e.id}] ${e.text}`);
  out.push('');

  if (!list.length) {
    out.push('没有待补写的会话。');
  } else {
    out.push(`未补写的会话（最近 ${Math.min(5, list.length)} 个，共 ${list.length} 个）：`);
    for (const s of list.slice(0, 5)) {
      const short = String(s.id).replace(/^session-/, '').slice(0, 8);
      out.push(`   ${short}  ${fmt(Date.parse(s.firstTime))} – ${fmt(Date.parse(s.lastTime))}  ${String(s.eventCount).padStart(5)} 事件`);
    }
    out.push('');
    out.push('看某一个的正文：');
    out.push(`   node _状态/tools/memory-distill.mjs --session ${String(list[0].id).replace(/^session-/, '').slice(0, 8)}`);
    out.push('');
    out.push('看完两条路，选一条 —— **不选的会一直留在这里**：');
    out.push('   · 值得记 → `--append --type … --text "……" --source session-XXXX`');
    out.push('   · 不值得  → `--review XXXX --note "为什么这场不值得记"`');
  }
  out.push('');
  out.push(`⚠️ 现有 ${entries.filter(e => !e.sourceSession).length} 条没有 sourceSession；已有来源但无覆盖范围也需 --review 复核。`);
  out.push('   不为对齐工具去改旧行的文本层（§二-3），也不伪造字段。');

  console.log(out.join('\n'));
  return 0;
}

// ═══════════════════════════════════════════════════════════════════════════
// 六、自检
// ═══════════════════════════════════════════════════════════════════════════

function runSelftest() {
  const now = 1792132821548;
  const out = ['════ memory-distill · 自检 ════', ''];
  let pass = true;
  const check = (label, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) pass = false;
    out.push(`${ok ? '✅' : '✘'} ${label}`);
    if (!ok) out.push(`      得到 ${JSON.stringify(got)} · 期望 ${JSON.stringify(want)}`);
  };

  // ⚠️ 合成事件用**生产的真实结构**（2026-10-16 从源文件实测抄下来的），不是另一套格式 ——
  //    D-016 的教训：自检的输入必须与生产的输入同源。连 `source.kind` 都要照抄。
  const msg = (seq, content, role, kind) => ({
    type: role === '他' ? 'user/message' : 'assistant/message', seq, time: now + seq * 1000,
    data: role === '他'
      ? { content, role: 'user', id: `u${seq}`, source: { kind: kind ?? 'user', rpcId: `r${seq}`, clientTimeZone: 'Asia/Shanghai' } }
      : { turn: 1, step: 1, message: { role: 'assistant', content } },
  });

  // 1. 只取 text，丢掉 reasoning 和 tool-call
  const one = msg(2, [
    { type: 'reasoning', text: '这里是思考，不该进记忆' },
    { type: 'text', text: '说出口的这句' },
    { type: 'tool-call', name: 'edit', arguments: '{}' },
  ], '她');
  check('assistant/message 只取 text（丢掉 reasoning / tool-call）', spokenText(one), '说出口的这句');
  check('同一份内容里能数出工具调用', toolNames(one), ['edit']);

  // 2. user/message 的路径不同（data.content 而不是 data.message.content）
  check('user/message 取 data.content', spokenText(msg(1, [{ type: 'text', text: '继续' }], '他')), '继续');

  // 3. 只有 reasoning 的消息 → 不算"说了话"
  check('只有思考的消息 → null（她没开口）', spokenText(msg(3, [{ type: 'reasoning', text: '只有思考' }], '她')), null);

  // 4. 空内容不产生空串
  check('空 content → null', spokenText(msg(4, [], '他')), null);
  check('content 不是数组 → null', spokenText({ type: 'user/message', data: { content: 'string' } }), null);

  // 5. **他说的 ≠ user/message**：11 种 source.kind 只有 'user' 算
  check('kind=user → 是他说的', isHumanMessage(msg(5, [{ type: 'text', text: '做吧' }], '他')), true);
  check('agent-instructions 注入 → 不是他说的',
    isHumanMessage(msg(6, [{ type: 'text', text: '<system-reminder>…' }], '他', 'agent-instructions')), false);
  check('time-context 注入 → 不是他说的',
    isHumanMessage(msg(7, [{ type: 'text', text: 'Time sampled…' }], '他', 'time-context')), false);
  check('user-approval → 不是"他说的"（是他的动作）',
    isHumanMessage(msg(8, [{ type: 'text', text: '批准' }], '他', 'user-approval')), false);
  check('assistant 消息没有 source → 不走这个判据',
    isHumanMessage({ type: 'assistant/message', data: { message: { content: [] } } }), false);

  // 6. 未补写判定：sourceSession 认过后就出列
  const sessions = [
    { id: 'session-aaaaaaaa-1111', eventCount: 10, firstTime: '2026-10-16T01:00:00Z', lastTime: '2026-10-16T02:00:00Z' },
    { id: 'session-bbbbbbbb-2222', firstTime: '2026-10-16T03:00:00Z', lastTime: '2026-10-16T04:00:00Z' },
    { id: 'session-cccccccc-3333', firstTime: '2026-10-16T05:00:00Z', lastTime: '2026-10-16T06:00:00Z' },
  ];
  const ents = [{ id: 'x-001', text: 'a', sourceSession: 'session-aaaaaaaa-1111', sourceCoverage: { eventCount: 10, lastTime: '2026-10-16T02:00:00Z' } }];
  check('已覆盖快照出列 + 自己跳过',
    pending(ents, sessions, 'cccccccc').map((s) => s.id.replace(/^session-/, '').slice(0, 8)),
    ['bbbbbbbb']);

  // 7. id 递增
  check('nextId 按前缀递增', nextId([{ id: 'x-001' }, { id: 'x-002' }], 'x'), 'x-003');

  // 8. 时间戳写侧：必须是本地偏移结尾，不是 Z
  const t = localIso(now);
  check('localIso 以 +HH:MM 结尾（不是 UTC 的 Z）', /[+-]\d{2}:\d{2}$/.test(t), true);
  check('localIso 与 toMs 往返无损', Date.parse(t), now);

  out.push('');
  out.push(pass ? '✅ 提取逻辑全过 —— 他说的、她说的、她想的、她做的，四者分得开；时间戳写侧与读侧配对。' : '✘ 有判据没响，先修这个工具。');
  process.stdout.write(out.join('\n') + '\n');
  return pass ? 0 : 1;
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(runCli());

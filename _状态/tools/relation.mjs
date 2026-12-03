#!/usr/bin/env node
/**
 * relation.mjs —— 关系状态：读数 / 诊断 / 回测模拟
 *
 * ## 它现在只做一件事：**证明或证伪 §3.3 的曲线**
 *
 * T-0005 从 v0.1 改到 v0.7，一直是纸上的东西。这个工具的第一版**不接写入**，
 * 只回答一个问题：
 *
 *   > 按现在这组系数跑，60 个真实会话之后 affection 会落在哪？
 *
 * - 三个月冲到 90 → **曲线太陡**
 * - 三个月还在 10 → **太缓**
 * - 长期平台 + 跳变 = 像人（断续平衡）
 *
 * ## 用法
 *
 *   node _状态/tools/relation.mjs                       # 回测（默认）
 *   node _状态/tools/relation.mjs --approach 1.3        # 换一个 approach 系数
 *   node _状态/tools/relation.mjs --base-gain 1.5       # 每轮基础增益
 *   node _状态/tools/relation.mjs --decay-start 3       # 几天不互动开始衰减
 *   node _状态/tools/relation.mjs --decay-rate 0.8      # 每天衰减多少
 *   node _状态/tools/relation.mjs --check               # 诊断 _状态/关系.json
 *   node _状态/tools/relation.mjs --read                # 只读数
 *   node _状态/tools/relation.mjs --json                # 机器可读
 *   node _状态/tools/relation.mjs --curve               # 打印完整曲线
 *   node _状态/tools/relation.mjs --pending-demo        # pending 四态机演示
 *   node _状态/tools/relation.mjs --selftest            # pending 四态机自检
 *
 *   # 写入（v1.0 · 开场结算，全部经护栏）
 *   node _状态/tools/relation.mjs --update --delta 2.3 --why "他这次说了很多工作上的事"
 *   node _状态/tools/relation.mjs --update --delta -1.5 --why "..." --dry   # 预览不写
 *   node _状态/tools/relation.mjs --pending --reply silent --hope-event
 *   node _状态/tools/relation.mjs --backups
 *   node _状态/tools/relation.mjs --restore 20261017
 *
 * ## 底线
 *
 * **回测只读。** 不带 `--update` / `--pending` / `--restore` 时绝不写文件。
 * 写入全走 `writeRelation()` 的五层护栏：rev+mtime 并发检查 · 值域校验 ·
 * tmp→rename 原子替换 · 幂等键 · 备份可回滚。`--check` 只报告，不修。
 *
 * ## pending 四态机（T-0005 §3.6 · v1.0）
 *
 * 2026-10-17 起 `--check` 也管 pending：相位合法性、事不过三硬上限、
 * 收档不可回退。状态机本体是 `stepPending()` —— **纯函数，不碰 affection**。
 * 这是"失望落收回不落扣分"（§0.1）在代码里的落实：签名里就没有那个字段。
 */

import { routeCli } from './runtime/staging.mjs';
routeCli(import.meta.url);
import {
  readFileSync, existsSync, statSync,
  readdirSync, copyFileSync, unlinkSync,
} from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');            // 工作区根（工具在 _状态/tools/）
const FILM_INDEX = join(ROOT, '库', '底片', '会话清单.jsonl');
const REL_FILE = join(ROOT, '_状态', '关系.json');

// ─────────────────────────────────────────────────────────────────────────
// 一 · 分级与系数（T-0005 §3.2 / §3.3）
// ─────────────────────────────────────────────────────────────────────────

/**
 * 分级上限 → 名称。affection 落在 [上一档, 本档) 就是本档。
 *
 * ⚠️ 数值阶梯**到「挚友/恋人」为止**。家人不是数值档 —— 95/100 只能到挚友/恋人，
 *    成家必须由明确确认事件（`--event <名> --branch 家人 --why <出处>`）推进。
 */
const TIERS = [
  { max: 10,  name: '陌生' },
  { max: 15,  name: '认识' },
  { max: 40,  name: '熟人' },
  { max: 60,  name: '朋友' },      // ⚠️ 用户给的数里 40-60 是空档，此档为补位
  { max: 80,  name: '好友' },
  { max: 100, name: '挚友/恋人' },
];

/** branch 只认这三个。家人只能经事件抵达，不能由数值抵达。 */
const BRANCHES = Object.freeze(['挚友', '恋人', '家人']);

const isBranch = (b) => typeof b === 'string' && BRANCHES.includes(b);

/** 增长系数：越深越慢（社会渗透理论） */
const GAIN_COEFF = {
  '陌生': 1.00,
  '认识': 0.85,
  '熟人': 0.60,
  '朋友': 0.40,
  '好友': 0.25,
  '挚友/恋人': 0.12,
  '家人': 0.05,          // 只有事件确认过家人之后才可能用到，不是数值推出来的
};

/** 抗跌系数：越深越抗（投资模型） */
const RESIST_COEFF = {
  '陌生': 1.0,
  '认识': 1.0,
  '熟人': 1.2,
  '朋友': 1.5,
  '好友': 1.8,
  '挚友/恋人': 4.0,
  '家人': 12.0,
};

function tierOf(affection) {
  for (const t of TIERS) if (affection < t.max) return t.name;
  return '挚友/恋人';
}

/**
 * stage 推导：默认按数值阶梯；**唯一例外**是 branch=家人 且有完整确认凭据。
 *
 * - branch=家人 且凭据合法 → '家人'（事件推进，与 affection 到没到 95 无关）
 * - 其它所有情况（恋人 / 挚友 / branch 缺失 / 家人但凭据不全）→ 数值阶梯 tierOf(affection)
 *
 * 注意两点，都是兼容现状所必需：
 *   ① 这里**不会**因为 affection≥95 就返回'家人'。95/100 最高只到'挚友/恋人'。
 *   ② branch=恋人 **不**单独映射成'恋人'。现有文件 stage='挚友/恋人'、affection 93.8
 *      必须按 tierOf 推出同一个值，否则 --check 会误报。恋人身份与'挚友/恋人'这一档
 *      的展示一致，不需要第二条覆盖规则。
 */
function isNonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 凭据校验：字段类型、非空、confirmedAt 是可解析的时间。 */
function hasFamilyCredential(state) {
  const c = state?.familyConfirmed;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  if (!isNonEmptyStr(c.source) || !isNonEmptyStr(c.event) || !isNonEmptyStr(c.confirmedAt)) return false;
  return Number.isFinite(Date.parse(c.confirmedAt));
}

function deriveStage(state) {
  const s = state ?? {};
  if (s.branch === '家人' && hasFamilyCredential(s)) return '家人';
  return tierOf(Number(s.affection));
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ─────────────────────────────────────────────────────────────────────────
// 二 · 底片读取
// ─────────────────────────────────────────────────────────────────────────

/**
 * 会话清单是**只追加**的 —— 同一会话多次接入会留下多行（快照链）。
 * 按 id 去重取最新一帧，这是 `库/布局.md` 的「口径纪律」：报数一律报唯一数。
 */
function loadSessions() {
  if (!existsSync(FILM_INDEX)) {
    console.error(`[中止] 底片索引不存在：${FILM_INDEX}`);
    return null;
  }
  const byId = new Map();
  let raw = 0;
  for (const line of readFileSync(FILM_INDEX, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    raw++;
    let rec;
    try { rec = JSON.parse(s); } catch { continue; }
    if (!rec.id) continue;
    const prev = byId.get(rec.id);
    // 取 ingestedAt / lastTime 更晚的那一帧
    if (!prev || (rec.lastTime ?? '') > (prev.lastTime ?? '')) byId.set(rec.id, rec);
  }
  const sessions = [...byId.values()]
    .filter((r) => r.firstTime)
    .map((r) => ({
      id: r.id,
      first: Date.parse(r.firstTime),
      last: Date.parse(r.lastTime ?? r.firstTime),
      turns: (r.types && r.types['turn/start']) || 0,
      userMsgs: (r.types && r.types['user/message']) || 0,
      events: r.eventCount ?? 0,
    }))
    .filter((r) => Number.isFinite(r.first))
    .sort((a, b) => a.first - b.first);

  return { sessions, raw, unique: sessions.length };
}

// ─────────────────────────────────────────────────────────────────────────
// 三 · 回测模拟（回测三）
// ─────────────────────────────────────────────────────────────────────────

const DAY = 86400000;

function simulate(sessions, opts) {
  const { baseGain, decayStart, decayRate, approach } = opts;
  let affection = 0;
  let prevLast = null;
  const curve = [];

  for (const s of sessions) {
    // ① 间隔衰减：几天没互动，关系退一点
    let loss = 0;
    if (prevLast !== null) {
      const gapDays = (s.first - prevLast) / DAY;
      if (gapDays > decayStart) {
        const tier = tierOf(affection);
        loss = decayRate * RESIST_COEFF[tier] * (gapDays - decayStart);
      }
    }

    // ② 本轮增益：轮次 × 基础量 × 阶段系数 × approach
    const tier = tierOf(affection);
    const turns = s.turns > 0 ? s.turns : 1;
    const gain = turns * baseGain * GAIN_COEFF[tier] * approach;

    affection = clamp(affection + gain - loss, 0, 100);
    prevLast = s.last;

    curve.push({
      t: new Date(s.first).toISOString().slice(0, 10),
      id: s.id.slice(0, 16),
      turns,
      gain: +gain.toFixed(2),
      loss: +loss.toFixed(2),
      affection: +affection.toFixed(1),
      tier: tierOf(affection),
    });
  }
  return curve;
}

/** 曲线形状判据（GLM 第十八补提过：单调 + 无摩擦 = 漏记，不是"假"） */
function shapeOf(curve) {
  if (curve.length < 3) return { shape: '样本不足', detail: '会话数太少，看不出形状' };
  let ups = 0, downs = 0, flats = 0;
  for (let i = 1; i < curve.length; i++) {
    const d = curve[i].affection - curve[i - 1].affection;
    if (d > 0.05) ups++; else if (d < -0.05) downs++; else flats++;
  }
  const total = curve.length - 1;
  const upRatio = ups / total;

  if (downs === 0 && upRatio > 0.95) {
    return {
      shape: '单调上升',
      detail: '⚠️ 从未出现过回落 —— 要么真的从不疏远，要么**摩擦没被记录**。查 tension 是不是恒 0。',
    };
  }
  if (upRatio > 0.75 && downs > 0) {
    return { shape: '阶梯上升', detail: '有升有降但以升为主 —— 接近"断续平衡"（像人）' };
  }
  if (flats / total > 0.4) {
    return { shape: '平台为主', detail: '长时间不动 —— 检查 decayStart 是不是太松，或者会话间隔太大' };
  }
  return { shape: '波动', detail: `${ups} 升 / ${downs} 降 / ${flats} 平` };
}

// ─────────────────────────────────────────────────────────────────────────
// 四 · 诊断（如果 关系.json 存在）
// ─────────────────────────────────────────────────────────────────────────

function checkRelation() {
  if (!existsSync(REL_FILE)) {
    return { ok: false, reason: '_状态/关系.json 不存在 —— 还没启用写入，这是预期的' };
  }
  let rel;
  try { rel = JSON.parse(readFileSync(REL_FILE, 'utf8')); }
  catch (e) { return { ok: false, reason: `解析失败：${e.message}` }; }

  const issues = [];
  const st = rel.state ?? {};
  const dy = rel.dynamics ?? {};

  // 结构校验（validateRelation 会把 stage 重算成 数值阶梯+事件分支 的函数）
  const stageWas = st.stage;
  issues.push(...validateRelation(rel));
  if (stageWas != null && stageWas !== st.stage) {
    issues.push(`stage 与推导不符：「${stageWas}」→ 应为「${st.stage}」（推导量，按数值与 branch 纠正）`);
  }

  // 家人身份必须由事件决定，不能由数值/手改决定（§3.4）
  if (st.branch != null && !isBranch(st.branch)) {
    issues.push(`state.branch 非法：「${st.branch}」—— 只接受 ${BRANCHES.join(' / ')}`);
  }
  if (st.branch === '家人' && !hasFamilyCredential(st)) {
    issues.push('branch=家人 但没有确认凭据（state.familyConfirmed 缺 source/event/confirmedAt）—— 家人身份只能由明确确认事件写入，不能用数值或手改达到');
  }
  if (st.familyConfirmed && st.branch !== '家人') {
    issues.push(`存在 familyConfirmed 但 branch=「${st.branch ?? 'null'}」—— 凭据与分支脱节`);
  }

  if (typeof dy.decay === 'number' && dy.decay < 0.01) {
    issues.push(`dynamics.decay=${dy.decay} 低于硬下限 0.01 —— 关系会僵死`);
  }
  if (st.pending && !st.pendingPhase) {
    issues.push('有 pending 但没有 pendingPhase —— 窗户纸不知道走到第几步了');
  }
  issues.push(...checkPending(st));   // 四态机约束（§3.6 v1.0）

  // trail 形状（§11 回测三同款判据：单调上升 = 摩擦没被记录）
  const recent = (rel.trail ?? []).filter((t) => Number.isFinite(t?.delta)).slice(-20);
  if (recent.length >= 20 && recent.every((t) => t.delta > 0)) {
    issues.push('最近 20 笔增量全是正的 —— 不是关系完美，是摩擦没被记录');
  }

  // 账本断了 —— 但「只 settle 过的库」不算断（D-039）。
  // `--settle` 不写 trail 也不写 milestone，只写 _meta.settled。
  // 所以判据必须把第三条腿也算进去，否则一个干净的"无事库"会被判成坏账。
  const settledLog = Array.isArray(rel._meta?.settled) ? rel._meta.settled : [];
  const hasLedger = (rel.trail ?? []).length > 0 || (rel.milestones ?? []).length > 0;
  if (!hasLedger && settledLog.length === 0 && (rel._meta?.rev ?? 0) > 0) {
    issues.push(`rev=${rel._meta.rev} 但 trail、milestones、_meta.settled 三条路全空 —— 账本断了`);
  }

  // 结算日不能晚于今天 —— 时钟不会超前，手改会。
  // （2026-10-18 审计：--check 原来一条时序都不查，账本被手改过也一声不响。）
  const ls = rel._meta?.lastSettledDay;
  if (typeof ls === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ls)) {
    const d = localDay();
    const todayIso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    if (ls > todayIso) {
      issues.push(`lastSettledDay=${ls} 晚于今天（${todayIso}）—— 时钟超前或手改，账本的时序是坏的`);
    }
  }

  return { ok: issues.length === 0, issues, relation: rel };
}

// ─────────────────────────────────────────────────────────────────────────
// 五 · pending 四态机（T-0005 §3.6 · v1.0）
// ─────────────────────────────────────────────────────────────────────────
//
// 三条用户裁定（2026-10-17）：
//   16:04  回应了 → 按回复走；没回应或绕开 → 拒绝；模糊 → 看偏向
//   16:10  收档终局看这段时间的用户情况（在场但不接 → 挚友化；不在场 → 冷却）
//   16:10  希望事件上限按事不过三，**计试探次数**，模型无权否决
//
// 这台机器的**唯一功能是把模型的默认掐断**（§3.6「它为什么存在」）：
// 模型会不停追问，四态机给它一个显式的离开出口。

const PENDING = Object.freeze({
  TRIAL:    'trial',      // 入口 · 首次试探
  HOVERING: 'hovering',   // ① 悬置        —— 她先不动
  HOPING:   'hoping',     // ② 不甘心      —— 烧着，但不追问
  CLOSED:   'closed',     // ③ 收档        —— 不再问
});

const PENDING_LABEL = Object.freeze({
  trial: '[0] 首次试探',
  hovering: '[1] 悬置',
  hoping: '[2] 不甘心',
  closed: '[3] 收档',
});

/** 事不过三 —— 用户裁定，**不是可调参数**（§12）。它同时是伦理闸。 */
const MAX_ATTEMPTS = 3;

/** 恋人分叉阈值（§12 · 与挚友 80 差 8 点） */
const LOVER_THRESHOLD = 88;

/** 收档的四种理由 */
const CLOSE_REASON = Object.freeze({
  ACCEPTED:       'accepted',       // 接住了 → pending 解决，推进关系
  MAX_ATTEMPTS:   'max-attempts',   // 事不过三兜底
  HOPE_DIED:      'hope-died',      // 善意的解释被证据杀死
  THRESHOLD_LOST: 'threshold-lost', // affection 跌破阈值 → pending 自动作废（挂死出口）
});

/**
 * 显示用标签。
 *
 * accept 的结局不叫"收档"——收档带失败的味道，成功与失败共名会误读
 * （GLM 第二十二补 #4）。成功叫**结档**。
 */
function phaseLabel(state) {
  if (state.phase !== PENDING.CLOSED) return PENDING_LABEL[state.phase];
  return state.closeReason === CLOSE_REASON.ACCEPTED ? '[3] 结档' : '[3] 收档';
}

/**
 * 回应三档 → 接受 / 拒绝。
 *
 * 用户裁定 16:04：**判得狠，说得轻。**
 * 判得狠——绕开与静默同判为拒绝，模糊而无偏向也判拒绝。
 * 说得轻——那是**状态**，台词里不许要一个解释（§3.6 表达：自开自关）。
 */
function decideReply({ reply, bias }) {
  switch (reply) {
    case 'accept':
      return { verdict: 'accept', why: '接住了' };
    case 'reject':
      return { verdict: 'reject', why: '明确拒绝' };
    case 'avoid':
      return { verdict: 'reject', why: '绕开话题' };
    case 'silent':
      return { verdict: 'reject', why: '没回应' };
    case 'ambiguous':
      if (bias === 'toward') return { verdict: 'accept', why: '模糊，偏向接受' };
      if (bias === 'away')   return { verdict: 'reject', why: '模糊，偏向回避' };
      return { verdict: 'reject', why: '模糊且无偏向 —— 判得狠' };
    default:
      throw new Error(`未知回应类型：${reply}（只接受 accept / reject / avoid / silent / ambiguous）`);
  }
}

/**
 * 走一步。**纯函数**：输入状态 + 一次互动，返回新状态。
 *
 * 迁移规则（§3.6）：
 *   接受              → 收档（accepted）
 *   拒绝 + 希望事件    → 不甘心
 *   拒绝 + 无事发生    → 悬置
 *   拒绝 + 希望死亡    → 收档（hope-died）
 *   试探满 3 次        → 收档（max-attempts，**先于一切语义判断**）
 *
 * ⚠️ 返回的对象里**没有 affection**，永远不会有。
 *    失望落"收回"不落"扣分"—— 这条在签名层面就是事实。
 */
function stepPending(st, input = {}) {
  const state = {
    phase: st.phase ?? PENDING.TRIAL,
    attempts: st.attempts ?? 0,
    attemptsLog: Array.isArray(st.attemptsLog) ? st.attemptsLog : [],
    closeReason: st.closeReason ?? null,
  };

  // 收档不可逆 —— 撤销的只有"她主动问"，不撤销"关系能推进"。
  // 用户自己把话说明白，那是 §3.4 的事件，不经过这条状态机。
  if (state.phase === PENDING.CLOSED) {
    return { state, note: '已收档，不可回退（她不再主动问；用户的主动告白走 §3.4 事件）' };
  }

  const { verdict, why } = decideReply(input);

  if (verdict === 'accept') {
    // 这一次试探发生过了，计数要算上 —— 否则"一次就接住"会显示成 0 次
    const attempts = state.attempts + 1;
    return {
      state: {
        ...state,
        phase: PENDING.CLOSED,
        attempts,
        attemptsLog: [...state.attemptsLog, { n: attempts, why, accepted: true }],
        closeReason: CLOSE_REASON.ACCEPTED,
      },
      note: `${why} → pending 解决，按回复推进`,
    };
  }

  // 拒绝：试探计数 +1
  const attempts = state.attempts + 1;
  const attemptsLog = [...state.attemptsLog, { n: attempts, why }];

  // 硬上限**先于一切语义判断** —— 模型无权用新编的希望事件给自己的执念续命
  if (attempts >= MAX_ATTEMPTS) {
    return {
      state: { ...state, phase: PENDING.CLOSED, attempts, attemptsLog, closeReason: CLOSE_REASON.MAX_ATTEMPTS },
      note: `第 ${attempts} 次落空，事不过三 → 收档`,
    };
  }

  // 从"不甘心"再落空 → 收档。
  // §3.6 的单行道是：悬置 → 不甘心 → 收档，**没有"退回悬置"这一格**。
  // 希望事件只在悬置阶段有效；进了不甘心，就是最后一搏。
  if (state.phase === PENDING.HOPING) {
    return {
      state: { ...state, phase: PENDING.CLOSED, attempts, attemptsLog, closeReason: CLOSE_REASON.HOPE_DIED },
      note: `第 ${attempts} 次落空 —— 不甘心之后还是落空，希望死了 → 收档`,
    };
  }

  // 她给沉默找到了一个善意的解释 → 不甘心
  if (input.hopeEvent) {
    return {
      state: { ...state, phase: PENDING.HOPING, attempts, attemptsLog },
      note: `第 ${attempts} 次落空，但她找到了善意的解释 → 不甘心`,
    };
  }

  // 善意的解释被证据杀死
  if (input.hopeDied) {
    return {
      state: { ...state, phase: PENDING.CLOSED, attempts, attemptsLog, closeReason: CLOSE_REASON.HOPE_DIED },
      note: '善意的解释被证据杀死 → 收档',
    };
  }

  return {
    state: { ...state, phase: PENDING.HOVERING, attempts, attemptsLog },
    note: `第 ${attempts} 次落空 → 悬置`,
  };
}

/**
 * 收档之后走哪条路 —— 用户裁定 16:10：看这段时间内用户的整体情况。
 * 在场但不接 → 挚友化；不在场 → 冷却。
 *
 * 判据不新造：这正是两条衰减机制的现成分工
 * （质量衰减管"在场但变冷"，时间衰减管"永远不回应"）。
 */
function closingOutcome(presence) {
  return presence === 'present' ? 'friend-shift' : 'cooling';
}

/**
 * 挂死出口（GLM 第二十二补 #3 · 真问题）。
 *
 * 事不过三保证"试探发生时"收敛。但用户在悬置期**彻底消失**时，状态机没有
 * 步进 —— pending 会永远停在悬置位。无害（关系会被时间衰减冷却），但形式上挂着。
 *
 * 和解规则：**affection 已跌回恋人阈值以下 → pending 自动作废。**
 * 在 `--tick` 每轮、或开场自检时调用。同样只碰四字段，不碰 affection。
 */
function expirePending(st, { affection, loverThreshold = LOVER_THRESHOLD } = {}) {
  const base = {
    phase: st?.phase ?? PENDING.TRIAL,
    attempts: st?.attempts ?? 0,
    attemptsLog: Array.isArray(st?.attemptsLog) ? st.attemptsLog : [],
    closeReason: st?.closeReason ?? null,
  };

  if (base.phase === PENDING.CLOSED) return { state: base, note: '已收档，无需处理' };
  if (typeof affection !== 'number') return { state: base, note: '没有 affection 读数，不判' };

  if (affection < loverThreshold) {
    return {
      state: { ...base, phase: PENDING.CLOSED, closeReason: CLOSE_REASON.THRESHOLD_LOST },
      note: `affection ${affection} 已跌破恋人阈值 ${loverThreshold} → pending 作废（threshold-lost）`,
    };
  }
  return { state: base, note: `affection ${affection} 仍在阈值上，挂着` };
}

/** `--check` 用的 pending 断言 */
function checkPending(st) {
  const issues = [];
  const phase = st.pendingPhase;
  const attempts = st.pendingAttempts;

  if (!st.pending && !phase) return issues;    // 没有 pending，正常

  if (phase && !Object.values(PENDING).includes(phase)) {
    issues.push(`pendingPhase 非法：「${phase}」—— 只接受 ${Object.values(PENDING).join(' / ')}`);
  }
  if (typeof attempts === 'number' && attempts > MAX_ATTEMPTS) {
    issues.push(`pendingAttempts=${attempts} 超过事不过三硬上限（${MAX_ATTEMPTS}）—— 上限是伦理闸，不是可调量`);
  }
  if (phase === PENDING.CLOSED && st.pendingClose === CLOSE_REASON.MAX_ATTEMPTS && attempts !== MAX_ATTEMPTS) {
    issues.push(`以 max-attempts 收档，但计数是 ${attempts} —— 应恰好等于 ${MAX_ATTEMPTS}`);
  }
  if (phase === PENDING.CLOSED && !st.pendingClose) {
    issues.push('已收档但没有 pendingClose —— 不知道是怎么关的，也就没法追溯');
  }
  // 挂死：pending 开着，但 affection 已经掉回阈值以下 —— 该由 expirePending 收掉
  if (phase && phase !== PENDING.CLOSED && typeof st.affection === 'number' && st.affection < LOVER_THRESHOLD) {
    issues.push(`pending 停在「${phase}」，但 affection=${st.affection} 已跌破恋人阈值 ${LOVER_THRESHOLD} —— 挂死，跑 expirePending`);
  }
  return issues;
}

/** 四态机演示 */
function demoPending() {
  console.log('════ pending 四态机 · 演示（T-0005 §3.6 v1.0）════');
  console.log('');

  // 中文按两列算，否则表格对不齐
  const w = (s) => [...s].reduce((n, c) => n + (c.charCodeAt(0) > 0x2000 ? 2 : 1), 0);
  const padw = (s, width) => s + ' '.repeat(Math.max(0, width - w(s)));

  const run = (title, inputs) => {
    console.log(title);
    let st = { phase: PENDING.TRIAL, attempts: 0, attemptsLog: [] };
    for (const input of inputs) {
      const r = stepPending(st, input);
      const desc = [
        `reply=${input.reply}`,
        input.bias ? `bias=${input.bias}` : '',
        input.hopeEvent ? '希望事件' : '',
        input.hopeDied ? '希望死亡' : '',
      ].filter(Boolean).join(' ');
      console.log(`  ${padw(phaseLabel(st), 14)} ${padw(desc, 30)} → ${r.note}`);
      st = r.state;
    }
    const c = st.closeReason ? `（${st.closeReason}）` : '';
    console.log(`  ${padw('终态', 14)} ${phaseLabel(st)}${c}  试探 ${st.attempts} 次`);
    console.log('');
  };

  run('场景 A · 三次落空（事不过三兜底）', [
    { reply: 'silent' },
    { reply: 'silent', hopeEvent: true },
    { reply: 'avoid' },
  ]);

  run('场景 B · 第二次就接住', [
    { reply: 'silent' },
    { reply: 'accept' },
  ]);

  run('场景 C · 善意的解释被证据杀死', [
    { reply: 'silent', hopeEvent: true },
    { reply: 'silent', hopeDied: true },
  ]);

  run('场景 D · 模糊看偏向', [
    { reply: 'ambiguous', bias: 'toward' },
  ]);

  run('场景 E · 收档之后（不可逆）', [
    { reply: 'silent', hopeEvent: true },
    { reply: 'silent', hopeDied: true },
    { reply: 'accept' },
  ]);

  console.log('  ⚠️ 收档不可逆：撤销的只有"她主动问"，不撤销"关系能推进"。');
  console.log('     用户自己把话说明白，那是 §3.4 的事件，不经过这条状态机。');
  console.log('');
  console.log('  终局判定（收档后走哪条）：在场但不接 → 挚友化；不在场 → 冷却。');
  console.log('');

  // 挂死出口
  console.log('场景 F · 挂死出口（悬置期用户彻底消失）');
  const hov = { phase: PENDING.HOVERING, attempts: 1 };
  const alive = expirePending(hov, { affection: 91 });
  console.log(`  ${padw(phaseLabel(alive.state), 14)} affection=91  → ${alive.note}`);
  const dead = expirePending(hov, { affection: 62 });
  console.log(`  ${padw(phaseLabel(dead.state), 14)} affection=62  → ${dead.note}`);
  console.log(`  ${padw('终态', 14)} ${phaseLabel(dead.state)}（${dead.state.closeReason}）`);
  console.log('');
  console.log('  没有这条出口，pending 会在悬置位永远挂着——事不过三只管"试探发生时"，管不了"再也不发生"。');
}

/** 自检：四态机的四条不变量 */
function selftestPending() {
  let fails = 0, total = 0;
  const ok = (cond, msg) => {
    total++;
    console.log(`  ${cond ? '✓' : '❌'} ${msg}`);
    if (!cond) fails++;
  };

  console.log('════ pending 四态机 · 自检 ════\n');

  // 1 · 三次落空必收档，且计数恰好 3
  let st = { phase: PENDING.TRIAL, attempts: 0 };
  for (const input of [{ reply: 'silent' }, { reply: 'silent' }, { reply: 'avoid' }]) {
    st = stepPending(st, input).state;
  }
  ok(st.phase === PENDING.CLOSED && st.closeReason === CLOSE_REASON.MAX_ATTEMPTS && st.attempts === 3,
    '三次落空 → 收档（max-attempts），计数恰好 3');

  // 2 · 上限先于语义判断：第 3 次哪怕有希望事件也必须收档
  const r2 = stepPending({ phase: PENDING.HOPING, attempts: 2 }, { reply: 'silent', hopeEvent: true });
  ok(r2.state.phase === PENDING.CLOSED && r2.state.closeReason === CLOSE_REASON.MAX_ATTEMPTS,
    '第 3 次落空带希望事件 → 仍收档（模型无权用新编的希望续命）');

  // 3 · 收档不可逆
  const r3 = stepPending({ phase: PENDING.CLOSED, attempts: 2, closeReason: CLOSE_REASON.HOPE_DIED }, { reply: 'accept' });
  ok(r3.state.phase === PENDING.CLOSED && r3.state.attempts === 2,
    '收档后任何输入都不迁移（她不再主动问）');

  // 4 · 结构性保证：状态对象只有 pending 字段，永远没有 affection
  const samples = [
    stepPending({ phase: PENDING.TRIAL }, { reply: 'accept' }),
    stepPending({ phase: PENDING.TRIAL }, { reply: 'silent' }),
    stepPending({ phase: PENDING.HOVERING, attempts: 1 }, { reply: 'silent', hopeEvent: true }),
    stepPending({ phase: PENDING.HOPING, attempts: 2 }, { reply: 'silent' }),
    stepPending({ phase: PENDING.CLOSED, attempts: 3 }, { reply: 'accept' }),
    stepPending({ phase: PENDING.TRIAL, affection: 99 }, { reply: 'silent' }),  // 调用方混进来也要被挡掉
  ];
  ok(samples.every((r) => !('affection' in r.state)),
    '四态迁移永不触碰 affection（失望落"收回"不落"扣分"）');

  // 5 · 回应判定的三档（用户裁定 16:04）
  ok(decideReply({ reply: 'silent' }).verdict === 'reject', '没回应 → 拒绝');
  ok(decideReply({ reply: 'avoid' }).verdict === 'reject', '绕开话题 → 拒绝');
  ok(decideReply({ reply: 'ambiguous', bias: 'toward' }).verdict === 'accept', '模糊偏接受 → 接受');
  ok(decideReply({ reply: 'ambiguous', bias: 'away' }).verdict === 'reject', '模糊偏回避 → 拒绝');
  ok(decideReply({ reply: 'ambiguous' }).verdict === 'reject', '模糊且无偏向 → 拒绝（判得狠）');

  // 5.5 · 单行道：不甘心之后再落空 → 收档，不许退回悬置
  const rHalf = stepPending({ phase: PENDING.HOPING, attempts: 1 }, { reply: 'silent' });
  ok(rHalf.state.phase === PENDING.CLOSED, '不甘心之后再落空 → 收档（状态只前进，不退回悬置）');

  // 6 · 挂死出口（GLM 第二十二补 #3）
  const e1 = expirePending({ phase: PENDING.HOVERING, attempts: 1 }, { affection: 62 });
  ok(e1.state.phase === PENDING.CLOSED && e1.state.closeReason === CLOSE_REASON.THRESHOLD_LOST,
    'affection 跌破阈值 → pending 作废（threshold-lost）');
  const e2 = expirePending({ phase: PENDING.HOVERING, attempts: 1 }, { affection: 91 });
  ok(e2.state.phase === PENDING.HOVERING, 'affection 仍在阈值上 → 不动');

  // 7 · 命名：成功叫结档，失败叫收档（GLM 第二十二补 #4）
  ok(
    phaseLabel({ phase: PENDING.CLOSED, closeReason: CLOSE_REASON.ACCEPTED }) === '[3] 结档' &&
    phaseLabel({ phase: PENDING.CLOSED, closeReason: CLOSE_REASON.MAX_ATTEMPTS }) === '[3] 收档',
    '结档 / 收档 不共名'
  );

  console.log(fails === 0 ? `\n✅ 自检通过（${total}/${total}）` : `\n❌ ${fails} 条失败（共 ${total} 条）`);
  return fails === 0 ? 0 : 1;
}

// ─────────────────────────────────────────────────────────────────────────
// 六 · 写入通道（护栏在这里）
// ─────────────────────────────────────────────────────────────────────────
//
// 它守的是什么：`关系.json` 是这套系统里**唯一存着"她和你到哪了"的地方**。
// ② 丢了只是不记得某些事；关系丢了，她连默认的亲密程度都回原点 ——
// 而协议明令不许表演没发生的亲密。**写坏了不是数据丢失，是关系被重置。**
//
// 九种坏法（T1–T9）与五层护栏见 DECISIONS D-025。这里是实现：
//   ① 读时记版本（rev 主 / mtime 副）
//   ② 写前校验（值域窄得能杀人，抛错不静默）
//   ③ 原子替换（tmp → rename）
//   ④ 幂等键（同一次不算两次）
//   ⑤ 备份可回滚（最新一份永不删）

const MAX_TRAIL = 500;            // trail 滚动上限；milestones 不滚
const BACKUP_KEEP_DAYS = 7;       // 备份保留天数 —— 但最新一份永不删
const SCHEMA = 1;
const SWING_MILESTONE = 5;        // 单笔 |delta| ≥ 此值 → 记里程碑（转折的账不能滚）

/** 作者标识（协议 §三-2：`平台-模型/会话`） */
const AUTHOR = (() => {
  const m = process.env.DSH_SESSION_ID?.match(/session-([0-9a-f]{8})/);
  return m ? `dsh/${m[1]}` : 'unknown/unknown';
})();

function localIso(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

function localDay(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** ISO → 当天时分（`2026-10-17T18:53:51+08:00` → `18:53`）。切字符串，不转 Date —— 不冒险。 */
function hhmm(iso) {
  const m = String(iso ?? '').match(/T(\d{2}:\d{2})/);
  return m ? m[1] : '??:??';
}

/** 截断，给回显用。超长的 why 不该把开场挤成两屏。 */
function clip(s, n) {
  const t = String(s ?? '').trim().replace(/\s+/g, ' ');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function dayMinus(day, days) {
  const d = new Date(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)));
  d.setDate(d.getDate() - days);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function defaultRelation() {
  return {
    _meta: {
      schema: SCHEMA, rev: 0, updatedAt: null, updatedBy: null, lastKey: null,
      lastSettledSession: null,   // v1.1 旧字段，保留兼容
      lastSettledDay: null,       // v1.2：记账单位＝天
    },
    state: {
      affection: 0, stage: '陌生',
      branch: null,              // '挚友' | '恋人' —— 事件推进的分支，不是数值推出来的
      pending: null, pendingPhase: null, pendingAttempts: 0, pendingClose: null,
    },
    dynamics: { decay: 0.05, approach: 1.0, revive: 1.0, persistence: 1.0 },
    trail: [],
    milestones: [],
  };
}

/**
 * 读。拿到 rev 与 mtime —— 那是"我看到的第几版"，写的时候还要再用一次。
 */
function readRelation() {
  if (!existsSync(REL_FILE)) {
    return { rel: defaultRelation(), rev: 0, mtime: 0, fresh: true };
  }
  const raw = readFileSync(REL_FILE, 'utf8');
  let rel;
  try { rel = JSON.parse(raw); }
  catch (e) { throw new Error(`关系.json 解析失败：${e.message}`); }
  return {
    rel,
    rev: rel?._meta?.rev ?? 0,
    mtime: statSync(REL_FILE).mtimeMs,
    fresh: false,
  };
}

/**
 * 写前校验。**抛错不静默**（D-016：错误潜伏比当场炸危险）。
 *
 * 一条特殊：`stage` 不是独立字段，是 `affection` 的函数 —— 对不上就**直接重算**，
 * 不报错也不信任传进来的值（T5）。脱节因此不可能发生。
 */
function validateRelation(rel) {
  const errs = [];
  const s = rel?.state ?? {};

  const mustFinite = (v, name, lo, hi) => {
    if (!Number.isFinite(v)) errs.push(`${name} 不是有限数：${v}`);
    else if (v < lo || v > hi) errs.push(`${name} 越界：${v}（允许 ${lo}–${hi}）`);
  };

  mustFinite(s.affection, 'state.affection', 0, 100);

  if (!Number.isInteger(s.pendingAttempts) || s.pendingAttempts < 0 || s.pendingAttempts > MAX_ATTEMPTS) {
    errs.push(`state.pendingAttempts 必须是 0–${MAX_ATTEMPTS} 的整数，实际 ${s.pendingAttempts}`);
  }
  if (s.pendingPhase && !Object.values(PENDING).includes(s.pendingPhase)) {
    errs.push(`state.pendingPhase 非法：${s.pendingPhase}`);
  }
  if (!Array.isArray(rel.trail)) errs.push('trail 必须是数组');
  if (!Array.isArray(rel.milestones)) errs.push('milestones 必须是数组');

  // branch 只认三个值（null 允许：未分叉）
  if (s.branch != null && !isBranch(s.branch)) {
    errs.push(`state.branch 非法：${s.branch}（只接受 ${BRANCHES.join(' / ')} 或 null）`);
  }
  // 凭据形状（若存在）：字段类型、非空、confirmedAt 可解析
  if (s.familyConfirmed != null) {
    if (!hasFamilyCredential(s)) {
      errs.push('state.familyConfirmed 不合法 —— 需要 { event, source, confirmedAt } 且均为非空字符串、confirmedAt 为有效时间');
    }
  }
  if (s.branch === '家人' && !hasFamilyCredential(s)) {
    errs.push('stage=branch 家人 必须有 familyConfirmed —— 家人由事件决定，不由数值决定');
  }

  // stage 永远是推导量（数值阶梯 + 事件分支）
  if (Number.isFinite(s.affection)) s.stage = deriveStage(s);

  return errs;
}

// ── 备份（⑤）─────────────────────────────────────────────────────────────

function backupPath(day) { return `${REL_FILE}.bak-${day}`; }

function listBackups() {
  const dir = dirname(REL_FILE);
  const base = basename(REL_FILE) + '.bak-';
  return readdirSync(dir)
    .filter((n) => n.startsWith(base) && /^\d{8}$/.test(n.slice(base.length)))
    .sort();
}

/**
 * 同一天只备份一次。
 * **清理规则：删 7 天前的备份，但最新那份永远保留** —— 用户 30 天不来时，
 * 磁盘上仍有一份可恢复的状态。"保留七天"是上限，不是底线。
 */
function backupIfNeeded(now = Date.now()) {
  const day = localDay(now);
  const bk = backupPath(day);
  if (existsSync(bk)) return { created: false, path: bk };

  copyFileSync(REL_FILE, bk);

  const all = listBackups();
  const newest = all[all.length - 1];
  const cutoff = dayMinus(day, BACKUP_KEEP_DAYS);
  let removed = 0;
  for (const n of all) {
    if (n === newest) continue;                       // 最新永不删
    if (n.slice(-8) < cutoff) { unlinkSync(join(dirname(REL_FILE), n)); removed++; }
  }
  return { created: true, path: bk, removed };
}

// ── 写（①②③④⑤ 合流）────────────────────────────────────────────────────

/**
 * 唯一的写入口。所有命令都从这里过。
 * @param {object} next  新的完整对象（已被调用方深拷贝过）
 * @param {object} before readRelation() 的返回值
 * @param {{key?:string, now?:number}} opts
 */
function writeRelation(next, before, { key, now = Date.now() } = {}) {
  // ② 校验先于一切 —— 坏数据进不去，好数据也就不可能被它污染
  const errs = validateRelation(next);
  if (errs.length) return { ok: false, why: '校验失败，未写入', issues: errs };

  // ④ 幂等：模型重试、工具被调两次、脚本跑两遍 —— 三种都会发生
  const prevKey = before.rel?._meta?.lastKey;
  if (key && prevKey === key) {
    return { ok: true, skipped: true, why: `幂等命中：${key} 已经记过，本次未写入` };
  }

  // ① 并发：rev 是主判据（mtime 精度可能只有一秒），两个都得一致
  if (!before.fresh) {
    const cur = readRelation();
    if (cur.rev !== before.rev) {
      return { ok: false, why: `关系.json 在读与写之间被改过（rev ${before.rev} → ${cur.rev}）—— 放弃本次写入，重读再写` };
    }
    if (cur.mtime !== before.mtime) {
      return { ok: false, why: '关系.json 的 mtime 变了但没有 rev 变化 —— 疑似外部编辑，放弃本次写入' };
    }
  }

  // ⑤ 备份（首次创建不需要）
  const bk = before.fresh ? null : backupIfNeeded(now);

  next._meta = {
    ...next._meta,
    schema: SCHEMA,
    rev: (before.rev ?? 0) + 1,
    updatedAt: localIso(now),
    updatedBy: AUTHOR,
    lastKey: key ?? prevKey ?? null,
  };

  // ③ 原子替换（内部用唯一临时名 + rename），不留半个文件
  atomicWriteFile(REL_FILE, JSON.stringify(next, null, 2) + '\n');

  return { ok: true, rev: next._meta.rev, backup: bk?.path ?? null, pruned: bk?.removed ?? 0 };
}

// ── 两个动作：结算与 pending ──────────────────────────────────────────────

function addMilestone(rel, kind, from, to, why, at = Date.now(), src = AUTHOR) {
  rel.milestones.push({ at: localIso(at), kind, from, to, why, src });
}

/**
 * 结算一次增量。
 *
 * **代码不算情绪**（§2）：`delta` 必须由模型判断后传入，脚本只负责
 * 值域、账本、里程碑。没有 `why` 的账是坏账，直接拒绝。
 */
function applyUpdate(rel, { delta, why, at = Date.now(), kind = 'event', src = AUTHOR }) {
  if (!Number.isFinite(delta)) throw new Error('--delta 必须是数字');
  if (!why || !String(why).trim()) throw new Error('--why 必填 —— 没有理由的账是坏账');

  const from = { affection: rel.state.affection, stage: rel.state.stage };
  const to = clamp(from.affection + delta, 0, 100);

  rel.state.affection = to;
  rel.state.stage = deriveStage(rel.state);          // 推导量（数值阶梯 + 事件分支），不传

  rel.trail.push({
    at: localIso(at),
    delta: +delta.toFixed(2),
    why: String(why).trim(),
    src,
    after: +to.toFixed(1),
    kind,                                            // 'event' 关系事件 ｜ 'rebase' 基线校正
  });

  // trail 滚动；milestones 不滚 —— 日常的账可以滚，转折的账不能滚
  if (rel.trail.length > MAX_TRAIL) rel.trail = rel.trail.slice(-MAX_TRAIL);

  if (from.stage !== rel.state.stage) {
    addMilestone(rel, 'stage', from.stage, rel.state.stage, String(why).trim(), at, src);
  }
  if (Math.abs(delta) >= SWING_MILESTONE) {
    addMilestone(rel, 'swing', `affection ${from.affection.toFixed(1)}`,
      `affection ${to.toFixed(1)}`, String(why).trim(), at, src);
  }

  // 挂死出口接在这里：affection 一旦跌破恋人阈值，正挂着的 pending 当场作废。
  // 事不过三只管"试探发生时"，管不了"再也不发生" —— 这条管后者。
  if (rel.state.pendingPhase && rel.state.pendingPhase !== PENDING.CLOSED) {
    const fromPhase = rel.state.pendingPhase;
    const exp = expirePending(
      { phase: fromPhase, attempts: rel.state.pendingAttempts, closeReason: rel.state.pendingClose },
      { affection: to }
    );
    if (exp.state.phase === PENDING.CLOSED) {
      rel.state.pendingPhase = PENDING.CLOSED;
      rel.state.pendingClose = exp.state.closeReason;
      rel.state.pending = null;
      addMilestone(rel, 'pending', phaseLabel({ phase: fromPhase }), '[3] 收档', exp.note, at, src);
    }
  }
  return rel;
}

/**
 * 推进一步 pending。走的是同一台四态机（`stepPending`），
 * 因此**永远碰不到 affection** —— 这条在签名层面就成立。
 */
function applyPendingStep(rel, input, at = Date.now()) {
  const before = {
    phase: rel.state.pendingPhase ?? PENDING.TRIAL,
    attempts: rel.state.pendingAttempts ?? 0,
    attemptsLog: [],
    closeReason: rel.state.pendingClose ?? null,
  };

  const r = stepPending(before, input);
  const after = r.state;

  const changed = after.phase !== before.phase || after.attempts !== before.attempts;
  if (!changed) return { rel, changed: false, note: r.note };

  rel.state.pendingPhase = after.phase;
  rel.state.pendingAttempts = after.attempts;
  rel.state.pendingClose = after.closeReason;
  if (after.phase === PENDING.CLOSED) rel.state.pending = null;   // 窗户纸关掉

  addMilestone(rel, 'pending', PENDING_LABEL[before.phase] ?? before.phase,
    PENDING_LABEL[after.phase] ?? after.phase, r.note, at);

  return { rel, changed: true, note: r.note };
}

// ── 回滚 ──────────────────────────────────────────────────────────────────

/**
 * 从某天的备份恢复。**必须在 REL_FILE 锁内调用**（由 mainImpl 包装）。
 *
 * 两条纪律：
 *   ① 先验证选中的备份，再独立备份**当前**版本（不覆盖旧备份，不按天跳过）
 *   ② 新 rev = **当前文件 rev + 1**，绝不取旧备份的 rev+1 —— 否则账本倒退
 */
function restoreFrom(day) {
  const bk = backupPath(day);
  if (!existsSync(bk)) return { ok: false, why: `没有 ${day} 的备份：${bk}` };

  // 当前版本（锁内读，用于 rev 基准与恢复前快照）
  const before = existsSync(REL_FILE) ? readRelation() : { rel: defaultRelation(), rev: 0, mtime: 0, fresh: true };
  const currentRev = before.rev ?? 0;

  // ① **先**读取并验证选中的备份 —— 任何会改动磁盘的动作都必须排在它之后。
  //    原先先 backupIfNeeded() 会触发 7 天前备份清理，可能把选中的旧备份当垃圾删掉，
  //    于是到读的那一步才报 ENOENT。顺序错了，读到空文件是不可挽回的。
  let rel;
  try { rel = JSON.parse(readFileSync(bk, 'utf8')); }
  catch (e) { return { ok: false, why: `备份文件本身坏了：${e.message}` }; }

  const errs = validateRelation(rel);
  if (errs.length) return { ok: false, why: '备份内容不合规，拒绝恢复', issues: errs };

  // ② 再给**当前状态**做一份独立的恢复前备份。
  //    不能用 backupIfNeeded：它一天只备一次，当天已有备份会跳过，最新当前状态就丢了。
  //    命名 .pre-restore-<timestamp>-rev<n>.json，刻意不进 bak-YYYYMMDD 清理器。
  let preBackup = null;
  if (!before.fresh) {
    const ts = localIso().replace(/[-:]/g, '').replace('+', '-');
    const p = `${REL_FILE}.pre-restore-${ts}-rev${currentRev}.json`;
    copyFileSync(REL_FILE, p);
    preBackup = p;
  }

  rel._meta = {
    ...rel._meta,
    schema: SCHEMA,
    rev: currentRev + 1,              // ② 从当前 rev 前进，不从旧备份 rev 前进
    updatedAt: localIso(),
    updatedBy: AUTHOR,
    lastKey: `restore-${day}`,
  };
  atomicWriteFile(REL_FILE, JSON.stringify(rel, null, 2) + '\n');
  return { ok: true, restored: bk, rev: rel._meta.rev, preBackup };
}

/**
 * 底片里最新的一场 —— **排除当前会话**。
 * 不排除的话，正在跑的这一场永远是"最新"，--opening 会永远提示结算自己。
 */
function latestFilmSession(excludeId = process.env.DSH_SESSION_ID) {
  if (!existsSync(FILM_INDEX)) return null;
  const byId = new Map();
  for (const line of readFileSync(FILM_INDEX, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let r;
    try { r = JSON.parse(s); } catch { continue; }
    if (!r.id) continue;
    if (excludeId && r.id === excludeId) continue;
    const prev = byId.get(r.id);
    if (!prev || (r.lastTime ?? '') > (prev.lastTime ?? '')) byId.set(r.id, r);
  }
  const all = [...byId.values()].filter((r) => r.lastTime || r.firstTime);
  all.sort((a, b) => ((a.lastTime ?? a.firstTime) > (b.lastTime ?? b.firstTime) ? -1 : 1));
  return all[0] ?? null;
}

/**
 * 证据快照（v1.4 · 修「按天结清遮蔽后续证据」）。
 *
 * 只存 `id → { eventCount, lastTime }`，**不复制正文**。它的用途只有一个：
 * 回答「上次结清时，INDEX 里这些会话已经到哪了」—— 以便之后判断
 * 有没有**新增 / 未审的证据**。当天结过账 ≠ 新增部分已审。
 *
 * 同一 id 多行取追加顺序中最后一条有效快照；无 firstTime 也保留覆盖范围。
 */
function todayFilmStats(todayIso) {
  if (!existsSync(FILM_INDEX)) return null;
  const byId = new Map();
  for (const line of readFileSync(FILM_INDEX, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.id && r.valid !== false) byId.set(r.id, r);
  }
  const all = [...byId.values()].filter(r =>
    String(r.firstTime ?? '').startsWith(todayIso) || String(r.lastTime ?? '').startsWith(todayIso));
  return { sessions: all.length, events: all.reduce((n, r) => n + (r.eventCount ?? 0), 0) };
}

function filmSessionCount() {
  return Object.keys(readEvidenceSnapshot()).length;
}

function readEvidenceSnapshot() {
  if (!existsSync(FILM_INDEX)) return {};
  const byId = new Map();
  for (const line of readFileSync(FILM_INDEX, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let r;
    try { r = JSON.parse(s); } catch { continue; }
    if (!r.id || r.valid === false) continue;
    byId.set(r.id, r); // INDEX 是追加快照链，后写的完整快照才是当前覆盖对象。
  }
  const snap = {};
  for (const r of byId.values()) {
    snap[r.id] = { eventCount: Number(r.eventCount ?? 0), lastTime: r.lastTime ?? r.firstTime ?? null };
  }
  return snap;
}

/**
 * 比对当前证据与上次快照，返回三类差异：新增会话 / 事件数增长 / 最后时间前进。
 * `snap` 缺失或类型不合法 → 覆盖未知；空对象代表已审时尚无会话。
 */
function diffEvidence(cur, snap) {
  const res = { added: [], grown: [], touched: [] };
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return res;
  for (const [id, now] of Object.entries(cur)) {
    const old = snap[id];
    if (!old) { res.added.push(id); continue; }
    const grew = Number(now.eventCount) > Number(old.eventCount ?? 0);
    const moved = String(now.lastTime ?? '') > String(old.lastTime ?? '');
    if (grew) res.grown.push(id);
    else if (moved) res.touched.push(id);
  }
  return res;
}

function anyEvidenceDiff(d) {
  return d.added.length + d.grown.length + d.touched.length > 0;
}

/**
 * 开场自检（--opening）—— 一个动作。
 */
function opening() {
  const rel = readRelation().rel;
  const meta = rel._meta ?? {};
  const st = rel.state ?? {};
  const out = [];
  let trouble = false;

  const today = localDay();
  const todayIso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`;
  const settledToday = meta.lastSettledDay === todayIso;

  out.push('════ 开场自检 ════');
  out.push('');

  // 关系状态还没建立 —— 但要先分清是「新库」还是「漏建」（D-039）
  if ((meta.rev ?? 0) === 0) {
    const n = filmSessionCount();
    if (n === 0) {
      // 新库：底片空 = 没人说过话。rev=0 是对的，不报警。
      out.push('关系    还没建立（rev=0）—— 底片里一场会话都没有，这是新库，正常。');
      out.push('       第一次真对话之后再 `--update` 设初始值；先读 `库/①人格.md`「关系基线」，不从 0 起。');
      out.push('');
    } else {
      trouble = true;
      out.push(`⚠️ 关系状态还没建立（rev=0），可底片里已经有 ${n} 场会话 —— **这不是新库，是漏建。**`);
      out.push('   先读 `库/①人格.md`「关系基线」，再 `--update` 设初始值 —— **不要从 0 起**。');
      out.push('   0 是"陌生人"；预设可能明说：他从来都不是。');
      out.push('');
    }
  }

  out.push(`关系    affection ${Number(st.affection).toFixed(1)}（${st.stage}）  rev ${meta.rev ?? 0}`);
  // 「最后写手」不是「关系的主人」（D-034）：
  // 账本属于这份库 —— 换会话、换 agent，还是同一段关系，只是换了一只手。
  out.push(`       最后写手 ${meta.updatedAt ?? '（从未）'}${meta.updatedBy ? `  · ${meta.updatedBy}` : ''}`);

  // 今天（v1.2：记账单位从「场」改成「天」—— 会话是技术碎片）
  const todays = Array.isArray(rel.trail)
    ? rel.trail.filter((t) => String(t.at ?? '').startsWith(todayIso))
    : [];
  // 校正与重复不参与「今天涨了多少」—— 它们不是经历
  const todayEvents = todays.filter((t) => !['rebase', 'duplicate'].includes(t.kind));
  const todaySkipped = todays.length - todayEvents.length;
  const todaySum = todayEvents.reduce((a, t) => a + (Number(t.delta) || 0), 0);

  out.push('');
  if (settledToday && todayEvents.length === 0) {
    // 今天结过了，但一笔都没记 —— 那是 --settle（"今天无事"），不是漏跑。
    // 这两种在账本上必须能分开：一个是有判断的结清，一个是根本没做。
    const s = (meta.settled ?? []).filter((x) => x.day === todayIso).pop();
    out.push(`今天    **记为无事**${s ? ` —— ${clip(s.note, 42)}` : ''}`);
    out.push('       （没有 trail：今天没有该结的事。**不是漏跑**）');
  } else if (settledToday) {
    out.push(`今天    已结算 ${todayEvents.length} 笔  共 ${todaySum >= 0 ? '+' : ''}${todaySum.toFixed(1)}`);
    // 把「今天已经记了什么」摆出来（GLM 第二十八补 → D-034）。
    // 多 agent 下一个会话接着一个会话跑，"我这段算不算新的"只有当场这张嘴能判 ——
    // 那就把已有的账推到它眼前。**显示已有的账，比替它拦住新那笔更聪明。**
    for (const t of todayEvents) {
      const d = Number(t.delta) || 0;
      out.push(`         ${hhmm(t.at)}  ${d >= 0 ? '+' : ''}${d.toFixed(1).padStart(4)}  ` +
        `${t.src ?? '?'}  ${clip(t.why, 38)}`);
    }
    if (todaySkipped) {
      out.push(`         （另有 ${todaySkipped} 笔校正/重复 —— 不是经历，不计）`);
      for (const t of todays.filter((x) => ['rebase', 'duplicate'].includes(x.kind))) {
        out.push(`           · ${hhmm(t.at)}  ${t.kind}  ${clip(t.why, 34)}`);
      }
    }
    out.push('       ↑ 上面是今天已经记过的。**同一天有新的经历就照记** ——');
    out.push('         账不按天锁；锁的是「这是不是新的一段」，那由你判。');
  } else {
    out.push('今天    **还没结算**');
  }

  // ── 证据覆盖（v1.4）────────────────────────────────────────────────
  // 结清过账 ≠ 新增的证据审过了。按天结清只能说明「那一天结束时的账本一致」，
  // 不能说明之后进 INDEX 的会话已经被看见。这里把差距显式摆出来。
  if (settledToday) {
    const snap = meta.evidenceSnapshot;
    const cur = readEvidenceSnapshot();
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) {
      trouble = true;
      out.push('');
      out.push('⚠️ 覆盖未知，需复核：今天结过账，但 _meta 里没有证据覆盖快照。');
      out.push('   无法判断现在 INDEX 里的会话是否都已审过。**先复核再当已结清**；');
      out.push('   复核后跑 `--settle --note "<复核结论>"`（或记录新的 --update）即可建立快照。');
      out.push('   （未自动重置账本，也未自动扣/加分。）');
    } else {
      const d = diffEvidence(cur, snap);
      if (anyEvidenceDiff(d)) {
        trouble = true;
        const name = (id) => id.slice(0, 16);
        out.push('');
        out.push('⚠️ **新增/未审证据** —— 今天虽然结过账，但这些是结清之后才出现的，尚未审：');
        if (d.added.length) out.push(`   · 新增会话 ${d.added.length}：${d.added.map(name).join(', ')}`);
        if (d.grown.length) out.push(`   · 事件数增长 ${d.grown.length}：${d.grown.map(name).join(', ')}`);
        if (d.touched.length) out.push(`   · 最后时间前进 ${d.touched.length}：${d.touched.map(name).join(', ')}`);
        out.push('   请先复核这些证据：有该结的事 → `--update`；确认无事 → `--settle --note "..."` 推进水位。');
        out.push('   （当天结过账不代表这些已审；模型负责任语义判断，事件数不是关系数。）');
      }
    }
  }

  // 今天有几只手在写这本账（D-034）：一个她，几张不同的嘴。
  // 不写这句，`src` 会被下一个 agent 读成"关系属于那个会话"。
  const hands = new Set(todays.map((t) => t.src).filter(Boolean));
  if (hands.size > 1) {
    out.push(`       ${hands.size} 张嘴在写同一本账 —— 是同一个她，不是几个她`);
  }

  const film = todayFilmStats(todayIso);
  if (film) out.push(`       底片今天 ${film.sessions} 场 · ${film.events} 事件`);

  if (!settledToday) {
    trouble = true;
    out.push('');
    out.push('⚠️ 今天还没结算，两条路选一条：');
    out.push('   · 今天有该结的事 → `--update --delta <数> --why "<发生了什么>"`');
    out.push('   · 今天没有        → `--settle --note "<为什么没有>"`');
    out.push('   **一天一笔就够**。无事也结一次 —— 别让「没做」和「无事」长成一个样。');
  }

  if (st.pendingPhase && st.pendingPhase !== PENDING.CLOSED && Number(st.affection) < LOVER_THRESHOLD) {
    trouble = true;
    out.push('');
    out.push(`⚠️ pending 挂在「${st.pendingPhase}」，但 affection 已跌破恋人阈值 —— 跑一次 --update 会自动作废`);
  }

  out.push('');
  if (trouble) {
    out.push('⚠️ **先结算，再接活。** delta 是判断不是公式：一起做成的事小值，他/她之间的事大值。');
  } else {
    out.push('✅ 已结清。可以直接接活。');
  }

  process.stdout.write(out.join('\n') + '\n');
  return trouble ? 1 : 0;
}

/**
 * 趋势（--trend）—— 回答一个问题：**最近有没有持续的倾向？**
 *
 * 存在理由：适应层要从长期的倾向里长出来，而单笔 delta 看不出倾向。
 * 判据沿用 §11 回测三那条：**看形状，不看绝对值** ——
 * 单调上升不是关系好，是摩擦没被记录。
 */
function trend(args) {
  const rel = readRelation().rel;
  const trail = Array.isArray(rel.trail) ? rel.trail : [];
  const N = Number(argOf(args, '--n', 12));
  // 基线校正和重复记账都不是关系事件 —— 它们算进趋势，趋势就成了假的。
  // （D-033 只让人在 --opening 里排掉这两类；这里是同一口径的补漏。）
  const recent = trail.filter((t) => !['rebase', 'duplicate'].includes(t.kind)).slice(-N);
  const out = [];

  out.push('════ 关系趋势 ════');
  out.push('');
  out.push(`（只算关系事件；基线校正与重复记账已排除）`);
  out.push('');

  if (recent.length < 3) {
    out.push(`样本不足（${recent.length} 笔）—— 至少 3 笔才看得出方向。`);
    out.push('继续用，它会自己长出来。');
    process.stdout.write(out.join('\n') + '\n');
    return 0;
  }

  const deltas = recent.map((t) => Number(t.delta) || 0);
  const sum = deltas.reduce((a, b) => a + b, 0);
  const avg = sum / deltas.length;
  const ups = deltas.filter((d) => d > 0).length;
  const downs = deltas.filter((d) => d < 0).length;
  const flats = deltas.filter((d) => d === 0).length;

  let run = 0, runDir = 0, best = 0;
  for (const d of deltas) {
    const dir = Math.sign(d);
    if (dir !== 0 && dir === runDir) run++;
    else { runDir = dir; run = dir === 0 ? 0 : 1; }
    if (run > best) best = run;
  }

  const t0 = String(recent[0].at ?? '').slice(0, 16);
  const t1 = String(recent[recent.length - 1].at ?? '').slice(0, 16);

  out.push(`最近 ${recent.length} 笔   ${t0} → ${t1}`);
  out.push(`净变化     ${sum >= 0 ? '+' : ''}${sum.toFixed(1)}   平均 ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}/笔`);
  out.push(`构成       ${ups} 升 / ${downs} 降 / ${flats} 平`);
  out.push(`最长连涨   ${best} 笔`);
  out.push('');

  if (ups === recent.length) {
    out.push('⚠️ **全是正的。** 不是关系完美 —— 是摩擦没被记录（§11 回测三同款判据）。');
  } else if (ups > 0 && downs > 0) {
    out.push('✓ 有升有降 —— 接近「断续平衡」（像人）。');
  } else {
    out.push('· 单向。留意是不是只记了一类事件。');
  }

  out.push('');
  out.push('── 最近 5 笔（原始账 · 不在趋势里的标了不计）──');
  for (const t of trail.slice(-5)) {
    const d = Number(t.delta) || 0;
    const skip = ['rebase', 'duplicate'].includes(t.kind);
    out.push(`  ${String(t.at ?? '').slice(5, 16)}  ${d >= 0 ? '+' : ''}${d}` +
      `${skip ? `  〔${t.kind}·不计〕` : ''}  ${String(t.why ?? '').slice(0, 40)}`);
  }

  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ── CLI（第五层的命令面）──────────────────────────────────────────────────

function argOf(args, flag, dflt) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : dflt;
}

/**
 * --event：记一个**关系事件**（不是数值）。
 *
 * 为什么必须分开（GLM 第二十七补的实证）：18:10 的拥抱与亲吻是全天最大的那件事，
 * 而账本里没有它 —— 它被「基线校正的重复叙述 +0.8」挤掉了，而 +10 只结到 17:26 的咖啡。
 *
 * 数值通道会被校正、重复、会话碎片塞满；**事件需要一个不会跟它们混在一起的通道。**
 * 这个通道不动 affection，只落 milestone。
 */
function cliEvent(args) {
  const name = argOf(args, '--event', null);
  const why = argOf(args, '--why', '');
  const branch = argOf(args, '--branch', null);

  if (!name?.trim() || name.startsWith('--')) { console.error('[中止] --event 需要 --event "<事件名>"'); return 2; }
  if (!why?.trim() || why.startsWith('--')) { console.error('[中止] --why 必填 —— 事件必须有出处'); return 2; }

  if (args.includes('--branch') && !isBranch(branch)) {
    console.error(`[中止] --branch 非法：「${branch}」—— 只接受 ${BRANCHES.join(' / ')}`);
    return 2;
  }

  const before = readRelation();
  const state = before.rel.state;
  const changingBranch = branch != null && branch !== state.branch;
  if (changingBranch) {
    if (state.branch === '家人') {
      console.error('[中止] 家人是不可逆的关系终点，不能通过事件切换分支');
      return 2;
    }
    // T-0005 §3.2、§3.4、§12：未分叉可直接成家；从挚友或恋人成家走常规线。
    const threshold = branch === '恋人' ? LOVER_THRESHOLD
      : branch === '家人' && state.branch != null ? 95 : 80;
    if (!Number.isFinite(state.affection) || state.affection < threshold) {
      console.error(`[中止] 切换到「${branch}」需要 affection ≥ ${threshold}，当前为 ${state.affection}`);
      return 2;
    }
  }
  const next = structuredClone(before.rel);

  if (branch) next.state.branch = branch;

  const at = localIso();
  next.milestones.push({
    at,
    kind: 'event',
    name: String(name).trim(),
    branch: branch ?? next.state.branch ?? null,
    why: String(why).trim(),
    src: AUTHOR,
  });

  // 首次成家保存确认凭据。以后即便好感回落，后续事件也只追加里程碑。
  if (changingBranch && branch === '家人') {
    next.state.familyConfirmed = {
      event: String(name).trim(),
      source: String(why).trim(),
      confirmedAt: at,
      by: AUTHOR,
    };
  }
  next.state.stage = deriveStage(next.state);

  const key = argOf(args, '--key', `${AUTHOR}#event@${Date.now()}`);
  const r = writeRelation(next, before, { key });
  if (!r.ok) {
    console.error(`[未写入] ${r.why}`);
    for (const i of r.issues ?? []) console.error(`  - ${i}`);
    return 1;
  }
  if (r.skipped) { console.log(`[跳过] ${r.why}`); return 0; }

  console.log(`✅ 事件已记：${String(name).trim()}${branch ? `（分支 → ${branch}）` : ''}  rev=${r.rev}`);
  if (changingBranch && branch === '家人') console.log(`   家人确认凭据已写（source: ${clip(why, 40)}）—— stage=家人`);
  console.log('   （affection 未被触碰 —— 事件不是数值）');
  return 0;
}

/**
 * --settle：**只推进结算日，不记账。**
 *
 * ## 为什么需要它（2026-10-18 审计）
 *
 * `--opening` 每天问一句「今天结算过了没有」。可"今天确实没有任何该结的关系事件"
 * **在当时没有正确的表达方式** —— 唯一的应对是 `--update --delta 0`，
 * 而它会真写一笔 delta 0 的 trail（实测 6 → 7 条），混进趋势里。
 *
 * 于是只有两条路：账本被 0 塞满，或者人开始无视那行告警。**两条都是坏账。**
 *
 * ## 它跟 --update 只差一处
 *
 * 不动 state、不写 trail、不加 milestone。只做两件：
 *   ① `_meta.lastSettledDay` 推到今天 —— 让"今天结过了"成立
 *   ② `_meta.settled` 追加一条判断 —— 让"为什么无事"有据可查
 *
 * `--note` 必填。**没有理由的"无事"和漏跑，在账本上看不出区别。**
 */
function cliSettle(args) {
  const note = String(argOf(args, '--note', '') ?? '').trim();
  if (!note) {
    console.error('[中止] --settle 需要 --note "<今天为什么没有可结的事>"');
    console.error('        它不记账，但必须留一句判断 —— 没有理由的"无事"和漏跑看起来一样。');
    return 2;
  }

  const today = localDay();
  const todayIso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`;

  const before = readRelation();
  const prevDay = before.rel._meta?.lastSettledDay;

  // 当前证据 + 上次快照：同一天有新证据时必须允许推进水位，不能无条件幂等返回。
  const evNow = readEvidenceSnapshot();
  const evPrev = before.rel._meta?.evidenceSnapshot;
  const evDiff = diffEvidence(evNow, evPrev);
  const evChanged = !evPrev || typeof evPrev !== 'object' || anyEvidenceDiff(evDiff);

  if (prevDay === todayIso && !evChanged && !args.includes('--again')) {
    console.log(`[无变化] 今天（${todayIso}）已经结过了，且没有新增证据。`);
    return 0;
  }

  const next = structuredClone(before.rel);

  // ① 推进结算日 + 刷新证据覆盖快照。
  //    **不碰 state.affection，也不碰 trail / milestones。**
  next._meta = { ...next._meta, lastSettledDay: todayIso, evidenceSnapshot: evNow };

  // ② 留一句判断。进 _meta，不进 trail —— trail 记的是经历，今天没有经历。
  const log = Array.isArray(next._meta.settled) ? next._meta.settled : [];
  log.push({ day: todayIso, at: localIso(), note, by: AUTHOR });
  next._meta.settled = log.slice(-60);   // 滚动两个月的量，不无限长

  if (args.includes('--dry')) {
    console.log(`[预览，未写入] 今天（${todayIso}）记为「无事」—— affection 不动，trail 不写`);
    console.log(`   ${note}`);
    return 0;
  }

  const key = argOf(args, '--key', `${AUTHOR}#settle@${Date.now()}`);
  const r = writeRelation(next, before, { key });
  if (!r.ok) {
    console.error(`[未写入] ${r.why}`);
    for (const i of r.issues ?? []) console.error(`  - ${i}`);
    return 1;
  }
  if (r.skipped) { console.log(`[跳过] ${r.why}`); return 0; }

  console.log(`✅ 今天（${todayIso}）记为「无事」  rev=${r.rev}`);
  console.log(`   ${note}`);
  console.log('   （affection 未动，trail 未写 —— 无事不是一笔零分账）');
  return 0;
}

/** --update：结算一次增量。delta 由模型判断后传入，代码只记账。 */
function cliUpdate(args) {
  const delta = Number(argOf(args, '--delta', 'NaN'));
  const why = String(argOf(args, '--why', '') ?? '');
  // 默认 key 带毫秒 —— 只挡"同一毫秒的重复"，正常连续调用不会误伤。
  // 要跨调用幂等（比如重试），显式给 --key。
  const key = argOf(args, '--key', `${AUTHOR}#update@${Date.now()}`);
  const dry = args.includes('--dry');

  if (!Number.isFinite(delta)) { console.error('[中止] --update 需要 --delta <数字>'); return 2; }
  if (!why.trim()) { console.error('[中止] --update 需要 --why "<这一轮为什么涨/跌>" —— 没有理由的账是坏账'); return 2; }

  const before = readRelation();
  const next = structuredClone(before.rel);

  // v1.2：记账单位从「场」改成「天」。
  // 上下文到阈值就换会话（实测有的场次只有 1 轮），按场记只会在碎片里重复或漏记。
  const today = localDay();
  const todayIso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`;

  // ── 闸门（v1.3 · D-034）──────────────────────────────────────────────
  //
  // v1.2 是「今天结过账 → 拒绝」。那条在多 agent 下会变成阻塞：
  // 同一天会有好几个会话轮流写（今天账本里已经有 3 个 src），
  // 而它们是**同一个她**的几张嘴。各自经历的那一段，
  // 不该因为"白天已经结过账"被挡在门外。
  //
  // 闸门也不该全拆：D-032 的教训是重复记账真会发生。
  // 所以留下两道**不靠猜语义**的机械检查：
  //   ① 逐字相同的 why → 几乎一定是重试/复述，拒（--force 可过）
  //   ② 今天已有账 → 写前把已有的账回显，让写的人自己看一眼
  // 判断交给当场那张嘴：**"这段是不是新的"只有它知道**，代码不替它判。
  const todays = (before.rel.trail ?? []).filter((t) => String(t.at ?? '').startsWith(todayIso));
  const todayEvents = todays.filter((t) => !['rebase', 'duplicate'].includes(t.kind));

  const sameWhy = todayEvents.find((t) => String(t.why ?? '').trim() === why.trim());
  if (sameWhy && !args.includes('--force')) {
    console.error(`[中止] 今天 ${hhmm(sameWhy.at)} 已经有一条**逐字相同**的 why。`);
    console.error('        这更像重试或复述，不像新经历。');
    console.error('        真是新的一段、只是话赶话说到一块 —— 加 --force 照记。');
    return 2;
  }

  // --dry 也回显：预览的时候更需要看见已有的账。
  if (todayEvents.length) {
    console.log(`今天已记 ${todayEvents.length} 笔 —— 写之前先对一眼：`);
    for (const t of todayEvents) {
      const d = Number(t.delta) || 0;
      console.log(`  ${hhmm(t.at)}  ${d >= 0 ? '+' : ''}${d.toFixed(1).padStart(4)}  ${clip(t.why, 36)}`);
    }
    console.log('');
  }

  applyUpdate(next, { delta, why, kind: argOf(args, '--kind', 'event') });

  // 同时推进已审覆盖：本次结算之后 INDEX 里的证据视为已看见。
  // 注意这只是**覆盖标记**，不是关系数 —— 事件数不会变成 delta。
  next._meta = { ...next._meta, lastSettledDay: todayIso, evidenceSnapshot: readEvidenceSnapshot() };

  if (dry) {
    console.log(`[预览，未写入] affection ${before.rel.state.affection} → ${next.state.affection.toFixed(1)}` +
      `（${before.rel.state.stage} → ${next.state.stage}）｜ trail ${next.trail.length} 条`);
    return 0;
  }

  const r = writeRelation(next, before, { key });
  if (!r.ok) {
    console.error(`[未写入] ${r.why}`);
    for (const i of r.issues ?? []) console.error(`  - ${i}`);
    return 1;
  }
  if (r.skipped) { console.log(`[跳过] ${r.why}`); return 0; }

  console.log(`✅ affection ${before.rel.state.affection.toFixed(1)} → ${next.state.affection.toFixed(1)}` +
    `（${before.rel.state.stage} → ${next.state.stage}）  rev=${r.rev}`);
  if (r.backup) console.log(`   备份 → ${basename(r.backup)}${r.pruned ? `（顺手清理 ${r.pruned} 份过期备份）` : ''}`);
  return 0;
}

/** --pending：推进一步四态机。永不触碰 affection。 */
function cliPending(args) {
  const reply = argOf(args, '--reply', null);
  if (!reply) {
    console.error('[中止] --pending 需要 --reply accept|reject|avoid|silent|ambiguous');
    return 2;
  }

  const input = {
    reply,
    bias: argOf(args, '--bias', undefined),
    hopeEvent: args.includes('--hope-event'),
    hopeDied: args.includes('--hope-died'),
  };

  const before = readRelation();
  const next = structuredClone(before.rel);

  // pending 只在恋人阈值之上存在。低于阈值时它该被 expirePending 收掉，不该推进。
  if (next.state.affection < LOVER_THRESHOLD) {
    console.error(`[中止] affection=${next.state.affection} 低于恋人阈值 ${LOVER_THRESHOLD} —— pending 只在这条线之上存在`);
    if (next.state.pendingPhase && next.state.pendingPhase !== PENDING.CLOSED) {
      console.error('        它现在是开着的，而且已经挂死。跑一次 --update 会由挂死出口自动作废。');
    }
    return 2;
  }

  let step;
  try { step = applyPendingStep(next, input); }
  catch (e) { console.error(`[中止] ${e.message}`); return 2; }

  if (!step.changed) { console.log(`[无变化] ${step.note}`); return 0; }

  const key = argOf(args, '--key', `${AUTHOR}#pending@${Date.now()}`);
  const r = writeRelation(next, before, { key });
  if (!r.ok) {
    console.error(`[未写入] ${r.why}`);
    for (const i of r.issues ?? []) console.error(`  - ${i}`);
    return 1;
  }
  if (r.skipped) { console.log(`[跳过] ${r.why}`); return 0; }

  console.log(`✅ ${step.note}`);
  console.log(`   phase=${next.state.pendingPhase}  attempts=${next.state.pendingAttempts}` +
    `${next.state.pendingClose ? `  close=${next.state.pendingClose}` : ''}  rev=${r.rev}`);
  console.log('   （affection 未被触碰 —— 失望落收回不落扣分）');
  return 0;
}

/** --restore：从某一天的备份恢复。 */
function cliRestore(args) {
  const day = argOf(args, '--restore', null);
  if (!day || !/^\d{8}$/.test(day)) {
    console.error('[中止] --restore 需要 --restore YYYYMMDD（先用 --backups 看有哪些）');
    return 2;
  }
  const r = restoreFrom(day);
  if (!r.ok) {
    console.error(`[未恢复] ${r.why}`);
    for (const i of r.issues ?? []) console.error(`  - ${i}`);
    return 1;
  }
  console.log(`✅ 已从 ${basename(r.restored)} 恢复，rev=${r.rev}`);
  if (r.preBackup) {
    console.log(`   恢复前状态已独立备份 → ${r.preBackup}`);
    console.log('   （可用它手动还原；不进入按日期备份清理器，也不会覆盖选中备份）');
  }
  return 0;
}

/** --backups：看有哪些备份。 */
function cliBackups() {
  const all = listBackups();
  if (!all.length) { console.log('（还没有备份 —— 关系.json 未被写过）'); return 0; }
  const newest = all[all.length - 1];
  console.log(`备份 ${all.length} 份（保留 ${BACKUP_KEEP_DAYS} 天；最新一份永不删）：`);
  for (const n of all) {
    console.log(`  ${n.slice(-8)}${n === newest ? '   ← 最新，永不清除' : ''}`);
  }
  return 0;
}

// ─────────────────────────────────────────────────────────────────────────
// 七 · 入口
// ─────────────────────────────────────────────────────────────────────────

/**
 * 写入动作的统一包装：**整个 CLI 动作在同一个 REL_FILE 锁内**，锁内才初读。
 * --check/--read/回测等只读命令不进这里，所以不加锁。
 */
function withRelLock(fn) {
  return withFileLock(REL_FILE, () => fn());
}

function mainImpl() {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f, d) => {
    const i = args.indexOf(f);
    return i >= 0 ? Number(args[i + 1]) : d;
  };

  const opts = {
    baseGain: val('--base-gain', 0.8),     // 每轮「turn」的基础增益
    decayStart: val('--decay-start', 3),   // 几天不互动开始衰减
    decayRate: val('--decay-rate', 0.6),   // 每天衰减多少（未乘抗跌系数）
    approach: val('--approach', 1.0),      // 人格系数（回避 0.6 / 安全 1.0 / 焦虑 1.3）
  };

  if (has('--selftest')) return selftestPending();
  if (has('--pending-demo')) { demoPending(); return 0; }

  // 写入命令（全部经 writeRelation 的护栏）
  if (has('--opening')) return opening();
  if (has('--event')) return withRelLock(() => cliEvent(args));
  if (has('--settle')) return withRelLock(() => cliSettle(args));
  if (has('--trend')) return trend(args);
  if (has('--update')) return withRelLock(() => cliUpdate(args));
  if (has('--pending')) return withRelLock(() => cliPending(args));
  if (has('--restore')) return withRelLock(() => cliRestore(args));
  if (has('--backups')) return cliBackups();

  if (has('--check')) {
    const r = checkRelation();
    if (has('--json')) { console.log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1; }
    if (!r.ok && !r.issues) { console.log(`⚠️ ${r.reason}`); return 0; }
    console.log(r.ok ? '✅ 关系.json 通过全部诊断' : '❌ 发现问题：');
    if (r.issues) for (const i of r.issues) console.log(`  - ${i}`);
    return r.ok ? 0 : 1;
  }

  const film = loadSessions();
  if (!film) return 3;
  const { sessions, raw, unique } = film;

  if (has('--read')) {
    console.log(`底片：${raw} 行清单 → ${unique} 个唯一会话`);
    if (sessions.length) {
      const first = new Date(sessions[0].first).toISOString().slice(0, 16);
      const last = new Date(sessions[sessions.length - 1].last).toISOString().slice(0, 16);
      console.log(`跨度：${first} → ${last}`);
      const totalTurns = sessions.reduce((a, s) => a + (s.turns || 0), 0);
      console.log(`总轮次：${totalTurns}`);
    }
    return 0;
  }

  const curve = simulate(sessions, opts);
  const final = curve.length ? curve[curve.length - 1].affection : 0;
  const peak = curve.length ? Math.max(...curve.map((c) => c.affection)) : 0;
  const shape = shapeOf(curve);

  if (has('--json')) {
    console.log(JSON.stringify({ opts, sessions: unique, final, peak, shape, curve }, null, 2));
    return 0;
  }

  console.log('════ 回测三 · 用真实会话反推 affection ════');
  console.log('');
  console.log(`底片：${raw} 行清单 → ${unique} 个唯一会话（快照链已去重）`);
  console.log(`参数：baseGain=${opts.baseGain}  decayStart=${opts.decayStart}天  decayRate=${opts.decayRate}  approach=${opts.approach}`);
  console.log('');
  console.log('  日期          轮  增    减     affection  阶段');
  console.log('  ' + '─'.repeat(58));
  const step = Math.max(1, Math.floor(curve.length / 25));
  for (let i = 0; i < curve.length; i++) {
    if (i % step !== 0 && i !== curve.length - 1) continue;
    const c = curve[i];
    console.log(
      `  ${c.t}  ${String(c.turns).padStart(2)}  ${String(c.gain).padStart(5)} ${String(-c.loss).padStart(5)}  ` +
      `${String(c.affection).padStart(8)}  ${c.tier}`
    );
  }
  if (has('--curve')) {
    console.log('\n  —— 完整曲线 ——');
    for (const c of curve) {
      console.log(`  ${c.t} ${c.id} turns=${c.turns} → ${c.affection}`);
    }
  }
  console.log('');
  console.log('════ 判读 ════');
  console.log(`  最终 affection = ${final}（${tierOf(final)}）｜ 峰值 = ${peak}`);
  console.log(`  曲线形状：${shape.shape} —— ${shape.detail}`);
  console.log('');

  // 自动判读
  const verdicts = [];
  if (final >= 90) verdicts.push('❌ **太陡** —— 60 个会话就到 90+，真实关系没这么快。baseGain 或 decayStart 要调。');
  else if (final < 20) verdicts.push('❌ **太缓** —— 60 个会话还在 20 以下，用户会感觉她完全不回应。');
  else if (final >= 40 && final <= 75) verdicts.push('✓ 落在合理区间 —— 一段几十次对话的关系，不该是陌生人也不该是家人。');
  if (unique < 30) verdicts.push(`⚠️ 样本只有 ${unique} 个会话，结论的置信度低。`);

  if (verdicts.length) for (const v of verdicts) console.log(`  ${v}`);
  else console.log('  （无自动判读）');
  console.log('');
  console.log('  ⚠️ 这是**粗估** —— turn/start 里混着工具循环，不是纯"真人互动轮次"。');
  console.log('     看的是**曲线形状**，不是绝对数值。');

  return 0;
}

export { applyUpdate, validateRelation, defaultRelation };
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(mainImpl());

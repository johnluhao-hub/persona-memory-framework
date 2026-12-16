#!/usr/bin/env node
/**
 * render-2.mjs —— 把 ② 模糊库渲染成"常驻的那十几行"
 *
 * 它把三件事串起来（这是框架第一次真正贯通）：
 *   ① 读 `库/②模糊/条目.jsonl`（存储层，全量、机器格式）
 *   ② 用 `memory-select.mjs` 的选择器决定**谁上场**（含破首访锁死）
 *   ③ 按 **3.9 时间粒度衰减**决定**怎么说时间**（越远越模糊）
 *
 * 这三件事分别来自：协议 §三-3（元数据/文本分离）、正本 3.9（锁死与唤醒）、
 * 正本 3.9 时间粒度衰减（≤2 天精确 / 3-7 天到日 / 8-30 天"前阵子" / >30 天不写时间词）。
 *
 * 设计边界（**别越界**）：
 *   · 它**渲染**，并且**回写元数据** —— 但**只碰元数据，一个字的文本都不动**（见 `writeBack`）
 *   · 它**不产生措辞** —— 文本来自条目里的 `text`（那是她当时写下的说法）。
 *     3.3A 说措辞由人格现场生成，**这条工具管道不生成任何措辞**。
 *
 * 用法：
 *   node _状态/tools/render-2.mjs                          # 渲染常驻层 → stdout（**纯预览，不回写**）
 *   node _状态/tools/render-2.mjs --out 库/②模糊/②模糊.md   # 直接写盘（UTF-8 无 BOM）**并回写元数据**
 *   node _状态/tools/render-2.mjs --lines 14               # 回忆层行数（默认 11）
 *   node _状态/tools/render-2.mjs --json                   # 附带元数据注释块（见下）
 *   node _状态/tools/render-2.mjs --seed 42                # 固定随机种子（复现问题现场用）
 *   node _状态/tools/render-2.mjs --no-writeback           # 落盘但不回写（调试用）
 *
 * 落盘常驻层的正规命令（**生产不带 --seed** —— 每次开场都该是一次新的抽取，
 * 固定种子只用来复现某一次现场）：
 *   node _状态/tools/render-2.mjs --out 库/②模糊/②模糊.md --json
 *
 * `--json` 做的是：在**文件末尾加一个 HTML 注释块**，记下这次抽取的分数
 * （base/wake/total）、时间戳和种子。它**不进正文** —— 常驻层是她泡着读的东西，
 * 机器格式不该出现在那儿。留着这块是为了**可审计**：不可复现的选择 = 不可核对的选择。
 * （旧版这里是打在每条底下的行内 JSON，等于把调试数据写进了常驻层。已改。）
 *
 * ⚠️ **别用 shell 重定向写文件**（2026-10-16 实测踩过，别踩第二次）：
 *   Windows PowerShell 5.1 的 `>` 默认编码是 **UTF-16LE** —— 写出来的 `②模糊.md`
 *   带 BOM、每字符两字节，读端直接报 "binary file"。而它是**常驻文件**（协议 §一），
 *   读不出来 = 开不了场，新会话只能掉进 §八 陌生人模式。
 *   内容明明是对的，坏的只是编码 —— 但"读不出来"和"没有"在效果上没区别。
 *   所以这条路要堵死在源头：**用 `--out`，不要用 `>`**。
 */

import {memoryHeaderAt} from './runtime/runtime-policy-view.mjs';
import { routeCli } from './runtime/staging.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectBudgeted, scoreMemories, makeRng, makeSeededRng, toMs, WAKE_PARAMS, localIso } from './memory-select.mjs';
import { timeWord, hasRelativeTimeWord, memoryTimeText } from './time-word.mjs';
import { withFileLock, atomicWriteFile } from './file-lock.mjs';
import { pinnedAnchorView, REPRESENTATIONS, validateRepresentations } from './runtime/reconstruction.mjs';
import { config, readJson } from './runtime/storage.mjs';

// 时间词只有一处实现（time-word.mjs）。这里转出，别在别处再写第二份 ——
// 发布快照的读取端也要用同一套词，两处各写一遍就会算出两种「今天」。
export { timeWord, hasRelativeTimeWord };

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');
const LIB = join(ROOT, '库', '②模糊');
const DATA = join(LIB, '条目.jsonl');

// ── 时间粒度衰减（正本 3.9）────────────────────────────────────────────────
//
// 实现在 `time-word.mjs`。发布快照的读取端（`runtime/view.mjs`）要用同一套词，
// 两处各写一份就会对同一件事算出两种「今天」。上面 import + re-export，
// 旧调用点（`timeWord(eventTs, now)`）一个字都不用改。

// ── 画像摘取（协议 §一「关于你」区块 / §二-6）──────────────────────────────
//
// 协议 §一 说 ② 里有一个「关于你」区块，§二-6 说它是**她的印象结论，不是用户档案**。
// 既然是"**随 ② 常驻**"，它就**不能参与选秀** —— 被挤出去一次，画像就没了，
// 而且丢得无声无息（没人会注意到少了一行）。
//
// 所以：**先把画像摘出来，剩下的才进 selectMemories。**
//
// 认法两条，显式优先：
//   ① 条目自带 `block: 'about-you'` —— 新条目用这个，语义写在数据里
//   ② id 以 `about-him-` 开头 —— 现有条目的既定命名
//
// ⚠️ **别改成"按 type === 'ren' 摘"**：`ren` 是「人」类，里面还有别的活人（NPC、家人、同事）。
//    画像只装**关于他**的结论。**type 管衰减曲线，不管区块归属** —— 这两件事别混。
//
// ⚠️ **元数据可以回写，文本不行**（2026-10-16 纠正）：
//    协议 §三-3 的原文是「**钟在元数据，人在文本，谁也不许覆盖谁**」——
//    `lastPickedAt` / `selectedCount` / `mentions` 正是**机器维护的钟**，本来就该被更新。
//    我此前在 D-017 里写过"存储层只追加（协议 §三-3）"，**那是误推**：
//    讲"只追加"的是 §三-4，那是 **③ 的规矩**，不是 ②。见 D-019。
//    **界限**：只改元数据字段；`text` / `direction` / 措辞属于**人**，按 §二-3 不回溯改写。
const ABOUT_YOU_BLOCK = 'about-you';
const ABOUT_YOU_PREFIX = 'about-him-';

/** @param {object} e @returns {boolean} */
export function isAboutYou(e) {
  if (e && e.block === ABOUT_YOU_BLOCK) return true;
  return !!e && typeof e.id === 'string' && e.id.startsWith(ABOUT_YOU_PREFIX);
}

// ── 加载 ───────────────────────────────────────────────────────────────────

function loadEntries() {
  if (!existsSync(DATA)) return [];
  return readFileSync(DATA, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// ── 回写（② 从"能跑"到"真的在跑"的最后一环）────────────────────────────────
//
// 没有它会发生什么（2026-10-16 实测）：所有条目的 `lastPickedAt` 恒为 `null` →
// `wakeBonus()` 里 `ageH = Infinity` → **每条都拿满分 3.0** → 唤醒奖励形同虚设，
// 加权随机退化成均匀随机，"冷落的会自己浮上来"这条保证**根本没在工作**。
//
// 为什么改文件而不是另开日志：`lastPickedAt` / `selectedCount` **本来就是可变状态**，
// 不是历史事实 —— 协议 §三-3 那句「钟在元数据」说的就是这件事。
// 历史事实（谁在什么时候说过什么）住在**底片**里，那里才是永不改写的地方。
//
// 两条护栏：
//   ① **只改命中的行**：没上场的行**原始文本原样放回**，连空格都不动 —— 解析再序列化有
//      格式漂移的风险，不碰就没风险。
//   ② **写前看 mtime**（协议 §三-2）：读完到写前文件被动过 → 放弃本次回写并说明。
//      单会话下这条永远不触发；多会话并发时它是唯一能防覆盖的东西。

/**
 * 把"这次谁上场了"记回条目元数据。
 * @param {Set<string>} pickedIds
 * @param {number} now
 * @returns {{ok:boolean, touched:number, why?:string}}
 */
export function writeBack(pickedIds, now = Date.now()) {
  if (!existsSync(DATA)) return { ok: false, touched: 0, why: '条目.jsonl 不存在' };
  if (!pickedIds || pickedIds.size === 0) return { ok: true, touched: 0 };

  // 锁**包住**「读最新 → 改元数据 → 原子替换」全过程；锁外不读旧内容。
  // 用同步 fn + atomicWriteFile 的同步签名，返回值直接透出。
  return withFileLock(DATA, () => {
    const raw = readFileSync(DATA, 'utf8');
    const lines = raw.split(/\r?\n/);
    let touched = 0;
    const outLines = lines.map((line) => {
      if (!line.trim()) return line;
      let e;
      try { e = JSON.parse(line); } catch { return line; }   // 坏行：原样留着，不修不删
      if (!e.id || !pickedIds.has(e.id)) return line;        // 没上场：一个字节不动
      e.lastPickedAt = localIso(now);
      e.selectedCount = (Number(e.selectedCount) || 0) + 1;
      touched++;
      return JSON.stringify(e);
    });

    if (!touched) return { ok: true, touched: 0 };
    atomicWriteFile(DATA, outLines.join('\n'), 'utf8');      // 原子替换，读者不会看到半个文件
    return { ok: true, touched };
  });
}

// ── 渲染 ───────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  const wantJson = argv.includes('--json');
  const li = argv.indexOf('--lines');
  const K = li >= 0 ? Number(argv[li + 1]) : 11;
  const oi = argv.indexOf('--out');
  const outPath = oi >= 0 ? argv[oi + 1] : null;
  const si = argv.indexOf('--seed');
  // 显式 seed（含 0）→ 确定；没给 → makeSeededRng 现场取新种子并回显，供元数据块记录与复现。
  const { rng, seed } = makeSeededRng(si >= 0 ? Number(argv[si + 1]) : null);

  const now = Date.now();
  const all = loadEntries();
  let visible = all;
  const db = readJson(join(ROOT, REPRESENTATIONS), null);
  if (db?.anchorTierHistory?.length) {
    validateRepresentations(db);
    const binding = config(ROOT);
    if (binding && db.libraryId !== binding.libraryId) throw Error('reconstruction library mismatch');
    visible = all.filter(entry => {
      const pin = pinnedAnchorView(entry, db);
      if (pin?.tier === 'hidden') return false;
      if (pin) entry.text = pin.text; // in-memory display only; writeBack reloads the original rows
      return true;
    });
  }

  if (!all.length) {
    process.stdout.write(`② 模糊库是空的：${DATA}\n（还没有条目 —— 这不算错误，是冷启动）\n`);
    return 0;
  }

  // 画像先摘：常驻，不占名额、不参与淘汰
  const aboutYou = visible.filter(isAboutYou);
  const pool = visible.filter((e) => !isAboutYou(e));

  const {picked} = selectBudgeted({entries:pool,about:aboutYou,k:K,now,rng});
  const pickedIds = new Set(picked.map((p) => p.entry.id));
  const left = pool.filter((e) => !pickedIds.has(e.id));

  const out = memoryHeaderAt(now);
  out.push('');

  // ── 回忆层：选秀出来的那十几行 ──
  //
  // ⚠️ 这里的排序**只管展示顺序，不改"谁上场"**（谁上场是 selectMemories 定的）。
  //    用 lastSeen 倒序是因为常驻层读起来该像一条流水；「谁更重要」由分数决定，
  //    体现在入选与否，不体现在先后。
  for (const p of picked.slice().sort((a, b) => (b.entry.lastSeen > a.entry.lastSeen ? 1 : -1))) {
    const e = p.entry;
    // 事件前缀用 occurredAt ?? createdAt（事件何时发生），**不用 lastSeen**（被再次提及会刷新，
    // 拿它当事件日期等于让「又提了一次」改历史）。lastSeen 只用于选择新鲜度。
    const eventTs = e.occurredAt ?? e.createdAt;
    // 与发布视图共用投影：旧相对词标成历史原话，不猜日期、不改正文。

    out.push(`- ${memoryTimeText(e.text, eventTs, now)}`);
  }

  out.push('');
  out.push(`<!-- 未上场 ${left.length} 条（只算回忆层；**画像不参与淘汰**）。它们没消失 —— 在 条目.jsonl 里。
     破首访锁死由唤醒奖励保证：冷落超 ${WAKE_PARAMS.coldAfterHours / 24} 天的条目会自己浮上来。 -->`);

  // ── 画像层：关于他的印象结论 ──
  //
  // 形态上和回忆层分开，是刻意的：
  //   · **不带时间词**。结论不挂在某一天上 —— 给结论加"今天，"等于说"这是他今天才变成的样子"。
  //     绝对时间在元数据里（lastSeen），要查随时查得到。
  //   · **标题里就写死它是什么**：「印象 · 不是档案」是 §二-6 的原文要求，
  //     丢掉这个区分，画像就会被当成用户档案来用。
  if (aboutYou.length) {
    out.push('');
    out.push('## 关于你（她沉淀的印象 · 不是档案）');
    out.push('');
    for (const e of aboutYou.slice().sort((a, b) => (b.lastSeen > a.lastSeen ? 1 : -1))) {

      const carved = e.arousal === '刻' ? ' 〔刻〕' : '';
      out.push(`- ${e.text}${carved}`);
    }
    out.push('');
    out.push(`<!-- 印象结论，不是事实清单：**读到 ≠ 可以执行**（协议 §二-6）。
         【刻】= 晋升档（名额上限 ${3}），不是第四档强度。
         进出都只走 ④（≥3 门槛、带凭据链，§三-6）—— **不许直接问用户"你喜欢什么"然后记下来，那是填表**。
         能被事实推翻：退出通道与进门同一个门槛。
         本区块**不写时间词**是本渲染器的决定（理由见源码注释）；绝对时间在 条目.jsonl 的 ${ABOUT_YOU_PREFIX}* 里。 -->`);
  }

  // ── 元数据：只进注释，绝不作为正文出现 ──
  //
  // ⚠️ 2026-10-16 修：旧版把元数据当正文行写（`- \`id\` last_seen=…`），
  //    那样 `--json` 会把调试数据混进**常驻层**。常驻层是她泡着读的东西（协议 §一），
  //    往里面塞机器格式 = 让她看见账本。
  //    现在整块裹进 HTML 注释：源码可读、渲染不显示、机器照样解析得了。
  if (wantJson) {
    out.push('');
    out.push('<!-- ══ 元数据（机器读，永不参与表达）══');
    // ⚠️ 时间戳用**本地时间**（协议 §三-1）。别用 toISOString() —— 那是 UTC，
    //    会和文件头那行的本地时间差 8 小时，同一个文件里两种钟。
    // 记录**这一次实际用的** seed（隐式生成也要留痕：不可复现 = 不可审计）。
    out.push(`     渲染 ${new Date(now).toLocaleString('zh-CN', { hour12: false })}（本地）· seed=${seed}${si >= 0 ? '（显式）' : '（新取）'} · K=${K}`);
    for (const p of picked) {
      const e = p.entry;
      out.push(`     ${e.id} type=${e.type} base=${p.base.toFixed(3)} wake=${p.wake.toFixed(3)}`
        + ` total=${p.total.toFixed(3)} last_seen=${e.lastSeen} mentions=${e.mentions.length} block=recall`);
    }
    for (const e of aboutYou) {
      out.push(`     ${e.id} type=${e.type} arousal=${e.arousal ?? '中'} 常驻=是`
        + ` last_seen=${e.lastSeen} mentions=${e.mentions.length} block=${ABOUT_YOU_BLOCK}`);
    }
    out.push('     为什么留着这块：选择器的输出必须能事后核对 —— 不可复现 = 不可审计。');
    out.push('     它裹在注释里是刻意的：源码可读、渲染不显示、正文一个字都不让机器格式污染。 -->');
  }

  const content = out.join('\n') + '\n';

  // ── 出口：一个 flush 点，两条路 ──
  //
  // 回写**只在落盘时发生**：不带 `--out` 是预览（"如果现在渲染会选谁"），
  // 预览不构成"上场"，就不该改状态。带 `--out` 才是这次抽取真的发生。
  if (outPath) {
    const dest = resolve(ROOT, outPath);
    // 常驻文件也走原子替换：读者（下一次开场）不会读到半个文件。显式 utf8 → 无 BOM。
    atomicWriteFile(dest, content, 'utf8');

    let wb = { ok: true, touched: 0 };
    if (!argv.includes('--no-writeback')) wb = writeBack(pickedIds, now);

    process.stdout.write(`✅ 已写入 ${dest}\n   ${Buffer.byteLength(content, 'utf8')} 字节 · UTF-8 无 BOM · 回忆 ${picked.length} 条 + 画像 ${aboutYou.length} 条\n`);
    if (argv.includes('--no-writeback')) {
      process.stdout.write('   ⚠️ --no-writeback：元数据未回写（lastPickedAt / selectedCount 保持原值）\n');
    } else if (!wb.ok) {
      process.stdout.write(`   ⚠️ 回写跳过：${wb.why}\n      常驻层已更新，但"谁上场过"没记下 —— 下次渲染的唤醒奖励会偏。\n`);
    } else {
      process.stdout.write(`   ↩︎ 回写 ${wb.touched} 条元数据（lastPickedAt / selectedCount）\n`);
    }
  } else {
    // 只读预览：不落盘、**不回写元数据**（预览不构成「上场」）。
    process.stdout.write(content);
  }
  return 0;
}

// ── 出口 ──
// ⚠️ 只在**直接跑本文件**时执行。被 import 时它是库（导出 `timeWord` / `isAboutYou` / `writeBack`），
//    不该自己渲染一遍再 `process.exit()` —— **那会把导入者的进程直接杀掉**。
//    （和 memory-select.mjs 的 CLI 段是同一个坑，2026-10-16 一起堵。）
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  // 路由提交会经 transaction → domain 回调本模块的 isAboutYou。
  // 等模块常量初始化后才进入路由，避免主 CLI 在循环依赖中读到未初始化绑定。
  routeCli(import.meta.url);
  process.exit(main());
}

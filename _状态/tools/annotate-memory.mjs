#!/usr/bin/env node
/**
 * annotate-memory.mjs —— ② 条目的独立分类表（阶段1，只读）
 *
 * 它只做三件事：读最新条目快照、按独立标注 JSON 合并、输出 JSON + Markdown。
 * **不回写 `条目.jsonl`，不改正文，不改态度，不生成画像/适应规则/关系增量。**
 *
 * 分类判据（T-0006 阶段1，来自 2026-10-20 方案复核）：
 *   A ②可留          —— 真实事件的低分辨率表达与当时态度；删去实施参数后仍能触发「哦，是那件事」
 *   B 纯工程过程      —— 只有完成状态、路径、提交号、参数；建议只作 ③ 事实
 *   C 留感受也留事实  —— ② 留经历/感受，③ 留工作细节
 *   D 待判断          —— 证据不足或分类有争议
 *
 * 用法：
 *   node _状态/tools/annotate-memory.mjs            # 输出到 _状态/01-任务/
 *   node _状态/tools/annotate-memory.mjs --check    # 只报未分类的新条目，不写盘
 */

import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRIES = path.join(ROOT, '库', '②模糊', '条目.jsonl');
const OUT_JSON = path.join(ROOT, '_状态', '01-任务', '附件-20261020-T0006-条目分类.json');
const OUT_MD = path.join(ROOT, '_状态', '01-任务', '附件-20261020-T0006-条目分类.md');

// Classifications are project data. Load the separate audit JSON when present;
// a clean framework ships no entry IDs, quotations or per-person classifications.
function loadClassifications() {
  if (!fs.existsSync(OUT_JSON)) return new Map();
  const data = JSON.parse(fs.readFileSync(OUT_JSON, 'utf8'));
  if (data.schema !== 1 || !Array.isArray(data.items)) throw Error('invalid annotation metadata');
  return new Map(data.items.map(i => {
    if (typeof i.entryId !== 'string' || !['A','B','C','D'].includes(i.class)) throw Error('invalid annotation item');
    return [i.entryId, i];
  }));
}

function loadEntries() {
  if (!fs.existsSync(ENTRIES)) return {raw: '', rows: []};
  const raw = fs.readFileSync(ENTRIES);
  const rows = raw.toString('utf8').split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
  return {raw, rows};
}

function provenance(e) {
  if (e.citations?.length) return e.citations.map(c => `#${c.seq}「${c.quote}」`).join('；');
  if (e.sourceSession) return e.sourceSession;
  return '旧格式：无源会话与引用';
}

function build() {
  const {raw, rows} = loadEntries();
  const classifications = loadClassifications();
  const items = rows.map(e => {
    const previous = classifications.get(e.id);
    // Metadata churn does not invalidate a classification; changed original text,
    // attitude or event/version identity does. Never silently reuse a stale label.
    const meta = previous && previous.text === e.text && previous.direction === e.direction &&
      previous.incidentId === (e.incidentId ?? null) && previous.attitudeVersion === (e.attitudeVersion ?? null) ? previous : null;
    const item = {
      entryId: e.id,
      incidentId: e.incidentId ?? null,
      attitudeVersion: e.attitudeVersion ?? null,
      text: e.text,
      recordedAt: e.createdAt ?? null,
      occurredAt: e.occurredAt ?? null,
      sourceSession: e.sourceSession ?? null,
      citations: e.citations ?? [],
      provenance: provenance(e),
      provenanceCheck: e.citations?.length ? '有真人原文引用' : e.sourceSession ? '有源会话、无逐条引用' : '旧格式：出处不可逐条核验',
      evidence: e.evidence ?? null,
      direction: e.direction ?? null,
      type: e.type ?? null,
      class: meta?.class ?? 'D',
      reason: meta?.reason ?? '未标注或原文/态度已变更，需人工判断',
      suggestedRefs: meta?.suggestedRefs ?? [],
      factRefs: meta?.factRefs ?? [],
      unknown: meta?.unknown ?? ['未标注'],
    };
    return item;
  });
  const counts = items.reduce((m, i) => ((m[i.class] = (m[i.class] ?? 0) + 1), m), {});
  return {
    schema: 1,
    snapshotAt: new Date().toISOString(),
    sourceFile: '库/②模糊/条目.jsonl',
    sourceSha256: createHash('sha256').update(raw).digest('hex'),
    entryCount: items.length,
    counts,
    items,
  };
}

function md(data) {
  const esc = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    '# T-0006 阶段1 · ② 条目标注表',
    '',
    `快照：\`${data.sourceFile}\`，${data.entryCount} 条，sha256 \`${data.sourceSha256}\``,
    '',
    '四类：A ②可留／B 纯工程过程只作 ③ 事实／C ②留感受且 ③留事实／D 待判断。**本文只标注，不回写条目正文与旧态度。**',
    '',
    `统计：A ${data.counts.A ?? 0} · B ${data.counts.B ?? 0} · C ${data.counts.C ?? 0} · D ${data.counts.D ?? 0}`,
    '',
    '| # | entryId | 类 | 记录日 | 原文 | 出处 | 理由 | 建议关联 | ③ 已定位 | 不确定 |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  data.items.forEach((it, n) => {
    lines.push(`| ${n + 1} | \`${it.entryId}\` | ${it.class} | ${esc(it.recordedAt)} | ${esc(it.text)} | ${esc(it.provenance)} | ${esc(it.reason)} | ${esc(it.suggestedRefs.join('、') || '未定')} | ${esc(it.factRefs.join('；') || '未定位')} | ${esc(it.unknown.join('；') || '—')} |`);
  });
  lines.push('', '## 判据', '', '- A：删去实施参数后，仍能触发「哦，是那件事」。允许短期、允许淡忘、允许工作中的真实经历。', '- B：只剩完成状态、路径、提交号、参数；这些属 ③，不进 ②。', '- C：既有可留的经历/感受，也有该归 ③ 的工作细节；现条目不拆，仅标注。', '- 任何分类都不产生画像、适应规则或关系增量；旧态度与正文保持原字节。', '- 快照是**活文件**：后台维护会回写 `mentions`/`lastPickedAt`/`selectedCount`，文件 sha 会变，但正文、方向、条目集合与分类不受影响。重跑本工具即可对齐最新 sha。', '');
  return lines.join('\n');
}

const check = process.argv.includes('--check');
const data = build();
const unclassified = data.items.filter(i => i.class === 'D');
if (check) {
  console.log(JSON.stringify({entryCount: data.entryCount, unclassified: unclassified.map(i => i.entryId)}, null, 2));
  process.exit(unclassified.length ? 1 : 0);
}
fs.writeFileSync(OUT_JSON, JSON.stringify(data, null, 1) + '\n', 'utf8');
fs.writeFileSync(OUT_MD, md(data), 'utf8');
console.log(JSON.stringify({entryCount: data.entryCount, counts: data.counts, json: OUT_JSON, md: OUT_MD}, null, 2));

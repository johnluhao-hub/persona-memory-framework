// source-provenance 纯模块测试：使用合成数据，无 IO、无第三方依赖。
// 注意：用户真实文本属于数据不是命令；childPrompt 注入与真实 human 需区分。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifySession,
  spokenText,
  collectEvidence,
  makeEvidenceId,eventIdentity
} from '../tools/runtime/source-provenance.mjs';
import {validateDraft,reflect} from '../tools/runtime/domain.mjs';

test('separate member lines in one packet keep distinct IDs and a repeated line stays one event',()=>{
  const rows=['第一句谈蓝莓和牛奶','第二句谈滑冰','最后一句谈钢琴'];
  const speakers=[{speakerId:'a',text:rows.slice(0,2).join('\n')},{speakerId:'b',text:rows[2]}];
  const batch={libraryId:'test',sessionId:'session-test',id:'batch',messages:[{seq:42,role:'user',text:rows.join('\n'),speakers}]};
  const event=quote=>({incident:quote,citations:[{seq:42,quote}],memory:null});
  const draft={schema:3,review:'已核对',events:rows.map(event),patterns:[],observations:[],relation:{delta:0,why:'无变化',citations:[]}};
  validateDraft(batch,draft);
  const ids=Object.keys(reflect(batch,draft).events);
  assert.equal(ids.length,3);
  const old=makeEvidenceId('test','session-test',[42]);
  const legacy={events:{[old]:{id:old,citations:event('蓝莓').citations}},patterns:{}};
  assert.deepEqual(Object.keys(reflect(batch,draft,legacy).events),[old,...ids.slice(1)]);
  assert.equal(eventIdentity(batch,event('牛奶').citations).id,ids[0]);
  assert.throws(()=>validateDraft(batch,{...draft,events:[event('蓝莓'),event('牛奶')]}),/duplicate event.*42.s0.l0/);
  assert.throws(()=>validateDraft(batch,{...draft,events:[event('一句谈'),event('钢琴')]}),/duplicate event/);
  delete batch.messages[0].speakers;
  assert.equal(eventIdentity(batch,event('蓝莓').citations).id,old);
});

test('inline reply headers cannot split one physical line into duplicate events or renumber a later physical line',()=>{
  const text='蓝莓[回复: 旧话]牛奶\r\n滑冰[引用 群友：原文\r\n[图片]]风琴';
  const batch={libraryId:'test',sessionId:'session-test',messages:[{seq:42,role:'user',text,speakers:[{speakerId:'a',text}]}]};
  const event=quote=>({incident:quote,citations:[{seq:42,quote}],memory:null});
  const draft=(...quotes)=>({schema:3,review:'已核原文',events:quotes.map(event),patterns:[],observations:[],relation:{delta:0,why:'无变化',citations:[]}});
  const identity=quote=>eventIdentity(batch,event(quote).citations);
  assert.equal(identity('蓝莓').id,'ev-9a4163ea332f14894621e082a5d994ff61cf2c7061eb646c0badd709b08817b5');
  assert.equal(identity('牛奶').id,'ev-74bf8ca0f697e659221e554e89c93050f1ace9c6f1b0a56f75a54ab170892f60');
  assert.throws(()=>validateDraft(batch,draft('蓝莓','牛奶')),/duplicate event.*42.s0.l0/);
  assert.throws(()=>validateDraft(batch,draft('旧话')),/not literal human evidence/);
  assert.throws(()=>validateDraft(batch,draft('蓝莓牛奶')),/not literal human evidence/);
  assert.deepEqual(identity('风琴').physicalLines,['42.s0.l2']);
  assert.doesNotThrow(()=>validateDraft(batch,draft('牛奶','滑冰','风琴')));
});

const IDENTITY = {
  workspaceRoot: 'C:\\Work\\Studio',
  personaPresets: ['gentle'],
  libraryId: '11111111-2222-3333-4444-555555555555'
};

function userEvent(seq, text, source = { kind: 'user' }, time = 1700000000000) {
  return {
    seq,
    time,
    type: 'user/message',
    data: { source, content: [{ type: 'text', text }] }
  };
}

function assistantEvent(seq, text, time = 1700000000100) {
  return {
    seq,
    time,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } }
  };
}

// ---- classifySession ----

test('分派 source.kind 为 user 但 origin 为 subagent：先核会话头 => auxiliary', () => {
  const header = {
    origin: 'subagent',
    cwd: 'C:\\Work\\Studio',
    agentPreset: 'gentle',
    source: { kind: 'user' }
  };
  const result = classifySession(header, IDENTITY);
  assert.equal(result.kind, 'auxiliary');
  assert.equal(typeof result.reason, 'string');
});

test('存在 parentSession => auxiliary，优先于其余判断', () => {
  const header = {
    parentSession: 'session-abc',
    cwd: 'C:\\Other',
    agentPreset: 'gentle'
  };
  assert.equal(classifySession(header, IDENTITY).kind, 'auxiliary');
});

test('delegationDepth > 0 => auxiliary', () => {
  const header = { delegationDepth: 2, cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, IDENTITY).kind, 'auxiliary');
});

test('delegationDepth = 0 不作为 auxiliary', () => {
  const header = { delegationDepth: 0, cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, IDENTITY).kind, 'main');
});

test('另一预设 => foreign', () => {
  const header = { cwd: 'C:\\Work\\Studio', agentPreset: 'strict' };
  assert.equal(classifySession(header, IDENTITY).kind, 'foreign');
});

test('另一 workspace 前缀扩展路径不得模糊匹配 => foreign', () => {
  const header = { cwd: 'C:\\Work\\Studio\\sub', agentPreset: 'gentle' };
  assert.equal(classifySession(header, IDENTITY).kind, 'foreign');
});

test('workspace 是 cwd 的前缀也不得匹配 => foreign', () => {
  const identity = { ...IDENTITY, workspaceRoot: 'C:\\Work\\Stu' };
  const header = { cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, identity).kind, 'foreign');
});

test('Windows 盘符路径大小写与斜杠差异不敏感 => main', () => {
  const identity = { ...IDENTITY, workspaceRoot: 'c:/work/studio' };
  const header = { cwd: 'C:\\WORK\\STUDIO\\', agentPreset: 'gentle' };
  assert.equal(classifySession(header, identity).kind, 'main');
});

test('POSIX 路径大小写敏感 => foreign', () => {
  const identity = { ...IDENTITY, workspaceRoot: '/opt/studio' };
  const header = { cwd: '/opt/Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, identity).kind, 'foreign');
});

test('缺 cwd => uncertain', () => {
  const header = { agentPreset: 'gentle' };
  assert.equal(classifySession(header, IDENTITY).kind, 'uncertain');
});

test('缺 agentPreset => uncertain', () => {
  const header = { cwd: 'C:\\Work\\Studio' };
  assert.equal(classifySession(header, IDENTITY).kind, 'uncertain');
});

test('identity.personaPresets 不全（空数组）=> uncertain', () => {
  const identity = { ...IDENTITY, personaPresets: [] };
  const header = { cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, identity).kind, 'uncertain');
});

test('identity 缺 workspaceRoot => uncertain', () => {
  const identity = { personaPresets: ['gentle'], libraryId: 'x' };
  const header = { cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, identity).kind, 'uncertain');
});

test('完全符合 => main', () => {
  const header = { cwd: 'C:\\Work\\Studio', agentPreset: 'gentle' };
  assert.equal(classifySession(header, IDENTITY).kind, 'main');
});

// ---- spokenText ----

test('user/message 仅取 type=text', () => {
  const event = {
    type: 'user/message',
    data: { content: [{ type: 'text', text: '你好' }, { type: 'image', url: 'x' }] }
  };
  assert.equal(spokenText(event), '你好');
});

test('assistant/message 仅取 data.message.content 的 type=text', () => {
  const event = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '收到' }] } }
  };
  assert.equal(spokenText(event), '收到');
});

test('推理块不取', () => {
  const event = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: '内部推理' }] } }
  };
  assert.equal(spokenText(event), null);
});

test('工具调用不取', () => {
  const event = {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'tool-call', name: 'x', input: {} }] } }
  };
  assert.equal(spokenText(event), null);
});

test('其他事件类型返回 null', () => {
  assert.equal(spokenText({ type: 'session/head', data: {} }), null);
  assert.equal(spokenText({ type: 'user/inject', data: { content: [{ type: 'text', text: 'x' }] } }), null);
});

// ---- collectEvidence ----

test('范围内只采真人 user 与助手 text，保留真实 seq/time', () => {
  const events = [
    userEvent(0, '真人第一句', { kind: 'user' }, 1000),
    assistantEvent(1, '助手回复', 2000),
    userEvent(2, '注入内容', { kind: 'childPrompt' }, 3000),
    userEvent(3, '真人第二句', { kind: 'user' }, 4000)
  ];
  const out = collectEvidence(events, { fromSeq: 0, throughSeq: 3 });
  assert.equal(out.humanCount, 2);
  assert.equal(out.assistantCount, 1);
  assert.deepEqual(out.messages.map((m) => m.seq), [0, 1, 3]);
  assert.deepEqual(out.messages.map((m) => m.time), [1000, 2000, 4000]);
  assert.equal(out.messages[0].text, '真人第一句');
  assert.equal(out.messages[2].text, '真人第二句');
});

test('注入（source.kind 非 user）不采', () => {
  const events = [
    userEvent(0, '系统注入提示', { kind: 'system' }, 500),
    userEvent(1, 'childPrompt 注入', { kind: 'childPrompt' }, 600)
  ];
  const out = collectEvidence(events, { fromSeq: 0, throughSeq: 1 });
  assert.equal(out.humanCount, 0);
  assert.equal(out.messages.length, 0);
});

test('来源范围：范围外事件不采', () => {
  const events = [
    userEvent(0, '范围外', { kind: 'user' }, 10),
    userEvent(5, '范围内', { kind: 'user' }, 50),
    userEvent(9, '范围外2', { kind: 'user' }, 90)
  ];
  const out = collectEvidence(events, { fromSeq: 5, throughSeq: 5 });
  assert.equal(out.humanCount, 1);
  assert.deepEqual(out.messages.map((m) => m.seq), [5]);
  assert.equal(out.messages[0].time, 50);
});

test('正常 seq 间隙不按数组序号假造 seq', () => {
  const events = [
    userEvent(10, 'a', { kind: 'user' }, 1),
    userEvent(20, 'b', { kind: 'user' }, 2)
  ];
  const out = collectEvidence(events, { fromSeq: 0, throughSeq: 100 });
  assert.deepEqual(out.messages.map((m) => m.seq), [10, 20]);
});

test('时间不编造：缺 time 时保持 undefined', () => {
  const event = { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '无时间' }] } };
  const out = collectEvidence([event], { fromSeq: 0, throughSeq: 10 });
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].time, undefined);
});

test('会话头无 seq 不采文本也不报错', () => {
  const events = [
    { type: 'session/head', origin: 'main', cwd: 'C:\\Work\\Studio' },
    userEvent(0, '正文', { kind: 'user' }, 7)
  ];
  const out = collectEvidence(events, { fromSeq: 0, throughSeq: 0 });
  assert.equal(out.humanCount, 1);
});

test('重复 seq 抛出异常', () => {
  const events = [
    userEvent(1, 'a', { kind: 'user' }, 1),
    userEvent(1, 'b', { kind: 'user' }, 2)
  ];
  assert.throws(() => collectEvidence(events, { fromSeq: 0, throughSeq: 2 }), /重复 seq/);
});

test('非整数 seq 抛出异常', () => {
  const events = [{ seq: 1.5, type: 'user/message', source: { kind: 'user' }, data: { content: [{ type: 'text', text: 'x' }] } }];
  assert.throws(() => collectEvidence(events, { fromSeq: 0, throughSeq: 2 }), /整数/);
});

test('无效范围抛出异常', () => {
  const events = [];
  assert.throws(() => collectEvidence(events, { fromSeq: -1, throughSeq: 0 }), /fromSeq/);
  assert.throws(() => collectEvidence(events, { fromSeq: 3, throughSeq: 2 }), /throughSeq/);
  assert.throws(() => collectEvidence(events, { fromSeq: 0.5, throughSeq: 3 }), /fromSeq/);
  assert.throws(() => collectEvidence(events, { fromSeq: 0 }), /throughSeq/);
  assert.throws(() => collectEvidence(events, null), /collectEvidence/);
});

// ---- makeEvidenceId ----

test('返回 ev- 前缀完整 sha256（不截断为 8 位）', () => {
  const id = makeEvidenceId(IDENTITY.libraryId, 'session-ABC', [1, 2]);
  assert.match(id, /^ev-[0-9a-f]{64}$/);
});

test('session- 前缀与大小写归一化后 ID 稳定一致', () => {
  const a = makeEvidenceId(IDENTITY.libraryId, 'session-abc', [2, 1]);
  const b = makeEvidenceId(IDENTITY.libraryId, 'ABC', [1, 2]);
  assert.equal(a, b);
});

test('seq 去重与排序后一致', () => {
  const a = makeEvidenceId(IDENTITY.libraryId, 'abc', [3, 1, 3, 2]);
  const b = makeEvidenceId(IDENTITY.libraryId, 'abc', [1, 2, 3]);
  assert.equal(a, b);
});

test('不同 libraryId 产生不同 ID', () => {
  const a = makeEvidenceId('lib-a', 'abc', [1]);
  const b = makeEvidenceId('lib-b', 'abc', [1]);
  assert.notEqual(a, b);
});

test('无效输入拒绝', () => {
  assert.throws(() => makeEvidenceId('', 'abc', [1]), /libraryId/);
  assert.throws(() => makeEvidenceId('lib', '', [1]), /sessionId/);
  assert.throws(() => makeEvidenceId('lib', 'session-', [1]), /sessionId/);
  assert.throws(() => makeEvidenceId('lib', 'abc', 'nope'), /userSeqs/);
  assert.throws(() => makeEvidenceId('lib', 'abc', [1, '2']), /整数/);
  assert.throws(() => makeEvidenceId('lib', 'abc', [-1]), /整数/);
});

test('makeEvidenceId has a stable independently computed vector', async () => {
  const id = makeEvidenceId('lib', 'session-abc', [1, 2]);
  const {createHash}=await import('node:crypto');
  assert.equal(id,'ev-'+createHash('sha256').update('["lib","abc",[1,2]]').digest('hex'));
});
test('v4 provenance lives in data.source; a transport envelope cannot impersonate a human',()=>{
  const e=userEvent(1,'real');e.source={kind:'tool'};
  assert.equal(collectEvidence([e],{fromSeq:0,throughSeq:1}).humanCount,1);
  delete e.data.source;e.source={kind:'user'};
  assert.equal(collectEvidence([e],{fromSeq:0,throughSeq:1}).humanCount,0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMessageHandler } from '../src/incoming.js';
import { GroupDiscussion } from '../src/group-discussion.js';
import { TicketBot } from '../src/ticket-bot.js';
import { TicketStore } from '../src/tickets.js';

function setup(t, turn, path = ':memory:') {
  const store = new TicketStore(path);
  const messages = [];
  const logger = { warn() {}, error() {} };
  const config = { allowedUserIds: ['alice'] };
  const send = async (frame, text) => { messages.push({ group: frame.body.chatid, text }); };
  const discussion = new GroupDiscussion({ store, turn, send, logger });
  const bot = new TicketBot({ store, discussion, send, config, logger });
  const receive = createMessageHandler({ config, bot, send, logger });
  function say(content, chatid = 'g', userid = 'alice') {
    const chattype = chatid ? 'group' : 'single';
    return receive({ body: { chattype, chatid, from: { userid }, msgtype: 'text', text: { content } } });
  }
  async function roles(group = 'g') {
    await say('/agent set 产品 提出需求', group);
    await say('/agent set 测试 分析验收标准', group);
  }
  t.after(async () => { await discussion.shutdown(); store.close(); });
  return { say, roles, messages, store };
}

test('群内定义角色后发起一次议题即可完成两轮互评，主持人读取每次发言并直接输出结论', async (t) => {
  const turns = [];
  const h = setup(t, async ({ topic, speaker, round, transcript }) => {
    const text = speaker ? `${speaker.name}发言${round}` : '最后决定：试行一周。';
    turns.push({ topic, speaker, round, transcript: structuredClone(transcript), text });
    return text;
  });
  await h.say('@小助手\u2005定义角色 产品 提出需求');
  await h.say('/agent set 测试 分析验收标准');
  await h.say('@小助手\u2005开始讨论 排期计划');
  await t.waitFor(() => assert.ok(h.messages.some(({ text }) => text.includes('最后决定：试行一周。'))));
  assert.deepEqual(turns.map(({ speaker }) => speaker?.name ?? null), ['产品', '测试', '产品', '测试', null]);
  assert.deepEqual(turns.slice(0, 4).map(({ round }) => round), [1, 1, 2, 2]);
  assert.equal(turns[1].speaker.role, '分析验收标准');
  for (const [i, turn] of turns.entries()) {
    assert.equal(turn.topic, '排期计划');
    assert.deepEqual(turn.transcript.map(({ name, text }) => ({ name, text })),
      turns.slice(0, i).map(({ speaker, text }) => ({ name: speaker.name, text })));
    assert.ok(h.messages.some((m) => m.group === 'g' && m.text.includes(turn.text)));
  }
  assert.equal(h.store.current('group:g'), undefined);
});

test('角色按群保存，更新、删除和重新打开数据库后仍能通过群命令读取', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'discussion-agents-'));
  try {
    const path = join(directory, 'test.sqlite');
    await t.test('写入两个群的角色', async (sub) => {
      const h = setup(sub, assert.fail, path);
      await h.roles();
      await h.say('/agent set 产品 评估优先级');
      await h.say('/agent remove 测试');
      await h.say('/agent set 产品 整理数据', 'other');
    });
    await t.test('再次打开后各群有独立的定义', async (sub) => {
      const h = setup(sub, assert.fail, path);
      await h.say('/agent list');
      assert.match(h.messages.at(-1).text, /产品/);
      assert.match(h.messages.at(-1).text, /评估优先级/);
      assert.doesNotMatch(h.messages.at(-1).text, /分析验收标准|整理数据/);
      await h.say('/agent list', 'other');
      assert.match(h.messages.at(-1).text, /整理数据/);
      assert.doesNotMatch(h.messages.at(-1).text, /评估优先级/);
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('同群不能重复发起，停止打断当前模型，其他群仍能独立讨论', { timeout: 4000 }, async (t) => {
  const calls = [];
  const h = setup(t, async ({ topic, signal, speaker }) => {
    calls.push({ topic, signal, speaker });
    if (topic === '等待中') {
      await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); });
      return '停止后模型的迟到结果';
    }
    return speaker ? '其他组发言' : '其他组的结论';
  });
  await h.roles();
  await h.roles('other');
  await h.say('/discuss 等待中');
  await t.waitFor(() => assert.ok(calls.length > 0));
  await h.say('/discuss 不应另起讨论');
  await h.say('/discuss 独立议题', 'other');
  await t.waitFor(() => assert.ok(h.messages.some(({ group, text }) => group === 'other' && text.includes('其他组的结论'))));
  assert.ok(!calls.some(({ topic }) => topic === '不应另起讨论'));
  assert.ok(!calls[0].signal.aborted);
  await h.say('/discuss stop');
  assert.ok(calls[0].signal.aborted);
  await h.say('/discuss 下个议题');
  await t.waitFor(() => assert.ok(h.messages.some(({ group, text }) => group === 'g' && text.includes('其他组的结论'))));
  assert.equal(calls.filter(({ topic }) => topic === '等待中').length, 1);
  assert.ok(!h.messages.some(({ text }) => text.includes('停止后模型的迟到结果')));
});

test('只允许白名单成员在群里管理角色，角色不足不启动模型', async (t) => {
  let turns = 0;
  const h = setup(t, async () => { turns++; return 'test'; });
  await h.say('/agent set 错误 来自群外', 'g', 'visitor');
  assert.match(h.messages.at(-1).text, /白名单/);
  await h.say('/agent set 错误 私聊', null);
  assert.match(h.messages.at(-1).text, /群/);
  await h.say('/agent set 产品 定义需求');
  await h.say('/discuss 单角色');
  assert.equal(turns, 0);
  assert.deepEqual(h.store.groupAgents('group:g').map((a) => a.name), ['产品']);
});

test('模型失败后可以再发起议题，超长结论自动分段送到最后一个字', async (t) => {
  const lengthy = '多字节🙂'.repeat(1200) + '方案终点';
  const h = setup(t, async ({ topic, speaker }) => {
    if (topic === '断网演练') throw new Error('模型暂时离线');
    return speaker ? '已发言' : lengthy;
  });
  await h.roles();
  await h.say('/discuss 断网演练');
  await t.waitFor(() => assert.ok(h.messages.some(({ text }) => text.includes('本次讨论未能完成'))));
  await h.say('/discuss 再讨论');
  await t.waitFor(() => assert.ok(h.messages.some(({ text }) => text.includes('方案终点'))));
  assert.ok(h.messages.every(({ text }) => Buffer.byteLength(text) <= 3800));
  assert.ok(h.messages.map(({ text }) => text).join('').includes(lengthy));
});

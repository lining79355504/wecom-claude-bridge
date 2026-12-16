import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TicketStore } from '../src/tickets.js';
import { TicketBot } from '../src/ticket-bot.js';

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function harness(t, run = async () => '已处理', store = new TicketStore(':memory:')) {
  const sent = [];
  const calls = [];
  const sessions = [];
  const progress = [];
  const bot = new TicketBot({
    store,
    config: {
      workspace: '/workspace', allowedPaths: ['/workspace'], permissionMode: 'auto',
      approvalTimeoutMs: 10000, sessionTtlMs: 1, readOnlyTools: [],
    },
    logger: { error() {}, warn() {} },
    send: async (frame, text) => { sent.push({ frame, text }); },
    createProgress: (frame) => ({
      push: async (text, options) => { progress.push({ frame, text, options }); }, finish: async (text, heading) => { sent.push({ frame, text: [heading, text].filter(Boolean).join('\n\n') }); },
    }),
    createSession: (options) => {
      const session = {
        ...options, idleMs: 100, busy: false, aborted: false,
        isBusy() { return this.busy; },
        abort() { this.aborted = true; return this.busy; },
        async run(prompt) {
          this.busy = true;
          this.sessionId ||= `session-${sessions.length}`;
          options.onSessionId(this.sessionId);
          calls.push({ prompt, session: this, options });
          try { return await run(prompt, this, options); }
          finally { this.busy = false; }
        },
      };
      sessions.push(session);
      return session;
    },
  });
  const send = (text, chatKey = 'user:a') => bot.handle({ text, chatKey, userId: chatKey, frame: { chatKey } });
  t.after(async () => {
    bot.shutdown();
    await bot.drainPromise;
    store.close();
  });
  return { bot, store, send, sent, calls, sessions, progress };
}

test('/verbose 支持多空格、查询和关闭，按聊天隔离且不创建工单', async (t) => {
  const h = harness(t);
  await h.send('/verbose');
  assert.match(h.sent.at(-1).text, /已关闭/);
  await h.send('/verbose  on');
  assert.equal(h.store.verbose('user:a'), true);
  assert.equal(h.store.verbose('user:b'), false);
  assert.equal(h.store.current('user:a'), undefined);
  await h.send('/verbose invalid');
  assert.match(h.sent.at(-1).text, /用法/);
  assert.equal(h.store.verbose('user:a'), true);
  await h.send('/verbose off extra');
  assert.match(h.sent.at(-1).text, /用法/);
  await h.send('/verbose off');
  assert.equal(h.store.verbose('user:a'), false);
  await h.send('/verbose ON', 'group:g');
  assert.equal(h.store.verbose('group:g'), true);
  assert.equal(h.store.verbose('user:a'), false);
  assert.equal(h.calls.length, 0);
});

test('/result 可分页读回排队前后两轮的对应答复，且不能跨聊天或工单读取', async (t) => {
  const gate = deferred();
  const first = '甲🙂'.repeat(800);
  const h = harness(t, async (prompt) => {
    if (prompt.endsWith('第一轮')) { await gate.promise; return first; }
    return '第二轮结果';
  });
  await h.send('/new 第一轮');
  await h.send('第二轮');
  gate.resolve();
  await h.bot.drainPromise;
  await h.send('/result 1 1');
  const firstPage = h.sent.at(-1).text;
  assert.match(firstPage, /第 1\/2 页/);
  assert.match(firstPage, /下一页：`\/result 1 1 2`/);
  await h.send('/result 1 1 2');
  const secondPage = h.sent.at(-1).text;
  assert.equal(firstPage.split('\n\n')[1] + secondPage.split('\n\n')[1], first);
  assert.ok(Buffer.byteLength(firstPage) <= 3800 && Buffer.byteLength(secondPage) <= 3800);
  await h.send('/result 1 2');
  assert.match(h.sent.at(-1).text, /第二轮结果$/);
  await h.send('/result 1 1 3');
  assert.match(h.sent.at(-1).text, /共 2 页/);
  await h.send('/result 1 1', 'group:b');
  assert.match(h.sent.at(-1).text, /不属于当前聊天/);
  h.store.create('user:a', 'a', '同聊天其他工单', '/workspace');
  await h.send('/result 2 1');
  assert.match(h.sent.at(-1).text, /没有这次执行/);
  assert.equal(h.calls.length, 2);
});

test('/result 兼容已有长答复卡片且不推测早期无记录任务的答案归属', async (t) => {
  const h = harness(t);
  const ticket = h.store.create('user:a', 'a', '旧工单', '/workspace');
  const first = h.store.enqueue(ticket.id, '旧工单的第一轮');
  const second = h.store.enqueue(ticket.id, '旧工单的第二轮');
  h.store.db.exec('CREATE TABLE progress_cards (job_id INTEGER, ticket_id INTEGER, answer TEXT)');
  h.store.db.prepare('INSERT INTO progress_cards VALUES (?, ?, ?)').run(second, ticket.id, '第二轮旧答案');
  await h.send(`/result ${ticket.id} ${second}`);
  assert.match(h.sent.at(-1).text, /第二轮旧答案/);
  await h.send(`/result ${ticket.id} ${first}`);
  assert.match(h.sent.at(-1).text, /暂无可读取/);
  assert.equal(h.calls.length, 0);
});

test('/result process 在执行中分页读取过程，并校验聊天归属', async (t) => {
  const gate = deferred();
  const h = harness(t, async () => { await gate.promise; return '完成'; });
  await h.send('/new 阅读过程');
  try {
    await h.send('/result 1 1 process');
    assert.match(h.sent.at(-1).text, /暂时没有已记录/);
    h.store.db.exec('CREATE TABLE progress_cards (job_id INTEGER, ticket_id INTEGER, lines TEXT)');
    const insert = h.store.db.prepare('INSERT INTO progress_cards VALUES (?, ?, ?)');
    insert.run(1, 1, JSON.stringify(['历史过程']));
    insert.run(1, 1, JSON.stringify(['甲'.repeat(1400), '末尾步骤']));
    await h.send('/result 1 1 process');
    assert.match(h.sent.at(-1).text, /历史过程/);
    assert.match(h.sent.at(-1).text, /下一页：`\/result 1 1 process 2`/);
    await h.send('/result 1 1 process 2');
    assert.match(h.sent.at(-1).text, /末尾步骤/);
    await h.send('/result 1 1 process', 'user:b');
    assert.match(h.sent.at(-1).text, /不属于当前聊天/);
  } finally { gate.resolve(); }
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 1);
});

test('verbose 开关即时影响正在执行的工单，关闭后不再转发说明', async (t) => {
  const gate = deferred();
  const h = harness(t, async (_prompt, session) => {
    session.onEvent({ kind: 'assistant_text', text: '默认隐藏的说明' });
    await gate.promise;
    return '完成';
  });
  t.after(() => gate.resolve());
  await h.send('/new 任务');
  const emit = (event) => h.sessions[0].onEvent(event);
  assert.ok(!h.progress.some((p) => p.text.includes('默认隐藏')));
  await h.send('/verbose  on');
  emit({ kind: 'assistant_text', text: '现在开始检查接口。' });
  emit({ kind: 'tool_result', text: '测试结果：全部通过' });
  emit({ kind: 'tool_use', toolName: 'Bash', input: { command: 'npm test' } });
  emit({ kind: 'thinking', text: '不能显示的内部内容' });
  await h.send('/status');
  assert.match(h.sent.at(-1).text, /详细进度：on/);
  await h.send('/verbose off', 'user:b');
  emit({ kind: 'assistant_text', text: '另一个聊天不影响本聊天。' });
  await h.send('/verbose off');
  emit({ kind: 'assistant_text', text: '关闭后隐藏' });
  assert.ok(h.progress.some((p) => p.text.includes('现在开始检查')));
  assert.equal(h.progress.find((p) => p.text.includes('现在开始检查')).options.collapsed, true);
  assert.equal(h.progress.find((p) => p.text.includes('测试结果：全部通过')).options.collapsed, true);
  assert.ok(h.progress.some((p) => p.text.includes('Bash: npm test')));
  assert.ok(h.progress.some((p) => p.text.includes('另一个聊天不影响')));
  assert.ok(!h.progress.some((p) => /内部内容|关闭后隐藏/.test(p.text)));
  gate.resolve();
  await h.bot.drainPromise;
});

test('verbose 立即执行时不发额外保存回执，最终结果仍正常返回', async (t) => {
  const h = harness(t);
  await h.send('/verbose on');
  h.sent.length = 0;
  await h.send('/new 检查任务');
  await h.bot.drainPromise;
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /已处理/);
  assert.doesNotMatch(h.sent[0].text, /需求已保存/);
});

test('verbose 设置兼容旧库升级并在重启后保留', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-verbose-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tickets.sqlite');
  let store = new TicketStore(path);
  store.db.exec('DROP TABLE chat_settings');
  store.close();
  store = new TicketStore(path);
  assert.equal(store.verbose('user:a'), false);
  store.setVerbose('user:a', true);
  store.close();
  store = new TicketStore(path);
  assert.equal(store.verbose('user:a'), true);
  assert.equal(store.verbose('user:b'), false);
  store.close();
});

test('工单各自保存上下文，切换与内存回收后仍恢复原会话', async (t) => {
  const h = harness(t);
  await h.send('/new 修复登录');
  await h.bot.drainPromise;
  const firstSession = h.store.get(1).session_id;
  await h.send('/new 订单缓存');
  await h.bot.drainPromise;
  assert.notEqual(h.store.get(2).session_id, firstSession);
  h.bot.evictIdle();
  assert.equal(h.bot.sessions.size, 0);
  await h.send('/switch 1');
  await h.send('只修改后端');
  await h.bot.drainPromise;
  assert.equal(h.calls[2].session.sessionId, firstSession);
  assert.equal(h.store.get(1).status, 'review');
  assert.equal(h.store.history(1).filter((m) => m.role === 'user').length, 2);
  assert.equal(h.store.history(2).filter((m) => m.role === 'user').length, 1);
});

test('执行中新增工单和补充需求全部串行，消息归属提交时的工单', async (t) => {
  const gate = deferred();
  let count = 0;
  const h = harness(t, async () => { if (++count === 1) await gate.promise; return '完成'; });
  t.after(() => gate.resolve());
  await h.send('/new A');
  await h.send('/new B');
  await h.send('B 的补充');
  await h.send('/switch 1');
  await h.send('A 的补充');
  assert.equal(h.calls.length, 1);
  gate.resolve();
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 4);
  assert.match(h.calls[1].prompt, /B/);
  assert.equal(h.calls[2].prompt, 'B 的补充');
  assert.equal(h.calls[3].prompt, 'A 的补充');
  assert.equal(h.store.get(1).status, 'review');
  assert.equal(h.store.get(2).status, 'review');
});

test('工单按聊天隔离，其他聊天不能查看、切换、关闭或停止', async (t) => {
  const h = harness(t);
  await h.send('/new 私有需求');
  await h.bot.drainPromise;
  for (const command of ['switch', 'status', 'history', 'close', 'stop', 'resume', 'reset']) {
    await h.send(`/${command} 1`, 'user:b');
    assert.match(h.sent.at(-1).text, /不属于当前聊天/);
  }
  await h.send('/list', 'user:b');
  assert.doesNotMatch(h.sent.at(-1).text, /私有需求/);
  assert.equal(h.store.get(1).status, 'review');
});

test('审批绑定工单与随机编号，切换后裸 y、错号和跨聊天回复均不能批准', async (t) => {
  const entered = deferred();
  const h = harness(t, async (_prompt, session) => {
    if (!session.chatKey.endsWith('ticket:1')) return '完成';
    const result = session.canUseTool('Bash', { command: 'npm test' }, {});
    entered.resolve();
    const decision = await result;
    assert.equal(decision.behavior, 'allow');
    return '已执行';
  });
  await h.send('/new 测试审批');
  await entered.promise;
  const pending = h.bot.approvals.getPending('user:a');
  assert.match(pending.id, /^1-/);
  assert.equal(h.store.get(1).status, 'approval');
  await h.send('/new 另一个工单');
  for (const reply of ['y', 'y 1-old', `y ${pending.id} extra`]) {
    await h.send(reply);
    assert.ok(h.bot.approvals.hasPending('user:a'));
  }
  await h.send(`y ${pending.id}`, 'user:b');
  assert.ok(h.bot.approvals.hasPending('user:a'));
  await h.send(`y ${pending.id}`);
  await h.bot.drainPromise;
  assert.equal(h.store.get(1).status, 'review');
  assert.equal(h.store.get(2).status, 'review');
  const count = h.calls.length;
  await h.send(`y ${pending.id}`);
  assert.equal(h.calls.length, count);
  assert.match(h.sent.at(-1).text, /没有待审批/);
});

test('停止必须等旧运行退出才启动下一工单，关闭和重置不能越过活动任务', async (t) => {
  const gate = deferred();
  const h = harness(t, async (_prompt, session) => {
    if (session.chatKey.endsWith('ticket:1')) await gate.promise;
    return '完成';
  });
  t.after(() => gate.resolve());
  await h.send('/new A');
  await h.send('待取消的补充');
  await h.send('/close');
  assert.match(h.sent.at(-1).text, /尚有任务/);
  await h.send('/new B');
  await h.send('/stop');
  assert.equal(h.sessions[0].aborted, true);
  await h.send('/reset 1');
  assert.match(h.sent.at(-1).text, /等待执行退出/);
  assert.equal(h.calls.length, 1);
  gate.resolve();
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.get(1).status, 'stopped');
  await h.send('/close 1');
  assert.equal(h.store.get(1).status, 'closed');
  await h.send('/switch 1');
  await h.send('新的需求');
  await h.bot.drainPromise;
  assert.equal(h.store.current('user:a').id, 3);
});

test('/esc 打断本群正在审批的一轮，保留会话并按提交顺序继续排队消息', async (t) => {
  const group = 'group:g';
  const exit = deferred();
  let decision;
  const h = harness(t, async (prompt, session) => {
    if (prompt.endsWith('第一轮')) {
      decision = await session.canUseTool('Bash', { command: 'npm test' }, {});
      await exit.promise;
      return '迟到的结果';
    }
    return '完成';
  });
  try {
    await h.send('/new 第一轮', group);
    const approval = h.bot.approvals.getPending(group);
    await h.send('第二轮', group);
    await h.send('/new 另一个工单', group);
    await h.send('/esc', 'user:b');
    assert.match(h.sent.at(-1).text, /没有正在执行的工单/);
    assert.equal(h.store.current('user:b'), undefined);
    assert.equal(h.sessions[0].aborted, false);
    assert.equal(h.bot.approvals.getPending(group).id, approval.id);

    await h.send('@小助手\u2005/esc', group);
    assert.equal(h.sessions[0].aborted, true);
    assert.equal(decision.behavior, 'deny');
    assert.equal(h.bot.approvals.hasPending(group), false);
    assert.equal(h.store.current(group).id, 2);
    assert.deepEqual(h.store.pending(1).map((job) => job.state), ['queued']);
    await h.send('/esc', group);
    assert.match(h.sent.at(-1).text, /正在停止/);
    assert.equal(h.calls.length, 1);
  } finally { exit.resolve(); }
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[1].prompt, '第二轮');
  assert.equal(h.calls[1].session, h.calls[0].session);
  assert.match(h.calls[2].prompt, /另一个工单$/);
  assert.match(h.store.readResult(group, 1, 1), /中断/);
  assert.equal(h.store.readResult(group, 1, 2), '完成');
  assert.equal(h.store.get(1).status, 'review');
});

test('/esc 在答复投递期间保留已完成的结果，空闲时也不改变工单', async (t) => {
  const h = harness(t);
  const delivering = deferred();
  const delivered = deferred();
  h.bot.createProgress = () => ({
    push: async () => {},
    finish: async () => { delivering.resolve(); await delivered.promise; },
  });
  await h.send('/new 检查结果');
  await delivering.promise;
  try {
    await h.send('/esc');
    assert.match(h.sent.at(-1).text, /没有正在执行的工单/);
    assert.equal(h.sessions[0].aborted, false);
  } finally { delivered.resolve(); }
  await h.bot.drainPromise;
  await h.send('/esc');
  assert.equal(h.store.readResult('user:a', 1, 1), '已处理');
  assert.equal(h.store.get(1).status, 'review');
  assert.equal(h.calls.length, 1);
});

test('重启保留会话和消息，暂停未完成任务，只有 /resume 才恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tickets.sqlite');
  const before = new TicketStore(path);
  const ticket = before.create('user:a', 'a', '重启恢复', '/workspace');
  before.setSession(ticket.id, 'persisted-session');
  const first = before.enqueue(ticket.id, '原始需求');
  before.jobState(first, 'running');
  before.setStatus(ticket.id, 'approval');
  before.enqueue(ticket.id, '排队补充');
  before.close();
  const store = new TicketStore(path);
  const h = harness(t, undefined, store);
  assert.equal(store.current('user:a').id, ticket.id);
  assert.equal(store.get(ticket.id).status, 'stopped');
  assert.equal(store.nextJob(), undefined);
  await h.send('重启后的补充');
  assert.equal(h.calls.length, 0);
  await h.send('/resume');
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[0].session.sessionId, 'persisted-session');
  assert.match(h.calls[0].prompt, /先核查已完成/);
  assert.match(h.calls[0].prompt, /原始需求/);
  assert.match(h.calls[2].prompt, /重启后的补充/);
  assert.equal(store.get(ticket.id).status, 'review');
});

test('续发失败保留已完成的答复和执行状态，下一条工单可继续', async (t) => {
  const h = harness(t, async () => '已保存的完整结论');
  const createProgress = h.bot.createProgress;
  h.bot.createProgress = (frame, ticket, job) => {
    const stream = createProgress(frame, ticket, job);
    if (job.id === 1) stream.finish = async () => { throw new Error('续发未收到回执'); };
    return stream;
  };
  await h.send('/new A');
  await h.send('/new B');
  await h.bot.drainPromise;
  assert.equal(h.store.readResult('user:a', 1, 1), '已保存的完整结论');
  assert.equal(h.store.get(1).status, 'review');
  assert.equal(h.store.get(2).status, 'review');
  assert.equal(h.calls.length, 2);
});

test('失败不会标为待验收，同工单补充暂停，其他工单仍可继续', async (t) => {
  const gate = deferred();
  const h = harness(t, async (_prompt, session) => {
    if (session.chatKey.endsWith('ticket:1')) {
      await gate.promise;
      session.lastRunSucceeded = false;
      return '超过轮数上限';
    }
    return '完成';
  });
  t.after(() => gate.resolve());
  await h.send('/new A');
  await h.send('A 补充');
  await h.send('/new B');
  gate.resolve();
  await h.bot.drainPromise;
  assert.equal(h.store.get(1).status, 'failed');
  assert.equal(h.store.pending(1)[0].state, 'paused');
  assert.equal(h.store.get(2).status, 'review');
});

test('进程退出保存未完成任务为暂停，绝不启动下一工单', async (t) => {
  const gate = deferred();
  const h = harness(t, async () => { await gate.promise; return '停止后的迟到结果'; });
  t.after(() => gate.resolve());
  await h.send('/new A');
  await h.send('/new B');
  h.bot.shutdown();
  gate.resolve();
  await h.bot.drainPromise;
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get(1).status, 'stopped');
  assert.equal(h.store.pending(1)[0].state, 'paused');
  assert.equal(h.store.pending(2)[0].state, 'queued');
  assert.ok(h.store.get(1).session_id);
});

test('并发审批不取代已有请求，超时拒绝且旧编号不再生效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = deferred();
  let firstDecision;
  const h = harness(t, async (_prompt, session) => {
    const first = session.canUseTool('Bash', { command: 'npm test' }, {});
    const second = await session.canUseTool('Bash', { command: 'npm run build' }, {});
    assert.equal(second.behavior, 'deny');
    entered.resolve();
    firstDecision = await first;
    return '操作已拒绝';
  });
  await h.send('/new 审批超时');
  await entered.promise;
  const id = h.bot.approvals.getPending('user:a').id;
  t.mock.timers.tick(10000);
  await h.bot.drainPromise;
  assert.equal(firstDecision.behavior, 'deny');
  assert.equal(firstDecision.message, '审批超时');
  await h.send(`y ${id}`);
  assert.match(h.sent.at(-1).text, /没有待审批/);
});

test('队列刚结束时到达的新消息也会启动，不需要下一条消息唤醒', async (t) => {
  const h = harness(t);
  h.bot.kick(); // 空队列已经返回，但 finally 尚未执行。
  await h.send('/new 刚好到达');
  // kick 的 finally 可以接续一个新的 drainPromise。
  while (h.bot.draining) await h.bot.drainPromise;
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get(1).status, 'review');
});

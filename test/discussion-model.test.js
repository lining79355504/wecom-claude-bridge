import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discussionTurn } from '../src/discussion-model.js';

const speaker = { name: '林', role: '产品设计' };
const transcript = [{ name: '周', text: '建议先邀请十位用户试用。' }];
const turn = { speaker, topic: '如何测试新功能？', transcript, round: 2 };
const success = (result) => ({ type: 'result', subtype: 'success', result });

test('参与者和主持人各自用独立的无工具会话读取讨论记录', async () => {
  const calls = [];
  const invoke = async function* (request) {
    calls.push(request);
    yield success('  先访谈试用者。 ');
  };
  assert.equal(await discussionTurn(turn, invoke), '先访谈试用者。');
  await discussionTurn({ ...turn, speaker: null }, invoke);
  assert.notEqual(calls[0].options.abortController, calls[1].options.abortController);
  assert.match(calls[0].options.systemPrompt, /第二轮.*回应/);
  assert.match(calls[1].options.systemPrompt, /主持人.*共识.*分歧.*建议/);
  for (const [index, { options, prompt }] of calls.entries()) {
    assert.deepEqual(JSON.parse(prompt), index ? { topic: turn.topic, transcript } : turn);
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.skills, []);
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.extraArgs, { bare: null });
    assert.equal(options.settings.autoMemoryEnabled, false);
    assert.deepEqual(options.settings.claudeMdExcludes, ['**/*']);
    assert.equal(options.settings.disableAllHooks, true);
    assert.deepEqual(options.mcpServers, {});
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.permissionMode, 'dontAsk');
    assert.equal(options.persistSession, false);
    assert.equal(options.resume, undefined);
  }
});

test('成功且缺少 result 文本时只收集公开文本，异常和空结果报告失败', async () => {
  const invoke = (last) => async function* () {
    yield { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '不可展示' }, { type: 'text', text: '公开意见' }] } };
    if (last) yield last;
  };
  assert.equal(await discussionTurn(turn, invoke(success(''))), '公开意见');
  await assert.rejects(discussionTurn(turn, invoke()), /完成结果/);
  await assert.rejects(discussionTurn(turn, invoke({ type: 'result', subtype: 'error_during_execution', errors: ['调用失败'] })), /调用失败/);
  await assert.rejects(discussionTurn(turn, async function* () { yield success(' '); }), /未返回讨论发言/);
});

test('调用前或执行途中停止，终止 SDK 调用且清理会话', async () => {
  await assert.rejects(discussionTurn({ ...turn, signal: AbortSignal.abort() }, assert.fail), { name: 'AbortError' });
  const controller = new AbortController();
  let closed = false;
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const result = discussionTurn({ ...turn, signal: controller.signal }, ({ options }) => ({
    close() { closed = true; },
    async *[Symbol.asyncIterator]() {
      ready();
      await new Promise((resolve) => options.abortController.signal.addEventListener('abort', resolve, { once: true }));
      yield success('迟到的答案');
    },
  }));
  await started;
  controller.abort(new Error('用户已停止'));
  await assert.rejects(result, /用户已停止/);
  assert.equal(closed, true);
});

test('自定义网关沿用同一来源的凭据与模型，不传项目说明或其他环境变量', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'discussion-provider-'));
  const previousDir = process.env.CLAUDE_CONFIG_DIR, previousKey = process.env.ANTHROPIC_API_KEY;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousDir;
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.ANTHROPIC_API_KEY = 'different-provider';
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ model: 'sonnet',
    env: { ANTHROPIC_AUTH_TOKEN: 'saved-test-token', ANTHROPIC_BASE_URL: 'https://model.example',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deployment-alias', SECRET_FOR_ANOTHER_SERVICE: 'not-for-claude' },
    hooks: { SessionStart: 'invalid-hook-marker' },
  }));
  await discussionTurn(turn, async function* ({ options, prompt }) {
    assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, 'saved-test-token');
    assert.equal(options.env.ANTHROPIC_BASE_URL, 'https://model.example');
    assert.equal(options.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deployment-alias');
    assert.equal(options.env.SECRET_FOR_ANOTHER_SERVICE, undefined);
    assert.doesNotMatch(prompt + options.systemPrompt, /saved-test-token|different-provider|invalid-hook-marker/);
    yield success('完成');
  });
});

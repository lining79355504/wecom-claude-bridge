import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProgressStream, formatProgressEvent, progressPreview } from '../src/progress.js';

function harness(extra = {}) {
  const sent = [], fallback = [];
  const stream = new ProgressStream({ ticketId: 1, streamId: 'stream-1',
    reply: async (_id, content, finish) => { sent.push({ content, finish }); },
    fallback: async (text) => { fallback.push(text); }, ...extra,
  });
  return { stream, sent, fallback };
}

test('详细进度展示公开说明、工具文本结果和选定工具参数，隐藏 Webhook 密钥且按字节截断', () => {
  assert.equal(formatProgressEvent({ kind: 'assistant_text', text: '检查中' }, false), null);
  assert.equal(formatProgressEvent({ kind: 'thinking', text: 'private' }, false), null);
  assert.equal(formatProgressEvent({ kind: 'thinking', text: 'private' }, true), null);
  assert.equal(formatProgressEvent({ kind: 'tool_result', text: 'test passed' }, true), '工具结果：test passed');
  assert.equal(formatProgressEvent({ kind: 'assistant_text', text: '检查中' }, true), '说明：检查中');
  const line = formatProgressEvent({ kind: 'tool_use', toolName: 'Write', input: { file_path: 'out.txt', content: 'secret-content' } }, true);
  assert.equal(line, 'Write: out.txt');
  assert.doesNotMatch(progressPreview('调用 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-key', 600), /secret-key/);
  const long = progressPreview('中文🙂'.repeat(500), 600);
  assert.ok(Buffer.byteLength(long) <= 600);
  assert.ok(long.endsWith('…'));
  assert.doesNotMatch(long, /�/);
});

test('节流窗口内的说明自动补发，无需等待下一次工具调用', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  await h.stream.push('开始处理');
  await h.stream.push('正在检查耗时操作');
  assert.equal(h.sent.length, 1);
  t.mock.timers.tick(2000);
  await h.stream.pending;
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].content, /正在检查耗时操作/);
  await h.stream.finish('完成');
  t.mock.timers.tick(10000);
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2].finish, true);
});

test('完成时取消节流刷新，进度发送串行且最终消息最后到达', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const h = harness({ reply: async (_id, content, finish) => {
    if (!finish) await gate;
    sent.push({ content, finish });
  } });
  const first = h.stream.push('开始');
  await Promise.resolve();
  await h.stream.push('等待中的更新');
  const finish = h.stream.finish('最终结果');
  release();
  await Promise.all([first, finish]);
  t.mock.timers.tick(5000);
  await h.stream.push('迟到事件');
  assert.deepEqual(sent.map((item) => item.finish), [false, true]);
  assert.match(sent.at(-1).content, /最终结果$/);
});

test('进度缓冲有界，结束发送失败时使用主动推送', async () => {
  const h = harness({ reply: async () => { throw new Error('offline'); } });
  for (let i = 0; i < 100; i++) await h.stream.push('长说明'.repeat(300));
  assert.ok(h.stream.lines.length <= 8);
  assert.ok(Buffer.byteLength(h.stream.lines.join('\n\n')) <= 3000);
  await h.stream.finish('最终结果');
  assert.deepEqual(h.fallback, ['最终结果']);
  await h.stream.finish('重复结果');
  assert.equal(h.fallback.length, 1);
});

test('长答复直接在正文显示，执行过程单独收起', async () => {
  const h = harness();
  const answer = '折叠中文🙂'.repeat(70) + '末尾标识';
  await h.stream.push('开始');
  await h.stream.push('说明：' + answer, { collapsed: true });
  await h.stream.finish(answer, '**待验收**');
  assert.match(h.sent[0].content, /^<think>开始$/);
  const [panel, preview] = h.sent.at(-1).content.split('</think>');
  assert.equal(panel, '<think>开始');
  assert.equal(preview, '\n\n**待验收**\n\n' + answer);
});

test('多行答案完整显示在正文，正文和进度中的标签作为普通文字', async () => {
  const h = harness();
  const answer = '开头</think>\n二\n三\n四\n五\n六\n七<think>';
  await h.stream.push('工具信息 <THINK>', { collapsed: true });
  await h.stream.finish(answer);
  const text = h.sent.at(-1).content;
  assert.equal(text.match(/<think>/ig).length, 1);
  assert.equal(text.match(/<\/think>/ig).length, 1);
  assert.match(text, /工具信息 &lt;THINK&gt;/);
  assert.equal(text.split('</think>')[1], '\n\n开头&lt;/think&gt;\n二\n三\n四\n五\n六\n七&lt;think&gt;');
  const short = harness();
  await short.stream.push('处理请求');
  await short.stream.finish('短答案', '状态');
  assert.match(short.sent.at(-1).content, /<\/think>\n\n状态\n\n短答案$/);
});

test('超长答复按 UTF-8 字节在正文和续文中无损拼接，流式不可用则主动发送全文', async () => {
  const answer = '📋正文\r\n' + '```js\nlet photo = "中🙂";\n```\n'.repeat(1100) + '结束👩‍💻';
  const body = '工单 #1\n\n' + answer;
  for (const offline of [false, true]) {
    let final;
    const h = harness({ jobId: 7, reply: async (_id, content, finish) => {
      if (finish) {
        final = content;
        if (offline) throw new Error('offline');
      }
    } });
    await h.stream.push('检查代码');
    await h.stream.finish(answer, '工单 #1');
    const [panel, first] = final.split('</think>\n\n');
    assert.equal(panel, '<think>检查代码');
    assert.ok(Buffer.byteLength(final) <= 20480);
    assert.ok(h.fallback.length > 1);
    assert.ok(h.fallback.every((part) => Buffer.byteLength(part) <= 3800 && part.isWellFormed()));
    assert.equal((offline ? '' : first) + h.fallback.join(''), body);
  }
});

test('平台拒绝某一段后向调用方报告失败，重复结束不会重发已送达的内容', async () => {
  let attempts = 0;
  const h = harness({ fallback: async () => {
    if (++attempts === 2) throw new Error('平台限流');
  } });
  const answer = '测试'.repeat(6000);
  await assert.rejects(h.stream.finish(answer), /平台限流/);
  await h.stream.finish(answer);
  assert.equal(attempts, 2);
  assert.equal(h.sent.length, 1);
});

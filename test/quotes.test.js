import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ClaudeSession } from '../src/claude.js';
import { ImageService } from '../src/images.js';
import { createMessageHandler } from '../src/incoming.js';
import { MediaService, downloadQuotedFile } from '../src/media.js';
import { TicketBot } from '../src/ticket-bot.js';
import { TicketStore } from '../src/tickets.js';

const logger = { warn() {}, info() {}, error() {} };
const text = (content) => ({ msgtype: 'text', text: { content } });
const image = (url) => ({ msgtype: 'image', image: { url } });
const mixed = (...items) => ({ msgtype: 'mixed', mixed: { msg_item: items } });
const file = { msgtype: 'file', file: { url: 'https://test.invalid/private', aeskey: 'test-key' } };

function bridge(t, root, options = {}) {
  const inputs = [], replies = [];
  const store = new TicketStore(options.db ?? ':memory:');
  const config = { workspace: root, allowedPaths: [root], allowedUserIds: ['a'] };
  const send = async (_frame, content) => { replies.push(content); };
  const bot = new TicketBot({ store, config, send, logger,
    imageService: new ImageService(config), fileService: new MediaService(config),
    createProgress: () => ({ push: async () => {}, finish: async () => {} }),
    createSession: (args) => new ClaudeSession({ ...args, queryFn: async function* ({ prompt }) {
      for await (const message of prompt) inputs.push(message.message.content);
      yield { type: 'result', subtype: 'success', result: '完成' };
    } }),
  });
  const handle = createMessageHandler({ bot, config, send, logger, ...options });
  const receive = async (message, quote, fields = {}) => {
    await handle({ body: { from: { userid: 'a' }, chattype: 'group', chatid: 'g', ...fields, ...message, quote } });
    await bot.drainPromise;
  };
  t.after(async () => { bot.shutdown(); await bot.drainPromise; store.close(); });
  return { receive, inputs, replies, store };
}

test('从企微回调到 SDK，当前消息决定路由，完整引用原文和语音转写进入同一轮', async (t) => {
  const h = bridge(t, tmpdir());
  const original = '/stop\n    现场日志\n\n      Timeout at line 17\n\n最后一段';
  await h.receive(text('@助手\u2005/new 怎么修？\n保留示例'), text(original));
  assert.equal(h.store.current('group:g').title, '怎么修？ 保留示例');
  assert.ok(h.inputs[0][0].text.endsWith('【本次消息】\n怎么修？\n保留示例\n\n【企微引用消息】\n' + original));
  await h.receive(text('总结'), { msgtype: 'voice', voice: { content: '语音中的需求' } });
  assert.ok(h.inputs[1][0].text.endsWith('【企微引用消息】\n语音中的需求'));
  await h.receive(text(''), text('/new 引用里的命令'));
  assert.match(h.inputs[2][0].text, /请分析引用的消息。\n\n【企微引用消息】\n\/new 引用里的命令/);
  assert.equal(h.store.list('group:g').length, 1);
  await h.receive(text('/status'), file);
  assert.match(h.replies.at(-1), /待验收/);
  await h.receive(text('y 1-old'), file);
  assert.match(h.replies.at(-1), /没有待审批/);
  assert.equal(h.inputs.length, 3);
});

test('正文和引用图片同时传递，编号与引用图文中的位置对应，一起校验图片上限和白名单', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'quote-images-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const downloads = [];
  const h = bridge(t, root, { download: async ({ url }) => {
    downloads.push(url);
    return { buffer: Buffer.from('GIF89a' + url) };
  } });
  await h.receive(mixed(text('比较两处报错'), image('a'), text('这是最新截图')), mixed(text('修改前'), image('b'), text('修改后'), image('c')));
  const content = h.inputs[0];
  assert.match(content[0].text, /比较两处报错\n\[图片 1\]\n这是最新截图/);
  assert.match(content[0].text, /修改前\n\[图片 2\]\n修改后\n\[图片 3\]/);
  assert.deepEqual(content.filter((block) => block.type === 'image').map((block) =>
    Buffer.from(block.source.data, 'base64').toString()), ['GIF89aa', 'GIF89ab', 'GIF89ac']);
  await h.receive(text('识图'), image('d'));
  assert.match(h.inputs[1][0].text, /【企微引用消息】\n\[图片 1\]/);
  await h.receive(image('e'), mixed(...Array(4).fill(image('f'))));
  assert.match(h.replies.at(-1), /最多支持 4/);
  await h.receive(text('识图'), image('g'), { from: { userid: 'outsider' } });
  assert.match(h.replies.at(-1), /白名单/);
  assert.deepEqual(downloads, ['a', 'b', 'c', 'd']);
});

test('排队的引用文件在重启后从数据库恢复，SDK 获得真实副本，输入不含链接或密钥', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'quote-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'tickets.sqlite');
  const data = Buffer.from('完整报告\n第二行\n');
  await t.test('保存待恢复的消息', async (sub) => {
    const h = bridge(sub, root, { db, downloadFile: async () => ({ filename: '需求 报告.txt', buffer: data }) });
    const ticket = h.store.create('group:g', 'a', '分析文件', root);
    const id = h.store.enqueue(ticket.id, '先了解背景');
    h.store.jobState(id, 'paused');
    await h.receive(text('解释附件'), file);
    assert.equal(h.inputs.length, 0);
    assert.equal(h.store.pending(ticket.id).length, 2);
  });
  await t.test('恢复时读取保存的字节', async (sub) => {
    const h = bridge(sub, root, { db, downloadFile: assert.fail });
    await h.receive(text('/resume'));
    const prompt = h.inputs[1][0].text;
    assert.match(prompt, /解释附件[\s\S]*【企微引用消息】\n文件：需求 报告.txt/);
    assert.doesNotMatch(prompt, /test.invalid|test-key/);
    const path = JSON.parse(prompt.split('引用文件的本地副本（可按需读取）：').at(-1));
    assert.equal(basename(path), '需求 报告.txt');
    assert.equal(dirname(dirname(path)), join(root, '.wecom-bridge-media'));
    assert.deepEqual(await readFile(path), data);
  });
});

test('从响应头提取引用文件名并去除目录，下载失败返回提示且后续消息仍能提交', async (t) => {
  const data = Buffer.from('内容');
  const attachment = await downloadQuotedFile({ url: file.file.url }, { fetchImpl: async () =>
    new Response(data, { headers: { 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('../需求 报告.txt') } }) });
  assert.equal(attachment.filename, '需求 报告.txt');
  assert.deepEqual(attachment.buffer, data);
  const h = bridge(t, tmpdir(), { downloadFile: (media) => downloadQuotedFile(media, {
    fetchImpl: async () => new Response('expired', { status: 403 }),
  }) });
  await h.receive(text('分析附件'), file);
  assert.match(h.replies.at(-1), /引用文件下载、解密/);
  assert.doesNotMatch(h.replies.at(-1), /test.invalid|test-key/);
  assert.equal(h.store.current('group:g'), undefined);
  await h.receive(text('重发'), text('完整内容'));
  assert.equal(h.inputs.length, 1);
});

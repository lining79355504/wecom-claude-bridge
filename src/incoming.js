import { downloadImage, MAX_IMAGES } from './images.js';
import { downloadQuotedFile } from './media.js';

const approvalReply = /^(?:y|yes|n|no|同意|拒绝)(?:\s|$)/i;
const groupCommands = new Map([
  ['定义角色', '/agent set'], ['查看角色', '/agent list'], ['移除角色', '/agent remove'],
  ['开始讨论', '/discuss'], ['停止讨论', '/discuss stop'],
]);

// 有的群回调在命令前保留了用户从成员列表插入的 @机器人。
function groupCommand(text) {
  const withoutMention = text.replace(/^@(?:[^@\n\u2005]+\u2005|[^\s@]+\s+)/u, '').trimStart();
  if (withoutMention.startsWith('/')) return withoutMention;
  const word = withoutMention.split(/\s+/, 1)[0];
  const command = groupCommands.get(word);
  return command ? command + withoutMention.slice(word.length) : text;
}

// 命令和审批只看用户本次输入的正文。
export function routeMessage(chatKey, text, imageCount) {
  if (chatKey.startsWith('group:')) text = groupCommand(text);
  if (/^\/new(?:\s|$)/.test(text)) return { kind: 'new', text: text.slice(4).trim() };
  if (text.startsWith('/')) return { kind: 'command', text };
  if (!imageCount && approvalReply.test(text)) return { kind: 'approval', text };
  return { kind: 'message', text };
}

export function parseMessage(body = {}, firstImage = 0) {
  if (body.msgtype === 'image') return { text: firstImage ? `[图片 ${firstImage}]` : '', images: [body.image] };
  if (body.msgtype === 'mixed') {
    const items = body.mixed?.msg_item;
    if (!Array.isArray(items)) throw new Error('图文消息格式无效，请重新发送。');
    const lines = [], images = [];
    for (const item of items) {
      if (item.msgtype === 'text') lines.push(item.text?.content ?? '');
      else if (item.msgtype === 'image') {
        if (firstImage) lines.push(`[图片 ${firstImage + images.length}]`);
        images.push(item.image);
      }
    }
    const text = lines.join('\n');
    return { text: firstImage ? text : text.trim(), images };
  }
  if (body.msgtype === 'voice') {
    const text = (body.voice?.content ?? body.voice?.text ?? '').trim();
    if (!text) throw new Error('语音转写结果为空，请发送文字或图片。');
    return { text, images: [] };
  }
  const text = body.text?.content ?? '';
  return { text: firstImage ? text : text.trim(), images: [] };
}

/** 先鉴权再下载；同聊天按接收顺序提交，慢图片不会被后续文字或切换命令越过。 */
export function createMessageHandler({ config, bot, send, logger, download = downloadImage, downloadFile = downloadQuotedFile }) {
  const queues = new Map();
  return function handle(frame) {
    const body = frame.body ?? {};
    const userId = body.from?.userid;
    if (!config.allowedUserIds.includes(userId)) {
      logger.warn(`拒绝非白名单用户: ${userId}`);
      return send(frame, '⛔ 你不在这个机器人的白名单里，无法使用。');
    }
    if (body.chattype === 'group' && !body.chatid?.trim()) {
      logger.warn('忽略缺少群聊 ID 的企微消息');
      return Promise.resolve();
    }
    const chatKey = body.chattype === 'group' ? `group:${body.chatid}` : `user:${userId}`;
    // 下载立即开始，不等待聊天队列（短效 URL 五分钟后过期）。
    const prepared = (async () => {
      const message = parseMessage(body);
      const route = routeMessage(chatKey, message.text, message.images.length);
      const quoted = (route.kind === 'message' || route.kind === 'new') && body.quote;
      let quote = '', file;
      if (quoted) {
        if (quoted.msgtype === 'file') {
          if (!quoted.file?.url) throw new Error('引用文件缺少下载地址，请重新发送。');
          file = quoted.file;
        } else {
          const content = parseMessage(quoted, message.images.length + 1);
          if (!content.text.trim()) throw new Error('无法读取引用内容，请重新引用或发送原消息。');
          quote = content.text;
          message.images.push(...content.images);
        }
      }
      if (message.images.length > MAX_IMAGES) throw new Error(`每条消息最多支持 ${MAX_IMAGES} 张图片（含引用）。`);
      const [images, quotedFile] = await Promise.all([
        Promise.all(message.images.map((image) => download(image))),
        file ? downloadFile(file) : undefined,
      ]);
      if (quotedFile) quote = `文件：${quotedFile.filename}`;
      // 图文正文中的图片编号与随后附给 Claude 的多模态块一致。
      const mixedText = quoted && body.msgtype === 'mixed' ? parseMessage(body, 1).text : undefined;
      return { text: message.text, route, images, quote, quotedFile, mixedText };
    })().then((value) => ({ value }), (error) => ({ error }));
    const task = (queues.get(chatKey) ?? Promise.resolve()).then(async () => {
      const { value, error } = await prepared;
      if (error) throw error;
      if (value.text || value.images.length || value.quote) await bot.handle({ chatKey, userId, frame, ...value });
    }).catch(async (error) => {
      // 不输出原始消息帧、下载链接和密钥。
      logger.warn('处理输入消息失败');
      await send(frame, `❌ ${error.message}`);
    });
    // 即使传输层报错，也不阻断本聊天后面的消息。
    const safe = task.catch(() => {});
    queues.set(chatKey, safe);
    safe.finally(() => { if (queues.get(chatKey) === safe) queues.delete(chatKey); });
    return task;
  };
}

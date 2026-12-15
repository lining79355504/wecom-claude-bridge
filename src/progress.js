import { redactSecrets, splitMarkdown } from './schedule-delivery.js';

/** 截断后仍为有效 UTF-8，防止中文进度超出企微消息限制。 */
export function progressPreview(value, limit) {
  const text = redactSecrets(String(value));
  if (Buffer.byteLength(text) <= limit) return text;
  let result = '', size = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > limit - 3) break;
    result += char;
    size += bytes;
  }
  return result + '…';
}

/** 仅展示公开文本、工具调用和工具文本结果，不透传内部思维链。 */
export function formatProgressEvent(event, verbose) {
  if (event.kind === 'assistant_text' && verbose && event.text?.trim()) {
    return progressPreview(`说明：${event.text.trim()}`, 256 * 1024);
  }
  if (event.kind === 'tool_result' && verbose && event.text?.trim()) {
    return progressPreview(`${event.isError ? '工具错误' : '工具结果'}：${event.text}`, 256 * 1024);
  }
  if (event.kind === 'tool_use') {
    const input = event.input;
    const detail = input?.command ?? input?.file_path ?? input?.path ?? '';
    return progressPreview(`${event.toolName}: ${String(detail)}`, verbose ? 256 * 1024 : 180);
  }
  return null;
}

const STREAM_BYTES = 20480;
const openPanel = '<think>';
const closePanel = '</think>';

// 流式协议把 think 标签当指令解析，模型公开输出中的示例必须作为普通文字处理。
function escapePanelTags(text) {
  return text.replace(/<\s*\/?\s*think\b[^<>]*>/gi, (tag) =>
    '&lt;' + tag.slice(1, -1) + '&gt;');
}

/** 串行更新同一条流式消息，节流期间的新进度在计时结束后补发。 */
export class ProgressStream {
  constructor({ ticketId, jobId, streamId, reply, fallback, details, intervalMs = 2000, now = Date.now }) {
    Object.assign(this, { ticketId, jobId, streamId, reply, fallback, details, intervalMs, now });
    this.lines = [];
    this.savedProcess = false;
    this.clippedProcess = false;
    this.closed = false;
    this.started = false;
    this.lastSentAt = 0;
    this.timer = null;
    this.pending = Promise.resolve();
  }

  async push(line, { collapsed = false } = {}) {
    if (this.closed) return;
    if (line) {
      if (collapsed && this.details) {
        this.details.push(line);
        this.savedProcess = true;
      }
      const preview = progressPreview(line, collapsed ? 1200 : 600);
      if (collapsed && preview !== line) this.clippedProcess = true;
      this.lines.push(preview);
    }
    while (this.lines.length > 8 || Buffer.byteLength(this.lines.join('\n\n')) > 3000) {
      this.lines.shift();
      if (this.savedProcess) this.clippedProcess = true;
    }
    const delay = this.started ? this.intervalMs - (this.now() - this.lastSentAt) : 0;
    if (delay > 0) {
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!this.closed) this.flush();
        }, delay);
        this.timer.unref?.();
      }
      return;
    }
    return this.flush();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.started = true;
    this.lastSentAt = this.now();
    // 真正发送时取最新内容；已完成时跳过尚未发送的中间进度。
    this.pending = this.pending.then(async () => {
      if (!this.closed) await this.send(openPanel + escapePanelTags(this.lines.join('\n\n')), false);
    });
    return this.pending;
  }

  async finish(answer, heading = '') {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    await this.pending;

    const text = escapePanelTags(redactSecrets(answer));
    const body = heading ? `${heading}\n\n${text}` : text;
    const answerPreview = progressPreview(`说明：${answer.trim()}`, 1200);
    const progress = this.lines.filter((line) => line !== answerPreview);
    if (this.clippedProcess && this.savedProcess) {
      progress.push(`过程记录：/result ${this.ticketId} ${this.jobId} process`);
    }
    const panel = progress.length ? openPanel + escapePanelTags(progress.join('\n\n')) + closePanel + '\n\n' : '';
    const room = STREAM_BYTES - Buffer.byteLength(panel);
    const first = Buffer.byteLength(body) <= room ? body : splitMarkdown(body, room)[0];
    const delivered = await this.send(panel + first, true);
    const remaining = delivered ? body.slice(first.length) : body;
    if (remaining) {
      for (const chunk of splitMarkdown(remaining)) await this.fallback(chunk);
    }
  }

  async send(content, finish) {
    try {
      await this.reply(this.streamId, content, finish);
      return true;
    } catch { return false; }
  }
}

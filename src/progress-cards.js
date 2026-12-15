import { randomUUID } from 'node:crypto';
import { progressPreview } from './progress.js';
import { splitMarkdown } from './schedule-delivery.js';

export const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const TRUNCATED = '（本轮过程已达 256 KiB 上限，后续过程不再保存。）';

/** 保存每轮详细过程，同时处理历史模板卡片的点击回调。 */
export class ProgressCards {
  constructor({ store, client, config, logger }) {
    Object.assign(this, { store, client, config, logger });
    store.db.exec(`CREATE TABLE IF NOT EXISTS progress_cards (
      id TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
      job_id INTEGER NOT NULL REFERENCES jobs(id),
      lines TEXT NOT NULL DEFAULT '[]'
    )`);
  }

  get(id) {
    const row = this.store.db.prepare(`SELECT p.*, t.chat_key, j.state FROM progress_cards p
      JOIN tickets t ON t.id = p.ticket_id JOIN jobs j ON j.id = p.job_id WHERE p.id = ?`).get(id);
    return row ? { ...row, lines: JSON.parse(row.lines) } : null;
  }

  render(row, expanded = false, requestedPage = 0, section = row.answer ? 'answer' : 'process') {
    const showingAnswer = section === 'answer';
    const label = showingAnswer ? '完整回复' : '执行过程';
    const button = (text, action) => ({ text, key: `progress:${row.id}:${action}` });
    const card = {
      card_type: 'button_interaction', task_id: row.id,
      main_title: { title: `工单 #${row.ticket_id} · ${expanded ? label : '详情'}` },
      button_list: [button('▸', 'expand')],
    };
    if (!expanded) return card;

    const running = ['queued', 'running'].includes(row.state);
    const empty = running ? '正在处理，稍后刷新查看。' : '本轮没有详细过程，结果见聊天正文。';
    const pages = splitMarkdown(showingAnswer ? row.answer : row.lines.join('\n\n') || empty, 900);
    const page = Math.max(0, Math.min(requestedPage, pages.length - 1));
    const pageAction = showingAnswer ? 'answer' : 'page';
    card.sub_title_text = `${running ? '执行中' : '本轮已结束或暂停'} · 第 ${page + 1}/${pages.length} 页`;
    card.quote_area = { type: 0, title: showingAnswer ? '完整回复' : '过程记录', quote_text: pages[page] };
    card.button_list = [];
    if (page > 0) card.button_list.push(button('上一页', `${pageAction}-${page - 1}`));
    if (page + 1 < pages.length) card.button_list.push(button('下一页', `${pageAction}-${page + 1}`));
    if (showingAnswer && row.lines.length) card.button_list.push(button('执行过程', 'page-0'));
    if (!showingAnswer) {
      card.button_list.push(button('刷新', `page-${page}`), button('最新', 'latest'));
      if (row.answer) card.button_list.push(button('完整回复', 'answer-0'));
    }
    card.button_list.push(button('▾', 'collapse'));
    return card;
  }

  forRun(ticket, job) {
    let id = null;
    return {
      push: (line) => {
        if (!id) {
          id = `progress-${randomUUID()}`;
          this.store.db.prepare('INSERT INTO progress_cards (id, ticket_id, job_id) VALUES (?, ?, ?)')
            .run(id, ticket.id, job.id);
        }
        const row = this.get(id);
        if (row.lines.at(-1) === TRUNCATED) return;
        const used = Buffer.byteLength(row.lines.join('\n\n'));
        const remaining = MAX_TRANSCRIPT_BYTES - used - Buffer.byteLength(TRUNCATED) - 4;
        const text = progressPreview(line, MAX_TRANSCRIPT_BYTES);
        if (Buffer.byteLength(text) <= remaining) row.lines.push(text);
        else {
          if (remaining > 3) row.lines.push(progressPreview(text, remaining));
          row.lines.push(TRUNCATED);
        }
        this.store.db.prepare('UPDATE progress_cards SET lines = ? WHERE id = ?').run(JSON.stringify(row.lines), id);
      },
    };
  }

  async handle(frame) {
    const body = frame.body ?? {}, event = body.event ?? {};
    // 同时兼容实际嵌套回调和 SDK 声明的顶层格式。
    const data = event.template_card_event ?? event;
    const match = /^progress:(progress-[a-f0-9-]{36}):(expand|collapse|latest|(?:answer|page)-\d{1,6})$/.exec(data.event_key ?? '');
    if (!match) return false;
    const userId = body.from?.userid;
    if (!this.config.allowedUserIds.includes(userId) || data.task_id !== match[1]) return false;
    const row = this.get(match[1]);
    const chatKey = body.chattype === 'group' ? `group:${body.chatid}` : `user:${userId}`;
    if (!row || row.chat_key !== chatKey) return false;
    const action = match[2];
    const [kind, index] = action.split('-');
    if (kind === 'answer' && !row.answer) return false;
    const section = (kind === 'page' || kind === 'latest') ? 'process' : undefined;
    const page = action === 'latest' ? Infinity : Number(index ?? 0);
    try {
      await this.client.updateTemplateCard(frame, this.render(row, action !== 'collapse', page, section), [userId]);
    } catch {
      this.logger.warn('更新过程卡片失败，请重新点击');
    }
    return true;
  }
}

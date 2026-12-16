import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const STATUS = {
  open: '待处理', queued: '排队中', running: '执行中', approval: '待审批',
  review: '待验收', stopped: '已中止', failed: '执行失败', closed: '已关闭',
};

/** 单个桥接进程使用的持久化工单库。队列不保存过期的企微请求帧。 */
export class TicketStore {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL, title TEXT NOT NULL, workspace TEXT NOT NULL,
        created_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        session_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tickets_chat ON tickets(chat_key, id);
      CREATE TABLE IF NOT EXISTS selections (
        chat_key TEXT PRIMARY KEY, ticket_id INTEGER REFERENCES tickets(id)
      );
      CREATE TABLE IF NOT EXISTS chat_settings (
        chat_key TEXT PRIMARY KEY, verbose INTEGER NOT NULL DEFAULT 0 CHECK (verbose IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS group_agents (
        id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
        UNIQUE(chat_key, name)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_ticket ON messages(ticket_id, id);
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        message_id INTEGER NOT NULL REFERENCES messages(id), state TEXT NOT NULL DEFAULT 'queued',
        recovered INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS message_images (
        message_id INTEGER NOT NULL REFERENCES messages(id),
        position INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (message_id, position)
      );
      CREATE TABLE IF NOT EXISTS job_results (
        job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
        message_id INTEGER NOT NULL REFERENCES messages(id)
      );
      CREATE TABLE IF NOT EXISTS message_quote_files (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id), filename TEXT NOT NULL, data BLOB NOT NULL
      );
    `);
    // 不自动重放重启前的操作。用户 /resume 后才恢复，旧审批一律失效。
    this.transaction(() => {
      this.db.exec("UPDATE jobs SET state = 'paused', recovered = 1 WHERE state IN ('queued', 'running')");
      this.db.prepare("UPDATE tickets SET status = 'stopped', updated_at = ? WHERE status IN ('running', 'approval', 'queued')")
        .run(Date.now());
    });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  create(chatKey, userId, title, workspace) {
    return this.transaction(() => {
      const now = Date.now();
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO tickets
        (chat_key, created_by, title, workspace, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(chatKey, userId, title.replace(/\s+/g, ' ').slice(0, 80), workspace, now, now);
      return this.select(chatKey, Number(lastInsertRowid));
    });
  }

  get(id) { return this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id); }

  require(chatKey, id) {
    const ticket = this.get(id);
    if (!ticket || ticket.chat_key !== chatKey) throw new Error('工单不存在或不属于当前聊天。');
    return ticket;
  }

  current(chatKey) {
    return this.db.prepare(`SELECT t.* FROM selections s JOIN tickets t ON t.id = s.ticket_id
      WHERE s.chat_key = ? AND t.chat_key = ?`).get(chatKey, chatKey);
  }

  groupAgents(chatKey) {
    return this.db.prepare('SELECT name, role FROM group_agents WHERE chat_key = ? ORDER BY id').all(chatKey);
  }

  setGroupAgent(chatKey, name, role) {
    this.db.prepare(`INSERT INTO group_agents (chat_key, name, role) VALUES (?, ?, ?)
      ON CONFLICT(chat_key, name) DO UPDATE SET role = excluded.role`).run(chatKey, name, role);
  }

  removeGroupAgent(chatKey, name) {
    return this.db.prepare('DELETE FROM group_agents WHERE chat_key = ? AND name = ?').run(chatKey, name).changes > 0;
  }

  verbose(chatKey) {
    return this.db.prepare('SELECT verbose FROM chat_settings WHERE chat_key = ?').get(chatKey)?.verbose === 1;
  }

  setVerbose(chatKey, enabled) {
    this.db.prepare(`INSERT INTO chat_settings (chat_key, verbose) VALUES (?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET verbose = excluded.verbose`).run(chatKey, enabled ? 1 : 0);
  }

  select(chatKey, id) {
    const ticket = this.require(chatKey, id);
    this.db.prepare(`INSERT INTO selections (chat_key, ticket_id) VALUES (?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET ticket_id = excluded.ticket_id`).run(chatKey, id);
    return ticket;
  }

  list(chatKey) {
    return this.db.prepare('SELECT * FROM tickets WHERE chat_key = ? ORDER BY id DESC LIMIT 20').all(chatKey);
  }

  setStatus(id, status) {
    if (!STATUS[status]) throw new Error(`未知工单状态: ${status}`);
    this.db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
  }

  setSession(id, sessionId) {
    this.db.prepare('UPDATE tickets SET session_id = ?, updated_at = ? WHERE id = ?').run(sessionId, Date.now(), id);
  }

  addMessage(id, role, content) {
    return Number(this.db.prepare('INSERT INTO messages (ticket_id, role, content, created_at) VALUES (?, ?, ?, ?)')
      .run(id, role, content, Date.now()).lastInsertRowid);
  }

  saveResult(job, role, content) {
    this.transaction(() => this.recordResult(job, role, content));
  }

  recordResult(job, role, content) {
    const messageId = this.addMessage(job.ticket_id, role, content);
    this.db.prepare('INSERT OR REPLACE INTO job_results (job_id, message_id) VALUES (?, ?)').run(job.id, messageId);
  }

  interruptJob(job, reason) {
    return this.transaction(() => {
      const updated = this.db.prepare("UPDATE jobs SET state = 'cancelled' WHERE id = ? AND state = 'running'").run(job.id);
      if (!updated.changes) return false;
      this.recordResult(job, 'system', reason);
      this.setStatus(job.ticket_id, this.pending(job.ticket_id).length ? 'queued' : 'stopped');
      return true;
    });
  }

  readResult(chatKey, ticketId, jobId, section = 'answer') {
    this.require(chatKey, ticketId);
    const job = this.db.prepare('SELECT id FROM jobs WHERE id = ? AND ticket_id = ?').get(jobId, ticketId);
    if (!job) throw new Error('该工单没有这次执行记录。');
    if (section === 'process') {
      const columns = this.db.prepare('PRAGMA table_info(progress_cards)').all();
      if (!columns.some((col) => col.name === 'lines')) return '';
      const runs = this.db.prepare('SELECT lines FROM progress_cards WHERE job_id = ? AND ticket_id = ? ORDER BY rowid')
        .all(jobId, ticketId);
      return runs.flatMap((run) => JSON.parse(run.lines)).join('\n\n');
    }
    const saved = this.db.prepare(`SELECT m.content FROM job_results r JOIN messages m ON m.id = r.message_id
      WHERE r.job_id = ? AND m.ticket_id = ?`).get(jobId, ticketId);
    if (saved) return saved.content;
    // 旧版长答复卡片也按执行编号存储；排队期间的用户消息顺序不能用来推断答案归属。
    if (this.db.prepare('PRAGMA table_info(progress_cards)').all().some((col) => col.name === 'answer')) {
      const old = this.db.prepare('SELECT answer FROM progress_cards WHERE job_id = ? AND ticket_id = ? AND answer IS NOT NULL LIMIT 1')
        .get(jobId, ticketId);
      if (old) return old.answer;
    }
    throw new Error('这次执行暂无可读取的完整结果。');
  }

  history(id, limit = 10) {
    return this.db.prepare('SELECT * FROM messages WHERE ticket_id = ? ORDER BY id DESC LIMIT ?').all(id, limit).reverse();
  }

  initialRequest(id) {
    return this.db.prepare("SELECT content FROM messages WHERE ticket_id = ? AND role = 'user' ORDER BY id LIMIT 1")
      .get(id)?.content;
  }

  enqueue(id, content, images = [], quotedFile) {
    return this.transaction(() => {
      const messageId = this.addMessage(id, 'user', content);
      const insertImage = this.db.prepare('INSERT INTO message_images (message_id, position, data) VALUES (?, ?, ?)');
      images.forEach((image, index) => insertImage.run(messageId, index, image.buffer));
      if (quotedFile) this.db.prepare('INSERT INTO message_quote_files (message_id, filename, data) VALUES (?, ?, ?)')
        .run(messageId, quotedFile.filename, quotedFile.buffer);
      const jobId = Number(this.db.prepare('INSERT INTO jobs (ticket_id, message_id) VALUES (?, ?)').run(id, messageId).lastInsertRowid);
      if (!['running', 'approval'].includes(this.get(id).status)) this.setStatus(id, 'queued');
      return jobId;
    });
  }

  images(messageId) {
    return this.db.prepare('SELECT data FROM message_images WHERE message_id = ? ORDER BY position').all(messageId)
      .map((row) => ({ buffer: Buffer.from(row.data) }));
  }

  quotedFile(messageId) {
    return this.db.prepare('SELECT filename, data AS buffer FROM message_quote_files WHERE message_id = ?').get(messageId);
  }

  nextJob() {
    return this.db.prepare(`SELECT j.*, m.content FROM jobs j JOIN messages m ON m.id = j.message_id
      WHERE j.state = 'queued' ORDER BY j.id LIMIT 1`).get();
  }

  jobState(id, state) {
    this.db.prepare("UPDATE jobs SET state = ?, recovered = CASE WHEN ? = 'paused' THEN 1 ELSE recovered END WHERE id = ?")
      .run(state, state, id);
  }

  pending(id) {
    return this.db.prepare("SELECT id, state FROM jobs WHERE ticket_id = ? AND state IN ('queued', 'running', 'paused') ORDER BY id").all(id);
  }

  cancelQueued(id) {
    const jobs = this.pending(id).filter((j) => j.state !== 'running');
    this.db.prepare("UPDATE jobs SET state = 'cancelled' WHERE ticket_id = ? AND state IN ('queued', 'paused')").run(id);
    return jobs;
  }

  resume(id) {
    const jobs = this.pending(id).filter((j) => j.state === 'paused');
    this.db.prepare("UPDATE jobs SET state = 'queued' WHERE ticket_id = ? AND state = 'paused'").run(id);
    if (jobs.length) this.setStatus(id, 'queued');
    return jobs;
  }

  close() { this.db.close(); }
}

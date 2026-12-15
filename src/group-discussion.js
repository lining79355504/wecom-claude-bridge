import { redactSecrets, splitMarkdown } from './schedule-delivery.js';

const AGENT_USAGE = '可用命令：/agent set 名称 职责、/agent list、/agent remove 名称。';
const DISCUSS_USAGE = '发送 /discuss 议题 开始两轮讨论，或发送 /discuss stop 中止本群讨论。';

export class GroupDiscussion {
  constructor({ store, turn, send, logger }) {
    Object.assign(this, { store, turn, send, logger });
    this.active = new Map();
    this.closing = false;
  }

  async post(frame, text, signal) {
    for (const page of splitMarkdown(redactSecrets(text))) {
      signal?.throwIfAborted();
      await this.send(frame, page);
    }
  }

  async handle({ chatKey, text, frame, images = [] }) {
    const command = /^\/(agent|discuss)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!command) return false;
    const arg = (command[2] ?? '').trim();
    if (this.closing) return true;
    if (!chatKey.startsWith('group:')) await this.post(frame, '请在群聊里设置角色和发起讨论。');
    else if (images.length) await this.post(frame, '讨论命令支持文字，请用文字描述议题或角色职责。');
    else if (command[1] === 'agent') await this.manage(chatKey, arg, frame);
    else if (arg === 'stop') {
      const run = this.active.get(chatKey);
      run?.controller.abort();
      await this.post(frame, run ? '已中止本群讨论。' : '本群当前没有进行中的讨论。');
    } else if (!arg) await this.post(frame, DISCUSS_USAGE);
    else if (this.active.has(chatKey)) await this.post(frame, '本群讨论正在进行，可发送 /discuss stop 中止。');
    else {
      const roles = this.store.groupAgents(chatKey).map(({ name, role }) => ({ name, role }));
      if (roles.length < 2) await this.post(frame, '请先用 /agent set 名称 职责 设置至少两个角色。');
      else this.start(chatKey, roles, arg, frame);
    }
    return true;
  }

  async manage(chatKey, arg, frame) {
    if (arg === 'list') {
      const roles = this.store.groupAgents(chatKey);
      const text = roles.length ? roles.map(({ name, role }) => `${name}：${role}`).join('\n')
        : '本群还没有角色。请用 /agent set 名称 职责 添加。';
      return this.post(frame, text);
    }
    const add = /^set\s+(\S+)\s+([\s\S]+)$/.exec(arg);
    if (add) {
      this.store.setGroupAgent(chatKey, add[1], add[2]);
      return this.post(frame, `已设置本群角色「${add[1]}」。`);
    }
    const remove = /^remove\s+(\S+)$/.exec(arg);
    if (remove) {
      const removed = this.store.removeGroupAgent(chatKey, remove[1]);
      return this.post(frame, removed ? `已移除本群角色「${remove[1]}」。` : `本群没有角色「${remove[1]}」。`);
    }
    return this.post(frame, AGENT_USAGE);
  }

  start(chatKey, roles, topic, frame) {
    const controller = new AbortController();
    const signal = controller.signal;
    const run = { controller };
    this.active.set(chatKey, run);
    run.promise = this.discuss(roles, topic, frame, signal).catch(async () => {
      if (signal.aborted) return;
      this.logger?.warn('群讨论执行或发送失败');
      try { await this.post(frame, '本次讨论未能完成，已停止后续发言。', signal); }
      catch { this.logger?.warn('群讨论结束通知发送失败'); }
    }).finally(() => this.active.delete(chatKey));
  }

  async discuss(roles, topic, frame, signal) {
    await this.post(frame, `讨论开始，共两轮。\n议题：${topic}\n角色：${roles.map((r) => r.name).join('、')}`, signal);
    const transcript = [];
    const speak = async (speaker, round) => {
      signal.throwIfAborted();
      const result = await this.turn({ speaker, round, topic,
        transcript: transcript.map((entry) => ({ ...entry })), signal });
      signal.throwIfAborted();
      if (typeof result !== 'string' || !result.trim()) throw new Error('本轮缺少公开发言');
      const text = redactSecrets(result.trim());
      const label = speaker ? `第 ${round} 轮 · ${speaker.name}` : '讨论总结';
      await this.post(frame, `${label}\n\n${text}`, signal);
      if (speaker) transcript.push({ round, name: speaker.name, text });
    };
    for (let round = 1; round <= 2; round++) {
      for (const speaker of roles) await speak(speaker, round);
    }
    await speak(null, 3);
  }

  shutdown() {
    this.closing = true;
    const runs = [...this.active.values()];
    for (const run of runs) run.controller.abort();
    return Promise.all(runs.map((run) => run.promise));
  }
}

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeFailure } from './claude-errors.js';

const CONNECTION = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
const MODELS = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL'];

async function discussionProvider() {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let settings = {};
  try { settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')); }
  catch (err) {
    if (err.code !== 'ENOENT') throw new Error('无法读取 Claude 模型连接配置。');
  }
  // The endpoint and its credentials must come from the same configuration source.
  const saved = settings.env ?? {};
  const configured = CONNECTION.some((key) => typeof saved[key] === 'string' && saved[key]);
  const source = configured ? saved : process.env;
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
    'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of CONNECTION) {
    if (typeof source[key] === 'string' && source[key]) env[key] = source[key];
  }
  for (const key of MODELS) {
    const value = saved[key] || process.env[key];
    if (typeof value === 'string' && value) env[key] = value;
  }
  return { env, model: env.ANTHROPIC_MODEL || (typeof settings.model === 'string' ? settings.model : undefined) };
}

export async function discussionTurn({ speaker, topic, transcript, round, signal }, queryFn = query) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const systemPrompt = speaker
    ? '你是参加多人讨论的一位发言人。按给出的姓名和角色，用中文直接发表自己的简短意见。第一轮提出观点和依据；第二轮针对另一位发言人的具体观点作出回应，说明同意或分歧及理由。每次只写自己的公开发言。'
    : '你是讨论主持人。根据提供的全部发言，用中文简要总结已有共识、仍存分歧和可执行的建议。区分各人立场，只归纳实际说过的观点。';
  let conversation;
  try {
    const provider = await discussionProvider();
    signal?.throwIfAborted();
    conversation = queryFn({
      prompt: JSON.stringify(speaker ? { topic, round, speaker, transcript } : { topic, transcript }),
      options: {
        systemPrompt,
        ...provider,
        extraArgs: { bare: null },
        settingSources: [],
        settings: { disableAllHooks: true, autoMemoryEnabled: false, claudeMdExcludes: ['**/*'] },
        tools: [], skills: [], mcpServers: {}, strictMcpConfig: true,
        permissionMode: 'dontAsk', persistSession: false, maxTurns: 1, abortController: controller,
      },
    });
    let lastText = '';
    for await (const message of conversation) {
      signal?.throwIfAborted();
      if (message.type === 'assistant' && !message.isReplay && Array.isArray(message.message?.content)) {
        lastText = message.message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      }
      if (message.type !== 'result') continue;
      if (message.subtype !== 'success' || message.is_error) throw new Error(claudeFailure(message, 1).message);
      const text = message.result?.trim() || lastText.trim();
      if (!text) throw new Error('模型未返回讨论发言。');
      return text;
    }
    signal?.throwIfAborted();
    throw new Error('模型没有返回本轮讨论的完成结果。');
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    conversation?.close?.();
  }
}

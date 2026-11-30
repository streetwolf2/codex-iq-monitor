// Port of Cockpit's Codex Pelican direct-chat transport and completed-SSE rules.
// No account preparation, refresh endpoint, credential writes, routing or fallback.
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { createPrivateKey, sign, randomUUID, createHash } from 'node:crypto';
import { credentialAvailability, jwtPayload } from './accounts.mjs';
import { requestProxy } from './proxy.mjs';

const CODEX_BASE = 'https://chatgpt.com/backend-api/codex';
const USER_AGENT = 'codex-tui/0.153.4 (Windows 10.0; x86_64) (codex-tui; 0.153.4)';
const MAX_BYTES = 8 * 1024 * 1024;

export class DetectionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function redact(message, account = {}) {
  let safe = String(message);
  const secrets = [account.tokens?.access_token, account.tokens?.id_token, account.tokens?.refresh_token,
    account.openai_api_key, account.agent_identity?.agent_private_key, account.agent_identity?.task_id,
    account.account_password, account.two_factor_secret].filter(x => typeof x === 'string' && x);
  for (const secret of secrets) safe = safe.split(secret).join('[已隐藏]');
  return safe.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]').replace(/https?:\/\/[^\s"<>]+/g, '[地址已隐藏]').slice(0, 1200);
}

function finalText(response) {
  if (typeof response.output_text === 'string') return response.output_text;
  return (response.output || []).filter(x => x.type === 'message').flatMap(x => x.content || [])
    .filter(x => x.type === 'output_text' || x.type === 'refusal').map(x => x.text || x.refusal || '').join('');
}

export class ResponsesDecoder {
  constructor() { this.pending = ''; this.data = []; this.eventName = ''; this.reply = ''; this.completed = null; this.bytes = 0; }
  push(text) {
    this.pending += text;
    let end;
    while ((end = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, end).replace(/\r$/, '');
      this.pending = this.pending.slice(end + 1);
      if (!line) this.event();
      else if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('event:')) this.eventName = line.slice(6).trim();
    }
  }
  event() {
    const data = this.data.join('\n'); this.data = [];
    const name = this.eventName; this.eventName = '';
    if (!data || data.trim() === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); } catch { throw new DetectionError('stream_incomplete', '模型返回了无效的流式数据'); }
    const type = event.type || name;
    if (['error', 'response.failed', 'response.incomplete'].includes(type) || event.error || event.response?.error) {
      throw new DetectionError('response_failed', event.response?.error?.message || event.error?.message || event.message || '模型回复失败或未完整结束');
    }
    if (['response.output_text.delta', 'response.refusal.delta'].includes(type) && !this.completed) this.reply += event.delta || '';
    if (type === 'response.completed') {
      if (!event.response || (event.response.status && event.response.status !== 'completed')) throw new DetectionError('stream_incomplete', '模型回复未完整结束');
      this.completed = event.response;
    }
  }
  finish() {
    if (this.pending) this.push('\n');
    this.event();
    if (!this.completed) throw new DetectionError('stream_incomplete', '连接结束前未收到完整回复，未进行答案判定');
    const reply = finalText(this.completed) || this.reply;
    if (!reply) throw new DetectionError('empty_reply', '模型没有返回文本答案');
    return { reply, responseModel: this.completed.model, responseId: this.completed.id, usage: this.completed.usage };
  }
}

class ChatDecoder {
  constructor() { this.pending = ''; this.reply = ''; this.finished = false; this.model = null; this.id = null; this.usage = null; }
  push(text) {
    this.pending += text;
    let end;
    while ((end = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, end).replace(/\r$/, ''); this.pending = this.pending.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]' || !data) continue;
      let item;
      try { item = JSON.parse(data); } catch { throw new DetectionError('stream_incomplete', '模型返回了无效的流式数据'); }
      if (item.error) throw new DetectionError('response_failed', item.error.message || '模型回复失败');
      this.model = item.model || this.model; this.id = item.id || this.id; this.usage = item.usage || this.usage;
      const choice = item.choices?.[0];
      this.reply += choice?.delta?.content || '';
      if (choice?.finish_reason === 'stop') this.finished = true;
      else if (choice?.finish_reason) throw new DetectionError('stream_incomplete', `回复未完整结束（${choice.finish_reason}）`);
    }
  }
  finish() {
    if (this.pending) this.push('\n');
    if (!this.finished || !this.reply) throw new DetectionError('stream_incomplete', '未收到完整文本答案');
    return { reply: this.reply, responseModel: this.model, responseId: this.id, usage: this.usage };
  }
}

function apiEndpoint(base, suffix) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new DetectionError('config', '账号接口地址无效');
  url.search = ''; url.hash = '';
  const clean = url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions)$/, '');
  url.pathname = `${clean}${clean.endsWith('/v1') ? '' : '/v1'}/${suffix}`;
  return url.toString();
}

export function buildRequest(account, config, prompt, authorization) {
  const id = randomUUID();
  const isApi = account.auth_mode === 'apikey';
  const chat = isApi && ['chat_completions', 'chat', 'chat-completions'].includes(account.api_wire_api);
  const model = account.api_model_mappings?.find?.(x => x.client_model === config.model)?.upstream_model || config.model;
  const instructions = 'Answer the question directly in plain text. Do not use tools or create files. Follow the requested answer format.';
  const body = chat
    ? { model, messages: [{ role: 'system', content: instructions }, { role: 'user', content: prompt }], stream: true }
    : { model, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }], instructions, store: false, stream: true, reasoning: { effort: config.effort, summary: 'auto' } };
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: authorization || `Bearer ${isApi ? account.openai_api_key : account.tokens?.access_token}`, 'X-Client-Request-Id': id };
  if (!isApi) {
    headers['User-Agent'] = USER_AGENT; headers.Originator = 'codex-tui';
    headers['Session-Id'] = id;
    const accountId = account.account_id || jwtPayload(account.tokens?.access_token)['https://api.openai.com/auth']?.account_id;
    if (accountId) headers['ChatGPT-Account-Id'] = accountId;
    if (account.agent_identity?.chatgpt_account_is_fedramp) headers['X-OpenAI-Fedramp'] = 'true';
    body.prompt_cache_key = `codex-iq:${id}`;
  }
  return { url: isApi ? apiEndpoint(account.api_base_url || 'https://api.openai.com/v1', chat ? 'chat/completions' : 'responses') : `${CODEX_BASE}/responses`, body, headers, chat };
}

function privateIdentity(account) {
  const identity = account.agent_identity;
  try {
    const key = createPrivateKey({ key: Buffer.from(identity.agent_private_key || identity.agentPrivateKey, 'base64'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    return { key, runtime: identity.agent_runtime_id || identity.agentRuntimeId, task: identity.task_id || identity.taskId };
  } catch { throw new DetectionError('auth_invalid', 'Agent Identity 私钥格式无效'); }
}

async function agentAuthorization(account, agent, signal) {
  const identity = privateIdentity(account);
  if (!identity.runtime || !/^[A-Za-z0-9_-]+$/.test(identity.runtime)) throw new DetectionError('auth_invalid', 'Agent Identity runtime 无效');
  if (!identity.task) {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const signature = sign(null, Buffer.from(`${identity.runtime}:${timestamp}`), identity.key).toString('base64');
    const response = await fetch(`https://auth.openai.com/api/accounts/v1/agent/${identity.runtime}/task/register`, {
      method: 'POST', agent, signal, redirect: 'error', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ timestamp, signature }), size: 65536,
    });
    if (!response.ok) throw new DetectionError('auth_invalid', `Agent Identity task 注册失败（HTTP ${response.status}）`);
    const result = await response.json();
    identity.task = result.task_id || result.taskId;
    if (!identity.task && (result.encrypted_task_id || result.encryptedTaskId)) {
      const { default: sodium } = await import('libsodium-wrappers'); await sodium.ready;
      const seed = Buffer.from(identity.key.export({ format: 'jwk' }).d, 'base64url');
      const curvePrivate = createHash('sha512').update(seed).digest().subarray(0, 32);
      const curvePublic = sodium.crypto_scalarmult_base(curvePrivate);
      const plaintext = sodium.crypto_box_seal_open(Buffer.from(result.encrypted_task_id || result.encryptedTaskId, 'base64'), curvePublic, curvePrivate);
      if (!plaintext) throw new DetectionError('auth_invalid', 'Agent Identity task 解密失败');
      identity.task = Buffer.from(plaintext).toString('utf8').trim(); seed.fill(0); curvePrivate.fill(0);
    }
    // Task registration is ephemeral: no account file or credential is changed.
  }
  if (!identity.task) throw new DetectionError('auth_invalid', 'Agent Identity 缺少可用 task');
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const signature = sign(null, Buffer.from(`${identity.runtime}:${identity.task}:${timestamp}`), identity.key).toString('base64');
  return `AgentAssertion ${Buffer.from(JSON.stringify({ agent_runtime_id: identity.runtime, task_id: identity.task, timestamp, signature })).toString('base64url')}`;
}

export async function detectQuestion(account, config, prompt, sourceDir, signal, options = {}) {
  const unavailable = credentialAvailability(account);
  if (unavailable) throw new DetectionError(unavailable.includes('过期') ? 'auth_expired' : 'account_unavailable', unavailable);
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, config.timeoutSeconds * 1000);
  let idle;
  let agent;
  try {
    const proxy = await requestProxy(account, sourceDir);
    if (proxy) agent = /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
    const authorization = account.agent_identity ? await agentAuthorization(account, agent, controller.signal) : undefined;
    const request = buildRequest(account, config, prompt, authorization);
    if (options.endpoint) request.url = options.endpoint; // dependency injection for local tests only
    const response = await fetch(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), redirect: 'error', agent, signal: controller.signal });
    options.onDiagnostic?.({ stage: 'response', status: response.status, contentType: response.headers.get('content-type') });
    if (!response.ok) {
      const code = [401, 403].includes(response.status) ? 'auth_invalid' : response.status === 429 ? 'rate_limit' : 'request_failed';
      // Do not persist upstream bodies: some providers echo request headers or prompts.
      response.body?.destroy();
      throw new DetectionError(code, [401, 403].includes(response.status) ? `授权不可用（HTTP ${response.status}），请在 Cockpit 中检查账号` : `模型请求失败（HTTP ${response.status}）`);
    }
    let received = 0;
    const decoder = request.chat ? new ChatDecoder() : new ResponsesDecoder();
    const textDecoder = new TextDecoder('utf-8', { fatal: true });
    // Some real Codex responses omit Content-Type. Identify SSE from its leading
    // fields too, buffering fragmented field names until the format is known.
    let format = response.headers.get('content-type')?.includes('text/event-stream') ? 'sse' : null;
    let json = '';
    const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => { timedOut = true; controller.abort(); }, Math.min(120, config.timeoutSeconds) * 1000); };
    resetIdle();
    for await (const chunk of response.body) {
      resetIdle(); received += chunk.length;
      if (received > MAX_BYTES) throw new DetectionError('response_too_large', '模型回复超过 8 MiB 限制');
      const text = textDecoder.decode(chunk, { stream: true });
      if (format === 'sse') decoder.push(text);
      else {
        json += text;
        if (!format) {
          const leading = json.trimStart();
          if (/^(?:event:|data:|:)/.test(leading)) { format = 'sse'; decoder.push(json); json = ''; }
          else if (/^[{[]/.test(leading) || leading.length > 256) format = 'json';
        }
      }
      if (format === 'sse' && decoder.completed) { response.body.destroy(); break; }
    }
    const tail = textDecoder.decode();
    if (format === 'sse') { decoder.push(tail); return decoder.finish(); }
    const data = JSON.parse(json + tail);
    if (data.error) throw new DetectionError('response_failed', '模型请求失败');
    if (request.chat) {
      if (data.choices?.[0]?.finish_reason !== 'stop') throw new DetectionError('stream_incomplete', '模型回复未完整结束');
      const reply = data.choices[0].message?.content;
      if (typeof reply !== 'string' || !reply) throw new DetectionError('empty_reply', '模型没有返回文本答案');
      return { reply, responseModel: data.model, responseId: data.id, usage: data.usage };
    }
    if (data.status !== 'completed') throw new DetectionError('stream_incomplete', '模型回复未完整结束');
    const reply = finalText(data);
    if (!reply) throw new DetectionError('empty_reply', '模型没有返回文本答案');
    return { reply, responseModel: data.model, responseId: data.id, usage: data.usage };
  } catch (error) {
    options.onDiagnostic?.({ stage: 'error', name: error.name, code: error.code, message: redact(error.message, account) });
    if (signal?.aborted) throw new DetectionError('cancelled', '检测已停止');
    if (timedOut) throw new DetectionError('timeout', '请求超时，未进行答案判定');
    if (error instanceof DetectionError) throw new DetectionError(error.code, redact(error.message, account));
    throw new DetectionError('network', '连接或回复解析失败，请检查网络、代理及账号接口');
  } finally { clearTimeout(timeout); clearTimeout(idle); signal?.removeEventListener('abort', cancel); agent?.destroy(); }
}

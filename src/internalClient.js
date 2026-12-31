// ============================================================
// internalClient.js - 访问 Bot 核心内部 API 的客户端（独立 Web 面板进程用）
// 所有请求带令牌头；默认连 http://127.0.0.1:3100，可用 BOT_INTERNAL_URL 覆盖。
// ============================================================
import { readInternalToken, INTERNAL_TOKEN_HEADER } from './internalAuth.js';

let baseOverride = '';
let tokenOverride = '';

/** 测试或特殊部署时覆盖连接参数 */
export function configureCoreClient(cfg = {}) {
  if (cfg.baseUrl !== undefined) baseOverride = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (cfg.token !== undefined) tokenOverride = String(cfg.token || '');
}

export function coreBaseUrl() {
  return (baseOverride || process.env.BOT_INTERNAL_URL || 'http://127.0.0.1:3100').replace(/\/+$/, '');
}

function headers(extra = {}) {
  const token = tokenOverride || readInternalToken();
  return { ...extra, [INTERNAL_TOKEN_HEADER]: token };
}

/** 通用 JSON 请求；返回解析后的 body（HTTP 非 2xx 抛错） */
export async function coreRequest(pathname, { method = 'GET', body = null, timeoutMs = 15000 } = {}) {
  const url = coreBaseUrl() + pathname;
  const init = {
    method,
    headers: headers(body === null ? {} : { 'Content-Type': 'application/json' }),
    signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
  };
  if (body !== null) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error(`核心未连接（${e.name === 'TimeoutError' ? '超时' : e.message}）`, { cause: e });
  }
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (!res.ok) {
    throw new Error((data && data.error) || `核心接口 HTTP ${res.status}`);
  }
  return data;
}

/** 调用白名单 RPC 方法 */
export async function coreRpc(method, args = [], opts = {}) {
  const j = await coreRequest('/internal/rpc', {
    method: 'POST',
    body: JSON.stringify({ method, args: Array.isArray(args) ? args : [] }),
    timeoutMs: opts.timeoutMs ?? 15000,
  });
  if (!j || !j.ok) throw new Error((j && j.error) || '核心执行失败');
  return j.result;
}

export async function coreStatus() {
  return coreRequest('/internal/status', { timeoutMs: 5000 });
}

export async function coreLogs(tail = 200) {
  const j = await coreRequest(`/internal/logs?tail=${encodeURIComponent(tail)}`, { timeoutMs: 5000 });
  return Array.isArray(j && j.logs) ? j.logs : [];
}

export function coreCallOneBot(action, params) {
  return coreRpc('onebot', [action, params]);
}

export function coreTrialReset(cid) {
  return coreRpc('trialReset', [cid]);
}

export function coreNotifyOwner(msg) {
  return coreRpc('notifyOwner', [msg]);
}

/**
 * 网页直聊：传了 opts.onDelta 就走核心的 NDJSON 流式接口，边收边回调；
 * 否则普通请求-响应。
 */
export async function coreTrialChat(cid, text, opts = {}) {
  const onDelta = typeof opts.onDelta === 'function' ? opts.onDelta : null;
  const url = coreBaseUrl() + '/internal/trial/chat';
  const body = { cid, text, owner: !!(opts && opts.owner), stream: !!onDelta };
  if (!onDelta) {
    const j = await coreRequest('/internal/trial/chat', {
      method: 'POST', body: JSON.stringify(body), timeoutMs: 620000,
    });
    if (!j || !j.ok) throw new Error((j && j.error) || '核心执行失败');
    return j.result;
  }
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`核心未连接（${e.message}）`, { cause: e });
  }
  if (!res.ok || !res.body) {
    let data = null;
    try { data = await res.json(); } catch { /* 忽略 */ }
    throw new Error((data && data.error) || `核心接口 HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result = null;
  let failure = null;
  let done = false;
  const consume = (line) => {
    const s = line.trim();
    if (!s) return;
    let obj;
    try { obj = JSON.parse(s); } catch { return; }
    if (obj.type === 'delta') onDelta(String(obj.text || ''));
    else if (obj.type === 'reset') { if (onDelta.reset) onDelta.reset(); }
    else if (obj.type === 'done') { result = obj.result; done = true; }
    else if (obj.type === 'error') { failure = new Error(String(obj.error || '核心执行失败')); done = true; }
  };
  while (!done) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      consume(line);
      if (done) break;
    }
  }
  try { await reader.cancel(); } catch { /* 连接可能已结束 */ }
  if (failure) throw failure;
  if (!done && buf) consume(buf);
  if (failure) throw failure;
  if (!done) throw new Error('核心连接中断');
  return result;
}

/**
 * 订阅核心 SSE 事件（snapshot / log / status / takeover）。
 * 连接断开时返回的 Promise 结束（调用方负责退避重连）。
 */
export async function coreStreamEvents(handlers = {}) {
  const { onSnapshot, onLog, onStatus, onTakeover } = handlers;
  const res = await fetch(coreBaseUrl() + '/internal/events', {
    headers: headers({ Accept: 'text/event-stream' }),
  });
  if (!res.ok || !res.body) throw new Error(`核心事件流 HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const dispatch = (block) => {
    const dataLines = [];
    for (const raw of block.split('\n')) {
      const line = raw.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data: ')) dataLines.push(line.slice(6));
      else if (line === 'data:') dataLines.push('');
      else if (line.startsWith('data:')) dataLines.push(line.slice(5));
    }
    if (!dataLines.length) return;
    let ev;
    try { ev = JSON.parse(dataLines.join('\n')); } catch { return; }
    if (ev.type === 'snapshot') { if (onSnapshot) onSnapshot(ev); }
    else if (ev.type === 'log') { if (onLog) onLog(ev.line); }
    else if (ev.type === 'status') { if (onStatus) onStatus(ev.status); }
    else if (ev.type === 'takeover') { if (onTakeover) onTakeover(ev.takeover); }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      dispatch(block);
    }
  }
}

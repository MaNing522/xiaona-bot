import { describe, it, expect, afterEach, vi } from 'vitest';
import { startInternalApi } from '../src/internalApi.js';
import {
  configureCoreClient, coreStatus, coreLogs, coreRpc, coreTrialChat, coreStreamEvents,
} from '../src/internalClient.js';
import { pushLog, setBotConnected, setBotError, subscribeState } from '../src/state.js';
import { INTERNAL_TOKEN_HEADER } from '../src/internalAuth.js';

const TOKEN = 'test-internal-token';
const servers = [];

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop();
    try { await s.close(); } catch { /* 已关闭 */ }
  }
  configureCoreClient({ baseUrl: '', token: '' });
  setBotConnected(false);
  setBotError('');
});

async function boot(extra = {}) {
  const api = await startInternalApi({ port: 0, token: TOKEN, ...extra });
  servers.push(api);
  configureCoreClient({ baseUrl: `http://127.0.0.1:${api.port}`, token: TOKEN });
  return api;
}

describe('内部 API（Bot 核心）', () => {
  it('未带令牌 / 令牌错误一律 401', async () => {
    const api = await boot();
    const bad = await fetch(`http://127.0.0.1:${api.port}/internal/health`);
    expect(bad.status).toBe(401);
    const wrong = await fetch(`http://127.0.0.1:${api.port}/internal/health`, {
      headers: { [INTERNAL_TOKEN_HEADER]: 'wrong' },
    });
    expect(wrong.status).toBe(401);
    const ok = await fetch(`http://127.0.0.1:${api.port}/internal/health`, {
      headers: { [INTERNAL_TOKEN_HEADER]: TOKEN },
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).ok).toBe(true);
  });

  it('status / logs 返回当前运行时快照', async () => {
    setBotConnected(true);
    setBotError('');
    pushLog('内部接口测试日志');
    await boot();
    const st = await coreStatus();
    expect(st.ok).toBe(true);
    expect(st.bot.connected).toBe(true);
    expect(typeof st.mc.connected).toBe('boolean');
    const logs = await coreLogs(50);
    expect(logs.some((l) => l.includes('内部接口测试日志'))).toBe(true);
  });

  it('RPC 白名单：允许的方法能执行，未注册的方法被拒绝', async () => {
    const callApi = vi.fn(async (action, params) => ({ action, params }));
    await boot({
      hooks: { callApi },
      methods: {
        echo: ([a, b]) => a + b,
        boom: () => { throw new Error('炸了'); },
      },
    });
    expect(await coreRpc('echo', [2, 3])).toBe(5);
    const onebot = await coreRpc('onebot', ['get_status', { x: 1 }]);
    expect(onebot).toEqual({ action: 'get_status', params: { x: 1 } });
    expect(callApi).toHaveBeenCalledTimes(1);
    await expect(coreRpc('dropDatabase', [])).rejects.toThrow(/未知方法/);
    await expect(coreRpc('boom', [])).rejects.toThrow(/炸了/);
    // 桥方法也走白名单
    await expect(coreRpc('bridge', ['__proto__', []])).rejects.toThrow(/不允许的桥方法/);
  });

  it('SSE 推送 snapshot / log / status', async () => {
    const api = await boot();
    const got = { snapshot: null, logs: [], statuses: [] };
    let resolveReady;
    const ready = new Promise((r) => { resolveReady = r; });
    const stream = coreStreamEvents({
      onSnapshot(ev) { got.snapshot = ev; resolveReady(); },
      onLog(line) { got.logs.push(line); },
      onStatus(st) { got.statuses.push(st); },
    }).catch(() => {});
    await ready;
    expect(got.snapshot.status.ok).toBe(true);
    const waitUntil = async (fn, ms = 1500) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };
    pushLog('SSE 测试日志');
    setBotConnected(true);
    expect(await waitUntil(() => got.logs.some((l) => l.includes('SSE 测试日志')))).toBe(true);
    expect(await waitUntil(() => got.statuses.some((s) => s.bot && s.bot.connected))).toBe(true);
    // 关闭核心（会结束 SSE），事件流读取应当正常返回而不是挂住
    servers.pop();
    await api.close();
    await stream;
  });

  it('trial chat：普通返回与流式 onDelta 都可用', async () => {
    const trialChat = vi.fn(async (cid, text, opts) => {
      if (opts && typeof opts.onDelta === 'function') {
        opts.onDelta('你');
        opts.onDelta('好');
      }
      return { reply: `收到：${text}`, voices: [] };
    });
    await boot({ hooks: { trialChat } });
    const r1 = await coreTrialChat('c1', '在吗', { owner: true });
    expect(r1.reply).toBe('收到：在吗');
    const deltas = [];
    const onDelta = (t) => deltas.push(t);
    const r2 = await coreTrialChat('c2', '流式', { owner: true, onDelta });
    expect(r2.reply).toBe('收到：流式');
    expect(deltas.join('')).toBe('你好');
  });

  it('状态订阅：状态变化会通知订阅者', () => {
    const seen = [];
    const off = subscribeState((ev) => seen.push(ev.type));
    setBotConnected(true);
    setBotConnected(true); // 没变化不应重复触发
    setBotError('x');
    off();
    expect(seen.filter((t) => t === 'status').length).toBeGreaterThanOrEqual(2);
  });
});

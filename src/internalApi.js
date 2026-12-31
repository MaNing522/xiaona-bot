// ============================================================
// internalApi.js - Bot 核心内部 API（仅监听 127.0.0.1，供独立 Web 面板等本机进程调用）
//
// 设计目标（对应架构拆分第一阶段）：
//   · Web 不再直接读 Bot 内存，全部经这里拿状态 / 日志 / 执行命令
//   · 只绑本机回环，必须带令牌（X-Xiaona-Internal），不对外暴露
//   · 命令走固定白名单（methods），不接受任意函数名/脚本
//
// 接口：
//   GET  /internal/health
//   GET  /internal/status
//   GET  /internal/logs?tail=200
//   GET  /internal/events              SSE：snapshot / log / status / takeover
//   POST /internal/rpc                 { method, args: [] } -> { ok, result }
//   POST /internal/trial/chat          { cid, text, owner, stream }（stream 时 NDJSON 流）
// ============================================================
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';
import { ensureInternalToken, tokenEquals, INTERNAL_TOKEN_HEADER } from './internalAuth.js';
import { bot, logs, takeover, setTakeoverMode, pushTakeoverMsg, subscribeState } from './state.js';
import * as perm from './permission.js';
import * as binding from './binding.js';
import * as chatCfg from './chatSettings.js';
import * as inbox from './qqInbox.js';
import * as qzone from './qzone.js';
import {
  getBridgeStatus, getPlayers, getPlayerPositions, getGameBans, banPlayers, banEachPlayer,
  unbanEachPlayer, revokePunishments, getHomes, pluxSetPassword,
  isMcConnected, isMcConfigured, getBridgeTarget,
} from './mcbridge.js';

const MAX_BODY = 1024 * 1024;
const takeovers = () => ({
  modes: { ...takeover.modes },
  msgs: takeover.msgs.slice(-120),
  audit: takeover.audit.slice(-20),
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

function buildStatus() {
  let mc = { configured: false, connected: false, mode: '', base: '' };
  try {
    mc = {
      configured: isMcConfigured(),
      connected: isMcConnected(),
      mode: String((getBridgeTarget() || {}).mode || ''),
      base: String((getBridgeTarget() || {}).base || ''),
    };
  } catch { /* 桥模块未就绪时保持默认 */ }
  let webuiPort = 0;
  let webuiHttps = false;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'webui-port.json'), 'utf8'));
    webuiPort = Number(j && j.port) || 0;
    webuiHttps = !!j.https;
  } catch { /* 面板还没写过端口文件 */ }
  return {
    ok: true,
    uptime: Math.round(process.uptime()),
    bot: { connected: !!bot.connected, lastError: bot.lastError || '' },
    mc,
    webuiPort,
    webuiHttps,
    ts: Date.now(),
  };
}

/**
 * 构建 RPC 白名单方法。hooks 由 index.js 注入（依赖进程内闭包的能力）。
 */
function buildMethods(hooks = {}) {
  const callApi = hooks.callApi;
  const requireHook = (name) => {
    if (typeof hooks[name] !== 'function') throw new Error(`内部接口未注入 ${name}`);
    return hooks[name];
  };
  const bridgeFns = {
    getBridgeStatus, getPlayers, getPlayerPositions, getGameBans, banPlayers, banEachPlayer,
    unbanEachPlayer, revokePunishments, getHomes, pluxSetPassword,
  };
  const onebotCall = async (action, params) => {
    if (typeof callApi !== 'function') throw new Error('核心尚未连接 OneBot');
    return callApi(action, params);
  };

  return {
    // ---- OneBot / 运行时 ----
    onebot: ([action, params]) => onebotCall(action, params),
    notifyOwner: ([msg]) => requireHook('notifyOwner')(String(msg || '')),
    trialReset: ([cid]) => requireHook('trialReset')(cid),
    reloadConfig: () => { if (typeof hooks.reloadConfig === 'function') return hooks.reloadConfig(); return null; },

    // ---- 人工接管 ----
    takeoverState: () => takeovers(),
    takeoverSet: ([key, mode]) => {
      const k = String(key || '');
      if (!/^(p|g):\d{5,14}$/.test(k)) throw new Error('key 格式错误（p:QQ 或 g:群号）');
      if (!['auto', 'manual', 'hybrid'].includes(String(mode))) throw new Error('mode 应为 auto/manual/hybrid');
      setTakeoverMode(k, mode, 'gui');
      return { modes: { ...takeover.modes } };
    },
    takeoverSend: async ([key, text]) => {
      const k = String(key || '');
      const t = String(text || '').trim();
      if (!/^(p|g):\d{5,14}$/.test(k) || !t) throw new Error('key 或内容格式错误');
      const isGroup = k.startsWith('g:');
      const id = k.slice(2);
      if (isGroup) await onebotCall('send_group_msg', { group_id: id, message: [{ type: 'text', data: { text: t } }] });
      else await onebotCall('send_private_msg', { user_id: id, message: [{ type: 'text', data: { text: t } }] });
      pushTakeoverMsg({ key: k, dir: 'out', from: 'me', text: t, t: Date.now() });
      return { ok: true };
    },

    // ---- 权限 ----
    permRequest: async ([qq]) => {
      const id = String(qq || '');
      if (!/^\d{5,14}$/.test(id)) throw new Error('QQ 号格式错误');
      const r = perm.requestAuth(id);
      if (r.ok && typeof hooks.notifyOwner === 'function') {
        Promise.resolve(hooks.notifyOwner(`收到授权申请：QQ ${id}\n主人请回复：\n#授权 ${id}   同意\n#拒绝授权 ${id}   拒绝`)).catch(() => {});
      }
      return { ...r, pending: perm.listPending() };
    },
    permList: () => ({
      owner: perm.getOwner(),
      master2: perm.getMaster2(),
      masters: [perm.getMaster2(), ...perm.listExtraOwners()].filter(Boolean),
      extraOwners: perm.listExtraOwners(),
      admins: [
        ...(process.env.BOT_ADMINS || '').split(',').map((s) => s.trim()).filter(Boolean),
        ...perm.listExtraAdmins(),
      ],
      authorized: perm.listAuthorized(),
      pending: perm.listPending(),
    }),

    // ---- 绑定（写操作统一落到 Bot 核心，触发服务器白名单/计分板同步） ----
    bindForce: ([qq, gameId]) => binding.forceBind(qq, gameId),
    bindUnbind: ([qq, gameId]) => binding.forceUnbind(qq, gameId),
    bindBan: ([qq, time, reason]) => binding.banUser(qq, time, reason),
    bindUnban: ([qq]) => binding.unbanUser(qq),
    bindStart: ([qq, gameId]) => {
      const r = binding.startBind(qq, gameId);
      if (!r.ok) return r;
      return {
        ok: true,
        gameId: r.gameId,
        count: r.count,
        ttlSec: r.ttlSec,
        pngBase64: r.image ? Buffer.from(r.image).toString('base64') : '',
      };
    },
    bindAnswer: ([qq, ans]) => binding.answerCaptcha(qq, ans),
    bindUnbindSelf: ([qq, gameId]) => binding.unbind(qq, gameId),
    bindRestore: ([qq, gameId, at]) => binding.restoreUnbind(qq, gameId, at),
    bindDeleteUnbind: ([qq, gameId, at]) => binding.deleteUnbind(qq, gameId, at),
    bindClearUnbinds: () => binding.clearUnbinds(),

    // ---- 会话设置 ----
    chatSet: ([key, patch]) => chatCfg.set(key, patch || {}),
    chatPin: ([key, pinned]) => {
      const r = chatCfg.setPin(key, !!pinned);
      if (!r.ok) return r;
      return { ok: true, pinned: chatCfg.pinnedKeys() };
    },

    // ---- 网页 QQ 收件箱 ----
    inboxList: () => inbox.listConversations(),
    inboxMessages: ([key, after]) => inbox.getMessages(key, after),
    inboxMarkRead: ([key]) => { inbox.markRead(key); return true; },
    inboxSetName: ([key, name]) => { inbox.setConvName(key, name); return true; },
    inboxConvName: ([key]) => inbox.convName(key),
    inboxSend: async ([key, text]) => {
      const k = String(key || '');
      const t = String(text || '').trim();
      if (!/^(g|p):\d{5,14}$/.test(k)) throw new Error('key 格式错误');
      if (!t) throw new Error('内容为空');
      if (t.length > 2000) throw new Error('太长了（最多 2000 字）');
      if (k.startsWith('g:')) await onebotCall('send_group_msg', { group_id: k.slice(2), message: [{ type: 'text', data: { text: t } }] });
      else await onebotCall('send_private_msg', { user_id: k.slice(2), message: [{ type: 'text', data: { text: t } }] });
      const msgs = inbox.getMessages(k, 0);
      const last = msgs[msgs.length - 1] || null;
      return { ok: true, message: last && last.dir === 'out' ? last : null };
    },

    // ---- QQ 空间 ----
    qzoneStatus: () => qzone.qzoneStatus(),
    qzonePostNow: () => qzone.postQzoneNow(),

    // ---- MC 桥 ----
    bridge: async ([fn, args]) => {
      const f = String(fn || '');
      if (!Object.prototype.hasOwnProperty.call(bridgeFns, f)) throw new Error(`不允许的桥方法：${f}`);
      return bridgeFns[f](...(Array.isArray(args) ? args : []));
    },
  };
}

/**
 * 启动内部 API。
 * @param {object} [opts] { hooks, port, host, token, methods }
 * @returns {Promise<{server:import('http').Server, port:number, host:string, token:string, close:Function}>}
 */
export function startInternalApi(opts = {}) {
  const hooks = opts.hooks || {};
  const host = opts.host || process.env.BOT_INTERNAL_HOST || '127.0.0.1';
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.BOT_INTERNAL_PORT || 3100);
  const token = opts.token || ensureInternalToken();
  const methods = { ...buildMethods(hooks), ...(opts.methods || {}) };

  const sseClients = new Set();
  const unsubscribe = subscribeState((ev) => {
    let payload = null;
    if (ev.type === 'log') payload = { type: 'log', line: ev.line };
    else if (ev.type === 'status') payload = { type: 'status', status: buildStatus() };
    else if (ev.type === 'takeover') payload = { type: 'takeover', takeover: takeovers() };
    if (!payload) return;
    const text = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(text); } catch { sseClients.delete(res); }
    }
  });

  const sendJson = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  };

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return sendJson(res, 400, { ok: false, error: 'bad url' }); }
    // 令牌校验（所有内部接口，包括健康检查）
    const got = req.headers[INTERNAL_TOKEN_HEADER] || '';
    if (!tokenEquals(got, token)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });

    const p = url.pathname;
    if (req.method === 'GET' && p === '/internal/health') return sendJson(res, 200, { ok: true, ts: Date.now() });
    if (req.method === 'GET' && p === '/internal/status') return sendJson(res, 200, buildStatus());
    if (req.method === 'GET' && p === '/internal/logs') {
      const tailRaw = Number(url.searchParams.get('tail') || 200);
      const tail = Number.isFinite(tailRaw) ? Math.min(500, Math.max(1, Math.floor(tailRaw))) : 200;
      return sendJson(res, 200, { ok: true, logs: logs.slice(-tail) });
    }
    if (req.method === 'GET' && p === '/internal/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const snapshot = { type: 'snapshot', status: buildStatus(), logs: logs.slice(-200), takeover: takeovers() };
      try {
        res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      } catch { /* 连接已断 */ }
      sseClients.add(res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* 等 close 清理 */ }
      }, 20000);
      ping.unref?.();
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return;
    }
    if (req.method === 'POST' && p === '/internal/rpc') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      const name = String((body && body.method) || '');
      if (!Object.prototype.hasOwnProperty.call(methods, name)) {
        return sendJson(res, 400, { ok: false, error: `未知方法：${name}` });
      }
      const args = Array.isArray(body && body.args) ? body.args : [];
      try {
        const result = await methods[name](args, { req });
        return sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) });
      }
    }
    if (req.method === 'POST' && p === '/internal/trial/chat') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      const cid = String((body && body.cid) || '');
      const text = String((body && body.text) || '');
      const owner = !!(body && body.owner);
      const stream = !!(body && body.stream);
      if (typeof hooks.trialChat !== 'function') return sendJson(res, 503, { ok: false, error: '聊天未就绪（机器人还没起来）' });
      if (!stream) {
        try {
          const result = await hooks.trialChat(cid, text, { owner });
          return sendJson(res, 200, { ok: true, result });
        } catch (e) {
          return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' });
      let closed = false;
      req.on('close', () => { closed = true; });
      const write = (obj) => {
        if (closed) return;
        try { res.write(JSON.stringify(obj) + '\n'); } catch { closed = true; }
      };
      const ping = setInterval(() => {
        if (!closed) { try { res.write('{"type":"ping"}\n'); } catch { closed = true; } }
      }, 15000);
      ping.unref?.();
      const onDelta = (t) => write({ type: 'delta', text: t });
      onDelta.reset = () => write({ type: 'reset' });
      try {
        const result = await hooks.trialChat(cid, text, { owner, onDelta });
        write({ type: 'done', result });
      } catch (e) {
        write({ type: 'error', error: String((e && e.message) || e) });
      } finally {
        clearInterval(ping);
        try { res.end(); } catch { /* 已断开 */ }
      }
      return;
    }
    return sendJson(res, 404, { ok: false, error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch { /* 已响应 */ }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        server,
        port: actual,
        host,
        token,
        close: () => new Promise((done) => {
          unsubscribe();
          for (const res of sseClients) { try { res.end(); } catch { /* 忽略 */ } }
          sseClients.clear();
          server.close(() => done());
        }),
      });
    });
  });
}

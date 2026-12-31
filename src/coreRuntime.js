// ============================================================
// coreRuntime.js - 独立 Web 面板进程与 Bot 核心的运行时桥接
//
// 负责：SSE 订阅核心状态/日志/接管事件 → 写入本进程 state（面板各页面直接读 state）
// 核心掉线时面板仍可打开，只是显示「核心重连中」，重连后自动补齐快照。
// ============================================================
import { bot, logs, takeover, setBotConnected, setBotError } from './state.js';
import { coreStreamEvents, coreStatus, coreRpc } from './internalClient.js';

export function isStandalone() {
  return String(process.env.WEBUI_STANDALONE || '').trim() === '1';
}

const snapshot = {
  online: false,
  status: null,
  lastAt: 0,
};
export function getCoreSnapshot() {
  return snapshot;
}

/** 当前核心上报的 MC 桥状态（独立面板进程没有自己的桥连接，以核心为准） */
export function coreMc() {
  const mc = snapshot.status && snapshot.status.mc;
  return mc && typeof mc === 'object'
    ? mc
    : { configured: false, connected: false, mode: '', base: '' };
}

function applyStatus(status) {
  if (!status || typeof status !== 'object') return;
  snapshot.status = status;
  snapshot.lastAt = Date.now();
  if (status.bot) {
    setBotConnected(!!status.bot.connected);
    setBotError(status.bot.lastError || '');
  }
}

function replaceLogs(list) {
  if (!Array.isArray(list)) return;
  logs.splice(0, logs.length, ...list.slice(-500));
}

function applyTakeover(t) {
  if (!t || typeof t !== 'object') return;
  takeover.modes = { ...(t.modes || {}) };
  takeover.msgs.splice(0, takeover.msgs.length, ...(Array.isArray(t.msgs) ? t.msgs : []));
  takeover.audit.splice(0, takeover.audit.length, ...(Array.isArray(t.audit) ? t.audit : []));
}

function markOffline(err) {
  const was = snapshot.online;
  snapshot.online = false;
  snapshot.lastAt = Date.now();
  const msg = `核心未连接（${String((err && err.message) || err || '重连中')}）`;
  if (was || bot.lastError !== msg) {
    setBotConnected(false);
    setBotError(msg);
  }
}

let started = false;

/** 启动核心连接看护：断开自动重连（0.5s 起，指数退避到 5s） */
export function startCoreLink() {
  if (started) return;
  started = true;
  let delay = 500;
  const loop = async () => {
    for (;;) {
      try {
        await coreStreamEvents({
          onSnapshot(ev) {
            snapshot.online = true;
            snapshot.lastAt = Date.now();
            applyStatus(ev.status);
            replaceLogs(ev.logs);
            applyTakeover(ev.takeover);
            delay = 500;
          },
          onLog(line) {
            snapshot.online = true;
            snapshot.lastAt = Date.now();
            logs.push(String(line));
            if (logs.length > 500) logs.splice(0, logs.length - 500);
          },
          onStatus(status) {
            snapshot.online = true;
            snapshot.lastAt = Date.now();
            applyStatus(status);
          },
          onTakeover(t) {
            snapshot.online = true;
            snapshot.lastAt = Date.now();
            applyTakeover(t);
          },
        });
        // 事件流正常结束（核心退出）：按离线处理并重连
        throw new Error('事件流已断开');
      } catch (e) {
        markOffline(e);
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(5000, Math.round(delay * 1.8));
    }
  };
  loop().catch(() => {});
}

/** 立即探测一次核心状态（启动时先填一次快照，不用等 SSE） */
export async function probeCoreOnce() {
  try {
    const st = await coreStatus();
    snapshot.online = true;
    snapshot.lastAt = Date.now();
    applyStatus(st);
    return st;
  } catch (e) {
    markOffline(e);
    return null;
  }
}

export function coreBridgeCall(fn, args = []) {
  return coreRpc('bridge', [fn, args]);
}

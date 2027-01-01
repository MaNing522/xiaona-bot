// ============================================================
// crossSend.js - 跨会话带话（AI 给别的人 / 别的群发消息）
//
// 别人让小钠「叫一下某某」「帮我带句话」「留个言」时，由模型判断发不发：
// 本文件只负责**解析收件人**与**限流**，该不该发、发什么都在模型那边
// （提示词里明确写了可以拒绝）。纯函数 + 一个内存计数，便于单测。
// ============================================================

/** 单条跨会话消息的长度上限（避免被当成刷广告的长文本通道） */
export const CROSS_MAX_LEN = 500;

/** 同一个会话在窗口内最多能带几次话 */
export const CROSS_MAX_PER_WINDOW = 3;

/** 限流窗口：10 分钟 */
export const CROSS_WINDOW_MS = 10 * 60 * 1000;

/**
 * 解析收件人：
 *   `123456789`            → 私聊该 QQ
 *   `群123456789` / `g:123456789` / `group 123456789` → 群聊
 * @param {string} target
 * @returns {{kind:'group'|'private', id:string} | {error:string}}
 */
export function parseCrossTarget(target) {
  const t = String(target == null ? '' : target).trim().replace(/^[@＠]/, '').trim();
  if (!t) return { error: '没有指定收件人：QQ 私聊写号码，群聊写「群+群号」。' };
  const g = t.match(/^(?:群号?|group|g)[\s:：]*(\d{5,14})$/i);
  if (g) return { kind: 'group', id: g[1] };
  if (/^\d{5,14}$/.test(t)) return { kind: 'private', id: t };
  return { error: `认不出收件人「${t}」：QQ 私聊写 5-14 位号码，群聊写「群+群号」。` };
}

/**
 * 限流：同一会话在窗口内最多 CROSS_MAX_PER_WINDOW 次，超了返回还要等多久。
 * @param {Map<string, number[]>} store 进程内记录（会话键 → 发送时间戳）
 * @param {string} key 会话键
 * @param {number} [now] 当前时间（单测可注入）
 * @returns {{ok:true} | {ok:false, retryAfterMs:number}}
 */
export function allowCrossSend(store, key, now = Date.now()) {
  const k = String(key || '');
  const recent = (store.get(k) || []).filter((t) => now - t < CROSS_WINDOW_MS);
  if (recent.length >= CROSS_MAX_PER_WINDOW) {
    store.set(k, recent);
    return { ok: false, retryAfterMs: Math.max(1000, CROSS_WINDOW_MS - (now - recent[0])) };
  }
  recent.push(now);
  store.set(k, recent);
  // 长期运行后 Map 不能只增不减：顺手清掉已经过期的会话
  if (store.size > 500) {
    for (const [kk, vv] of store) {
      if (!vv.some((t) => now - t < CROSS_WINDOW_MS)) store.delete(kk);
    }
  }
  return { ok: true };
}

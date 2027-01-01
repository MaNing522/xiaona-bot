// ============================================================
// contextCompress.js - 上下文快满时压缩较早的对话
//
// 一轮塞进模型的上下文 = system（人设/规则/记忆）+ 最近若干条历史 + 本轮消息。
// 聊得久了，光历史就能把上下文撑满（服务商还会直接报超长错误）。这里在**发送前**检查一次：
// 总量超过阈值就把较早的对话交给模型压成要点塞回 system，只保留最近几条原文。
//
// 本文件只负责「怎么拆、怎么拼、怎么问」；真正的模型调用由调用方注入，
// 不做网络请求，方便单测。
// ============================================================

/** 默认触发阈值（字符）：约相当于一万多 token 的中文上下文 */
export const DEFAULT_LIMIT_CHARS = 24000;

/** 压缩后默认保留最近几条原文 */
export const DEFAULT_KEEP_RECENT = 12;

/** 摘要自身最多多少字（压完还得留出空间给正常对话） */
export const SUMMARY_MAX_CHARS = 1200;

/** 送进摘要请求的原文上限（再长就只摘要前面这段，别把压缩本身搞成超长请求） */
const SUMMARY_INPUT_MAX = 16000;

/** 一条消息的纯文本（content 可能是字符串，也可能是多段数组） */
export function messageText(m) {
  if (!m) return '';
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : String((p && p.text) || ''))).join('');
  }
  return c == null ? '' : String(c);
}

/** 整段消息的字符数（粗估上下文大小，不做 token 精确计算） */
export function totalChars(messages) {
  let n = 0;
  for (const m of Array.isArray(messages) ? messages : []) n += messageText(m).length;
  return n;
}

/**
 * 判断要不要压、以及怎么拆。
 * @param {Array} messages 完整的 messages（system + 历史 + 本轮）
 * @param {object} [o]
 * @param {number} [o.limitChars] 阈值字符数，0 / 非法 = 关闭压缩
 * @param {number} [o.keepRecent] 保留最近几条原文
 * @returns {null | {system:Array, older:Array, recent:Array}} null = 不需要压
 */
export function planCompress(messages, { limitChars = DEFAULT_LIMIT_CHARS, keepRecent = DEFAULT_KEEP_RECENT } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number(limitChars);
  if (!Number.isFinite(limit) || limit <= 0) return null; // 0 = 关闭
  if (totalChars(list) <= limit) return null; // 还没到阈值
  const system = list.filter((m) => m && m.role === 'system');
  const rest = list.filter((m) => !m || m.role !== 'system');
  const keep = Math.max(1, Math.min(60, Math.round(Number(keepRecent) || DEFAULT_KEEP_RECENT)));
  if (rest.length <= keep) return null; // 没有可压的（全是最近消息）

  let cut = rest.length - keep;
  // 不能把 assistant(tool_calls) 和它的 tool 结果拆到两边，否则服务商会直接拒掉整个请求
  while (cut > 0) {
    const firstKept = rest[cut];
    const lastOlder = rest[cut - 1];
    const orphanTool = firstKept && firstKept.role === 'tool';
    const danglingCalls = lastOlder && Array.isArray(lastOlder.tool_calls) && lastOlder.tool_calls.length > 0;
    if (!orphanTool && !danglingCalls) break;
    cut -= 1;
  }
  if (cut <= 0) return null;

  return { system, older: rest.slice(0, cut), recent: rest.slice(cut) };
}

/**
 * 拼给模型的摘要请求。只要要点，不要寒暄和 markdown。
 * @param {Array} older 要被压缩掉的消息
 * @param {number} [maxChars] 摘要长度上限
 */
export function buildSummaryPrompt(older, maxChars = SUMMARY_MAX_CHARS) {
  const lines = (Array.isArray(older) ? older : []).map((m) => {
    const role = m && m.role;
    const who = role === 'user' ? '对方' : role === 'assistant' ? '自己' : role === 'tool' ? '工具结果' : '记录';
    return `${who}：${messageText(m)}`;
  }).join('\n');
  return `下面是你和对方较早的一段对话。请压缩成要点，供后面的对话继续参考。
要求：
1. 保留事实、约定、称呼、偏好，以及还没做完的事；丢掉寒暄、重复和过程性废话。
2. 只输出要点本身，不要解释、不要 markdown、不要写"以下是摘要"。
3. 不超过 ${maxChars} 字。

${lines.slice(0, SUMMARY_INPUT_MAX)}`;
}

/**
 * 把摘要拼回消息列表：摘要并进 system，其余保留最近的原文。
 * 摘要为空（模型没给 / 调用失败）时退化成「较早部分已省略」，不会把上下文留成空的。
 */
export function applySummary(plan, summary, { maxChars = SUMMARY_MAX_CHARS } = {}) {
  const text = String(summary || '').trim().slice(0, maxChars);
  const system = (plan.system || []).map((m) => ({ ...m }));
  const note = text
    ? `【更早对话摘要】（较早的 ${plan.older.length} 条已压缩）\n${text}`
    : `【更早对话摘要】较早的 ${plan.older.length} 条因上下文过长已省略；需要细节时用 read_history 查。`;
  const idx = system.findIndex((m) => m && m.role === 'system');
  if (idx >= 0) system[idx] = { ...system[idx], content: `${messageText(system[idx])}\n\n${note}` };
  else system.push({ role: 'system', content: note });
  return [...system, ...plan.recent];
}

/**
 * 上下文快满时压缩：超过阈值才动，把较早的对话压成要点塞回 system。
 * @param {object} o
 * @param {Array} o.messages 完整 messages
 * @param {number} [o.limitChars] 阈值（0 = 关闭）
 * @param {number} [o.keepRecent] 保留最近几条
 * @param {(prompt:string)=>Promise<string>} [o.summarize] 摘要函数（由调用方接模型）
 * @returns {Promise<{messages:Array, compressed:boolean, olderCount?:number, olderChars?:number, summaryChars?:number, afterChars?:number}>}
 */
export async function compressMessages({ messages, limitChars, keepRecent, summarize } = {}) {
  const plan = planCompress(messages, { limitChars, keepRecent });
  if (!plan) return { messages, compressed: false };
  const olderChars = totalChars(plan.older);
  let summary = '';
  if (typeof summarize === 'function') {
    try {
      summary = String((await summarize(buildSummaryPrompt(plan.older))) || '').trim();
    } catch (e) {
      // 整轮已经取消：照常抛出，让上层按"被打断"处理
      if (e && (e.name === 'AbortError' || /abort|取消/i.test(String((e && e.message) || '')))) throw e;
      summary = ''; // 摘要失败就退化成省略，别把正常回复一起搭进去
    }
  }
  const next = applySummary(plan, summary);
  return {
    messages: next,
    compressed: true,
    olderCount: plan.older.length,
    olderChars,
    summaryChars: summary.length,
    afterChars: totalChars(next),
  };
}

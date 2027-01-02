// ============================================================
// agentApproval.js - 高风险工具的操作审批门控
//
// 只对「把自己搞挂」的操作设闸：从 GitHub 更新、重启自身。
// 写文件 / 改文件 / 写笔记**不再**要主人点头——他既然已经开口让改，就是同意了，
// 再来一遍「确认」纯属折腾（2027-01 改）。
// **沙盒会话（ctx.sandbox）里一概不门控**（2027-01 再改）：那里面本来就只有她那点东西，
//   内核笼子/路径围栏管着她出不去，陌生人等她点"确认"纯属折腾。豁免在 agent.js 的 execTool 里判。
//   · 第一次调用不直接执行，返回「需要用户确认」，按会话暂存
//   · 下一轮用户明确回复「确认/同意/可以…」后，模型再次调用同一工具（参数一致）才放行
//   · 用户拒绝或换了话题，待确认操作自动失效；5 分钟过期
// ============================================================

import crypto from 'node:crypto';
import { BLOCKED_BASH_PATTERNS, GATED_BASH_PATTERNS } from './agentCodeTools.js';

export const APPROVAL_TTL_MS = 5 * 60 * 1000;

/** 一律需要确认的工具：只剩「更新/重启自身」这类会把自己搞挂的操作 */
const GATED_ACTIONS = new Set(['bot_update', 'bot_restart']);

/**
 * mc_command 的高危命令（类似 neruva 对 git push/reset、rm -r 等的门控）：
 * 停服、权限/封禁、批量改动世界数据、任意 execute 等改变服务器状态的命令。
 */
const GATED_MC_COMMAND = [
    /^\s*(?:stop|restart)\b/i,
    /\b(?:ban|ban-ip|pardon|whitelist|op|deop|kick|kill)\b/i,
    /\bdata\s+(?:modify|merge|remove)\b/i,
    /\b(?:fill|clone|setblock|execute|forceload)\b/i,
];

const pending = new Map(); // approvalKey -> { name, argsKey, args, at }

/** 稳定序列化参数（键排序后哈希），用于确认时比对是否是同一操作 */
export function actionKey(args) {
    try {
        const norm = (v) => {
            if (Array.isArray(v)) return v.map(norm);
            if (v && typeof v === 'object') {
                const out = {};
                for (const k of Object.keys(v).sort()) out[k] = norm(v[k]);
                return out;
            }
            return v;
        };
        return crypto.createHash('sha256').update(JSON.stringify(norm(args || {}))).digest('hex').slice(0, 32);
    } catch {
        return '';
    }
}

export function summarizeAction(name, args) {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'mc_command') return `控制台命令：${String(a.command || '').trim().slice(0, 120)}`;
    if (name === 'write_note') return `写入笔记「${String(a.name || '').trim()}」（${a.append ? '追加' : '覆盖'}）`;
    if (name === 'write_file') return `写入文件 ${String(a.path || '').trim()}`;
    if (name === 'edit_file') return `修改文件 ${String(a.path || '').trim()}`;
    if (name === 'run_bash') return `执行命令：${String(a.command || '').trim().slice(0, 120)}`;
    if (name === 'web_fetch') return `抓取网页 ${String(a.url || '').trim().slice(0, 120)}`;
    if (name === 'bot_update') return '从 GitHub 更新代码并重启';
    if (name === 'bot_restart') return '重启小钠自身';
    try {
        return `${name} ${JSON.stringify(a).slice(0, 120)}`;
    } catch {
        return String(name);
    }
}

/** 这个工具调用是否需要用户先确认 */
export function isGatedAction(name, args = {}) {
    if (GATED_ACTIONS.has(name)) return true;
    if (name === 'mc_command') {
        const cmd = String((args && args.command) || '').trim();
        return GATED_MC_COMMAND.some((re) => re.test(cmd));
    }
    if (name === 'run_bash') {
        const cmd = String((args && args.command) || '').trim();
        // 永久拦截的毁灭性命令不进入审批（执行器会直接拒绝）
        if (BLOCKED_BASH_PATTERNS.some((re) => re.test(cmd))) return false;
        return GATED_BASH_PATTERNS.some((re) => re.test(cmd));
    }
    return false;
}

/** 记忆里是否已有同一待确认操作（重复请求时不刷新时间，避免无限续期） */
export function requestApproval(key, name, args = {}) {
    const k = String(key || '');
    if (!k) return null;
    const now = Date.now();
    const prev = pending.get(k);
    const aKey = actionKey(args);
    if (prev && now - prev.at < APPROVAL_TTL_MS && prev.name === name && prev.argsKey === aKey) {
        return prev;
    }
    const rec = { name, argsKey: aKey, args, at: now };
    pending.set(k, rec);
    return rec;
}

export function getPendingApproval(key) {
    const k = String(key || '');
    const rec = pending.get(k);
    if (!rec) return null;
    if (Date.now() - rec.at > APPROVAL_TTL_MS) {
        pending.delete(k);
        return null;
    }
    return rec;
}

export function hasPendingApproval(key) {
    return !!getPendingApproval(key);
}

export function clearPendingApproval(key) {
    if (key) pending.delete(String(key));
}

/** 确认放行：必须是同一个工具 + 同一组参数；用后即删（一次性） */
export function consumeApproval(key, name, args = {}) {
    const k = String(key || '');
    const rec = getPendingApproval(k);
    if (!rec) return false;
    if (rec.name !== name || rec.argsKey !== actionKey(args)) return false;
    pending.delete(k);
    return true;
}

function normalizeReplyText(text) {
    return String(text || '')
        .replace(/^\s*@\S+\s*/, '')
        .replace(/^[\s，,。.!！?？~～]+|[\s，,。.!！?？~～]+$/g, '')
        .trim()
        .toLowerCase();
}

/** 用户是否明确同意执行待确认操作 */
export function isAffirmative(text) {
    const s = normalizeReplyText(text);
    if (!s) return false;
    return /^(?:确认|确定|同意|批准|允许|可以|好的?|行|继续|是的|对的?|嗯|确认执行|同意执行|可以执行|执行吧|ok|okay|yes|y)$/.test(s);
}

/** 用户是否明确拒绝了待确认操作 */
export function isNegative(text) {
    const s = normalizeReplyText(text);
    if (!s) return false;
    return /^(?:取消|算了|不要|不行|不|拒绝|别|别执行|否|不用了|no|n|cancel)$/.test(s);
}

/** 从本轮元数据行里取出用户正文（用于判断是否确认） */
export function userTextOf(metaLine) {
    const s = String(metaLine || '');
    const tag = '消息内容:[';
    const i = s.lastIndexOf(tag);
    if (i < 0) return s.trim();
    let body = s.slice(i + tag.length);
    const end = body.lastIndexOf(']');
    if (end >= 0) body = body.slice(0, end);
    body = body.trim();
    // 去掉「昵称: 」前缀（最多取第一个冒号前的短名字）
    const m = body.match(/^[^:：\n]{1,40}[:：]\s*([\s\S]*)$/);
    return (m ? m[1] : body).trim();
}

/** 测试用：清空全部待确认 */
export function resetApprovals() {
    pending.clear();
}

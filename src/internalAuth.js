// ============================================================
// internalAuth.js - Bot 核心内部 API 的令牌读写（仅本机回环使用）
//
// 令牌来源优先级：环境变量 BOT_INTERNAL_TOKEN > data/internal-token.json（首次自动生成）。
// 文件权限尽量设为 0600（Windows 上忽略该参数）。
// ============================================================
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ROOT } from './paths.js';

export const INTERNAL_TOKEN_HEADER = 'x-xiaona-internal';

export function tokenFile() {
  const dir = process.env.SAVE_DIR || path.join(ROOT, 'data');
  return path.join(dir, 'internal-token.json');
}

export function readInternalToken() {
  const env = String(process.env.BOT_INTERNAL_TOKEN || '').trim();
  if (env) return env;
  try {
    const raw = JSON.parse(fs.readFileSync(tokenFile(), 'utf8'));
    const t = String((raw && raw.token) || '').trim();
    if (t) return t;
  } catch { /* 还没有令牌文件 */ }
  return '';
}

/** 取当前令牌；不存在则生成并落盘（供 Bot 核心启动内部 API 时调用） */
export function ensureInternalToken() {
  const existing = readInternalToken();
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    const file = tokenFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ token, at: Date.now() }), { mode: 0o600 });
  } catch { /* 写不了文件也仍返回内存令牌，只是独立进程读不到 */ }
  return token;
}

/** 常量时间比较，避免按字节泄露 */
export function tokenEquals(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length || !x.length) return false;
  return crypto.timingSafeEqual(x, y);
}

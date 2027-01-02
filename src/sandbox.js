// ============================================================
// sandbox.js - 给「非所有者」用的封闭工作区
//
// 目的：普通用户在 QQ 里也能让小钠真的干活（读写文件、跑命令），
//   但只允许待在 data/sandbox 这一个目录里，出了这个目录一律拒绝。
//   · 目录：data/sandbox（可用 AGENT_SANDBOX_DIR 改）
//   · 容量：默认 8G（可用 AGENT_SANDBOX_MAX_MB 改）
//   · 命令：cwd 固定在沙盒内，绝对路径/~/.. 指向墙外的一律拒绝，毁灭性命令照旧拦
//
// 说明：这是"应用层围栏"（路径校验 + 配额 + 命令白名单式检查），
//   不是内核级隔离。所有者（owner）不走沙盒，保持原来的全目录权限。
// ============================================================
import fs from 'fs';
import path from 'path';
import { ROOT } from './paths.js';
import { BLOCKED_BASH_PATTERNS, GATED_BASH_PATTERNS } from './agentCodeTools.js';

/** 沙盒根目录（绝对路径） */
export const SANDBOX_DIR = path.resolve(process.env.AGENT_SANDBOX_DIR || path.join(ROOT, 'data', 'sandbox'));

/** 沙盒容量上限：默认 8G，可用 AGENT_SANDBOX_MAX_MB 覆盖 */
export const SANDBOX_MAX_BYTES = Math.max(64, Number(process.env.AGENT_SANDBOX_MAX_MB) || 8192) * 1024 * 1024;

/** 建目录（第一次用的时候才建，省得空目录躺在仓库里） */
export function ensureSandbox(dir = SANDBOX_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  return path.resolve(dir);
}

/** 这个绝对路径是否在沙盒里（含沙盒目录本身） */
export function isInsideSandbox(abs, dir = SANDBOX_DIR) {
  const base = path.resolve(dir);
  const target = path.resolve(abs);
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 校验路径必须在沙盒里，返回绝对路径；越界直接抛错（要让人话能看懂） */
export function assertInsideSandbox(abs, dir = SANDBOX_DIR) {
  if (!isInsideSandbox(abs, dir)) {
    throw new Error(`只能动沙盒目录里的东西（${dir}），这个路径在墙外：${abs}`);
  }
  return path.resolve(abs);
}

/** 把用户/模型给的路径解析到沙盒里，并校验不越界 */
export function resolveInSandbox(p, dir = SANDBOX_DIR) {
  const raw = String(p || '').trim() || '.';
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    throw new Error('沙盒里没有家目录，用相对路径（如 out/a.txt）');
  }
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(dir, raw);
  return assertInsideSandbox(abs, dir);
}

/** 沙盒已用字节数（深度有限，避免大目录把事件循环卡死） */
export function usageBytes(dir = SANDBOX_DIR, maxEntries = 20000) {
  let total = 0;
  let seen = 0;
  const stack = [path.resolve(dir)];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (seen >= maxEntries) break;
      seen += 1;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* 文件刚好被删了，忽略 */ }
      }
    }
  }
  return total;
}

/** 剩余空间够不够再写这么多字节；不够就抛错 */
export function assertQuota(extraBytes = 0, { dir = SANDBOX_DIR, maxBytes = SANDBOX_MAX_BYTES } = {}) {
  const extra = Math.max(0, Number(extraBytes) || 0);
  const used = usageBytes(dir);
  if (used + extra > maxBytes) {
    const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;
    throw new Error(`沙盒装不下了：已用 ${mb(used)} / 上限 ${mb(maxBytes)}，这次还要 ${mb(extra)}。先删点旧文件再写。`);
  }
  return { used, maxBytes };
}

/** 命令里出现的「墙外路径」检查：绝对路径、~、.. 一律要求落在沙盒内 */
function findEscapingToken(cmd, dir) {
  const tokens = String(cmd || '')
    .split(/[\s;|&()<>"'`]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const t of tokens) {
    // 变量展开拿不准展开成什么，直接不许用
    if (t.includes('$')) return t;
    if (t === '..' || t.includes('../') || t.includes('..\\')) return t;
    if (t === '~' || t.startsWith('~/')) return t;
    // Windows 盘符路径 / UNC
    if (/^[a-zA-Z]:[\\/]/.test(t) || t.startsWith('\\\\')) {
      if (!isInsideSandbox(path.resolve(t), dir)) return t;
      continue;
    }
    if (t.startsWith('/') && !t.startsWith('//')) {
      if (!isInsideSandbox(path.resolve(t), dir)) return t;
    }
  }
  return '';
}

/**
 * 沙盒里能不能跑这条命令：毁灭性命令永久拒绝，往外跑的路径拒绝，
 * 只有高风险改动的命令（git push、npm publish 之类）也拒绝——沙盒里没必要干这些。
 */
export function assertSandboxCommand(cmd, dir = SANDBOX_DIR) {
  const c = String(cmd || '').trim();
  if (!c) throw new Error('需要提供 command');
  for (const pat of BLOCKED_BASH_PATTERNS) {
    if (pat.test(c)) throw new Error('已拒绝：这条命令太危险（沙盒里也不许跑）');
  }
  for (const pat of GATED_BASH_PATTERNS) {
    if (pat.test(c)) throw new Error('已拒绝：改仓库/发版类命令不能在这里跑');
  }
  const escape = findEscapingToken(c, dir);
  if (escape) throw new Error(`已拒绝：命令里带了沙盒外面的路径「${escape}」`);
  return c;
}

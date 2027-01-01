// ============================================================
// mediaSegments.js - AI 发送富媒体（表情 / 图片 / 视频 / 文件 / 合并转发）的段构造
//
// 只做纯构造与安全校验（路径白名单、大小上限、格式检查），不发网络请求；
// 真正的发送由 index.js 注入的 sendSegments / sendForward 回调完成。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';
import { buildForwardNodes, MAX_FORWARD_NODES } from './forward.js';

export const MEDIA_LIMITS = {
  image: 10 * 1024 * 1024,   // 10MB
  video: 20 * 1024 * 1024,   // 20MB（更大的请用 URL）
  file: 10 * 1024 * 1024,    // 10MB（更大的请用 URL）
};

/** 允许 AI 读取并发送的本地目录（相对项目根） */
const ALLOWED_MEDIA_DIRS = ['media', 'web/assets', 'data/maps', 'data/media', 'data/created'];

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 校验本地媒体文件路径：必须落在白名单目录内（防止把 .env 等本机敏感文件发到群里） */
export function resolveMediaFile(p, root = ROOT) {
  const raw = String(p || '').trim();
  if (!raw) throw new Error('缺少本地文件路径');
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`不是文件：${abs}`);
  const dirs = ALLOWED_MEDIA_DIRS.map((rel) => path.resolve(root, rel));
  if (!dirs.some((d) => isInside(abs, d))) {
    throw new Error('为了安全，本地媒体只能来自 media/、web/assets/、data/media/、data/maps/、data/created/ 目录');
  }
  return abs;
}

function sourceToData({ url, file }, label, limit, root) {
  const u = String(url || '').trim();
  if (u) {
    if (!/^https?:\/\//i.test(u)) throw new Error(`${label} url 必须是 http(s) 地址`);
    return { file: u, name: '' };
  }
  const p = String(file || '').trim();
  if (!p) throw new Error(`需要提供 ${label} 的 url 或 file`);
  const abs = resolveMediaFile(p, root);
  const st = fs.statSync(abs);
  if (st.size > limit) {
    throw new Error(`${label}太大（${(st.size / 1024 / 1024).toFixed(1)}MB，上限 ${(limit / 1024 / 1024).toFixed(0)}MB），请改用 URL 或压缩后再发`);
  }
  const buf = fs.readFileSync(abs);
  return { file: 'base64://' + buf.toString('base64'), name: path.basename(abs) };
}

/** QQ 小黄脸表情段（id 为 QQ 表情编号，如 14 微笑、178 斜眼笑） */
export function buildFaceSegment(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 0 || n > 999) throw new Error('表情 id 应为 0-999 的整数（QQ 小黄脸编号）');
  return { type: 'face', data: { id: String(n) } };
}

export function buildImageSegment(src = {}, { root = ROOT } = {}) {
  const d = sourceToData(src, '图片', MEDIA_LIMITS.image, root);
  return { type: 'image', data: { file: d.file } };
}

export function buildVideoSegment(src = {}, { root = ROOT } = {}) {
  const d = sourceToData(src, '视频', MEDIA_LIMITS.video, root);
  return { type: 'video', data: { file: d.file } };
}

export function buildFileSegment(src = {}, { root = ROOT, name = '' } = {}) {
  const d = sourceToData(src, '文件', MEDIA_LIMITS.file, root);
  const finalName = String(name || src.name || d.name || '').trim().slice(0, 120);
  const data = { file: d.file };
  if (finalName) data.name = finalName;
  return { type: 'file', data };
}

/** 合并转发条目规范化（最多 30 条，每条必须有文字） */
export function normalizeForwardEntries(messages, { selfUin = '' } = {}) {
  const arr = Array.isArray(messages) ? messages : [];
  if (!arr.length) throw new Error('合并转发至少需要一条消息');
  if (arr.length > MAX_FORWARD_NODES) throw new Error(`合并转发最多 ${MAX_FORWARD_NODES} 条`);
  const entries = [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i];
    if (!m || typeof m !== 'object') throw new Error(`第 ${i + 1} 条格式不对（应为 {name, qq, text}）`);
    const text = String(m.text ?? m.content ?? '').trim();
    if (!text) throw new Error(`第 ${i + 1} 条缺少 text`);
    const qq = String(m.qq ?? m.uin ?? '').trim();
    const uin = /^\d{5,14}$/.test(qq) ? qq : String(selfUin || '10000');
    entries.push({
      uin,
      name: String(m.name ?? m.nickname ?? '').trim() || uin,
      text: text.slice(0, 500),
    });
  }
  return entries;
}

export function buildForwardNodesForAi(messages, opts = {}) {
  return buildForwardNodes(normalizeForwardEntries(messages, opts));
}

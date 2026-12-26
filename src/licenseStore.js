// ============================================================
// licenseStore.js - 外部 App 卡密接口（已从 MC 服插件迁到机器人本机/外部设备）
//
// 接口：POST /app/license/activate | verify | deactivate
// 返回 JSON：{ valid, message, status, remaining, total }
//   status：0 正常 / 2 已吊销 / -1 卡密不存在；remaining/total 为 -1 表示不限次数
// 语义：activate 只登记设备不扣次数；verify 每次扣 1 次；deactivate 只解绑设备不扣次数。
// 安全：卡密只存归一化（去掉空格/连字符、转大写）后的 SHA-256 哈希；
//       可选 App Key（.env LICENSE_APP_KEY，请求头 X-App-Key）；按 IP / 卡密每分钟限流。
// ============================================================
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ROOT } from './paths.js';
import { logger } from './logger.js';

function filePath() {
  return process.env.LICENSE_FILE ? path.resolve(process.env.LICENSE_FILE) : path.join(ROOT, 'data', 'licenses.json');
}
const UNLIMITED = -1;
const STATUS_OK = 0;
const STATUS_REVOKED = 2;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GROUP_LEN = 4;
const GROUP_COUNT = 4;

let cache = null;

function load() {
  if (cache) return cache;
  cache = {};
  try {
    const file = filePath();
    if (!fs.existsSync(file)) return cache;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const codes = raw && raw.codes;
    if (codes && typeof codes === 'object') {
      for (const [k, v] of Object.entries(codes)) {
        if (!v || typeof v !== 'object') continue;
        cache[k] = {
          hash: String(v.hash || k),
          createdAt: Number(v.createdAt) || 0,
          total: Number.isFinite(Number(v.total)) ? Number(v.total) : 0,
          used: Number(v.used) || 0,
          status: Number(v.status) || STATUS_OK,
          devices: Array.isArray(v.devices) ? v.devices.filter(Boolean) : [],
          note: String(v.note || ''),
        };
      }
    }
  } catch (e) {
    logger.warn(`[卡密] 读取 ${filePath()} 失败（按空库处理）：${e.message}`);
  }
  return cache;
}

function save() {
  try {
    const file = filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ codes: cache || {} }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    logger.warn(`[卡密] 保存 ${filePath()} 失败：${e.message}`);
  }
}

export function normalize(code) {
  return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function randomCode() {
  const parts = [];
  for (let g = 0; g < GROUP_COUNT; g++) {
    let s = '';
    for (let i = 0; i < GROUP_LEN; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
    parts.push(s);
  }
  return parts.join('-');
}

function remaining(e) {
  return e.total < 0 ? UNLIMITED : Math.max(0, e.total - e.used);
}

function lookup(code) {
  const key = sha256(normalize(code));
  if (!key || key === sha256('')) return null;
  return load()[key] || null;
}

function findDevice(e, id) {
  return (e.devices || []).find((d) => d && d.id === id) || null;
}

function touchDevice(e, dev) {
  if (!dev) return;
  const now = Date.now();
  let d = findDevice(e, dev);
  if (!d) {
    d = { id: dev, firstUsedAt: now, lastUsedAt: now };
    e.devices.push(d);
  }
  d.lastUsedAt = now;
}

/** 批量生成卡密，返回明文列表（只在此刻可见）；times < 0 表示不限次数 */
export function generate(times, count, note = '') {
  load();
  const n = Math.max(1, Math.min(Number(count) || 1, 1000));
  const total = Number(times) < 0 ? UNLIMITED : Math.max(0, Number(times) || 0);
  const now = Date.now();
  const plain = [];
  for (let i = 0; i < n; i++) {
    const code = randomCode();
    const hash = sha256(normalize(code));
    cache[hash] = {
      hash, createdAt: now, total, used: 0, status: STATUS_OK, devices: [], note: String(note || ''),
    };
    plain.push(code);
  }
  save();
  return plain;
}

export function revoke(code) {
  const e = lookup(code);
  if (!e) return false;
  e.status = STATUS_REVOKED;
  save();
  return true;
}

function result(valid, message, status, rem, total) {
  return { valid, message, status, remaining: rem, total };
}

export function activate(code, deviceId) {
  const dev = String(deviceId || '').trim();
  const e = lookup(code);
  if (!e) return result(false, '卡密不存在', -1, 0, 0);
  if (e.status === STATUS_REVOKED) return result(false, '卡密已被吊销', e.status, remaining(e), e.total);
  if (e.total >= 0 && e.used >= e.total) return result(false, '使用次数已用完', e.status, 0, e.total);
  touchDevice(e, dev);
  save();
  return result(true, 'ok', e.status, remaining(e), e.total);
}

export function verify(code, deviceId) {
  const dev = String(deviceId || '').trim();
  const e = lookup(code);
  if (!e) return result(false, '卡密不存在', -1, 0, 0);
  if (e.status === STATUS_REVOKED) return result(false, '卡密已被吊销', e.status, remaining(e), e.total);
  if (e.total >= 0 && e.used >= e.total) return result(false, '使用次数已用完', e.status, 0, e.total);
  e.used += 1;
  touchDevice(e, dev);
  save();
  return result(true, 'ok', e.status, remaining(e), e.total);
}

export function deactivate(code, deviceId) {
  const dev = String(deviceId || '').trim();
  const e = lookup(code);
  if (!e) return result(false, '卡密不存在', -1, 0, 0);
  if (e.status === STATUS_REVOKED) return result(false, '卡密已被吊销', e.status, remaining(e), e.total);
  e.devices = (e.devices || []).filter((d) => d && d.id !== dev);
  save();
  return result(true, 'ok', e.status, remaining(e), e.total);
}

export function list(limit = 200) {
  load();
  const max = limit <= 0 ? 200 : Math.min(limit, 1000);
  return Object.values(cache)
    .slice(0, max)
    .map((e) => ({
      id: String(e.hash || '').slice(0, 8),
      status: e.status === STATUS_REVOKED ? '已吊销' : '正常',
      remaining: remaining(e),
      total: e.total,
      devices: (e.devices || []).map((d) => String(d.id || '').slice(0, 12)).join(','),
    }));
}

export function stats() {
  load();
  const all = Object.values(cache);
  return {
    size: all.length,
    ok: all.filter((e) => e.status === STATUS_OK).length,
    exhausted: all.filter((e) => e.status === STATUS_OK && e.total >= 0 && e.used >= e.total).length,
    revoked: all.filter((e) => e.status === STATUS_REVOKED).length,
  };
}

// ---------- HTTP 接口 ----------
const ipHits = new Map();
const codeHits = new Map();
const RATE_MAP_LIMIT = 4096;

function intEnv(name, dflt) {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function allowRate(map, key, perMinute) {
  if (perMinute <= 0) return true;
  const now = Date.now();
  let q = map.get(key);
  if (!q) { q = []; map.set(key, q); }
  while (q.length && now - q[0] > 60000) q.shift();
  if (q.length >= perMinute) return false;
  q.push(now);
  return true;
}

function trimRates() {
  if (ipHits.size + codeHits.size < RATE_MAP_LIMIT) return;
  const now = Date.now();
  for (const [k, q] of ipHits) if (!q.length || now - q[q.length - 1] > 60000) ipHits.delete(k);
  for (const [k, q] of codeHits) if (!q.length || now - q[q.length - 1] > 60000) codeHits.delete(k);
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  return String((req.socket && req.socket.remoteAddress) || 'unknown');
}

function appKeyOk(got) {
  const want = String(process.env.LICENSE_APP_KEY || '').trim();
  if (!want) return true;
  const g = String(got || '').trim();
  if (!g) return false;
  const a = Buffer.from(want, 'utf8');
  const b = Buffer.from(g, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readRawBody(req, max = 65536) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= max) chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/** POST /app/license/activate|verify|deactivate（在 webui 的公开路由里调用） */
export async function handleLicenseHttp(req, res, url, sendJSON) {
  const fail = (code, message) => sendJSON(res, code, { valid: false, message });
  if (req.method !== 'POST') return sendJSON(res, 405, { valid: false, message: '只支持 POST' });
  const p = url.pathname.replace(/\/+$/, '');
  const action = p.slice(p.lastIndexOf('/') + 1);
  if (!['activate', 'verify', 'deactivate'].includes(action)) return fail(404, '未知接口');

  if (!appKeyOk(req.headers['x-app-key'])) return fail(401, 'App Key 无效');

  const ip = clientIp(req);
  trimRates();
  if (!allowRate(ipHits, 'ip:' + ip, intEnv('LICENSE_IP_PER_MINUTE', 20))) {
    return fail(429, '请求过于频繁，请稍后再试');
  }

  const raw = await readRawBody(req);
  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return fail(400, '请求体不是合法 JSON');
  }
  const code = String((body && body.code) || '').trim();
  const deviceId = String((body && body.deviceId) || '').trim();
  if (!code || !deviceId) return fail(400, '缺少 code 或 deviceId');
  if (code.length > 64 || deviceId.length > 128) return fail(400, '参数过长');

  if (!allowRate(codeHits, 'code:' + normalize(code), intEnv('LICENSE_CODE_PER_MINUTE', 10))) {
    return fail(429, '请求过于频繁，请稍后再试');
  }

  const r = action === 'activate' ? activate(code, deviceId)
    : action === 'verify' ? verify(code, deviceId)
      : deactivate(code, deviceId);
  if (r.valid && (action === 'activate' || action === 'deactivate')) {
    logger.info(`[卡密] ${action === 'activate' ? '激活' : '解绑'}成功 ip=${ip} device=${deviceId.slice(0, 12)}`);
  }
  return sendJSON(res, 200, r);
}

/** 测试用：清空内存缓存 */
export function _resetCache() {
  cache = null;
  ipHits.clear();
  codeHits.clear();
}

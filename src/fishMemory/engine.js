// ============================================================
// fishMemory/engine.js - 「鱼的记忆」核心引擎（移植自 Yuuyuko-uu/dsh-fish-memory）
//
// 原项目：https://github.com/Yuuyuko-uu/dsh-fish-memory
// 原作者：Yuuyuko-uu（许可证见同目录 LICENSE，分词语料见 词典-来源.txt）
// 本文件按小钠机器人的需要做了裁改：去掉 DSH 插件宿主 / Web UI / 档案导入 /
// 自动扩词 / 自更新，只保留核心的长期记忆存储、淡忘、证据召回与时间渲染。
// 具体改动见 NOTICE.md。
//
// 核心行为：
//   1. 存：每个人一份 JSON（data/fish-memory/<key>.json），每条带真实时间
//   2. 淡：鲜活度随时间衰减（半衰期随重要度变化，长期事实不淡）
//   3. 取：按当前消息里的实词与稀有度算证据，再结合鲜活度/重要度/情绪排序，
//      只挑真正相关的几条（不硬凑、不把整库塞进上下文）
//   4. 注：每条都带「今天 / 昨天 / 3 天前 / 去年 09-17」这样的相对时间
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomicSync } from './atomicFile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = 86400000;
const TZ_OFFSET = -new Date().getTimezoneOffset() * 60000;

const DEFAULT_POLICY = {
  baseHalfLifeDays: 30,
  emotionHalfLifeDays: 7,
  baselineWeight: 0.55,
  activationWeight: 0.25,
  importanceWeight: 0.15,
  emotionWeight: 0.05,
  threshold: 0.3,
  maxItems: 6,
  maxChars: 800,
  dailyQuota: 8,
  rarityK: 0.8,
  queryGate: 0.8,
  unknownActivation: 0.5,
  repeatWindow: 15,
  factCap: 1,
};

let STORE_DIR = '';
let MAX_LONGTERM = 50;

function clampNum(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function initFishMemory(dir, opts = {}) {
  STORE_DIR = String(dir || '');
  if (STORE_DIR) fs.mkdirSync(STORE_DIR, { recursive: true });
  MAX_LONGTERM = 50;
  if (Number.isFinite(Number(opts.maxLongterm)) && Number(opts.maxLongterm) > 0) {
    MAX_LONGTERM = Math.round(Number(opts.maxLongterm));
  }
  切词缓存.clear();
  词面缓存.clear();
  记忆词集缓存.clear();
  扩词集缓存.clear();
  稀有缓存 = { 指纹: '', df: null };
  说话尺.clear();
  最近注入.clear();
}

export function setFishMaxLongterm(n) {
  const v = Number(n);
  if (Number.isFinite(v) && v > 0) MAX_LONGTERM = Math.round(v);
}

function keyFile(key) {
  return path.join(STORE_DIR, String(key || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_') + '.json');
}

function blank() {
  return { version: 2, policy: { ...DEFAULT_POLICY }, memories: [], traces: [], deleted: [] };
}

function loadStore(key) {
  if (!STORE_DIR) return blank();
  try {
    const raw = JSON.parse(fs.readFileSync(keyFile(key), 'utf8'));
    return {
      version: 2,
      policy: { ...DEFAULT_POLICY, ...(raw && raw.policy && typeof raw.policy === 'object' ? raw.policy : {}) },
      memories: Array.isArray(raw && raw.memories) ? raw.memories : [],
      traces: Array.isArray(raw && raw.traces) ? raw.traces : [],
      deleted: Array.isArray(raw && raw.deleted) ? raw.deleted : [],
    };
  } catch {
    return blank();
  }
}

function saveStore(key, data) {
  if (!STORE_DIR) return;
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const file = keyFile(key);
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  } catch { /* 备份失败不影响写入 */ }
  if (data.traces.length > 100) data.traces = data.traces.slice(-100);
  writeFileAtomicSync(file, JSON.stringify(data, null, 2));
}

// ---------- 时间 ----------
function dayKey(t) {
  return new Date(new Date(t).getTime() + TZ_OFFSET).toISOString().slice(0, 10);
}
function hhmm(t) {
  const d = new Date(new Date(t).getTime() + TZ_OFFSET);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}
function mmdd(t) {
  const d = new Date(new Date(t).getTime() + TZ_OFFSET);
  return String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function dayIndex(t) {
  return Math.floor((new Date(t).getTime() + TZ_OFFSET) / DAY);
}

/** 相对时间：按日历天算，跨年带年份 */
export function relTime(at, now) {
  if (at === null || at === undefined || at === '') return '（没记时间）';
  const days = dayIndex(now) - dayIndex(at);
  if (!isFinite(days)) return '（时间认不出来）';
  if (days <= 0) return '今天 ' + hhmm(at);
  if (days === 1) return '昨天 ' + hhmm(at);
  if (days === 2) return '前天 ' + hhmm(at);
  if (days <= 14) return days + ' 天前（' + mmdd(at) + '）';
  if (days <= 60) return mmdd(at) + '（' + days + ' 天前）';
  const 今年 = new Date(new Date(now).getTime() + TZ_OFFSET).getUTCFullYear();
  const 那年 = new Date(new Date(at).getTime() + TZ_OFFSET).getUTCFullYear();
  if (那年 !== 今年) {
    const 差 = 今年 - 那年;
    if (差 === 1) return '去年 ' + mmdd(at);
    return 那年 + '-' + mmdd(at) + '（' + 差 + ' 年前）';
  }
  return mmdd(at) + '（' + Math.round(days / 30) + ' 个月前）';
}

// ---------- 分词与相关度 ----------
const HAN_STOPS =
  /(?:怎么样|叫什么|名字|名叫|叫|用户|什么|怎么|哪里|哪儿|现在|目前|当前|记得|记住|告诉|可以|请问|一下|来着|我们|你们|他们|她们|这个|那个|哪些|是否|有没有|我|你|他|她|它|的|了|着|过|是|有|在|把|被|和|与|及|或|这|那|哪|吗|呢|吧|啊|呀|得|地|个|只|件|请|也|都|就|很|再|还|要)/gu;
const HAN_STOPS单 = new RegExp('^' + HAN_STOPS.source + '$');
const EN_STOPS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'i', 'you', 'my', 'your', 'it', 'and', 'or', 'to', 'of', 'what', 'where', 'do', 'did', 'does']);
const normalize = (s) => String(s || '').normalize('NFKC').toLowerCase();

const 切词缓存 = new Map();
const 切词缓存上限 = 4000;
function 中文片段(s) {
  const clean = normalize(s);
  const out = [];
  for (const run of clean.match(/[\u4e00-\u9fa5]+/g) || []) {
    for (const part of run.split(HAN_STOPS)) if (part) out.push(part);
  }
  return out;
}

let 词表 = null;
let 词表最长 = 8;
function 装词表() {
  if (词表) return 词表;
  词表 = new Set();
  try {
    for (const l of fs.readFileSync(path.join(HERE, '词典.txt'), 'utf8').split('\n')) {
      const w = l.trim();
      if (w) 词表.add(w);
    }
  } catch {
    词表 = new Set();
  }
  if (词表.size) {
    词表最长 = 2;
    for (const w of 词表) if (w.length > 词表最长) 词表最长 = w.length;
    if (词表最长 > 12) 词表最长 = 12;
  }
  return 词表;
}

let 词频表 = null;
function 装词频() {
  if (词频表) return 词频表;
  词频表 = new Map();
  try {
    for (const l of fs.readFileSync(path.join(HERE, '词频.txt'), 'utf8').split('\n')) {
      const p = l.trim().split(/\s+/);
      if (p.length < 2) continue;
      const v = Number(p[1]);
      if (p[0] && Number.isFinite(v)) 词频表.set(p[0], v);
    }
  } catch {
    词频表 = new Map();
  }
  return 词频表;
}

export function 通用稀有(k) {
  const m = 装词频();
  if (!m.size) return 1;
  const v = m.get(k);
  if (v !== undefined) return v / 99;
  const 字们 = [...String(k || '')];
  if (字们.length <= 1) return 1;
  let mx = 0;
  for (const ch of 字们) {
    const cv = m.get(ch);
    mx = Math.max(mx, cv === undefined ? 1 : cv / 99);
  }
  return mx;
}
const 通用门槛 = 0.4;
const 算线索 = (k) => 通用稀有(k) >= 通用门槛;

const 扩词集缓存 = new Map();
const 扩词集上限 = 4000;
function 扩词集(m) {
  if (!Array.isArray(m && m.related) || !m.related.length) return null;
  const 原 = m.related.join('\u0001');
  const 有 = 扩词集缓存.get(原);
  if (有 !== undefined) return 有;
  const 整 = new Set();
  const 片 = new Set();
  for (const w of m.related) {
    const t = String(w || '').trim();
    if (!t) continue;
    整.add(t);
    const 块 = [...分词(t)];
    if (块.length > 1 && !块.some((p) => p.length === 1)) for (const p of 块) 片.add(p);
  }
  const 出 = { 整, 片 };
  if (扩词集缓存.size >= 扩词集上限) 扩词集缓存.clear();
  扩词集缓存.set(原, 出);
  return 出;
}

function 老分词(s) {
  const out = new Set();
  const clean = normalize(s);
  for (const m of clean.matchAll(/[a-z0-9]{2,}/g)) {
    if (!EN_STOPS.has(m[0])) out.add(m[0]);
  }
  for (const part of 中文片段(s)) {
    const chars = [...part];
    if (chars.length <= 2) out.add(part);
    else for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

function 分词(s) {
  const 表 = 装词表();
  if (!表.size) return 老分词(s);
  const out = new Set();
  const clean = normalize(s);
  for (const m of clean.matchAll(/[a-z0-9]{2,}/g)) {
    if (!EN_STOPS.has(m[0])) out.add(m[0]);
  }
  for (const run of clean.match(/[\u4e00-\u9fa5]+/g) || []) {
    let i = 0;
    while (i < run.length) {
      let 长 = 0;
      const 上限 = Math.min(词表最长, run.length - i);
      for (let n = 上限; n >= 1; n--) {
        if (表.has(run.slice(i, i + n))) {
          长 = n;
          break;
        }
      }
      const w = 长 === 0 ? run[i] : run.slice(i, i + 长);
      if (!(w.length === 1 && HAN_STOPS单.test(w))) out.add(w);
      i += 长 === 0 ? 1 : 长;
    }
  }
  return out;
}

function tokenize(s) {
  const 原文 = String(s || '');
  const 有 = 切词缓存.get(原文);
  if (有 !== undefined) return 有;
  const out = 分词(s);
  if (切词缓存.size >= 切词缓存上限) 切词缓存.clear();
  切词缓存.set(原文, out);
  return out;
}

/** 词表里没有的专有名词（连续单字串 2~4 字）补成线索，不改缓存里的原始 Set */
function 补专名(集, s) {
  try {
    集 = new Set(集);
    const 文 = normalize(String(s || ''));
    const 是单 = (ch) => 集.has(ch) && String(ch).length === 1;
    for (let 起 = 0; 起 < 文.length; 起++) {
      for (let 长 = 2; 长 <= 4 && 起 + 长 <= 文.length; 长++) {
        const 串 = 文.slice(起, 起 + 长);
        if (集.has(串)) continue;
        let 全单 = true;
        for (const ch of 串) {
          if (!是单(ch)) { 全单 = false; break; }
        }
        if (全单) 集.add(串);
      }
    }
  } catch { /* 补专名失败不影响召回 */ }
  return 集;
}

function 切词(s) {
  return 补专名(tokenize(s), s);
}

const 词面缓存 = new Map();
const 词面缓存上限 = 4000;
function 词面(m) {
  const 原文 =
    String((m && m.text) || '') + ' ' + ((m && m.tags) || []).join(' ') + ' ' +
    (Array.isArray(m && m.related) ? m.related.join(' ') : '');
  const 有 = 词面缓存.get(原文);
  if (有 !== undefined) return 有;
  const t = normalize(原文);
  if (词面缓存.size >= 词面缓存上限) 词面缓存.clear();
  词面缓存.set(原文, t);
  return t;
}

const 记忆词集缓存 = new Map();
const 记忆词集上限 = 4000;
function 记忆词集(m) {
  const 原文 =
    String((m && m.text) || '') + ' ' + ((m && m.tags) || []).join(' ') + ' ' +
    (Array.isArray(m && m.related) ? m.related.join(' ') : '');
  const 有 = 记忆词集缓存.get(原文);
  if (有 !== undefined) return 有;
  const s = 切词(原文);
  if (记忆词集缓存.size >= 记忆词集上限) 记忆词集缓存.clear();
  记忆词集缓存.set(原文, s);
  return s;
}

let 稀有缓存 = { 指纹: '', df: null };
function 稀有表(memories) {
  let 指纹 = String(memories.length);
  for (const m of memories) 指纹 += ',' + String(m && m.text ? m.text.length : 0) + '.' + String(m && m.tags ? m.tags.length : 0);
  if (稀有缓存.df && 稀有缓存.指纹 === 指纹) return 稀有缓存.df;
  const df = new Map();
  for (const m of memories) {
    for (const k of tokenize(词面(m))) df.set(k, (df.get(k) || 0) + 1);
  }
  df.总条数 = memories.length;
  df.顶 = Math.log((memories.length + 1) / 2);
  稀有缓存 = { 指纹, df };
  return df;
}

const 稀有度 = (df, k) => {
  if (!(df.总条数 > 1)) return df.size ? 1 : 0;
  if (!(df.顶 > 0)) return 0;
  const v = Math.log((df.总条数 + 1) / ((df.get(k) || 0) + 1)) / df.顶;
  return v > 1 ? 1 : v > 0 ? v : 0;
};

// ---------- 说话尺（这个人平时怎么说话，用于压低「在吗」这类高频词） ----------
const 说话尺 = new Map();
function 拿尺(key) {
  const k = String(key || '');
  let r = 说话尺.get(k);
  if (!r) {
    r = { n: 0, df: new Map() };
    说话尺.set(k, r);
  }
  return r;
}

/** 记一句这个人说过的话（用于计算「说话稀有度」和问句门槛） */
export function noteUserSpeech(key, text) {
  const s = String(text || '').trim();
  if (!s || s.length > 1000) return;
  const r = 拿尺(key);
  r.n += 1;
  for (const k of tokenize(s)) r.df.set(k, (r.df.get(k) || 0) + 1);
}

function 问句信息量(key, query, df) {
  const r = 拿尺(key);
  if (r.n < 20) return Infinity;
  const 顶 = Math.log(r.n + 1);
  if (!(顶 > 0)) return Infinity;
  let v = 0;
  for (const k of 切词(query)) {
    if (!df.get(k)) continue;
    v += Math.log((r.n + 1) / ((r.df.get(k) || 0) + 1));
  }
  return v / 顶;
}

const TIME_CUES = [
  { re: /今天|今日|今儿/, from: 0, to: 0 },
  { re: /昨天|昨日|昨晚/, from: 1, to: 1 },
  { re: /前天/, from: 2, to: 2 },
  { re: /这几天|最近|前几天|这一阵|前阵子/, from: 0, to: 7 },
  { re: /上周|上星期/, from: 7, to: 14 },
];
const 时间加权 = 1.3;
function timeCueRange(query) {
  for (const c of TIME_CUES) if (c.re.test(query)) return c;
  return null;
}

/** 鲜活度：0~1，越旧越淡；长期事实（stable_profile）不淡 */
export function 鲜活度(m, policy, now) {
  const I = typeof m.importance === 'number' ? m.importance : 0;
  const H = (policy.baseHalfLifeDays || 30) * (1 + 2 * I);
  const 常数 = clampNum(typeof policy.unknownActivation === 'number' ? policy.unknownActivation : 1, 0, 1);
  if (m.category === 'stable_profile') return 常数;
  const 锚 = m.activationAnchor || m.at || m.createdAt || m.importAt || null;
  const 锚ms = 锚 ? Date.parse(锚) : NaN;
  if (!isFinite(锚ms)) return 常数;
  const daysA = Math.max(0, (now - 锚ms) / DAY);
  const A0 = typeof m.activation0 === 'number' && isFinite(m.activation0) ? clampNum(m.activation0, 0, 1) : 1;
  return A0 * Math.pow(2, -daysA / H);
}

function evaluate(m, query, now, policy, 尺) {
  const I = typeof m.importance === 'number' ? m.importance : 0;
  const atMs = m.at ? Date.parse(m.at) : null;
  const days = atMs ? Math.max(0, (now - atMs) / DAY) : 0;
  const qKeys = 尺 && 尺.问句词 ? 尺.问句词 : [...切词(query)];
  const mText = 词面(m);
  const m词集 = 记忆词集(m);

  const 说话稀有 = (k) => {
    const r = 尺 && 尺.说话;
    if (!r || !(r.n >= 20)) return 1;
    const 顶 = Math.log(r.n + 1);
    if (!(顶 > 0)) return 1;
    const v = Math.log((r.n + 1) / ((r.df.get(k) || 0) + 1)) / 顶;
    return v > 0 ? (v > 1 ? 1 : v) : 0;
  };
  let s = 0;
  const β = 0.6;
  const 片价 = 0.8;
  const 扩 = 扩词集(m);
  let 命中数 = 0;
  let 命中长 = 0;
  for (const k of qKeys) {
    if (!m词集.has(k)) continue;
    命中数 += 1;
    命中长 += String(k).length;
    const 价 = !扩 ? 1 : 扩.整.has(k) ? 1 : 扩.片.has(k) ? 片价 : β;
    s += 稀有度(尺.df, k) * 说话稀有(k) * 价;
  }
  const K = typeof policy.rarityK === 'number' && policy.rarityK > 0 ? policy.rarityK : 1;
  let C = s / (s + K);
  if (query.trim().length >= 6 && qKeys.length > 0 && mText.includes(normalize(query).trim())) C = Math.max(C, 0.85);

  const A = 鲜活度(m, policy, now);
  const E =
    m.emotion === null || m.emotion === undefined
      ? 0
      : m.emotion * Math.pow(2, -days / policy.emotionHalfLifeDays);

  let P = C * (policy.baselineWeight + policy.activationWeight * A + policy.importanceWeight * I + policy.emotionWeight * E);
  const cue = timeCueRange(query);
  let timeHit = false;
  if (cue && m.at) {
    const md = Math.floor((now - Date.parse(m.at)) / DAY);
    if (md >= cue.from && md <= cue.to) {
      timeHit = true;
      P *= 时间加权;
    }
  }
  return { C, A, E, I, P, days, timeHit, s, hitN: 命中数, hitLen: 命中长 };
}

// ---------- 相似度 / 事实键 / 作废 ----------
function 词集(s) {
  return 切词(s);
}
function 像度(片段A, 片段B) {
  if (!片段A || !片段B || !片段A.size || !片段B.size) return 0;
  const 小 = 片段A.size <= 片段B.size ? 片段A : 片段B;
  const 大 = 小 === 片段A ? 片段B : 片段A;
  if (小.size < 3) return 0;
  let 交 = 0;
  for (const x of 小) if (大.has(x)) 交++;
  return 交 / 小.size;
}
const 真重复门槛 = 0.85;
const 召回重复门槛 = 0.8;

function 标作废(m, 被谁, 为什么) {
  if (!m || m.已被取代) return false;
  m.已被取代 = { 被谁: String(被谁 || ''), 为什么: String(为什么 || ''), 作废于: new Date().toISOString() };
  return true;
}

function 归一键(k) {
  let s = String(k == null ? '' : k).trim();
  if (!s) return '';
  s = s.replace(/[．。｡]/g, '.').replace(/[：:]/g, '.').replace(/[｜|]/g, '.');
  s = s.replace(/\s+/g, '').toLowerCase();
  s = s.replace(/^[`'"「『[(（]+/, '').replace(/[`'"」』\])）]+$/, '');
  s = s.replace(/[/／>＞-]{1}(?=[^.]*$)/, '.');
  if (s.length > 24) s = s.slice(0, 24);
  return s;
}
const 万能词 = ['内容', '相关', '其他', '其它', '的事', '记录', '情况', '事项', '东西', '事情', '杂项', '各种', '综合'];
function 是万能键(k) {
  const t = 归一键(k);
  if (!t) return false;
  const 段 = t.split('.');
  if (段.length < 2) return false;
  return 万能词.indexOf(段[段.length - 1]) >= 0;
}

function 按键收敛(data, 被谁) {
  const 组 = new Map();
  for (const m of data.memories || []) {
    if (!m || m.已被取代) continue;
    const k = 归一键(m.事实键);
    if (!k || 是万能键(k)) continue;
    if (!组.has(k)) 组.set(k, []);
    组.get(k).push(m);
  }
  const 作废的 = [];
  for (const [k, 们] of 组) {
    if (们.length < 2) continue;
    const 时刻 = (m) => {
      const a = m.at ? Date.parse(m.at) : NaN;
      if (isFinite(a)) return a;
      const c = m.createdAt ? Date.parse(m.createdAt) : NaN;
      return isFinite(c) ? c : -Infinity;
    };
    们.sort((x, y) => 时刻(y) - 时刻(x));
    const 最新 = 们[0];
    const 最新刻 = 时刻(最新);
    for (let i = 1; i < 们.length; i++) {
      const 这刻 = 时刻(们[i]);
      if (这刻 === 最新刻 || 这刻 === -Infinity) continue;
      if (标作废(们[i], 被谁 || String(最新.id), '同一个「' + k + '」只留最新那条')) 作废的.push(String(们[i].id));
    }
  }
  return 作废的;
}

// ---------- 召回 ----------
export function 比召回(a, b) {
  const 舍 = (x) => Math.round((Number(x) || 0) * 1000) / 1000;
  const ca = 舍(a && a.s && a.s.C);
  const cb = 舍(b && b.s && b.s.C);
  if (cb !== ca) return cb - ca;
  const na = Number(a && a.s && a.s.hitN) || 0;
  const nb = Number(b && b.s && b.s.hitN) || 0;
  if (nb !== na) return nb - na;
  const la = Number(a && a.s && a.s.hitLen) || 0;
  const lb = Number(b && b.s && b.s.hitLen) || 0;
  if (lb !== la) return lb - la;
  return (Number(b && b.s && b.s.P) || 0) - (Number(a && a.s && a.s.P) || 0);
}

function 按字数收(rows, policy) {
  const 上限 = typeof policy.maxChars === 'number' && policy.maxChars > 0 ? policy.maxChars : 800;
  const selected = [];
  let 字数 = 0;
  for (const row of rows) {
    const n = String(row.m.text || '').length;
    if (selected.length > 0 && 字数 + n > 上限) {
      row.omission = 'budget';
      continue;
    }
    selected.push(row);
    字数 += n;
  }
  return { selected, 字数 };
}

const 最近注入 = new Map();
function 记一轮(key, 签) {
  const k = String(key || '');
  let s = 最近注入.get(k);
  if (!s) {
    s = { 轮: 0, 签: '', 见: new Map() };
    最近注入.set(k, s);
  }
  const t = String(签 || '').trim();
  if (t && t !== s.签) {
    s.签 = t;
    s.轮 += 1;
    if (s.见.size > 400) {
      for (const [id, 轮] of s.见) if (s.轮 - 轮 > 200) s.见.delete(id);
    }
  }
  return s.轮;
}
function 记给过(key, 轮, rows) {
  const k = String(key || '');
  let s = 最近注入.get(k);
  if (!s) {
    s = { 轮: 0, 签: '', 见: new Map() };
    最近注入.set(k, s);
  }
  if (轮 > s.轮) s.轮 = 轮;
  for (const r of rows) s.见.set(String(r.m.id), 轮);
}

function recall(key, data, query, now, opts) {
  const policy = data.policy;
  const 原句 = String((opts && opts.原句) || '').trim() || String(query || '');
  const memories = (Array.isArray(data.memories) ? data.memories : []).filter((m) => m && !m.refinedSkip && !m.已被取代);
  const df = 稀有表(memories);
  const r = 拿尺(key);
  const 尺 = { df, 说话: r };

  const 门槛 = typeof policy.queryGate === 'number' ? policy.queryGate : 0.8;
  let gate = null;
  if (门槛 > 0 && key) {
    const v = 问句信息量(key, query, df);
    if (v < 门槛) {
      return { selected: [], scored: [], 字数: 0, gate: { 信息量: Number(v.toFixed(2)), 门槛, 挡了: true } };
    }
    gate = { 信息量: Number(v.toFixed(2)), 门槛 };
  }

  const 稀有门 = Math.max(3, memories.length * 0.01);
  const q原始 = [...切词(query)];
  const q多字 = q原始.filter((k) => String(k).length > 1);
  const q全部 = q多字.length ? q多字 : q原始;
  const q过稀有 = q全部.filter((k) => {
    const d = df.get(k) || 0;
    return d > 0 && d <= 稀有门;
  });
  const q过通用 = q过稀有.filter(算线索);
  const 剩的能用 = q过通用.length >= 2 && q过通用.some((k) => 稀有度(df, k) > 0);
  const 非通用 = q全部.filter(算线索);
  const q留 = 剩的能用 ? q过通用 : (非通用.length ? 非通用 : q全部);
  尺.问句词 = q留.length ? q留 : q全部;

  const scored = memories.map((m) => ({ m, s: evaluate(m, query, now, policy, 尺) }));

  const 原词 = [...切词(原句)];
  const 原词实 = 原词.filter((k) => String(k).length > 1);
  const 原罕见 = 原词实.filter((k) => {
    const d = df.get(k) || 0;
    return d <= 稀有门 && 算线索(k);
  });
  const 事实门过 = (row) => {
    const m = row && row.m;
    if (!m || m.category !== 'stable_profile') return true;
    const 集 = 记忆词集(m);
    const 撞 = 原词实.filter((k) => 集.has(k));
    const 罕见撞 = 原罕见.filter((k) => 集.has(k));
    row.事实门 = { 撞, 罕见撞 };
    const 单点专名 = 撞.length === 1 && (df.get(撞[0]) || 0) === 0;
    return 罕见撞.length >= 1 && (撞.length >= 2 || 单点专名);
  };

  let picked = [];
  for (const row of scored) {
    if (row.s.C <= 0) row.omission = 'hard_gate';
    else if (row.s.C < policy.threshold) row.omission = 'below_threshold';
    else if (!事实门过(row)) row.omission = 'fact_unmatched';
    else picked.push(row);
  }
  picked.sort(比召回);
  if (!picked.length) {
    let 差点 = null;
    for (const row of scored) {
      if (row.omission !== 'below_threshold') continue;
      if (!(row.s.C >= policy.threshold * 0.75)) continue;
      if (!差点 || row.s.P > 差点.s.P) 差点 = row;
    }
    if (差点) {
      差点.omission = '';
      差点.差一点 = true;
      picked.push(差点);
    }
  }

  const 窗口 = Math.max(0, Number.isFinite(policy.repeatWindow) ? policy.repeatWindow : 15);
  const 本次轮 = Number(opts && opts.轮) || 0;
  if (窗口 > 0 && 本次轮 > 0) {
    const s = 最近注入.get(String(key || ''));
    if (s && s.见.size) {
      const 留 = [];
      for (const row of picked) {
        const 上次 = s.见.get(String(row.m.id));
        if (上次 !== undefined && 本次轮 - 上次 < 窗口) {
          row.omission = 'repeat';
          continue;
        }
        留.push(row);
      }
      picked = 留;
    }
  }

  const 分档 = [
    [0.6, policy.maxItems],
    [0.5, 4],
    [0.4, 3],
    [0, 1],
  ];
  const 带去重 = picked.map((row) => ({ row, 片段: 词集(row.m.text) }));
  const 去重后 = [];
  for (const x of 带去重) {
    let 是重复 = false;
    for (const y of 去重后) {
      if (像度(x.片段, y.片段) >= 召回重复门槛) {
        是重复 = true;
        break;
      }
    }
    if (是重复) {
      x.row.omission = 'duplicate';
      continue;
    }
    去重后.push(x);
  }
  const 全部行 = 去重后.map((x) => x.row);
  const 事实们 = 全部行.filter((r) => r.m && r.m.category === 'stable_profile');
  const 事件们 = 全部行.filter((r) => !(r.m && r.m.category === 'stable_profile'));
  const 最高事件分 = 事件们.length && 事件们[0].s ? 事件们[0].s.C : 0;
  const 事件本趟上限 = 事件们.length ? 分档.find(([线]) => 最高事件分 >= 线)[1] : 0;
  const 事件名额 = Math.min(事件本趟上限, policy.maxItems);
  const 事件进 = Math.min(事件们.length, 事件名额);
  const 事实上限 = Math.max(0, Number.isFinite(policy.factCap) ? policy.factCap : 1);
  let 事实名额 = 0;
  if (事实们.length && 事实上限 > 0 && 事件进 < policy.maxItems) {
    事实名额 = Math.min(事实上限, policy.maxItems - 事件进);
  }
  const 条数内 = 事件们.slice(0, 事件名额).concat(事实名额 ? 事实们.slice(0, 事实名额) : []);
  const { selected, 字数: 已用 } = 按字数收(条数内, policy);
  if (窗口 > 0 && 本次轮 > 0 && selected.length) 记给过(key, 本次轮, selected);

  const 按分排 = scored.slice().sort((a, b) => b.s.P - a.s.P || b.s.C - a.s.C);
  return { selected, scored: 按分排, 字数: 已用, gate };
}

function render(selected, now) {
  if (!selected.length) return '';
  const lines = selected.map((r) => {
    const body = String(r.m.text || '').trim();
    if (r.m.at) return '- ' + relTime(Date.parse(r.m.at), now) + '：' + body;
    if (r.m.category === 'stable_profile') return '- 一直：' + body;
    return '- ' + body;
  });
  return [
    '【你记得的事】',
    '下面是你们过去真实发生过的事。有时间的事会写在前面；**没写时间的，说明不知道是什么时候**。',
    '有时间就按那个时间说（「今天早上」「3 天前」），不要说成「发生过」这种没有时间的话；不知道就说不知道，别编。',
    '想不起来的事就说想不起来，不要编。',
    '',
    ...lines,
  ].join('\n');
}

// ---------- 对外：写入 / 强化 / 列 / 删 / 搜 ----------
function normForDedupe(s) {
  return String(s || '').replace(/[\s，。、！？,.!?]/g, '');
}

/**
 * 记一条长期记忆（AI 的 remember 工具与 #记住 命令共用）。
 * @param {string} key 记忆键（u:QQ号 / n:玩家名 / g:群号）
 * @param {{text:string, importance?:number, emotion?:number, tags?:string[], supersedes?:string, fact_key?:string, source?:string, related?:string[]}} input
 * @param {{quota?:boolean, maxLongterm?:number}} [opts]
 */
export function fishRemember(key, input = {}, opts = {}) {
  const 原始 = String(input && input.text ? input.text : '').trim();
  if (!原始) return { ok: false, message: '没记住（内容是空的）' };
  const text = 原始.slice(0, 1000);
  const data = loadStore(key);
  const policy = data.policy;
  const now = Date.now();

  if (opts.quota !== false) {
    const today = dayKey(now);
    const todayCount = data.memories.filter((m) => m.createdAt && dayKey(Date.parse(m.createdAt)) === today).length;
    if (todayCount >= policy.dailyQuota) {
      return { ok: false, message: '今天记满了（' + policy.dailyQuota + ' 条），明天再说。' };
    }
  }

  const nt = normForDedupe(text);
  for (const m of data.memories) {
    if (m.已被取代) continue;
    const a = normForDedupe(m.text);
    if (a && (a === nt || (a.length > 8 && nt.length > 8 && (a.includes(nt) || nt.includes(a))))) {
      const 旧A = 鲜活度(m, policy, now);
      const 新A = 旧A + 0.2 * (1 - 旧A);
      m.activation0 = Math.max(0, Math.min(1, 新A));
      m.activationAnchor = new Date(now).toISOString();
      m.reinforcedAt = new Date(now).toISOString();
      m.lastReinforcedDay = dayKey(now);
      m.reinforceCount = (typeof m.reinforceCount === 'number' ? m.reinforceCount : 0) + 1;
      saveStore(key, data);
      return {
        ok: true,
        id: m.id,
        reinforced: true,
        message: '这条记过了，已经把它记得更牢一点（第 ' + m.reinforceCount + ' 次）。',
      };
    }
  }

  const imp = typeof input.importance === 'number' && isFinite(input.importance)
    ? Math.max(0, Math.min(1, input.importance))
    : 0.5;
  const 新id = 'M' + now.toString(36) + Math.floor(Math.random() * 1000);
  const 作废的 = [];
  try {
    const 新词集 = 词集(text);
    for (const m of data.memories) {
      if (m.已被取代) continue;
      const 像 = 像度(新词集, 词集(String(m.text || '')));
      if (像 < 真重复门槛) continue;
      const 长比 = Math.min(text.length, String(m.text || '').length) / Math.max(text.length, String(m.text || '').length);
      if (长比 < 0.8) continue;
      if (标作废(m, 新id, '跟新记的几乎一样')) 作废的.push(String(m.id));
    }
  } catch { /* 查重失败不影响写入 */ }

  const 取代 = input.supersedes || input.取代;
  if (取代) {
    const 指 = String(取代).trim();
    const 找 = normForDedupe(指);
    let 最好 = null;
    let 最好像 = 0;
    for (const m of data.memories) {
      if (m.已被取代) continue;
      if (String(m.id) === 指) { 最好 = m; 最好像 = 1; break; }
      const a = normForDedupe(m.text);
      if (a && 找 && (a === 找 || (a.length > 6 && 找.length > 6 && (a.includes(找) || 找.includes(a))))) {
        最好 = m; 最好像 = 1; break;
      }
      const 像 = 像度(词集(指), 词集(String(m.text || '')));
      if (像 > 最好像) { 最好像 = 像; 最好 = m; }
    }
    if (最好 && 最好像 >= 0.5 && 标作废(最好, 新id, '新记的这条说它取代了它')) 作废的.push(String(最好.id));
  }

  const 键 = 归一键(input.fact_key || input.事实键 || '');
  const 新条 = {
    id: 新id,
    text,
    at: new Date(now).toISOString(),
    createdAt: new Date(now).toISOString(),
    category: imp >= 1 ? 'stable_profile' : 'event',
    importance: imp,
    emotion: typeof input.emotion === 'number' && isFinite(input.emotion) ? Math.max(0, Math.min(1, input.emotion)) : null,
    tags: Array.isArray(input.tags) ? input.tags.slice(0, 6).map(String) : [],
    source: input.source || '她自己记的',
    reinforcedAt: null,
    lastReinforcedDay: null,
    ...(Array.isArray(input.related) && input.related.length ? { related: input.related.slice(0, 12).map(String) } : {}),
    ...(键 ? { 事实键: 键 } : {}),
  };
  data.memories.push(新条);
  if (键) {
    try {
      for (const id of 按键收敛(data, 新id)) if (作废的.indexOf(id) < 0) 作废的.push(id);
    } catch { /* 收敛失败不影响本条写入 */ }
  }

  const 上限 = Number.isFinite(Number(opts.maxLongterm)) && Number(opts.maxLongterm) > 0
    ? Math.round(Number(opts.maxLongterm))
    : MAX_LONGTERM;
  while (data.memories.length > 上限) {
    // 丢掉最老的（按写入顺序），被取代的也一并清掉
    const dead = data.memories.findIndex((m) => m.已被取代);
    const idx = dead >= 0 && data.memories.length > 上限 ? dead : 0;
    const [gone] = data.memories.splice(idx, 1);
    if (gone) data.deleted.push({ id: String(gone.id), at: new Date(now).toISOString() });
  }

  saveStore(key, data);
  return {
    ok: true,
    id: 新id,
    message: '记下了（' + relTime(now, now) + '）。' +
      (作废的.length ? '顺手把 ' + 作废的.length + ' 条被这条取代的旧记忆标成「已被取代」（不再想起来，东西还留着）。' : ''),
  };
}

/** 列出某个人的有效长期记忆（按写入顺序），附时间与鲜活度 */
export function fishList(key, now = Date.now()) {
  const data = loadStore(key);
  return data.memories
    .filter((m) => m && !m.已被取代 && !m.refinedSkip)
    .map((m) => ({
      id: String(m.id),
      text: String(m.text || ''),
      t: m.createdAt ? Date.parse(m.createdAt) : m.at ? Date.parse(m.at) : 0,
      at: m.at || m.createdAt || null,
      createdAt: m.createdAt || m.at || null,
      importance: typeof m.importance === 'number' ? m.importance : 0.5,
      category: m.category || 'event',
      tags: Array.isArray(m.tags) ? m.tags : [],
      factKey: m.事实键 || '',
      source: m.source || '',
      freshness: 鲜活度(m, data.policy, now),
      when: m.at || m.createdAt ? relTime(Date.parse(m.at || m.createdAt), now) : '',
    }));
}

/** 列出全部（含已被取代的，供排查/测试） */
export function fishListAll(key, now = Date.now()) {
  const data = loadStore(key);
  return data.memories.map((m) => ({
    id: String(m.id),
    text: String(m.text || ''),
    at: m.at || m.createdAt || null,
    importance: typeof m.importance === 'number' ? m.importance : 0.5,
    superseded: !!m.已被取代,
    freshness: 鲜活度(m, data.policy, now),
  }));
}

export function fishHas(key) {
  const data = loadStore(key);
  return data.memories.some((m) => m && !m.已被取代 && !m.refinedSkip);
}

/** 按 1 起序号删除（与 #记忆 列表顺序一致） */
export function fishRemove(key, index) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 1) return false;
  const data = loadStore(key);
  const active = data.memories.filter((m) => m && !m.已被取代 && !m.refinedSkip);
  if (idx > active.length) return false;
  const target = active[idx - 1];
  data.memories = data.memories.filter((m) => m !== target);
  data.deleted.push({ id: String(target.id), at: new Date().toISOString() });
  saveStore(key, data);
  return true;
}

export function fishClear(key) {
  const data = loadStore(key);
  const had = data.memories.length > 0;
  if (had || STORE_DIR) {
    try { fs.rmSync(keyFile(key), { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(keyFile(key) + '.bak', { force: true }); } catch { /* ignore */ }
  }
  说话尺.delete(String(key || ''));
  最近注入.delete(String(key || ''));
  return had;
}

/** 按关键词搜索有效长期记忆（子串 + 分词，返回带鲜活度的条目） */
export function fishSearch(key, kw, now = Date.now()) {
  const q = normalize(String(kw || '').trim());
  if (!q) return [];
  const list = fishList(key, now);
  return list.filter((m) => {
    const hay = normalize(m.text + ' ' + (m.tags || []).join(' '));
    if (hay.includes(q)) return true;
    const qTokens = [...切词(q)];
    if (!qTokens.length) return false;
    const mTokens = 切词(m.text);
    return qTokens.some((t) => mTokens.has(t));
  });
}

export function fishPolicy(key) {
  return loadStore(key).policy;
}

/** 迁移旧的长期记忆（逐条写入，带原来的时间戳），返回新增条数 */
export function fishImportLegacy(key, rows) {
  const data = loadStore(key);
  const now = Date.now();
  let added = 0;
  for (const r of rows || []) {
    const text = String(r && r.text ? r.text : '').trim();
    if (!text) continue;
    const id = String((r && r.id) || 'M' + now.toString(36) + Math.floor(Math.random() * 1000));
    if (data.memories.some((m) => String(m.id) === id || normForDedupe(m.text) === normForDedupe(text))) continue;
    const ts = Number(r && r.t) || now;
    data.memories.push({
      id,
      text,
      at: new Date(ts).toISOString(),
      createdAt: new Date(ts).toISOString(),
      category: 'event',
      importance: 0.5,
      emotion: null,
      tags: [],
      source: '旧数据迁移',
      reinforcedAt: null,
      lastReinforcedDay: null,
    });
    added += 1;
  }
  if (added) saveStore(key, data);
  return added;
}

/**
 * 按当前消息召回相关长期记忆，返回可直接注入提示词的文本（无命中返回 ''）。
 * 同时记录召回 trace 与「刚给过」的轮次，避免同一段对话里反复注入同一条。
 * @param {string} key 记忆键
 * @param {string} query 当前这句用户消息
 * @param {{now?:number, turnText?:string}} [opts]
 */
export function fishRecall(key, query, opts = {}) {
  const q = String(query || '').trim();
  if (!q || !key) return { selected: [], text: '', gate: null };
  const data = loadStore(key);
  if (!data.memories.some((m) => m && !m.已被取代 && !m.refinedSkip)) {
    return { selected: [], text: '', gate: null };
  }
  const now = Number(opts.now) || Date.now();
  const 本次轮 = 记一轮(key, opts.turnText !== undefined ? opts.turnText : q);
  const { selected, scored, gate } = recall(key, data, q, now, { 原句: q, 轮: 本次轮 });

  // 只留最近 24 条进 trace，避免文件无限膨胀
  const 上一条 = data.traces[data.traces.length - 1];
  const 同一次 = 上一条 && 上一条.query === q.slice(0, 200) && Math.abs(now - Number(上一条.at || 0)) < 3000;
  const 这条 = {
    at: now,
    query: q.slice(0, 200),
    gate: gate ? gate.信息量 : null,
    gateLimit: gate ? gate.门槛 : null,
    picked: selected.map((r) => r.m.id),
    rows: scored.slice(0, 24).map((r) => ({
      id: r.m.id,
      C: Number(r.s.C.toFixed(3)),
      P: Number(r.s.P.toFixed(3)),
      omission: r.omission || null,
      timeHit: r.s.timeHit,
      status: r.omission ? null : 'assembled',
    })),
  };
  if (同一次) data.traces[data.traces.length - 1] = 这条;
  else data.traces.push(这条);
  try { saveStore(key, data); } catch { /* trace 落盘失败不影响召回 */ }

  return { selected, text: render(selected, now), gate };
}

export { DEFAULT_POLICY };

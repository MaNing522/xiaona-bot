// ============================================================
// webui.js - 响应式网页控制面板（Node 内置 http/https，无第三方依赖；HTTPS 代码保留，由 WEBUI_HTTPS 开关控制）
// 功能：SnowLuma / QQ 连接状态、授权管理、状态监控、日志流
// ============================================================
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import net from 'net';
import os from 'os';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { WebSocket, WebSocketServer } from 'ws';
import * as perm from './permission.js';
import { writeJsonAtomic, readJsonSafe } from './datafile.js';
import { renderCaptcha } from './captcha.js';
import { bot, logs, takeover, pushTakeoverMsg, getSendMsg, setTakeoverMode } from './state.js';
import { logger } from './logger.js';
import { isAiEnabled, balanceEndpoint, getProviderInfo } from './aiService.js';
import { isMcConnected, getGameBans, banPlayers, banEachPlayer, unbanEachPlayer, revokePunishments, getBridgeTarget, isMcConfigured, getPlayerPositions, getHomes, pluxSetPassword, getPlayers } from './mcbridge.js';
import { listProviders, getActiveId, saveProvider, deleteProvider, setActive } from './aiProviders.js';
import { isSearchEnabled, searchSettings } from './search.js';
import * as chatCfg from './chatSettings.js';
import * as convStats from './convStats.js';
import { qzoneStatus, postQzoneNow, normalizeQzone } from './qzone.js';
import { HELP_CMDS, TIERS } from './help.js';
import { config, reloadConfig, CONFIG_PATH } from './config.js';
import {
  bindingOverview, forceUnbind, clearUnbinds, banUser, unbanUser,
  deleteUnbind, restoreUnbind, getGameIdsOf, startBind, answerCaptcha, unbind as unbindSelf,
  forceBind,
} from './binding.js';
import { hasPassword, setPassword, verifyPassword, listAccounts, deletePassword } from './webAccounts.js';
import { ROOT } from './paths.js';
import { ensureTls, CERT_FILE } from './tls.js';
import { transcribe } from './asr.js';
import {
  listConversations as inboxList, getMessages as inboxMessages,
  markRead as inboxMarkRead, convName, setConvName,
} from './qqInbox.js';
import { isStandalone, coreMc, coreBridgeCall, getCoreSnapshot } from './coreRuntime.js';
import { coreRpc } from './internalClient.js';

const SNOWLUMA_DIR = path.join(ROOT, 'snowluma');
const WEB_DIR = path.join(ROOT, 'web', 'index.html');
const HOME_FILE = path.join(ROOT, 'web', 'home.html');
const WEB_ASSETS = path.join(ROOT, 'web', 'assets');
const HEAT_MARKS_FILE = path.join(ROOT, 'data', 'heatmap-marks.json');
// 所有网页共用的触摸兼容基线：去掉点击高亮、禁止双击缩放延迟、避免移动端自动放大文字
const TOUCH_CSS = `
*{-webkit-tap-highlight-color:transparent}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
button,a,input,select,textarea,label{touch-action:manipulation}
`;

// 各页共用的主题引导脚本：读 localStorage / 系统偏好，尽早写入 <html data-theme>，避免首屏闪白
const THEME_BOOT = `<script>
(function(){
  var t='';
  try{t=localStorage.getItem('xiaona-theme')||''}catch(e){}
  if(t!=='light'&&t!=='dark'){
    t=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
  }
  document.documentElement.setAttribute('data-theme',t);
})();
</script>`;

// 站内确认弹窗（替代浏览器原生 confirm，样式跟随主题）
const XN_CONFIRM_CSS = `
.xn-mask{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;
  padding:20px;background:rgba(0,0,0,.35);opacity:0;transition:opacity .16s}
.xn-mask.on{opacity:1}
.xn-dlg{width:100%;max-width:420px;padding:18px;border-radius:12px;background:var(--card);color:var(--txt);
  border:1px solid var(--line,var(--line-strong));box-shadow:0 12px 40px rgba(0,0,0,.28);
  transform:translateY(8px);transition:transform .16s}
.xn-mask.on .xn-dlg{transform:none}
.xn-msg{font-size:14.5px;line-height:1.7;white-space:pre-wrap;word-break:break-word}
.xn-acts{display:flex;gap:10px;margin-top:16px}
.xn-acts button{flex:1;margin:0}
`;
const XN_CONFIRM_JS = `
function xnConfirm(msg,opt){
  opt=opt||{};
  return new Promise(function(res){
    var mask=document.createElement('div');mask.className='xn-mask';
    var dlg=document.createElement('div');dlg.className='xn-dlg';
    var p=document.createElement('div');p.className='xn-msg';p.textContent=String(msg==null?'':msg);
    var acts=document.createElement('div');acts.className='xn-acts';
    var no=document.createElement('button');no.type='button';no.className='ghost';no.textContent=opt.cancelText||'取消';
    var ok=document.createElement('button');ok.type='button';ok.textContent=opt.okText||'确定';
    acts.appendChild(no);acts.appendChild(ok);dlg.appendChild(p);dlg.appendChild(acts);mask.appendChild(dlg);
    document.body.appendChild(mask);
    requestAnimationFrame(function(){mask.classList.add('on')});
    var done=false;
    function close(v){
      if(done)return;done=true;
      mask.classList.remove('on');
      document.removeEventListener('keydown',onKey);
      setTimeout(function(){mask.remove()},160);
      res(!!v);
    }
    function onKey(e){if(e.key==='Escape')close(false);else if(e.key==='Enter')close(true)}
    no.onclick=function(){close(false)};ok.onclick=function(){close(true)};
    mask.onclick=function(e){if(e.target===mask)close(false)};
    document.addEventListener('keydown',onKey);
    ok.focus();
  });
}
`;

// ---------- 热力图标记：按登录 QQ 分开存，互不可见 ----------
function loadHeatMarks() {
  const all = readJsonSafe(HEAT_MARKS_FILE, {});
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
}
/** 只保留必要字段，防止网页传奇怪的超大对象把数据文件写坏 */
function sanitizeHeatMarks(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  let total = 0;
  for (const [dim, arr] of Object.entries(input)) {
    if (typeof dim !== 'string' || dim.length > 64 || !Array.isArray(arr)) continue;
    const list = [];
    for (const m of arr) {
      if (total >= 2000) break;
      if (!m || typeof m !== 'object') continue;
      const x = Number(m.x);
      const z = Number(m.z);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const item = {
        t: m.t === 'c' ? 'c' : (m.t === 'b' ? 'b' : 'p'),
        x,
        z,
        id: typeof m.id === 'string' ? m.id.slice(0, 40) : '',
        name: typeof m.name === 'string' ? m.name.slice(0, 60) : '',
        color: /^#[0-9a-fA-F]{6}$/.test(String(m.color || '')) ? m.color : '#ff7a45',
      };
      if (item.t === 'c') item.r = Math.max(0, Number(m.r) || 0);
      if (item.t === 'b' && Array.isArray(m.pts)) {
        item.pts = m.pts
          .filter((p) => Array.isArray(p) && p.length >= 2
            && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
          .slice(0, 5000)
          .map((p) => [Number(p[0]), Number(p[1])]);
      }
      list.push(item);
      total += 1;
    }
    if (list.length) out[dim] = list;
  }
  return out;
}
// 网页 QQ：照搬 Stapxs QQ Lite 官方网页版的静态资源（原样保留它的绝对路径前缀，不改编译产物）
const SSQQ_DIR = path.join(ROOT, 'web', 'ssqq');
const SSQQ_PREFIX = '/Stapxs-QQ-Lite-2.0/';
// 网页 QQ 的 OneBot 反向代理目标：浏览器连同源 /ssqq/ws（不用带 token），服务端补 Authorization 再转给本机 OneBot
const ONEBOT_WS_URL = String(process.env.ONEBOT_WS || 'ws://127.0.0.1:3001').trim();
const ONEBOT_TOKEN = String(process.env.ONEBOT_TOKEN || '').trim();

// 面板协议：默认 HTTP；设 WEBUI_HTTPS=true 才启用 HTTPS（证书代码保留在 tls.js）
function useHttps() {
  return String(process.env.WEBUI_HTTPS || '').toLowerCase() === 'true';
}
// Cookie 的 Secure 只在 HTTPS 下加：HTTP 下加了浏览器会直接丢弃
function cookieSecure() {
  return useHttps() ? '; Secure' : '';
}

// OneBot 连接参数（与 index.js 保持一致；旧 NAPCAT_* 仍兼容）
const ONEBOT_WS = String(process.env.ONEBOT_WS || process.env.NAPCAT_WS || 'ws://127.0.0.1:3001').trim();

// WebUI 实际监听的端口（配置端口被占用时会自动顺延，这里记录真实值供状态页展示）
let webuiPort = 0;
export function getWebuiPort() {
  return webuiPort;
}

// 主人通知回调（由 index.js 注入，用于 QQ 通知主人审批）
let notifyOwner = null;
export function setOwnerNotifier(cb) {
  notifyOwner = cb;
}

// 网页直聊回调（由 index.js 注入：仅登录后的所有者可用，以所有者身份跑一轮私聊 AI）
let trialChat = null;
let trialReset = null;
export function setTrialChat(cb) {
  trialChat = cb;
}
// 试用会话不落盘：浏览器关闭（断开连接）时清空内存历史
export function setTrialReset(cb) {
  trialReset = cb;
}

// ---------- 独立面板模式：运行时能力转发到 Bot 核心内部 API ----------
// 同进程内嵌模式（默认）仍直接调用本地模块，行为与改造前一致。
function standalone() {
  return isStandalone();
}
function mcConnected() {
  return standalone() ? !!coreMc().connected : isMcConnected();
}
function mcConfigured() {
  return standalone() ? !!coreMc().configured : isMcConfigured();
}
function bridgeTarget() {
  if (!standalone()) return getBridgeTarget();
  const mc = coreMc();
  return { mode: String(mc.mode || ''), base: String(mc.base || '') };
}
function remoteBridge(fn, ...args) {
  return coreBridgeCall(fn, args);
}
async function apiGetPlayers(force = false) {
  return standalone() ? remoteBridge('getPlayers', force) : getPlayers(force);
}
async function apiGetPlayerPositions(since = 0) {
  return standalone() ? remoteBridge('getPlayerPositions', since) : getPlayerPositions(since);
}
async function apiGetGameBans() {
  return standalone() ? remoteBridge('getGameBans') : getGameBans();
}
async function apiBanPlayers(names, banned, reason = '') {
  return standalone() ? remoteBridge('banPlayers', names, banned, reason) : banPlayers(names, banned, reason);
}
async function apiBanEachPlayer(ids, banned, reason = '') {
  return standalone() ? remoteBridge('banEachPlayer', ids, banned, reason) : banEachPlayer(ids, banned, reason);
}
async function apiUnbanEachPlayer(names, reason = '') {
  return standalone() ? remoteBridge('unbanEachPlayer', names, reason) : unbanEachPlayer(names, reason);
}
async function apiRevokePunishments(ids, reason = '') {
  return standalone() ? remoteBridge('revokePunishments', ids, reason) : revokePunishments(ids, reason);
}
async function apiGetHomes(name) {
  return standalone() ? remoteBridge('getHomes', name) : getHomes(name);
}
async function apiPluxSetPassword(gameId, oldPassword, newPassword, allowRegister = false) {
  return standalone()
    ? remoteBridge('pluxSetPassword', gameId, oldPassword, newPassword, allowRegister)
    : pluxSetPassword(gameId, oldPassword, newPassword, allowRegister);
}

async function apiForceBind(qq, gameId) {
  return standalone() ? coreRpc('bindForce', [qq, gameId]) : forceBind(qq, gameId);
}
async function apiForceUnbind(qq, gameId) {
  return standalone() ? coreRpc('bindUnbind', [qq, gameId]) : forceUnbind(qq, gameId);
}
async function apiBanUser(qq, time, reason) {
  return standalone() ? coreRpc('bindBan', [qq, time, reason]) : banUser(qq, time, reason);
}
async function apiUnbanUser(qq) {
  return standalone() ? coreRpc('bindUnban', [qq]) : unbanUser(qq);
}
async function apiStartBind(qq, gameId) {
  if (!standalone()) return startBind(qq, gameId);
  const r = await coreRpc('bindStart', [qq, gameId]);
  if (r && r.pngBase64) {
    r.image = Buffer.from(String(r.pngBase64), 'base64');
    delete r.pngBase64;
  }
  return r;
}
async function apiAnswerCaptcha(qq, ans) {
  return standalone() ? coreRpc('bindAnswer', [qq, ans]) : answerCaptcha(qq, ans);
}
async function apiUnbindSelf(qq, gameId) {
  return standalone() ? coreRpc('bindUnbindSelf', [qq, gameId]) : unbindSelf(qq, gameId);
}
async function apiRestoreUnbind(qq, gameId, at) {
  return standalone() ? coreRpc('bindRestore', [qq, gameId, at]) : restoreUnbind(qq, gameId, at);
}
async function apiDeleteUnbind(qq, gameId, at) {
  return standalone() ? coreRpc('bindDeleteUnbind', [qq, gameId, at]) : deleteUnbind(qq, gameId, at);
}
async function apiClearUnbinds() {
  return standalone() ? coreRpc('bindClearUnbinds', []) : clearUnbinds();
}

async function apiInboxList() {
  return standalone() ? coreRpc('inboxList', []) : inboxList();
}
async function apiInboxMessages(key, after = 0) {
  return standalone() ? coreRpc('inboxMessages', [key, after]) : inboxMessages(key, after);
}
async function apiInboxMarkRead(key) {
  if (standalone()) await coreRpc('inboxMarkRead', [key]);
  else inboxMarkRead(key);
}
async function apiInboxSetName(key, name) {
  if (standalone()) await coreRpc('inboxSetName', [key, name]);
  else setConvName(key, name);
}

async function apiQzoneStatus() {
  return standalone() ? coreRpc('qzoneStatus', []) : qzoneStatus();
}
async function apiQzonePostNow() {
  return standalone() ? coreRpc('qzonePostNow', []) : postQzoneNow();
}
async function apiPermRequest(qq) {
  return standalone() ? coreRpc('permRequest', [qq]) : perm.requestAuth(qq);
}
async function apiTakeoverSet(key, mode) {
  return standalone() ? coreRpc('takeoverSet', [key, mode]) : { modes: { ...takeover.modes }, prev: setTakeoverMode(key, mode, 'gui') };
}
async function apiTakeoverSend(key, text) {
  return standalone() ? coreRpc('takeoverSend', [key, text]) : null;
}

// ---------- SnowLuma / QQ 连接状态 ----------
// SnowLuma 注入真实 QQ.exe；只有 QQ 登录成功后它才会监听 OneBot WS（默认 3001）。
// 所以「WS 端口在监听」≈「QQ 已登录且 SnowLuma 已就绪」，面板据此展示。
const ONEBOT_PORT = Number((ONEBOT_WS.match(/:(\d+)/) || [])[1] || 3001);

let slUp = false;
let slProbeAt = 0;

function probePort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

async function probeSnowLuma() {
  const now = Date.now();
  if (now - slProbeAt < 2000) return slUp; // 2s 缓存，避免高频探测
  slProbeAt = now;
  slUp = await probePort(ONEBOT_PORT);
  return slUp;
}

// QQ 客户端是否在跑（5 秒缓存）
// · Windows：tasklist 查 QQ.exe
// · Linux：QQ 跑在 SnowLuma 的 Docker 容器里，先看容器名，再退回 pgrep（兼容本机直跑）
let qqUp = false;
let qqProbeAt = 0;
function probeQQLinux(done) {
  execFile('docker', ['ps', '--filter', 'name=snowluma', '--format', '{{.Names}}'],
    { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (!err && String(stdout || '').trim()) return done(true);
      execFile('pgrep', ['-f', '([/ ]|^)[Qq][Qq]([ /]|$)'], { timeout: 3000 }, (e2, out2) => {
        done(!e2 && !!String(out2 || '').trim());
      });
    });
}
function probeQQ() {
  const now = Date.now();
  if (now - qqProbeAt < 5000) return Promise.resolve(qqUp);
  qqProbeAt = now;
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('tasklist', ['/FI', 'IMAGENAME eq QQ.exe', '/NH'], { windowsHide: true }, (err, stdout) => {
        qqUp = !err && /QQ\.exe/i.test(String(stdout || ''));
        resolve(qqUp);
      });
      return;
    }
    probeQQLinux((up) => { qqUp = up; resolve(qqUp); });
  });
}

/** SnowLuma 控制台端口（可在 snowluma/config/runtime.json 改） */
function snowlumaWebuiPort() {
  const d = readJsonSafe(path.join(SNOWLUMA_DIR, 'config', 'runtime.json'), null, 'runtime.json');
  const p = Number(d && d.webuiPort);
  return Number.isFinite(p) && p > 0 ? p : 5099;
}

async function connectionStatus() {
  const up = await probeSnowLuma();
  const slPort = snowlumaWebuiPort();
  return {
    snowlumaUp: up,
    qqRunning: await probeQQ(),
    botConnected: bot.connected,
    botError: bot.lastError || '',
    coreOnline: standalone() ? getCoreSnapshot().online : true,
    wsUrl: ONEBOT_WS,
    snowlumaWebui: `http://127.0.0.1:${slPort}`,
    snowlumaWebuiPort: slPort,
  };
}

/** 最新一份 SnowLuma 日志的末尾若干行（日志文件在 snowluma/logs/） */
function tailSnowlumaLog(maxLines = 80) {
  try {
    const dir = path.join(SNOWLUMA_DIR, 'logs');
    const files = fs.readdirSync(dir).filter((f) => /^snowluma-.*\.log$/.test(f)).sort();
    if (!files.length) return [];
    const file = path.join(dir, files[files.length - 1]);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

// ---------- HTTP 工具 ----------
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); }
    });
  });
}

// ---------- 全局设置的取值校正（AI / 记忆） ----------
/** AI 段：思考开关、思考强度白名单、上下文 5~100 条、上下文压缩阈值/保留条数、温度 0~2 */
function normalizeAi(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const effort = String(a.reasoningEffort || 'auto').trim().toLowerCase();
  const temp = Number(a.temperature);
  const ctx = Number(a.contextMessages);
  const runSec = Number(a.runTimeoutSec);
  const ctxChars = Number(a.contextChars);
  const ctxKeep = Number(a.contextKeep);
  return {
    thinking: a.thinking !== false,
    reasoningEffort: ['auto', 'low', 'high', 'max'].includes(effort) ? effort : 'auto',
    contextMessages: Number.isFinite(ctx) ? Math.min(100, Math.max(5, Math.round(ctx))) : 40,
    // 0 = 关闭上下文压缩；其余夹到 200000 字符以内
    contextChars: Number.isFinite(ctxChars) ? Math.min(200000, Math.max(0, Math.round(ctxChars))) : 24000,
    contextKeep: Number.isFinite(ctxKeep) ? Math.min(60, Math.max(4, Math.round(ctxKeep))) : 12,
    temperature: Number.isFinite(temp) ? Math.min(2, Math.max(0, temp)) : 0.7,
    runTimeoutSec: Number.isFinite(runSec) ? Math.min(600, Math.max(30, Math.round(runSec))) : 120,
  };
}

/** 记忆段：每人保留 5~100 条 */
function normalizeMemory(raw) {
  const m = raw && typeof raw === 'object' ? raw : {};
  const n = Number(m.maxUserMessages);
  return {
    maxUserMessages: Number.isFinite(n) ? Math.min(100, Math.max(5, Math.round(n))) : 40,
  };
}

/** 语音合成段：后端只认空 / xiaomi / edge，其余字段去掉首尾空白 */
function normalizeTts(raw) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const p = String(t.provider || '').trim().toLowerCase();
  return {
    provider: ['xiaomi', 'edge'].includes(p) ? p : '',
    xiaomiVoice: String(t.xiaomiVoice || '').trim(),
    voice: String(t.voice || '').trim(),
    rate: String(t.rate || '').trim(),
    volume: String(t.volume || '').trim(),
  };
}

/** 语音识别段：后端 mimo / local / custom，语言 auto / zh / en；其余字段原样保留 */
function normalizeAsr(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const p = String(a.provider || '').trim().toLowerCase();
  const lang = String(a.language || '').trim().toLowerCase();
  return {
    ...a,
    provider: ['mimo', 'local', 'custom'].includes(p) ? p : 'mimo',
    language: ['auto', 'zh', 'en'].includes(lang) ? lang : 'auto',
  };
}

// ---------- 网页设置与 .env 的对应关系 ----------
// 这些配置项如果已经在 .env 里写了（键存在），网页就显示 .env 的值、保存时写回 .env；
// .env 里没有对应键的，仍然按原方案存 config.json。
const ENV_BACKED = {
  rateLimit: {
    userCooldownMs: 'RL_USER_COOLDOWN_MS',
    userPerMinute: 'RL_USER_PER_MINUTE',
    userPerHour: 'RL_USER_PER_HOUR',
    userPerDay: 'RL_USER_PER_DAY',
    groupPerMinute: 'RL_GROUP_PER_MINUTE',
    groupPerHour: 'RL_GROUP_PER_HOUR',
    globalMaxConcurrent: 'RL_GLOBAL_CONCURRENT',
    globalPerMinute: 'RL_GLOBAL_PER_MINUTE',
    queueMax: 'RL_QUEUE_MAX',
    queueTimeoutMs: 'RL_QUEUE_TIMEOUT_MS',
    violationsToCooldown: 'RL_VIOLATIONS_TO_COOLDOWN',
    penaltyCooldownMs: 'RL_PENALTY_COOLDOWN_MS',
    floodWindowMs: 'RL_FLOOD_WINDOW_MS',
    floodCount: 'RL_FLOOD_COUNT',
    penaltyMuteMs: 'RL_PENALTY_MUTE_MS',
  },
  tts: {
    provider: 'TTS_PROVIDER',
    xiaomiVoice: 'TTS_XIAOMI_VOICE',
    voice: 'TTS_VOICE',
    rate: 'TTS_RATE',
    volume: 'TTS_VOLUME',
  },
  asr: {
    customUrl: 'ASR_CUSTOM_URL',
    customModel: 'ASR_CUSTOM_MODEL',
  },
};

/** 读 .env 里确实存在的键值（不存在的不返回） */
function readEnvValues() {
  const out = {};
  let raw;
  try { raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8'); } catch (e) { return out; }
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === '\'' && v.endsWith('\'')))) {
      v = v.slice(1, -1);
    } else {
      v = v.replace(/\s+#.*$/, ''); // 去掉未加引号值后面的行内注释
    }
    out[m[1]] = v;
  }
  return out;
}

/** 只改 .env 里已经存在的键，保留文件其它内容与换行风格 */
function writeEnvValues(updates) {
  const keys = Object.keys(updates);
  if (!keys.length) return true;
  const file = path.join(ROOT, '.env');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return false; }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const left = new Set(keys);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
    if (!m || !left.has(m[1])) continue;
    const key = m[1];
    let v = String(updates[key] ?? '');
    // 含空格 / # 的值加双引号，避免 dotenv 把后半段当注释
    if (/[\s#]/.test(v)) v = '"' + v.replace(/"/g, '\\"') + '"';
    lines[i] = key + '=' + v;
    left.delete(key);
  }
  if (left.size) return false; // 有键没找到就不写，避免“以为改了”
  try { fs.writeFileSync(file, lines.join(eol)); } catch (e) { return false; }
  for (const k of keys) process.env[k] = String(updates[k] ?? '');
  return true;
}

// ---------- 面板认证：QQ 号 + 密码 / QQ 验证码 + 图形人机验证 + 会话 Cookie ----------
// 面板能以机器人身份发消息、管理授权，公开到局域网后必须挡一层。
// 所有者（.env BOT_OWNER）登录后是完整管理面板；其他人（已绑定玩家/管理员）只能进 /me 管自己的绑定。
const PANEL_USER = process.env.WEBUI_USER || 'admin'; // 兼容旧版会话文件，不参与登录
// 密码只从 .env 读，代码里不留任何默认值：没配就直接拒绝启动（fail-closed），
// 避免出现"忘了配密码 → 面板用一个人所共知的默认密码裸奔"的情况
const PANEL_PASS = process.env.WEBUI_PASSWORD || '';
const SESSION_TTL = 24 * 60 * 60 * 1000;    // 登录有效期 24 小时（非正常退出也按这个保留）
const SESSION_FILE = path.join(ROOT, 'data', 'webui-sessions.json');
const CAPTCHA_TTL = 3 * 60 * 1000;         // 验证码 3 分钟
const CAPTCHA_AFTER_FAILS = 5;             // 连续输错密码达到这个次数后，才要求人机验证
const LOGIN_MAX_FAIL = 10;                 // 连续失败上限（含验证码错误），超过则封 5 分钟
const LOGIN_BLOCK_MS = 5 * 60 * 1000;      // 超过上限封 5 分钟
const QQ_CODE_TTL = 5 * 60 * 1000;         // QQ 登录验证码 5 分钟
const QQ_CODE_MAX_TRIES = 5;
const QQ_CODE_SEND_GAP = 60 * 1000;        // 同一 QQ 两次发送间隔
const QQ_CODE_MAX_PER_HOUR = 5;

// token → { qq, exp }。落盘保存：机器人重启、浏览器异常关闭（没点退出登录）都不会丢会话，
// 只有主动调用 /api/logout 或超过 24 小时才失效。
const sessions = new Map();
const preAuth = new Map();     // 预登录 id → { answer, exp }
const failLog = new Map();     // ip → { n, until }
const loginCodes = new Map();  // qq → { code, exp, tries }
const codeSendLog = new Map(); // qq → { at, hourAt, hourN }

// 启动时恢复上次的登录会话（只认格式正确且未过期的；旧版只有过期时间的会话归给所有者）
for (const [token, val] of Object.entries(readJsonSafe(SESSION_FILE, {}, 'webui-sessions.json') || {})) {
  if (!/^[0-9a-f]{64}$/.test(token)) continue;
  const exp = typeof val === 'object' && val ? Number(val.exp) : Number(val);
  if (!(exp > Date.now())) continue;
  const qq = typeof val === 'object' && val && val.qq ? String(val.qq) : String(process.env.BOT_OWNER || PANEL_USER);
  sessions.set(token, { qq, exp, code: !!(typeof val === 'object' && val && val.code) });
}

function saveSessions() {
  const obj = {};
  for (const [token, s] of sessions) obj[token] = { qq: s.qq, exp: s.exp, code: !!s.code };
  writeJsonAtomic(SESSION_FILE, obj);
}

function sweepAuth() {
  const now = Date.now();
  let changed = false;
  for (const [k, v] of sessions) if (now > v.exp) { sessions.delete(k); changed = true; }
  for (const [k, v] of preAuth) if (now > v.exp) preAuth.delete(k);
  for (const [k, v] of failLog) if (v.until && now > v.until) failLog.delete(k);
  for (const [k, v] of loginCodes) if (now > v.exp) loginCodes.delete(k);
  if (changed) saveSessions();
}

/** QQ 是否已绑定至少一个游戏ID */
function isBoundQq(qq) {
  try { return getGameIdsOf(qq).length > 0; } catch { return false; }
}

/** 能否用验证码登录：所有者、主人/管理员，或已绑定玩家（还必须在桥接群里，见 groupMember） */
function canLoginByCode(qq) {
  if (!/^\d{5,14}$/.test(qq)) return false;
  if (qq === String(process.env.BOT_OWNER || '').trim()) return true;
  const role = perm.role(qq);
  if (role === 'owner' || role === 'master' || role === 'admin') return true;
  return isBoundQq(qq);
}

// ---------- 群成员门槛：只有加入桥接群的用户才能登录面板 ----------
const BRIDGE_GROUP = String(process.env.MC_BRIDGE_GROUP || '').trim();
const MEMBER_TTL = 5 * 60 * 1000;   // 在群里：缓存 5 分钟，免得每次登录都打 OneBot
const NON_MEMBER_TTL = 60 * 1000;   // 不在群里：缓存 1 分钟，方便刚进群的人尽快登录
const memberCache = new Map();      // qq -> { ok, exp, error }

/** 是否为管理级角色（能用 /admin 子页面） */
function canAdmin(role) {
  return role === 'owner' || role === 'master' || role === 'admin';
}

/**
 * 查 QQ 是否在桥接群里（OneBot get_group_member_info）。
 * 未配置群 / 机器人没连上 / 查询失败都按“不能登录”处理（fail-closed）。
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
async function groupMember(qq) {
  if (!BRIDGE_GROUP) {
    return { ok: false, error: '面板还没配置桥接群（MC_BRIDGE_GROUP），暂时无法登录，请联系主人' };
  }
  const now = Date.now();
  const c = memberCache.get(qq);
  if (c && now < c.exp) return c.ok ? { ok: true } : { ok: false, error: c.error };
  const call = getSendMsg();
  if (!call) return { ok: false, error: '机器人还没连上 QQ，暂时无法验证群成员身份，请稍后再试' };
  try {
    const info = await call('get_group_member_info', {
      group_id: Number(BRIDGE_GROUP), user_id: Number(qq), no_cache: true,
    });
    const uid = info && (info.user_id != null ? info.user_id : (info.data && info.data.user_id));
    const ok = String(uid == null ? '' : uid) === String(qq);
    const error = ok ? '' : '只有在小钠的群里才能登录面板';
    memberCache.set(qq, { ok, exp: now + (ok ? MEMBER_TTL : NON_MEMBER_TTL), error });
    return ok ? { ok: true } : { ok: false, error };
  } catch (e) {
    logger.info(`[面板] 查询 QQ ${qq} 的群成员身份失败：${e && e.message ? e.message : e}`);
    return { ok: false, error: '无法确认群成员身份（机器人可能没连上 QQ），请稍后再试' };
  }
}

/**
 * 发登录验证码：优先临时会话（SnowLuma 的 send_temp_msg / OneBot 的 private+group_id），
 * 其次好友私聊；都失败时尽力试好友申请（send_friend_request，部分实现不支持）。
 * 好友申请留言有长度限制、且新申请会覆盖旧申请，所以验证码复用未过期的那一个、文案也压短。
 * @returns {Promise<{ok:boolean, action?:string, error?:Error}>}
 */
async function sendLoginCode(call, qq, fullText, shortText) {
  const attempts = [];
  const gid = String(BRIDGE_GROUP || '').trim();
  if (gid) {
    attempts.push(['send_temp_msg', { user_id: Number(qq), group_id: Number(gid), message: fullText }]);
    attempts.push(['send_private_msg', { user_id: Number(qq), group_id: Number(gid), message: fullText }]);
  }
  attempts.push(['send_private_msg', { user_id: Number(qq), message: fullText }]);
  attempts.push(['send_friend_request', { user_id: Number(qq), message: shortText, comment: shortText }]);
  let last = null;
  for (const [action, params] of attempts) {
    try {
      const r = await call(action, params);
      if (r && (r.status === 'failed' || (r.retcode != null && Number(r.retcode) !== 0))) {
        throw new Error(r.wording || r.message || `retcode=${r.retcode}`);
      }
      return { ok: true, action };
    } catch (e) {
      last = e;
    }
  }
  return { ok: false, error: last };
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * 登录限速按来源 IP 统计。
 * 默认只认 TCP 来源地址：X-Forwarded-For 是客户端可伪造的，盲信它等于让人随便绕过锁定。
 * 只有确实放在反向代理后面（nginx 等）才开 WEBUI_TRUST_PROXY=true。
 */
function clientIp(req) {
  if ((process.env.WEBUI_TRUST_PROXY || '') === 'true') {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || '';
}

// ---------- 扫描器防护：路径黑名单 + 按 IP 限速 ----------
// 只做拒绝和限流，不返回任何“反击”载荷。
const WEBUI_SCAN_PREFIXES = [
  '/wp-admin', '/wp-login', '/wp-content', '/wordpress', '/xmlrpc.php',
  '/phpmyadmin', '/pma', '/adminer', '/actuator', '/vendor',
  '/server-status', '/cgi-bin', '/solr', '/jenkins', '/manager/html',
  '/hnap1', '/gponform', '/boaform', '/druid', '/nacos', '/owa',
  '/autodiscover', '/ecp', '/remote/login', '/setup.cgi', '/config.php',
];
const webuiHits = new Map(); // ip → { at, n, warnedAt }

/** 常见的扫描器/后门探测路径；所有点文件（/.env、/.git 等）直接算扫描 */
function isScannerPath(pathname) {
  let p = String(pathname || '');
  try { p = decodeURIComponent(p); } catch { /* 解码失败就按原样判断 */ }
  p = p.toLowerCase();
  if (p === '/.well-known' || p.startsWith('/.well-known/')) return false; // ACME 验证要放行
  if (p.startsWith('/.')) return true;
  return WEBUI_SCAN_PREFIXES.some((x) => p === x || p.startsWith(x + '/'));
}

/**
 * 请求入口的统一防护：命中扫描路径返回 403，超出频率返回 429。
 * 未登录 60 次/分钟；已登录 600 次/分钟（热力图/网页 QQ 的轮询不能误伤）。
 * @returns {boolean} true 表示已经响应，调用方不要再走 route
 */
function webuiGuard(req, res, url) {
  const ip = clientIp(req) || 'unknown';
  const pathname = url ? url.pathname : '/';

  if (isScannerPath(pathname)) {
    const now = Date.now();
    const rec = webuiHits.get(ip) || { at: now, n: 0 };
    if (!rec.warnedAt || now - rec.warnedAt > 60000) {
      rec.warnedAt = now;
      logger.warn(`[面板] 扫描器拦截 ${ip} ${pathname}`);
    }
    webuiHits.set(ip, rec);
    sendJSON(res, 403, { error: 'forbidden' });
    return true;
  }

  // 探活接口不限速：更新看门狗和监控都靠它，误伤会导致回滚
  if (pathname === '/health') return false;

  const limit = sessionOf(req) ? 600 : 60;
  const now = Date.now();
  let rec = webuiHits.get(ip);
  if (!rec || now - rec.at >= 60000) {
    rec = { at: now, n: 0 };
    webuiHits.set(ip, rec);
  }
  rec.n += 1;
  if (rec.n > limit) {
    if (!rec.warnedAt || now - rec.warnedAt > 60000) {
      rec.warnedAt = now;
      logger.warn(`[面板] 限速 ${ip} ${pathname}（${limit} 次/分钟）`);
    }
    res.setHeader('Retry-After', '60');
    sendJSON(res, 429, { error: 'too many requests' });
    return true;
  }

  // 顺手清理过期记录，避免 Map 无限增长
  if (webuiHits.size > 5000) {
    for (const [k, v] of webuiHits) if (now - v.at > 120000) webuiHits.delete(k);
  }
  return false;
}

/** 固定时间比较，避免用长度/前缀逐步试出密码 */
function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/** 建立登录会话；返回给调用方统一发给前端。viaCode=用 QQ 验证码登录（可不输原密码改密码） */
function startSession(res, qq, ip, viaCode = false) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { qq, exp: Date.now() + SESSION_TTL, code: !!viaCode });
  saveSessions();
  res.setHeader('Set-Cookie', `xn_sess=${token}; Path=/; HttpOnly; SameSite=Lax${cookieSecure()}; Max-Age=${SESSION_TTL / 1000}`);
  logger.info(`🔓 面板登录成功 QQ ${qq}（${ip}）`);
  return { status: 200, body: { ok: true, qq, role: perm.role(qq), hasPassword: hasPassword(qq) } };
}

/** 取当前登录会话（含 QQ 与实时角色）；未登录/过期返回 null */
function sessionOf(req) {
  sweepAuth();
  const token = parseCookies(req).xn_sess;
  if (!/^[0-9a-f]{64}$/.test(token || '')) return null;
  const s = sessions.get(token);
  if (!s || Date.now() > s.exp) {
    if (sessions.delete(token)) saveSessions();
    return null;
  }
  return { qq: s.qq, exp: s.exp, code: !!s.code, role: perm.role(s.qq) };
}

/** 试用页客户端标识：按浏览器分配（会话级 Cookie，关掉浏览器即失效） */
const TRIAL_COOKIE = 'xn_tid';
function trialClientId(req, res) {
  let id = parseCookies(req)[TRIAL_COOKIE];
  if (!/^[0-9a-f]{32}$/.test(id || '')) {
    id = crypto.randomBytes(16).toString('hex');
    // 不设 Max-Age：会话级 Cookie，浏览器关闭即失效，试用历史随之被丢弃
    if (res && !res.headersSent) {
      res.setHeader('Set-Cookie', `${TRIAL_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax${cookieSecure()}`);
    }
  }
  return id;
}

function sendHtml(res, code, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/** 静态文件 Content-Type（网页 QQ 的编译产物只有这几种） */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** 把网页 QQ 的静态文件发出去；路径必须落在 web/ssqq 内（防 ../ 穿越） */
function serveSsqqFile(res, pathname) {
  const rel = pathname.startsWith(SSQQ_PREFIX)
    ? pathname.slice(SSQQ_PREFIX.length)
    : pathname.replace(/^\/ssqq\/?/, '');
  const file = path.resolve(SSQQ_DIR, ...decodeURIComponent(rel).split('/').filter(Boolean));
  if (!file.startsWith(SSQQ_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  // 编译产物文件名带 hash，可以长缓存；index.html 不快照，保证升级后立刻拿到新入口
  const cache = file.endsWith('index.html') ? 'no-store' : 'public, max-age=604800';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
  fs.createReadStream(file).pipe(res);
}

/** /assets/*：主页等公开静态图片（赞赏码等），只读、不需要登录 */
function serveAsset(res, pathname) {
  const rel = pathname.replace(/^\/assets\/?/, '');
  const file = path.resolve(WEB_ASSETS, ...decodeURIComponent(rel).split('/').filter(Boolean));
  if (!file.startsWith(WEB_ASSETS + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
  fs.createReadStream(file).pipe(res);
}

/** 该 IP 是否已连续输错到需要人机验证（达到阈值才要求） */
function captchaNeeded(ip) {
  const f = failLog.get(ip);
  return !!f && (f.n || 0) >= CAPTCHA_AFTER_FAILS;
}

function loginPage(msg = '', needCaptcha = false) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
${THEME_BOOT}
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#f0f2f5">
<title>小钠控制面板 · 登录</title>
<style>
${TOUCH_CSS}
:root{
  --bg:#f0f2f5; --card:#fff; --card2:#f5f7fa; --line:#e8ebf0;
  --txt:#1f2329; --sub:#8a919f; --accent:#1677ff; --danger:#ff4d4f; --radius:10px;
  --line-strong:#d9d9d9; color-scheme:light;
}
/* 暗色模式：跟随主面板左下角的切换（localStorage xiaona-theme） */
html[data-theme="dark"]{
  --bg:#141619; --card:#1c1f24; --card2:#23272e; --line:#2c313a;
  --txt:#e6e8eb; --sub:#98a0ac; --accent:#4096ff; --danger:#ff6b6b;
  --line-strong:#3a404b; color-scheme:dark;
}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;
  background:var(--bg);color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.card{width:360px;max-width:100%;padding:28px 26px;border-radius:var(--radius);
  background:var(--card);border:1px solid var(--line);box-shadow:0 2px 12px rgba(0,0,0,.06)}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}
.logo{width:40px;height:40px;border-radius:10px;display:grid;place-items:center;font-size:20px;flex:0 0 auto;
  background:linear-gradient(135deg,#1677ff,#4096ff);box-shadow:0 2px 8px rgba(22,119,255,.28)}
h1{margin:0;font-size:17px}
.sub{color:var(--sub);font-size:12px;line-height:1.5}
label{display:block;font-size:13px;color:var(--sub);margin:12px 0 5px}
input{width:100%;min-height:44px;padding:0 14px;border-radius:8px;border:1px solid var(--line-strong);
  background:var(--card);color:var(--txt);font-size:15px}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px rgba(22,119,255,.12)}
.row{display:flex;gap:10px;align-items:center;margin-top:8px}
.row input{flex:1}
.row img{height:44px;border-radius:8px;border:1px solid var(--line-strong);background:var(--card);cursor:pointer}
button{width:100%;margin-top:18px;min-height:46px;border:1px solid var(--accent);border-radius:8px;
  background:var(--accent);color:#fff;font-family:inherit;font-size:15px;font-weight:500;cursor:pointer;transition:.15s}
button:hover{filter:brightness(1.06)}
button:active{transform:scale(.98)}
button:disabled{opacity:.6;cursor:default}
.err{margin-top:12px;color:var(--danger);font-size:12px;min-height:16px}
.chk{display:flex;align-items:center;gap:7px;margin-top:12px;font-size:13px;color:var(--sub);cursor:pointer;user-select:none}
.chk input{width:16px;height:16px;min-height:0;margin:0;padding:0;accent-color:var(--accent);cursor:pointer}
.alt{display:block;margin-top:14px;text-align:center;color:var(--accent);font-size:13px;text-decoration:none}
.alt:hover{text-decoration:underline}
@keyframes xnUp{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
.card{animation:xnUp .38s cubic-bezier(.2,.8,.25,1) both}
.err:not(:empty){animation:xnUp .25s ease both}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media (max-width:720px){input,select,textarea{font-size:16px}}
</style></head><body>
<form class="card" id="f">
  <div class="brand">
    <div class="logo">🤖</div>
    <div>
      <h1>小钠控制面板</h1>
      <div class="sub">需要登录后使用</div>
    </div>
  </div>
  <label>QQ 号</label><input id="u" inputmode="numeric" autocomplete="username" placeholder="输入你的 QQ 号">
  <div id="pwBox">
    <label>密码</label><input id="p" type="password" autocomplete="current-password" placeholder="没设过密码就用验证码登录">
  </div>
  <div id="capBox" style="display:${needCaptcha ? 'block' : 'none'}">
    <label>人机验证</label>
    <div class="row">
      <input id="c" inputmode="numeric" maxlength="4" placeholder="4 位数字" autocomplete="off">
      <img id="cap" alt="验证码" title="点一下换一张">
    </div>
  </div>
  <label class="chk" id="saveBox"><input type="checkbox" id="save"> 保存账号密码</label>
  <button id="b">登录</button>
  <div id="codeBox" style="display:none">
    <label>QQ 验证码</label>
    <div class="row">
      <input id="vc" inputmode="numeric" maxlength="6" placeholder="机器人私聊发给你的 6 位数字" autocomplete="one-time-code">
      <button type="button" id="send" style="width:auto;min-height:44px;margin:0;padding:0 14px;font-size:13px">发送验证码</button>
    </div>
    <button type="button" id="cbtn" style="background:var(--card2);color:var(--txt);border-color:#d9d9d9">验证码登录</button>
  </div>
  <div class="err" id="e">${msg}</div>
  <div class="sub" style="margin-top:10px;text-align:center">只有加入小钠的群、并已绑定游戏ID的成员才能登录</div>
  <a class="alt" href="#" id="toggle">没有密码？用 QQ 验证码登录</a>
  <a class="alt" href="/">← 返回首页</a>
</form>
<script>
var $ = function (i) { return document.getElementById(i); };
function fresh() { $('cap').src = '/api/captcha?t=' + Date.now(); }
$('cap').onclick = fresh;
// 默认不显示验证码；只有连续输错达到阈值（服务端返回 captchaRequired）才露出来
function showCaptcha(show) {
  $('capBox').style.display = show ? 'block' : 'none';
  if (show && !$('cap').getAttribute('src')) fresh();
}
if (${needCaptcha ? 'true' : 'false'}) fresh();

// 「保存账号密码」：勾选后把 QQ 号 + 密码存本地（base64 混淆，不是加密），下次打开自动填好
var SAVE_KEY = 'xnLoginSaved';
function encPass(v) {
  try {
    var bytes = new TextEncoder().encode(String(v)), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  } catch (e) { return String(v); }
}
function decPass(v) {
  try {
    var s = atob(String(v)), bytes = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch (e) { return String(v); }
}
(function restoreSaved() {
  try {
    var s = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null');
    if (!s || !s.qq) return;
    $('u').value = String(s.qq);
    if (s.pass) $('p').value = decPass(s.pass);
    $('save').checked = true;
  } catch (e) {}
})();
function saveCred(qq, pass) {
  try {
    if ($('save').checked) localStorage.setItem(SAVE_KEY, JSON.stringify({ qq: qq, pass: encPass(pass) }));
    else localStorage.removeItem(SAVE_KEY);
  } catch (e) {}
}
$('save').onchange = function () {
  if (!this.checked) { try { localStorage.removeItem(SAVE_KEY); } catch (e) {} }
};

$('toggle').onclick = function (ev) {
  ev.preventDefault();
  var box = $('codeBox');
  var show = box.style.display === 'none';
  box.style.display = show ? 'block' : 'none';
  // 验证码登录模式下不需要密码框和「登录」按钮，避免两套表单混在一起
  $('pwBox').style.display = show ? 'none' : 'block';
  $('saveBox').style.display = show ? 'none' : 'flex';
  $('b').style.display = show ? 'none' : 'block';
  if (show) {
    $('capBox').setAttribute('data-prev', $('capBox').style.display || 'none');
    $('capBox').style.display = 'none';
  } else {
    $('capBox').style.display = $('capBox').getAttribute('data-prev') || 'none';
  }
  $('toggle').textContent = show ? '返回密码登录' : '没有密码？用 QQ 验证码登录';
};

function post(url, body, cb) {
  var xhr = new XMLHttpRequest();
  xhr.open('POST', url, true);
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.onreadystatechange = function () {
    if (xhr.readyState !== 4) return;
    var j = {};
    try { j = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
    cb(xhr.status, j);
  };
  xhr.onerror = function () { cb(0, { error: '网络错误' }); };
  xhr.send(JSON.stringify(body || {}));
}
function done(j) {
  // 登录后统一回主页（右上角按钮变成「进入控制台」）；首次登录仍引导去设密码
  if (j.needSetPassword) { location.href = '/me?setpwd=1'; return; }
  location.href = '/';
}

// 密码登录
$('f').onsubmit = function (ev) {
  ev.preventDefault();
  $('b').disabled = true; $('e').textContent = '';
  var qq = $('u').value.trim(), pass = $('p').value;
  post('/api/login', { qq: qq, pass: pass, captcha: $('c').value }, function (st, j) {
    if (st >= 200 && st < 300 && j.ok) { saveCred(qq, pass); done(j); return; }
    $('e').textContent = j.error || ('登录失败（HTTP ' + st + '）');
    if (j.captchaRequired) showCaptcha(true);
    $('b').disabled = false; $('c').value = ''; $('p').value = '';
    if ($('capBox').style.display !== 'none') fresh();
  });
};

// 发送 QQ 验证码
var timer = null;
$('send').onclick = function () {
  var qq = $('u').value.trim();
  if (!qq) { $('e').textContent = '先填 QQ 号'; return; }
  $('send').disabled = true; $('e').textContent = '';
  post('/api/login/send-code', { qq: qq }, function (st, j) {
    if (st >= 200 && st < 300 && j.ok) {
      $('e').textContent = '验证码已私聊发到 QQ，5 分钟内有效';
      var left = 60;
      timer = setInterval(function () {
        if (--left <= 0) { clearInterval(timer); $('send').disabled = false; $('send').textContent = '发送验证码'; return; }
        $('send').textContent = left + 's';
      }, 1000);
    } else {
      $('e').textContent = j.error || '发送失败';
      $('send').disabled = false;
    }
  });
};

// 验证码登录
$('cbtn').onclick = function () {
  var qq = $('u').value.trim(), code = $('vc').value.trim();
  if (!qq || !code) { $('e').textContent = '填 QQ 号和验证码'; return; }
  $('cbtn').disabled = true; $('e').textContent = '';
  post('/api/login/code', { qq: qq, code: code }, function (st, j) {
    if (st >= 200 && st < 300 && j.ok) { done(j); return; }
    $('e').textContent = j.error || ('登录失败（HTTP ' + st + '）');
    $('cbtn').disabled = false;
  });
};
</script></body></html>`;
}

/** 非所有者的「我的账号」页：只能看/管自己的游戏绑定与密码 */
function mePage(sess) {
  const qq = String(sess.qq);
  const isOwner = sess.role === 'owner';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
${THEME_BOOT}
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>我的账号 · 小钠</title>
<style>
${TOUCH_CSS}
:root{--bg:#f0f2f5;--card:#fff;--line:#e8ebf0;--txt:#1f2329;--sub:#8a919f;--accent:#1677ff;--danger:#ff4d4f;
  --line-strong:#d9d9d9;--card2:#f5f7fa;--mapbg:#fbfcfd;--mapline:#e8ecf2;color-scheme:light}
/* 暗色模式：跟随主面板左下角的切换（localStorage xiaona-theme） */
html[data-theme="dark"]{--bg:#141619;--card:#1c1f24;--line:#2c313a;--txt:#e6e8eb;--sub:#98a0ac;
  --accent:#4096ff;--danger:#ff6b6b;--line-strong:#3a404b;--card2:#23272e;--mapbg:#262b33;--mapline:#3f4653;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:22px 16px 40px;background:var(--bg);color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{width:90%;margin:0 auto}
.head{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.logo{width:40px;height:40px;border-radius:10px;display:grid;place-items:center;font-size:20px;
  background:linear-gradient(135deg,#1677ff,#4096ff)}
h1{margin:0;font-size:17px}
.sub{color:var(--sub);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:14px}
h2{margin:0 0 12px;font-size:15px}
label{display:block;font-size:13px;color:var(--sub);margin:10px 0 5px}
input{width:100%;min-height:42px;padding:0 12px;border-radius:8px;border:1px solid var(--line-strong);font-size:15px;background:var(--card)}
input:focus{outline:none;border-color:var(--accent)}
button{min-height:42px;padding:0 18px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);
  color:#fff;font-size:14px;font-family:inherit;cursor:pointer}
button.ghost{background:var(--card);color:var(--txt);border-color:var(--line-strong)}
button:disabled{opacity:.55;cursor:default}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.list{margin-top:10px}
.item{display:flex;align-items:center;gap:10px;padding:9px 0;border-top:1px solid var(--line)}
.item:first-child{border-top:0}
.item b{flex:1;font-weight:600;font-size:14px}
.hint{color:var(--sub);font-size:12px;line-height:1.6}
.err{color:var(--danger);font-size:12px;min-height:16px;margin-top:8px;white-space:pre-wrap}
.ok{color:#16a34a}
#capimg{height:52px;border:1px solid var(--line-strong);border-radius:8px;background:var(--card)}
@media (max-width:720px){input,select,textarea{font-size:16px}}
${XN_CONFIRM_CSS}
</style></head><body><div class="wrap">
<div class="head"><div class="logo">🤖</div><div><h1>我的账号</h1>
  <div class="sub">QQ ${qq}${isOwner ? ' · 所有者' : ''}</div></div>
  <div style="margin-left:auto;display:flex;gap:8px">
    <a href="/" style="text-decoration:none"><button type="button" class="ghost">返回主页</button></a>
    ${isOwner ? '<a href="/console/advanced" style="text-decoration:none"><button type="button">高级 →</button></a>' : ''}
  </div></div>

<div class="card">
  <h2>我的游戏绑定</h2>
  <div class="hint">这里只能管理你自己 QQ 下的绑定。解绑后被封禁/白名单会同步更新。</div>
  <div class="list" id="list"><span class="hint">加载中…</span></div>
  <div class="row" style="margin-top:12px">
    <input id="gid" placeholder="要绑定的游戏ID，如 小明 / Steve（支持中文）" style="flex:1;min-width:160px">
    <button id="start" class="ghost">发送验证</button>
  </div>
  <div id="verifyBox" style="display:none;margin-top:10px">
    <div class="hint">把图片里的 4 位验证码填在下面，确认后即完成绑定：</div>
    <img id="capimg" alt="验证码">
    <div class="row" style="margin-top:8px">
      <input id="vcode" inputmode="numeric" maxlength="4" placeholder="4 位验证码" style="flex:1;min-width:120px">
      <button id="verify">确认绑定</button>
    </div>
  </div>
  <div class="err" id="bindErr"></div>
</div>

<div class="card">
  <h2>我的家</h2>
  <div class="hint">来自 HuskHomes，只显示你自己绑定游戏ID 的家；坐标可直接复制。</div>
  <div class="list" id="homes"><span class="hint">加载中…</span></div>
</div>

<div class="card">
  <h2>游戏密码</h2>
  <div class="hint">修改 PluxLogin 的游戏登录密码（6-32 位，英文/数字/ _!@#$%^&*）。已注册账号需要原密码；未注册会直接设置初始密码。</div>
  <label>游戏ID</label><select id="pwdGame" style="width:100%"></select>
  <label>原密码（未注册可留空）</label><input id="gameOld" type="password" autocomplete="current-password">
  <label>新密码（6-32 位）</label><input id="gameNew" type="password" autocomplete="new-password">
  <label>确认新密码</label><input id="gameNew2" type="password" autocomplete="new-password">
  <div class="row" style="margin-top:12px"><button id="saveGamePwd">保存游戏密码</button></div>
  <div class="err" id="gamePwdErr"></div>
</div>

<div class="card">
  <h2>我的位置热力图</h2>
  <div class="hint">只显示你绑定游戏ID 走过的区块（颜色深浅=走过次数），别的玩家看不到你的，你也看不到别人的。</div>
  <div class="row" style="margin-top:12px">
    <a href="/heatmap" style="text-decoration:none"><button type="button">查看我的热力图 →</button></a>
  </div>
</div>

<div class="card">
  <h2>登录密码</h2>
  <div class="hint" id="pwdHint">设置后可用 QQ 号 + 密码登录；支持中文密码，忘记密码就用验证码登录后重设。</div>
  <div id="oldWrap" style="display:none"><label>原密码</label><input id="oldPass" type="password"></div>
  <label>新密码（至少 6 位，支持中文）</label><input id="newPass" type="password" autocomplete="new-password">
  <label>确认新密码</label><input id="newPass2" type="password" autocomplete="new-password">
  <div class="row" style="margin-top:12px"><button id="savePwd">保存密码</button></div>
  <div class="err" id="pwdErr"></div>
</div>

<div class="row" style="justify-content:space-between">
  <span class="hint">小钠控制面板</span>
  <button id="logout" class="ghost">退出登录</button>
</div>
</div>
<script>
${XN_CONFIRM_JS}
var $=function(i){return document.getElementById(i)};
function post(url,body,cb){
  var xhr=new XMLHttpRequest();xhr.open('POST',url,true);
  xhr.setRequestHeader('Content-Type','application/json');
  xhr.onreadystatechange=function(){if(xhr.readyState!==4)return;var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    cb(xhr.status,j)};
  xhr.onerror=function(){cb(0,{error:'网络错误'})};
  xhr.send(JSON.stringify(body||{}));
}
function get(url,cb){
  var xhr=new XMLHttpRequest();xhr.open('GET',url,true);
  xhr.onreadystatechange=function(){if(xhr.readyState!==4)return;var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    cb(xhr.status,j)};
  xhr.send();
}
function load(){
  get('/api/me',function(st,j){
    if(st===401){location.href='/login';return}
    if(!j.ok){$('list').innerHTML='<span class="hint">'+ (j.error||'加载失败') +'</span>';return}
    var bs=j.bindings||[];
    $('list').innerHTML=bs.length?bs.map(function(b){
      return '<div class="item"><b>'+b.id+'</b><button class="ghost" data-id="'+b.id+'" style="min-height:32px;padding:0 12px;font-size:12px">解绑</button></div>'
    }).join(''):'<span class="hint">还没有绑定任何游戏ID</span>';
    Array.prototype.forEach.call(document.querySelectorAll('#list [data-id]'),function(btn){
      btn.onclick=async function(){
        if(!await xnConfirm('确认解绑 '+btn.dataset.id+' ？'))return;
        post('/api/me/unbind',{gameId:btn.dataset.id},function(s,r){
          if(!r.ok){alert(r.error||'解绑失败');return}
          load();
        });
      };
    });
    $('oldWrap').style.display=(j.hasPassword && !j.viaCode)?'block':'none';
    $('pwdHint').textContent=j.hasPassword?(j.viaCode?'本次是验证码登录，可直接设置新密码。':'支持中文密码；忘记密码就用验证码登录后重设。'):'还没设置密码，设置后就能用 QQ 号+密码登录（支持中文）。';
    var pg=$('pwdGame');
    if(pg)pg.innerHTML=bs.length?bs.map(function(b){return '<option value="'+esc(b.id)+'">'+esc(b.id)+'</option>'}).join(''):'<option value="">未绑定游戏ID</option>';
  });
  loadHomes();
}
$('saveGamePwd').onclick=function(){
  var sel=$('pwdGame'),id=sel?sel.value:'';
  var op=$('gameOld').value,np=$('gameNew').value,np2=$('gameNew2').value;
  var msg=$('gamePwdErr');
  if(!id){msg.textContent='先绑定游戏ID';return}
  if(np.length<6||np.length>32){msg.textContent='新密码需要 6-32 位';return}
  if(np!==np2){msg.textContent='两次输入的新密码不一致';return}
  $('saveGamePwd').disabled=true;msg.textContent='';
  post('/api/me/game-password',{gameId:id,oldPassword:op,newPassword:np},function(st,j){
    $('saveGamePwd').disabled=false;
    msg.textContent=(j&&j.ok)?'游戏密码已更新':((j&&j.error)||'修改失败');
    if(j&&j.ok){$('gameOld').value='';$('gameNew').value='';$('gameNew2').value='';}
  });
};
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function copyText(t){
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t);return}
  var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();
  try{document.execCommand('copy')}catch(e){}
  document.body.removeChild(ta);
}
function loadHomes(){
  get('/api/me/homes',function(st,j){
    var box=$('homes');if(!box)return;
    var hs=(j&&j.homes)||[];
    if(!hs.length){box.innerHTML='<span class="hint">还没有设置家，游戏里用 /sethome 设置。</span>';return}
    box.innerHTML=hs.map(function(h){
      if(h.error)return '<div class="item"><b>'+esc(h.gameId)+'</b><span class="hint">'+esc(h.error)+'</span></div>';
      var dim=h.world==='minecraft:the_nether'?'下界':(h.world==='minecraft:the_end'?'末地':'主世界');
      var coord=h.x+', '+h.y+', '+h.z;
      return '<div class="item"><b>'+esc(h.name)+'</b><span class="hint">'+dim+' · '+coord+'</span>'+
        '<button class="ghost" data-c="'+esc(coord)+'" style="min-height:32px;padding:0 10px;font-size:12px">复制坐标</button></div>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('button[data-c]'),function(b){
      b.onclick=function(){copyText(b.getAttribute('data-c'));b.textContent='已复制';setTimeout(function(){b.textContent='复制坐标'},1200)};
    });
  });
}
$('start').onclick=function(){
  var gid=$('gid').value.trim();
  if(!gid){$('bindErr').textContent='先填游戏ID';return}
  $('start').disabled=true;$('bindErr').textContent='';
  post('/api/me/bind/start',{gameId:gid},function(st,j){
    if(!j.ok){$('bindErr').textContent=j.error||'发起绑定失败';$('start').disabled=false;return}
    $('verifyBox').style.display='block';
    $('capimg').src=j.image;
    $('bindErr').textContent='验证码 '+(j.ttlSec||180)+' 秒内有效';
    $('start').disabled=false;
  });
};
$('verify').onclick=function(){
  var code=$('vcode').value.trim();
  if(!code){$('bindErr').textContent='填验证码';return}
  $('verify').disabled=true;$('bindErr').textContent='';
  post('/api/me/bind/verify',{code:code},function(st,j){
    $('verify').disabled=false;
    if(!j.ok){$('bindErr').textContent=j.error||'验证失败';return}
    $('bindErr').textContent=j.msg||'绑定成功';
    $('bindErr').className='err ok';
    $('verifyBox').style.display='none';$('vcode').value='';$('gid').value='';
    load();
  });
};
$('savePwd').onclick=function(){
  var a=$('newPass').value,b=$('newPass2').value;
  if(a!==b){$('pwdErr').textContent='两次输入不一致';return}
  $('savePwd').disabled=true;$('pwdErr').textContent='';
  post('/api/me/password',{oldPass:$('oldPass').value,newPass:a},function(st,j){
    $('savePwd').disabled=false;
    if(!j.ok){$('pwdErr').textContent=j.error||'保存失败';return}
    $('pwdErr').className='err ok';$('pwdErr').textContent='密码已保存';
    $('oldPass').value='';$('newPass').value='';$('newPass2').value='';
    $('oldWrap').style.display='block';
  });
};
$('logout').onclick=function(){post('/api/logout',{},function(){location.href='/login'})};
load();
</script></body></html>`;
}

/** 管理子页（主人/管理员）：管理所有人的网页账户与游戏绑定 */
function adminPage(sess) {
  const qq = String(sess.qq);
  const roleName = { owner: '所有者', master: '主人', admin: '管理员' }[sess.role] || '管理员';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
${THEME_BOOT}
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>管理中心 · 小钠</title>
<style>
${TOUCH_CSS}
:root{--bg:#f0f2f5;--card:#fff;--line:#e8ebf0;--txt:#1f2329;--sub:#8a919f;--accent:#1677ff;--danger:#ff4d4f;
  --line-strong:#d9d9d9;--card2:#f5f7fa;--mapbg:#fbfcfd;--mapline:#e8ecf2;color-scheme:light}
/* 暗色模式：跟随主面板左下角的切换（localStorage xiaona-theme） */
html[data-theme="dark"]{--bg:#141619;--card:#1c1f24;--line:#2c313a;--txt:#e6e8eb;--sub:#98a0ac;
  --accent:#4096ff;--danger:#ff6b6b;--line-strong:#3a404b;--card2:#23272e;--mapbg:#262b33;--mapline:#3f4653;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:22px 16px 40px;background:var(--bg);color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{width:90%;margin:0 auto}
.head{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.logo{width:40px;height:40px;border-radius:10px;display:grid;place-items:center;font-size:20px;
  background:linear-gradient(135deg,#1677ff,#4096ff)}
h1{margin:0;font-size:17px}
.sub{color:var(--sub);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:12px}
.user{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:10px}
.uhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.uhead b{font-size:15px}
.tag{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(22,119,255,.12);color:var(--accent)}
.tag.bad{background:rgba(255,77,79,.12);color:var(--danger)}
.tag.off{background:var(--card2);color:var(--sub)}
.ids{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
.chip{display:inline-flex;align-items:center;gap:6px;font-size:13px;padding:4px 10px;border-radius:999px;background:var(--card2);border:1px solid var(--line)}
.chip button{border:0;background:transparent;color:var(--danger);cursor:pointer;font-size:14px;padding:0;line-height:1}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}
input{min-height:38px;padding:0 10px;border-radius:8px;border:1px solid var(--line-strong);font-size:14px;background:var(--card)}
input:focus{outline:none;border-color:var(--accent)}
input[type=text]{flex:1;min-width:150px}
button{min-height:38px;padding:0 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);
  color:#fff;font-size:13px;font-family:inherit;cursor:pointer}
button.ghost{background:var(--card);color:var(--txt);border-color:var(--line-strong)}
button:disabled{opacity:.55;cursor:default}
.hint{color:var(--sub);font-size:12px;line-height:1.6}
.err{color:var(--danger);font-size:12px;min-height:16px;margin-top:6px;white-space:pre-wrap}
.ok{color:#16a34a}
@media (max-width:720px){input,select,textarea{font-size:16px}}
${XN_CONFIRM_CSS}
</style></head><body><div class="wrap">
<div class="head"><div class="logo">🛠️</div><div><h1>管理中心</h1>
  <div class="sub">${roleName} ${qq} · 管理所有人的账户与游戏绑定</div></div></div>

<div class="card">
  <div class="row" style="margin:0">
    <input id="q" type="text" placeholder="搜索 QQ 或游戏ID">
    <button id="refresh" class="ghost">刷新</button>
  </div>
  <div class="hint" style="margin-top:8px">登录门槛：QQ 必须在桥接群里。这里可以直接给人补绑/解绑游戏ID、清除网页密码（对方之后用验证码登录重设）。</div>
  <div class="err" id="msg"></div>
</div>

<div id="list"><div class="hint">加载中…</div></div>

<div class="row" style="justify-content:space-between">
  <span class="hint"><a class="hint" href="/me">← 我的账号</a> · <a class="hint" href="/heatmap">我的位置热力图</a></span>
  <button id="logout" class="ghost">退出登录</button>
</div>
</div>
<script>
${XN_CONFIRM_JS}
var $=function(i){return document.getElementById(i)};
var USERS=[];
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function post(url,body,cb){
  var xhr=new XMLHttpRequest();xhr.open('POST',url,true);
  xhr.setRequestHeader('Content-Type','application/json');
  xhr.onreadystatechange=function(){if(xhr.readyState!==4)return;var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    cb(xhr.status,j)};
  xhr.onerror=function(){cb(0,{error:'网络错误'})};
  xhr.send(JSON.stringify(body||{}));
}
function get(url,cb){
  var xhr=new XMLHttpRequest();xhr.open('GET',url,true);
  xhr.onreadystatechange=function(){if(xhr.readyState!==4)return;var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    cb(xhr.status,j)};
  xhr.send();
}
function flash(t,ok){var m=$('msg');m.className='err'+(ok?' ok':'');m.textContent=t||''}
function load(){
  get('/api/admin/users',function(st,j){
    if(st===401){location.href='/login';return}
    if(!j.ok){flash(j.error||'加载失败');return}
    USERS=j.users||[];render();
  });
}
function render(){
  var kw=($('q').value||'').trim().toLowerCase();
  var list=USERS.filter(function(u){
    if(!kw)return true;
    return u.qq.toLowerCase().indexOf(kw)>=0||(u.ids||[]).some(function(id){return id.toLowerCase().indexOf(kw)>=0});
  });
  if(!list.length){$('list').innerHTML='<div class="hint">没有匹配的用户</div>';return}
  $('list').innerHTML=list.map(function(u){
    var ids=(u.ids||[]).map(function(id){
      return '<span class="chip">'+esc(id)+'<button data-unbind="'+esc(u.qq)+'" data-id="'+esc(id)+'" title="解绑">×</button></span>';
    }).join('')||'<span class="hint">还没有绑定</span>';
    return '<div class="user">'
      +'<div class="uhead"><b>QQ '+esc(u.qq)+'</b>'
      +'<span class="tag">'+esc(u.roleName||u.role||'普通用户')+'</span>'
      +(u.banned?'<span class="tag bad">封禁中'+(u.banReason?'：'+esc(u.banReason):'')+'</span>':'')
      +'<span class="tag '+(u.hasPassword?'':'off')+'">'+(u.hasPassword?'已设密码':'未设密码')+'</span></div>'
      +'<div class="ids">'+ids+'</div>'
      +'<div class="row"><input type="text" placeholder="要补绑的游戏ID" data-gid="'+esc(u.qq)+'">'
      +'<button class="ghost" data-bind="'+esc(u.qq)+'">绑定</button>'
      +(u.hasPassword?'<button class="ghost" data-pwd="'+esc(u.qq)+'">清除密码</button>':'')
      +'</div></div>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('[data-unbind]'),function(b){
    b.onclick=async function(){
      if(!await xnConfirm('确认解绑 QQ '+b.dataset.unbind+' 的 '+b.dataset.id+' ？'))return;
      post('/api/admin/unbind',{qq:b.dataset.unbind,gameId:b.dataset.id},function(st,r){
        flash(r.ok?('已解绑 '+b.dataset.id):(r.error||'解绑失败'),!!r.ok);if(r.ok)load();
      });
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-bind]'),function(b){
    b.onclick=function(){
      var qq=b.dataset.bind;
      var inp=document.querySelector('[data-gid="'+qq+'"]');
      var gid=(inp&&inp.value||'').trim();
      if(!gid){flash('先填游戏ID');return}
      b.disabled=true;
      post('/api/admin/bind',{qq:qq,gameId:gid},function(st,r){
        b.disabled=false;
        flash(r.ok?('已给 QQ '+qq+' 绑定 '+gid):(r.error||'绑定失败'),!!r.ok);if(r.ok)load();
      });
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-pwd]'),function(b){
    b.onclick=async function(){
      if(!await xnConfirm('清除 QQ '+b.dataset.pwd+' 的网页密码？对方之后要用验证码登录重设。'))return;
      post('/api/admin/password/clear',{qq:b.dataset.pwd},function(st,r){
        flash(r.ok?'已清除密码':(r.error||'清除失败'),!!r.ok);if(r.ok)load();
      });
    };
  });
}
$('q').oninput=render;
$('refresh').onclick=load;
$('logout').onclick=function(){post('/api/logout',{},function(){location.href='/login'})};
load();
</script></body></html>`;
}

/** 位置热力图页：所有者看全服，其他登录用户只看自己绑定游戏ID */
function heatmapPage(sess) {
  const isOwner = sess && sess.role === 'owner';
  const pageTitle = isOwner ? '位置热力图' : '我的位置热力图';
  const subText = isOwner
    ? '玩家走过的区块 · 颜色=玩家 / 深浅=走过次数 · 多人走过时颜色叠加（最后走的在上层）· 拖动移动 / 滚轮缩放'
    : '你绑定游戏账号走过的区块 · 颜色=账号 / 深浅=走过次数 · 拖动移动 / 滚轮缩放';
  const backHref = isOwner ? '/console' : '/me';
  const backText = '← 我的账号';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
${THEME_BOOT}
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle} · 小钠</title>
<style>
${TOUCH_CSS}
:root{--bg:#f0f2f5;--card:#fff;--line:#e8ebf0;--txt:#1f2329;--sub:#8a919f;--accent:#1677ff;--danger:#ff4d4f;
  --line-strong:#d9d9d9;--card2:#f5f7fa;--mapbg:#fbfcfd;--mapline:#e8ecf2;color-scheme:light}
/* 暗色模式：跟随主面板左下角的切换（localStorage xiaona-theme） */
html[data-theme="dark"]{--bg:#141619;--card:#1c1f24;--line:#2c313a;--txt:#e6e8eb;--sub:#98a0ac;
  --accent:#4096ff;--danger:#ff6b6b;--line-strong:#3a404b;--card2:#23272e;--mapbg:#262b33;--mapline:#3f4653;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:22px 16px 40px;background:var(--bg);color:var(--txt);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{width:90%;margin:0 auto}
.head{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.logo{width:40px;height:40px;border-radius:10px;display:grid;place-items:center;font-size:20px;
  background:linear-gradient(135deg,#1677ff,#4096ff)}
h1{margin:0;font-size:17px}
h2{margin:0 0 8px;font-size:15px}
.sub{color:var(--sub);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
button{min-height:36px;padding:0 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);
  color:#fff;font-size:13px;font-family:inherit;cursor:pointer}
button.ghost{background:var(--card);color:var(--txt);border-color:var(--line-strong)}
button.mini{min-height:26px;padding:0 10px;font-size:12px;margin-left:auto}
select{min-height:36px;padding:0 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--card);font-size:13px;font-family:inherit}
.hint{color:var(--sub);font-size:12px;line-height:1.6}
.err{color:var(--danger);font-size:12px;min-height:16px;margin-top:6px;white-space:pre-wrap}
.maps{display:grid;grid-template-columns:1fr;gap:12px}
@media(min-width:1000px){.maps{grid-template-columns:1fr 1fr}}
.maps .mapcard:first-child{grid-column:1/-1}
.mapcard{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.maph{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.cvwrap{position:relative;background:var(--mapbg);border:1px solid var(--line);border-radius:10px;overflow:hidden}
canvas{display:block;width:100%;cursor:crosshair;user-select:none;-webkit-user-select:none;touch-action:none}
canvas:active{cursor:crosshair}
/* 全屏：只把这一张地图铺满浏览器窗口（不进系统全屏），Esc 或右上角按钮退出 */
body.fsmode{overflow:hidden;padding:0}
body.fsmode .head,body.fsmode .filtercard,body.fsmode .sidecard,body.fsmode .foot,
body.fsmode .mapcard:not(.fsnow){display:none}
body.fsmode .layout{display:block;padding:0}
body.fsmode .maps{display:block}
body.fsmode .mapcard.fsnow{position:fixed;inset:0;z-index:100;display:flex;flex-direction:column;
  margin:0;padding:8px;border:0;border-radius:0;background:var(--bg)}
body.fsmode .mapcard.fsnow .cvwrap{flex:1;min-height:0}
#fsExit{display:none;position:fixed;right:16px;top:12px;z-index:120}
body.fsmode #fsExit{display:block}
.tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.tools button{min-height:30px;padding:0 12px;font-size:12.5px;margin:0}
.tools button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
.tip{position:absolute;display:none;pointer-events:none;background:rgba(31,35,41,.9);color:#fff;
  font-size:12px;padding:3px 8px;border-radius:6px;white-space:nowrap;z-index:2}
/* 主区（三张地图）+ 左侧标记栏 + 右侧玩家图例栏 */
.layout{display:grid;grid-template-columns:1fr;gap:12px;align-items:start}
@media(min-width:1100px){.layout{grid-template-columns:230px minmax(0,1fr) 300px}}
.sidecard{position:sticky;top:16px}
.marklist{display:flex;flex-direction:column;gap:6px;max-height:calc(100vh - 220px);overflow-y:auto}
.mk{display:flex;align-items:center;gap:6px;padding:5px 6px;border:1px solid var(--line);border-radius:8px;
  background:var(--card);cursor:pointer}
.mk.sel{border-color:var(--accent);box-shadow:0 0 0 2px rgba(22,119,255,.12)}
.mk input[type=color]{width:22px;height:22px;min-height:0;padding:0;margin:0;border:0;background:none;flex:0 0 auto;cursor:pointer}
.mk input[type=text]{flex:1;min-width:0;min-height:26px;padding:0 6px;margin:0;font-size:12px;border:1px solid transparent;background:transparent}
.mk input[type=text]:focus{border-color:var(--accent);background:var(--card)}
.mk .mkdim{font-size:10.5px;color:var(--sub);flex:0 0 auto}
.legend{display:flex;flex-direction:column;gap:6px;max-height:calc(100vh - 220px);overflow-y:auto}
.chip{display:block;font-size:12.5px;padding:7px 10px;border-radius:8px;
  background:var(--card);border:1px solid var(--line);cursor:pointer;user-select:none}
.chip:hover{border-color:var(--accent)}
.chip.off{opacity:.4;text-decoration:line-through}
.ln1{display:flex;align-items:center;gap:7px;min-width:0}
.ln1 .nm{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ln2{color:var(--sub);font-size:11.5px;margin-top:3px;padding-left:17px;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.st{font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;flex:0 0 auto;margin-left:auto}
.st.on{background:rgba(82,196,26,.15);color:#389e0d}
.st.off{background:rgba(31,35,41,.06);color:var(--sub)}
.dot{width:10px;height:10px;border-radius:50%;flex:0 0 auto}
.find{color:var(--accent);text-decoration:none;font-size:12px;border-left:1px solid var(--line);padding-left:8px;flex:0 0 auto}
.meta{color:var(--sub);font-size:12px}
a{color:var(--accent);text-decoration:none}
@media (max-width:720px){input,select,textarea{font-size:16px}}
${XN_CONFIRM_CSS}
</style></head><body><div class="wrap">
<div class="head"><div class="logo">🗺️</div><div><h1>${pageTitle}</h1>
  <div class="sub">${subText}</div></div></div>

<div class="card filtercard">
  <div class="row">
    <label class="hint row" style="gap:4px">时间范围
      <select id="since">
        <option value="3600000">最近 1 小时</option>
        <option value="86400000">最近 24 小时</option>
        <option value="604800000">最近 7 天</option>
        <option value="2592000000">最近 30 天</option>
        <option value="0">全部（永久）</option>
      </select>
    </label>
    <span style="flex:1"></span>
    <label class="hint row" style="gap:4px"><input type="checkbox" id="auto" checked> 自动刷新</label>
    <select id="autoSpeed" title="自动刷新间隔">
      <option value="500">快 0.5s</option>
      <option value="1000" selected>中 1s</option>
      <option value="5000">慢 5s</option>
    </select>
    <button id="refresh" class="ghost">刷新</button>
  </div>
  <div class="meta" id="meta" style="margin-top:8px">加载中…</div>
  <div class="err" id="err"></div>
  <div class="tools" id="modeBar">
    <span class="hint">地图标记：</span>
    <button class="ghost" data-mode="pan">拖动</button>
    <button class="ghost" data-mode="point">标点</button>
    <button class="ghost" data-mode="brush">笔刷</button>
    <button class="ghost" data-mode="circle">画圆</button>
    <button class="ghost" data-mode="erase">橡皮擦</button>
    <button class="ghost" id="clearMarks">全部清除</button>
    <span class="hint">标点=单击；笔刷=按住涂画；画圆=按住拖出范围；橡皮擦=点/拖擦除；任何工具下按住右键都能拖动地图</span>
  </div>
</div>

<div class="layout">
  <div class="card sidecard markcard">
    <h2>标记</h2>
    <div class="hint" style="margin:0 0 8px">点颜色/名称可改；点这一行把地图定位到标记。</div>
    <div class="marklist" id="markList"></div>
  </div>

  <div class="maps">
    <div class="mapcard" data-card="overworld">
      <div class="maph"><b>主世界</b><span class="meta" id="mt-overworld">—</span>
        <button class="ghost mini" data-fs="overworld">全屏</button>
        <button class="ghost mini" data-reset="minecraft:overworld">全图</button></div>
      <div class="cvwrap"><canvas id="cv-overworld"></canvas><div class="tip" id="tip-overworld"></div></div>
    </div>
    <div class="mapcard" data-card="the_nether">
      <div class="maph"><b>下界</b><span class="meta" id="mt-the_nether">—</span>
        <button class="ghost mini" data-fs="the_nether">全屏</button>
        <button class="ghost mini" data-reset="minecraft:the_nether">全图</button></div>
      <div class="cvwrap"><canvas id="cv-the_nether"></canvas><div class="tip" id="tip-the_nether"></div></div>
    </div>
    <div class="mapcard" data-card="the_end">
      <div class="maph"><b>末地</b><span class="meta" id="mt-the_end">—</span>
        <button class="ghost mini" data-fs="the_end">全屏</button>
        <button class="ghost mini" data-reset="minecraft:the_end">全图</button></div>
      <div class="cvwrap"><canvas id="cv-the_end"></canvas><div class="tip" id="tip-the_end"></div></div>
    </div>
  </div>

  <div class="card sidecard">
    <h2>${isOwner ? '玩家图例' : '我的账号'}</h2>
    <div class="row" style="gap:6px;margin:0 0 8px">
      <select id="sortBy" style="flex:1;min-height:32px">
        <option value="name">按玩家名</option>
        <option value="time">按在线时间</option>
        <option value="chunks">按区块数据量</option>
      </select>
      <button id="sortDir" class="ghost" style="min-height:32px;padding:0 10px">升序</button>
    </div>
    <div class="hint" style="margin:0 0 8px">点整块可隐藏/显示；点「定位」把对应维度缩放到他当前位置。</div>
    <div class="legend" id="legend"></div>
  </div>
</div>

<div class="row foot" style="justify-content:space-between">
  <a class="hint" href="${backHref}">${backText}</a>
  <span class="hint">小钠 · ${pageTitle}</span>
</div>
<button id="fsExit" class="ghost">退出全屏（Esc）</button>
</div>
<script>
${XN_CONFIRM_JS}
var $=function(i){return document.getElementById(i)};
var DIMS=[
  {id:'minecraft:overworld',cid:'overworld',name:'主世界'},
  {id:'minecraft:the_nether',cid:'the_nether',name:'下界'},
  {id:'minecraft:the_end',cid:'the_end',name:'末地'}
];
var DATA=null, HIDDEN={}, VIEW={}, TRANS={}, COLORS={}, timer=null, DRAG=null, TOUCH=null, POINTERS={};
var SORT={key:'name',dir:1};
// 地图标记（标点 / 笔刷 / 圆）：按维度存方块坐标，持久化到 bot 服务器的 data/heatmap-marks.json，
// 按登录 QQ 分开存（不同人互不可见）；每条标记都有 id / name / color，可在左侧「标记」栏里改名改色。
var MODE='pan', DRAW=null, ERASE=null, PREVIEW={}, MARKS={}, SEL='', MARKS_SAVE=null, MARKS_READY=false;
var PALETTE=['#ff7a45','#1677ff','#52c41a','#722ed1','#eb2f96','#faad14','#13c2c2'];
var LEGACY_MARKS=null;
try{LEGACY_MARKS=JSON.parse(localStorage.getItem('xnHeatMarks')||'null')}catch(e){LEGACY_MARKS=null}
/** 存到服务器（防抖 350ms）；服务器确认成功后才清掉浏览器里的旧 localStorage 标记 */
function saveMarks(){
  if(!MARKS_READY)return;
  if(MARKS_SAVE)clearTimeout(MARKS_SAVE);
  MARKS_SAVE=setTimeout(function(){
    MARKS_SAVE=null;
    var xhr=new XMLHttpRequest();
    xhr.open('POST','/api/heatmap/marks',true);
    xhr.setRequestHeader('Content-Type','application/json');
    xhr.onreadystatechange=function(){
      if(xhr.readyState===4&&xhr.status===200){try{localStorage.removeItem('xnHeatMarks')}catch(e){}}
    };
    xhr.send(JSON.stringify({marks:MARKS}));
  },350);
}
function newMarkId(){return 'm'+Date.now().toString(36)+Math.random().toString(36).slice(2,6)}
function markCount(){var n=0;Object.keys(MARKS).forEach(function(k){n+=(MARKS[k]||[]).length});return n}
function defaultColor(){return PALETTE[markCount()%PALETTE.length]}
function nextMarkName(t){return (t==='c'?'圆 ':t==='b'?'笔刷 ':'标记 ')+(markCount()+1)}
function markColor(m){return /^#[0-9a-fA-F]{6}$/.test(String(m&&m.color||''))?m.color:'#ff7a45'}
// 兼容旧数据：补齐 id / name / color
function normalizeMarks(){
  Object.keys(MARKS).forEach(function(dim){
    if(!Array.isArray(MARKS[dim])){delete MARKS[dim];return}
    MARKS[dim]=MARKS[dim].filter(function(m){return m&&isFinite(m.x)&&isFinite(m.z)}).map(function(m,i){
      if(!m.id)m.id=newMarkId()+i;
      if(!m.color)m.color=PALETTE[i%PALETTE.length];
      if(!m.name)m.name=(m.t==='c'?'圆 ':m.t==='b'?'笔刷 ':'标记 ')+(i+1);
      return m;
    });
  });
}
/** 从服务器读当前登录用户的标记；首次上线时把浏览器旧标记迁过去 */
function loadMarks(){
  var xhr=new XMLHttpRequest();
  xhr.open('GET','/api/heatmap/marks',true);
  xhr.onreadystatechange=function(){
    if(xhr.readyState!==4)return;
    if(xhr.status===401){location.href='/login';return}
    var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    var server=(j&&j.ok&&j.marks&&typeof j.marks==='object')?j.marks:{};
    var hasServer=Object.keys(server).some(function(k){return Array.isArray(server[k])&&server[k].length});
    var migrate=!hasServer&&LEGACY_MARKS&&typeof LEGACY_MARKS==='object'&&Object.keys(LEGACY_MARKS).length;
    MARKS=migrate?LEGACY_MARKS:server;
    normalizeMarks();
    MARKS_READY=true;
    if(hasServer){try{localStorage.removeItem('xnHeatMarks')}catch(e){}}
    else if(migrate)saveMarks();
    drawAll();renderMarkList();
  };
  xhr.send();
}
function findMark(dim,id){
  var ms=MARKS[dim]||[];
  for(var i=0;i<ms.length;i+=1)if(ms[i].id===id)return ms[i];
  return null;
}
function addMark(dim,m){
  if(!MARKS[dim])MARKS[dim]=[];
  if(!m.id)m.id=newMarkId();
  if(!m.color)m.color=defaultColor();
  if(!m.name)m.name=nextMarkName(m.t);
  MARKS[dim].push(m);
  SEL=m.id;
  saveMarks();
  drawOne(dimById(dim)||DIMS[0]);
  renderMarkList();
}
function distSeg(x,y,x1,y1,x2,y2){
  var dx=x2-x1, dy=y2-y1, L=dx*dx+dy*dy;
  var t=L?Math.max(0,Math.min(1,((x-x1)*dx+(y-y1)*dy)/L)):0;
  var px=x1+t*dx, py=y1+t*dy;
  return Math.sqrt((x-px)*(x-px)+(y-py)*(y-py));
}
/** 橡皮擦：命中点/笔画/圆（圆内也算）就删掉那一条 */
function eraseAt(dim,wx,wz){
  var t=TRANS[dim];if(!t)return false;
  var ms=MARKS[dim]||[], best=-1, bestD=Infinity;
  ms.forEach(function(m,i){
    var X=wx*t.sx, Z=wz*t.sz, d=Infinity;
    if(m.t==='p'){
      d=Math.sqrt(Math.pow((m.x-wx)*t.sx,2)+Math.pow((m.z-wz)*t.sz,2));
    }else if(m.t==='c'){
      var dd=Math.sqrt(Math.pow((m.x-wx)*t.sx,2)+Math.pow((m.z-wz)*t.sz,2)), rr=Math.max(2,m.r*t.sx);
      d=dd<=rr?0:dd-rr;
    }else{
      var pts=m.pts||[];
      for(var j=1;j<pts.length;j+=1){
        var q=distSeg(X,Z,pts[j-1][0]*t.sx,pts[j-1][1]*t.sz,pts[j][0]*t.sx,pts[j][1]*t.sz);
        if(q<d)d=q;
      }
    }
    if(d<12&&d<bestD){bestD=d;best=i}
  });
  if(best<0)return false;
  if(SEL===ms[best].id)SEL='';
  ms.splice(best,1);
  saveMarks();
  drawOne(dimById(dim)||DIMS[0]);
  renderMarkList();
  return true;
}
var SINCE=Number(localStorage.getItem('xnHeatSince'));
// 自动刷新：默认开启、默认中速 1 秒；可选快 0.5s / 慢 5s
var AUTO_ON=localStorage.getItem('xnHeatAuto')!=='0';
var AUTO_MS=Number(localStorage.getItem('xnHeatSpeed'))||1000;
if(AUTO_MS!==500&&AUTO_MS!==1000&&AUTO_MS!==5000)AUTO_MS=1000;
var LOADING=false;
if(!isFinite(SINCE)||SINCE<0)SINCE=86400000;
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function get(url,cb){
  var xhr=new XMLHttpRequest();xhr.open('GET',url,true);
  xhr.onreadystatechange=function(){if(xhr.readyState!==4)return;var j={};try{j=JSON.parse(xhr.responseText||'{}')}catch(e){}
    cb(xhr.status,j)};
  xhr.onerror=function(){cb(0,{error:'网络错误'})};
  xhr.send();
}
function allNames(){
  var seen={}, out=[];
  (DATA&&DATA.players||[]).forEach(function(p){if(!seen[p.name]){seen[p.name]=1;out.push(p.name)}});
  out.sort();return out;
}
function colorFor(name){
  if(!COLORS[name]){
    var names=allNames(), i=names.indexOf(name);
    COLORS[name]='hsl('+Math.round(((i<0?0:i)*137.508)%360)+',72%,52%)';
  }
  return COLORS[name];
}
function rawSeries(dim){
  return ((DATA&&DATA.players)||[]).filter(function(p){
    return p.dim===dim && !HIDDEN[p.name];
  });
}
function seriesOf(dim){
  return rawSeries(dim).map(function(p){return {name:p.name,pts:p.pts||[],last:p.last||null}});
}
function dimById(id){return DIMS.filter(function(d){return d.id===id})[0]||null}
function fitView(dim,list,w,h){
  var minX=Infinity,maxX=-Infinity,minZ=Infinity,maxZ=-Infinity;
  list.forEach(function(p){(p.pts||[]).forEach(function(pt){
    var bx=pt[0]*16+8, bz=pt[1]*16+8;
    if(bx<minX)minX=bx;if(bx>maxX)maxX=bx;if(bz<minZ)minZ=bz;if(bz>maxZ)maxZ=bz;
  })});
  if(!isFinite(minX)){minX=0;maxX=128;minZ=0;maxZ=128}
  var spanX=Math.max(128,maxX-minX), spanZ=Math.max(128,maxZ-minZ);
  var span=Math.max(spanX, spanZ*(w/h));
  return {cx:(minX+maxX)/2, cz:(minZ+maxZ)/2, span:span*1.12};
}
// 地图标记：点 / 笔刷 / 圆；PREVIEW 是绘制过程中的预览
function drawMarks(ctx,d,px,pz,t){
  var ms=MARKS[d.id]||[];
  ctx.save();
  ctx.lineCap='round';ctx.lineJoin='round';
  ms.forEach(function(m){
    if(!m||!isFinite(m.x)||!isFinite(m.z))return;
    var color=markColor(m), sel=m.id===SEL;
    if(sel){ctx.save();ctx.shadowColor=color;ctx.shadowBlur=10;}
    if(m.t==='c'){
      ctx.beginPath();ctx.arc(px(m.x),pz(m.z),Math.max(2,m.r*t.sx),0,Math.PI*2);
      ctx.setLineDash([7,5]);ctx.lineWidth=sel?3.5:2;ctx.strokeStyle=color;ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();ctx.arc(px(m.x),pz(m.z),2.5,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();
    }else if(m.t==='b'){
      var pts=m.pts||[];
      if(pts.length>1){
        ctx.beginPath();ctx.moveTo(px(pts[0][0]),pz(pts[0][1]));
        for(var i=1;i<pts.length;i+=1)ctx.lineTo(px(pts[i][0]),pz(pts[i][1]));
        ctx.lineWidth=sel?5.5:3.5;ctx.strokeStyle=color;ctx.stroke();
      }
    }else{
      var X=px(m.x),Z=pz(m.z);
      ctx.beginPath();ctx.arc(X,Z,sel?6:5,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();
      ctx.lineWidth=2;ctx.strokeStyle='#fff';ctx.stroke();
      ctx.beginPath();ctx.moveTo(X-9,Z);ctx.lineTo(X+9,Z);ctx.moveTo(X,Z-9);ctx.lineTo(X,Z+9);
      ctx.lineWidth=1.5;ctx.strokeStyle=color;ctx.stroke();
    }
    if(sel)ctx.restore();
  });
  var pv=PREVIEW[d.id];
  if(pv&&pv.t==='c'){
    ctx.beginPath();ctx.arc(px(pv.x),pz(pv.z),Math.max(2,pv.r*t.sx),0,Math.PI*2);
    ctx.setLineDash([7,5]);ctx.lineWidth=2;ctx.strokeStyle=pv.color||'#faad14';ctx.stroke();
    ctx.setLineDash([]);
  }else if(pv&&pv.t==='b'&&pv.pts&&pv.pts.length>1){
    ctx.beginPath();ctx.moveTo(px(pv.pts[0][0]),pz(pv.pts[0][1]));
    for(var k=1;k<pv.pts.length;k+=1)ctx.lineTo(px(pv.pts[k][0]),pz(pv.pts[k][1]));
    ctx.lineWidth=3.5;ctx.strokeStyle=pv.color||'#ff7a45';ctx.stroke();
  }
  ctx.restore();
}
function drawOne(d){
  var cv=$('cv-'+d.cid), wrap=cv.parentNode, tip=$('tip-'+d.cid);
  if(!cv)return;
  var dpr=window.devicePixelRatio||1;
  var w=Math.max(300,wrap.clientWidth-2);
  // 单张地图全屏时铺满窗口，否则按宽度取一个舒服的高度（比原来高 150%）
  var card=document.querySelector('.mapcard[data-card="'+d.cid+'"]');
  var single=!!(card&&card.classList.contains('fsnow'));
  var h=single?Math.max(200,window.innerHeight-58):Math.max(450,Math.min(705,Math.round(w*0.825)));
  cv.width=Math.round(w*dpr);cv.height=Math.round(h*dpr);
  cv.style.height=h+'px';
  var ctx=cv.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,w,h);
  // 网格/坐标文字/玩家名字跟随亮暗主题（canvas 不继承 CSS 颜色）
  var _cs=getComputedStyle(document.documentElement);
  function _cv(n,fb){var v=(_cs.getPropertyValue(n)||'').trim();return v||fb}
  var C_SUB=_cv('--sub','#8a919f'),C_LINE=_cv('--mapline','#e8ecf2'),C_TXT=_cv('--txt','#1f2329');
  var _dark=document.documentElement.getAttribute('data-theme')==='dark';
  var C_HALO=_dark?'rgba(20,22,25,.85)':'rgba(255,255,255,.85)';
  var list=seriesOf(d.id);
  $('mt-'+d.cid).textContent=list.length?('· '+list.length+' 条记录'):'· 暂无数据';
  if(!list.length){
    TRANS[d.id]=null;
    ctx.fillStyle=C_SUB;ctx.font='14px sans-serif';ctx.textAlign='center';
    ctx.fillText(DATA?'这个维度暂时没有区块记录':'还没有数据',w/2,h/2);
    return;
  }
  if(!VIEW[d.id])VIEW[d.id]=fitView(d.id,list,w,h);
  var v=VIEW[d.id];
  var spanH=v.span*h/w;
  var minX=v.cx-v.span/2, maxX=v.cx+v.span/2, minZ=v.cz-spanH/2, maxZ=v.cz+spanH/2;
  var sx=w/(maxX-minX), sz=h/(maxZ-minZ);
  TRANS[d.id]={minX:minX,minZ:minZ,sx:sx,sz:sz,w:w,h:h,span:v.span};
  function px(x){return (x-minX)*sx}
  function pz(z){return (z-minZ)*sz}

  var steps=[16,32,64,128,256,512,1024,2048,4096,8192,16384,32768];
  var step=steps[steps.length-1];
  for(var i=0;i<steps.length;i++){if((maxX-minX)/steps[i]<=14){step=steps[i];break}}
  ctx.strokeStyle=C_LINE;ctx.fillStyle=C_SUB;ctx.lineWidth=1;ctx.font='10px sans-serif';
  ctx.textAlign='center';ctx.textBaseline='top';
  for(var gx=Math.ceil(minX/step)*step;gx<=maxX;gx+=step){
    var X=px(gx);ctx.beginPath();ctx.moveTo(X,0);ctx.lineTo(X,h);ctx.stroke();
    ctx.fillText(String(Math.round(gx)),X,4);
  }
  ctx.textAlign='left';ctx.textBaseline='middle';
  for(var gz=Math.ceil(minZ/step)*step;gz<=maxZ;gz+=step){
    var Z=pz(gz);ctx.beginPath();ctx.moveTo(0,Z);ctx.lineTo(w,Z);ctx.stroke();
    ctx.fillText(String(Math.round(gz)),4,Z);
  }
  ctx.strokeStyle=C_LINE;ctx.strokeRect(0.5,0.5,w-1,h-1);

  // 每个区块画成一个方块（留一点缝隙）；颜色=玩家，透明度=走过的次数（1 次最淡，32 次以上最深）。
  // 多人走过同一区块时颜色叠在一起：按"最近走过的时间"排序，越晚走的画在越上层
  var cellW=16*sx, cellH=16*sz;
  var gap=Math.max(0.4,Math.min(2,Math.min(cellW,cellH)*0.12));
  var seq=[];
  list.forEach(function(p){
    (p.pts||[]).forEach(function(pt){
      seq.push({
        x:pt[0], z:pt[1],
        n:Math.max(1,pt.length>2?Number(pt[2]||1):1), // 旧版 mod 没有次数，按 1 次画
        t:pt.length>3?Number(pt[3]||0):0,             // 旧版 mod 没有最近时间
        name:p.name
      });
    });
  });
  seq.sort(function(a,b){return a.t-b.t});
  seq.forEach(function(c){
    // 深浅范围拉大到 0.10~1.0，并让次数到 32 才见底，常走的路也能分出层次
    var a=0.10+0.90*Math.min(1,Math.log(c.n)/Math.log(32));
    ctx.globalAlpha=Math.min(1,a);
    ctx.fillStyle=colorFor(c.name);
    ctx.fillRect(px(c.x*16)+gap/2,pz(c.z*16)+gap/2,
      Math.max(1,cellW-gap),Math.max(1,cellH-gap));
  });
  ctx.globalAlpha=1;

  // 当前位置：圆点 + 名字
  ctx.font='12px sans-serif';ctx.textAlign='left';ctx.textBaseline='middle';
  list.forEach(function(p){
    if(!p.last)return;
    var color=colorFor(p.name), X=px(p.last.x), Z=pz(p.last.z);
    ctx.beginPath();ctx.arc(X,Z,5.5,0,Math.PI*2);
    ctx.fillStyle=color;ctx.fill();
    ctx.lineWidth=2;ctx.strokeStyle=_dark?'#141619':'#fff';ctx.stroke();
    ctx.lineWidth=3;ctx.strokeStyle=C_HALO;ctx.strokeText(p.name,X+9,Z);
    ctx.fillStyle=C_TXT;ctx.fillText(p.name,X+9,Z);
  });

  // 标点 / 圈画（跟着缩放平移走）
  drawMarks(ctx,d,px,pz,TRANS[d.id]);

  // 悬停显示方块坐标
  cv.onmousemove=function(e){
    var t=TRANS[d.id];if(!t)return;
    var mx=e.offsetX, mz=e.offsetY;
    var wx=t.minX+mx/t.sx, wz=t.minZ+mz/t.sz;
    tip.style.display='block';
    tip.textContent='X '+Math.round(wx)+'   Z '+Math.round(wz);
    var left=mx+14, top=mz+14;
    if(left+tip.offsetWidth>t.w-4)left=Math.max(4,mx-tip.offsetWidth-10);
    if(top+tip.offsetHeight>t.h-4)top=Math.max(4,mz-tip.offsetHeight-10);
    tip.style.left=left+'px';tip.style.top=top+'px';
  };
  cv.onmouseleave=function(){tip.style.display='none'};
  // 指针事件（鼠标 / 触摸 / 触控笔统一）：左键按工具，右键或平移模式拖动地图
  cv.onpointerdown=function(e){
    var vv=VIEW[d.id], t=TRANS[d.id];
    if(!vv||!t)return;
    var rect=cv.getBoundingClientRect();
    POINTERS[e.pointerId]={x:e.clientX,y:e.clientY};
    // 第二根手指按下 → 双指捏合缩放（Windows 触摸屏、平板、手机通用）
    if(Object.keys(POINTERS).length>=2){
      DRAW=null;ERASE=null;DRAG=null;PREVIEW[d.id]=null;
      var ids=Object.keys(POINTERS), a=POINTERS[ids[0]], b=POINTERS[ids[1]];
      var mx=(a.x+b.x)/2-rect.left, mz=(a.y+b.y)/2-rect.top;
      TOUCH={mode:'pinch',dim:d.id,
        dist:Math.hypot(a.x-b.x,a.y-b.y)||1,
        wx:t.minX+mx/t.sx,wz:t.minZ+mz/t.sz,cx:vv.cx,cz:vv.cz,span:vv.span};
      e.preventDefault();
      drawOne(d);
      return;
    }
    if(e.button===2||MODE==='pan'){
      DRAG={dim:d.id,x:e.clientX,y:e.clientY,cx:vv.cx,cz:vv.cz,span:vv.span,w:t.w};
      e.preventDefault();
      return;
    }
    if(e.button!==0)return;
    var wx=t.minX+(e.clientX-rect.left)/t.sx, wz=t.minZ+(e.clientY-rect.top)/t.sz;
    if(MODE==='point'){
      addMark(d.id,{t:'p',x:wx,z:wz});
    }else if(MODE==='brush'){
      DRAW={dim:d.id,mode:'brush',rect:rect,pts:[[wx,wz]],color:defaultColor()};
      PREVIEW[d.id]={t:'b',pts:DRAW.pts.slice(),color:DRAW.color};
      drawOne(d);
    }else if(MODE==='circle'){
      DRAW={dim:d.id,mode:'circle',rect:rect,wx:wx,wz:wz};
      PREVIEW[d.id]={t:'c',x:wx,z:wz,r:0,color:'#faad14'};
      drawOne(d);
    }else if(MODE==='erase'){
      ERASE={dim:d.id,rect:rect};
      eraseAt(d.id,wx,wz);
    }
    e.preventDefault();
  };
  // 右键菜单一律禁用（右键留给拖动地图）
  cv.oncontextmenu=function(e){e.preventDefault()};
  // 滚轮缩放（以光标为中心）
  cv.onwheel=function(e){
    e.preventDefault();
    var vv=VIEW[d.id], t=TRANS[d.id];
    if(!vv||!t)return;
    var wx=t.minX+e.offsetX/t.sx, wz=t.minZ+e.offsetY/t.sz;
    var k=e.deltaY>0?1.25:0.8;
    var ns=Math.max(32,Math.min(2000000, vv.span*k));
    var ratio=ns/vv.span;
    vv.cx=wx+(vv.cx-wx)*ratio;
    vv.cz=wz+(vv.cz-wz)*ratio;
    vv.span=ns;
    drawOne(d);
  };
}
/** 鼠标/触摸共用的拖动与作画逻辑（cx/cy 是 client 坐标） */
function pointerMove(cx,cy){
  // 橡皮擦：按住拖动连续擦
  if(ERASE){
    var et=TRANS[ERASE.dim];
    if(et){
      var ex=cx-ERASE.rect.left, ey=cy-ERASE.rect.top;
      eraseAt(ERASE.dim,et.minX+ex/et.sx,et.minZ+ey/et.sz);
    }
    return;
  }
  if(DRAW){
    var t=TRANS[DRAW.dim];if(!t)return;
    var mx=cx-DRAW.rect.left, my=cy-DRAW.rect.top;
    var wx=t.minX+mx/t.sx, wz=t.minZ+my/t.sz;
    if(DRAW.mode==='circle'){
      // 画圆：以按下点为圆心，拖到哪半径就到哪
      PREVIEW[DRAW.dim]={t:'c',x:DRAW.wx,z:DRAW.wz,
        r:Math.sqrt((wx-DRAW.wx)*(wx-DRAW.wx)+(wz-DRAW.wz)*(wz-DRAW.wz)),color:'#faad14'};
      drawOne(dimById(DRAW.dim));
      return;
    }
    if(DRAW.mode==='brush'){
      var last=DRAW.pts[DRAW.pts.length-1];
      var vv0=VIEW[DRAW.dim], perPx=vv0?vv0.span/t.w:1;
      var dx=wx-last[0], dz=wz-last[1];
      if(Math.sqrt(dx*dx+dz*dz)>=perPx*3){
        DRAW.pts.push([wx,wz]);
        PREVIEW[DRAW.dim]={t:'b',pts:DRAW.pts.slice(),color:DRAW.color};
        drawOne(dimById(DRAW.dim));
      }
      return;
    }
  }
  if(!DRAG)return;
  var vv=VIEW[DRAG.dim];if(!vv)return;
  var perPx=DRAG.span/DRAG.w;
  vv.cx=DRAG.cx-(cx-DRAG.x)*perPx;
  vv.cz=DRAG.cz-(cy-DRAG.y)*perPx;
  drawOne(dimById(DRAG.dim));
}
window.addEventListener('pointermove',function(e){
  if(!POINTERS[e.pointerId])return;
  POINTERS[e.pointerId]={x:e.clientX,y:e.clientY};
  // 双指捏合：以两指中点为锚点缩放（Windows 触摸屏同样走 Pointer Events）
  if(TOUCH&&TOUCH.mode==='pinch'){
    var ids=Object.keys(POINTERS);
    if(ids.length>=2){
      var a=POINTERS[ids[0]], b=POINTERS[ids[1]];
      var dist=Math.hypot(a.x-b.x,a.y-b.y)||1;
      var vv=VIEW[TOUCH.dim];if(!vv)return;
      var ns=Math.max(32,Math.min(2000000,TOUCH.span*(TOUCH.dist/dist)));
      var ratio=ns/TOUCH.span;
      vv.cx=TOUCH.wx+(TOUCH.cx-TOUCH.wx)*ratio;
      vv.cz=TOUCH.wz+(TOUCH.cz-TOUCH.wz)*ratio;
      vv.span=ns;
      e.preventDefault();
      drawOne(dimById(TOUCH.dim)||DIMS[0]);
      return;
    }
  }
  if(DRAW||ERASE||DRAG){
    pointerMove(e.clientX,e.clientY);
    e.preventDefault();
  }
});
/** 抬起/取消一根指针：全部抬起才结束；捏合中松开一根则转为单指平移 */
function releasePointer(e){
  var wasPinch=TOUCH&&TOUCH.mode==='pinch';
  delete POINTERS[e.pointerId];
  var ids=Object.keys(POINTERS);
  if(!ids.length){TOUCH=null;endPointer();return;}
  if(wasPinch){
    var vv=VIEW[TOUCH.dim], tr=TRANS[TOUCH.dim], p=POINTERS[ids[0]];
    if(vv&&tr&&p)DRAG={dim:TOUCH.dim,x:p.x,y:p.y,cx:vv.cx,cz:vv.cz,span:vv.span,w:tr.w};
    TOUCH=null;
  }
}
window.addEventListener('pointerup',releasePointer);
window.addEventListener('pointercancel',releasePointer);
/** 结束一次拖动/作画（指针全部抬起时走这里） */
function endPointer(){
  ERASE=null;
  if(DRAW){
    var dd=DRAW.dim, pv=PREVIEW[dd], mk=null;
    if(DRAW.mode==='circle'&&pv&&pv.r>=8){
      mk={t:'c',x:pv.x,z:pv.z,r:pv.r,color:pv.color};
    }else if(DRAW.mode==='brush'&&DRAW.pts&&DRAW.pts.length>1){
      mk={t:'b',x:DRAW.pts[0][0],z:DRAW.pts[0][1],pts:DRAW.pts.slice(),color:DRAW.color};
    }
    PREVIEW[dd]=null;
    DRAW=null;
    if(mk)addMark(dd,mk);
    else drawOne(dimById(dd)||DIMS[0]);
  }
  DRAG=null;
}
/** 左侧「标记」列表：展示所有维度上的标记，可改名、改色、点击定位 */
function renderMarkList(){
  var box=$('markList');if(!box)return;
  var order={};DIMS.forEach(function(d,i){order[d.id]=i});
  var rows=[];
  Object.keys(MARKS).forEach(function(dim){
    (MARKS[dim]||[]).forEach(function(m){rows.push({dim:dim,m:m})});
  });
  rows.sort(function(a,b){
    var oa=order[a.dim]==null?9:order[a.dim], ob=order[b.dim]==null?9:order[b.dim];
    if(oa!==ob)return oa-ob;
    return String(a.m.id).localeCompare(String(b.m.id));
  });
  if(!rows.length){
    box.innerHTML='<span class="hint">还没有标记。选「标点 / 笔刷 / 画圆」在地图上画，橡皮擦逐条擦除。</span>';
    return;
  }
  box.innerHTML=rows.map(function(r){
    var m=r.m;
    return '<div class="mk'+(m.id===SEL?' sel':'')+'" data-id="'+esc(m.id)+'" data-dim="'+esc(r.dim)+'">'
      +'<input type="color" value="'+esc(markColor(m))+'" data-role="color" title="改颜色">'
      +'<input type="text" value="'+esc(m.name||'')+'" data-role="name" maxlength="24" title="改名称">'
      +'<span class="mkdim">'+esc(dimName(r.dim))+'</span></div>';
  }).join('');
  Array.prototype.forEach.call(box.querySelectorAll('.mk'),function(el){
    var dim=el.dataset.dim, id=el.dataset.id;
    el.onclick=function(ev){
      if(ev.target&&ev.target.dataset&&ev.target.dataset.role)return;
      SEL=id;
      saveMarks();
      var m=findMark(dim,id);
      if(m&&isFinite(m.x)){
        VIEW[dim]={cx:m.x,cz:m.z,span:Math.max(256,(m.r||0)*4)};
        drawOne(dimById(dim)||DIMS[0]);
      }
      renderMarkList();
    };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-role=color]'),function(inp){
    inp.onclick=function(ev){ev.stopPropagation()};
    inp.oninput=function(){
      var el=inp.parentNode, mk=findMark(el.dataset.dim,el.dataset.id);
      if(!mk)return;
      mk.color=inp.value;
      saveMarks();
      drawOne(dimById(el.dataset.dim)||DIMS[0]);
    };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-role=name]'),function(inp){
    inp.onclick=function(ev){ev.stopPropagation()};
    inp.oninput=function(){
      var el=inp.parentNode, mk=findMark(el.dataset.dim,el.dataset.id);
      if(!mk)return;
      mk.name=inp.value;
      saveMarks();
    };
  });
}
function setMode(m){
  MODE=m;
  document.body.classList.toggle('annotating',m!=='pan');
  Array.prototype.forEach.call(document.querySelectorAll('#modeBar [data-mode]'),function(b){
    b.classList.toggle('on',b.dataset.mode===m);
  });
}
Array.prototype.forEach.call(document.querySelectorAll('#modeBar [data-mode]'),function(b){
  b.onclick=function(){setMode(b.dataset.mode)};
});
$('clearMarks').onclick=async function(){
  if(!await xnConfirm('清空所有维度上的标记？'))return;
  MARKS={};
  SEL='';
  saveMarks();
  drawAll();
  renderMarkList();
};
setMode('pan');
renderMarkList();
loadMarks();
function drawAll(){DIMS.forEach(drawOne)}
function relTime(t){
  var s=Math.max(0,Date.now()-Number(t||0))/1000;
  if(s<60)return '刚刚';
  if(s<3600)return Math.round(s/60)+' 分钟前';
  if(s<86400)return Math.round(s/3600)+' 小时前';
  return Math.round(s/86400)+' 天前';
}
function renderLegend(){
  // 按玩家合并（一人一行）：维度、区块数、最后位置都汇总到这一行
  var names=[], byName={};
  (DATA&&DATA.players||[]).forEach(function(p){
    if(!byName[p.name]){
      byName[p.name]={name:p.name,dims:{},chunks:0,last:null};
      names.push(p.name);
    }
    var g=byName[p.name];
    g.dims[p.dim]=1;
    g.chunks+=(p.pts||[]).length;
    if(p.last&&(!g.last||Number(p.last.t||0)>Number(g.last.t||0))){
      g.last={x:p.last.x,z:p.last.z,t:Number(p.last.t||0),dim:p.dim};
    }
  });
  // 排序：玩家名 / 在线时间（最后活动）/ 区块数据量，可升降序
  var arr=names.map(function(n){return byName[n]});
  var sk=SORT.key, sd=SORT.dir;
  arr.sort(function(a,b){
    var va,vb;
    if(sk==='time'){va=a.last?Number(a.last.t||0):0;vb=b.last?Number(b.last.t||0):0;}
    else if(sk==='chunks'){va=a.chunks||0;vb=b.chunks||0;}
    else{va=String(a.name).toLowerCase();vb=String(b.name).toLowerCase();}
    if(va<vb)return -sd;
    if(va>vb)return sd;
    return String(a.name).localeCompare(String(b.name),'zh-Hans-CN');
  });
  names=arr.map(function(g){return g.name});
  if(!names.length){$('legend').innerHTML='<span class="hint">还没有数据</span>';return;}
  // 在线名单带维度（/bridge/players 的 dim）；兼容旧结构（纯名字数组）
  var online={};
  (DATA.online||[]).forEach(function(o){
    if(o&&typeof o==='object'&&o.name)online[String(o.name).toLowerCase()]=o.dim||'';
    else if(o!=null)online[String(o).toLowerCase()]=null;
  });
  $('legend').innerHTML=names.map(function(n){
    var g=byName[n], off=!!HIDDEN[n];
    var isOn=Object.prototype.hasOwnProperty.call(online,String(n).toLowerCase());
    var dims=Object.keys(g.dims).map(dimName).join(' / ');
    // 在线 = 当前所在维度（旧版 mod 没返回 dim 时回退到最后一条记录）；离线 = 最后下线的维度
    var liveDim=isOn&&online[String(n).toLowerCase()]?dimName(online[String(n).toLowerCase()]):'';
    var lastDim=g.last&&g.last.dim?dimName(g.last.dim):'';
    var curDim=liveDim||lastDim;
    var st;
    if(isOn){
      st='<span class="st on">在线'+(curDim?' · '+esc(curDim):'')+'</span>';
    }else{
      st='<span class="st off">离线'+(curDim?' · '+esc(curDim):'')
        +(g.last&&g.last.t?' · '+relTime(g.last.t):'')+'</span>';
    }
    var line2=(dims?dims+' · ':'')+g.chunks+' 区块';
    return '<div class="chip'+(off?' off':'')+'" data-k="'+esc(n)+'">'
      +'<div class="ln1"><span class="dot" style="background:'+colorFor(n)+'"></span>'
      +'<span class="nm">'+esc(n)+'</span>'+st
      +'<a href="#" class="find" data-find="'+esc(n)+'">定位</a></div>'
      +'<div class="ln2">'+esc(line2)+'</div></div>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('#legend [data-k]'),function(el){
    el.onclick=function(ev){
      if(ev.target&&ev.target.dataset&&ev.target.dataset.find)return;
      var k=el.dataset.k;
      if(HIDDEN[k])delete HIDDEN[k];else HIDDEN[k]=1;
      drawAll();renderLegend();
    };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#legend [data-find]'),function(a){
    a.onclick=function(ev){
      ev.preventDefault();ev.stopPropagation();
      var n=a.dataset.find, best=null;
      ((DATA&&DATA.players)||[]).forEach(function(x){
        if(x.name!==n||!x.last)return;
        if(!best||Number(x.last.t||0)>Number(best.last.t||0))best=x;
      });
      if(!best)return;
      VIEW[best.dim]={cx:best.last.x,cz:best.last.z,span:256};
      drawOne(dimById(best.dim)||DIMS[0]);
    };
  });
}
// 图例排序控件
$('sortBy').value=SORT.key;
$('sortDir').textContent=SORT.dir>0?'升序':'降序';
$('sortBy').onchange=function(){SORT.key=this.value;renderLegend()};
$('sortDir').onclick=function(){SORT.dir=-SORT.dir;this.textContent=SORT.dir>0?'升序':'降序';renderLegend()};
function dimName(d){
  return ({'minecraft:overworld':'主世界','minecraft:the_nether':'下界','minecraft:the_end':'末地'})[d]||d||'未知维度';
}
function load(){
  if(LOADING)return; // 0.5 秒档刷新很快，别让请求叠在一起
  LOADING=true;
  $('err').textContent='';
  var since=SINCE>0?Date.now()-SINCE:0;
  get('/api/heatmap'+(since?'?since='+since:''),function(st,j){
    LOADING=false;
    if(st===401){location.href='/login';return}
    if(!j.ok){$('err').textContent=j.error||'加载失败';return}
    DATA=j;
    if(j.mine&&!(j.boundIds||[]).length){
      $('err').textContent='你还没有绑定游戏ID，绑定后就能看到自己账号走过的区块';
    }
    var d=new Date();
    var total=(j.players||[]).reduce(function(n,p){return n+(p.pts||[]).length},0);
    $('meta').textContent='共 '+(j.players||[]).length+' 条记录 / '+total+' 个区块 · 时间：'+$('since').options[$('since').selectedIndex].text
      +' · 更新 '+('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)+':'+('0'+d.getSeconds()).slice(-2);
    drawAll();renderLegend();
  });
}
function syncSelect(){
  var sel=$('since');
  for(var i=0;i<sel.options.length;i++){
    if(Number(sel.options[i].value)===SINCE){sel.selectedIndex=i;break}
  }
}
$('refresh').onclick=load;
$('since').onchange=function(){
  SINCE=Number($('since').value)||0;
  localStorage.setItem('xnHeatSince',String(SINCE));
  // 时间变了，视野按新数据重新适配
  VIEW={};TRANS={};
  load();
};
$('auto').checked=AUTO_ON;
$('autoSpeed').value=String(AUTO_MS);
function startAuto(){
  if(timer){clearInterval(timer);timer=null}
  if(AUTO_ON)timer=setInterval(load,AUTO_MS);
}
$('auto').onchange=function(){
  AUTO_ON=$('auto').checked;
  localStorage.setItem('xnHeatAuto',AUTO_ON?'1':'0');
  startAuto();
};
$('autoSpeed').onchange=function(){
  AUTO_MS=Number($('autoSpeed').value)||1000;
  localStorage.setItem('xnHeatSpeed',String(AUTO_MS));
  startAuto();
};
// 单张地图全屏（浏览器窗口内）：只把这一张铺满窗口，别的都藏起来；Esc 或右上角按钮退出
var FS_CID='';
function setFullSingle(cid){
  FS_CID=(cid&&cid!==FS_CID)?cid:'';
  document.body.classList.toggle('fsmode',!!FS_CID);
  Array.prototype.forEach.call(document.querySelectorAll('.mapcard'),function(el){
    el.classList.toggle('fsnow',!!FS_CID&&el.dataset.card===FS_CID);
  });
  if(DATA)requestAnimationFrame(drawAll);
}
Array.prototype.forEach.call(document.querySelectorAll('[data-fs]'),function(b){
  b.onclick=function(){setFullSingle(b.dataset.fs)};
});
$('fsExit').onclick=function(){setFullSingle('')};
document.addEventListener('keydown',function(e){
  if(e.key==='Escape'&&document.body.classList.contains('fsmode'))setFullSingle('');
});
Array.prototype.forEach.call(document.querySelectorAll('[data-reset]'),function(b){
  b.onclick=function(){
    VIEW[b.dataset.reset]=null;
    drawOne(dimById(b.dataset.reset)||DIMS[0]);
  };
});
window.addEventListener('resize',function(){if(DATA)drawAll()});
syncSelect();load();startAuto();
</script></body></html>`;
}

// ---------- 健康检查（免鉴权） ----------
// 只暴露「能不能用」的布尔量与版本无关的计数，**不含**密钥 / URL / QQ 号 / 群号。
const HEALTH_AI_TTL = 60 * 1000; // AI 可达性探测结果缓存 60 秒，避免每次探活都打真实请求
let healthAiCache = { at: 0, reachable: false };

/** 轻量探测 AI 服务商是否可达：只要求「对方有 HTTP 响应」就算通（401 也算，说明网络与接口在） */
async function probeAiReachable() {
  if (Date.now() - healthAiCache.at < HEALTH_AI_TTL) return healthAiCache.reachable;
  let reachable = false;
  try {
    const endpoint = balanceEndpoint() || getProviderInfo().url;
    if (endpoint) {
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      reachable = !!res && res.status > 0;
    }
  } catch {
    reachable = false;
  }
  healthAiCache = { at: Date.now(), reachable };
  return reachable;
}

async function handleHealth(res) {
  const botConnected = !!bot.connected;
  const bt = bridgeTarget();
  const mcCfg = mcConfigured();
  const mcConn = mcCfg ? mcConnected() : false;
  const aiEnabled = isAiEnabled();
  const aiReachable = aiEnabled ? await probeAiReachable() : false;

  const body = {
    status: botConnected && (!mcCfg || mcConn) ? 'ok' : 'degraded',
    uptime: Math.round(process.uptime()),
    bot: { connected: botConnected },
    mcBridge: { configured: mcCfg, connected: mcConn, mode: bt.mode, base: bt.base },
    ai: { enabled: aiEnabled, reachable: aiReachable },
    timestamp: new Date().toISOString(),
  };
  sendJSON(res, body.status === 'ok' ? 200 : 503, body);
}

// ---------- 会话列表：所有群聊 + 所有好友（主人默认置顶） ----------
// 群/好友名单从 SnowLuma 拉取（get_group_list / get_friend_list），缓存 60 秒避免频繁请求。
const convCache = { at: 0, groups: [], friends: [], ok: false };
const CONV_CACHE_MS = 60 * 1000;

async function fetchGroupsAndFriends() {
  if (Date.now() - convCache.at < CONV_CACHE_MS) return convCache;
  const call = getSendMsg(); // 由 index.js 注入：OneBot 的 callApi
  if (!call) return convCache;
  try {
    const [gs, fs] = await Promise.all([
      call('get_group_list', {}).catch(() => []),
      call('get_friend_list', {}).catch(() => []),
    ]);
    convCache.groups = (Array.isArray(gs) ? gs : []).map((g) => ({
      key: 'g:' + String(g.group_id),
      id: String(g.group_id),
      name: g.group_name || String(g.group_id),
    }));
    convCache.friends = (Array.isArray(fs) ? fs : []).map((f) => ({
      key: 'p:' + String(f.user_id),
      id: String(f.user_id),
      name: f.remark || f.nickname || String(f.user_id),
    }));
    convCache.at = Date.now();
    convCache.ok = true;
  } catch (e) {
    logger.warn('[面板] 获取群/好友列表失败：' + e.message);
  }
  return convCache;
}

/** 组装会话列表：群聊 + 好友，附加置顶状态与已覆盖项数；主人私聊默认置顶 */
async function listConversations() {
  const owner = String(perm.getOwner() || '');
  const pinnedMap = {};
  for (const k of chatCfg.pinnedKeys()) pinnedMap[k] = true;
  // 显式取消置顶（pin === false）也记下，避免主人会话被默认置顶规则又拉上去
  const over = chatCfg.allOverrides();
  const explicitOff = {};
  for (const k of Object.keys(over)) if (over[k] && over[k].pin === false) explicitOff[k] = true;

  const effPinned = (k) => (pinnedMap[k] ? true : (owner && k === 'p:' + owner && !explicitOff[k]));
  const coverCount = (k) => Object.keys(over[k] || {}).filter((f) => f !== 'pin').length;

  const fx = await fetchGroupsAndFriends();
  const seen = new Set();
  const groups = [];
  const friends = [];
  for (const g of fx.groups) {
    if (seen.has(g.key)) continue;
    seen.add(g.key);
    groups.push({ ...g, pinned: !!effPinned(g.key), overrides: coverCount(g.key) });
  }
  for (const f of fx.friends) {
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    friends.push({ ...f, pinned: !!effPinned(f.key), overrides: coverCount(f.key) });
  }
  // 补充"收到过消息但不在名单里"的会话（如已退群/未加好友），避免它们从列表消失
  for (const k of chatCfg.listKeys()) {
    if (seen.has(k)) continue;
    if (k.startsWith('g:')) groups.push({ key: k, id: k.slice(2), name: k.slice(2) + '（不在群列表）', pinned: !!effPinned(k), overrides: coverCount(k) });
    else friends.push({ key: k, id: k.slice(2), name: k.slice(2) + '（非好友）', pinned: !!effPinned(k), overrides: coverCount(k) });
  }
  // 置顶的排最前，其余按名称排序
  const sortFn = (a, b) => (Number(b.pinned) - Number(a.pinned)) || a.name.localeCompare(b.name, 'zh-CN');
  groups.sort(sortFn);
  friends.sort(sortFn);
  return { owner, listOk: fx.ok, groups, friends, pinned: chatCfg.pinnedKeys() };
}

// ---------- 服务器主页（公开）----------
// 只给玩家/PCL 看在线状态与玩家名，密钥、群号、坐标一律不出这个接口
const DIM_NAMES = {
  'minecraft:overworld': '主世界', 'minecraft:the_nether': '下界', 'minecraft:the_end': '末地',
  overworld: '主世界', the_nether: '下界', the_end: '末地',
};
function dimLabel(d) {
  const v = String(d || '');
  return DIM_NAMES[v] || (v ? v.replace(/^minecraft:/, '') : '');
}

async function homeSummary() {
  let base = '';
  try { base = String(bridgeTarget().base || ''); } catch {}
  const address = base.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const configured = mcConfigured();
  const connected = mcConnected();
  let players = [];
  if (connected) {
    try {
      const list = await Promise.race([
        apiGetPlayers(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), 3000)),
      ]);
      players = (list || [])
        .map((p) => ({ name: String(p.name || ''), dim: dimLabel(p.dim) }))
        .filter((p) => p.name);
    } catch (e) {
      logger.error('[主页] 读取在线玩家失败：' + e.message);
    }
  }
  return {
    ok: true,
    name: String(process.env.MC_SERVER_NAME || '').trim() || '服务器',
    address,
    configured,
    connected,
    online: players.length,
    players,
    ts: Date.now(),
  };
}

function escXml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[c]);
}

/** PCL 自定义主页（WPF XAML）。PCL 不支持内嵌 HTML，这里只放卡片与跳转按钮。 */
function pclHomepageXaml(base) {
  let addr = '';
  try { addr = String(bridgeTarget().base || '').replace(/^https?:\/\//i, '').replace(/\/+$/, ''); } catch {}
  const name = String(process.env.MC_SERVER_NAME || '').trim() || '服务器';
  const b = base || 'http://127.0.0.1';
  const e = escXml;
  return `<!-- 小钠 · PCL 自定义主页（由 ${e(b)}/pcl/Homepage.xaml 生成）
     用法一：保存为 PCL 目录下的 Homepage.xaml，然后在「设置 → 主页」选择「自定义」
     用法二：在「设置 → 主页 → 自定义主页下载地址」填 ${e(b)}/pcl/Homepage.xaml
     注意：PCL 主页不能实时刷新，在线人数与玩家列表请点开网页主页查看。 -->
<StackPanel Margin="25,40,23,15">
  <TextBlock TextWrapping="Wrap" Margin="0,0,0,4" FontSize="31" Text="欢迎来到${e(name)}" />
  <TextBlock TextWrapping="Wrap" Margin="0,0,0,12" Text="服务器地址：${e(addr || '未配置')}" />
  <local:MyHint IsWarn="False" Text="进服前请先在 QQ 群里找小钠绑定游戏 ID，白名单放行后才能进入。" />

  <local:MyCard Title="服务器状态" Margin="0,15,0,15" CanSwap="True" IsSwaped="False">
    <StackPanel Margin="25,40,23,15">
      <TextBlock TextWrapping="Wrap" Margin="0,0,0,8" Text="PCL 主页不能实时刷新数据，在线人数与玩家列表请打开网页主页查看。" />
      <local:MyListItem Title="打开服务器主页" Info="在线状态、在线玩家、进服须知" Type="Clickable" EventType="打开网页" EventData="${e(b)}/home" />
    </StackPanel>
  </local:MyCard>

  <local:MyCard Title="常用入口" Margin="0,0,0,15" CanSwap="True" IsSwaped="False">
    <StackPanel Margin="25,40,23,15">
      <local:MyListItem Title="网页控制面板" Info="登录后管理会话与全局设置" Type="Clickable" EventType="打开网页" EventData="${e(b)}/login" />
      <local:MyListItem Title="我的账号" Info="绑定游戏 ID、改密码、查看位置热力图" Type="Clickable" EventType="打开网页" EventData="${e(b)}/me" />
      <local:MyListItem Title="位置热力图" Info="看看自己走过的区块（需登录）" Type="Clickable" EventType="打开网页" EventData="${e(b)}/heatmap" />
    </StackPanel>
  </local:MyCard>

  <local:MyCard Title="进服须知" Margin="0,0,0,15" CanSwap="True" IsSwaped="True">
    <StackPanel Margin="25,40,23,15">
      <local:MyListItem Title="绑定游戏 ID" Info="群里发「#绑定 你的游戏ID」，按提示完成验证" />
      <local:MyListItem Title="游戏内指令" Info="在游戏里发「#帮助」查看小钠能做的事" />
      <local:MyListItem Title="语音与图片" Info="群聊里可以直接发语音或截图给小钠" />
    </StackPanel>
  </local:MyCard>
</StackPanel>
`;
}

// ---------- 路由 ----------
async function route(req, res, url) {
  sweepAuth();

  // 健康检查：放在一切鉴权之前（探活工具不该需要登录），且不返回任何敏感信息
  if (url.pathname === '/health') return handleHealth(res);

  // 公共静态图片（赞赏码等）：公开、只读
  if (url.pathname.startsWith('/assets/')) return serveAsset(res, url.pathname);

  // 主页：所有人都给同一个公开主页（未登录右上角是「登录」，登录后变成「进入控制台」）
  if (url.pathname === '/' || url.pathname === '/home' || url.pathname === '/home.html') {
    if (!fs.existsSync(HOME_FILE)) return sendJSON(res, 500, { error: '缺少 web/home.html' });
    return sendHtml(res, 200, fs.readFileSync(HOME_FILE));
  }

  // 控制面板：所有者进来先看到和普通玩家一样的「我的账号」页，右上角「高级」才进管理控制台
  if (url.pathname === '/console' || url.pathname === '/console.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (s.role !== 'owner') {
      res.writeHead(302, { Location: canAdmin(s.role) ? '/admin' : '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, 200, mePage(s));
  }

  // 高级控制台：所有者专属（原 /console 的完整管理面板）
  if (url.pathname === '/console/advanced' || url.pathname === '/console/advanced.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (s.role !== 'owner') {
      res.writeHead(302, { Location: canAdmin(s.role) ? '/admin' : '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (!fs.existsSync(WEB_DIR)) return sendJSON(res, 500, { error: '缺少 web/index.html' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(WEB_DIR));
  }

  // 旧地址兼容：/index.html 直接跳控制面板
  if (url.pathname === '/index.html') {
    res.writeHead(302, { Location: '/console', 'Cache-Control': 'no-store' });
    return res.end();
  }

  // 我的账号：非所有者登录后的唯一入口
  if (url.pathname === '/me' || url.pathname === '/me.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, 200, mePage(s));
  }

  // 管理子页：主人 / 管理员管理所有人的账户与游戏绑定
  if (url.pathname === '/admin' || url.pathname === '/admin.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (!canAdmin(s.role)) {
      res.writeHead(302, { Location: '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    // 所有者直接用主面板里的「账户管理」内嵌页，不再单独开一个页面
    if (s.role === 'owner') {
      res.writeHead(302, { Location: '/console/advanced#accounts', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, 200, adminPage(s));
  }

  // 位置热力图：所有者看全服；其他登录用户只能看自己绑定游戏ID 的区块
  if (url.pathname === '/heatmap' || url.pathname === '/heatmap.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, 200, heatmapPage(s));
  }

  // 登录页单独一个地址；已登录访问时直接回对应首页
  if (url.pathname === '/login' || url.pathname === '/login.html') {
    const s = sessionOf(req);
    if (s) {
      res.writeHead(302, { Location: s.role === 'owner' ? '/console' : (canAdmin(s.role) ? '/admin' : '/me'), 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendHtml(res, 200, loginPage('', captchaNeeded(clientIp(req))));
  }

  // 原来的私聊试用入口 → 网页 QQ 客户端
  if (url.pathname === '/trial' || url.pathname === '/trial.html') {
    res.writeHead(302, { Location: '/qq', 'Cache-Control': 'no-store' });
    return res.end();
  }

  // 网页 QQ 客户端：必须登录，未登录先去登录页
  if (url.pathname === '/qq' || url.pathname === '/qq.html') {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (s.role !== 'owner') {
      res.writeHead(302, { Location: '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    const qq = path.join(path.dirname(WEB_DIR), 'qq.html');
    if (!fs.existsSync(qq)) return sendJSON(res, 500, { error: '缺少 web/qq.html' });
    return sendHtml(res, 200, fs.readFileSync(qq));
  }

  // 网页 QQ（Stapxs QQ Lite 原版）：/ssqq 是入口，它引用 /Stapxs-QQ-Lite-2.0/... 的绝对资源路径
  // 它拿到的是机器人 QQ 的完整 OneBot 权限，只给所有者
  if (url.pathname === '/ssqq' || url.pathname === '/ssqq/'
    || url.pathname.startsWith(SSQQ_PREFIX) || url.pathname.startsWith('/ssqq/')) {
    const s = sessionOf(req);
    if (!s) {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (s.role !== 'owner') {
      res.writeHead(302, { Location: '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/ssqq' || url.pathname === '/ssqq/') {
      const idx = path.join(SSQQ_DIR, 'index.html');
      if (!fs.existsSync(idx)) {
        return sendJSON(res, 500, { error: '缺少 web/ssqq（Stapxs QQ Lite 静态资源）' });
      }
      return sendHtml(res, 200, fs.readFileSync(idx));
    }
    return serveSsqqFile(res, url.pathname);
  }

  // 老旧浏览器兼容页（纯 ES5 + XHR，只保留状态 / 登录 / 网页直聊）
  if (url.pathname === '/legacy' || url.pathname === '/legacy.html') {
    const s = sessionOf(req);
    if (s && s.role !== 'owner') {
      res.writeHead(302, { Location: '/me', 'Cache-Control': 'no-store' });
      return res.end();
    }
    const legacy = path.join(path.dirname(WEB_DIR), 'legacy.html');
    if (!fs.existsSync(legacy)) return sendJSON(res, 500, { error: '缺少 web/legacy.html' });
    return sendHtml(res, 200, fs.readFileSync(legacy));
  }

  // 人机验证：发图 + 记下答案（按预登录 id 绑定，换一张即作废旧的）
  if (url.pathname === '/api/captcha') {
    const ck = parseCookies(req);
    let pid = ck.xn_pre;
    if (!/^[0-9a-f]{32}$/.test(pid || '')) pid = crypto.randomBytes(16).toString('hex');
    const answer = String(Math.floor(1000 + Math.random() * 9000));
    preAuth.set(pid, { answer, exp: Date.now() + CAPTCHA_TTL });
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'no-store',
      'Set-Cookie': `xn_pre=${pid}; Path=/; HttpOnly; SameSite=Lax${cookieSecure()}; Max-Age=${CAPTCHA_TTL / 1000}`,
    });
    return res.end(renderCaptcha(answer));
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const f = failLog.get(ip);
    if (f && f.until && Date.now() < f.until) {
      const min = Math.ceil((f.until - Date.now()) / 60000);
      return sendJSON(res, 429, { ok: false, error: `尝试次数过多，请 ${min} 分钟后再试` });
    }
    const body = await readBody(req);
    const qq = String(body.qq || '').trim();
    const pass = String(body.pass || '');

    // 人机验证「按需」要求：只有当这个 IP 已连续输错到阈值时才校验验证码；
    // 平时只需账号密码，不给正常登录加负担。
    const requiresCaptcha = (f && f.n ? f.n : 0) >= CAPTCHA_AFTER_FAILS;

    let bad = '';
    if (requiresCaptcha) {
      const pid = parseCookies(req).xn_pre || '';
      const p = preAuth.get(pid);
      preAuth.delete(pid);      // 验证码一次性，无论对错都用掉
      if (!p || Date.now() > p.exp) bad = '验证码已过期，请重新输入';
      else if (String(body.captcha || '').trim() !== p.answer) bad = '验证码不对';
    }
    if (!bad && !/^\d{5,14}$/.test(qq)) bad = '请输入 QQ 号';
    if (!bad) {
      const isOwner = qq === String(process.env.BOT_OWNER || '').trim();
      if (isOwner) {
        // 所有者：网页改过密码就认账号密码，否则沿用 .env 的 WEBUI_PASSWORD
        const ok = hasPassword(qq) ? verifyPassword(qq, pass) : (PANEL_PASS ? safeEq(pass, PANEL_PASS) : false);
        if (!ok) bad = 'QQ 号或密码不对';
      } else {
        const gate = await groupMember(qq);
        if (!gate.ok) {
          bad = gate.error || '只有在小钠的群里才能登录面板';
        } else if (!canLoginByCode(qq)) {
          bad = '该 QQ 没有绑定游戏ID，不能登录面板';
        } else if (!hasPassword(qq)) {
          bad = '该 QQ 还没设置密码，请用「验证码登录」';
        } else if (!verifyPassword(qq, pass)) {
          bad = 'QQ 号或密码不对';
        }
      }
    }

    if (bad) {
      const n = ((f && f.n) || 0) + 1;
      failLog.set(ip, { n, until: n >= LOGIN_MAX_FAIL ? Date.now() + LOGIN_BLOCK_MS : 0 });
      logger.info(`🔒 面板登录失败（${ip}）: ${bad}（连续第 ${n} 次）`);
      return sendJSON(res, 401, {
        ok: false,
        // 达到阈值后让前端把验证码框露出来，用户下一次提交就得带上验证码
        captchaRequired: n >= CAPTCHA_AFTER_FAILS,
        error: bad + (n >= LOGIN_MAX_FAIL ? `，已锁定 ${LOGIN_BLOCK_MS / 60000} 分钟` : ''),
      });
    }

    failLog.delete(ip);
    const s = startSession(res, qq, ip);
    return sendJSON(res, s.status, s.body);
  }

  // 发送 QQ 验证码（登录用，bot 私聊发送）
  if (url.pathname === '/api/login/send-code' && req.method === 'POST') {
    const body = await readBody(req);
    const qq = String(body.qq || '').trim();
    if (!/^\d{5,14}$/.test(qq)) return sendJSON(res, 400, { ok: false, error: '请输入 QQ 号' });
    if (!canLoginByCode(qq)) return sendJSON(res, 403, { ok: false, error: '该 QQ 没有绑定游戏ID，不能登录面板' });
    const gate = await groupMember(qq);
    if (!gate.ok) return sendJSON(res, 403, { ok: false, error: gate.error || '只有在小钠的群里才能登录面板' });
    const now = Date.now();
    const rec = codeSendLog.get(qq);
    if (rec && now - rec.at < QQ_CODE_SEND_GAP) {
      return sendJSON(res, 429, { ok: false, error: `发送太频繁，请 ${Math.ceil((QQ_CODE_SEND_GAP - (now - rec.at)) / 1000)} 秒后再试` });
    }
    const hourN = rec && now - rec.hourAt < 3600000 ? rec.hourN + 1 : 1;
    if (hourN > QQ_CODE_MAX_PER_HOUR) return sendJSON(res, 429, { ok: false, error: '这个 QQ 一小时最多发 5 次验证码' });
    const call = getSendMsg();
    if (!call) return sendJSON(res, 503, { ok: false, error: '机器人还没连上 QQ，发不了验证码' });
    // 复用未过期的验证码：好友申请的新消息会覆盖旧消息，复用同一个码就不会出现"看到的是旧码"
    const prev = loginCodes.get(qq);
    const code = prev && now < prev.exp ? prev.code : String(Math.floor(100000 + Math.random() * 900000));
    const sent = await sendLoginCode(call, qq,
      `【小钠面板】登录验证码：${code}（5 分钟内有效）。不是你本人操作请忽略，别把验证码发给任何人。`,
      `小钠验证码 ${code}`);
    if (!sent.ok) {
      logger.warn(`[面板] 给 QQ ${qq} 发验证码失败：${sent.error && sent.error.message ? sent.error.message : sent.error}`);
      return sendJSON(res, 502, { ok: false, error: '验证码发送失败：对方未开启临时会话且不是机器人好友。请在群里允许临时会话，或先加小钠好友。' });
    }
    loginCodes.set(qq, { code, exp: now + QQ_CODE_TTL, tries: 0 });
    codeSendLog.set(qq, { at: now, hourAt: rec && now - rec.hourAt < 3600000 ? rec.hourAt : now, hourN });
    logger.info(`[面板] 已给 QQ ${qq} 发送登录验证码（${sent.action}）`);
    return sendJSON(res, 200, { ok: true, ttl: QQ_CODE_TTL / 1000 });
  }

  // 用 QQ 验证码登录（首次登录后引导设置密码）
  if (url.pathname === '/api/login/code' && req.method === 'POST') {
    const body = await readBody(req);
    const qq = String(body.qq || '').trim();
    const code = String(body.code || '').trim();
    if (!/^\d{5,14}$/.test(qq)) return sendJSON(res, 400, { ok: false, error: '请输入 QQ 号' });
    if (!canLoginByCode(qq)) return sendJSON(res, 403, { ok: false, error: '该 QQ 没有绑定游戏ID，不能登录面板' });
    const gate = await groupMember(qq);
    if (!gate.ok) return sendJSON(res, 403, { ok: false, error: gate.error || '只有在小钠的群里才能登录面板' });
    const c = loginCodes.get(qq);
    if (!c || Date.now() > c.exp) return sendJSON(res, 401, { ok: false, error: '验证码已过期，请重新发送' });
    if (c.tries >= QQ_CODE_MAX_TRIES) { loginCodes.delete(qq); return sendJSON(res, 401, { ok: false, error: '验证码错太多次，请重新发送' }); }
    if (!safeEq(code, c.code)) {
      c.tries += 1;
      return sendJSON(res, 401, { ok: false, error: `验证码不对（还能试 ${QQ_CODE_MAX_TRIES - c.tries} 次）` });
    }
    loginCodes.delete(qq);
    const needSetPassword = !hasPassword(qq);
    const r = startSession(res, qq, clientIp(req), true);
    return sendJSON(res, r.status, { ...r.body, needSetPassword });
  }

  if (url.pathname === '/api/logout') {
    const token = parseCookies(req).xn_sess;
    if (token && sessions.delete(token)) saveSessions();
    // 退出登录也丢弃**本客户端**的试用会话（不落盘），并清掉试用客户端 Cookie
    if (trialReset) trialReset(parseCookies(req)[TRIAL_COOKIE]);
    res.setHeader('Set-Cookie', [
      `xn_sess=; Path=/; HttpOnly${cookieSecure()}; Max-Age=0`,
      `${TRIAL_COOKIE}=; Path=/; HttpOnly${cookieSecure()}; Max-Age=0`,
    ]);
    return sendJSON(res, 200, { ok: true });
  }

  // 网页直聊（原「私聊试用」）：必须登录，按所有者身份跑；不经过 QQ
  if (url.pathname === '/api/trial/chat' && req.method === 'POST') {
    const sess = sessionOf(req);
    if (!sess) return sendJSON(res, 401, { ok: false, error: '请先登录', login: true });
    if (sess.role !== 'owner') return sendJSON(res, 403, { ok: false, error: '只有所有者可以使用网页直聊' });
    if (!trialChat) return sendJSON(res, 503, { ok: false, error: '聊天未就绪（机器人还没起来）' });
    const cid = trialClientId(req, res);   // 每个浏览器一份内存历史，互不串
    const body = await readBody(req);
    let t = String(body.text || '').trim();
    const isVoice = !t && !!body.audio;
    if (isVoice) {
      // 浏览器录的是 16k 单声道 WAV（前端已重采样），直接落临时文件交给 FunASR
      const buf = Buffer.from(String(body.audio), 'base64');
      if (!buf.length) return sendJSON(res, 400, { ok: false, error: '语音内容为空' });
      if (buf.length > 12 * 1024 * 1024) return sendJSON(res, 400, { ok: false, error: '录音太长了（最多 60 秒）' });
      const fmt = /^(wav|mp3|ogg|webm|m4a)$/i.test(String(body.format || '')) ? String(body.format).toLowerCase() : 'wav';
      const tmp = path.join(os.tmpdir(), `xn-trial-${crypto.randomBytes(6).toString('hex')}.${fmt}`);
      fs.writeFileSync(tmp, buf);
      try {
        t = String((await transcribe({ path: tmp, format: fmt })) || '').trim();
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉就算了 */ }
      }
      if (!t) return sendJSON(res, 400, { ok: false, error: '语音没听清，再说一遍？' });
    }
    if (!t) return sendJSON(res, 400, { ok: false, error: '内容为空' });
    if (t.length > 500) return sendJSON(res, 400, { ok: false, error: '太长了（最多 500 字）' });
    try {
      const result = await trialChat(cid, t, { owner: true });
      const reply = typeof result === 'string' ? result : String((result && result.reply) || '');
      const voices = (result && Array.isArray(result.voices)) ? result.voices : [];
      if (!reply && !voices.length) return sendJSON(res, 502, { ok: false, error: '小钠没有返回内容' });
      return sendJSON(res, 200, { ok: true, reply, heard: isVoice ? t : '', voices });
    } catch (e) {
      // 把失败原因原样带回前端展示（如「AI 请求失败 (401)：...」「AI 超时」）
      const reason = String((e && e.message) || e || '未知错误');
      logger.warn(`[网页直聊] 这轮没回成：${reason}`);
      return sendJSON(res, 502, { ok: false, error: reason });
    }
  }

  // 网页直聊的流式版本：SSE 逐字推送，前端边收边显示。
  // 事件：{t:'open'} / {t:'heard',text} / {t:'delta',text} / {t:'reset'} / {t:'done',reply,voices} / {t:'error',error}
  if (url.pathname === '/api/trial/chat/stream' && req.method === 'POST') {
    const sess = sessionOf(req);
    if (!sess) return sendJSON(res, 401, { ok: false, error: '请先登录', login: true });
    if (sess.role !== 'owner') return sendJSON(res, 403, { ok: false, error: '只有所有者可以使用网页直聊' });
    if (!trialChat) return sendJSON(res, 503, { ok: false, error: '聊天未就绪（机器人还没起来）' });
    const cid = trialClientId(req, res);
    const body = await readBody(req);
    let t = String(body.text || '').trim();
    const isVoice = !t && !!body.audio;
    if (isVoice) {
      const buf = Buffer.from(String(body.audio), 'base64');
      if (!buf.length) return sendJSON(res, 400, { ok: false, error: '语音内容为空' });
      if (buf.length > 12 * 1024 * 1024) return sendJSON(res, 400, { ok: false, error: '录音太长了（最多 60 秒）' });
      const fmt = /^(wav|mp3|ogg|webm|m4a)$/i.test(String(body.format || '')) ? String(body.format).toLowerCase() : 'wav';
      const tmp = path.join(os.tmpdir(), `xn-trial-${crypto.randomBytes(6).toString('hex')}.${fmt}`);
      fs.writeFileSync(tmp, buf);
      try {
        t = String((await transcribe({ path: tmp, format: fmt })) || '').trim();
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉就算了 */ }
      }
      if (!t) return sendJSON(res, 400, { ok: false, error: '语音没听清，再说一遍？' });
    }
    if (!t) return sendJSON(res, 400, { ok: false, error: '内容为空' });
    if (t.length > 500) return sendJSON(res, 400, { ok: false, error: '太长了（最多 500 字）' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    req.on('close', () => { closed = true; });
    const send = (obj) => {
      if (closed) return;
      try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch { closed = true; }
    };
    const ping = setInterval(() => { if (!closed) { try { res.write(': ping\n\n'); } catch { closed = true; } } }, 15000);
    send({ t: 'open' });
    if (isVoice) send({ t: 'heard', text: t });
    const onDelta = (text) => send({ t: 'delta', text });
    onDelta.reset = () => send({ t: 'reset' });
    try {
      const result = await trialChat(cid, t, { owner: true, onDelta });
      const reply = typeof result === 'string' ? result : String((result && result.reply) || '');
      const voices = (result && Array.isArray(result.voices)) ? result.voices : [];
      send({ t: 'done', reply, voices });
    } catch (e) {
      const reason = String((e && e.message) || e || '未知错误');
      logger.warn(`[网页直聊] 这轮没回成：${reason}`);
      send({ t: 'error', error: reason });
    } finally {
      clearInterval(ping);
      try { res.end(); } catch { /* 已断开 */ }
    }
    return;
  }

  // 公开数据：服务器主页轮询用。不返回密钥、群号、坐标等敏感信息。
  if (url.pathname === '/api/home' && req.method === 'GET') {
    return sendJSON(res, 200, await homeSummary());
  }

  // 公开的 PCL 自定义主页（Homepage.xaml）：按请求地址生成，PCL 可直接当下载地址
  if (url.pathname === '/pcl/Homepage.xaml') {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const proto = req.socket && req.socket.encrypted ? 'https' : 'http';
    // 只接受正常的主机名 / IPv4 / [IPv6]:端口，防止把 Host 头原样塞进 XAML
    const okHost = /^[\w.-]+(:\d+)?$/.test(host) || /^\[[0-9a-fA-F:]+\](:\d+)?$/.test(host);
    const base = okHost ? `${proto}://${host}` : '';
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': 'inline; filename="Homepage.xaml"',
    });
    return res.end(pclHomepageXaml(base));
  }

  // 直聊会话不落盘：浏览器关闭时前端用 beacon 打到这，丢弃本客户端的内存历史
  if (url.pathname === '/api/trial/reset' && req.method === 'POST') {
    const sess = sessionOf(req);
    if (!sess) return sendJSON(res, 401, { ok: false, error: '未登录', login: true });
    if (sess.role !== 'owner') return sendJSON(res, 403, { ok: false, error: '只有所有者可以使用网页直聊' });
    if (trialReset) trialReset(trialClientId(req, res));
    return sendJSON(res, 200, { ok: true });
  }

  // 当前登录身份（前端据此决定进管理面板还是「我的账号」）
  if (url.pathname === '/api/session' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) return sendJSON(res, 401, { ok: false, error: '未登录', login: true });
    return sendJSON(res, 200, { ok: true, qq: s.qq, role: s.role, viaCode: s.code, hasPassword: hasPassword(s.qq) });
  }

  if (!url.pathname.startsWith('/api/')) return sendJSON(res, 404, { error: 'not found' });

  // 其余所有接口一律要求登录（含日志、授权列表、接管）
  const sess = sessionOf(req);
  if (!sess) return sendJSON(res, 401, { ok: false, error: '未登录', login: true });
  // 权限隔离：只有所有者能碰全部管理接口；主人/管理员额外可用 /api/admin/*，其他人只能用自己的 /api/me/*
  const adminApi = url.pathname === '/api/admin' || url.pathname.startsWith('/api/admin/');
  const marksApi = url.pathname === '/api/heatmap/marks';
  const heatApi = marksApi || url.pathname === '/api/heatmap';
  if (sess.role !== 'owner'
    && !url.pathname.startsWith('/api/me')
    && !heatApi
    && !(adminApi && canAdmin(sess.role))) {
    return sendJSON(res, 403, { ok: false, error: '没有管理权限' });
  }

  // ---------- 我的账号（所有登录用户）：管理自己的游戏绑定 / 改密码 ----------
  if (url.pathname === '/api/me' && req.method === 'GET') {
    const ids = getGameIdsOf(sess.qq).map((id) => ({ id, qq: sess.qq }));
    return sendJSON(res, 200, {
      ok: true, qq: sess.qq, role: sess.role, viaCode: sess.code,
      hasPassword: hasPassword(sess.qq), bindings: ids,
    });
  }
  // 我的家：只查当前 QQ 名下绑定的游戏ID（HuskHomes）
  if (url.pathname === '/api/me/homes' && req.method === 'GET') {
    const homes = [];
    for (const id of getGameIdsOf(sess.qq)) {
      try {
        for (const h of await apiGetHomes(id)) homes.push({ gameId: id, ...h });
      } catch (e) {
        homes.push({ gameId: id, error: String((e && e.message) || e) });
      }
    }
    return sendJSON(res, 200, { ok: true, homes });
  }
  // 游戏登录密码（PluxLogin）：只能改自己绑定游戏ID 的密码
  if (url.pathname === '/api/me/game-password' && req.method === 'POST') {
    const body = await readBody(req);
    const gameId = String(body.gameId || '').trim();
    const oldPassword = String(body.oldPassword || '');
    const newPassword = String(body.newPassword || '');
    const ids = getGameIdsOf(sess.qq);
    if (!ids.some((id) => String(id).toLowerCase() === gameId.toLowerCase())) {
      return sendJSON(res, 403, { ok: false, error: '只能改自己绑定游戏ID 的密码' });
    }
    if (newPassword.length < 6 || newPassword.length > 32) {
      return sendJSON(res, 400, { ok: false, error: '新密码需要 6-32 位' });
    }
    try {
      await apiPluxSetPassword(gameId, oldPassword, newPassword, true);
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (url.pathname === '/api/me/unbind' && req.method === 'POST') {
    const b = await readBody(req);
    const gameId = String(b.gameId || '').trim();
    if (!gameId) return sendJSON(res, 400, { ok: false, error: '请选择要解绑的游戏ID' });
    const r = await apiUnbindSelf(sess.qq, gameId);
    if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
    logger.info(`[面板] QQ ${sess.qq} 自助解绑游戏ID ${gameId}`);
    return sendJSON(res, 200, { ok: true, msg: r.msg });
  }
  if (url.pathname === '/api/me/bind/start' && req.method === 'POST') {
    const b = await readBody(req);
    const r = await apiStartBind(sess.qq, String(b.gameId || '').trim());
    if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
    // startBind 返回的是 PNG Buffer，转成 data URL 给网页显示
    const img = Buffer.isBuffer(r.image) ? 'data:image/png;base64,' + r.image.toString('base64') : String(r.image || '');
    return sendJSON(res, 200, { ok: true, image: img, gameId: r.gameId, ttlSec: r.ttlSec });
  }
  if (url.pathname === '/api/me/bind/verify' && req.method === 'POST') {
    const b = await readBody(req);
    const ans = String(b.code || '').trim();
    const r = await apiAnswerCaptcha(sess.qq, ans);
    if (!r.handled) return sendJSON(res, 400, { ok: false, error: '没有待验证的绑定，请先点「发送验证」' });
    if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.msg || '验证失败' });
    logger.info(`[面板] QQ ${sess.qq} 自助绑定成功：${r.msg || ''}`);
    return sendJSON(res, 200, { ok: true, msg: r.msg || '绑定成功' });
  }
  if (url.pathname === '/api/me/password' && req.method === 'POST') {
    const b = await readBody(req);
    const oldPass = String(b.oldPass || '');
    const newPass = String(b.newPass || '');
    // 按 Unicode 字符计数：中文/emoji 都算一位（长度按码点，不按 UTF-16 单元）
    const passLen = [...newPass].length;
    if (passLen < 6 || passLen > 64) return sendJSON(res, 400, { ok: false, error: '新密码长度 6-64 位（支持中文）' });
    // 验证码登录的会话本身就证明了 QQ 归属，允许不输原密码直接重设（忘记密码的恢复路径）
    if (hasPassword(sess.qq) && !sess.code && !verifyPassword(sess.qq, oldPass)) {
      return sendJSON(res, 400, { ok: false, error: '原密码不对' });
    }
    if (!setPassword(sess.qq, newPass)) return sendJSON(res, 500, { ok: false, error: '保存失败' });
    logger.info(`[面板] QQ ${sess.qq} 已修改网页密码`);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 热力图标记：按登录 QQ 分开存，只能读写自己的 ----------
  if (marksApi) {
    const key = `u:${sess.qq}`;
    if (req.method === 'GET') {
      const all = loadHeatMarks();
      const marks = all[key] && typeof all[key] === 'object' ? all[key] : {};
      return sendJSON(res, 200, { ok: true, marks });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const clean = sanitizeHeatMarks(body && body.marks);
      const all = loadHeatMarks();
      if (Object.keys(clean).length) all[key] = clean;
      else delete all[key];
      if (!writeJsonAtomic(HEAT_MARKS_FILE, all)) {
        return sendJSON(res, 500, { ok: false, error: '保存失败' });
      }
      return sendJSON(res, 200, { ok: true });
    }
    return sendJSON(res, 405, { ok: false, error: '方法不支持' });
  }

  // ---------- 位置热力图数据：所有者看全服，其他人只看自己绑定的游戏ID ----------
  if (heatApi && req.method === 'GET') {
    const isOwner = sess.role === 'owner';
    // 非所有者只允许看自己名下账号的数据（大小写不敏感）
    const mineIds = isOwner ? null : getGameIdsOf(sess.qq);
    const mineSet = mineIds ? new Set(mineIds.map((x) => String(x).toLowerCase())) : null;
    if (mineSet && !mineSet.size) {
      return sendJSON(res, 200, { ok: true, since: 0, players: [], online: [], mine: true, boundIds: [] });
    }
    if (!mcConnected()) return sendJSON(res, 200, { ok: false, error: 'MC 服务器还没连上桥' });
    try {
      const since = Number(new URL(req.url, 'http://x').searchParams.get('since')) || 0;
      const d = await apiGetPlayerPositions(since);
      if (d.unit !== 'chunk') {
        return sendJSON(res, 502, { ok: false, error: '服务器 mod 版本过旧（需要 2.12.0），请先把新版 mod 放到 MC 服务器' });
      }
      // 在线名单带维度：图例里显示「在线 · 主世界」
      let online = [];
      try {
        online = (await apiGetPlayers()).map((p) => ({ name: p.name, dim: p.dim || '' }));
      } catch { /* 忽略 */ }
      let players = Array.isArray(d.players) ? d.players : [];
      if (mineSet) {
        players = players.filter((p) => mineSet.has(String(p.name || '').toLowerCase()));
        online = online.filter((p) => mineSet.has(String(p.name || '').toLowerCase()));
      }
      return sendJSON(res, 200, {
        ok: true, since, players, online, mine: !isOwner, boundIds: mineIds || [],
      });
    } catch (e) {
      const msg = String((e && e.message) || e);
      const old = /404|not\s*found/i.test(msg);
      return sendJSON(res, 502, {
        ok: false,
        error: old
          ? '服务器 mod 版本过旧（需要 2.12.0），请先把新版 mod 放到 MC 服务器'
          : `读取位置失败：${msg}`,
      });
    }
  }

  // ---------- 管理子页：管理所有人的账户与绑定（所有者/主人/管理员） ----------
  if (adminApi) {
    if (!canAdmin(sess.role)) return sendJSON(res, 403, { ok: false, error: '没有管理权限' });

    if (url.pathname === '/api/admin/users' && req.method === 'GET') {
      const ov = bindingOverview();
      const map = new Map();
      const add = (qq) => {
        const k = String(qq || '').trim();
        if (!/^\d{5,14}$/.test(k)) return null;
        if (!map.has(k)) {
          map.set(k, {
            qq: k, ids: [], role: perm.role(k), banned: false, banReason: '', hasPassword: hasPassword(k),
          });
        }
        return map.get(k);
      };
      for (const b of ov.bound) {
        const u = add(b.qq);
        if (u) { u.ids = b.ids.slice(); u.banned = !!b.banned; u.banReason = b.banReason || ''; }
      }
      for (const b of ov.bans) {
        const u = add(b.qq);
        if (u) { u.banned = true; u.banReason = b.reason || ''; }
      }
      for (const q of listAccounts()) add(q);
      for (const q of [perm.getMaster2(), ...perm.listExtraOwners(), ...perm.listExtraAdmins(), ...perm.listAuthorized()]) add(q);
      const ROLE_NAME = { owner: '所有者', master: '主人', admin: '管理员', authorized: '授权用户', guest: '普通用户' };
      const RANK = { owner: 0, master: 1, admin: 2, authorized: 3, guest: 4 };
      const users = [...map.values()]
        .map((u) => ({ ...u, roleName: ROLE_NAME[u.role] || u.role }))
        .sort((a, b) => (RANK[a.role] - RANK[b.role]) || a.qq.localeCompare(b.qq));
      return sendJSON(res, 200, { ok: true, group: BRIDGE_GROUP, users, maxPerQQ: ov.maxPerQQ });
    }

    if (url.pathname === '/api/admin/bind' && req.method === 'POST') {
      const b = await readBody(req);
      const target = String(b.qq || '').trim();
      const gameId = String(b.gameId || '').trim();
      const r = await apiForceBind(target, gameId);
      if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
      logger.info(`[面板] ${sess.qq}(${sess.role}) 给 QQ ${target} 绑定游戏ID ${gameId}`);
      return sendJSON(res, 200, { ok: true, ids: r.ids });
    }

    if (url.pathname === '/api/admin/unbind' && req.method === 'POST') {
      const b = await readBody(req);
      const target = String(b.qq || '').trim();
      const gameId = String(b.gameId || '').trim();
      const r = await apiForceUnbind(target, gameId);
      if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
      logger.info(`[面板] ${sess.qq}(${sess.role}) 解绑 QQ ${target} 的游戏ID ${gameId}`);
      return sendJSON(res, 200, { ok: true, ids: r.ids });
    }

    if (url.pathname === '/api/admin/password/clear' && req.method === 'POST') {
      const b = await readBody(req);
      const target = String(b.qq || '').trim();
      if (!/^\d{5,14}$/.test(target)) return sendJSON(res, 400, { ok: false, error: 'QQ 号格式不对' });
      if (target === String(process.env.BOT_OWNER || '').trim()) {
        return sendJSON(res, 403, { ok: false, error: '所有者的密码不能在这里清除' });
      }
      if (!deletePassword(target)) return sendJSON(res, 404, { ok: false, error: '该 QQ 没设置网页密码' });
      logger.info(`[面板] ${sess.qq}(${sess.role}) 清除了 QQ ${target} 的网页密码`);
      return sendJSON(res, 200, { ok: true });
    }

    return sendJSON(res, 404, { ok: false, error: 'api not found' });
  }

  if (url.pathname === '/api/status') {
    const ls = await connectionStatus();
    const bt = bridgeTarget();
    return sendJSON(res, 200, {
      serviceUp: true,
      model: process.env.AI_MODEL || 'deepseek-flash',
      webuiPort,
      owner: perm.getOwner(),
      // 联网搜索 / 图像识别 / MC 桥：让状态页看得见当前切在哪个后端
      search: { enabled: isSearchEnabled(), provider: searchSettings().provider },
      vision: { provider: String(((config() && config().vision) || {}).provider || 'ai') },
      mcBridge: { mode: bt.mode, base: bt.base, connected: mcConnected() },
      ...ls,
    });
  }

  // 终端实时日志（与终端输出一致）
  if (url.pathname === '/api/logs') {
    return sendJSON(res, 200, { logs: logs.slice(-200) });
  }

  // 功能列表：直接复用 #帮助 的命令表（help.js 是唯一数据源，避免网页与 QQ 菜单说法不一致）
  if (url.pathname === '/api/features') {
    return sendJSON(res, 200, { commands: HELP_CMDS, tiers: TIERS });
  }

  if (url.pathname === '/api/perms') {
    const master2 = perm.getMaster2();
    const extraOwners = perm.listExtraOwners();
    return sendJSON(res, 200, {
      owner: perm.getOwner(),
      master2,
      masters: [master2, ...extraOwners].filter(Boolean),
      extraOwners,
      admins: [
        ...(process.env.BOT_ADMINS || '').split(',').map((s) => s.trim()).filter(Boolean),
        ...perm.listExtraAdmins(),
      ],
      authorized: perm.listAuthorized(),
      pending: perm.listPending(),
    });
  }

  if (url.pathname === '/api/perm/request' && req.method === 'POST') {
    const { qq } = await readBody(req);
    if (!/^\d{5,14}$/.test(String(qq))) return sendJSON(res, 400, { error: 'QQ 号格式错误' });
    const r = await apiPermRequest(String(qq));
    if (r.ok && notifyOwner && !standalone()) {
      notifyOwner(`收到授权申请：QQ ${qq}\n主人请回复：\n#授权 ${qq}   同意\n#拒绝授权 ${qq}   拒绝`).catch(() => {});
    }
    return sendJSON(res, 200, { ok: r.ok, msg: r.msg, pending: r.pending || perm.listPending() });
  }

  // 授权变更仅由主人在 QQ 侧执行，面板不开放直接增删

  // ---------- 绑定管理（已绑定用户 + 解绑记录 + 封禁名单） ----------
  if (url.pathname === '/api/bindings' && req.method === 'GET') {
    // 游戏内封禁名单要问服务器 mod；桥没连上/旧版 mod 时 gameBans 为 null，前端据此提示。
    // gameBansProvider 说明名单来自原版还是 Paradigm，gameBansError 带上失败原因（别冒充"没有封禁"）。
    let gameBans = null;
    let gameBansProvider = '';
    let gameBansError = '';
    if (mcConnected()) {
      try {
        const gb = await apiGetGameBans();
        gameBans = gb.bans;
        gameBansProvider = gb.provider;
      } catch (e) {
        gameBansError = e.message;
      }
    }
    return sendJSON(res, 200, {
      ok: true, ...bindingOverview(), gameBans, gameBansProvider, gameBansError, mcConnected: mcConnected(),
    });
  }
  if (url.pathname === '/api/bindings' && req.method === 'POST') {
    const { action, qq, gameId, at, time, reason, player, id } = await readBody(req);
    if (action === 'unbind') {
      const r = await apiForceUnbind(qq, gameId);
      return sendJSON(res, r.ok ? 200 : 400, r.ok ? { ok: true, msg: r.msg, ids: r.ids } : { ok: false, error: r.error });
    }
    // QQ 号封禁：其名下已绑定的游戏ID 逐个同步进服务器封禁名单（每个 ID 单独确认是否真的生效）
    if (action === 'ban') {
      const r = await apiBanUser(qq, time, reason);
      if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
      let synced = [];
      let failed = [];
      if (r.ids && r.ids.length && mcConnected()) {
        const g = await apiBanEachPlayer(r.ids, true, r.reason || 'QQ封禁')
          .catch(() => ({ done: [], failed: r.ids }));
        synced = g.done;
        failed = g.failed;
      }
      return sendJSON(res, 200, { ok: true, permanent: r.permanent, until: r.until, ids: r.ids, synced, failed });
    }
    // 删除 QQ 封禁记录（解封，同时解除封禁时解绑的游戏ID 的游戏内封禁）
    if (action === 'unban') {
      const r = await apiUnbanUser(qq);
      if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
      let lifted = [];
      let failed = [];
      if (r.ids && r.ids.length && mcConnected()) {
        const g = await apiUnbanEachPlayer(r.ids).catch(() => ({ done: [], failed: r.ids }));
        lifted = g.done;
        failed = g.failed;
      }
      return sendJSON(res, 200, { ok: true, ids: r.ids || [], lifted, failed });
    }
    // 按惩罚ID撤销（Paradigm 的 P-xxx；原版不支持）
    if (action === 'revokeGame') {
      const rid = String(id || '').trim();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(rid)) return sendJSON(res, 400, { ok: false, error: '惩罚ID格式不对' });
      if (!mcConnected()) return sendJSON(res, 400, { ok: false, error: 'MC 服务器未连接' });
      const g = await apiRevokePunishments([rid]).catch(() => ({ done: [], failed: [rid] }));
      if (!g.done.includes(rid)) return sendJSON(res, 400, { ok: false, error: '撤销失败（原版名单请按玩家名解封）', failed: g.failed });
      return sendJSON(res, 200, { ok: true, done: g.done });
    }
    // 直接封禁 / 解封游戏ID
    if (action === 'banGame' || action === 'unbanGame') {
      const name = String(player || gameId || '').trim();
      if (!/^[\p{L}\p{N}_]{1,16}$/u.test(name)) return sendJSON(res, 400, { ok: false, error: '游戏ID 格式不对' });
      if (!mcConnected()) return sendJSON(res, 400, { ok: false, error: 'MC 服务器未连接' });
      const banned = action === 'banGame';
      const r = await apiBanPlayers([name], banned, banned ? String(reason || '').trim() : '');
      if (!r) return sendJSON(res, 400, { ok: false, error: '调用服务器失败（mod 版本过旧？）' });
      // 新版 mod 会明确返回 ok:false + error（如 Paradigm 存储后端不支持、命令执行失败）
      if (r.ok === false) return sendJSON(res, 400, { ok: false, error: String(r.error || '服务器执行失败') });
      if (Array.isArray(r.failed) && r.failed.includes(name)) {
        const why = (r.errors && r.errors[name]) || '服务器执行失败';
        return sendJSON(res, 400, { ok: false, error: why });
      }
      return sendJSON(res, 200, { ok: true, provider: r.provider || '' });
    }
    // 解绑记录：撤销（重新绑回） / 删除单条
    if (action === 'restoreUnbind') {
      const r = await apiRestoreUnbind(qq, gameId, at);
      return sendJSON(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { ok: false, error: r.error });
    }
    if (action === 'deleteUnbind') {
      const r = await apiDeleteUnbind(qq, gameId, at);
      return sendJSON(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { ok: false, error: r.error });
    }
    if (action === 'clearUnbinds') {
      return sendJSON(res, 200, { ok: true, cleared: await apiClearUnbinds() });
    }
    return sendJSON(res, 400, { ok: false, error: '未知操作' });
  }

  // 连接状态：SnowLuma 是否就绪、QQ 是否在跑、机器人是否连上
  if (url.pathname === '/api/connection/status') {
    return sendJSON(res, 200, await connectionStatus());
  }

  // SnowLuma 自己的运行日志（末尾若干行）
  if (url.pathname === '/api/snowluma/logs') {
    return sendJSON(res, 200, { logs: tailSnowlumaLog(80) });
  }

  // ---------- QQ 空间自动说说 ----------
  if (url.pathname === '/api/qzone/status') {
    return sendJSON(res, 200, { ok: true, ...(await apiQzoneStatus()) });
  }
  if (url.pathname === '/api/qzone/post-now' && req.method === 'POST') {
    try {
      const r = await apiQzonePostNow();
      return sendJSON(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJSON(res, 502, { ok: false, error: e.message });
    }
  }

  // ---------- 会话管理（群聊/单聊各自覆盖全局设置）----------
  // 会话列表来源：最近消息流里出现过的会话 + 已存有覆盖记录的会话
  if (url.pathname === '/api/chat-settings' && req.method === 'GET') {
    const keys = [];
    for (const k of chatCfg.listKeys()) if (!keys.includes(k)) keys.push(k);
    for (let i = takeover.msgs.length - 1; i >= 0 && keys.length < 200; i--) {
      const k = takeover.msgs[i].key;
      if (k && !keys.includes(k)) keys.push(k);
    }
    return sendJSON(res, 200, {
      global: config(),                       // 全局设置（config.json）
      env: readEnvValues(),                   // .env 里已写了的同名配置项
      stats: convStats.all(),                 // 每个会话累计的唤起 / 回复次数
      conversations: chatCfg.allOverrides(),   // 各会话的覆盖项
      keys,
    });
  }
  if (url.pathname === '/api/chat-settings' && req.method === 'POST') {
    const { key, patch } = await readBody(req);
    const r = chatCfg.set(key, patch || {});
    if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
    return sendJSON(res, 200, { ok: true, overrides: r.overrides, effective: chatCfg.getEffective(key) });
  }

  // 会话列表：机器人加入的全部群聊 + 全部好友（主人私聊默认置顶）
  if (url.pathname === '/api/conversations' && req.method === 'GET') {
    const list = await listConversations();
    return sendJSON(res, 200, { ok: true, ...list });
  }
  // 置顶 / 取消置顶
  if (url.pathname === '/api/conversations/pin' && req.method === 'POST') {
    const { key, pinned } = await readBody(req);
    const r = chatCfg.setPin(key, !!pinned);
    if (!r.ok) return sendJSON(res, 400, { ok: false, error: r.error });
    return sendJSON(res, 200, { ok: true, pinned: chatCfg.pinnedKeys() });
  }

  // ---------- 网页 QQ 客户端：最近会话 / 消息 / 发消息 ----------
  // 会话列表来自内存收件箱（机器人收到的 + 发出的消息），名字用群列表/好友列表补全
  if (url.pathname === '/api/qq/conversations' && req.method === 'GET') {
    const fx = await fetchGroupsAndFriends();
    const names = new Map([...fx.groups, ...fx.friends].map((x) => [x.key, x.name]));
    const rawList = await apiInboxList();
    const list = await Promise.all(rawList.map(async (c) => {
      const name = names.get(c.key) || c.name || c.id;
      if (name !== c.name) await apiInboxSetName(c.key, name);
      return { ...c, name };
    }));
    return sendJSON(res, 200, { ok: true, connected: bot.connected, list });
  }

  // 某会话的消息：after 用于增量拉取（只返回 id 更大的），打开即清未读
  if (url.pathname === '/api/qq/messages' && req.method === 'GET') {
    const key = String(url.searchParams.get('key') || '');
    if (!/^(g|p):\d{5,14}$/.test(key)) return sendJSON(res, 400, { ok: false, error: 'key 格式错误' });
    const after = Number(url.searchParams.get('after') || 0) || 0;
    const fx = await fetchGroupsAndFriends();
    const hit = [...fx.groups, ...fx.friends].find((x) => x.key === key);
    if (hit) await apiInboxSetName(key, hit.name);
    const name = hit ? hit.name : (standalone() ? (await coreRpc('inboxConvName', [key])) || key.slice(2) : (convName(key) || key.slice(2)));
    const list = await apiInboxMessages(key, after);
    await apiInboxMarkRead(key);
    return sendJSON(res, 200, {
      ok: true, key, name,
      kind: key.startsWith('g:') ? 'group' : 'private',
      messages: list,
      connected: bot.connected,
    });
  }

  // 从网页发消息到真实 QQ（走机器人自己的 OneBot 连接）
  if (url.pathname === '/api/qq/send' && req.method === 'POST') {
    const { key, text } = await readBody(req);
    const k = String(key || '');
    const t = String(text || '').trim();
    if (!/^(g|p):\d{5,14}$/.test(k)) return sendJSON(res, 400, { ok: false, error: 'key 格式错误' });
    if (!t) return sendJSON(res, 400, { ok: false, error: '内容为空' });
    if (t.length > 2000) return sendJSON(res, 400, { ok: false, error: '太长了（最多 2000 字）' });
    if (standalone()) {
      try {
        const r = await coreRpc('inboxSend', [k, t]);
        return sendJSON(res, 200, { ok: true, message: r && r.message ? r.message : null });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    }
    const send = getSendMsg();
    if (!send) return sendJSON(res, 200, { ok: false, error: '机器人未连接 SnowLuma' });
    try {
      if (k.startsWith('g:')) await send('send_group_msg', { group_id: k.slice(2), message: [{ type: 'text', data: { text: t } }] });
      else await send('send_private_msg', { user_id: k.slice(2), message: [{ type: 'text', data: { text: t } }] });
      // callApi 里已经记了这条外发消息，这里把最新一条带回去让网页立刻显示
      const msgs = inboxMessages(k, 0);
      const last = msgs[msgs.length - 1] || null;
      return sendJSON(res, 200, { ok: true, message: last && last.dir === 'out' ? last : null });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, error: e.message });
    }
  }

  // 全局设置 = config.json：查看 / 编辑（写入后热加载生效）
  if (url.pathname === '/api/global-config' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, config: config(), env: readEnvValues() });
  }
  if (url.pathname === '/api/global-config' && req.method === 'POST') {
    const body = await readBody(req);
    const base = config();
    const next = {
      rateLimit: { ...base.rateLimit },
      cooldown: { ...base.cooldown },
      engage: { ...base.engage },
      chat: { ...base.chat },
      notice: { ...base.notice },
      asr: { ...base.asr },
      tts: { ...base.tts },
      bind: { ...base.bind },
      // 搜索 / 图像识别 / MC 桥接：可直接在网页切换后端与地址
      search: { ...base.search },
      vision: { ...base.vision },
      bridge: { ...base.bridge },
      filter: { ...base.filter },
      qzone: { ...base.qzone },
      ai: { ...base.ai },
      memory: { ...base.memory },
    };
    // 只接受已知段下的已知键，避免往 config.json 里塞入无关字段
    const submitted = new Set();
    for (const seg of ['rateLimit', 'cooldown', 'engage', 'chat', 'notice', 'asr', 'tts', 'bind', 'search', 'vision', 'bridge', 'filter', 'qzone', 'ai', 'memory']) {
      const b = body && body[seg];
      if (!b || typeof b !== 'object') continue;
      for (const k of Object.keys(next[seg])) if (k in b) { next[seg][k] = b[k]; submitted.add(seg + '.' + k); }
    }
    // 空间动态参数做边界校正：间隔 1~7 天、评论频率 0~10、查看权限只允许支持的值
    next.qzone = normalizeQzone(next.qzone);
    // AI / 记忆参数做边界校正：上下文 5~100 条、温度 0~2、每人记忆 5~100 条、思考强度只认已知值
    next.ai = normalizeAi(next.ai);
    next.memory = normalizeMemory(next.memory);
    // 语音：TTS 后端只认 xiaomi / edge（空=自动），ASR 只认 mimo / local / custom
    next.tts = normalizeTts(next.tts);
    next.asr = normalizeAsr(next.asr);
    // .env 里已经写了的项：值写回 .env，config.json 对应字段清空，让 .env 成为唯一来源
    const envNow = readEnvValues();
    const envUpdates = {};
    for (const seg of Object.keys(ENV_BACKED)) {
      for (const field of Object.keys(ENV_BACKED[seg])) {
        const key = ENV_BACKED[seg][field];
        if (!Object.prototype.hasOwnProperty.call(envNow, key)) continue; // .env 没写 → 仍存 config.json
        if (submitted.has(seg + '.' + field)) {
          envUpdates[key] = String(next[seg][field] ?? '').trim();
        }
        next[seg][field] = '';
      }
    }
    if (!writeEnvValues(envUpdates)) return sendJSON(res, 500, { ok: false, error: '写入 .env 失败' });
    if (!writeJsonAtomic(CONFIG_PATH, next)) return sendJSON(res, 500, { ok: false, error: '写入 config.json 失败' });
    reloadConfig(); // 立即热加载生效（MC 桥换地址/开关由 index.js 的配置监听在 1 秒内重连）
    // 独立面板模式下让 Bot 核心也立刻重读（核心自己有 1 秒轮询兜底，这里只是更快）
    if (standalone()) coreRpc('reloadConfig', []).catch(() => {});
    return sendJSON(res, 200, { ok: true, config: config(), env: readEnvValues() });
  }

  // ---------- AI 接口管理：增删自定义接口 / 切换当前用哪个 ----------
  if (url.pathname === '/api/ai-providers' && req.method === 'GET') {
    const list = listProviders().map((p) => ({
      id: p.id,
      name: p.name,
      url: p.url,
      model: p.model,
      hasKey: !!p.key,
      // 只回显前后几位，够辨认就行，别把完整密钥发到浏览器
      keyHint: p.key ? p.key.slice(0, 3) + '…' + p.key.slice(-3) : '',
    }));
    return sendJSON(res, 200, { ok: true, active: getActiveId(), list });
  }
  if (url.pathname === '/api/ai-providers' && req.method === 'POST') {
    const b = await readBody(req);
    const action = String((b && b.action) || '');
    let r;
    if (action === 'save') r = saveProvider(b);
    else if (action === 'delete') r = deleteProvider(b.id);
    else if (action === 'active') r = setActive(b.id);
    else return sendJSON(res, 400, { ok: false, error: '未知操作' });
    if (!r.ok) return sendJSON(res, 400, r);
    logger.info(`[AI接口] ${action === 'save' ? '已保存' : action === 'delete' ? '已删除' : '已切换'}（active=${getActiveId() || '自动'}）`);
    return sendJSON(res, 200, { ok: true, active: getActiveId(), list: listProviders().map((p) => ({ id: p.id, name: p.name, url: p.url, model: p.model, hasKey: !!p.key, keyHint: p.key ? p.key.slice(0, 3) + '…' + p.key.slice(-3) : '' })) });
  }

  // ---------- 人工接管（三态：auto 自动 / manual 人工 / hybrid 混合） ----------
  if (url.pathname === '/api/takeover' && req.method === 'POST') {
    const { key, mode } = await readBody(req);
    if (!/^(p|g):\d{5,14}$/.test(String(key))) return sendJSON(res, 400, { error: 'key 格式错误（p:QQ 或 g:群号）' });
    if (!['auto', 'manual', 'hybrid'].includes(String(mode))) return sendJSON(res, 400, { error: 'mode 应为 auto/manual/hybrid' });
    const r = await apiTakeoverSet(key, mode);
    return sendJSON(res, 200, { ok: true, modes: { ...(r && r.modes ? r.modes : takeover.modes) } });
  }
  if (url.pathname === '/api/takeover') {
    return sendJSON(res, 200, { modes: { ...takeover.modes }, msgs: takeover.msgs.slice(-120), audit: takeover.audit.slice(-20) });
  }
  if (url.pathname === '/api/takeover/send' && req.method === 'POST') {
    const { key, text } = await readBody(req);
    const text2 = String(text || '').trim();
    if (!/^(p|g):\d{5,14}$/.test(String(key)) || !text2) return sendJSON(res, 400, { error: 'key 或内容格式错误' });
    if (standalone()) {
      try {
        await apiTakeoverSend(key, text2);
        return sendJSON(res, 200, { ok: true });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    }
    const send = getSendMsg();
    if (!send) return sendJSON(res, 200, { ok: false, error: '机器人未连接 SnowLuma' });
    const isGroup = String(key).startsWith('g:');
    const id = String(key).slice(2);
    try {
      if (isGroup) await send('send_group_msg', { group_id: id, message: [{ type: 'text', data: { text: text2 } }] });
      else await send('send_private_msg', { user_id: id, message: [{ type: 'text', data: { text: text2 } }] });
      pushTakeoverMsg({ key: String(key), dir: 'out', from: 'me', text: text2, t: Date.now() });
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, error: e.message });
    }
  }

  return sendJSON(res, 404, { error: 'api not found' });
}

/** 去掉 IPv6 字面量外层的方括号（WEBUI_HOST=[::] → ::） */
function bareHostOf(h) {
  return String(h || '').trim().replace(/^\[(.*)\]$/, '$1');
}
/** 通配监听地址：IPv4 的 0.0.0.0 或 IPv6 的 :: */
function isWildcardHost(h) {
  const b = bareHostOf(h);
  return b === '0.0.0.0' || b === '::' || b === '0:0:0:0:0:0:0:0';
}
/** 拼进 URL 的主机名：IPv6 必须带方括号 */
function hostForUrl(h) {
  const b = bareHostOf(h);
  if (!b) return 'localhost';
  return b.includes(':') ? `[${b}]` : b;
}

/** HTTP → HTTPS 跳转（默认 80 端口；WEBUI_HTTP_PORT=0 关闭） */
function startHttpRedirect(host, port, httpsPort) {
  const fallback = isWildcardHost(host) ? 'localhost' : hostForUrl(host);
  const srv = http.createServer((req, res) => {
    const h = String(req.headers.host || '').replace(/:\d+$/, '') || fallback;
    const target = `https://${h}${httpsPort === 443 ? '' : ':' + httpsPort}${req.url || '/'}`;
    res.writeHead(308, { Location: target, 'Cache-Control': 'no-store' });
    res.end();
  });
  srv.on('error', (e) => logger.warn(`⚠️  HTTP 跳转端口 ${port} 监听失败（${e.code || e.message}），请直接用 https 访问面板。`));
  srv.listen(port, host, () => logger.info(`↪️  HTTP :${port} → HTTPS :${httpsPort} 跳转已开启`));
  return srv;
}

export async function startWebUI() {
  if (!PANEL_PASS) {
    throw new Error('WebUI 未启动：请在 .env 里设置 WEBUI_PASSWORD（面板密码，不允许为空）。'
      + '可参考 .env.example。');
  }
  const host = bareHostOf(process.env.WEBUI_HOST || '127.0.0.1');
  const httpsOn = useHttps();
  const port = Number(process.env.WEBUI_PORT) || (httpsOn ? 443 : 80);
  const scheme = httpsOn ? 'https' : 'http';

  const handler = (req, res) => {
    const url = new URL(req.url, `${scheme}://localhost`);
    if (webuiGuard(req, res, url)) return;
    route(req, res, url).catch((e) => sendJSON(res, 500, { error: e.message }));
  };

  // HTTPS 才生成 / 复用证书；HTTP 模式完全不碰证书与证书库
  const server = httpsOn ? https.createServer(ensureTls(), handler) : http.createServer(handler);

  // ---- 网页 QQ（Stapxs）的 OneBot WebSocket 反向代理 ----
  // 浏览器连 ws://<面板地址>/ssqq/ws（同源、免 token），服务端补 ONEBOT_TOKEN 后转到 127.0.0.1:3001。
  // 这样既不用把 OneBot 端口/token 暴露给前端，也不用给 OneBot 开 CORS。
  const ssqqWss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* 坏请求直接丢弃 */ }
    if (pathname !== '/ssqq/ws') { socket.destroy(); return; }
    const wsSess = sessionOf(req);
    if (!wsSess) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (wsSess.role !== 'owner') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    ssqqWss.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WebSocket(ONEBOT_WS_URL, {
        headers: ONEBOT_TOKEN ? { Authorization: `Bearer ${ONEBOT_TOKEN}` } : {},
      });
      const pending = [];   // 上游还没 open 时浏览器先发的帧先攒着
      client.on('message', (data, isBinary) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
        else pending.push([data, isBinary]);
      });
      upstream.on('open', () => {
        logger.info(`🌐 网页 QQ 已接入 OneBot（${ONEBOT_WS_URL}）`);
        for (const [data, isBinary] of pending.splice(0)) upstream.send(data, { binary: isBinary });
      });
      upstream.on('message', (data, isBinary) => {
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
      });
      upstream.on('close', () => { try { client.close(); } catch { /* 已断开 */ } });
      upstream.on('error', (e) => {
        logger.warn(`🌐 网页 QQ 连接 OneBot 失败：${e.message}`);
        try { client.close(); } catch { /* 已断开 */ }
      });
      client.on('close', () => { try { upstream.close(); } catch { /* 已断开 */ } });
      client.on('error', () => { try { upstream.close(); } catch { /* 已断开 */ } });
    });
  });

  // 端口被占用时自动顺延，避免整个面板起不来：
  // 443 常被 IIS、nginx、Steam++(Watt Toolkit) 等占用，硬绑会 EADDRINUSE。
  // 依次尝试「配置端口 → 备选端口 → 由系统分配(0)」，最后一个必然成功。
  const candidates = [...new Set(httpsOn ? [port, 8443, 9443, 0] : [port, 8080, 9080, 0])];
  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i];
    try {
      await new Promise((resolve, reject) => {
        const onErr = (e) => { server.removeListener('listening', onOk); reject(e); };
        const onOk = () => { server.removeListener('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(p, host);
      });
      const actual = server.address().port;
      webuiPort = actual;
      // 记下实际端口，供更新看门狗判断新版本是否真的起来了（端口被占用时会顺延）
      try {
        fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
        fs.writeFileSync(path.join(ROOT, 'data', 'webui-port.json'), JSON.stringify({ port: actual, https: httpsOn }));
      } catch { /* 写不了不影响面板 */ }
      if (p !== port) {
        logger.warn(`⚠️  ${httpsOn ? 'HTTPS' : 'HTTP'} 端口 ${port} 被占用（${p === 0 ? '已改用系统分配的端口' : ''}），WebUI 实际监听 ${actual}。`
          + ' 想固定端口请改 .env 的 WEBUI_PORT。');
      }
      break;
    } catch (e) {
      if (e.code === 'EADDRINUSE' && i < candidates.length - 1) continue;
      throw e;
    }
  }

  // 公开到局域网时，把能找到的本机地址都列出来（含 IPv6），省得去查 IP
  const ifaces = Object.values(os.networkInterfaces()).flat().filter((n) => n && !n.internal && n.address);
  const lan = ifaces
    .filter((n) => n.family === 'IPv4' || n.family === 4)
    .map((n) => `${scheme}://${n.address}:${webuiPort}`)
    .concat(ifaces
      .filter((n) => (n.family === 'IPv6' || n.family === 6) && !/^fe80:/i.test(n.address))
      .map((n) => `${scheme}://[${n.address.split('%')[0]}]:${webuiPort}`));
  const shown = isWildcardHost(host) && lan.length
    ? lan.join('  ')
    : `${scheme}://${isWildcardHost(host) ? 'localhost' : hostForUrl(host)}:${webuiPort}`;
  logger.info(`${httpsOn ? '🔒' : '🌐'} WebUI(${httpsOn ? 'HTTPS' : 'HTTP'}): ${shown}  [需 QQ 号登录，所有者：${perm.getOwner() || '未配置'}]`);
  if (httpsOn) {
    logger.info(`   证书：${CERT_FILE}（由本地根 CA 签发；已自动装入当前用户受信任根证书，Firefox 需手动导入 data/tls/ca.crt）`);
  } else {
    logger.info('   面板当前为 HTTP 明文；要启用 HTTPS 只需在 .env 设 WEBUI_HTTPS=true（证书代码已保留）。');
  }
  if (isWildcardHost(host)) logger.info('   面板已公开到局域网，请确保密码足够强，并在系统防火墙里放行端口（含 IPv6）。');

  // 仅 HTTPS 模式提供「HTTP → HTTPS 跳转」；设 WEBUI_HTTP_PORT=0 可关闭
  const redirectPort = httpsOn
    ? (process.env.WEBUI_HTTP_PORT === undefined
      ? 80
      : (Number(process.env.WEBUI_HTTP_PORT) || 0))
    : 0;
  if (redirectPort) startHttpRedirect(host, redirectPort, webuiPort);

  return server;
}
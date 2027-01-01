// ============================================================
// browser.js - 让 AI 真的「打开链接看一眼」：导航 / 点链接 / 滚动 / 返回 / 截图
//
// 实现方式：启动系统 Edge/Chrome 的 headless 模式，用 DevTools 协议（CDP）驱动。
// 不装 playwright/puppeteer —— 只多一个依赖不多的 ws（仓库本来就有），也不下载浏览器。
//
// 每个会话（群 / 私聊）一个标签页，5 分钟没动就自动关掉；最多同时留 3 个。
// 页面正文与「可点的链接（带编号）」会返回给模型，截图由调用方发到聊天。
// ============================================================
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { assertPublicUrl, findBrowser } from './screenshot.js';

const IS_WIN = process.platform === 'win32';

/** 标签页闲置多久自动关闭（毫秒） */
const SESSION_IDLE_MS = 5 * 60 * 1000;
/** 同时保留几个标签页（超出就关最久没用的） */
const MAX_SESSIONS = 3;
/** 回给模型的正文上限（字符）：太长既浪费上下文也没人看 */
const MAX_TEXT = 4000;
/** 列给模型的可点链接数量上限 */
const MAX_LINKS = 30;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 没装浏览器时给一句能照做的话 */
export function browserHint() {
    return IS_WIN
        ? '未找到 Edge，无法打开网页（装 Edge，或用 XIAONA_CHROME 指定浏览器路径）'
        : '未找到 Chrome/Chromium，无法打开网页（apt install -y chromium，或用 XIAONA_CHROME 指定路径）';
}

// ---------- CDP 连接：一收一发，事件按需等待 ----------
class Cdp {
    constructor(ws) {
        this.ws = ws;
        this.seq = 0;
        this.pending = new Map();
        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(String(raw)); } catch { return; }
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message || '浏览器返回错误'));
                else resolve(msg.result);
            }
        });
    }

    static connect(wsUrl) {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
            const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('连接浏览器超时')); }, 10000);
            ws.once('open', () => { clearTimeout(timer); resolve(new Cdp(ws)); });
            ws.once('error', (e) => { clearTimeout(timer); reject(e); });
        });
    }

    send(method, params = {}) {
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try {
                this.ws.send(JSON.stringify({ id, method, params }));
            } catch (e) {
                this.pending.delete(id);
                reject(e);
            }
        });
    }

    close() {
        try { this.ws.close(); } catch { /* ignore */ }
        try { this.ws.terminate(); } catch { /* ignore */ }
    }
}

// ---------- 浏览器进程：全局只起一个，崩了下次重起 ----------
let browserProc = null;
let browserPort = 0;
let browserProfile = '';
let launching = null;

async function waitForPort(profile, ms) {
    const file = path.join(profile, 'DevToolsActivePort');
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try {
            const raw = fs.readFileSync(file, 'utf8').split('\n');
            const port = Number(raw[0]);
            if (port > 0) return port;
        } catch { /* 还没写出来 */ }
        await sleep(150);
    }
    return 0;
}

async function ensureBrowser() {
    if (browserProc && browserProc.exitCode === null && browserPort) return browserPort;
    if (launching) return launching;
    const bin = findBrowser();
    if (!bin) throw new Error(browserHint());
    launching = (async () => {
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaona-browser-'));
        const args = [
            '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
            '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-sandbox',
            '--hide-scrollbars', '--window-size=1280,900', '--disable-background-networking',
            '--disable-features=Translate,msEdgeFirstRunExperience', 'about:blank',
        ];
        const proc = spawn(bin, args, { stdio: 'ignore', windowsHide: true });
        const port = await waitForPort(profile, 15000);
        if (!port) {
            try { proc.kill(); } catch { /* ignore */ }
            throw new Error('浏览器没起来（没有拿到调试端口），可能在无图形环境里被禁止运行');
        }
        browserProc = proc;
        browserPort = port;
        browserProfile = profile;
        proc.on('exit', () => {
            browserProc = null;
            browserPort = 0;
            if (browserProfile) { try { fs.rmSync(browserProfile, { recursive: true, force: true, maxRetries: 2 }); } catch { /* ignore */ } }
            browserProfile = '';
        });
        return port;
    })().finally(() => { launching = null; });
    return launching;
}

// ---------- 标签页会话 ----------
const sessions = new Map(); // key -> { cdp, targetId, lastUsed }

async function createTarget(port) {
    // 新版 Chrome/Edge 只接受 PUT（老版本 GET，405 时回退一次）
    let r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    if (r.status === 405) r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`);
    if (!r.ok) throw new Error(`浏览器拒绝新建标签页（${r.status}）`);
    const info = await r.json();
    if (!info || !info.webSocketDebuggerUrl) throw new Error('浏览器没给出调试地址');
    return info;
}

async function closeTarget(port, targetId) {
    try { await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`); } catch { /* ignore */ }
}

/** 等页面加载完（SPA 永远不会 complete，最多等 15 秒就继续） */
async function waitReady(cdp, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try {
            const r = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
            if (r && r.result && r.result.value === 'complete') return true;
        } catch { /* 页面还在换，重试 */ }
        await sleep(200);
    }
    return false;
}

const NAV_JS = `(() => {
  const seen = new Set();
  const links = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href || '';
    if (!/^https?:/i.test(href) || seen.has(href)) continue;
    const text = (a.innerText || a.textContent || a.title || '').replace(/\\s+/g, ' ').trim();
    if (!text) continue;
    seen.add(href);
    links.push({ i: links.length + 1, text: text.slice(0, 40), href: href.slice(0, 300) });
    if (links.length >= ${MAX_LINKS}) break;
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return JSON.stringify({ title: document.title || '', url: location.href, text: text.slice(0, 20000), links });
})()`;

async function readPage(cdp) {
    const r = await cdp.send('Runtime.evaluate', { expression: NAV_JS, returnByValue: true });
    const raw = r && r.result && r.result.value;
    let data = { title: '', url: '', text: '', links: [] };
    try { data = JSON.parse(raw || '{}'); } catch { /* 页面刚跳走，返回空 */ }
    return data;
}

/** 会话不存在就建、存在就复用 */
async function getSession(key) {
    const k = String(key || 'default');
    const cur = sessions.get(k);
    if (cur) {
        cur.lastUsed = Date.now();
        return cur;
    }
    const port = await ensureBrowser();
    const info = await createTarget(port);
    const cdp = await Cdp.connect(info.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    const sess = { cdp, targetId: info.id, port, lastUsed: Date.now() };
    sessions.set(k, sess);
    // 超过上限：关最久没用的
    if (sessions.size > MAX_SESSIONS) {
        const oldest = [...sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (oldest && oldest[0] !== k) await dropSession(oldest[0]);
    }
    return sess;
}

async function dropSession(key) {
    const s = sessions.get(key);
    if (!s) return false;
    sessions.delete(key);
    s.cdp.close();
    await closeTarget(s.port, s.targetId);
    return true;
}

// 闲置回收：不 unref 会挡进程退出
const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [k, s] of sessions) {
        if (now - s.lastUsed > SESSION_IDLE_MS) dropSession(k).catch(() => {});
    }
}, 60000);
if (sweeper.unref) sweeper.unref();

/** 跳转后复查：公开页面可能 302 到内网，点链接也可能跳到内网（防 SSRF 绕道） */
async function guard(url) {
    if (!String(url || '').trim()) return; // 页面刚跳走、还没读到地址：交给下一次操作复查
    try {
        await assertPublicUrl(url);
    } catch (e) {
        throw new Error(`这个页面指向内网地址（或不是 http/https），已拦下：${e.message}`, { cause: e });
    }
}

/** 打开一个网址（会先做公开地址校验） */
export async function openUrl(key, url) {
    const safe = await assertPublicUrl(url);
    const sess = await getSession(key);
    await sess.cdp.send('Page.navigate', { url: safe });
    await waitReady(sess.cdp);
    await sleep(400); // 给前端渲染一点时间
    const page = await readPage(sess.cdp);
    try {
        await guard(page.url || safe);
    } catch (e) {
        await dropSession(key);
        throw e;
    }
    return { page, url: safe };
}

/**
 * 页面动作。
 * @param {string} key 会话键
 * @param {'click'|'scroll'|'back'|'close'} action
 * @param {string} [target] click 的目标：链接编号（如 '3'）或链接文字片段
 */
export async function pageAction(key, action, target = '') {
    const k = String(key || 'default');
    if (action === 'close') {
        const had = await dropSession(k);
        return { closed: had, page: null };
    }
    const sess = sessions.get(k);
    if (!sess) throw new Error('还没有打开过网页：先用 open_url 打开一个链接');
    sess.lastUsed = Date.now();
    const cdp = sess.cdp;

    if (action === 'scroll') {
        await cdp.send('Runtime.evaluate', {
            expression: 'window.scrollBy(0, Math.round(innerHeight * 0.9))',
        });
        await sleep(500);
        const page = await readPage(cdp);
        const pos = await cdp.send('Runtime.evaluate', {
            expression: 'JSON.stringify({y: Math.round(scrollY), h: Math.round(document.body ? document.body.scrollHeight : 0)})',
            returnByValue: true,
        });
        let info = {};
        try { info = JSON.parse((pos && pos.result && pos.result.value) || '{}'); } catch { /* ignore */ }
        return { page, scroll: info };
    }

    if (action === 'back') {
        await cdp.send('Runtime.evaluate', { expression: 'history.back()' });
        await sleep(800);
        await waitReady(cdp, 8000);
        const page = await readPage(cdp);
        await guard(page.url || '');
        return { page };
    }

    if (action === 'click') {
        const t = String(target || '').trim();
        if (!t) throw new Error('点链接要带 target：链接编号（如 3）或链接文字片段');
        const js = `(() => {
          const as = [];
          const seen = new Set();
          for (const a of document.querySelectorAll('a[href]')) {
            const href = a.href || '';
            if (!/^https?:/i.test(href) || seen.has(href)) continue;
            const text = (a.innerText || a.textContent || a.title || '').replace(/\\s+/g, ' ').trim();
            if (!text) continue;
            seen.add(href);
            as.push(a);
          }
          const idx = /^\\d+$/.test(${JSON.stringify(t)}) ? Number(${JSON.stringify(t)}) - 1 : -1;
          let el = idx >= 0 ? as[idx] : null;
          if (!el) {
            const kw = ${JSON.stringify(t)};
            el = as.find((a) => ((a.innerText || a.textContent || '') + ' ' + (a.title || '')).includes(kw))
              || [...document.querySelectorAll('a,button,[role="button"]')].find((e) => ((e.innerText || e.textContent || '') + ' ' + (e.title || '')).includes(kw));
          }
          if (!el) return JSON.stringify({ ok: false });
          el.scrollIntoView({ block: 'center' });
          el.click();
          return JSON.stringify({ ok: true, text: (el.innerText || el.textContent || '').trim().slice(0, 60) });
        })()`;
        const r = await cdp.send('Runtime.evaluate', { expression: js, returnByValue: true });
        let res = {};
        try { res = JSON.parse((r && r.result && r.result.value) || '{}'); } catch { /* ignore */ }
        if (!res.ok) throw new Error(`页面上没找到「${t}」这个链接/按钮（先 open_url 看看编号列表）`);
        await sleep(900);
        await waitReady(cdp, 10000);
        await sleep(300);
        const page = await readPage(cdp);
        await guard(page.url || '');
        return { page, clicked: res.text || t };
    }

    throw new Error(`不认识的动作「${action}」，只支持 click / scroll / back / close`);
}

/** 截当前标签页（存成 PNG），返回文件路径 */
export async function screenshot(key, outDir) {
    const k = String(key || 'default');
    const sess = sessions.get(k);
    if (!sess) throw new Error('还没有打开过网页：先用 open_url 打开一个链接');
    sess.lastUsed = Date.now();
    const dir = path.resolve(outDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `web-${Date.now()}.png`);
    const r = await sess.cdp.send('Page.captureScreenshot', { format: 'png' });
    if (!r || !r.data) throw new Error('浏览器没能截出图');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
}

/** 标题/正文/链接整理成给模型看的文本（纯函数，便于单测） */
export function formatPage(page, { maxText = MAX_TEXT } = {}) {
    const p = page || {};
    const text = String(p.text || '').replace(/\n{3,}/g, '\n\n').trim();
    const clipped = text.length > maxText ? `${text.slice(0, maxText)}\n…（正文过长已截断，需要更多可用 page_action 滚动后再看）` : text;
    const links = Array.isArray(p.links) ? p.links : [];
    const lines = [];
    lines.push(`标题：${p.title || '(无)'}`);
    lines.push(`地址：${p.url || ''}`);
    lines.push(`正文：\n${clipped || '(页面没有可读文字，可能是图片/脚本渲染)'}`);
    if (links.length) {
        lines.push(`可点的链接（要进入就 page_action {"action":"click","target":"编号"}）：`);
        for (const l of links) lines.push(`[${l.i}] ${l.text}`);
    } else {
        lines.push('可点的链接：没有识别到');
    }
    return lines.join('\n');
}

/** 测试/退出用：关掉所有标签页与浏览器 */
export async function shutdown() {
    for (const k of [...sessions.keys()]) await dropSession(k);
    if (browserProc) {
        try { browserProc.kill(); } catch { /* ignore */ }
        browserProc = null;
        browserPort = 0;
    }
}

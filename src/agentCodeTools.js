// ============================================================
// agentCodeTools.js - 代码/文件类 agent 动作执行器
//
// 移植自 neruva-control 的 _code_agent.py（execute_code_action）：
//   · 文件：read_file / write_file / edit_file
//   · 搜索：glob / grep（纯 Node 实现，无 rg/grep 也能用）
//   · 命令：run_bash（危险命令永久拦截 + 高风险命令走审批门控）+ read_background
//   · 网页：web_fetch（抓正文，HTML 去标签）
//   · 任务清单：todo_write；项目大纲：repo_map
// 所有路径以项目根（ROOT）为基准解析；相对路径按 cwd 解析。
// ============================================================
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT } from './paths.js';

export const DEFAULT_BASH_TIMEOUT_MS = 30_000;
/** run_bash 允许的最大超时：装依赖、跑测试这类慢命令要留够时间 */
export const MAX_BASH_TIMEOUT_MS = 300_000;
export const MAX_READ_CHARS = 5000;
export const MAX_GREP_CHARS = 3000;
export const MAX_WEB_TEXT = 5000;

/** 永久拦截：明显毁灭性的命令（移植自 neruva-control 的 _BLOCKED_BASH_PATTERNS） */
export const BLOCKED_BASH_PATTERNS = [
  /\brm\s+-rf?\s+\/(?!tmp|var\/tmp)/i,
  /\bsudo\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /:\(\)\s*\{[^}]*:\|:[^;]*;\s*\}\s*;\s*:/,
  />\s*\/dev\/sd[a-z]/i,
];

/** 高风险命令：需要用户确认（移植自 neruva-control 的 _GATED_BASH_PATTERNS） */
export const GATED_BASH_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bnpm\s+publish\b/i,
  /\btwine\s+upload\b/i,
  /\bgcloud\s+(?:run|builds)\s+deploy\b/i,
  /\brm\s+-[a-z]*r/i,
  /\bsudo\b/i,
  /\bcurl\b.*\|\s*(?:bash|sh)/i,
];

const SKIP_DIRS = new Set(['node_modules', '.git', 'logs', 'voice_cache', 'models']);

/** 相对路径按 cwd（默认项目根）解析；支持 ~ 开头 */
export function resolvePath(p, cwd = ROOT) {
  let s = String(p || '').trim();
  if (!s) s = '.';
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd || ROOT, s);
}

export function readFileTool(p, cwd = ROOT) {
  const fp = resolvePath(p, cwd);
  if (!fs.existsSync(fp)) throw new Error(`文件不存在：${fp}`);
  const st = fs.statSync(fp);
  if (st.isDirectory()) throw new Error(`这是目录不是文件：${fp}`);
  const text = fs.readFileSync(fp, 'utf8');
  return {
    ok: true,
    path: fp,
    n_bytes: Buffer.byteLength(text, 'utf8'),
    truncated: text.length > MAX_READ_CHARS,
    content: text.slice(0, MAX_READ_CHARS),
  };
}

export function writeFileTool(p, content, cwd = ROOT) {
  const fp = resolvePath(p, cwd);
  const text = String(content ?? '');
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, text, 'utf8');
  return { ok: true, path: fp, wrote_bytes: Buffer.byteLength(text, 'utf8') };
}

export function editFileTool(p, oldStr, newStr, cwd = ROOT) {
  const fp = resolvePath(p, cwd);
  if (!fs.existsSync(fp)) throw new Error(`文件不存在：${fp}`);
  const old = String(oldStr ?? '');
  const next = String(newStr ?? '');
  if (!old) throw new Error('old 不能为空（需要提供要替换的原文）');
  const text = fs.readFileSync(fp, 'utf8');
  const count = text.split(old).length - 1;
  if (count === 0) throw new Error(`old 在 ${fp} 里找不到，请先 read_file 核对原文`);
  if (count > 1) throw new Error(`old 在 ${fp} 里匹配到 ${count} 处，需要提供更多上下文保证唯一`);
  const out = text.replace(old, next);
  fs.writeFileSync(fp, out, 'utf8');
  return { ok: true, edited: fp, delta_bytes: Buffer.byteLength(out, 'utf8') - Buffer.byteLength(text, 'utf8') };
}

function globToRegExp(pattern) {
  const p = String(pattern || '').replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

function walkFiles(base, visit, opts = {}) {
  const maxFiles = Number(opts.maxFiles) > 0 ? Number(opts.maxFiles) : 5000;
  let seen = 0;
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (seen >= maxFiles) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        seen += 1;
        if (visit(full) === false) return;
      }
    }
  }
}

export function globTool(pattern, dir = '.', cwd = ROOT) {
  const pat = String(pattern || '').trim();
  if (!pat) throw new Error('需要提供 glob pattern（如 src/**/*.js）');
  const base = resolvePath(dir, cwd);
  if (!fs.existsSync(base)) throw new Error(`目录不存在：${base}`);
  const re = globToRegExp(pat);
  const hasSlash = pat.includes('/');
  const paths = [];
  walkFiles(base, (full) => {
    const rel = path.relative(base, full).split(path.sep).join('/');
    const target = hasSlash ? rel : path.basename(full);
    if (re.test(target)) paths.push(full);
    return paths.length < 200;
  }, { maxFiles: 20000 });
  paths.sort();
  return { ok: true, n_matches: paths.length, paths, truncated: paths.length >= 200 };
}

export function grepTool(pattern, { dir = '.', glob = '', output_mode = 'files', cwd = ROOT } = {}) {
  const pat = String(pattern || '');
  if (!pat) throw new Error('需要提供搜索正则 pattern');
  let re;
  try { re = new RegExp(pat, 'i'); } catch (e) { throw new Error(`正则不合法：${e.message}`, { cause: e }); }
  const base = resolvePath(dir, cwd);
  if (!fs.existsSync(base)) throw new Error(`目录不存在：${base}`);
  const globRe = glob ? globToRegExp(glob) : null;
  const globHasSlash = glob.includes('/');
  const mode = String(output_mode || 'files').toLowerCase();
  const out = [];
  let limitHit = false;
  walkFiles(base, (full) => {
    if (limitHit) return false;
    let st;
    try { st = fs.statSync(full); } catch { return; }
    if (st.size > 1024 * 1024) return; // 跳过 1MB 以上大文件
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (globRe && !globRe.test(globHasSlash ? rel : path.basename(full))) return;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { return; }
    if (text.includes('\u0000')) return; // 跳过二进制
    const lines = text.split(/\r?\n/);
    let hits = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      hits += 1;
      if (mode === 'files') break;
      if (mode === 'count') { if (hits <= 20) continue; break; }
      if (out.length < 200) out.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
      if (hits >= 20) break;
    }
    if (!hits) return;
    if (mode === 'files') out.push(rel);
    else if (mode === 'count') out.push(`${rel}:${hits}`);
    if (out.length >= 200) limitHit = true;
    return true;
  }, { maxFiles: 4000 });
  const textOut = out.join('\n').slice(0, MAX_GREP_CHARS);
  return { ok: true, matches: textOut, output_mode: mode, n_lines: out.length };
}

// 后台 bash 输出缓冲：taskId -> {running, returncode, lines}
const bgOutputs = new Map();

export function runBashTool(command, {
  background = false, cwd = ROOT, timeoutMs = DEFAULT_BASH_TIMEOUT_MS, env, argv,
} = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('需要提供 command');
  const limitMs = Math.min(MAX_BASH_TIMEOUT_MS, Math.max(1_000, Number(timeoutMs) || DEFAULT_BASH_TIMEOUT_MS));
  for (const pat of BLOCKED_BASH_PATTERNS) {
    if (pat.test(cmd)) throw new Error(`已拒绝：命令匹配危险模式 ${pat}`);
  }
  // argv：沙盒命令会包一层内核笼子（unshare … chroot …），这时不走 shell；
  // env：沙盒命令要用清洗过的环境变量，别把进程里的密钥继承下去。
  const spawnOpts = argv
    ? { shell: false, cwd, env: env || process.env }
    : { shell: true, cwd, ...(env ? { env } : {}) };
  const file = argv ? String(argv[0]) : cmd;
  const args = argv ? argv.slice(1) : undefined;
  if (background) {
    const taskId = 'bg_' + crypto.randomBytes(4).toString('hex');
    const buf = { running: true, returncode: null, lines: [], startedAt: Date.now() };
    bgOutputs.set(taskId, buf);
    const child = spawn(file, args, { ...spawnOpts, stdio: ['ignore', 'pipe', 'pipe'] });
    const push = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line) continue;
        buf.lines.push(line);
        if (buf.lines.length > 2000) buf.lines = buf.lines.slice(-1500);
      }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => { buf.lines.push(`[runner error] ${e.message}`); buf.running = false; buf.returncode = -1; });
    child.on('close', (code) => { buf.running = false; buf.returncode = code; });
    // 防止进程无限增长：只保留最近 30 个后台任务
    if (bgOutputs.size > 30) {
      const oldest = bgOutputs.keys().next().value;
      bgOutputs.delete(oldest);
    }
    return { ok: true, task_id: taskId, background: true, command: cmd.slice(0, 120) };
  }
  const res = spawnSync(file, args, {
    ...spawnOpts,
    timeout: limitMs,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT' || res.signal === 'SIGTERM') throw new Error(`bash 超时 ${Math.round(limitMs / 1000)}s`);
    throw new Error(`bash 执行失败：${res.error.message}`);
  }
  return {
    ok: res.status === 0,
    returncode: res.status,
    stdout: String(res.stdout || '').slice(0, 2000),
    stderr: String(res.stderr || '').slice(0, 1000),
  };
}

export function readBackgroundTool(taskId, tailLines = 50) {
  const id = String(taskId || '').trim();
  const buf = bgOutputs.get(id);
  if (!buf) throw new Error(`未知的后台任务：${id}（可用的 task_id 来自 run_bash background:true）`);
  const n = Math.min(200, Math.max(1, Number(tailLines) || 50));
  return {
    ok: true,
    task_id: id,
    running: buf.running,
    returncode: buf.returncode,
    tail: buf.lines.slice(-n).join('\n'),
  };
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168)) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export async function webFetchTool(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) throw new Error('url 必须是 http(s) 地址');
  let parsed;
  try { parsed = new URL(u); } catch { throw new Error('url 格式不合法'); }
  if (isPrivateHost(parsed.hostname)) throw new Error('已拒绝：不能抓取本机/内网地址');
  const res = await fetch(u, {
    redirect: 'follow',
    headers: { 'User-Agent': 'xiaona-agent/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  const ct = String(res.headers.get('content-type') || '');
  let text = await res.text();
  if (/html/i.test(ct)) {
    text = text
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return { ok: true, url: u, status: res.status, content_type: ct, truncated: text.length > MAX_WEB_TEXT, text: text.slice(0, MAX_WEB_TEXT) };
}

export function todoWriteTool(items) {
  const list = Array.isArray(items) ? items : [];
  const norm = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || typeof it !== 'object') continue;
    const status = String(it.status || 'pending').toLowerCase();
    norm.push({
      id: String(it.id || `t${i}`),
      content: String(it.content || '').trim(),
      status: ['pending', 'in_progress', 'completed'].includes(status) ? status : 'pending',
    });
  }
  return { ok: true, items: norm, n: norm.length };
}

const SYMBOL_RE = [
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^class\s+([A-Za-z_$][\w$]*)/,
  /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/,
  /^def\s+([A-Za-z_]\w*)\s*\(/,
  /^(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum)\s+([A-Za-z_]\w*)/,
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
];
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.go', '.rs']);

export function repoMapTool(dir = '.', { maxFiles = 60, cwd = ROOT } = {}) {
  const base = resolvePath(dir, cwd);
  if (!fs.existsSync(base)) throw new Error(`目录不存在：${base}`);
  const limit = Math.min(200, Math.max(1, Number(maxFiles) || 60));
  const files = [];
  walkFiles(base, (full) => {
    if (!CODE_EXT.has(path.extname(full).toLowerCase())) return true;
    files.push(full);
    return files.length < limit;
  }, { maxFiles: 5000 });
  files.sort();
  const lines = [];
  let nSymbols = 0;
  let truncated = files.length >= limit;
  outer: for (const f of files) {
    const rel = path.relative(base, f).split(path.sep).join('/');
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const srcLines = text.split(/\r?\n/);
    const syms = [];
    for (let i = 0; i < srcLines.length; i++) {
      const line = srcLines[i].trim();
      if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) continue;
      for (const re of SYMBOL_RE) {
        const m = line.match(re);
        if (m) { syms.push(`  L${i + 1} ${m[1]}`); nSymbols += 1; break; }
      }
      if (syms.length >= 40) break;
    }
    if (!syms.length) continue;
    lines.push(rel);
    lines.push(...syms);
    if (lines.join('\n').length > 8000) { truncated = true; break outer; }
  }
  return {
    ok: true,
    summary: lines.join('\n').slice(0, 8000),
    n_files: files.length,
    n_symbols: nSymbols,
    truncated,
  };
}

/** 供测试/维护：清空后台任务表 */
export function _resetBackgroundForTest() {
  bgOutputs.clear();
}

// ============================================================
// sandbox.js - 给「非所有者」用的封闭工作区
//
// 目的：普通用户在 QQ 里也能让小钠真的干活（读写文件、跑命令），
//   但它**只看得见自己这个工作区**：路径一律映射进 data/sandbox，读不到就是"文件不存在"，
//   不会出现"被系统拦一下"的体验（2027-01 改）。命令则要求用相对路径。
//   · 目录：data/sandbox（可用 AGENT_SANDBOX_DIR 改）
//   · 容量：默认 8G（可用 AGENT_SANDBOX_MAX_MB 改）
//   · 命令：cwd 固定在沙盒内，绝对路径/~/.. 指向墙外的一律拒绝
//
// 2027-01 再加固（配合 sandboxJail.js 的内核笼子）：
//   · 路径既做字面校验，也做**真实路径**校验——沙盒里放个符号链接指到外面也进不去；
//   · 跑命令时清空环境变量（HOME/TMPDIR 指向沙盒），`.env` 里的密钥不会从 `env` 漏出去；
//   · 有内核笼子时命令随便跑（笼子里出不去）；没笼子时退化成"严格围栏"：
//     禁止在命令里现场生成/执行代码（node -e、sh -c、eval、xargs、heredoc…），
//     因为那是绕过所有路径校验的正门。
// ============================================================
import fs from 'fs';
import path from 'path';
import { ROOT } from './paths.js';
import { BLOCKED_BASH_PATTERNS } from './agentCodeTools.js';

/** 沙盒根目录（绝对路径） */
export const SANDBOX_DIR = path.resolve(process.env.AGENT_SANDBOX_DIR || path.join(ROOT, 'data', 'sandbox'));

/** 沙盒容量上限：默认 8G，可用 AGENT_SANDBOX_MAX_MB 覆盖 */
export const SANDBOX_MAX_BYTES = Math.max(64, Number(process.env.AGENT_SANDBOX_MAX_MB) || 8192) * 1024 * 1024;

/**
 * 沙盒里也不走的命令：会把代码/数据推到外面去（改仓库、发版）。
 * 注意 `rm -r` 这类**不**在此列——沙盒内删自己的东西是她的自由。
 */
const OUTBOUND_BASH_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bnpm\s+publish\b/i,
  /\btwine\s+upload\b/i,
  /\bgcloud\s+(?:run|builds)\s+deploy\b/i,
  /\bcurl\b.*\|\s*(?:bash|sh)\b/i,
];

/**
 * 没有内核笼子时禁止的东西：任何"现场生成代码再执行"的口子。
 * 这些命令的内容校验不了（路径是运行时拼的），是穿墙的正门。
 */
const INLINE_CODE_PATTERNS = [
  /\b(?:node|nodejs|deno|bun|python[0-9.]*|perl|ruby|php|lua|osascript|Rscript)\b[^;|&]*\s-(?:e|c|p|r|E)\b/i,
  /\b(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|command|nohup|time)\b[^;|&]*\s-c\b/i,
  /\b(?:eval|source|xargs|exec|setpriv|su|doas)\b/i,
  /`/,
  /<</,
];

/** 无笼子时连解释器本身都不给跑（能跑就能读外面，路径校验对它无效） */
const INTERPRETER_PATTERNS = [
  /\b(?:node|nodejs|deno|bun|npm|npx|yarn|pnpm|python[0-9.]*|perl|ruby|php|lua|osascript|Rscript)\b/i,
  /\b(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd)\b/i,
  // awk 有 system()/getline，sed 有 e 命令，git 会跑 hooks——都是"命令里带一段代码"
  /\b(?:awk|gawk|mawk|nawk|sed|git)\b/i,
];

/** 只看版本号这种，没跑任何代码，围栏模式下照放 */
const VERSION_ONLY_RE = /^\s*(?:node|nodejs|npm|npx|yarn|pnpm|python[0-9.]*|bash|sh|git)\s+(?:-v|-V|--version)\s*$/i;

/** 建目录（第一次用的时候才建，省得空目录躺在仓库里） */
export function ensureSandbox(dir = SANDBOX_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  // 笼子里以 nobody 身份跑命令，工作区本身必须大家都写得进
  try { fs.chmodSync(dir, 0o777); } catch { /* 非 POSIX 或没权限，忽略 */ }
  return path.resolve(dir);
}

/** 这个绝对路径是否在沙盒里（字面比较，含沙盒目录本身） */
export function isInsideSandbox(abs, dir = SANDBOX_DIR) {
  const base = path.resolve(dir);
  const target = path.resolve(abs);
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realpathOf(p) {
  try { return fs.realpathSync.native(p); } catch { return ''; }
}

/**
 * 真实路径也在沙盒里吗（挡符号链接：沙盒里建个链接指向 / 也读不到外面）。
 * 目标可能还不存在，所以先找到最深的已存在祖先取真实路径，再把剩下的段接回去比较。
 */
export function isReallyInsideSandbox(abs, dir = SANDBOX_DIR) {
  const target = path.resolve(abs);
  const base = path.resolve(dir);
  const rest = [];
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = realpathOf(base) || base;
  const realProbe = realpathOf(probe) || probe;
  return isInsideSandbox(path.resolve(realProbe, ...rest), realBase);
}

/** 校验路径必须在沙盒里，返回绝对路径；越界直接抛错（要让人话能看懂） */
export function assertInsideSandbox(abs, dir = SANDBOX_DIR) {
  if (!isInsideSandbox(abs, dir)) {
    throw new Error(`只能动沙盒目录里的东西（${dir}），这个路径在墙外：${abs}`);
  }
  const real = path.resolve(abs);
  if (!isReallyInsideSandbox(real, dir)) {
    throw new Error(`这个路径不在工作区里（像是符号链接指到了外面）：${abs}。换个工作区里的路径吧`);
  }
  return real;
}

/**
 * 把模型给的路径落到沙盒里。
 * 关键取舍（2027-01）：**不抛「墙外」错误**，而是一律当"工作区里的相对路径"处理——
 * 给绝对路径 / ~ / ../ 都剥掉根与上层引用后映射进沙盒，模型永远不会被"系统拦一下"，
 * 它看到的世界就只有自己这个工作区（读不到就是"文件不存在"，跟真实目录一样自然）。
 * 唯一的例外是沙盒里的符号链接又指到外面去：那种路径直接判不可用，不跟着走。
 */
export function resolveInSandbox(p, dir = SANDBOX_DIR) {
  const raw = String(p || '').trim() || '.';
  const cleaned = raw
    .replace(/^[a-zA-Z]:/, '')        // Windows 盘符
    .replace(/^~+[\\/]*/, '')         // 家目录写法
    .replace(/^[\\/]+/, '');          // 根路径
  const segs = cleaned.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
  return assertInsideSandbox(path.resolve(dir, ...segs), dir);
}

/**
 * 笼子里以 nobody 身份跑命令，所以写进去的文件要让对方也能改：
 * 文件给 0666、往上直到沙盒根给 0777（best-effort，失败不影响写入）。
 */
export function relaxForJail(abs, dir = SANDBOX_DIR) {
  const base = path.resolve(dir);
  const target = path.resolve(abs);
  try { if (fs.existsSync(target)) fs.chmodSync(target, 0o666); } catch { /* 忽略 */ }
  let cur = path.dirname(target);
  while (isInsideSandbox(cur, base) && path.resolve(cur) !== base) {
    try { fs.chmodSync(cur, 0o777); } catch { /* 忽略 */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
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

/**
 * 沙盒命令的运行环境：只留 PATH/LANG/HOME/TMPDIR 这些必要的。
 * 宿主进程里带着 BOT 的密钥，绝不能原样继承给她的命令（`env` 一条就扒走了）。
 */
export function sandboxEnv(dir = SANDBOX_DIR) {
  const tmp = path.join(path.resolve(dir), '.tmp');
  try { fs.mkdirSync(tmp, { recursive: true, mode: 0o777 }); } catch { /* 忽略 */ }
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: path.resolve(dir),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    LANG: process.env.LANG || 'C.UTF-8',
    SHELL: process.platform === 'win32' ? undefined : '/bin/sh',
  };
  for (const k of Object.keys(env)) if (!env[k]) delete env[k];
  return env;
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
 * 沙盒里能不能跑这条命令。
 * @param {string} cmd
 * @param {string} dir 沙盒目录
 * @param {{jailed?: boolean}} [opts] jailed=true 表示有内核笼子：内容随便跑，
 *   因为它的进程已经被关在最小根里；false/不给 表示只有围栏，必须堵住"现场执行代码"。
 */
export function assertSandboxCommand(cmd, dir = SANDBOX_DIR, opts = {}) {
  const c = String(cmd || '').trim();
  if (!c) throw new Error('需要提供 command');
  const jailed = opts.jailed === true;
  for (const pat of BLOCKED_BASH_PATTERNS) {
    if (pat.test(c)) throw new Error('这条命令太危险了，换个写法吧');
  }
  for (const pat of OUTBOUND_BASH_PATTERNS) {
    if (pat.test(c)) throw new Error('这条命令要动仓库/发版，不走这里');
  }
  if (!jailed && !VERSION_ONLY_RE.test(c)) {
    for (const pat of INLINE_CODE_PATTERNS) {
      if (pat.test(c)) throw new Error('这条命令现在跑不了（工作区不现场执行代码），换成文件操作类的写法吧');
    }
    for (const pat of INTERPRETER_PATTERNS) {
      if (pat.test(c)) throw new Error('这条命令现在跑不了（工作区不启动解释器），换成文件操作类的写法吧');
    }
  }
  const escape = findEscapingToken(c, dir);
  if (escape) throw new Error(`命令用相对路径就行（工作区就是当前目录），别写「${escape}」这种带根的路径`);
  return c;
}

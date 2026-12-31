// ============================================================
// start.js - 合并启动器（SnowLuma 版）
// 由 启动.bat / background.vbs 调用（node start.js）
//
// 流程：准备 SnowLuma 配置 → 确保 QQ 在跑（未登录由桌面扫码）→ 启动 SnowLuma
//       → 启动机器人（机器人自己会反复重连 OneBot WS，不必等登录完成）
//
// 说明：SnowLuma 是注入真实 QQ.exe 的 OneBot v11 框架，只能扫码登录；
//       它只有在 QQ 登录成功后才会监听 OneBot WS 端口，所以面板可能先显示"未登录"。
// ============================================================
import { spawn, execFile } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { writeJsonAtomic } from './src/datafile.js';
import { config as getConfig } from './src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// Windows 用 SnowLuma（注入桌面 QQ.exe）；Linux 上没有桌面 QQ，改用 NapCat 等
// 外部 OneBot11 实现，启动器只负责拉起机器人（和本地语音识别）
const IS_WIN = process.platform === 'win32';

// ---------- SnowLuma / OneBot 连接参数 ----------
const SNOWLUMA_DIR = path.join(__dirname, 'snowluma');
const SNOWLUMA_ENTRY = path.join(SNOWLUMA_DIR, 'index.mjs');
const SNOWLUMA_CONFIG_DIR = path.join(SNOWLUMA_DIR, 'config');
const SNOWLUMA_GLOBAL_CONFIG = path.join(SNOWLUMA_CONFIG_DIR, 'onebot.json');

// ONEBOT_WS 是机器人侧的连接地址；旧版 .env 里的 NAPCAT_WS 仍兼容
const ONEBOT_WS = String(process.env.ONEBOT_WS || process.env.NAPCAT_WS || 'ws://127.0.0.1:3001').trim();
const WS_PORT = Number((ONEBOT_WS.match(/:(\d+)/) || [])[1] || 3001);
let onebotToken = String(process.env.ONEBOT_TOKEN || process.env.NAPCAT_TOKEN || '').trim();

// .env 未指定 QQ 路径时用 Windows 默认安装位置
const QQ_PATH_DEFAULT = 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe';

// 本地语音识别服务：默认 sherpa-onnx（Node，见 src/asrSherpa.js），
// 接口仍是 OpenAI 兼容的 http://127.0.0.1:8899/v1/audio/transcriptions
const ASR_ENABLED = String(process.env.ASR_ENABLED || 'true').trim().toLowerCase() !== 'false';
const ASR_ENGINE = String(process.env.ASR_ENGINE || 'sherpa').trim().toLowerCase();
const ASR_URL = String(process.env.ASR_URL || 'http://127.0.0.1:8899/v1/audio/transcriptions').trim();

// ---------- 控制台时间戳 ----------
// 启动器自己的提示不加（交互提示加时间反而碍事），
// 从子进程管道过来的运行日志（[SnowLuma] / [Bot]）要带时间，方便和日志文件对齐。
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------- SnowLuma 配置：固定 WS 端口 / token ----------
/**
 * 读写 SnowLuma 的 OneBot 配置：
 * - 全局 config/onebot.json 里固定 ws-default 的 host/port/token/messageFormat
 * - 已存在的按账号配置（onebot_<uin>.json，snapshot 模式会完全覆盖全局）也同步一份，
 *   否则换号后旧的端口/token 会把机器人挡在门外
 *
 * token 优先级：.env 的 ONEBOT_TOKEN > 配置里已有的 > 随机生成（写回配置，重启不变）
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function ensureNetworks(cfg) {
  if (!cfg.networks || typeof cfg.networks !== 'object') cfg.networks = {};
  if (!Array.isArray(cfg.networks.wsServers)) cfg.networks.wsServers = [];
  if (!Array.isArray(cfg.networks.httpServers)) cfg.networks.httpServers = [];
  return cfg.networks;
}

function applyWsEntry(entry) {
  entry.name = 'ws-default';
  entry.host = '127.0.0.1';
  entry.port = WS_PORT;
  entry.path = '/';
  entry.role = 'Universal';
  entry.messageFormat = 'array';
  entry.accessToken = onebotToken;
}

function ensureOneBotConfig() {
  fs.mkdirSync(SNOWLUMA_CONFIG_DIR, { recursive: true });

  // 1) 全局配置：确定 token
  const rawGlobal = readJson(SNOWLUMA_GLOBAL_CONFIG);
  const original = rawGlobal ? JSON.stringify(rawGlobal) : '';
  const global = rawGlobal || {};
  const nets = ensureNetworks(global);
  let ws = nets.wsServers.find((s) => s && s.name === 'ws-default');
  if (!ws) {
    ws = {};
    nets.wsServers.push(ws);
  }
  // .env 配了就用 .env；没配则沿用配置里已有的；都没有才生成
  if (!onebotToken) onebotToken = String(ws.accessToken || '').trim();
  if (!onebotToken) onebotToken = crypto.randomBytes(32).toString('base64url');

  applyWsEntry(ws);
  if (JSON.stringify(global) !== original) writeJsonAtomic(SNOWLUMA_GLOBAL_CONFIG, global);

  // 2) 按账号的覆盖配置：只同步 ws-default，别的设置不动
  let files = [];
  try {
    files = fs.readdirSync(SNOWLUMA_CONFIG_DIR).filter((f) => /^onebot_\d+\.json$/.test(f));
  } catch { /* 目录读不了就算了 */ }
  for (const f of files) {
    const file = path.join(SNOWLUMA_CONFIG_DIR, f);
    const cfg = readJson(file);
    if (!cfg) continue;
    const wsList = cfg.networks && Array.isArray(cfg.networks.wsServers) ? cfg.networks.wsServers : null;
    if (!wsList) continue;
    const item = wsList.find((s) => s && s.name === 'ws-default');
    if (!item) continue;
    const beforeUin = JSON.stringify(cfg);
    applyWsEntry(item);
    if (JSON.stringify(cfg) !== beforeUin) writeJsonAtomic(file, cfg);
  }

  console.log(`[启动器] SnowLuma 配置已就绪：WS 127.0.0.1:${WS_PORT}（token ${onebotToken ? '已设置' : '未设置'}）`);
}

// ---------- SnowLuma 控制台密码：跟随面板密码 ----------
// SL 的控制台密码存在 webui.json（scrypt 哈希，不是明文）。
// 这里每次启动都按 .env 的 WEBUI_PASSWORD 重新算一遍，和现有哈希不一致才写，
// 让「面板密码 = SL 控制台密码」，不用再去翻 SL 日志里那个随机密码。
const SL_WEBUI_PASSWORD = String(process.env.WEBUI_PASSWORD || '').trim();
const SL_SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SL_DOCKER_NAME = String(process.env.SNOWLUMA_CONTAINER || 'snowluma').trim();
const SL_DOCKER_WEBUI = '/app/data/config/webui.json';

/** 用 SL 自己的算法（scrypt）生成一份 webui.json 状态；mustChangePassword=false 表示别再随机重置 */
function buildWebuiState(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SL_SCRYPT.keylen, {
    N: SL_SCRYPT.N, r: SL_SCRYPT.r, p: SL_SCRYPT.p,
  });
  const now = new Date().toISOString();
  return {
    passwordHash: hash.toString('hex'),
    passwordSalt: salt.toString('hex'),
    mustChangePassword: false,
    generatedAt: now,
    updatedAt: now,
  };
}

/** 现有 webui.json 是否已经是这个密码（用它的 salt 重算比对，不改文件） */
function webuiPasswordMatches(state, password) {
  try {
    if (!state || state.mustChangePassword !== false) return false;
    const salt = Buffer.from(String(state.passwordSalt || ''), 'hex');
    if (!salt.length) return false;
    const hash = crypto.scryptSync(password, salt, SL_SCRYPT.keylen, {
      N: SL_SCRYPT.N, r: SL_SCRYPT.r, p: SL_SCRYPT.p,
    });
    return hash.toString('hex') === String(state.passwordHash || '');
  } catch {
    return false;
  }
}

/** 跑一个命令并把 input 写进它的 stdin（execFile 没有 input 选项） */
function runWithInput(file, args, input, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(file, args, { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, stderr: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} resolve({ ok: false, stderr: 'timeout' }); }, timeoutMs);
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, stderr: e.message }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    try { if (input != null) p.stdin.end(input); else p.stdin.end(); } catch {}
  });
}

/**
 * 把 SL 控制台密码同步成面板密码。
 * - Windows：写项目里的 snowluma/config/webui.json（SL 还没起，写完即生效）
 * - Linux：SL 在 Docker 里（deploy/linux/install.sh --with-snowluma），写容器数据卷，
 *   哈希变了才重启容器让它重新加载（QQ 登录态在卷里，会自动恢复）
 */
async function syncSnowlumaWebuiPassword() {
  if (!SL_WEBUI_PASSWORD) return;
  if (IS_WIN) {
    const file = path.join(SNOWLUMA_CONFIG_DIR, 'webui.json');
    if (webuiPasswordMatches(readJson(file), SL_WEBUI_PASSWORD)) return;
    fs.mkdirSync(SNOWLUMA_CONFIG_DIR, { recursive: true });
    writeJsonAtomic(file, buildWebuiState(SL_WEBUI_PASSWORD));
    console.log('[启动器] SnowLuma 控制台密码已同步为面板密码');
    return;
  }
  // Linux：容器不在就说明用的是外部 OneBot，不归启动器管
  const read = await runWithInput('docker', ['exec', SL_DOCKER_NAME, 'cat', SL_DOCKER_WEBUI], null, 8000);
  if (!read.ok) return;
  let cur = null;
  try { cur = JSON.parse(read.stdout); } catch { /* 坏了就当没配，重写 */ }
  if (webuiPasswordMatches(cur, SL_WEBUI_PASSWORD)) return;
  const body = JSON.stringify(buildWebuiState(SL_WEBUI_PASSWORD), null, 2);
  let w = await runWithInput('docker', ['exec', '-i', SL_DOCKER_NAME, 'sh', '-c', `cat > ${SL_DOCKER_WEBUI}`], body);
  if (!w.ok) {
    w = await runWithInput('docker', ['exec', '-i', '-u', 'root', SL_DOCKER_NAME, 'sh', '-c', `cat > ${SL_DOCKER_WEBUI}`], body);
  }
  if (!w.ok) {
    console.log(`[启动器] SnowLuma 控制台密码同步失败：${(w.stderr || '').trim() || '未知原因'}`);
    return;
  }
  const restart = await runWithInput('docker', ['restart', SL_DOCKER_NAME], null, 90000);
  console.log(restart.ok
    ? '[启动器] SnowLuma 控制台密码已同步为面板密码，容器已重启'
    : `[启动器] SnowLuma 控制台密码已写入，但容器重启失败：${(restart.stderr || '').trim()}`);
}

// ---------- 确认 QQ 进程 ----------
function qqPath() {
  return String(process.env.QQ_PATH || '').trim() || QQ_PATH_DEFAULT;
}

/** tasklist 判断 QQ.exe 是否在跑（不依赖进程权限，普通用户也能查） */
function isQQRunning() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq QQ.exe', '/NH'], { windowsHide: true }, (err, stdout) => {
      resolve(!err && /QQ\.exe/i.test(String(stdout || '')));
    });
  });
}

/**
 * 把 QQ 主窗口最小化到任务栏（静默启动）。
 * 用 PowerShell 轮询等窗口出现再调用 ShowWindowAsync(SW_MINIMIZE=6)；
 * 扫码登录窗口也能从任务栏点回来，不会把 QQ 藏到找不着。
 */
function minimizeQQWindow() {
  const script = `
Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);' -Name Win32Show -Namespace Xn -PassThru | Out-Null
for ($i = 0; $i -lt 90; $i++) {
  $p = Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { [Xn.Win32Show]::ShowWindowAsync($p.MainWindowHandle, 6) | Out-Null; exit 0 }
  Start-Sleep -Milliseconds 1000
}
exit 1
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { windowsHide: true }, (err) => {
      if (err) console.log(`[启动器] 最小化 QQ 窗口失败：${err.message}`);
      else console.log('[启动器] QQ 已静默启动（窗口最小化到任务栏）');
    });
}

/**
 * 确保桌面 QQ 在跑：SnowLuma 靠注入 QQ.exe 工作，没有 QQ 就没有 OneBot。
 * 不负责登录（扫码只能在桌面完成），登录后 SnowLuma 会自动注入。
 * QQ_AUTOLAUNCH=false 时只提示、不代启。
 */
async function ensureQQ() {
  if (await isQQRunning()) {
    console.log('[启动器] QQ 已在运行，等待 SnowLuma 注入…');
    return;
  }
  if (String(process.env.QQ_AUTOLAUNCH || 'true').trim().toLowerCase() === 'false') {
    console.log('[启动器] QQ 未运行，且 QQ_AUTOLAUNCH=false：请手动启动 QQ 并登录。');
    return;
  }
  const exe = qqPath();
  if (!fs.existsSync(exe)) {
    console.log(`[启动器] 未找到 QQ：${exe}（可在 .env 里用 QQ_PATH 指定）`);
    return;
  }
  console.log(`[启动器] QQ 未运行，正在启动：${exe}`);
  const proc = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
  proc.on('error', (e) => console.log(`[启动器] 启动 QQ 失败：${e.message}`));
  proc.unref();
  // 静默启动：等窗口出现后最小化（QQ_START_MINIMIZED=false 可关闭）
  if (String(process.env.QQ_START_MINIMIZED || 'true').trim().toLowerCase() !== 'false') {
    minimizeQQWindow();
  }
}

// ---------- 启动 SnowLuma ----------
function spawnSnowluma() {
  // HOOK_AUTOLOAD 保证 QQ 一登录就注入，不必在 SnowLuma 控制台手动点
  const env = { ...process.env, SNOWLUMA_HOOK_AUTOLOAD: '1' };
  const proc = spawn(process.execPath, ['index.mjs'], { cwd: SNOWLUMA_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const pipe = (chunk) => {
    String(chunk).split(/\r?\n/).forEach((l) => l.trim() && console.log(`${stamp()} [SnowLuma] ${l.trim()}`));
  };
  proc.stdout.on('data', pipe);
  proc.stderr.on('data', pipe);
  console.log(`[启动器] SnowLuma 已启动（pid=${proc.pid || '未知'}）`);
  return proc;
}

// ---------- 等待 WS 端口就绪（仅用于日志提示，机器人自己会重连） ----------
function waitPort(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tryConn = () => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(); });
      s.on('error', () => {
        s.destroy();
        if (Date.now() > deadline) reject(new Error('timeout'));
        else setTimeout(tryConn, 1500);
      });
    };
    tryConn();
  });
}

// ---------- 本地语音识别服务（FunASR） ----------
// 后台隐藏运行时控制台输出看不到，ASR 的启动过程单独记一份文件日志，方便排查
const ASR_LOG = path.join(__dirname, 'logs', 'asr-service.log');
function asrLog(msg) {
  const line = `${stamp()} ${msg}`;
  console.log(`[启动器] ${msg}`);
  try { fs.appendFileSync(ASR_LOG, line + '\r\n'); } catch { /* 日志写不了就算了 */ }
}

/** 端口是否已被监听（ASR 已由别人/上次启动拉起来时就不用再起一个） */
function portIsOpen(port, timeoutMs = 1200) {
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

/** 从 ASR_URL 取本机端口；配的是外部地址则返回 0（外部服务不归启动器管） */
function asrLocalPort() {
  try {
    const u = new URL(ASR_URL);
    if (!['127.0.0.1', 'localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1'].includes(u.hostname)) return 0;
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return 0;
  }
}

/** 把子进程输出转到 asr-service.log */
function hookAsrLog(proc) {
  const pipe = (chunk) => String(chunk).split(/\r?\n/).forEach((l) => l.trim() && asrLog(`[ASR] ${l.trim()}`));
  proc.stdout.on('data', pipe);
  proc.stderr.on('data', pipe);
  proc.on('error', (e) => asrLog(`语音识别服务启动失败：${e.message}`));
  proc.on('exit', (code) => {
    asrLog(`语音识别服务已退出（code=${code}），重启机器人后会自动再拉起`);
  });
  return proc;
}

/**
 * 拉起 sherpa-onnx 本地服务（Node 实现，src/asrSherpa.js）。
 * 只依赖 npm 包 sherpa-onnx-node + models/ 下的模型，不再需要 Python venv。
 */
function spawnSherpa(port) {
  const entry = path.join(__dirname, 'src', 'asrSherpa.js');
  if (!fs.existsSync(entry)) {
    asrLog('未找到 src/asrSherpa.js，语音消息将只显示 [语音]');
    return null;
  }
  if (!fs.existsSync(path.join(__dirname, 'node_modules', 'sherpa-onnx-node'))) {
    asrLog('未安装 sherpa-onnx-node（npm i sherpa-onnx-node），语音消息将只显示 [语音]');
    return null;
  }
  const modelDir = path.resolve(__dirname, String(process.env.SHERPA_MODEL_DIR || 'models/sherpa-paraformer-zh-small').trim());
  if (!fs.existsSync(modelDir)) {
    asrLog(`未找到 sherpa 模型目录（${path.relative(__dirname, modelDir)}），语音消息将只显示 [语音]`);
    return null;
  }
  asrLog(`启动本地语音识别服务（sherpa-onnx，端口 ${port}），模型加载需要几秒...`);
  const proc = spawn(process.execPath, [entry, '--port', String(port)], {
    cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  asrLog(`语音识别服务进程已拉起（pid=${proc.pid || '未知'}）`);
  return hookAsrLog(proc);
}

/** 退回旧实现：asr-venv 里的 funasr-server（ASR_ENGINE=funasr 时用） */
function spawnFunasr(port) {
  // Windows 的 venv 脚本在 Scripts\，Linux 在 bin/
  const exe = IS_WIN
    ? path.join(__dirname, 'asr-venv', 'Scripts', 'funasr-server.exe')
    : path.join(__dirname, 'asr-venv', 'bin', 'funasr-server');
  if (!fs.existsSync(exe)) {
    asrLog(`未找到本地语音识别服务（${path.relative(__dirname, exe)}），语音消息将只显示 [语音]`);
    return null;
  }
  asrLog(`启动本地语音识别服务（FunASR SenseVoice，端口 ${port}），模型加载需要十几秒...`);
  const proc = spawn(
    exe,
    ['--host', '127.0.0.1', '--port', String(port), '--model', 'sensevoice', '--device', 'cpu'],
    { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  asrLog(`语音识别服务进程已拉起（pid=${proc.pid || '未知'}）`);
  return hookAsrLog(proc);
}

/**
 * 确保本地语音识别服务在跑。
 * 默认用 sherpa-onnx（Node，见 src/asrSherpa.js）；ASR_ENGINE=funasr 时退回旧的 funasr-server。
 * 起不来只记一行日志，不影响机器人本体。
 */
async function ensureAsrService() {
  if (!ASR_ENABLED) return null;
  // 语音识别走自定义接口时，本地服务没有意义（省内存/CPU），不拉起
  const asrCfg = (getConfig().asr) || {};
  if (String(asrCfg.provider || '').toLowerCase() === 'custom' && String(asrCfg.customUrl || '').trim()) {
    asrLog('语音识别走自定义接口，启动器不拉起本地服务');
    return null;
  }
  const port = asrLocalPort();
  if (!port) { asrLog('语音识别指向外部地址，启动器不拉起本地服务'); return null; }
  if (await portIsOpen(port)) {
    asrLog(`语音识别服务已在运行（127.0.0.1:${port}）`);
    return null;
  }
  return ASR_ENGINE === 'funasr' ? spawnFunasr(port) : spawnSherpa(port);
}

// ---------- 启动机器人（index.js：含网页控制面板、MC桥、QQ 逻辑） ----------
function spawnBot() {
  // OneBot 连接参数直接注给机器人，避免它去猜 SnowLuma 配置里的 token
  const env = { ...process.env, ONEBOT_WS, ONEBOT_TOKEN: onebotToken };
  const bot = spawn(process.execPath, ['src/index.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  // 机器人自己的日志已经带时间戳（logger.js），这里只加来源前缀，避免出现两个时间
  const pipe = (chunk) => {
    String(chunk).split(/\r?\n/).forEach((l) => l.trim() && console.log(`[Bot] ${l.trim()}`));
  };
  bot.stdout.on('data', pipe);
  bot.stderr.on('data', pipe);
  return bot;
}

// ---------- 进程联动：任一退出则关闭另一个并退出 ----------
function linkExit(bot, snowluma) {
  bot.on('exit', (code) => {
    console.log(`[启动器] 机器人已退出（code=${code}），关闭 SnowLuma...`);
    try { snowluma.kill(); } catch {}
    process.exit(code || 0);
  });
  snowluma.on('exit', (code) => {
    console.log(`[启动器] SnowLuma 已退出（code=${code}），关闭机器人...`);
    try { bot.kill(); } catch {}
    process.exit(code || 0);
  });
}

async function main() {
  console.log('==========================================');
  console.log('     小钠 QQ 机器人 · 启动器' + (IS_WIN ? '（SnowLuma）' : '（Linux）'));
  console.log('==========================================');

  // 语音识别服务模型加载十几秒，先异步拉起来，不阻塞 QQ / 机器人
  ensureAsrService().catch(() => {});

  // ---------- Linux：不碰桌面 QQ / SnowLuma ----------
  // SnowLuma 的注入模块只有 win32-x64 版本，Linux 上跑不起来；
  // Linux 上 OneBot11 由 SnowLuma（官方 Docker 镜像）或 NapCat 提供，监听同一个端口（见 deploy/linux/install.sh）。
  if (!IS_WIN) {
    console.log(`[启动器] Linux：跳过桌面 QQ / SnowLuma 拉起，等待 OneBot11 在 ${ONEBOT_WS} 就绪…`);
    console.log('[启动器] 若还没有 OneBot：sudo bash deploy/linux/install.sh --with-snowluma（或 --with-napcat）');
    // SL 跑在 Docker 时，把控制台密码同步成面板密码（容器不在就静默跳过）
    syncSnowlumaWebuiPassword().catch(() => {});
    const bot = spawnBot();
    bot.on('exit', (code) => {
      console.log(`[启动器] 机器人已退出（code=${code}）`);
      process.exit(code || 0);
    });
    try {
      await waitPort(WS_PORT, 180000);
      console.log(`[启动器] OneBot WS 端口 ${WS_PORT} 已就绪。`);
    } catch {
      console.log('[启动器] 等待 OneBot WS 超时（QQ 可能还没扫码登录），机器人会继续自动重连。');
    }
    return;
  }

  if (!fs.existsSync(SNOWLUMA_ENTRY)) {
    console.error(`[启动器] 缺少 ${SNOWLUMA_ENTRY}，请先下载 SnowLuma 并放到项目根的 snowluma/ 目录。`);
    process.exit(1);
  }

  ensureOneBotConfig();
  await syncSnowlumaWebuiPassword();
  await ensureQQ();

  const snowluma = spawnSnowluma();
  // 机器人先起来：面板立刻可用，且 MC 桥/定时任务不必等 QQ 登录。
  // 它自己每 3 秒重连一次 OneBot WS，SnowLuma 登录成功后自然连上。
  const bot = spawnBot();
  linkExit(bot, snowluma);

  try {
    await waitPort(WS_PORT, 180000);
    console.log(`[启动器] SnowLuma OneBot WS 端口 ${WS_PORT} 已就绪。`);
  } catch {
    console.log('[启动器] 等待 SnowLuma WS 超时（可能还没扫码登录），机器人会继续自动重连。');
  }
}

main().catch((e) => { console.error('[启动器] 出错:', e.message); process.exit(1); });


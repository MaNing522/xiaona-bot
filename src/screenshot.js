// ============================================================
// screenshot.js - 网址截图（AI 工具 capture_url）+ 头像居中裁剪（#换头像 用）
// 本机屏幕截图（#截图）已移除：服务器一般没有桌面，只保留「给网址截一张网页」。
// ============================================================
import { execFile, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import dns from 'dns/promises';

const IS_WIN = process.platform === 'win32';

// Windows 用 Edge；Linux 服务器用 Chrome / Chromium（装了哪个用哪个）
const EDGE_CANDIDATES = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const LINUX_BROWSERS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

function run(cmd, args, timeoutMs) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: timeoutMs || 60000, windowsHide: true }, (err, stdout, stderr) => {
            if (err) {
                err.stderr = String(stderr || '');   // 带上错误输出，失败时能看出原因
                reject(err);
            } else {
                resolve({ stdout, stderr });
            }
        });
    });
}

// 将 PS 脚本写入临时文件再以 -File 执行（避免 -Command 方式下引号被二次解析破坏）
function runPs(script, timeoutMs) {
    const psFile = path.join(os.tmpdir(), `qqbot-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    fs.writeFileSync(psFile, script, 'utf8');
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile], timeoutMs)
        .finally(() => fs.unlink(psFile, () => {}));
}

function uniqueName(dir, ext) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(dir, `${ts}${ext}`).replace(/\\/g, '/');
}

/** 找一个能用来做网址截图的浏览器；找不到返回 '' */
export function findBrowser() {
    const custom = String(process.env.XIAONA_CHROME || process.env.CHROME_PATH || '').trim();
    if (custom && fs.existsSync(custom)) return custom;
    if (IS_WIN) return EDGE_CANDIDATES.find((p) => fs.existsSync(p)) || '';
    for (const name of LINUX_BROWSERS) {
        try {
            execFileSync('which', [name], { stdio: 'ignore', timeout: 3000 });
            return name;
        } catch { /* 换下一个 */ }
    }
    return '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等截图文件落盘（浏览器退出时可能还没写完） */
async function waitFile(p, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try {
            if (fs.statSync(p).size > 0) return true;
        } catch { /* 还没生成 */ }
        await sleep(200);
    }
    return false;
}

/**
 * 本机 / 内网地址判定。
 * 截图工具是「让服务器主动访问一个 URL」，不加限制就能拿它探内网服务（SSRF）。
 */
function isPrivateAddress(ip) {
    const v = String(ip || '').trim();
    if (!v) return false;
    if (net.isIPv4(v)) {
        const [a, b] = v.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;                       // 链路本地
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;             // 运营商 NAT
        return false;
    }
    if (net.isIPv6(v)) {
        const s = v.toLowerCase();
        if (s === '::' || s === '::1') return true;
        if (s.startsWith('::ffff:')) return isPrivateAddress(s.slice(7));
        if (/^f[cd]/.test(s)) return true;                             // fc00::/7 唯一本地地址
        if (/^fe[89ab]/.test(s)) return true;                          // fe80::/10 链路本地
        return false;
    }
    return false;
}

/**
 * 只放行公开的 http(s) 网址：本机、内网、以及解析到内网的域名一律拒绝。
 * @param {string} raw
 * @returns {Promise<string>} 规范化后的网址
 */
export async function assertPublicUrl(raw) {
    let u;
    try {
        u = new URL(String(raw || '').trim());
    } catch {
        throw new Error('这不像一个网址（要带 http:// 或 https://）');
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http / https 网址');
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) throw new Error('网址里没有主机名');
    if (host === 'localhost' || /\.(local|internal|lan|home)$/.test(host) || isPrivateAddress(host)) {
        throw new Error('本机 / 内网地址不能截图（不能拿它探内网服务）');
    }
    // 域名解析到内网同样拒绝（最简单的 DNS rebinding 防护）
    let list;
    try {
        list = await dns.lookup(host, { all: true });
    } catch (e) {
        if (e && e.code === 'ENOTFOUND') throw new Error('域名解析失败，检查网址是否写对', { cause: e });
        return u.toString(); // 解析超时等交给浏览器报真实错误
    }
    if (list.some((x) => isPrivateAddress(x.address))) throw new Error('这个域名指向内网地址，不能截图');
    return u.toString();
}

/**
 * 用浏览器无头模式给网址截图。
 *
 * Edge 有时会「正常退出但没写出截图」（被转交给已开着的实例、链接是下载文件、还没落盘），
 * 所以重试两种 headless 参数并等文件出现，失败时带上浏览器输出方便排查。
 *
 * @param {string} url     公开的 http(s) 网址
 * @param {string} saveDir 保存目录（调用方给 data/media，属于可发送媒体白名单）
 * @returns {Promise<{file:string, url:string}>}
 */
export async function captureUrl(url, saveDir) {
    const safeUrl = await assertPublicUrl(url);
    const browser = findBrowser();
    if (!browser) {
        throw new Error(IS_WIN
            ? '未找到 Edge，无法截图（装 Edge，或用 XIAONA_CHROME 指定浏览器路径）'
            : '未找到 Chrome/Chromium，无法截图（apt install -y chromium，或用 XIAONA_CHROME 指定路径）');
    }
    const dir = path.resolve(saveDir);
    fs.mkdirSync(dir, { recursive: true });
    const out = uniqueName(dir, '.png');
    const common = [
        '--disable-gpu', '--no-first-run', '--no-sandbox', '--hide-scrollbars',
        '--disable-features=msEdgeFirstRunExperience',
        '--window-size=1280,800', '--virtual-time-budget=8000',
        `--screenshot=${out}`, safeUrl,
    ];
    let lastLog = '';
    for (const headless of ['--headless=new', '--headless']) {
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-edge-'));
        try {
            try {
                const r = await run(browser, [headless, `--user-data-dir=${profile}`, ...common], 60000);
                lastLog = String((r && r.stderr) || '').trim();
            } catch (e) {
                lastLog = String((e && (e.stderr || e.message)) || e).trim();
            }
            if (await waitFile(out, 5000)) return { file: out, url: safeUrl };
            fs.rmSync(out, { force: true });
        } finally {
            try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 临时目录删不掉就算了 */ }
        }
    }
    const tail = lastLog.split(/\r?\n/).filter(Boolean).pop() || '';
    throw new Error(`浏览器没有生成截图${tail ? `（${tail.slice(0, 120)}）` : '，可能该链接是下载文件或被拦截'}`);
}

/** 找 ImageMagick 的命令（Linux 上用来裁剪头像；Windows 走 PowerShell） */
function findMagick() {
    for (const [bin, args] of [['magick', ['-version']], ['convert', ['-version']], ['gm', ['version']]]) {
        try {
            execFileSync(bin, args, { stdio: 'ignore', timeout: 3000 });
            return bin;
        } catch { /* 换下一个 */ }
    }
    return '';
}

// 居中裁剪为正方形（QQ 头像要求），输出 PNG；outPath 提供时写入该路径（用于缓存复用）
export async function cropSquare(srcPath, outDir, outPath = null) {
    const out = outPath || uniqueName(path.resolve(outDir), '.png');
    if (outPath && fs.existsSync(outPath)) return outPath;
    if (outPath) fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // Linux 没有 System.Drawing，用 ImageMagick 做同样的居中裁剪
    if (!IS_WIN) {
        const magick = findMagick();
        if (!magick) throw new Error('服务器换头像需要 ImageMagick（apt install -y imagemagick）');
        const prefix = magick === 'gm' ? ['convert'] : [];
        const dims = execFileSync(magick, [...prefix, 'identify', '-format', '%w %h', srcPath], { encoding: 'utf8' });
        const [w, h] = dims.trim().split(/\s+/).map(Number);
        if (!w || !h) throw new Error('读取图片尺寸失败');
        const size = Math.min(w, h);
        execFileSync(magick, [...prefix, 'convert', srcPath, '-gravity', 'center', '-crop', `${size}x${size}+0+0`, '+repage', out]);
        return out;
    }
    const safeSrc = String(srcPath).replace(/'/g, "''");
    const safeOut = out.replace(/'/g, "''");
    const ps = `
Add-Type -AssemblyName System.Drawing
$src = '${safeSrc}'
$out = '${safeOut}'
$img = [System.Drawing.Image]::FromFile($src)
$size = [Math]::Min($img.Width, $img.Height)
$x = [int](($img.Width - $size) / 2)
$y = [int](($img.Height - $size) / 2)
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.DrawImage($img, (New-Object System.Drawing.Rectangle 0,0,$size,$size), (New-Object System.Drawing.Rectangle $x,$y,$size,$size), [System.Drawing.GraphicsUnit]::Pixel)
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $img.Dispose()
`;
    await runPs(ps);
    return out;
}

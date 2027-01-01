// ============================================================
// screenshot.js - 头像居中裁剪（#换头像 用；原屏幕/网址截图命令已移除）
// ============================================================
import { execFile, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';

const IS_WIN = process.platform === 'win32';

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

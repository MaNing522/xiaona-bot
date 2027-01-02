// ============================================================
// sandboxJail.js - 沙盒的**内核级**笼子（Linux + root 才装得上）
//
// 为什么还要一层：sandbox.js 是应用层围栏（路径映射 + 命令检查），挡得住"走错路"，
//   挡不住"现场写段代码去读外面"——`node a.js` 里 require('fs') 无视所有路径校验。
//   所以这里给沙盒命令套一层真笼子：
//     mount namespace（--mount --pid --fork --propagation private）
//       → 最小根：/usr 只读、/etc 只给 DNS/证书、/dev 只有 5 个基础设备、
//         /tmp 是 tmpfs、工作区挂到 /work（宿主其它目录一个都看不见）
//       → chroot 进去 → setpriv 降到 nobody（连 mknod / mount 都做不了）
//       → 执行命令
//
// 装不上就**不假装**：启动时端到端自检（真跑一次 `echo`），失败就退回
//   sandbox.js 的"严格围栏"模式（禁止现场跑解释器/内联代码），并把原因写进日志。
//   `AGENT_SANDBOX_JAIL=off` 可强制关掉内核隔离。
//
// 平台：只有 Linux 且进程是 root 才有 ns/chroot；Windows 上自动是围栏模式。
// ============================================================
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './paths.js';

/** 笼子的运行目录（在沙盒外面，她动不了）：data/sandbox-jail */
export const JAIL_BASE = path.join(ROOT, 'data', 'sandbox-jail');
/** 最小根 */
export const JAIL_ROOT = path.join(JAIL_BASE, 'root');
/** 一次性写好的入口脚本 */
export const JAIL_ENTRY = path.join(JAIL_BASE, 'entry.sh');
/** 笼子里的 /tmp 大小 */
const JAIL_TMP_MB = 128;
/** 命令在笼子里以这个身份跑（nobody），这样连设备节点都造不出来 */
const JAIL_UID = 65534;
const JAIL_GID = 65534;

// 注意：脚本里只用 $JAIL_* / $XA_CMD，不拼任何外部输入，避免二次注入
const ENTRY_SH = `#!/bin/sh
# 由 src/sandboxJail.js 生成：一次沙盒命令的内核级笼子
# 环境：JAIL_ROOT / JAIL_WORK / JAIL_TMP_MB / XA_CMD
set -e
R="$JAIL_ROOT"
mkdir -p "$R/usr" "$R/work" "$R/tmp" "$R/dev" "$R/proc" "$R/etc"

# 1) 只读的系统运行库：不给仓库、不给 /root、不给宿主 /etc
mount --rbind /usr "$R/usr"
mount -o remount,bind,ro "$R/usr" 2>/dev/null || true
# usrmerge 的机器上 /bin /lib /lib64 /sbin 是指向 usr/* 的符号链接（loader 写死了 /lib64/…，
# 少一个符号链接 node 就起不来），所以链接照建、真目录才挂载
for d in /lib /lib64 /bin /sbin; do
  [ -e "$d" ] || continue
  if [ -L "$d" ]; then
    ln -sfn "$(readlink "$d")" "$R$d"
  elif [ ! -e "$R$d" ]; then
    mkdir -p "$R$d"
    mount --rbind "$d" "$R$d"
  fi
done
ln -sfn usr/bin "$R/bin"
ln -sfn usr/sbin "$R/sbin"

# 2) /etc 只放最小集：DNS、证书、两个假用户（不暴露宿主用户表）
printf 'root:x:0:0:root:/root:/bin/sh\\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\\n' > "$R/etc/passwd"
printf 'root:x:0:\\nnogroup:x:65534:\\n' > "$R/etc/group"
printf 'hosts: files dns\\n' > "$R/etc/nsswitch.conf"
cp /etc/resolv.conf "$R/etc/resolv.conf" 2>/dev/null || true
cp /etc/hosts "$R/etc/hosts" 2>/dev/null || true
if [ -d /etc/ssl ]; then
  mkdir -p "$R/etc/ssl"
  mount --rbind /etc/ssl "$R/etc/ssl"
fi

# 3) /proc、/tmp、/dev：/dev 只给基础设备，宿主磁盘节点一个都没有
mount -t proc proc "$R/proc"
mount -t tmpfs -o size=\${JAIL_TMP_MB:-128}m tmpfs "$R/tmp"
mount -t tmpfs -o size=16m tmpfs "$R/dev"
for n in "null c 1 3" "zero c 1 5" "full c 1 7" "random c 1 8" "urandom c 1 9" "tty c 5 0"; do
  set -- $n
  mknod "$R/dev/$1" $2 $3 $4 2>/dev/null || true
  chmod 666 "$R/dev/$1" 2>/dev/null || true
done
mkdir -p "$R/dev/shm"
chmod 1777 "$R/dev/shm"

# 4) 工作区挂到 /work（沙盒本体），然后 chroot + 降权执行
mount --rbind "$JAIL_WORK" "$R/work"
exec chroot "$R" /usr/bin/setpriv --reuid=${JAIL_UID} --regid=${JAIL_GID} --clear-groups --no-new-privs \\
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/work TMPDIR=/tmp TMP=/tmp LANG=C.UTF-8 \\
  /bin/sh -c 'umask 000; cd /work && exec /bin/sh -c "$XA_CMD"'
`;

let cached = null;

function findBin(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch { /* 继续找 */ }
  }
  return '';
}

function writeEntry() {
  fs.mkdirSync(JAIL_ROOT, { recursive: true });
  if (!fs.existsSync(JAIL_ENTRY) || fs.readFileSync(JAIL_ENTRY, 'utf8') !== ENTRY_SH) {
    fs.writeFileSync(JAIL_ENTRY, ENTRY_SH, { mode: 0o755 });
  }
  return JAIL_ENTRY;
}

/**
 * 自检：拿真沙盒目录跑一条 `echo`，能把结果带回来才算装上了。
 * 只做一次，结果缓存；进程内不再反复付这个成本。
 * @param {string} sanityDir 用来试跑的目录（一般是沙盒目录本身）
 */
function probe(sanityDir) {
  const off = String(process.env.AGENT_SANDBOX_JAIL || '').trim().toLowerCase();
  if (off === 'off' || off === '0' || off === 'false') {
    return { ok: false, mode: 'fence', reason: 'AGENT_SANDBOX_JAIL=off（手动关掉了内核隔离）' };
  }
  if (process.platform !== 'linux') {
    return { ok: false, mode: 'fence', reason: `${process.platform} 没有 Linux mount namespace，走命令围栏` };
  }
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    return { ok: false, mode: 'fence', reason: '进程不是 root，建不了 mount namespace，走命令围栏' };
  }
  const unshare = findBin('unshare');
  if (!unshare) return { ok: false, mode: 'fence', reason: '缺 unshare 命令，走命令围栏' };
  for (const need of ['chroot', 'setpriv']) {
    if (!findBin(need)) return { ok: false, mode: 'fence', reason: `缺 ${need} 命令，走命令围栏` };
  }
  let entry;
  try {
    entry = writeEntry();
    fs.mkdirSync(sanityDir, { recursive: true });
  } catch (e) {
    return { ok: false, mode: 'fence', reason: `笼子目录建不出来：${e.message}` };
  }
  const r = spawnSync(unshare, [
    '--mount', '--pid', '--fork', '--kill-child', '--propagation', 'private', '--',
    '/bin/sh', entry,
  ], {
    encoding: 'utf8',
    timeout: 8000,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      JAIL_ROOT,
      JAIL_WORK: sanityDir,
      JAIL_TMP_MB: String(JAIL_TMP_MB),
      // 自检三件事一起验：能在 /work 里写、项目根的文件看不见、进程能正常退出
      XA_CMD: `echo xn > .xn-jail-probe && rm -f .xn-jail-probe && [ ! -e '${path.join(ROOT, 'package.json')}' ] && echo xn-jail-probe-ok`,
    },
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status !== 0 || !out.includes('xn-jail-probe-ok')) {
    const why = out.trim().split('\n').slice(-1)[0] || `退出码 ${r.status}`;
    return { ok: false, mode: 'fence', reason: `自检没通过（${why.slice(0, 120)}），走命令围栏` };
  }
  return { ok: true, mode: 'jail', reason: '' };
}

/**
 * 当前隔离模式：{ ok, mode, reason }
 *   ok=true  → mode='jail'，命令能进内核笼子
 *   ok=false → mode='fence'，只有应用层围栏（命令里禁止现场跑代码）
 * @param {string} sanityDir
 */
export function jailStatus(sanityDir) {
  if (!cached) cached = probe(sanityDir || path.join(ROOT, 'data', 'sandbox'));
  return cached;
}

/** 测试用：丢掉缓存，下次重新自检 */
export function resetJailStatusForTest() {
  cached = null;
}

/**
 * 把一条沙盒命令包成笼子里的调用（只给 runBashTool 用）。
 * @param {string} command 用户命令原文
 * @param {string} workDir 沙盒目录（宿主绝对路径）
 * @returns {{ file: string, args: string[], env: object }}
 */
export function jailCommand(command, workDir) {
  const unshare = findBin('unshare') || 'unshare';
  return {
    file: unshare,
    args: ['--mount', '--pid', '--fork', '--kill-child', '--propagation', 'private', '--', '/bin/sh', JAIL_ENTRY],
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      JAIL_ROOT,
      JAIL_WORK: path.resolve(workDir),
      JAIL_TMP_MB: String(JAIL_TMP_MB),
      XA_CMD: String(command || ''),
    },
  };
}

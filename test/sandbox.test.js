// sandbox.js + 沙盒化工具的边界测试：普通用户只能待在 data/sandbox 里
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'node:child_process';
import {
  isInsideSandbox, isReallyInsideSandbox, resolveInSandbox, usageBytes, assertQuota,
  assertSandboxCommand, sandboxEnv,
} from '../src/sandbox.js';
import { jailCommand, jailStatus, JAIL_ENTRY } from '../src/sandboxJail.js';
import { AGENT_TOOLS } from '../src/agent.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xn-sandbox-'));

describe('沙盒边界', () => {
  it('只有沙盒内的路径算在内，父目录与兄弟目录都算越界', () => {
    const dir = tmp();
    expect(isInsideSandbox(dir, dir)).toBe(true);
    expect(isInsideSandbox(path.join(dir, 'a', 'b.txt'), dir)).toBe(true);
    expect(isInsideSandbox(path.join(dir, '..', 'x.txt'), dir)).toBe(false);
    expect(isInsideSandbox('/etc/passwd', dir)).toBe(false);
  });

  it('相对路径按沙盒解析；绝对路径 / .. / ~ 都映射进沙盒，而不是报"墙外"', () => {
    const dir = tmp();
    expect(resolveInSandbox('out/a.txt', dir)).toBe(path.join(dir, 'out', 'a.txt'));
    // 剥掉根与上层引用后落回沙盒：它看到的世界只有这个工作区
    expect(resolveInSandbox('/etc/passwd', dir)).toBe(path.join(dir, 'etc', 'passwd'));
    expect(resolveInSandbox('../x.txt', dir)).toBe(path.join(dir, 'x.txt'));
    expect(resolveInSandbox('~/x', dir)).toBe(path.join(dir, 'x'));
    for (const p of ['/etc/passwd', '../x', '~/x', 'C:/Windows/win.ini']) {
      expect(isInsideSandbox(resolveInSandbox(p, dir), dir)).toBe(true);
    }
  });

  it('配额：超过上限就拒绝，没超就放行', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(1024));
    expect(usageBytes(dir)).toBe(1024);
    expect(() => assertQuota(0, { dir, maxBytes: 2048 })).not.toThrow();
    expect(() => assertQuota(4096, { dir, maxBytes: 2048 })).toThrow(/装不下/);
  });

  it('命令检查：相对路径放行，带根路径/危险命令拒绝', () => {
    const dir = tmp();
    for (const ok of ['echo hi', 'mkdir -p a && echo x > a/b.txt', 'node -v', 'ls -la']) {
      expect(() => assertSandboxCommand(ok, dir)).not.toThrow();
    }
    expect(() => assertSandboxCommand('cat /etc/passwd', dir)).toThrow(/相对路径/);
    expect(() => assertSandboxCommand('cd .. && ls', dir)).toThrow(/相对路径/);
    expect(() => assertSandboxCommand('ls ~', dir)).toThrow(/相对路径/);
    expect(() => assertSandboxCommand('echo $HOME', dir)).toThrow(/相对路径/);
    expect(() => assertSandboxCommand('sudo ls', dir)).toThrow(/危险/);
    expect(() => assertSandboxCommand('rm -rf /', dir)).toThrow(/危险/);
    expect(() => assertSandboxCommand('git push origin main', dir)).toThrow(/仓库/);
  });

  it('沙盒内是她的最高权限：删自己文件放行，发版类仍然拒', () => {
    const dir = tmp();
    expect(() => assertSandboxCommand('rm -r out', dir)).not.toThrow();
    expect(() => assertSandboxCommand('npm publish', dir)).toThrow(/仓库/);
  });

  it('围栏模式（宿主装不上内核笼子）：现场跑代码/解释器一律拒，只看版本号的放行', () => {
    const dir = tmp();
    const bad = [
      'node -e "require(\'fs\').readFileSync(\'x\')"',
      "sh -c 'id'",
      'python -c "print(1)"',
      'cat a.txt | xargs cat',
      'eval "$(ls)"',
      'cat <<EOF > a.txt',
      'echo `id`',
      'awk "BEGIN{system(\\"id\\")}"',
      "sed '1e id' a.txt",
    ];
    for (const c of bad) expect(() => assertSandboxCommand(c, dir)).toThrow(/跑不了/);
    expect(() => assertSandboxCommand('node -v', dir)).not.toThrow();
    expect(() => assertSandboxCommand('npm --version', dir)).not.toThrow();
  });

  it('笼子模式（jailed）：内容随便跑，只挡墙外路径与发版', () => {
    const dir = tmp();
    expect(() => assertSandboxCommand('node -e "console.log(1)"', dir, { jailed: true })).not.toThrow();
    expect(() => assertSandboxCommand("bash -c 'make -j4'", dir, { jailed: true })).not.toThrow();
    expect(() => assertSandboxCommand('cat /etc/passwd', dir, { jailed: true })).toThrow(/相对路径/);
    expect(() => assertSandboxCommand('git push origin main', dir, { jailed: true })).toThrow(/仓库/);
  });
});

describe('普通用户用的工具只看得见自己的工作区', () => {
  const tool = (name) => AGENT_TOOLS.find((t) => t.function.name === name);

  it('写文件：../ 和绝对路径都落到工作区里，不会写到墙外', async () => {
    const dir = tmp();
    const ctx = { sandbox: dir };
    await tool('write_file').run({ path: '../escape.txt', content: 'x' }, ctx);
    await tool('write_file').run({ path: '/tmp/escape.txt', content: 'y' }, ctx);
    // 两笔都关在沙盒里，外面一个字节都没写
    expect(fs.existsSync(path.join(dir, 'escape.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'tmp', 'escape.txt'))).toBe(true);
    expect(fs.existsSync(path.join(os.tmpdir(), '..', 'escape.txt'))).toBe(false);
    const out = await tool('write_file').run({ path: 'work/out.txt', content: 'hi' }, ctx);
    expect(out).toContain('已写入');
    expect(fs.readFileSync(path.join(dir, 'work', 'out.txt'), 'utf8')).toBe('hi');
  });

  it('读文件：只能读到工作区里的，外面的当"不存在"', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'inside');
    const ctx = { sandbox: dir };
    expect(await tool('read_file').run({ path: 'a.txt' }, ctx)).toContain('inside');
    await expect(tool('read_file').run({ path: '/etc/passwd' }, ctx)).rejects.toThrow(/不存在/);
    await expect(tool('read_file').run({ path: '../../etc/passwd' }, ctx)).rejects.toThrow(/不存在/);
  });

  it('run_bash：工作目录在沙盒里，带根路径的命令被拒', async () => {
    const dir = tmp();
    const ctx = { sandbox: dir };
    const out = await tool('run_bash').run({ command: 'echo sandbox-ok' }, ctx);
    expect(out).toContain('sandbox-ok');
    // cwd 确实是那个空沙盒（只多一个给命令用的 .tmp），没在仓库里跑
    expect(fs.readdirSync(dir).filter((n) => !n.startsWith('.'))).toEqual([]);
    await expect(tool('run_bash').run({ command: 'cat /etc/passwd' }, ctx)).rejects.toThrow(/相对路径/);
  });

  it('符号链接指到外面：读不到、也写不进去（真实路径校验）', async () => {
    if (process.platform === 'win32') return; // Windows 建符号链接要特权，跳过
    const dir = tmp();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
    fs.symlinkSync(outside, path.join(dir, 'link'));
    expect(isReallyInsideSandbox(path.join(dir, 'link'), dir)).toBe(false);
    const ctx = { sandbox: dir };
    await expect(tool('read_file').run({ path: 'link/secret.txt' }, ctx)).rejects.toThrow(/不在工作区/);
    await expect(tool('write_file').run({ path: 'link/new.txt', content: 'x' }, ctx)).rejects.toThrow(/不在工作区/);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
  });

  it('跑命令的环境变量是清洗过的：密钥不带进去，HOME/TMPDIR 指向沙盒', () => {
    const dir = tmp();
    const env = sandboxEnv(dir);
    expect(env.HOME).toBe(path.resolve(dir));
    expect(env.TMPDIR.startsWith(path.resolve(dir))).toBe(true);
    expect(env.BOT_TOKEN).toBeUndefined();
    expect(env.MIMO_API_KEY).toBeUndefined();
    expect(env.PATH).toBeTruthy();
  });

  it('所有者（没有 sandbox 字段）仍然不受限制', async () => {
    const out = await tool('read_file').run({ path: 'package.json' }, {});
    expect(out).toContain('"name"');
  });
});

describe('内核笼子的接线', () => {
  it('jailCommand：命令塞进 unshare + 固定入口脚本，环境只带必要变量', () => {
    const j = jailCommand('echo hi', '/tmp/whatever');
    expect(j.file).toBeTruthy();
    expect(j.args.join(' ')).toContain('--mount');
    expect(j.args.join(' ')).toContain('--pid');
    expect(j.args[j.args.length - 1]).toBe(JAIL_ENTRY);
    // 命令原文走环境变量，不经 shell 拼参数（避免二次注入）
    expect(j.env.XA_CMD).toBe('echo hi');
    expect(j.env.JAIL_WORK).toBe(path.resolve('/tmp/whatever'));
    expect(j.env.BOT_TOKEN).toBeUndefined();
  });

  it('入口脚本语法正确（改模板别把 shell 写坏）', () => {
    jailStatus(os.tmpdir()); // 触发一次生成
    if (process.platform === 'win32') return;
    const r = spawnSync('sh', ['-n', JAIL_ENTRY], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('jailStatus 一定给出明确档位与原因（装不上要说为什么）', () => {
    const s = jailStatus(os.tmpdir());
    expect(['jail', 'fence']).toContain(s.mode);
    expect(typeof s.ok).toBe('boolean');
    if (!s.ok) expect(String(s.reason).length).toBeGreaterThan(0);
  });
});

// sandbox.js + 沙盒化工具的边界测试：普通用户只能待在 data/sandbox 里
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isInsideSandbox, resolveInSandbox, usageBytes, assertQuota, assertSandboxCommand,
} from '../src/sandbox.js';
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
    expect(fs.readdirSync(dir)).toEqual([]); // cwd 确实是空沙盒，没在仓库里跑
    await expect(tool('run_bash').run({ command: 'cat /etc/passwd' }, ctx)).rejects.toThrow(/相对路径/);
  });

  it('所有者（没有 sandbox 字段）仍然不受限制', async () => {
    const out = await tool('read_file').run({ path: 'package.json' }, {});
    expect(out).toContain('"name"');
  });
});

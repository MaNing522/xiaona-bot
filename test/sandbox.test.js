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

  it('相对路径按沙盒解析；.. / 绝对路径 / ~ 都被拒绝', () => {
    const dir = tmp();
    expect(resolveInSandbox('out/a.txt', dir)).toBe(path.join(dir, 'out', 'a.txt'));
    expect(() => resolveInSandbox('../逃出去.txt', dir)).toThrow(/沙盒/);
    expect(() => resolveInSandbox('/etc/passwd', dir)).toThrow(/沙盒/);
    expect(() => resolveInSandbox('~/x', dir)).toThrow(/沙盒/);
  });

  it('配额：超过上限就拒绝，没超就放行', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(1024));
    expect(usageBytes(dir)).toBe(1024);
    expect(() => assertQuota(0, { dir, maxBytes: 2048 })).not.toThrow();
    expect(() => assertQuota(4096, { dir, maxBytes: 2048 })).toThrow(/装不下/);
  });

  it('命令检查：沙盒内的正常命令放行，出界/危险命令拒绝', () => {
    const dir = tmp();
    for (const ok of ['echo hi', 'mkdir -p a && echo x > a/b.txt', 'node -v', 'ls -la']) {
      expect(() => assertSandboxCommand(ok, dir)).not.toThrow();
    }
    expect(() => assertSandboxCommand('cat /etc/passwd', dir)).toThrow(/沙盒/);
    expect(() => assertSandboxCommand('cd .. && ls', dir)).toThrow(/沙盒/);
    expect(() => assertSandboxCommand('ls ~', dir)).toThrow(/沙盒/);
    expect(() => assertSandboxCommand('echo $HOME', dir)).toThrow(/沙盒/);
    expect(() => assertSandboxCommand('sudo ls', dir)).toThrow(/危险/);
    expect(() => assertSandboxCommand('rm -rf /', dir)).toThrow(/危险/);
    expect(() => assertSandboxCommand('git push origin main', dir)).toThrow(/不能在这里跑/);
  });
});

describe('普通用户用的工具被关进沙盒', () => {
  const tool = (name) => AGENT_TOOLS.find((t) => t.function.name === name);

  it('写文件：沙盒内能写，墙外被拒绝', async () => {
    const dir = tmp();
    const ctx = { sandbox: dir };
    await expect(tool('write_file').run({ path: '../escape.txt', content: 'x' }, ctx)).rejects.toThrow(/沙盒/);
    await expect(tool('write_file').run({ path: '/tmp/escape.txt', content: 'x' }, ctx)).rejects.toThrow(/沙盒/);
    const out = await tool('write_file').run({ path: 'work/out.txt', content: 'hi' }, ctx);
    expect(out).toContain('已写入');
    expect(fs.readFileSync(path.join(dir, 'work', 'out.txt'), 'utf8')).toBe('hi');
  });

  it('读文件：只能读沙盒里的', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'inside');
    const ctx = { sandbox: dir };
    expect(await tool('read_file').run({ path: 'a.txt' }, ctx)).toContain('inside');
    await expect(tool('read_file').run({ path: '../../etc/passwd' }, ctx)).rejects.toThrow(/沙盒/);
  });

  it('run_bash：工作目录在沙盒里，出界命令直接被拒', async () => {
    const dir = tmp();
    const ctx = { sandbox: dir };
    const out = await tool('run_bash').run({ command: 'echo sandbox-ok' }, ctx);
    expect(out).toContain('sandbox-ok');
    expect(fs.readdirSync(dir)).toEqual([]); // cwd 确实是空沙盒，没在仓库里跑
    await expect(tool('run_bash').run({ command: 'cat /etc/passwd' }, ctx)).rejects.toThrow(/沙盒/);
  });

  it('所有者（没有 sandbox 字段）仍然不受限制', async () => {
    const out = await tool('read_file').run({ path: 'package.json' }, {});
    expect(out).toContain('"name"');
  });
});

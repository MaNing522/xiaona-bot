// chatSettings：进出群提醒的会话级覆盖（开关 + 文案），留空回退全局。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initChatSettings, set, getEffective } from '../src/chatSettings.js';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-'));
  initChatSettings(dir);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('进出群提醒（会话级覆盖）', () => {
  it('没覆盖时用全局默认（开启、文案带占位符）', () => {
    const e = getEffective('g:123456789');
    expect(e.notice.enabled).toBe(true);
    expect(e.notice.joinText).toContain('欢迎');
    expect(e.notice.leaveText).toContain('{name}');
  });

  it('可单独关开关 / 改文案；再置空则回退全局', () => {
    set('g:123456789', { notice: { enabled: false, joinText: '来了来了！' } });
    let e = getEffective('g:123456789');
    expect(e.notice.enabled).toBe(false);
    expect(e.notice.joinText).toBe('来了来了！');
    expect(e.notice.leaveText).toContain('{name}');   // 未覆盖 → 仍用全局

    set('g:123456789', { notice: { enabled: null, joinText: '' } });
    e = getEffective('g:123456789');
    expect(e.notice.enabled).toBe(true);
    expect(e.notice.joinText).toContain('欢迎');
  });
});

describe('补充提示词（会话级覆盖）', () => {
  it('只对设置的会话生效，其他会话仍用全局', () => {
    set('g:123456789', { extraPrompt: '每句结尾加一句喵' });
    expect(getEffective('g:123456789').extraPrompt).toBe('每句结尾加一句喵');
    expect(getEffective('p:987654321').extraPrompt).toBe('');
  });

  it('保存时会去掉首尾空白，置空后回退全局', () => {
    set('g:123456789', { extraPrompt: '  临时设定  ' });
    expect(getEffective('g:123456789').extraPrompt).toBe('临时设定');
    set('g:123456789', { extraPrompt: '' });
    expect(getEffective('g:123456789').extraPrompt).toBe('');
  });
});

describe('贴吧模式（会话级开关）', () => {
  it('默认关闭，且可按会话单独开启/关闭', () => {
    expect(getEffective('g:123456789').tieba).toBe(false);
    set('g:123456789', { tieba: true });
    expect(getEffective('g:123456789').tieba).toBe(true);
    expect(getEffective('p:987654321').tieba).toBe(false);   // 不同会话互不影响
    set('g:123456789', { tieba: false });
    expect(getEffective('g:123456789').tieba).toBe(false);
  });

  it('记录反击目标 QQ，可清空', () => {
    set('g:123456789', { tieba: true, tiebaTarget: '10001' });
    const e = getEffective('g:123456789');
    expect(e.tieba).toBe(true);
    expect(e.tiebaTarget).toBe('10001');
    set('g:123456789', { tieba: false, tiebaTarget: '' });
    expect(getEffective('g:123456789').tiebaTarget).toBe('');
    expect(getEffective('g:123456789').tieba).toBe(false);
  });

  it('置空回退默认（关闭）', () => {
    set('g:123456789', { tieba: true });
    set('g:123456789', { tieba: null });
    expect(getEffective('g:123456789').tieba).toBe(false);
  });
});

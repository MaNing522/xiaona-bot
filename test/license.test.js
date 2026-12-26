import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { generate, activate, verify, deactivate, revoke, list, stats, _resetCache, normalize } from '../src/licenseStore.js';

let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaona-lic-'));
  file = path.join(dir, 'licenses.json');
  process.env.LICENSE_FILE = file;
  delete process.env.LICENSE_APP_KEY;
  _resetCache();
});
afterEach(() => {
  delete process.env.LICENSE_FILE;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('licenseStore 卡密语义（使用次数制）', () => {
  it('归一化去掉空格/连字符并转大写', () => {
    expect(normalize(' ab-cd ef ')).toBe('ABCDEF');
  });

  it('生成 1 次卡密：activate 不扣次数，verify 扣 1 次，用完拒绝', () => {
    const [code] = generate(1, 1);
    expect(activate(code, 'dev1').valid).toBe(true);
    const v = verify(code, 'dev1');
    expect(v).toMatchObject({ valid: true, status: 0, remaining: 0, total: 1 });
    const v2 = verify(code, 'dev1');
    expect(v2).toMatchObject({ valid: false, message: '使用次数已用完', remaining: 0, total: 1 });
  });

  it('不限次数（-1）永不扣完', () => {
    const [code] = generate(-1, 1);
    for (let i = 0; i < 5; i++) expect(verify(code, 'd').valid).toBe(true);
    const r = verify(code, 'd');
    expect(r.remaining).toBe(-1);
    expect(r.total).toBe(-1);
  });

  it('吊销后立即失效', () => {
    const [code] = generate(3, 1);
    expect(revoke(code)).toBe(true);
    const r = verify(code, 'd');
    expect(r).toMatchObject({ valid: false, status: 2, message: '卡密已被吊销' });
  });

  it('不存在的卡密返回 status=-1', () => {
    expect(verify('AAAA-BBBB-CCCC-DDDD', 'd')).toMatchObject({ valid: false, status: -1, message: '卡密不存在' });
  });

  it('deactivate 只解绑设备不扣次数', () => {
    const [code] = generate(2, 1);
    expect(activate(code, 'dev1').remaining).toBe(2);
    expect(deactivate(code, 'dev1').remaining).toBe(2);
    expect(list()[0].devices).toBe('');
  });

  it('统计与列表', () => {
    generate(1, 2);
    expect(stats()).toMatchObject({ size: 2, ok: 2, exhausted: 0, revoked: 0 });
  });
});

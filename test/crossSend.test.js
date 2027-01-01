// 跨会话带话的解析与限流单测（纯函数，不碰网络）。
import { describe, it, expect } from 'vitest';
import {
  parseCrossTarget, allowCrossSend, CROSS_WINDOW_MS, CROSS_MAX_PER_WINDOW,
} from '../src/crossSend.js';

describe('跨会话带话', () => {
  it('解析收件人：私聊写号码，群聊写「群+群号」', () => {
    expect(parseCrossTarget('123456789')).toEqual({ kind: 'private', id: '123456789' });
    expect(parseCrossTarget(' 12345 ')).toEqual({ kind: 'private', id: '12345' });
    for (const t of ['群123456789', '群号123456789', 'g:123456789', 'group 123456789', 'G：123456789']) {
      expect(parseCrossTarget(t)).toEqual({ kind: 'group', id: '123456789' });
    }
    expect(parseCrossTarget('@123456789')).toEqual({ kind: 'private', id: '123456789' });
  });

  it('认不出或为空时给出可读的错误', () => {
    expect(parseCrossTarget('').error).toMatch(/没有指定收件人/);
    expect(parseCrossTarget('   ').error).toMatch(/没有指定收件人/);
    expect(parseCrossTarget('小明').error).toMatch(/认不出收件人/);
    expect(parseCrossTarget('群abc').error).toMatch(/认不出收件人/);
    expect(parseCrossTarget('1234').error).toMatch(/认不出收件人/); // 位数不够
  });

  it('同一会话限流：窗口内最多几条，过期后恢复', () => {
    const store = new Map();
    const t0 = 1_000_000;
    for (let i = 0; i < CROSS_MAX_PER_WINDOW; i++) {
      expect(allowCrossSend(store, 'g:1', t0 + i * 1000)).toEqual({ ok: true });
    }
    const blocked = allowCrossSend(store, 'g:1', t0 + CROSS_MAX_PER_WINDOW * 1000);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(CROSS_WINDOW_MS);
    // 别的会话不受影响
    expect(allowCrossSend(store, 'p:2', t0 + 2000)).toEqual({ ok: true });
    // 窗口过去后恢复
    expect(allowCrossSend(store, 'g:1', t0 + CROSS_WINDOW_MS + 1)).toEqual({ ok: true });
  });
});

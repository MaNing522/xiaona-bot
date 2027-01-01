// 网址截图的地址校验单测（不启动浏览器、不联网）。
import { describe, it, expect } from 'vitest';
import { assertPublicUrl } from '../src/screenshot.js';

describe('capture_url 的地址校验（防 SSRF）', () => {
  it('公开的 http(s) 网址放行', async () => {
    // 用公网 IP 字面量，避免单测联网（IP 字面量不会触发 DNS 查询）
    expect(await assertPublicUrl('http://93.184.216.34/x')).toContain('93.184.216.34');
    expect(await assertPublicUrl('https://93.184.216.34/a?b=1')).toContain('https://');
  });

  it('本机 / 内网地址一律拒绝', async () => {
    for (const u of [
      'http://localhost:3000/',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://192.168.1.1/',
      'http://172.16.0.1/',
      'http://169.254.1.1/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://router.local/',
    ]) {
      await expect(assertPublicUrl(u)).rejects.toThrow(/内网|本机/);
    }
  });

  it('协议与写法不对时给出人话', async () => {
    await expect(assertPublicUrl('ftp://example.com/a')).rejects.toThrow(/http/);
    await expect(assertPublicUrl('example.com')).rejects.toThrow(/网址/);
    await expect(assertPublicUrl('')).rejects.toThrow(/网址/);
  });
});

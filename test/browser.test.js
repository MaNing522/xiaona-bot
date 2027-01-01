// 网页浏览的纯函数单测（不启动浏览器）。
import { describe, it, expect } from 'vitest';
import { formatPage, browserHint } from '../src/browser.js';

describe('网页浏览结果整理', () => {
  it('标题 / 地址 / 正文 / 带编号的链接都交给模型', () => {
    const s = formatPage({
      title: '示例页',
      url: 'https://example.com/a',
      text: '第一段\n\n\n第二段',
      links: [{ i: 1, text: '关于我们', href: 'https://example.com/about' }, { i: 2, text: '登录' }],
    });
    expect(s).toContain('标题：示例页');
    expect(s).toContain('地址：https://example.com/a');
    expect(s).toContain('第一段\n\n第二段'); // 多余空行被压缩
    expect(s).toContain('[1] 关于我们');
    expect(s).toContain('[2] 登录');
    expect(s).toContain('page_action');
  });

  it('正文过长会截断并提示可以滚动；没有文字/没有链接时也给明确说明', () => {
    const long = formatPage({ title: 't', url: 'u', text: 'a'.repeat(50), links: [] }, { maxText: 10 });
    expect(long).toContain('正文过长已截断');
    expect(long).toContain('没有识别到');

    const empty = formatPage({ title: '', url: 'https://example.com', text: '', links: [] });
    expect(empty).toContain('标题：(无)');
    expect(empty).toContain('页面没有可读文字');
  });

  it('没装浏览器时给的是能照做的提示，而不是抛错', () => {
    expect(browserHint()).toMatch(/浏览器|Chrome|Chromium|Edge/);
  });
});

// 上下文压缩的单测：拆消息、拼摘要、摘要失败兜底（不联网）。
import { describe, it, expect } from 'vitest';
import {
  messageText, totalChars, planCompress, buildSummaryPrompt, applySummary, compressMessages,
  SUMMARY_MAX_CHARS,
} from '../src/contextCompress.js';

const user = (t) => ({ role: 'user', content: t });
const ai = (t) => ({ role: 'assistant', content: t });

describe('上下文压缩', () => {
  it('取纯文本：字符串与多段数组都认', () => {
    expect(messageText(user('你好'))).toBe('你好');
    expect(messageText({ role: 'user', content: [{ type: 'text', text: '图' }, { type: 'text', text: '片' }] })).toBe('图片');
    expect(messageText(null)).toBe('');
    expect(totalChars([user('12345'), ai('678')])).toBe(8);
  });

  it('没到阈值 / 关闭 / 全是最近消息时不压', () => {
    const msgs = [{ role: 'system', content: '人设' }, user('短'), ai('也短')];
    expect(planCompress(msgs, { limitChars: 1000, keepRecent: 5 })).toBeNull();
    expect(planCompress(msgs, { limitChars: 0, keepRecent: 5 })).toBeNull(); // 0 = 关闭
    expect(planCompress(msgs, { limitChars: 1, keepRecent: 10 })).toBeNull(); // 没有可压的
  });

  it('超过阈值：system 原样留着，较早的进 older，最近 keepRecent 条保留原文', () => {
    const msgs = [{ role: 'system', content: '人设' }];
    for (let i = 0; i < 10; i++) msgs.push(user(`第${i}句` + '啊'.repeat(100)));
    const plan = planCompress(msgs, { limitChars: 300, keepRecent: 3 });
    expect(plan.older).toHaveLength(7);
    expect(plan.recent).toHaveLength(3);
    expect(plan.recent[2].content.startsWith('第9句')).toBe(true);
    expect(plan.system).toHaveLength(1);
  });

  it('不会把 assistant 的工具调用和 tool 结果拆到两边', () => {
    const msgs = [
      { role: 'system', content: '人设' },
      user('你查一下' + '啊'.repeat(200)),
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'mc_status', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '在线 1 人' },
      user('哦'),
    ];
    const plan = planCompress(msgs, { limitChars: 100, keepRecent: 2 });
    // recent 从"哦"之前的那条开始就被往前推到 assistant 之后，tool 不会落单
    const first = plan.recent[0];
    expect(first.role).not.toBe('tool');
    // 工具调用与其结果要么都在 older，要么都在 recent
    const roles = [...plan.older, ...plan.recent].map((m) => m.role);
    const aIdx = roles.indexOf('assistant');
    if (aIdx >= 0) expect(roles[aIdx + 1]).toBe('tool');
  });

  it('摘要请求只要要点，带时间/约定不能丢的提示', () => {
    const p = buildSummaryPrompt([user('我叫小明'), ai('记住啦')]);
    expect(p).toContain('对方：我叫小明');
    expect(p).toContain('自己：记住啦');
    expect(p).toContain(`不超过 ${SUMMARY_MAX_CHARS} 字`);
  });

  it('摘要拼回 system；摘要为空（或失败）时退化成「已省略」', () => {
    const plan = { system: [{ role: 'system', content: '人设' }], older: [user('a')], recent: [user('b')] };
    const withSummary = applySummary(plan, '要点：他叫小明');
    expect(withSummary[0].role).toBe('system');
    expect(withSummary[0].content).toContain('人设');
    expect(withSummary[0].content).toContain('【更早对话摘要】');
    expect(withSummary[0].content).toContain('要点：他叫小明');
    expect(withSummary).toHaveLength(2);

    const noSummary = applySummary(plan, '');
    expect(noSummary[0].content).toContain('已省略');
    // 没有 system 时自己补一条，别把摘要丢了
    const noSys = applySummary({ system: [], older: [user('a')], recent: [user('b')] }, '要点');
    expect(noSys[0].role).toBe('system');
  });

  it('compressMessages：超阈值才压，摘要失败不拖垮整轮，取消则抛出', async () => {
    const short = [user('在吗')];
    expect((await compressMessages({ messages: short, limitChars: 1000 })).compressed).toBe(false);

    const msgs = [{ role: 'system', content: '人设' }];
    for (let i = 0; i < 8; i++) msgs.push(user(`第${i}句` + '啊'.repeat(100)));
    const r = await compressMessages({
      messages: msgs,
      limitChars: 300,
      keepRecent: 3,
      summarize: async () => '他前面说过几句话',
    });
    expect(r.compressed).toBe(true);
    expect(r.summaryChars).toBeGreaterThan(0);
    expect(totalChars(r.messages)).toBeLessThan(totalChars(msgs));
    expect(r.messages[0].content).toContain('他前面说过几句话');

    const boom = await compressMessages({ messages: msgs, limitChars: 300, keepRecent: 2, summarize: async () => { throw new Error('接口挂了'); } });
    expect(boom.compressed).toBe(true);
    expect(boom.messages[0].content).toContain('已省略');

    const abortErr = new Error('本轮已取消');
    abortErr.name = 'AbortError';
    await expect(compressMessages({ messages: msgs, limitChars: 300, keepRecent: 2, summarize: async () => { throw abortErr; } }))
      .rejects.toThrow(/取消/);
  });
});

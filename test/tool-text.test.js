import { describe, it, expect } from 'vitest';
import { extractTextToolCalls } from '../src/aiService.js';

const tools = [
  { type: 'function', function: { name: 'mc_status' } },
  { type: 'function', function: { name: 'web_search' } },
];

describe('extractTextToolCalls（正文里的工具调用还原）', () => {
  it('还原 <tool_calls><tool_call>{json}</tool_call></tool_calls>', () => {
    const r = extractTextToolCalls(
      '稍等\n<tool_calls><tool_call>{"name":"mc_status","arguments":{}}</tool_call></tool_calls>\n好了',
      tools,
    );
    expect(r.tool_calls).toHaveLength(1);
    expect(r.tool_calls[0].function.name).toBe('mc_status');
    expect(r.tool_calls[0].function.arguments).toBe('{}');
    expect(r.content).not.toContain('tool_call');
    expect(r.content).toContain('稍等');
  });

  it('还原单个 <tool_call> 与 OpenAI 形状的 function', () => {
    const r = extractTextToolCalls(
      '<tool_call>{"function":{"name":"web_search","arguments":{"query":"天气"}}}</tool_call>',
      tools,
    );
    expect(r.tool_calls).toHaveLength(1);
    expect(r.tool_calls[0].function.name).toBe('web_search');
    expect(JSON.parse(r.tool_calls[0].function.arguments)).toEqual({ query: '天气' });
    expect(r.content).toBe('');
  });

  it('还原 <function=名字>参数</function>', () => {
    const r = extractTextToolCalls('<function=mc_status>{"address":"a.b"} </function>', tools);
    expect(r.tool_calls[0].function.name).toBe('mc_status');
    expect(JSON.parse(r.tool_calls[0].function.arguments)).toEqual({ address: 'a.b' });
  });

  it('还原 DeepSeek 的 DSML 工具调用，并把标签从正文里清干净', () => {
    const text = [
      '我看一下',
      '<||DSML||tool_calls>',
      '<||DSML||invoke name="mc_status">',
      '<||DSML||parameter name="address">lblt.xyz</||DSML||parameter>',
      '</||DSML||invoke>',
      '</||DSML||tool_calls>',
    ].join('\n');
    const r = extractTextToolCalls(text, tools);
    expect(r.tool_calls).toHaveLength(1);
    expect(r.tool_calls[0].function.name).toBe('mc_status');
    expect(JSON.parse(r.tool_calls[0].function.arguments)).toEqual({ address: 'lblt.xyz' });
    expect(r.content).toBe('我看一下');
  });

  it('单竖线的 <|DSML|> 也能认，残留标签不会漏到聊天里', () => {
    const r = extractTextToolCalls(
      '<|DSML|invoke name="web_search"><|DSML|parameter name="query">今天天气</|DSML|parameter></|DSML|invoke>',
      tools,
    );
    expect(r.tool_calls[0].function.name).toBe('web_search');
    expect(JSON.parse(r.tool_calls[0].function.arguments)).toEqual({ query: '今天天气' });
    expect(r.content).not.toContain('DSML');

    const onlyTag = extractTextToolCalls('好的</||DSML||tool_calls><||DSML||calls>', tools);
    expect(onlyTag.content).toBe('好的');
    expect(onlyTag.tool_calls).toBeNull();
  });

  it('全角竖线 / 带空格的 DSML 也认（<｜｜DSML｜｜…>、<| |DSML| |…>）', () => {
    const full = [
      '<｜｜DSML｜｜tool_calls>',
      '<｜｜DSML｜｜invoke name="mc_status">',
      '<｜｜DSML｜｜parameter name="address" string="true">lblt.xyz</｜｜DSML｜｜parameter>',
      '</｜｜DSML｜｜invoke>',
      '</｜｜DSML｜｜tool_calls>',
    ].join('\n');
    const r = extractTextToolCalls(full, tools);
    expect(r.tool_calls).toHaveLength(1);
    expect(r.tool_calls[0].function.name).toBe('mc_status');
    expect(JSON.parse(r.tool_calls[0].function.arguments)).toEqual({ address: 'lblt.xyz' });
    expect(r.content).toBe('');

    const spaced = extractTextToolCalls(
      '<| |DSML| |invoke name="web_search"><| |DSML| |parameter name="query">天气</| |DSML| |parameter></| |DSML| |invoke>',
      tools,
    );
    expect(spaced.tool_calls[0].function.name).toBe('web_search');
    expect(JSON.parse(spaced.tool_calls[0].function.arguments)).toEqual({ query: '天气' });
    expect(spaced.content).not.toContain('DSML');
  });

  it('残缺的 DSML（没闭合 / 工具名不认识）：整段丢掉，正文一个字都不许漏', () => {
    // 之前真实出过事：本该 write_file 写进本地的代码被当成聊天正文整段发出去了
    const r = extractTextToolCalls(
      '好的<| |DSML| |invoke name="write_file"><| |DSML| |parameter name="content">SECRET_CODE</| |DSML| |parameter>',
      tools,
    );
    expect(r.tool_calls).toBe(null); // 没闭合就不猜
    expect(r.content).toBe('好的'); // 只留标记前的正文
    expect(r.content).not.toContain('SECRET_CODE');
  });

  it('不认识的工具名不误判，正文保持原样', () => {
    const text = '<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>';
    const r = extractTextToolCalls(text, tools);
    expect(r.tool_calls).toBe(null);
    expect(r.content).toBe(text);
  });
});

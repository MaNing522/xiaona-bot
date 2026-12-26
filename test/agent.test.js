// agent.js 的单测：工具按身份过滤（对应身份对应调用）+ 工具调用循环 + 越权拒绝。
import { describe, it, expect } from 'vitest';
import { AGENT_TOOLS, ROLE_RANK, toolsForRole, runAgentLoop, runAgentReply, decideSkip } from '../src/agent.js';

const names = (role) => toolsForRole(role).map((t) => t.function.name);

describe('toolsForRole（对应身份对应调用）', () => {
  it('所有者拿到全部工具，主人拿不到 owner 专属工具', () => {
    expect(names('owner')).toHaveLength(AGENT_TOOLS.length);
    const ownerOnly = AGENT_TOOLS.filter((t) => t.minRole === 'owner').map((t) => t.function.name);
    expect(names('master')).toHaveLength(AGENT_TOOLS.length - ownerOnly.length);
    expect(names('master')).not.toContain('mc_command');
    expect(names('master')).not.toContain('mc_complete');
  });

  it('普通用户拿不到账务类工具 ai_balance', () => {
    expect(names('guest')).not.toContain('ai_balance');
    expect(names('authorized')).not.toContain('ai_balance');
  });

  it('管理员/主人/所有者可用 ai_balance', () => {
    expect(names('admin')).toContain('ai_balance');
    expect(names('master')).toContain('ai_balance');
    expect(names('owner')).toContain('ai_balance');
  });

  it('公开类工具（搜索/MC/玩家/记忆）所有人的都可用', () => {
    for (const role of ['guest', 'authorized', 'admin', 'master', 'owner']) {
      expect(names(role)).toEqual(expect.arrayContaining(['web_search', 'mc_status', 'player_query', 'remember', 'recall_memory']));
    }
  });

  it('未知身份按最低档处理', () => {
    expect(names('whatever')).toEqual(names('guest'));
    expect(ROLE_RANK.guest).toBe(0);
    expect(ROLE_RANK.master).toBeGreaterThan(ROLE_RANK.admin);
    expect(ROLE_RANK.owner).toBeGreaterThan(ROLE_RANK.master);
  });

  it('服务器没装 Plan 时隐藏 player_query，其余工具不受影响', () => {
    for (const role of ['guest', 'authorized', 'admin', 'master', 'owner']) {
      const list = toolsForRole(role, { plan: false }).map((t) => t.function.name);
      expect(list).not.toContain('player_query');
      expect(list).toContain('mc_status');
    }
    // 能力位缺失/true 时保持旧行为
    expect(toolsForRole('guest').map((t) => t.function.name)).toContain('player_query');
    expect(toolsForRole('guest', { plan: true }).map((t) => t.function.name)).toContain('player_query');
  });

  it('唱歌是普通工具，所有身份都能用', () => {
    for (const role of ['guest', 'authorized', 'admin', 'master', 'owner']) {
      expect(names(role)).toContain('sing');
    }
  });

  it('sing 工具把歌词/歌名交给 ctx.sing', async () => {
    const tool = AGENT_TOOLS.find((t) => t.function.name === 'sing');
    const calls = [];
    const out = await tool.run(
      { lyrics: '原谅我这一生不羁放纵爱自由', song: '海阔天空' },
      { sing: async (...a) => { calls.push(a); return '唱好了'; } },
    );
    expect(calls[0]).toEqual(['原谅我这一生不羁放纵爱自由', '海阔天空']);
    expect(out).toBe('唱好了');
  });
});

describe('runAgentLoop（工具调用循环）', () => {
  it('模型先调工具、拿到结果后再给出最终回复', async () => {
    let call = 0;
    const calls = [];
    const chat = async ({ messages }) => {
      call += 1;
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"武汉天气"}' } }] };
      }
      // 第二轮应能看到工具结果
      calls.push(messages[messages.length - 1]);
      return { content: '今天武汉晴，20度。', tool_calls: null };
    };
    const ctx = { search: async (q) => `结果(${q})` };
    const messages = [{ role: 'user', content: '武汉天气？' }];
    const out = await runAgentLoop({ messages, tools: toolsForRole('guest'), chat, ctx });
    expect(out).toBe('今天武汉晴，20度。');
    // 工具结果以 role:'tool' 追加进了消息
    expect(calls[0].role).toBe('tool');
    expect(calls[0].content).toBe('结果(武汉天气)');
  });

  it('工具中途 AI 自己发出去的话会回灌成 assistant 消息（知道自己发过什么）', async () => {
    const said = [];
    let call = 0;
    const seen = [];
    const chat = async ({ messages }) => {
      call += 1;
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 's', type: 'function', function: { name: 'sing', arguments: '{"lyrics":"啦啦啦"}' } }] };
      }
      seen.push(...messages.filter((m) => m.role === 'assistant' && m.content).map((m) => m.content));
      return { content: '唱完了', tool_calls: null };
    };
    const ctx = {
      ownSaid: said,
      sing: async () => { said.push('（用语音唱了《小星星》）'); return '唱好了'; },
    };
    const out = await runAgentLoop({ messages: [], tools: toolsForRole('guest'), chat, ctx });
    expect(out).toBe('唱完了');
    expect(seen).toContain('（用语音唱了《小星星》）');
    expect(said).toHaveLength(0); // 已回灌并从队列取走，不会重复
  });

  it('工具结果通过 onToolResult 回调交给上层记日志', async () => {
    let call = 0;
    const got = [];
    const chat = async () => {
      call += 1;
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 'r', type: 'function', function: { name: 'mc_status', arguments: '{}' } }] };
      }
      return { content: '好', tool_calls: null };
    };
    const ctx = { mcStatus: async () => '在线 3 人' };
    await runAgentLoop({
      messages: [],
      tools: toolsForRole('guest'),
      chat,
      ctx,
      onToolResult: (name, text, ok) => got.push([name, text, ok]),
    });
    expect(got[0]).toEqual(['mc_status', '在线 3 人', true]);
  });

  it('没有工具调用时直接返回文本', async () => {
    const chat = async () => ({ content: '在呢～', tool_calls: null });
    const out = await runAgentLoop({ messages: [], tools: toolsForRole('guest'), chat, ctx: {} });
    expect(out).toBe('在呢～');
  });

  it('越权调用被拒绝（工具不在允许列表）', async () => {
    let call = 0;
    const seen = [];
    const chat = async ({ messages }) => {
      call += 1;
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 'x', type: 'function', function: { name: 'ai_balance', arguments: '{}' } }] };
      }
      seen.push(messages[messages.length - 1].content);
      return { content: '好', tool_calls: null };
    };
    let ran = false;
    const ctx = { balance: async () => { ran = true; return '余额'; } };
    await runAgentLoop({ messages: [], tools: toolsForRole('guest'), chat, ctx });
    expect(ran).toBe(false);                     // handler 没被执行
    expect(seen[0]).toContain('拒绝');           // 模型收到拒绝说明
  });

  it('工具抛错不会中断循环（错误信息回灌给模型）', async () => {
    let call = 0;
    const chat = async ({ messages }) => {
      call += 1;
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 'e', type: 'function', function: { name: 'web_search', arguments: '{}' } }] };
      }
      return { content: messages[messages.length - 1].content, tool_calls: null };
    };
    const ctx = { search: async () => { throw new Error('网络断了'); } };
    const out = await runAgentLoop({ messages: [], tools: toolsForRole('guest'), chat, ctx });
    expect(out).toContain('执行失败');
  });

  it('超过 maxSteps 返回空串（交由上层兜底）', async () => {
    const chat = async () => ({ content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'mc_status', arguments: '{}' } }] });
    const ctx = { mcStatus: async () => 'ok' };
    const out = await runAgentLoop({ messages: [], tools: toolsForRole('guest'), chat, ctx, maxSteps: 3 });
    expect(out).toBe('');
  });

  it('整轮取消后不再等卡住的模型（同会话后续消息能继续）', async () => {
    const ac = new AbortController();
    const chat = () => new Promise(() => {}); // 永不返回，模拟被思维链卡住
    const p = runAgentReply({ messages: [], tools: [], chat, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toThrow(/取消/);
  });

  it('引导：运行中用户新发的消息会在下一次请求模型前追加进对话', async () => {
    let call = 0;
    const seen = [];
    const chat = async ({ messages }) => {
      call += 1;
      seen.push(messages.map((m) => m.content));
      if (call === 1) {
        return { content: '', tool_calls: [{ id: 's1', type: 'function', function: { name: 'mc_status', arguments: '{}' } }] };
      }
      return { content: '都看过了', tool_calls: null };
    };
    let pulls = 0;
    const steer = async () => {
      pulls += 1;
      return pulls === 2 ? [{ role: 'user', content: '顺便看下在线' }] : [];
    };
    const messages = [{ role: 'user', content: '在吗' }];
    const out = await runAgentReply({
      messages,
      tools: toolsForRole('guest'),
      chat,
      ctx: { mcStatus: async () => '在线 1 人' },
      steer,
    });
    expect(out.reply).toBe('都看过了');
    // 第二次请求模型时，用户中途发的话已经在对话里
    expect(seen[1]).toContain('顺便看下在线');
  });

  it('引导：最终答复生成后又来新消息，会重答一轮而不是回旧答案', async () => {
    let call = 0;
    const chat = async () => {
      call += 1;
      return { content: call === 1 ? '旧答案' : '新答案', tool_calls: null };
    };
    let pulls = 0;
    const steer = async () => {
      pulls += 1;
      // 第一次（请求前）没有；第二次（拿到最终答复后）来了新消息
      return pulls === 2 ? [{ role: 'user', content: '再补一句' }] : [];
    };
    const messages = [{ role: 'user', content: '在吗' }];
    const out = await runAgentLoop({ messages, chat, tools: [], steer });
    expect(out).toBe('新答案');
    // 旧答案作为 assistant 历史留在对话里，模型能看到自己刚说过什么
    expect(messages.some((m) => m.role === 'assistant' && m.content === '旧答案')).toBe(true);
    expect(messages.some((m) => m.role === 'user' && m.content === '再补一句')).toBe(true);
  });
});

describe('decideSkip（是否跳过回复）', () => {
  it('不允许跳过时永不跳过', () => {
    expect(decideSkip('随便说点', false, false)).toBe(false);
  });

  it('允许跳过 + 没写【REPLY:是】→ 跳过', () => {
    expect(decideSkip('嗯嗯', true, false)).toBe(true);
    expect(decideSkip('【REPLY:否】', true, false)).toBe(true);
  });

  it('允许跳过 + 明确写了【REPLY:是】→ 不跳过', () => {
    expect(decideSkip('【REPLY:是】在呢～', true, false)).toBe(false);
  });

  it('标记写成英文方括号 [REPLY:是] 也认（元数据用[]，模型容易跟着写）', () => {
    expect(decideSkip('[REPLY:是] 在呢～', true, false)).toBe(false);
    expect(decideSkip('[REPLY:否]', true, false)).toBe(true);
  });

  it('关键：调过工具即使没写标记也不跳过（查服务器被吞的回归）', () => {
    expect(decideSkip('play.xxx 在线 3 人', true, true)).toBe(false);
  });

  it('被 @ 时（allowSkip=false）模型自己写【REPLY:否】也跳过，不逼它硬回', () => {
    expect(decideSkip('【REPLY:否】', false, false)).toBe(true);
    expect(decideSkip('[REPLY:NO]', false, false)).toBe(true);
  });
});

describe('runAgentReply（统一回合内核）', () => {
  it('普通回复：剥掉【VOICE】标记并给出 wantVoice', async () => {
    const chat = async () => ({ content: '【VOICE:是】在呢～', tool_calls: null });
    const out = await runAgentReply({ messages: [], chat });
    expect(out).toEqual({ reply: '在呢～', wantVoice: true, skip: false });
  });

  it('【VOICE:否】→ 不发语音', async () => {
    const chat = async () => ({ content: '行【VOICE:否】', tool_calls: null });
    const out = await runAgentReply({ messages: [], chat });
    expect(out.reply).toBe('行');
    expect(out.wantVoice).toBe(false);
  });

  it('允许跳过时按【REPLY】判定，并清掉标记', async () => {
    const chat = async () => ({ content: '【REPLY:否】嗯', tool_calls: null });
    const out = await runAgentReply({ messages: [], chat, allowSkip: true });
    expect(out.skip).toBe(true);
    expect(out.reply).toBe('嗯');
  });

  it('调过工具后不会被判跳过（即使没写【REPLY:是】）', async () => {
    let call = 0;
    const chat = async () => {
      call += 1;
      if (call === 1) return { content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'mc_status', arguments: '{}' } }] };
      return { content: '在线 3 人', tool_calls: null };
    };
    const out = await runAgentReply({ messages: [], tools: toolsForRole('guest'), chat, ctx: { mcStatus: async () => '在线 3 人' }, allowSkip: true });
    expect(out.skip).toBe(false);
    expect(out.reply).toBe('在线 3 人');
  });
});

describe('sleep / read_history（新工具）', () => {
  it('read_history 把条数交给 ctx.readHistory，不填就是 undefined（由上层按配置兜底）', async () => {
    const tool = AGENT_TOOLS.find((t) => t.function.name === 'read_history');
    expect(tool).toBeTruthy();
    const out = await tool.run({}, { readHistory: (c) => `count=${c}` });
    expect(out).toBe('count=undefined');
  });

  it('sleep 限幅在 1~30 秒，且普通用户可用', () => {
    const tool = AGENT_TOOLS.find((t) => t.function.name === 'sleep');
    expect(tool).toBeTruthy();
    expect(tool.minRole).toBe('guest');
    expect(tool.function.description).toContain('30');
  });

  it('read_qzone 把查看条数交给 ctx.readQzone，普通用户也能看自己的说说', async () => {
    const tool = AGENT_TOOLS.find((t) => t.function.name === 'read_qzone');
    expect(tool).toBeTruthy();
    expect(tool.minRole).toBe('guest');
    const out = await tool.run({ limit: 5 }, { readQzone: (n) => `posts=${n}` });
    expect(out).toBe('posts=5');
  });
});

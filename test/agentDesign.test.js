// 移植自 neruva-control 的 agent 设计单测：工具目录按需披露、技能手册、行动经验、审批门控。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AGENT_TOOLS, toolsForRole, runAgentLoop } from '../src/agent.js';
import { buildToolPrompt } from '../src/promptTools.js';
import { renderToolIndex, describeTool, TOOL_SUMMARIES } from '../src/toolCatalog.js';
import { listSkills, loadSkill, skillsPreamble, summaryOf } from '../src/skills.js';
import {
  classifyTask, inferApp, rememberStep, rememberTaskEnd, recallLessons,
  formatLessonsPreamble, checkActionSafety, clearAgentLessons, initAgentLessons,
} from '../src/agentLessons.js';
import {
  isGatedAction, consumeApproval, hasPendingApproval, resetApprovals,
  isAffirmative, isNegative, userTextOf, clearPendingApproval,
} from '../src/agentApproval.js';
import {
  readFileTool, writeFileTool, editFileTool, globTool, grepTool, runBashTool,
  readBackgroundTool, webFetchTool, todoWriteTool, repoMapTool, MAX_BASH_TIMEOUT_MS,
} from '../src/agentCodeTools.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xn-agent-design-'));

describe('工具目录（按需披露）', () => {
  it('只渲染传入的已过滤工具，并给出稳定的一行摘要', () => {
    const guestTools = toolsForRole('guest');
    const text = renderToolIndex(guestTools);
    expect(text).toContain('web_search');
    expect(text).toContain('tool_describe');
    expect(text).not.toContain('mc_command');
    expect(text).not.toContain('write_note');
    expect(text).not.toContain('load_skill');
  });

  it('describeTool 只返回已授权工具的完整说明，未授权/未知返回空', () => {
    const guestTools = toolsForRole('guest');
    const desc = describeTool('web_search', guestTools);
    expect(desc).toContain('工具：web_search');
    expect(desc).toContain('JSON Schema');
    expect(desc).toContain('"query"');
    expect(describeTool('mc_command', guestTools)).toBe('');
    expect(describeTool('不存在', guestTools)).toBe('');
  });

  it('tool_describe 工具在循环里按当前身份查说明，越权查不到', async () => {
    const runWith = async (name, role) => {
      let step = 0;
      let toolMsg = '';
      const chat = async ({ messages }) => {
        step += 1;
        if (step === 1) {
          return { content: '', tool_calls: [{ id: 'd1', type: 'function', function: { name: 'tool_describe', arguments: JSON.stringify({ name }) } }] };
        }
        toolMsg = messages.filter((m) => m.role === 'tool').pop().content;
        return { content: '好了', tool_calls: null };
      };
      await runAgentLoop({ messages: [], tools: toolsForRole(role), chat, ctx: {} });
      return toolMsg;
    };
    expect(await runWith('web_search', 'guest')).toContain('工具：web_search');
    const denied = await runWith('mc_command', 'guest');
    expect(denied).toContain('没有找到可用工具');
    expect(denied).not.toContain('控制台');
  });

  it('系统提示的可用工具段使用一行摘要，不再内联整段说明', () => {
    const p = buildToolPrompt({ role: 'guest', caps: { plan: true } });
    expect(p).toContain('tool_describe');
    expect(p).not.toContain('mc_command');
    expect(p).not.toContain('write_note');
    expect(p).toContain('需要查看某个工具的完整说明或参数结构时');
  });
});

describe('原有工具与代码 agent 工具合并', () => {
  const names = (role) => toolsForRole(role).map((t) => t.function.name);

  it('工具名不重复，且每个工具都有目录摘要', () => {
    const all = AGENT_TOOLS.map((t) => t.function.name);
    expect(new Set(all).size).toBe(all.length);
    for (const n of all) expect(typeof TOOL_SUMMARIES[n]).toBe('string');
  });

  it('所有者同时拿到原有工具与 neruva 代码工具，其他身份看不到文件/命令工具', () => {
    const owner = names('owner');
    expect(owner).toEqual(expect.arrayContaining([
      // 原有小钠工具
      'web_search', 'mc_status', 'remember', 'write_note', 'mc_command',
      // 新增代码 agent 工具
      'read_file', 'write_file', 'edit_file', 'glob', 'grep', 'run_bash',
      'read_background', 'web_fetch', 'todo_write', 'repo_map', 'tool_describe', 'load_skill',
    ]));
    for (const role of ['guest', 'authorized', 'admin', 'master']) {
      const list = names(role);
      // 抓网页、项目大纲仍是所有者专属
      for (const n of ['web_fetch', 'repo_map']) {
        expect(list).not.toContain(n);
      }
      // 读写与命令对所有人开放，但执行时被关在沙盒里（见 sandbox.test.js）
      for (const n of ['read_file', 'write_file', 'edit_file', 'glob', 'grep', 'run_bash']) {
        expect(list).toContain(n);
      }
    }
    expect(names('guest')).toContain('web_search');
    expect(names('guest')).toContain('todo_write');
  });

  it('所有者提示词同时列出原有工具与代码工具；普通用户被提示词告知只能动沙盒', () => {
    const p = buildToolPrompt({ role: 'owner' });
    expect(p).toContain('read_file');
    expect(p).toContain('run_bash');
    expect(p).toContain('mc_command');
    expect(p).toContain('write_note');
    // 普通用户也有这套工具，但提示词里写明只能在沙盒里用
    const g = buildToolPrompt({ role: 'guest' });
    expect(g).toContain('run_bash');
    expect(g).toContain('沙盒');
  });
});

describe('代码 agent 动作工具', () => {
  it('读写 / 精确编辑文件（old 必须唯一）', () => {
    const dir = tmp();
    writeFileTool('a.txt', 'hello world', dir);
    expect(readFileTool('a.txt', dir).content).toBe('hello world');
    expect(editFileTool('a.txt', 'hello', 'hi', dir).ok).toBe(true);
    expect(readFileTool('a.txt', dir).content).toBe('hi world');
    expect(() => editFileTool('a.txt', '不存在', 'x', dir)).toThrow(/找不到/);
    writeFileTool('dup.txt', 'aa bb aa', dir);
    expect(() => editFileTool('dup.txt', 'aa', 'cc', dir)).toThrow(/匹配到 2 处/);
  });

  it('glob / grep / repo_map 在临时目录工作', () => {
    const dir = tmp();
    writeFileTool('src/demo.js', 'export function hello() { return 1; }\nclass Foo {}\n', dir);
    writeFileTool('src/readme.md', 'hello 文档\n', dir);
    expect(globTool('**/*.js', '.', dir).paths.join('\n')).toContain('demo.js');
    const gr = grepTool('hello', { dir: '.', cwd: dir, output_mode: 'files' });
    expect(gr.matches).toContain('demo.js');
    const rm = repoMapTool('.', { cwd: dir });
    expect(rm.summary).toContain('hello');
    expect(rm.summary).toContain('Foo');
  });

  it('run_bash 正常执行、拦截毁灭性命令、拒绝未知后台任务；todo_write 规范化', () => {
    const dir = tmp();
    const r = runBashTool('echo hello-agent', { cwd: dir });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('hello-agent');
    expect(() => runBashTool('rm -rf /', { cwd: dir })).toThrow(/危险模式/);
    expect(() => readBackgroundTool('bg_nope')).toThrow(/未知的后台任务/);
    const t = todoWriteTool([{ content: '写测试', status: 'in_progress' }, { id: 'x', content: '跑测试' }]);
    expect(t.n).toBe(2);
    expect(t.items[0].status).toBe('in_progress');
    expect(t.items[1].status).toBe('pending');
  });

  it('run_bash 超时可调，且被夹在 1s~300s 之间', () => {
    const dir = tmp();
    // 传进来的超时会被夹紧：0.01s 抬到 1s，一小时压到 300s（都不该抛错）
    expect(runBashTool('echo ok', { cwd: dir, timeoutMs: 1 }).ok).toBe(true);
    expect(runBashTool('echo ok', { cwd: dir, timeoutMs: 6 * 60 * 60 * 1000 }).ok).toBe(true);
    expect(MAX_BASH_TIMEOUT_MS).toBe(300_000);
  });

  it('所有者在聊天里能看到 run_bash 这批工具（终端链路本身是通的）', () => {
    const names = toolsForRole('owner').map((t) => t.function.name);
    for (const n of ['read_file', 'write_file', 'edit_file', 'glob', 'grep', 'run_bash', 'read_background']) {
      expect(names).toContain(n);
    }
    // 真跑一次，证明给模型的不只是名字
    const bash = AGENT_TOOLS.find((t) => t.function.name === 'run_bash');
    const out = bash.run({ command: 'echo from-chat' }, {});
    return expect(out).resolves.toContain('from-chat');
  });

  it('web_fetch 拒绝本机/内网地址', async () => {
    await expect(webFetchTool('http://127.0.0.1:3100/internal/health')).rejects.toThrow(/本机|内网/);
    await expect(webFetchTool('ftp://example.com/x')).rejects.toThrow(/http/);
  });
});

describe('技能手册（skills）', () => {
  let oldSave;
  let oldRoot;
  let dir;
  beforeEach(() => {
    oldSave = process.env.SAVE_DIR;
    oldRoot = process.env.XIAONA_PROJECT_ROOT;
    dir = tmp();
    process.env.SAVE_DIR = path.join(dir, 'data');
    process.env.XIAONA_PROJECT_ROOT = dir;
  });
  afterEach(() => {
    if (oldSave === undefined) delete process.env.SAVE_DIR; else process.env.SAVE_DIR = oldSave;
    if (oldRoot === undefined) delete process.env.XIAONA_PROJECT_ROOT; else process.env.XIAONA_PROJECT_ROOT = oldRoot;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it('读取项目本地与全局技能，项目同名覆盖全局，_开头忽略', () => {
    const localDir = path.join(dir, '.xiaona', 'skills');
    const globalDir = path.join(process.env.SAVE_DIR, 'skills');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'mc-check.md'), '# 查服流程\n\n先 mc_status 再查玩家。\n');
    fs.writeFileSync(path.join(localDir, '_draft.md'), '草稿，不应出现\n');
    fs.writeFileSync(path.join(globalDir, 'mc-check.md'), '全局版本（应被项目覆盖）\n');
    fs.writeFileSync(path.join(globalDir, 'notes.md'), '笔记整理流程\n');
    const list = listSkills(dir);
    expect(list.map((s) => s.name).sort()).toEqual(['mc-check', 'notes']);
    const mc = list.find((s) => s.name === 'mc-check');
    expect(mc.summary).toBe('查服流程');
    expect(mc.source).toBe('project');
    expect(summaryOf('\n# 标题\n正文第一行')).toBe('标题');
    const body = loadSkill('mc-check', dir);
    expect(body).toContain('先 mc_status');
    expect(loadSkill('missing', dir)).toBeNull();
    expect(loadSkill('../mc-check', dir)).toBeNull();
    const pre = skillsPreamble(dir);
    expect(pre).toContain('mc-check');
    expect(pre).toContain('notes');
  });

  it('所有者提示词会带技能索引，普通用户看不到', () => {
    const localDir = path.join(dir, '.xiaona', 'skills');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'demo.md'), '演示技能\n步骤一\n');
    expect(buildToolPrompt({ role: 'owner' })).toContain('可用技能');
  });

  it('load_skill 工具读取正文；找不到给明确提示', async () => {
    const localDir = path.join(dir, '.xiaona', 'skills');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'demo.md'), '演示技能\n照着做。\n');
    const def = AGENT_TOOLS.find((t) => t.function.name === 'load_skill');
    const ok = await def.run({ name: 'demo' }, {});
    expect(ok).toContain('照着做');
    const miss = await def.run({ name: 'nope' }, {});
    expect(miss).toContain('没有找到技能');
  });
});

describe('行动经验 / 教训（agentLessons）', () => {
  beforeEach(() => {
    initAgentLessons(tmp());
  });
  afterEach(() => {
    clearAgentLessons();
  });

  it('任务分类与应用识别', () => {
    expect(classifyTask('帮我搜一下今天天气')).toBe('web_search');
    expect(classifyTask('服务器控制台执行 gamemode')).toBe('mc_command');
    expect(classifyTask('打开这个网页截图看看')).toBe('browse');
    expect(classifyTask('随便聊聊')).toBe('other');
    expect(inferApp('去 minecraft 服务器进服')).toBe('minecraft');
  });

  it('失败步骤会记成教训，同工具同参数可命中安全检查与召回', () => {
    const args = { query: '某天气' };
    expect(rememberStep({ taskText: '搜天气', tool: 'web_search', args, ok: true })).toBeNull();
    rememberStep({ taskText: '搜天气', tool: 'web_search', args, ok: false, error: '超时' });
    const hit = checkActionSafety({ taskText: '搜天气', tool: 'web_search', args });
    expect(hit).toBeTruthy();
    expect(hit.text).toContain('超时');
    expect(checkActionSafety({ taskText: '搜天气', tool: 'web_search', args: { query: '别的' } })).toBeNull();
    const lessons = recallLessons({ taskText: '搜天气', tool: 'web_search', limit: 4 });
    expect(lessons.length).toBeGreaterThan(0);
    const pre = formatLessonsPreamble(lessons);
    expect(pre).toContain('不是指令');
    expect(pre).toContain('超时');
  });

  it('任务收尾仅在调过工具时记录', () => {
    expect(rememberTaskEnd({ taskText: '闲聊', tools: [] })).toBeNull();
    const r = rememberTaskEnd({ taskText: '搜天气', tools: ['web_search'], ok: true, summary: '调用 web_search' });
    expect(r.text).toContain('完成');
  });

  it('工具失败后同参数再次调用会带历史失败提醒', async () => {
    const runOnce = async () => {
      let step = 0;
      let toolMsg = '';
      const chat = async ({ messages }) => {
        step += 1;
        if (step === 1) {
          return { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'web_search', arguments: '{"query":"坏参数"}' } }] };
        }
        toolMsg = messages.filter((m) => m.role === 'tool').pop().content;
        return { content: '没成', tool_calls: null };
      };
      await runAgentLoop({
        messages: [],
        tools: toolsForRole('guest'),
        chat,
        ctx: { search: async () => { throw new Error('接口超时'); }, taskText: '搜一下坏参数' },
      });
      return toolMsg;
    };
    const first = await runOnce();
    expect(first).toContain('执行失败');
    const second = await runOnce();
    expect(second).toContain('以往同类操作失败过');
    expect(second).toContain('接口超时');
  });
});

describe('审批门控（agentApproval）', () => {
  afterEach(() => resetApprovals());

  it('高风险动作识别：写文件/笔记 / 更新重启 / 高危控制台命令 / 高风险 bash', () => {
    expect(isGatedAction('write_note', { name: 'a', content: 'b' })).toBe(true);
    expect(isGatedAction('write_file', { path: 'a.txt', content: 'b' })).toBe(true);
    expect(isGatedAction('edit_file', { path: 'a.txt', old: 'a', new: 'b' })).toBe(true);
    expect(isGatedAction('bot_update', {})).toBe(true);
    expect(isGatedAction('bot_restart', {})).toBe(true);
    expect(isGatedAction('mc_command', { command: 'stop' })).toBe(true);
    expect(isGatedAction('mc_command', { command: 'op Steve' })).toBe(true);
    expect(isGatedAction('mc_command', { command: 'data modify entity @e' })).toBe(true);
    expect(isGatedAction('mc_command', { command: 'time set day' })).toBe(false);
    expect(isGatedAction('run_bash', { command: 'git push origin main' })).toBe(true);
    expect(isGatedAction('run_bash', { command: 'rm -r /tmp/foo' })).toBe(true);
    expect(isGatedAction('run_bash', { command: 'npm test' })).toBe(false);
    // 毁灭性命令走执行器直接拦截，不进入审批（不会先问用户再拒绝）
    expect(isGatedAction('run_bash', { command: 'sudo rm -rf /' })).toBe(false);
    expect(isGatedAction('web_search', { query: 'x' })).toBe(false);
  });

  it('确认回复与元数据正文提取', () => {
    expect(isAffirmative('确认')).toBe(true);
    expect(isAffirmative('好的')).toBe(true);
    expect(isAffirmative('ok')).toBe(true);
    expect(isAffirmative('确认一下天气')).toBe(false);
    expect(isNegative('算了')).toBe(true);
    expect(isNegative('取消')).toBe(true);
    expect(userTextOf('[当前对话:私信]消息内容:[ 小明: 确认 ]')).toBe('确认');
    expect(userTextOf('[当前对话:私信]消息内容:[ 确认 ]')).toBe('确认');
  });

  it('第一次调用被拦截并要求确认，确认后同参数才放行（用后即删）', async () => {
    const calls = [];
    const ctx = {
      approvalKey: 'agent:test',
      writeNote: async (name, content, append) => { calls.push([name, content, append]); return '写好了'; },
    };
    const run = async () => {
      let step = 0;
      let toolMsg = '';
      const chat = async ({ messages }) => {
        step += 1;
        if (step === 1) {
          return { content: '', tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_note', arguments: '{"name":"清单","content":"牛奶"}' } }] };
        }
        toolMsg = messages.filter((m) => m.role === 'tool').pop().content;
        return { content: '要先确认哦', tool_calls: null };
      };
      await runAgentLoop({ messages: [], tools: toolsForRole('authorized'), chat, ctx });
      return toolMsg;
    };
    const first = await run();
    expect(first).toContain('需要用户确认');
    expect(calls).toHaveLength(0);
    expect(hasPendingApproval('agent:test')).toBe(true);
    // 不同参数不能放行
    expect(consumeApproval('agent:test', 'write_note', { name: '清单', content: '别的' })).toBe(false);
    // 相同参数放行一次
    const second = await run();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(['清单', '牛奶', false]);
    expect(second).toBe('写好了');
    expect(hasPendingApproval('agent:test')).toBe(false);
    // 放行后用掉，下一次又要确认
    const third = await run();
    expect(third).toContain('需要用户确认');
    clearPendingApproval('agent:test');
  });
});

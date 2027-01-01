// 富媒体发送工具 + 主动私聊主人工具的单测（媒体段纯函数 + 工具注册/权限/委托）。
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AGENT_TOOLS, toolsForRole } from '../src/agent.js';
import { TOOL_SUMMARIES } from '../src/toolCatalog.js';
import { buildToolPrompt } from '../src/promptTools.js';
import {
  buildFaceSegment, buildImageSegment, buildVideoSegment, buildFileSegment,
  normalizeForwardEntries, buildForwardNodesForAi, resolveMediaFile, MEDIA_LIMITS,
} from '../src/mediaSegments.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xn-rich-'));

afterEach(() => {
  // 清理上一轮没删的临时目录由系统 /tmp 兜底，这里无需额外动作
});

describe('媒体段构造与安全校验', () => {
  it('QQ 表情段：合法 id 通过，非法拒绝', () => {
    expect(buildFaceSegment(14)).toEqual({ type: 'face', data: { id: '14' } });
    expect(buildFaceSegment('178')).toEqual({ type: 'face', data: { id: '178' } });
    expect(() => buildFaceSegment('abc')).toThrow(/表情 id/);
    expect(() => buildFaceSegment(1000)).toThrow(/表情 id/);
    expect(() => buildFaceSegment(1.5)).toThrow(/表情 id/);
  });

  it('URL 形式的图片 / 视频 / 文件段', () => {
    expect(buildImageSegment({ url: 'https://example.com/a.png' }).data.file).toBe('https://example.com/a.png');
    expect(buildVideoSegment({ url: 'https://example.com/a.mp4' })).toEqual({ type: 'video', data: { file: 'https://example.com/a.mp4' } });
    expect(buildFileSegment({ url: 'https://example.com/a.txt', name: '资料.txt' })).toEqual({
      type: 'file', data: { file: 'https://example.com/a.txt', name: '资料.txt' },
    });
    expect(() => buildImageSegment({ url: 'ftp://example.com/a.png' })).toThrow(/http/);
    expect(() => buildImageSegment({})).toThrow(/url 或 file/);
  });

  it('本地文件限制从白名单媒体目录读取，并编码成 base64://', () => {
    const root = tmp();
    const dir = path.join(root, 'media');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cat.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const seg = buildImageSegment({ file: 'media/cat.png' }, { root });
    expect(seg.type).toBe('image');
    expect(seg.data.file.startsWith('base64://')).toBe(true);
    const fseg = buildFileSegment({ file: 'media/cat.png' }, { root });
    expect(fseg.data.name).toBe('cat.png');

    // AI 自己创建的文件放 data/created/，允许发出去
    const created = path.join(root, 'data', 'created');
    fs.mkdirSync(created, { recursive: true });
    fs.writeFileSync(path.join(created, 'note.txt'), 'hello');
    expect(() => resolveMediaFile('data/created/note.txt', root)).not.toThrow();

    // 项目根目录下的 .env 等敏感文件不能发
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    expect(() => resolveMediaFile('.env', root)).toThrow(/为了安全/);
    // data/ 下的其它目录不在白名单（比如日志、数据库）
    fs.writeFileSync(path.join(root, 'data', 'secret.txt'), 'x');
    expect(() => resolveMediaFile('data/secret.txt', root)).toThrow(/为了安全/);
    expect(() => buildImageSegment({ file: '../outside.png' }, { root })).toThrow();
    expect(() => resolveMediaFile('media/missing.png', root)).toThrow(/文件不存在/);

    // 超过上限拒绝
    fs.writeFileSync(path.join(dir, 'big.png'), Buffer.alloc(MEDIA_LIMITS.image + 1));
    expect(() => buildImageSegment({ file: 'media/big.png' }, { root })).toThrow(/太大/);
  });

  it('合并转发条目规范化：条数/文字校验与节点构造', () => {
    const entries = normalizeForwardEntries([
      { name: '小明', qq: '123456', text: '你好' },
      { text: '没有QQ的一条' },
    ], { selfUin: '10001' });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({ uin: '123456', name: '小明', text: '你好' });
    expect(entries[1].uin).toBe('10001');
    const nodes = buildForwardNodesForAi([{ qq: '123456', name: '小明', text: '在吗' }]);
    expect(nodes[0].type).toBe('node');
    expect(nodes[0].data.uin).toBe('123456');
    expect(nodes[0].data.content[0].data.text).toBe('在吗');
    expect(() => normalizeForwardEntries([])).toThrow(/至少/);
    expect(() => normalizeForwardEntries([{ name: 'a', text: '' }])).toThrow(/缺少 text/);
    expect(() => normalizeForwardEntries(Array.from({ length: 31 }, (_, i) => ({ text: `x${i}` })))).toThrow(/最多/);
  });
});

describe('富媒体 / 主动消息工具注册与权限', () => {
  const names = (role) => toolsForRole(role).map((t) => t.function.name);

  it('工具已注册、不重名且有摘要', () => {
    const all = AGENT_TOOLS.map((t) => t.function.name);
    expect(new Set(all).size).toBe(all.length);
    for (const n of ['send_face', 'send_image', 'send_video', 'send_file', 'send_forward', 'send_message', 'notify_owner']) {
      expect(all).toContain(n);
      expect(typeof TOOL_SUMMARIES[n]).toBe('string');
    }
  });

  it('富媒体与跨会话带话不按身份卡：访客也能发，只有主动私聊主人要管理员', () => {
    const guest = names('guest');
    for (const n of ['send_face', 'send_image', 'send_video', 'send_file', 'send_forward', 'send_message']) {
      expect(guest).toContain(n);
    }
    expect(guest).not.toContain('notify_owner');

    const auth = names('authorized');
    for (const n of ['send_image', 'send_video', 'send_file', 'send_forward', 'send_message']) expect(auth).toContain(n);
    expect(auth).not.toContain('notify_owner');

    expect(names('admin')).toContain('notify_owner');
    expect(names('owner')).toContain('notify_owner');
  });

  it('工具委托到 ctx：表情/图片/视频/文件/合并转发/跨会话带话/通知主人', async () => {
    const pick = (n) => AGENT_TOOLS.find((t) => t.function.name === n);
    const got = [];
    const ctx = {
      sendFace: async (id) => { got.push(['face', id]); return 'ok-face'; },
      sendRichImage: async (o) => { got.push(['image', o]); return 'ok-image'; },
      sendRichVideo: async (o) => { got.push(['video', o]); return 'ok-video'; },
      sendRichFile: async (o) => { got.push(['file', o]); return 'ok-file'; },
      sendRichForward: async (m) => { got.push(['forward', m]); return 'ok-forward'; },
      sendTo: async (o) => { got.push(['cross', o]); return 'ok-cross'; },
      notifyOwner: async (m) => { got.push(['owner', m]); return 'ok-owner'; },
    };
    expect(await pick('send_face').run({ id: 14 }, ctx)).toBe('ok-face');
    expect(await pick('send_image').run({ url: 'https://example.com/a.png' }, ctx)).toBe('ok-image');
    expect(await pick('send_video').run({ url: 'https://example.com/a.mp4' }, ctx)).toBe('ok-video');
    expect(await pick('send_file').run({ url: 'https://example.com/a.txt', name: 'a.txt' }, ctx)).toBe('ok-file');
    expect(await pick('send_forward').run({ messages: [{ name: 'a', text: 'hi' }] }, ctx)).toBe('ok-forward');
    expect(await pick('send_message').run({ target: '123456789', message: '在吗' }, ctx)).toBe('ok-cross');
    expect(await pick('notify_owner').run({ message: '请示一下' }, ctx)).toBe('ok-owner');
    expect(got.map((x) => x[0])).toEqual(['face', 'image', 'video', 'file', 'forward', 'cross', 'owner']);
    expect(got[5][1]).toEqual({ target: '123456789', message: '在吗' });
    // 没有对应回调时给出明确提示而不是抛错
    expect(await pick('send_image').run({ url: 'https://example.com/a.png' }, {})).toContain('发不了图片');
    expect(await pick('send_message').run({ target: '123456789', message: 'x' }, {})).toContain('不能给别人发消息');
    expect(await pick('notify_owner').run({ message: 'x' }, {})).toContain('不能给主人发主动消息');
  });

  it('提示词里写明「发不发由你判断」与跨会话可拒绝，访客也能看到媒体工具', () => {
    const owner = buildToolPrompt({ role: 'owner' });
    for (const n of ['send_face', 'send_image', 'send_video', 'send_file', 'send_forward', 'send_message', 'notify_owner']) {
      expect(owner).toContain(n);
    }
    expect(owner).toContain('必须调用对应的发送工具');
    expect(owner).toContain('发不发由你判断');
    expect(owner).toContain('可以直接拒绝');
    const guest = buildToolPrompt({ role: 'guest' });
    expect(guest).toContain('send_face');
    expect(guest).toContain('send_image');
    expect(guest).toContain('send_message');
    expect(guest).not.toContain('notify_owner');
  });
});

// 鱼的记忆（移植自 dsh-fish-memory）核心行为单测：
// 带时间、会淡忘、按证据召回、事实键/取代、每天配额、去重强化。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  initFishMemory,
  fishRemember,
  fishRecall,
  fishList,
  fishListAll,
  fishRemove,
  fishClear,
  fishSearch,
  fishImportLegacy,
  relTime,
} from '../src/fishMemory/engine.js';

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-fish-'));
  initFishMemory(dir);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('鱼的记忆 · 写入与时间', () => {
  it('记住时自动带上真实时间、标签与重要度', () => {
    const before = Date.now();
    const r = fishRemember('u:1', {
      text: '主人喜欢喝美式咖啡',
      importance: 0.5,
      tags: ['咖啡', '喜好'],
    });
    expect(r.ok).toBe(true);
    expect(r.id).toMatch(/^M/);
    const list = fishList('u:1');
    expect(list).toHaveLength(1);
    expect(list[0].text).toBe('主人喜欢喝美式咖啡');
    expect(list[0].tags).toEqual(['咖啡', '喜好']);
    expect(list[0].importance).toBe(0.5);
    expect(Date.parse(list[0].at)).toBeGreaterThanOrEqual(before - 1000);
    expect(list[0].when).toMatch(/^今天 /);
    expect(list[0].freshness).toBeGreaterThan(0.99);
  });

  it('相对时间按日历天计算，跨年带年份', () => {
    const now = new Date('2026-12-27T12:00:00+08:00').getTime();
    expect(relTime(now, now)).toMatch(/^今天 /);
    expect(relTime(now - 86400000, now)).toMatch(/^昨天 /);
    expect(relTime(now - 2 * 86400000, now)).toMatch(/^前天 /);
    const lastYear = new Date('2025-09-17T12:00:00+08:00').getTime();
    expect(relTime(lastYear, now)).toBe('去年 09-17');
  });

  it('越久的记忆鲜活度越低，长期事实不淡', () => {
    const now = Date.now();
    const old = new Date(now - 60 * 86400000).toISOString();
    fishImportLegacy('u:2', [{ id: 'Mold', text: '很久以前的事', t: Date.parse(old) }]);
    fishRemember('u:2', { text: '刚刚发生的事' });
    fishRemember('u:2', { text: '要记一辈子的事', importance: 1 });
    const list = fishList('u:2', now);
    const oldM = list.find((m) => m.text === '很久以前的事');
    const newM = list.find((m) => m.text === '刚刚发生的事');
    const stableM = list.find((m) => m.text === '要记一辈子的事');
    expect(oldM.freshness).toBeLessThan(newM.freshness);
    expect(stableM.freshness).toBeGreaterThan(0.4); // unknownActivation=0.5，不随 60 天衰减
    expect(stableM.category).toBe('stable_profile');
  });
});

describe('鱼的记忆 · 证据召回', () => {
  beforeEach(() => {
    fishRemember('u:3', { text: '主人喜欢喝美式咖啡', tags: ['咖啡'] });
    fishRemember('u:3', { text: '他养了一只叫年糕的猫', tags: ['猫'] });
    fishRemember('u:3', { text: '周末要去打羽毛球', tags: ['羽毛球'] });
  });

  it('按当前消息召回相关记忆，并带上时间', () => {
    const r = fishRecall('u:3', '我最近想喝咖啡');
    expect(r.text).toContain('【你记得的事】');
    expect(r.text).toContain('主人喜欢喝美式咖啡');
    expect(r.text).toMatch(/今天 \d{2}:\d{2}：主人喜欢喝美式咖啡/);
    expect(r.text).not.toContain('羽毛球');
  });

  it('无关的话不会把整库塞进来', () => {
    const r = fishRecall('u:3', '今天天气怎么样');
    expect(r.text).toBe('');
    expect(r.selected).toEqual([]);
  });

  it('刚给过的记忆在重复窗口内不会每轮反复注入', () => {
    const first = fishRecall('u:3', '年糕最近怎么样', { turnText: '问1' });
    expect(first.text).toContain('年糕');
    const second = fishRecall('u:3', '年糕最近怎么样', { turnText: '问2' });
    expect(second.text).toBe('');
  });

  it('关键词搜索能命中并带时间', () => {
    const hits = fishSearch('u:3', '咖啡');
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toContain('美式咖啡');
  });
});

describe('鱼的记忆 · 去重、取代与事实键', () => {
  it('内容太像的不重复记，而是强化旧条目', () => {
    expect(fishRemember('u:4', { text: '主人喜欢喝美式咖啡' }).ok).toBe(true);
    const again = fishRemember('u:4', { text: '主人喜欢喝美式咖啡' });
    expect(again.ok).toBe(true);
    expect(again.reinforced).toBe(true);
    expect(again.message).toContain('第 1 次');
    expect(fishList('u:4')).toHaveLength(1);
  });

  it('supersedes 指定的旧条目不再被想起，但还留着', () => {
    const a = fishRemember('u:5', { text: '拼团还没开' });
    const b = fishRemember('u:5', { text: '拼团已经开了', supersedes: '拼团还没开' });
    expect(b.ok).toBe(true);
    expect(b.message).toContain('已被取代');
    expect(a.ok).toBe(true);
    expect(fishList('u:5').map((m) => m.text)).toEqual(['拼团已经开了']);
    expect(fishListAll('u:5').find((m) => m.id === a.id).superseded).toBe(true);
  });

  it('同一个事实键只留最新一条', () => {
    fishRemember('u:6', { text: '你身高一米七', fact_key: '你.身高' });
    fishRemember('u:6', { text: '你长到一米七五了', fact_key: '你.身高' });
    const active = fishList('u:6');
    expect(active).toHaveLength(1);
    expect(active[0].text).toBe('你长到一米七五了');
    expect(fishListAll('u:6').filter((m) => m.superseded)).toHaveLength(1);
  });

  it('万能键不会把不相干的记忆收敛掉', () => {
    fishRemember('u:7', { text: '今天写了一段脚本', fact_key: '我.内容' });
    fishRemember('u:7', { text: '明天要出门', fact_key: '我.内容' });
    expect(fishList('u:7')).toHaveLength(2);
  });
});

describe('鱼的记忆 · 每日配额 / 删除 / 清空', () => {
  it('每天最多记 dailyQuota 条（默认 8）', () => {
    for (let i = 0; i < 8; i += 1) {
      const r = fishRemember('u:8', { text: `独特内容甲乙丙丁${i}` });
      expect(r.ok).toBe(true);
    }
    const ninth = fishRemember('u:8', { text: '独特内容戊己庚辛' });
    expect(ninth.ok).toBe(false);
    expect(ninth.message).toContain('今天记满了');
  });

  it('按序号删除与清空', () => {
    fishRemember('u:9', { text: '第一条记忆' });
    fishRemember('u:9', { text: '第二条记忆' });
    expect(fishRemove('u:9', 1)).toBe(true);
    expect(fishList('u:9').map((m) => m.text)).toEqual(['第二条记忆']);
    expect(fishRemove('u:9', 5)).toBe(false);
    expect(fishClear('u:9')).toBe(true);
    expect(fishList('u:9')).toEqual([]);
    expect(fishClear('u:9')).toBe(false);
  });
});

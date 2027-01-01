// ============================================================
// skills.js - 技能手册（按需披露的 Markdown 操作手册）
//
// 移植自 neruva-control 的 _skills.py：
//   · 技能是 Markdown 文件，首个非空、非标题行作为一行摘要（截断 120 字）
//   · 搜索顺序：项目本地 <项目>/.xiaona/skills/*.md → 全局 <SAVE_DIR>/skills/*.md
//   · 项目本地同名技能覆盖全局；文件名以下划线 _ 开头的忽略
//   · 系统提示只注入「名字：摘要」索引，模型调用 load_skill({name}) 才取正文
//   · 正文上限 64KB；名字不允许包含路径分隔符或 ..，防止目录穿越
// ============================================================
import fs from 'fs';
import path from 'path';
import { ROOT } from './paths.js';

const MAX_SKILL_BYTES = 64_000;

function dataDir() {
    return process.env.SAVE_DIR || path.join(ROOT, 'data');
}

function projectRoot(cwd) {
    return cwd || process.env.XIAONA_PROJECT_ROOT || ROOT;
}

/** 技能搜索目录：项目本地优先，其后是全局 */
export function skillDirs(cwd) {
    const root = projectRoot(cwd);
    const dirs = [];
    const local = path.join(root, '.xiaona', 'skills');
    if (fs.existsSync(local) && fs.statSync(local).isDirectory()) dirs.push(local);
    const global = path.join(dataDir(), 'skills');
    if (fs.existsSync(global) && fs.statSync(global).isDirectory()) dirs.push(global);
    return dirs;
}

function skillName(file) {
    const stem = path.basename(file, path.extname(file));
    if (!stem || stem.startsWith('_')) return '';
    return stem;
}

/** 首个非空、非标题行作为摘要；去掉 Markdown 标题符号，最多 120 字 */
export function summaryOf(text) {
    for (const raw of String(text || '').split(/\r?\n/)) {
        let line = raw.trim();
        if (!line) continue;
        while (line.startsWith('#')) line = line.replace(/^#+\s*/, '').trim();
        if (!line) continue;
        return line.slice(0, 120);
    }
    return '';
}

/**
 * 扫描技能索引。
 * @returns {Array<{name:string, summary:string, source:'project'|'user'}>}
 */
export function listSkills(cwd) {
    const root = projectRoot(cwd);
    const seen = new Set();
    const out = [];
    for (const dir of skillDirs(cwd)) {
        let files;
        try {
            files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort();
        } catch { continue; }
        for (const f of files) {
            const p = path.join(dir, f);
            const name = skillName(p);
            if (!name || seen.has(name)) continue;
            let text;
            try {
                const st = fs.statSync(p);
                if (!st.isFile() || st.size >= MAX_SKILL_BYTES) continue;
                text = fs.readFileSync(p, 'utf8');
            } catch { continue; }
            const summary = summaryOf(text);
            if (!summary) continue;
            seen.add(name);
            out.push({
                name,
                summary,
                source: dir.startsWith(path.join(root, '.xiaona', 'skills')) ? 'project' : 'user',
            });
        }
    }
    return out;
}

/** 按名称加载技能正文；找不到/非法/超限返回 null */
export function loadSkill(name, cwd) {
    const safe = String(name || '').trim();
    if (!safe || safe.includes('/') || safe.includes('\\') || safe.includes('..')) return null;
    for (const dir of skillDirs(cwd)) {
        const p = path.join(dir, `${safe}.md`);
        try {
            if (!fs.existsSync(p)) continue;
            const st = fs.statSync(p);
            if (!st.isFile() || st.size >= MAX_SKILL_BYTES) continue;
            return fs.readFileSync(p, 'utf8');
        } catch { continue; }
    }
    return null;
}

/** 供系统提示使用的技能索引；没有技能时返回空字符串 */
export function skillsPreamble(cwd) {
    const items = listSkills(cwd);
    if (!items.length) return '';
    const lines = ['可用技能（调用 load_skill({name}) 获取完整步骤；先读再用，不要凭名字臆测内容）：'];
    for (const s of items) {
        lines.push(`  - ${s.name}：${s.summary}${s.source === 'project' ? '（项目）' : ''}`);
    }
    return lines.join('\n');
}

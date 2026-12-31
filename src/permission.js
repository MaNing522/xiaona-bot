// ============================================================
// permission.js - 授权 / 权限系统（持久化到 data/）
// 角色档位（从高到低）：owner(所有者) > master(主人) > admin(管理员) > authorized(授权用户) > guest(普通用户)
// 高档自动包含低档的全部权限；命令与档位的对应关系见 help.js 的 HELP_CMDS/TIERS。
//
// 等级式管理（#授权 <@或QQ> <等级>）：
//   0 主人 / 1 管理员 / 2 授权用户 / 3 普通用户 / 4 黑名单（不响应，转发除外），默认 2
// .env 里的 BOT_OWNER 是「所有者」，比主人还高一级，且**只能改 .env**，任何命令都动不了；
// BOT_OWNER_BACKUP 是「主人2」（.env 写死的主人，留空不启用）；BOT_ADMINS 是写死的管理员。
// 命令能管理的是：主人（仅所有者可增删，等级 0）/ 管理员 / 授权用户 / 黑名单（持久化到 auth.json）。
// ============================================================
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { writeJsonAtomic, readJsonSafe } from './datafile.js';
import { ROOT } from './paths.js';

// 保证在 init() 之前 process.env 已从 .env 加载（本模块可能在 index.js 的 dotenv.config() 之前被 import）
// 显式指定路径，避免受启动目录影响
dotenv.config({ path: path.join(ROOT, '.env') });

// 存档路径在 init() 里确定（默认 SAVE_DIR 或项目下 data/，测试可传临时目录）
let AUTH_FILE = '';
let PENDING_FILE = '';

let owner = '';         // 来自 .env BOT_OWNER（所有者，最高级，只能改 .env）
let master2 = '';       // 来自 .env BOT_OWNER_BACKUP（主人2，.env 写死的主人；留空不启用）
let admins = [];        // 来自 .env BOT_ADMINS
let extraOwners = [];   // 命令授予的主人（持久化）
let extraAdmins = [];   // 命令授予的管理员（持久化）
let authorized = [];    // 已授权（持久化）
let blacklist = [];     // 黑名单：不响应其消息（转发除外，持久化）
let blacklistBy = {};   // 黑名单来源：QQ -> owner/master/admin（谁拉黑的，决定谁能解除）
let pending = [];       // 待主人审批的申请（持久化）
let favors = {};        // 好感度：QQ(或游戏ID) -> 0-100 的数值（持久化，默认 FAVOR_DEFAULT）
let authSig = '';       // auth.json 的文件指纹（mtime:size），跨进程改动能自动重读
let pendingSig = '';    // pending.json 的文件指纹

/** 等级 -> 中文名（#授权 命令用；也是显示名） */
export const LEVEL_NAMES = { 0: '主人', 1: '管理员', 2: '授权用户', 3: '普通用户', 4: '黑名单' };

function sigOf(file) {
  try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return ''; }
}

/** 从磁盘重新载入持久化名单（初始化与跨进程刷新共用） */
function loadPersisted() {
  const a = readJsonSafe(AUTH_FILE, {}, 'auth.json');
  authorized = Array.isArray(a.authorized) ? a.authorized.map(String) : [];
  extraOwners = Array.isArray(a.extraOwners) ? a.extraOwners.map(String) : [];
  extraAdmins = Array.isArray(a.extraAdmins) ? a.extraAdmins.map(String) : [];
  blacklist = Array.isArray(a.blacklist) ? a.blacklist.map(String) : [];
  blacklistBy = (a.blacklistBy && typeof a.blacklistBy === 'object' && !Array.isArray(a.blacklistBy)) ? { ...a.blacklistBy } : {};
  // 旧存档没有来源记录：按最高档视为所有者拉黑，避免管理员擅自解除历史黑名单
  for (const q of blacklist) if (!blacklistBy[q]) blacklistBy[q] = 'owner';
  favors = (a.favors && typeof a.favors === 'object' && !Array.isArray(a.favors)) ? { ...a.favors } : {};
  const p = readJsonSafe(PENDING_FILE, {}, 'pending.json');
  pending = Array.isArray(p.pending) ? p.pending.map(String) : [];
  authSig = sigOf(AUTH_FILE);
  pendingSig = sigOf(PENDING_FILE);
}

/** 另一个进程（独立 Web 面板）改过 auth/pending 文件时重新载入 */
function refreshIfChanged() {
  if (!AUTH_FILE) return;
  const a = sigOf(AUTH_FILE);
  const p = sigOf(PENDING_FILE);
  if (a === authSig && p === pendingSig) return;
  loadPersisted();
}

function save() {
  writeJsonAtomic(AUTH_FILE, { authorized, extraOwners, extraAdmins, blacklist, blacklistBy, favors });
  authSig = sigOf(AUTH_FILE);
}
function savePending() {
  writeJsonAtomic(PENDING_FILE, { pending });
  pendingSig = sigOf(PENDING_FILE);
}

/**
 * 载入配置与存档。默认读 SAVE_DIR/项目 data；测试可传 dir 指定临时目录。
 * @param {string} [dir] 存档目录（留空则用 SAVE_DIR 或项目下 data/）
 */
export function init(dir) {
  const dataDir = dir || process.env.SAVE_DIR || path.join(ROOT, 'data');
  AUTH_FILE = path.join(dataDir, 'auth.json');
  PENDING_FILE = path.join(dataDir, 'pending.json');
  owner = String(process.env.BOT_OWNER || '').trim();
  master2 = String(process.env.BOT_OWNER_BACKUP || '').trim();
  admins = (process.env.BOT_ADMINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  loadPersisted();
}

/** 返回角色：owner(所有者) | master(主人) | admin(管理员) | authorized(授权用户) | guest(普通用户) */
export function role(userId) {
  refreshIfChanged();
  const id = String(userId);
  if (owner && id === owner) return 'owner';
  if (master2 && id === master2) return 'master';
  if (extraOwners.includes(id)) return 'master';
  if (admins.includes(id)) return 'admin';
  if (extraAdmins.includes(id)) return 'admin';
  if (authorized.includes(id)) return 'authorized';
  return 'guest';
}

/** 是否主人档（所有者或主人）：都固定满好感、都可审批等 */
function isMasterRole(r) { return r === 'owner' || r === 'master'; }

/**
 * 五档的显示名（从高到低，供元数据/日志统一引用，避免各处各写一套）：
 *   owner 所有者 > master 主人 > admin 管理员 > authorized 授权用户 > guest 普通用户
 *
 * 好感度是**动态值**（见 getFavor/adjustFavor）：所有人默认 FAVOR_DEFAULT(50)，
 * 由 AI 在交谈中按表现增减，但受档位上限约束（FAVOR_MAX）：
 *   所有者 / 主人固定 100%；管理员 / 授权用户 上限 90%；普通用户上限 80%。
 */
export const TIER_META = {
  owner: { name: '所有者' },
  master: { name: '主人' },
  admin: { name: '管理员' },
  authorized: { name: '授权用户' },
  guest: { name: '普通用户' },
};

/** 档位高低（数字越大越高），判断「谁能解除谁的拉黑」用 */
const ROLE_RANK = { guest: 0, authorized: 1, admin: 2, master: 3, owner: 4 };

/** 好感度默认值（所有新用户从这里起步，由 AI 累积调整） */
export const FAVOR_DEFAULT = 50;

/** 各档好感度上限（所有者/主人固定即上限=下限=100） */
export const FAVOR_MAX = { owner: 100, master: 100, admin: 90, authorized: 90, guest: 80 };

/** 把某档的好感度夹到 [0, 上限]；非法值回落默认值 */
function clampFavor(roleName, value) {
  const max = FAVOR_MAX[roleName] ?? FAVOR_MAX.guest;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return FAVOR_DEFAULT;
  return Math.max(0, Math.min(max, n));
}

/**
 * 取某人当前好感度（喂给 AI 的元数据用）。
 * 所有者 / 主人固定 100%；其余取持久化值（无则默认 50），并按档位上限夹一次。
 */
export function getFavor(userId) {
  const id = String(userId || '');
  if (!id) return FAVOR_DEFAULT;
  const r = role(id);
  if (isMasterRole(r)) return 100;
  const stored = Object.prototype.hasOwnProperty.call(favors, id) ? favors[id] : FAVOR_DEFAULT;
  return clampFavor(r, stored);
}

/**
 * 直接设定某人好感度（夹到档位上限后持久化）；所有者/主人不接受改动，恒为 100。
 * @returns {{ok:boolean, favor:number, msg:string}}
 */
export function setFavor(userId, value) {
  const id = String(userId || '');
  if (!id) return { ok: false, favor: FAVOR_DEFAULT, msg: '缺少目标用户。' };
  const r = role(id);
  if (isMasterRole(r)) return { ok: true, favor: 100, msg: '主人好感度固定 100%，无需调整。' };
  const nv = clampFavor(r, value);
  favors[id] = nv;
  save();
  return { ok: true, favor: nv, msg: `好感度已设为 ${nv}%（上限 ${FAVOR_MAX[r]}%）。` };
}

/**
 * 按增量调整好感度（AI 工具用）：正数加、负数减，夹到 [0, 档位上限]。
 * @returns {{ok:boolean, favor:number, max:number, msg:string}}
 */
export function adjustFavor(userId, delta) {
  const id = String(userId || '');
  const d = Math.round(Number(delta));
  if (!id) return { ok: false, favor: FAVOR_DEFAULT, max: FAVOR_MAX.guest, msg: '缺少目标用户。' };
  if (!Number.isFinite(d) || d === 0) return { ok: false, favor: getFavor(id), max: FAVOR_MAX[role(id)] ?? 80, msg: '请给出非零的好感度增减量。' };
  const r = role(id);
  if (isMasterRole(r)) return { ok: true, favor: 100, max: 100, msg: '主人好感度固定 100%，无需调整。' };
  const cur = getFavor(id);
  const next = clampFavor(r, cur + d);
  if (next === cur) return { ok: true, favor: cur, max: FAVOR_MAX[r], msg: `好感度已是 ${cur}%（上限 ${FAVOR_MAX[r]}%），不变。` };
  favors[id] = next;
  save();
  return { ok: true, favor: next, max: FAVOR_MAX[r], msg: `好感度 ${cur}% → ${next}%（上限 ${FAVOR_MAX[r]}%）。` };
}

/** 是否有使用受限指令的权限 */
export function hasPermission(userId) {
  return role(userId) !== 'guest';
}

// ---------- 直接授权（仅主人调用） ----------
export function grant(userId) {
  refreshIfChanged();
  const id = String(userId);
  const wasPending = pending.includes(id);
  pending = pending.filter((q) => q !== id);
  savePending();
  if (!authorized.includes(id)) {
    authorized.push(id);
    save();
    return { added: true, clearedPending: wasPending, msg: `已授权 QQ ${id}` };
  }
  return { added: false, clearedPending: wasPending, msg: `QQ ${id} 已在授权列表中` };
}

export function revoke(userId) {
  refreshIfChanged();
  const id = String(userId);
  const i = authorized.indexOf(id);
  if (i >= 0) {
    authorized.splice(i, 1);
    save();
    return true;
  }
  return false;
}

// ---------- 等级式管理（#授权 <@或QQ> <等级>） ----------
/** 该 QQ 是否被 .env 写死（命令改不动）：返回 所有者 / 主人2 / 管理员 */
function envLocked(userId) {
  const id = String(userId);
  if (owner && id === owner) return '所有者';
  if (master2 && id === master2) return '主人2';
  if (admins.includes(id)) return '管理员';
  return '';
}

/** 是否为黑名单用户（不响应其消息） */
export function isBlacklisted(userId) {
  refreshIfChanged();
  return blacklist.includes(String(userId));
}

/**
 * 把某个 QQ 设为指定等级（0-4），从其余名单里移除后加入目标名单。
 * 3 = 普通用户（等价于取消授权，从所有名单移除）。待审批记录一并清除。
 * @returns {{ok:boolean, msg:string, level?:number}}
 */
export function setLevel(userId, level, byRole = 'owner') {
  refreshIfChanged();
  const id = String(userId);
  const lv = Number(level);
  if (!Number.isInteger(lv) || lv < 0 || lv > 4) return { ok: false, msg: '等级需为 0-4' };
  const lock = envLocked(id);
  if (lock === '所有者') {
    return { ok: false, msg: `QQ ${id} 是 .env 里写死的所有者（最高权限），只能改 .env 的 BOT_OWNER，命令改不了。` };
  }
  if (lock === '主人2') {
    if (lv === 0) return { ok: true, msg: `ℹ️ QQ ${id} 本就是 .env 里写死的主人2（主人档）。`, level: 0 };
    return { ok: false, msg: `QQ ${id} 是 .env 里写死的主人2，不能通过命令降级（请改 BOT_OWNER_BACKUP）` };
  }
  if (lock === '管理员') {
    if (lv === 1) return { ok: true, msg: `ℹ️ QQ ${id} 本就是 .env 里写死的管理员。`, level: 1 };
    return { ok: false, msg: `QQ ${id} 是 .env 里写死的管理员，不能通过命令降级（请改 BOT_ADMINS）` };
  }
  // 先从所有「命令可管理」的名单里清掉，再加入目标名单
  extraOwners = extraOwners.filter((q) => q !== id);
  extraAdmins = extraAdmins.filter((q) => q !== id);
  authorized = authorized.filter((q) => q !== id);
  blacklist = blacklist.filter((q) => q !== id);
  pending = pending.filter((q) => q !== id);

  if (lv === 0) extraOwners.push(id);
  else if (lv === 1) extraAdmins.push(id);
  else if (lv === 2) authorized.push(id);
  else if (lv === 4) {
    blacklist.push(id);
    // 记下拉黑来源；更高档位重新拉黑时覆盖，同级重复拉黑保持原来的来源
    const by = ROLE_RANK[byRole] ? byRole : 'owner';
    if (!blacklistBy[id] || ROLE_RANK[by] > ROLE_RANK[blacklistBy[id]]) blacklistBy[id] = by;
  } else {
    delete blacklistBy[id];   // lv === 3（或其它）：不再是黑名单，来源记录一并清掉
  }
  // lv === 3 不加任何名单 = 普通用户

  // 档位变了，好感度要按新档位的上限重新夹一次（例如从授权降到普通，88% 会被压到 80%）
  if (Object.prototype.hasOwnProperty.call(favors, id)) {
    const nr = role(id);
    favors[id] = isMasterRole(nr) ? 100 : clampFavor(nr, favors[id]);
  }

  savePending();
  save();
  emitLevel(id, lv);
  return { ok: true, msg: `已设置 QQ ${id} 为「${LEVEL_NAMES[lv]}」`, level: lv };
}

/**
 * 判定「actor 能否管理 target」——用于 #授权 / #绑定上限 这类"只能管低于自己权限的人"的命令。
 * 所有者不受限；主人不能动所有者/其他主人；管理员只能管比自己低的人（授权用户/普通用户/黑名单），
 * 都不能动同级或更高、也不能动自己。
 * @returns {{ok:boolean, msg?:string}}
 */
export function canManage(actorId, targetId) {
  const ar = role(actorId);
  if (ar === 'owner') return { ok: true };
  if (ar !== 'master' && ar !== 'admin') return { ok: false, msg: '需管理员及以上权限。' };
  const t = String(targetId);
  if (t === String(actorId)) return { ok: false, msg: '不能对自己操作。' };
  const tr = role(t);
  if (ar === 'master') {
    if (isMasterRole(tr)) {
      return { ok: false, msg: `QQ ${t} 是${TIER_META[tr].name}（同级或更高），无权操作。` };
    }
    return { ok: true };
  }
  if (isMasterRole(tr) || tr === 'admin') {
    return { ok: false, msg: `QQ ${t} 是${TIER_META[tr].name}（同级或更高），无权操作。` };
  }
  return { ok: true };
}

/**
 * 由某个人（actor）设置另一个人的等级。
 * 所有者可设任意等级；主人只能设「低于自己」的（管理员/授权/普通/黑名单），
 * 管理员只能设授权用户/普通用户/黑名单。
 * 另外，解除拉黑要够级别：所有者/主人拉黑的，管理员（主人以下）无权恢复。
 * @returns {{ok:boolean, msg:string, level?:number}}
 */
export function setLevelBy(actorId, targetId, level) {
  const lv = Number(level);
  if (!Number.isInteger(lv) || lv < 0 || lv > 4) return { ok: false, msg: '等级需为 0-4' };
  const ar = role(actorId);
  if (ar === 'owner') return setLevel(targetId, lv, 'owner');
  const gate = canManage(actorId, targetId);
  if (!gate.ok) return { ok: false, msg: gate.msg };
  // 解除拉黑要看拉黑来源：所有者/主人拉黑的，管理员及以下无权恢复（至少需要主人档）
  const t = String(targetId);
  if (isBlacklisted(t) && lv !== 4) {
    const by = ROLE_RANK[blacklistBy[t]] ? blacklistBy[t] : 'owner';
    if (ROLE_RANK[ar] < (by === 'admin' ? 2 : 3)) {
      return { ok: false, msg: `QQ ${t} 是被${TIER_META[by].name}拉黑的，需主人及以上才能恢复。` };
    }
  }
  if (ar === 'master') {
    // 主人可以授管理员及以下，但增删主人是所有者专属
    if (lv < 1) return { ok: false, msg: '只有所有者可以授予/取消主人。' };
    return setLevel(targetId, lv, 'master');
  }
  // 管理员：只能授予「低于自己」的档位（2 授权用户 / 3 普通 / 4 黑名单）
  if (lv < 2) return { ok: false, msg: '管理员只能设「授权用户/普通用户/黑名单」，不能授予主人或管理员。' };
  return setLevel(targetId, lv, 'admin');
}

export function listBlacklist() { refreshIfChanged(); return blacklist.slice(); }
export function listExtraOwners() { refreshIfChanged(); return extraOwners.slice(); }
export function listExtraAdmins() { refreshIfChanged(); return extraAdmins.slice(); }

// ---------- 等级变更监听（供黑名单→服务器封禁名单同步用） ----------
let levelListener = null;
/**
 * 注册"某 QQ 等级变了"的回调（index.js 用它把黑名单同步到服务器）。
 * 只保留一个监听者；传 null 可注销。回调异常不影响等级设置本身。
 */
export function setLevelListener(fn) {
  levelListener = typeof fn === 'function' ? fn : null;
}
function emitLevel(id, level) {
  if (!levelListener) return;
  try { levelListener(id, level); } catch { /* 同步失败不影响授权结果 */ }
}

// ---------- 申请 / 审批 ----------
export function requestAuth(userId) {
  const id = String(userId);
  const r = role(id);
  if (isMasterRole(r)) return { ok: true, msg: `你是${TIER_META[r].name}，无需申请。` };
  if (r === 'admin') return { ok: true, msg: '你是管理员，无需申请。' };
  if (authorized.includes(id)) return { ok: false, msg: '你已在授权列表中。' };
  if (pending.includes(id)) return { ok: false, msg: '你的申请已提交，等待主人审批。' };
  pending.push(id);
  savePending();
  return { ok: true, msg: `申请已提交，等待主人审批（QQ ${id}）。` };
}

/** 主人同意授权（同时清待审） */
export function approveAuth(userId) {
  refreshIfChanged();
  const id = String(userId);
  const i = pending.indexOf(id);
  const g = grant(id); // grant 会自动移除 pending
  return { existed: i >= 0, ...g };
}

/** 主人拒绝授权 */
export function rejectAuth(userId) {
  refreshIfChanged();
  const id = String(userId);
  const i = pending.indexOf(id);
  if (i >= 0) {
    pending.splice(i, 1);
    savePending();
    return true;
  }
  return false;
}

export function listAuthorized() { refreshIfChanged(); return authorized.slice(); }
export function listPending() { refreshIfChanged(); return pending.slice(); }
export function getOwner() { return owner; }
/** 主人2（.env BOT_OWNER_BACKUP）：未填写时返回空字符串 */
export function getMaster2() { return master2; }

init();
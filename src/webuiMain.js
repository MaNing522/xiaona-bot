// ============================================================
// webuiMain.js - 独立 Web 面板进程入口（与 Bot 核心分开启动/重启）
//
// 启动：node src/webuiMain.js（Bot 核心侧需以 WEBUI_STANDALONE=1 运行，只开内部 API）
// 面板不再直接拿 Bot 内存：状态/日志/接管/发消息/绑定写操作全部经内部 API（127.0.0.1）。
// 核心挂掉时面板照常打开，显示「核心未连接」并自动重连。
// ============================================================
import './env.js';
import path from 'path';
import { ROOT } from './paths.js';
import { logger } from './logger.js';
import { config } from './config.js';
import * as chatCfg from './chatSettings.js';
import { initBindings } from './binding.js';
import { setSendMsg } from './state.js';
import { startWebUI, setOwnerNotifier, setTrialChat, setTrialReset } from './webui.js';
import { coreCallOneBot, coreTrialChat, coreTrialReset, coreNotifyOwner } from './internalClient.js';
import { startCoreLink, probeCoreOnce } from './coreRuntime.js';

// 标记本进程为独立面板（webui.js 的各接口据此切到内部 API）
process.env.WEBUI_STANDALONE = '1';

const SAVE_DIR = process.env.SAVE_DIR || path.join(ROOT, 'data');
const cfg = config();

// 面板要读的本地数据模块（权限模块在 import 时已自动加载 data/auth.json）
chatCfg.initChatSettings(SAVE_DIR);
initBindings(SAVE_DIR, {
  maxPerQq: Number((cfg.bind && cfg.bind.maxPerQQ) || 3),
  ttlSec: Number(process.env.BIND_CAPTCHA_TTL || 300),
  unbindRetainDays: cfg.bind ? cfg.bind.unbindRetainDays : undefined,
});

// 运行时能力全部转发给 Bot 核心
setSendMsg((action, params) => coreCallOneBot(action, params));
setOwnerNotifier((msg) => coreNotifyOwner(msg));
setTrialChat((cid, text, opts) => coreTrialChat(cid, text, opts));
setTrialReset((cid) => coreTrialReset(cid));

async function main() {
  await probeCoreOnce();
  startCoreLink();
  await startWebUI();
}

main().catch((e) => {
  logger.error('❌ 独立 Web 面板启动失败:', e.message);
  process.exit(1);
});

process.on('SIGINT', () => { logger.info('\n退出。'); process.exit(0); });
process.on('SIGTERM', () => { process.exit(0); });

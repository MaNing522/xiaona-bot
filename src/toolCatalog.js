// ============================================================
// toolCatalog.js - 工具目录（按需披露）
//
// 移植自 neruva-control 的 _tool_catalog.py 思路：
//   · 系统提示只列「工具名 + 一行摘要」，省 token
//   · 完整说明与参数结构通过 tool_describe({name}) 按需获取
//   · 未授权的工具不会出现在摘要里，tool_describe 也查不到
// ============================================================

/** 工具的一句话摘要（与 AGENT_TOOLS 注册名一一对应；未列出的回退到描述首句） */
export const TOOL_SUMMARIES = {
    web_search: '联网检索外部实时信息（天气、新闻、比分、价格、软件版本等）。常识、闲聊、算数、翻译不使用',
    analyze_image: '识别本条消息附带的图片（画面内容、截图中的报错或文字）。仅当本条消息含 [图片] 时使用',
    capture_url: '给公开的 http(s) 网址截一张网页截图并发到当前会话（本机/内网地址会被拒绝）',
    mc_status: '查询 Minecraft 服务器状态与在线玩家。查询本服不填参数；查询其他服务器填写地址；查询 MC 服务器一律使用本工具，不使用 web_search',
    player_query: '查询指定玩家的游玩时长、最后在线等统计数据（来自服务器 Plan 插件）',
    player_pos: '（仅管理员）查询在线玩家的坐标与维度。坐标属于玩家隐私，仅在管理员明确要求且理由正当时使用；不得主动播报、扩散或写入长期记忆',
    mcbot_join: '使用自有的 MC 客户端（离线名 xiaona，支持寻路、挖矿、飞行）进入指定服务器',
    mcbot_leave: '退出当前连接的 MC 服务器',
    mcbot_status: '读取自有客户端状态：在线服务器、坐标、血量、背包、附近玩家、任务进度。执行任何操作前必须先读取',
    mcbot_chat: '在游戏公屏发言',
    mcbot_command: '发送服务器命令（/login、/reg、/spawn 等，自动补全前缀 /）',
    mcbot_cmd: '向 MC 客户端下达任务指令（客户端仅负责执行，决策由模型完成）：goto 坐标 / fly 坐标 / get 物品 [数量] / mine 方块 [数量] / food [单位] / collect 方块 [数量] / develop / pvp [玩家] / mace / follow / stop / xray / toss / win 查看当前界面 / click <槽位> 点击菜单项 / use <槽位> 右键手持物品。get/mine/food/goto 走 AltoClef 任务链并在后台执行，进度通过 mcbot_status 查看',
    mcbot_map: '生成附近地形的俯视地图：保存为图片并发送到当前 QQ 会话，同时返回地形摘要与画面描述（水域、岩浆、建筑、玩家）。被询问周围地形时使用',
    mcbot_mapitem: '将物品栏中的地图物品导出为图片并发送到当前 QQ 会话，同时返回地图画面（主要地形、水域、未探索比例、标记数）与视觉描述。需要小钠持有已探索的地图',
    mcbot_captcha: '将最近的登录验证码地图发送到当前 QQ 会话，并附视觉识别结果供参考。用户查看验证码时使用；必须等待用户提供数字后再通过 mcbot_command 提交，不得自行猜测',
    mcbot_hud: '读取界面信息：最近聊天、屏幕标题/动作栏、计分板、Boss 栏。服务器提示、验证码要求与任务目标均在此读取',
    mcbot_players: '查看渲染范围内玩家的距离',
    mcbot_inventory: '查看自有 MC 客户端的背包',
    ai_balance: '查询 AI 服务商账户余额（账务信息）',
    mc_command: '以服务器控制台身份执行 MC 命令（不限命令种类，仅所有者可用；和无头客户端进服是两回事，不需要玩家在线）。只对明确要求改游戏状态的人用，参数拿不准先用 mc_complete',
    mc_complete: '拉取 MC 命令补全（等同控制台按 Tab），用来确认命令名和参数写法，别靠猜',
    adjust_favor: '根据对方表现小幅调整好感度（±1~5，同一轮最多一次，不得向对方报告数值）',
    sing: '演唱 4~8 句歌曲：歌词放入 lyrics，先搜索歌词再唱（`web_search 歌名 歌词`），系统会合成语音并直接发送',
    send_reward_qr: '将赞赏码（收款二维码）图片发送到当前会话。被询问赞助、打赏或支持服务器时使用；该图片为**收款赞赏码**，不是登录码、验证码或加群码',
    remember: '把一件事写入长期记忆（自动带时间、会随时间淡忘，相关时自动想起）。一条只装一件事；可带 importance / tags / supersedes / fact_key',
    recall_memory: '按关键词检索此前保存的长期记忆（平时会自动想起相关记忆，仅需翻更早或更具体的内容时使用）',
    write_note: '将资料写入本地笔记（data/notes/），适用于清单、长文本等需要长期留存的内容（写入前需要用户确认）',
    read_note: '读取本地笔记；不填文件名时列出全部',
    sleep: '延迟一段时间后再回复（最多 30 秒）。仅当对方明确要求等待时使用，不得用于拖延正常回复',
    read_history: '拉取当前发送者更早的聊天记录（按人存储，跨群、私聊、游戏）。最近数条已自动附带在本轮上下文中，仅需更早或更完整记录时使用；不确定条数时不填 count',
    read_qzone: '查看自己最近在 QQ 空间发布的说说（仅自己发布的，不含他人的空间）。被询问空间内容、讨论发说说，或需要延续自己此前话题时使用',
    group_notice: '读取当前群的群公告（群规、活动、注意事项）。仅群聊可用，私聊与游戏内不可见',
    bot_update: '将小钠更新到 GitHub 最新代码（自动切换镜像，成功后自动重启）。仅当主人或所有者明确要求更新时使用，不得主动执行（执行前需要用户确认）',
    bot_restart: '重启小钠自身（PM2 托管时，本条回复发送后重启，数秒后恢复）。仅当对方明确要求重启、重开或卡住时使用（执行前需要用户确认）',
    bot_update_check: '仅检查不更新：查询 GitHub 是否存在新提交及更新内容，不修改代码、不重启。确认需要更新后再调用 bot_update',
    list_requests: '列出尚未处理的好友申请、进群申请和群邀请',
    answer_request: '同意或拒绝一条待处理的好友申请 / 进群申请 / 群邀请',
    tool_describe: '查看某个可用工具的完整说明与参数结构（系统提示里只列工具名和一行摘要）',
    load_skill: '加载一个已安装的技能手册（技能索引在系统提示中，按名称获取完整步骤）',
    read_file: '读取本地文件内容（最多前 5000 字符）；改动文件前先用它核对原文',
    write_file: '创建或覆盖本地文件（写入前需要用户确认）',
    edit_file: '对文件做精确文本替换（old 必须唯一匹配；修改前需要用户确认）',
    glob: '按通配符查找项目文件（如 src/**/*.js），最多 200 个',
    grep: '按正则搜索项目文本，支持 files/content/count 三种输出模式',
    run_bash: '在项目根目录执行 shell 命令（默认 30 秒超时；可后台运行并用 read_background 取输出）。毁灭性命令直接拦截，高风险命令需用户确认',
    read_background: '读取 run_bash 后台任务的输出与运行状态',
    web_fetch: '抓取公开网页/接口正文（HTML 去标签，最多 5000 字；拒绝本机与内网地址）',
    todo_write: '维护多步骤任务的待办清单（仅记录，不自动执行）',
    repo_map: '生成项目代码大纲（文件与函数/类符号列表），看新代码库先用它',
    send_face: '发送一个 QQ 小黄脸表情（id 为 QQ 表情编号，如 14=微笑、178=斜眼笑）',
    send_image: '发送图片到当前会话（公开 URL 或媒体目录里的本地文件，上限 10MB）',
    send_video: '发送视频到当前会话（公开 URL 或媒体目录里的本地文件，上限 20MB）',
    send_file: '发送文件到当前会话（公开 URL 或媒体目录里的本地文件，上限 10MB，可指定文件名）',
    send_forward: '发送合并转发聊天记录到当前会话（最多 30 条，每条可带昵称/QQ/文字）',
    send_message: '跨会话带话：给别的人/群发一条 QQ 文本消息（是否代传由模型判断，可以拒绝）',
    notify_owner: '主动私聊主人/主人档发一条消息（询问、请示、提醒；仅管理员及以上）',
};

function firstSentence(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    const m = s.match(/^(.{1,80}?)[。.！!？?]/);
    return (m ? m[1] : s.slice(0, 80)).trim();
}

function fnOf(t) {
    return t && t.function ? t.function : (t || {});
}

/** 渲染 slim 索引（每行：- 工具名：一行摘要），只包含传入的已过滤工具 */
export function renderToolIndex(tools = []) {
    const lines = [];
    for (const t of tools) {
        const fn = fnOf(t);
        if (!fn.name) continue;
        const summary = TOOL_SUMMARIES[fn.name] || firstSentence(fn.description);
        if (summary) lines.push(`- ${fn.name}：${summary}`);
    }
    return lines.join('\n');
}

/**
 * 查询某个已授权工具的完整说明 + 参数 schema。
 * 不在传入工具列表里（未授权或不存在）返回空字符串。
 */
export function describeTool(name, tools = []) {
    const want = String(name || '').trim();
    if (!want) return '';
    const t = tools.find((x) => fnOf(x).name === want);
    if (!t) return '';
    const fn = fnOf(t);
    const parts = [`工具：${fn.name}`];
    const summary = TOOL_SUMMARIES[fn.name] || firstSentence(fn.description);
    if (summary) parts.push(`摘要：${summary}`);
    if (fn.description) parts.push(`完整说明：${fn.description}`);
    parts.push(`参数结构（JSON Schema）：\n${JSON.stringify(fn.parameters || {}, null, 2)}`);
    return parts.join('\n').slice(0, 4000);
}

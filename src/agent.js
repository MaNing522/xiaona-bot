// ============================================================
// agent.js - 工具调用（function calling）agent 框架
//
// 小钠从"靠提示词标记硬解析"的伪 agent，升级为**真·工具调用**：
// 模型自己决定调哪个工具，拿到结果后再决定下一步，直到给出最终回复。
//
// 「对应身份对应调用」：每个工具声明所需的最低身份 minRole（与 permission.js 一致），
//   提示模型前**按提问者身份过滤**，模型根本看不到自己无权用的工具；
//   执行时**再校验一次**（双保险），越权调用直接拒绝。
//   身份高低：guest < authorized < admin < master(主人) < owner(所有者)
// ============================================================

import { describeTool } from './toolCatalog.js';
import { loadSkill } from './skills.js';
import { isGatedAction, requestApproval, consumeApproval, summarizeAction } from './agentApproval.js';
import { checkActionSafety, rememberStep } from './agentLessons.js';
import {
  readFileTool, writeFileTool, editFileTool, globTool, grepTool, runBashTool, readBackgroundTool,
  webFetchTool, todoWriteTool, repoMapTool,
} from './agentCodeTools.js';

/** 身份高低（数值越大越高） */
export const ROLE_RANK = { guest: 0, authorized: 1, admin: 2, master: 3, owner: 4 };

/**
 * 工具注册表。每项：
 *   minRole   最低身份要求
 *   function  OpenAI 兼容的工具定义（name/description/parameters）
 *   run(args, ctx) 实际执行，返回给模型看的字符串结果
 * ctx 由调用方（index.js）按当前会话构造，把真实能力注入进来。
 */
export const AGENT_TOOLS = [
  {
    minRole: 'guest',
    function: {
      name: 'web_search',
      description: '联网搜索**外部**实时信息。只在答案依赖此刻的外部公开信息、你凭自己不可能知道时才用：天气、新闻、赛事比分、股价汇率、票价、软件最新版本等。**任何 Minecraft 服务器的查询（自己的或别人的，只要给的是服务器地址）都不要用本工具，改用 mc_status。** 闲聊、常识、算数、翻译、写代码不要用。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词，简短、可直接喂给搜索引擎' } },
        required: ['query'],
      },
    },
    run: async (args, ctx) => ctx.search(String(args.query || '').trim()),
  },
  {
    minRole: 'guest',
    function: {
      name: 'analyze_image',
      description: '识别本条消息里图片的内容（描述画面、读截图里的文字/OCR、分析图表等）。只在**本条消息带有 [图片]**、且你确实需要知道图里是什么才能回答时才用；纯文字消息、或不用看图就能答的不要用。',
      parameters: {
        type: 'object',
        properties: { question: { type: 'string', description: '你想从图里了解什么，如「图里的文字是什么」「这张截图报的什么错」（可选）' } },
      },
    },
    run: async (args, ctx) => ctx.analyzeImage(String(args.question || '').trim()),
  },
  {
    minRole: 'guest',
    function: {
      name: 'mc_status',
      description: '查询 Minecraft 服务器状态（是否在线 / 版本 / 在线人数 / 玩家列表）。**不填 address** → 查小钠自己连着的那个服；**填 address**（如 play.example.com 或 1.2.3.4:25565）→ 查任意指定的服务器。**查任何 MC 服务器都用本工具（自己的和别人的都是），不要用 web_search。**',
      parameters: {
        type: 'object',
        properties: { address: { type: 'string', description: '要查的服务器地址（可选，如 play.example.com:25565）。不填则查小钠自己连着的服' } },
      },
    },
    run: async (args, ctx) => ctx.mcStatus(String(args.address || '').trim()),
  },
  {
    minRole: 'guest',
    // 依赖服务器装了 Plan（没装时 mod 会禁用 /bridge/player，这里同步隐藏工具）
    requires: 'plan',
    function: {
      name: 'player_query',
      description: '查询某个 Minecraft 玩家的统计数据（游玩时长、最后在线、活跃度等），数据来自服务器 Plan 插件。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '玩家游戏ID，1-16 位中英文/数字/下划线' } },
        required: ['name'],
      },
    },
    run: async (args, ctx) => ctx.playerQuery(String(args.name || '').trim()),
  },
  {
    // 玩家坐标属于隐私：只在管理员及以上才开放，避免群友互相查位置、跟踪或蹲点
    minRole: 'admin',
    function: {
      name: 'player_pos',
      description: '（仅管理员）查某个在线玩家当前的坐标（X/Y/Z）和所在维度。坐标属于玩家隐私，只在对方明确、确有正当理由时用；不要在群聊里主动扩散别人的坐标，也不要写进记忆。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '玩家游戏ID，1-16 位中英文/数字/下划线' } },
        required: ['name'],
      },
    },
    run: async (args, ctx) => {
      const name = String(args.name || '').trim();
      if (!/^[\p{L}\p{N}_]{1,16}$/u.test(name)) return '玩家名格式不对（1-16 位中英文、数字或下划线）。';
      const pos = await ctx.runCommand(`data get entity ${name} Pos`);
      let dimText = '';
      try {
        dimText = await ctx.runCommand(`data get entity ${name} Dimension`);
      } catch { /* 查不到维度不影响坐标结果 */ }
      const raw = (String(dimText || '').match(/minecraft:[a-z_]+/) || [])[0] || '';
      const label = {
        'minecraft:overworld': '主世界',
        'minecraft:the_nether': '下界',
        'minecraft:the_end': '末地',
      }[raw] || raw;
      return `${pos}${label ? `\n所在维度：${label}` : ''}`;
    },
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_join',
      description: '让小钠用自带的 MC 客户端（离线登录，默认名 xiaona，Baritone 式寻路/挖矿/飞行）进入一个服务器。地址只填域名/IP（可带 :端口），不要带 http://。已经在同一个服务器里时调用不会重连（直接回“已在里面”），所以不确定时也可以放心先 mcbot_status 看一眼再决定。被服务器踢出后不会自动重连；除非用户明确要求重进，否则不要自己再 join。',
      parameters: {
        type: 'object',
        properties: {
          address: { type: 'string', description: '服务器地址，如 play.example.com 或 1.2.3.4:25565' },
          port: { type: 'number', description: '端口，默认 25565；地址里已带端口时可不填' },
          version: { type: 'string', description: '可选，如 1.21.11；不填用客户端默认版本' },
        },
        required: ['address'],
      },
    },
    run: async (args, ctx) => ctx.mcbot.join(
      String(args.address || '').trim(),
      Number(args.port) || 25565,
      String(args.version || '').trim(),
    ),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_leave',
      description: '让小钠退出当前进入的 MC 服务器（同时停掉正在执行的任务）。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.mcbot.leave(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_status',
      description: '查看小钠 MC 客户端的状态：服务器、是否已进服、坐标、血量、饥饿、背包、附近玩家、当前任务进度。进服后先看这个。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.mcbot.status(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_map',
      description: '画一张小钠附近地形的俯视地图：自动保存成 PNG 并发到当前 QQ 会话，同时返回地形摘要（方块分布/海拔/水域），并让视觉模型看一眼画面（水、岩浆、建筑、道路、玩家位置）。用户想看地形/周围环境时用。',
      parameters: {
        type: 'object',
        properties: {
          radius: { type: 'number', description: '半径（格），8~64，默认 32；越大越慢' },
          look: { type: 'boolean', description: '是否让视觉模型描述画面，默认 true' },
        },
      },
    },
    run: async (args, ctx) => ctx.mcbotMap(Number(args.radius) || 32, args.look !== false),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_mapitem',
      description: '把小钠物品栏里的地图物品（filled_map）导出成图片并发到当前 QQ 会话，同时把画面内容交给你：占比最大的地形/水域、未探索比例、图上标记数，接了视觉模型时还有画面描述。要求小钠身上有地图、且这张图已经探索过。',
      parameters: {
        type: 'object',
        properties: {
          look: { type: 'boolean', description: '是否让视觉模型描述画面，默认 true' },
        },
      },
    },
    run: async (args, ctx) => ctx.mcbotMapItem(args.look !== false),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_captcha',
      description: '取最近的登录验证码地图（AuthMe captcha，图上画着数字），发到当前 QQ 会话，并附视觉识别结果（仅供参考）。把图给用户看，等用户告诉你验证码是多少，再用 mcbot_command 发服务器要求的命令（如 /captcha 数字）；不要自己猜数字提交。',
      parameters: {
        type: 'object',
        properties: {
          look: { type: 'boolean', description: '是否让视觉模型描述画面，默认 true' },
        },
      },
    },
    run: async (args, ctx) => ctx.mcbotCaptcha(args.look !== false),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_hud',
      description: '读小钠 MC 客户端的界面信息：最近聊天、屏幕标题/副标题/动作栏、侧边计分板、Boss 栏。服务器提示、验证码要求、任务目标都在这里，遇到看不懂的局面先调它。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.mcbotHud(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_chat',
      description: '让小钠在游戏公屏发言。要执行服务器管理命令请用 mc_command（控制台，不需要进服）。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要说的话（最多 200 字）' } },
        required: ['text'],
      },
    },
    run: async (args, ctx) => ctx.mcbot.chat(String(args.text || '').trim()),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_command',
      description: '以小钠**自己的 MC 客户端（玩家身份）**发一条玩家命令，只有在它已经进服、且命令必须由这个玩家发出时才用（如 /login、/reg、/spawn、/home、/tpa）。**服务器管理命令（tp/give/gamemode/time/weather/ban/op/setblock/data…）一律用 mc_command 走控制台，绝对不要为了跑命令去 mcbot_join 进服。**',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: '命令内容，如 /login 密码 或 spawn' } },
        required: ['command'],
      },
    },
    run: async (args, ctx) => ctx.mcbot.command(String(args.command || '').trim()),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_cmd',
      description: [
        '给小钠的 MC 客户端下任务指令（进服后使用），原样转给游戏客户端。常用：',
        'goto x y z（寻路过去）、fly x y z（鞘翅飞过去）、collect <方块> [数量]（扫描并挖矿，如 collect diamond_ore 8）、',
        'develop（自动发育：木头→石镐→铁镐→钻石套）、pvp [玩家]（打最近的/指定玩家）、mace [玩家]（重锤跳劈）、',
        'follow [玩家]（跟随）、stop（停）、xray 开/关/auto（反矿透策略）、toss [n]（丢垃圾）。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: '任务指令，如 goto 100 64 100' } },
        required: ['command'],
      },
    },
    run: async (args, ctx) => ctx.mcbot.run(String(args.command || '').trim()),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_players',
      description: '查看小钠客户端渲染范围内（默认 64 格，最多 256 格）能看到哪些玩家及距离。',
      parameters: {
        type: 'object',
        properties: { radius: { type: 'number', description: '观察半径（格），默认 64' } },
      },
    },
    run: async (args, ctx) => ctx.mcbot.nearbyPlayers(Number(args.radius) || 64),
  },
  {
    minRole: 'admin',
    function: {
      name: 'mcbot_inventory',
      description: '查看小钠 MC 客户端背包里的物品和数量。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.mcbot.inventory(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'ai_balance',
      description: '查询 AI 服务商账户余额（还剩多少钱）。属于账务信息。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_args, ctx) => ctx.balance(),
  },
  {
    minRole: 'owner',
    function: {
      name: 'mc_command',
      description: '以**服务器控制台身份**执行一条 Minecraft 命令（不是无头客户端进服，不需要任何玩家在线）。**仅所有者可用**。可以执行任何命令：tp、give、gamemode、time、ban、data merge、summon、setblock…都行。对方明确要求你改游戏状态时才用；只是好奇地问"能不能"不要执行。命令不要带前导斜杠。不确定参数写法时，先用 mc_complete 拉一次补全。',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: '要执行的服务器命令，不含前导 /，例如 "time set day" 或 "give Steve diamond 1"' } },
        required: ['command'],
      },
    },
    run: async (args, ctx) => ctx.runCommand(String(args.command || '').trim()),
  },
  {
    minRole: 'owner',
    function: {
      name: 'mc_complete',
      description: '拉取 Minecraft 命令补全（等同在服务器控制台按 Tab），返回命令名或参数的候选。**仅所有者可用**。想确认命令是否存在、参数该怎么写时用它，不要靠猜。部分输入（如 "give " 后面留空格）会列出该位置可填的内容。',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: '正在输入的命令片段，不含前导 /，例如 "g"、"give Steve "、"time set "' } },
        required: ['command'],
      },
    },
    run: async (args, ctx) => ctx.suggestCommand(String(args.command || '')),
  },
  {
    minRole: 'guest',
    function: {
      name: 'adjust_favor',
      description: '调整你对当前说话人的好感度（初始 50%，你按对方的表现累积；系统会按身份封顶，主人固定 100%）。用得克制：对方让你舒服、真诚、帮了你的忙，就小幅加（+1~+5）；对方惹你烦、冒犯、撒谎、无理取闹，可小幅减（-1~-5）。同一轮最多调一次，幅度别夸张，别为了讨好乱加。',
      parameters: {
        type: 'object',
        properties: {
          delta: { type: 'integer', description: '好感度增减量：正数加、负数减，通常 -5~+5' },
          reason: { type: 'string', description: '一句话说明为什么增减（可选，仅用于日志）' },
        },
        required: ['delta'],
      },
    },
    run: async (args, ctx) => ctx.adjustFavor(args.delta, String(args.reason || '').trim()),
  },
  {
    minRole: 'guest',
    function: {
      name: 'sing',
      description: '唱一段歌给对方听：系统会把歌声合成语音并直接发出去（QQ 聊天、网页试用有语音；游戏内没有）。歌词必须放在 lyrics；如果你记不全歌词，**先调用 web_search 搜「歌名 歌词」**，拿到歌词后再调用本工具；搜不到就直说不会唱这首，别瞎编歌词。唱 4~8 句就好，别整首唱完。歌词里不要带 emoji。',
      parameters: {
        type: 'object',
        properties: {
          song: { type: 'string', description: '歌名（可选，如《海阔天空》）' },
          lyrics: { type: 'string', description: '要唱的歌词，4~8 句；不知道就先搜索，不要瞎编。分行写也没关系，系统会合成一整行' },
        },
        required: ['lyrics'],
      },
    },
    run: async (args, ctx) => ctx.sing(String(args.lyrics || '').trim(), String(args.song || '').trim()),
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_reward_qr',
      description: '把服务器的赞赏码（收款二维码）图片发到当前聊天。用户问怎么赞助/打赏/支持服务器、或要赞赏码时用；要说明它是**收款用的赞赏码**，不是登录码、验证码或加群码。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => (ctx.sendReward ? ctx.sendReward() : '当前场景发不了图片，让对方在 QQ 群里发「#赞助」。'),
  },
  {
    minRole: 'guest',
    function: {
      name: 'remember',
      description: '把一件事记进长期记忆（以后相关时会自动想起来）。**一条只装一件事**；只记长期有价值的内容：对方明确说的重要的话、约定、喜好、状态、你们之间发生的事。不要记日常琐事，不要记重复的，也不要在回复里汇报“记下了”。时间由系统自动记录，不要自己写“今天/昨天”。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要记住的事，一句话说清（用「我」指自己，用「你」指对方）' },
          importance: { type: 'number', description: '可选 0~1：1 = 要记一辈子的事实（身份、称呼、禁忌、承诺、生日）；0.5 = 其余全部，拿不准填 0.5' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选：几个关键词，方便以后被想起来（如 ["咖啡","喜好"]）' },
          supersedes: { type: 'string', description: '可选：如果这条是在更新以前记过的一件事（状态变了），填旧那条的大意或原文片段；旧条会标成「已被取代」，不再想起来' },
          fact_key: { type: 'string', description: '可选：事实键，如 `你.身高`、`约定.见面地点`；同一个键只留最新一条。键里不要写具体值，拿不准就留空' },
        },
        required: ['text'],
      },
    },
    run: async (args, ctx) => ctx.remember({
      text: String(args.text || '').trim(),
      importance: args.importance,
      tags: args.tags,
      supersedes: args.supersedes,
      fact_key: args.fact_key,
    }),
  },
  {
    minRole: 'guest',
    function: {
      name: 'recall_memory',
      description: '按关键词检索以前记住的信息（长期记忆），用于回忆对方之前提过的事。',
      parameters: {
        type: 'object',
        properties: { keyword: { type: 'string', description: '要检索的关键词' } },
        required: ['keyword'],
      },
    },
    run: async (args, ctx) => ctx.recall(String(args.keyword || '').trim()),
  },
  {
    minRole: 'authorized',
    function: {
      name: 'write_note',
      description: '把内容写进小钠本地的文本笔记（data/notes/），以后可以用 read_note 读回来。适合保存清单、资料、约定、长文本等需要长期留存的内容；只在对方明确要求保存或确实值得存档时用，不要记录闲聊。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '笔记文件名，如「购物清单」「服务器资料」（自动补 .txt）' },
          content: { type: 'string', description: '要保存的文本内容' },
          append: { type: 'boolean', description: 'true=追加到文件末尾；false 或不填=覆盖' },
        },
        required: ['name', 'content'],
      },
    },
    run: async (args, ctx) => ctx.writeNote(
      String(args.name || '').trim(),
      String(args.content || ''),
      args.append === true,
    ),
  },
  {
    minRole: 'authorized',
    function: {
      name: 'read_note',
      description: '读取小钠本地文本笔记。不填 name 时列出所有笔记；填 name 时返回该笔记内容。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '笔记文件名（可省略；省略则列出全部笔记）' } },
      },
    },
    run: async (args, ctx) => ctx.readNote(String(args.name || '').trim()),
  },
  {
    minRole: 'guest',
    function: {
      name: 'sleep',
      description: '等一会儿再继续说（最多 30 秒）。只在确实该等的时候用：对方说“等我一下/马上回来”、需要隔一会儿再回应、或者想让节奏别太抢话。不要拿它拖正常回复。',
      parameters: {
        type: 'object',
        properties: { seconds: { type: 'number', description: '等多少秒（1~30）' } },
        required: ['seconds'],
      },
    },
    run: async (args) => {
      const sec = Math.min(30, Math.max(1, Math.round(Number(args.seconds) || 1)));
      await new Promise((r) => setTimeout(r, sec * 1000));
      return `已等待 ${sec} 秒。`;
    },
  },
  {
    minRole: 'master',
    function: {
      name: 'bot_update_check',
      description: '查看小钠的 GitHub 仓库有没有新版本、更新了哪些提交（只 fetch 对比，不改代码、不重启）。对方问"有没有更新 / 更新了啥 / 看看新版本"时先用它把结果告诉对方；对方确认更要更新，再调 bot_update。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_args, ctx) => (ctx.checkUpdate ? ctx.checkUpdate() : '当前场景不能查询更新。'),
  },
  {
    minRole: 'master',
    function: {
      name: 'bot_update',
      description: '把小钠自己更新到 GitHub 仓库的最新代码（直连失败会自动换镜像，成功后自动重启）。**只在对方是主人/所有者、且明确要求"更新/升级/拉最新代码/把你自己更新一下"时才用**；对方只是问有没有更新，用 bot_update_check 看就行，不要直接更新。不要自己主动更新，也别为了尝鲜调用。更新结果只用一两句话自然带过，不要罗列提交标题、哈希或镜像源。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_args, ctx) => (ctx.selfUpdate ? ctx.selfUpdate() : '当前场景不能更新。'),
  },
  {
    minRole: 'admin',
    function: {
      name: 'bot_restart',
      description: '重启小钠自己（PM2 托管时这条回复发完就重启，几秒后自动回来；非 PM2 环境会说明只能手动重启）。**只在对方明确要求"重启一下 / 重开 / 卡住了重启"时用**，不要自己主动重启，也别拿它当修复一切问题的第一招。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_args, ctx) => (ctx.restartSelf ? ctx.restartSelf() : '当前场景不能重启。'),
  },
  {
    minRole: 'guest',
    function: {
      name: 'read_history',
      description: '拉取你和**当前这个人**以前的聊天记录（按人存：群里、私聊、游戏里说过的话都在一处）。需要回忆之前聊过什么时用；不确定拉多少条就**不要填 count**，系统按默认值给你。不要每轮都拉。',
      parameters: {
        type: 'object',
        properties: { count: { type: 'integer', description: '拉多少条（可选；不填用默认值）' } },
      },
    },
    run: async (args, ctx) => ctx.readHistory(args.count),
  },
  {
    minRole: 'guest',
    function: {
      name: 'read_qzone',
      description: '看看你自己（小钠）最近在 QQ 空间发过的说说。有人问「你空间发了什么/最近发过啥」、聊到发说说，或你想接着自己之前的话题聊时用；这里只有你自己发的说说，不是别人的空间。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '看几条（可选，默认 8，最多 30）' } },
      },
    },
    run: async (args, ctx) => (ctx.readQzone ? ctx.readQzone(args.limit) : '当前场景看不了空间说说。'),
  },
  {
    minRole: 'guest',
    function: {
      name: 'group_notice',
      description: '读当前群的群公告（群规、活动、注意事项常写在这里）。只有在群聊里能用；私聊/游戏里会说明看不到。有人问「群公告写了什么」「群规是什么」时用。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.groupNotice(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'list_requests',
      description: '列出还没处理的好友申请、进群申请和群邀请（申请人 QQ、群号、多久之前）。有人问「谁邀请我了」「有没有邀请」「还有哪些申请没处理」时用；引用邀请卡片回复时也可以先用它确认是哪一条。',
      parameters: { type: 'object', properties: {} },
    },
    run: async (args, ctx) => ctx.requests.list(),
  },
  {
    minRole: 'admin',
    function: {
      name: 'answer_request',
      description: '同意或拒绝一条待处理的好友申请 / 进群申请 / 群邀请。target 填申请人 QQ 号、群号，或者 list_requests 里的序号（1、2…）；approve=true 同意，false 拒绝；reason 只在拒绝时有意义（会转达给对方）。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '申请人 QQ 号 / 群号 / 列表序号' },
          approve: { type: 'boolean', description: 'true=同意，false=拒绝' },
          reason: { type: 'string', description: '拒绝理由（可选，仅拒绝时生效）' },
        },
        required: ['target', 'approve'],
      },
    },
    run: async (args, ctx) => ctx.requests.answer(args.target, args.approve, args.reason),
  },
  // ---------- 代码 / 文件类 agent 工具（移植自 neruva-control 的 Neruva Code） ----------
  // 仅所有者可用（能读项目源码与 .env、执行命令）；写文件/改文件与高风险命令走审批门控。
  {
    minRole: 'owner',
    function: {
      name: 'read_file',
      description: '读取本地文件内容（最多返回前 5000 字符）。相对路径按项目根目录解析。修改任何文件前必须先 read_file 核对原文。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件路径（相对项目根，或绝对路径）' } },
        required: ['path'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = readFileTool(String(args.path || ''), cwd);
      return `文件：${r.path}（${r.n_bytes} 字节${r.truncated ? '，仅显示前 5000 字符' : ''}）\n${r.content}`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'write_file',
      description: '创建或覆盖一个本地文件（需要用户确认后才执行）。会提示模型先向用户说明并等待“确认”。目录不存在会自动创建。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对项目根，或绝对路径）' },
          content: { type: 'string', description: '要写入的完整文本内容' },
        },
        required: ['path', 'content'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = writeFileTool(String(args.path || ''), String(args.content ?? ''), cwd);
      return `已写入 ${r.path}（${r.wrote_bytes} 字节）`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'edit_file',
      description: '对文件做精确文本替换（需要用户确认后才执行）。old 必须在文件里只出现一次；不唯一或找不到会失败，需要提供更多上下文或先 read_file。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          old: { type: 'string', description: '要被替换的原文（必须唯一匹配）' },
          new: { type: 'string', description: '替换后的新文本' },
        },
        required: ['path', 'old', 'new'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = editFileTool(String(args.path || ''), String(args.old ?? ''), String(args.new ?? ''), cwd);
      return `已修改 ${r.edited}（${r.delta_bytes >= 0 ? '+' : ''}${r.delta_bytes} 字节）`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'glob',
      description: "按通配符找文件，例如 'src/**/*.js' 或 '*.md'（最多返回 200 个）。",
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'glob 模式，如 src/**/*.js' },
          dir: { type: 'string', description: '搜索目录（可选，默认项目根）' },
        },
        required: ['pattern'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = globTool(String(args.pattern || ''), String(args.dir || '.'), cwd);
      if (!r.n_matches) return '没有匹配的文件。';
      return `匹配 ${r.n_matches} 个文件${r.truncated ? '（已截断）' : ''}：\n${r.paths.join('\n')}`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'grep',
      description: '在项目里按正则搜索文本。output_mode：files（只列文件）/ content（带行号内容）/ count（每文件命中数）。适合先定位再 read_file。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式' },
          glob: { type: 'string', description: '文件名过滤（可选，如 *.js）' },
          dir: { type: 'string', description: '搜索目录（可选，默认项目根）' },
          output_mode: { type: 'string', description: 'files | content | count（默认 files）' },
        },
        required: ['pattern'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = grepTool(String(args.pattern || ''), {
        dir: String(args.dir || '.'),
        glob: String(args.glob || ''),
        output_mode: String(args.output_mode || 'files'),
        cwd,
      });
      return `搜索「${String(args.pattern || '')}」（${r.output_mode}，${r.n_lines} 条）：\n${r.matches || '（无匹配）'}`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'run_bash',
      description: '在项目根目录执行一条 shell 命令（默认 30 秒超时）。background=true 用于长任务，返回 task_id 后用 read_background 查看输出。毁灭性命令会被直接拦截；git push/reset、rm -r、sudo 等高风险命令需要用户确认。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'shell 命令' },
          background: { type: 'boolean', description: '是否后台运行（默认 false）' },
        },
        required: ['command'],
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = runBashTool(String(args.command || ''), { background: args.background === true, cwd });
      if (r.background) return `已在后台启动：task_id=${r.task_id}（用 read_background 查看输出）`;
      const parts = [`退出码：${r.returncode}`];
      if (r.stdout) parts.push(`stdout:\n${r.stdout}`);
      if (r.stderr) parts.push(`stderr:\n${r.stderr}`);
      if (!r.stdout && !r.stderr) parts.push('（没有输出）');
      return parts.join('\n');
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'read_background',
      description: '读取 run_bash background:true 启动的后台任务输出（最近若干行）与运行状态。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'run_bash 返回的 task_id' },
          tail_lines: { type: 'number', description: '查看最后多少行（默认 50，最多 200）' },
        },
        required: ['task_id'],
      },
    },
    run: async (args) => {
      const r = readBackgroundTool(String(args.task_id || ''), Number(args.tail_lines) || 50);
      return `[${r.task_id}] ${r.running ? '运行中' : `已结束（退出码 ${r.returncode}）`}\n${r.tail || '（暂无输出）'}`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'web_fetch',
      description: '抓取一个公开网页/接口的正文（HTTP/HTTPS，最多返回 5000 字；HTML 会去掉脚本样式与标签）。本机与内网地址会被拒绝。需要搜索实时信息时仍优先用 web_search。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '要抓取的 http(s) 地址' } },
        required: ['url'],
      },
    },
    run: async (args) => {
      const r = await webFetchTool(String(args.url || '').trim());
      return `URL: ${r.url}\nHTTP ${r.status}（${r.content_type}）${r.truncated ? '（已截断到 5000 字）' : ''}\n${r.text}`;
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'todo_write',
      description: '为多步骤任务维护一个待办清单（仅记录当前任务的步骤与进度，不会自动执行）。status 可选 pending / in_progress / completed。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                content: { type: 'string' },
                status: { type: 'string' },
              },
              required: ['content'],
            },
          },
        },
        required: ['items'],
      },
    },
    run: async (args) => {
      const r = todoWriteTool(args.items);
      const lines = r.items.map((it) => `- [${it.status}] ${it.content}`).join('\n');
      return `已更新任务清单（${r.n} 项）：\n${lines || '（空）'}`;
    },
  },
  {
    minRole: 'owner',
    function: {
      name: 'repo_map',
      description: '生成项目代码大纲：列出文件与函数/类符号（每个文件一行符号），在新代码库里先看它比盲读文件更快。',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '目录（可选，默认项目根）' },
          max_files: { type: 'number', description: '最多扫描多少文件（默认 60，最多 200）' },
        },
      },
    },
    run: async (args, ctx) => {
      const cwd = (ctx && ctx.codeCwd) || undefined;
      const r = repoMapTool(String(args.dir || '.'), { maxFiles: Number(args.max_files) || 60, cwd });
      return `项目大纲（${r.n_files} 个文件，${r.n_symbols} 个符号${r.truncated ? '，已截断' : ''}）：\n${r.summary || '（没找到识别到的符号）'}`;
    },
  },
  // ---------- 富媒体发送 / 主动私聊主人 ----------
  {
    minRole: 'guest',
    function: {
      name: 'send_face',
      description: '发送一个 QQ 小黄脸表情到当前会话（想用表情回应时用）。id 是 QQ 表情编号，如 14=微笑、178=斜眼笑、179=doge；一次一个。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'QQ 表情编号（0-999），如 14、178' } },
        required: ['id'],
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendFace) return '当前场景发不了 QQ 表情（只有 QQ 聊天里可以）。';
      return ctx.sendFace(args.id);
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_image',
      description: '发送一张图片到当前会话。url 传公开图片地址（http/https）；file 传本地媒体路径（只能从 media/、web/assets/、data/media/、data/maps/、data/mcbot/ 读取，上限 10MB）。用于发图片/表情包，不要只在正文里假装发了图。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '公开图片 URL（与 file 二选一）' },
          file: { type: 'string', description: '本地图片路径（与 url 二选一）' },
        },
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendRichImage) return '当前场景发不了图片（只有 QQ 聊天里可以）。';
      return ctx.sendRichImage({ url: args.url, file: args.file });
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_video',
      description: '发送一个视频到当前会话。url 传公开视频地址，或 file 传媒体目录里的本地视频（上限 20MB；更大的请用 url）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '公开视频 URL（与 file 二选一）' },
          file: { type: 'string', description: '本地视频路径（与 url 二选一）' },
        },
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendRichVideo) return '当前场景发不了视频（只有 QQ 聊天里可以）。';
      return ctx.sendRichVideo({ url: args.url, file: args.file });
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_file',
      description: '发送一个文件到当前会话（可选 name 指定显示的文件名）。url 传公开文件地址，或 file 传媒体目录里的本地文件（上限 10MB；更大的请用 url）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '公开文件 URL（与 file 二选一）' },
          file: { type: 'string', description: '本地文件路径（与 url 二选一）' },
          name: { type: 'string', description: '显示的文件名（可选，默认用原文件名）' },
        },
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendRichFile) return '当前场景发不了文件（只有 QQ 聊天里可以）。';
      return ctx.sendRichFile({ url: args.url, file: args.file, name: args.name });
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_forward',
      description: '发送合并转发聊天记录到当前会话（群聊/私聊均可，最多 30 条）。messages 是数组，每条 {name?: 昵称, qq?: 5-14位QQ号, text: 内容}；qq 省略时用机器人自己。用于把整理好的多段聊天记录/引述做成卡片发出，不要只在正文里贴原文。',
      parameters: {
        type: 'object',
        properties: {
          messages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '显示昵称（可选）' },
                qq: { type: 'string', description: '发送者 QQ 号（可选，5-14 位数字）' },
                text: { type: 'string', description: '这一条的内容' },
              },
              required: ['text'],
            },
          },
        },
        required: ['messages'],
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendRichForward) return '当前场景发不了合并转发（只有 QQ 聊天里可以）。';
      return ctx.sendRichForward(args.messages);
    },
  },
  {
    minRole: 'guest',
    function: {
      name: 'send_message',
      description: '给别的人或别的群发一条 QQ 文本消息（跨会话带话：有人让你「叫一下某某」「帮我带句话」「给他留个言」时用）。target 写对方 QQ 号（私聊）或「群+群号」（群聊）。发不发由你判断：来意正当（传话、提醒、叫个人）就发；像广告、骚扰、打探别人隐私、要你替人反复催话的，直接拒绝并把理由告诉请求人，不必勉强代传。同一会话 10 分钟最多 3 条。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '收件人：QQ 号（私聊），或 群+群号（如 群123456789）' },
          message: { type: 'string', description: '要带过去的内容（纯文本，最多 500 字）' },
        },
        required: ['target', 'message'],
      },
    },
    run: async (args, ctx) => {
      if (!ctx.sendTo) return '当前场景不能给别人发消息（只有 QQ 聊天里可以）。';
      return ctx.sendTo({ target: args.target, message: String(args.message || '') });
    },
  },
  {
    minRole: 'admin',
    function: {
      name: 'notify_owner',
      description: '主动给主人/主人档发一条 QQ 私聊消息（询问、请示、提醒主人）。只在确实需要主人决定或告知主人时使用，不得用来刷屏或闲聊。',
      parameters: {
        type: 'object',
        properties: { message: { type: 'string', description: '要发给主人的内容（简洁说明来意）' } },
        required: ['message'],
      },
    },
    run: async (args, ctx) => {
      if (!ctx.notifyOwner) return '当前场景不能给主人发主动消息。';
      return ctx.notifyOwner(String(args.message || '').trim());
    },
  },
  {
    // 工具目录按需披露：系统提示只列一行摘要，完整说明用本工具查（neruva-control 同款设计）
    minRole: 'guest',
    function: {
      name: 'tool_describe',
      description: '查看某个可用工具的完整说明与参数结构。系统提示的【可用工具】里只列工具名与一行摘要；需要确认参数或用法时用本工具读取完整说明，不会执行目标工具。只接受当前身份有权使用的工具名。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '工具名（如 web_search）' } },
        required: ['name'],
      },
    },
    run: async (args, ctx) => (ctx.describeTool ? ctx.describeTool(args.name) : '请在 agent 工具循环中使用 tool_describe。'),
  },
  {
    // 技能手册按需加载：只把「名字：一行摘要」放进系统提示，正文用本工具读取
    minRole: 'admin',
    function: {
      name: 'load_skill',
      description: '加载一个已安装技能手册的完整步骤。系统提示的【可用技能】会列出技能名和一行摘要；遇到匹配当前任务的技能时先调用本工具读取正文再照做，不要凭名字臆测内容。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '技能名（技能文件名去掉 .md）' } },
        required: ['name'],
      },
    },
    run: async (args) => {
      const name = String(args.name || '').trim();
      const body = loadSkill(name);
      if (body) return `技能「${name}」：\n${body}`;
      return `没有找到技能「${name}」。请按系统提示【可用技能】里的名字重试；没有合适技能就直接用现有工具处理。`;
    },
  },
];

/**
 * 按身份取出可用的工具定义（已过滤 + 转为 OpenAI 格式）。
 * @param {string} role guest | authorized | admin | owner
 * @param {object} [caps] 服务器能力位（来自 /bridge/status）：{ plan: boolean }
 *   plan=false 时隐藏依赖 Plan 的工具（player_query），避免模型去调一个必然失败的接口。
 *   不传 caps（或字段缺失）按"可用"处理，保持旧行为。
 * @returns {Array} OpenAI 兼容的 tools 数组
 */
export function toolsForRole(role, caps = {}) {
  const rank = ROLE_RANK[role] ?? 0;
  return AGENT_TOOLS
    .filter((t) => rank >= (ROLE_RANK[t.minRole] ?? 0))
    .filter((t) => !t.requires || caps[t.requires] !== false)
    .map((t) => ({ type: 'function', function: t.function }));
}

/** 已经取消就立刻抛错，让整轮 agent 尽快收尾（不再继续请求模型/工具） */
function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    const e = new Error('本轮已取消');
    e.name = 'AbortError';
    throw e;
  }
}

/** 给一个 Promise 套上"取消即拒绝"，避免卡住的工具把整轮对话拖死 */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const e = new Error('本轮已取消');
      e.name = 'AbortError';
      reject(e);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/**
 * 工具调用循环：反复"让模型决策 → 执行工具 → 回灌结果"，直到模型给出最终文字回复。
 *
 * @param {object} opts
 * @param {Array}  opts.messages   初始消息（含 system + user），会被就地追加
 * @param {Array}  opts.tools      可用的工具定义（已按身份过滤）
 * @param {Function} opts.chat     (body) => {content, tool_calls}
 * @param {object} opts.ctx        工具执行上下文（供各工具 run 使用）
 * @param {number} [opts.maxSteps] 最多循环几步（防止死循环），默认 24
 * @param {Function} [opts.onTool] 每次调用工具时的回调（日志用）
 * @param {Function} [opts.onToolResult] 每次拿到工具结果时的回调 (name, text, ok)（日志用）
 * @param {Function} [opts.steer]  引导：每次请求模型前调用，返回期间用户新发的消息（[{role,content}]），
 *                                 直接追加进当前对话——正常 agent 的 steering，而不是排队等下一轮。
 * @returns {Promise<string>} 模型最终的文字回复
 */
export async function runAgentLoop({ messages, tools, chat, ctx, maxSteps = 24, onTool, onToolResult, signal, steer }) {
  // AI 自己中途发出去的话（唱歌/图片/旁白，由 ctx.noteSent 收集进 ctx.ownSaid）：
  // 下一次请求模型前回灌成 assistant 消息，让它知道自己已经发过什么，别重复或自相矛盾。
  const drainSaid = () => {
    const q = ctx && ctx.ownSaid;
    if (!Array.isArray(q) || !q.length) return;
    const said = q.splice(0).map((s) => String(s || '').trim()).filter(Boolean).join('\n');
    if (said) messages.push({ role: 'assistant', content: said });
  };

  // 引导：模型正在思考/跑工具时用户又发消息，不打断当前请求（模型调用无法中途插话），
  // 而是赶在下一次请求模型前把它追加成新的 user 消息，让模型把最新输入一起考虑。
  const pullSteer = async () => {
    if (!steer) return 0;
    throwIfAborted(signal);
    const extra = await raceAbort(Promise.resolve(steer()), signal);
    if (!Array.isArray(extra)) return 0;
    let n = 0;
    for (const m of extra) {
      if (m && m.role && m.content) {
        messages.push(m);
        n += 1;
      }
    }
    return n;
  };

  let toolFailed = false

  for (let step = 0; step < maxSteps; step += 1) {
    throwIfAborted(signal);
    await pullSteer();
    drainSaid();
    const msg = await raceAbort(chat({ messages, tools }), signal);
    const calls = msg && msg.tool_calls;
    if (!calls || !calls.length) {
      // 模型刚要给出最终答复，用户又发来了新消息：这份回答已经过时，
      // 先把它记进对话，补上新消息后再让模型重答一轮（而不是回一句没看到新消息的话）。
      const late = await pullSteer();
      if (late) {
        if (msg && msg.content) messages.push({ role: 'assistant', content: msg.content });
        continue;
      }
      const text = (msg && msg.content) || '';
      // 工具失败后模型什么都没说：不能让它悄悄吞掉，逼它用一句话把失败告诉用户
      if (!String(text).trim() && toolFailed) {
        if (msg && msg.content) messages.push({ role: 'assistant', content: msg.content });
        messages.push({
          role: 'user',
          content: '（系统提示）刚才的工具调用失败了。请用你自己的话，用一句自然的话告诉对方这次没办成、原因是什么、接下来你打算怎么办；不要假装成功，也不要沉默。',
        });
        drainSaid();
        const retry = await raceAbort(chat({ messages, tools: [] }), signal).catch(() => null);
        return (retry && retry.content) || '';
      }
      return text;
    }

    // 助手这一轮只发起工具调用（可能同时多条），先原样记入，再逐条执行。
    // 注意：这里的 content 是模型的**内部旁白**，不发给用户——真正的 agent 应该
    // 在思维链里把工具跑完，再拿最终结果统一回话，而不是先发一句"我查一下"。
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (const call of calls) {
      throwIfAborted(signal);
      const name = call.function && call.function.name;
      let out;
      try {
        out = await raceAbort(execTool(name, call.function && call.function.arguments, ctx, tools, onTool), signal);
      } catch (e) {
        // 兜底：execTool 自己已经会兜住异常，这里再保险一层，绝不让工具问题中断循环
        out = {
          ok: false,
          text: `工具 ${name} 执行失败：${e && e.message ? e.message : e}。请把这次失败用一句自然的话告诉对方，别装作成功。`,
        };
      }
      if (!out || out.ok === false) toolFailed = true;
      // 工具结果必须始终回灌给模型（成功/失败都要），哪怕空字符串也补一句，
      // 否则有的服务商会对空的 tool 消息报错，整轮回复就断了
      const content = String((out && out.text) ?? '').trim() || '（工具执行完成，但没有返回内容）';
      // 把工具回给模型的内容也交给调用方记日志（截断在外部做）
      if (onToolResult) {
        try { onToolResult(name, content, !(out && out.ok === false)); } catch { /* 日志失败不影响主流程 */ }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }
  // 步数用完但工具结果还没被模型消化：禁用工具再来一轮，让它基于结果作答，而不是直接吞掉
  try {
    throwIfAborted(signal);
    await pullSteer();
    drainSaid();
    const final = await raceAbort(chat({ messages, tools: [] }), signal);
    return (final && final.content) || '';
  } catch {
    return '';
  }
}

/**
 * 判定"这条是否要跳过不回复"（只在允许跳过时生效）。
 * 允许跳过时从严：只有明确写了【REPLY:是】才回。**但调过工具=明确在办事，必须放行**——
 * 括号可能是中文【】也可能是英文[]（元数据行用的是[]），两种都认。
 * 否则模型去查了服务器、却因为没写标记被当成"不是在叫我"吞掉。
 * @param {string} reply    模型最终回复
 * @param {boolean} allowSkip 是否启用"判断要不要接话"
 * @param {boolean} usedTool  本轮是否调用过工具
 */
export function decideSkip(reply, allowSkip, usedTool) {
  const s = String(reply || '');
  // 模型自己明确写了【REPLY:否】= 它不想接话：任何场合都尊重，别逼它硬回一句
  // （被 @ 时 allowSkip=false，但它照样可能写"否"，以前会被剥成空串再兜底成"没听懂"）
  const no = /[【[]\s*REPLY\s*[:：]\s*(否|NO|no|false|0)\s*[】\]]/.test(s);
  if (no && !usedTool) return true;
  if (!allowSkip) return false;
  const yes = /[【[]\s*REPLY\s*[:：]\s*(是|YES|yes|true|1)\s*[】\]]/i.test(s);
  return !yes && !usedTool;
}

/**
 * 一轮完整的 agent 回合（所有 AI 能力共用这一个内核）：
 * 跑工具循环 → 解析【REPLY】/【VOICE】标记 → 决定是否跳过。
 * 正常回复、识图、空间文案…都调用这里，区别只在 messages / tools / chat 适配器。
 *
 * @param {object} opts
 * @param {Array}  opts.messages  初始消息（含 system + user），会被就地追加
 * @param {Array}  [opts.tools]   可用工具（已按身份过滤）
 * @param {Function} opts.chat    (body) => {content, tool_calls}；可以是主模型，也可以是视觉/自定义后端适配器
 * @param {object} [opts.ctx]     工具执行上下文
 * @param {number} [opts.maxSteps] 最多循环几步，默认 24
 * @param {boolean} [opts.allowSkip] 是否允许用【REPLY:是】判定"这条不接"
 * @param {Function} [opts.onTool] 工具调用回调（日志用）
 * @param {Function} [opts.onToolResult] 工具结果回调 (name, text, ok)（日志用）
 * @param {Function} [opts.steer] 引导回调：每次请求模型前拉取用户新消息（见 runAgentLoop）
 * @returns {Promise<{reply:string, wantVoice:boolean, skip:boolean}>}
 */
export async function runAgentReply({ messages, tools = [], chat, ctx = {}, maxSteps = 24, allowSkip = false, onTool, onToolResult, signal, steer }) {
  let usedTool = false;
  const raw = await runAgentLoop({
    messages,
    tools,
    chat,
    ctx,
    maxSteps,
    signal,
    onToolResult,
    steer,
    // 调过工具 = 明确在办事，即使没写【REPLY:是】也不能被跳过（见 decideSkip）
    onTool: (name, args) => { usedTool = true; if (onTool) onTool(name, args); },
  });

  const skip = decideSkip(raw, allowSkip, usedTool);
  let text = String(raw || '');
  text = text.replace(/[【[]\s*REPLY\s*[:：][^】\]]*[】\]]/g, '');

  let wantVoice = false;
  const voiceMatch = text.match(/[【[]\s*VOICE\s*[:：]\s*(YES|NO|是|否)\s*[】\]]/i);
  if (voiceMatch) wantVoice = /^(YES|是)$/i.test(voiceMatch[1]);
  text = text.replace(/[【[]\s*VOICE\s*[:：][^】\]]*[】\]]/gi, '');

  return { reply: text.trim(), wantVoice, skip };
}

/** 执行单个工具：校验身份（工具是否在允许列表里）→ 解析参数 → 审批门控 → 运行 → 返回文本结果 */
async function execTool(name, rawArgs, ctx, allowedTools, onTool) {
  const def = AGENT_TOOLS.find((t) => t.function.name === name);
  // 双保险：不在"该身份可用列表"里的工具一律拒绝（模型理论上看不到，但也防它硬编名字）
  if (!def || !allowedTools.some((t) => t.function.name === name)) {
    return { ok: false, text: `拒绝：你没有权限调用工具 ${name}。把这件事用一句自然的话告诉对方，别装作已经做了。` };
  }
  let args;
  try {
    args = JSON.parse(rawArgs || '{}');
  } catch {
    args = {};
  }
  if (!args || typeof args !== 'object') args = {};

  // 工具目录：按需返回完整说明/参数结构（只查当前身份可用的工具）
  if (name === 'tool_describe') {
    if (onTool) onTool(name, args);
    const target = String(args.name || '').trim();
    const desc = describeTool(target, allowedTools);
    if (!desc) {
      return { ok: false, text: `没有找到可用工具「${target}」。只能查询当前身份可用的工具，名称见系统提示【可用工具】。` };
    }
    return { ok: true, text: desc };
  }

  // 审批门控：写文件 / 自更新重启 / 高危控制台命令，第一次只登记待确认，不执行
  if (ctx && ctx.approvalKey && isGatedAction(name, args)) {
    if (!consumeApproval(ctx.approvalKey, name, args)) {
      requestApproval(ctx.approvalKey, name, args);
      if (onTool) onTool(name, args);
      return {
        ok: false,
        text: `需要用户确认：操作「${summarizeAction(name, args)}」属于高风险动作，本轮没有执行。请用一句自然的话向对方说明将要做什么，并请对方回复“确认”后再做；不要假装已经完成。`,
      };
    }
  }

  // 历史失败经验：同工具+同参数以前失败过，先给模型一个提醒（不阻止执行）
  const lessonCtx = ctx && ctx.taskText ? ctx : null;
  const warned = lessonCtx
    ? checkActionSafety({ taskText: lessonCtx.taskText, taskClass: lessonCtx.taskClass, app: lessonCtx.app, tool: name, args })
    : null;
  const warnPrefix = warned ? `⚠️ 以往同类操作失败过：${warned.text}。请先核实参数与前提，别原样再撞一次。\n` : '';

  try {
    if (onTool) onTool(name, args);
    const out = await def.run(args || {}, ctx);
    return { ok: true, text: `${warnPrefix}${String(out ?? '')}`.slice(0, 4000) };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (lessonCtx) rememberStep({ taskText: lessonCtx.taskText, taskClass: lessonCtx.taskClass, app: lessonCtx.app, tool: name, args, ok: false, error: msg });
    // 失败原因照实回灌给模型，由它组织成人话发给用户（不要在这里直接甩给用户）
    return {
      ok: false,
      text: `${warnPrefix}工具 ${name} 执行失败：${msg}。请把这次失败用一句自然的话告诉对方，并说明接下来怎么办；不要假装成功。`,
    };
  }
}

# 小钠 QQ 机器人 · xiaona-bot

> 专门为简幻欢所适配，而非自己定义

![专门为简幻欢所适配，而非自己定义](./docs/jianhuanhuan.png)

> **长期记忆模块来源**：`src/fishMemory/`（核心引擎、`词典.txt`、`词频.txt`）派生自 [**Yuuyuko-uu/dsh-fish-memory**](https://github.com/Yuuyuko-uu/dsh-fish-memory)，原作者 **Yuuyuko-uu**，按「Yuuyuko-uu 插件许可 1.2」使用（全文见 [src/fishMemory/LICENSE](./src/fishMemory/LICENSE)）；该部分及其修改继续适用同一许可。改动：去掉 DSH 插件宿主 / Web UI / 档案导入 / 自动扩词 / 自更新，改为接入小钠的 `memory.js`、`remember` 工具与每轮按当前消息召回。详见 [src/fishMemory/NOTICE.md](./src/fishMemory/NOTICE.md)。

基于**真实 QQ 账号**的群聊机器人，外加一个 **Minecraft Fabric 服务端模组**，把 QQ 群和游戏内聊天双向打通。

- **机器人主机（Windows 桌面，或 Linux 服务器）**：QQ 登录（SnowLuma / NapCat 的 OneBot11 网关）、AI 回复、联网搜索、语音、网页控制面板、QQ ↔ 游戏ID 绑定、完整的命令系统。各设备分工见下方「不同设备分工」。
- **服务端（Paper / Leaves 1.21.11）**：插件版 `xiaona-folia`（现役）把游戏事件（聊天 / 进出服 / 死亡 / 成就）推给本机，接收本机投递的文本；**与 MC 共用同一个端口**（端口复用），即使服务商只放行一个端口也能用。Fabric 版 `xiaona-mod` 保留，接口完全一致。
- **登录服（Paper 1.21.11）**：`login-lobby-plugin` 负责大厅物品与交互限制，`login-name-agent` 放开原版用户名校验，支持中文游戏ID。

> 本仓库不含 SnowLuma 本体（体积大，已在 `.gitignore` 中排除），需自行下载后放到 `snowluma/` 目录（当前使用 **2.1.1**；lite 包即可，因为启动器始终用系统 Node 跑 `index.mjs`，不依赖完整版内置的 node.exe）；它依赖**桌面 QQ 客户端**，并且只能扫码登录。

---

## 系统架构

```
        QQ 群 / 私聊                          游戏内玩家
             │                                     │
             ▼                                     ▼
   SnowLuma (OneBot11, ws://127.0.0.1:3001)   服务端桥（xiaona-folia / xiaona-mod）
             │                                     │
             └──────────────┬──────────────────────┘
                            ▼
                   本机 Node 机器人（src/index.js）
                   ├─ AI 回复（DeepSeek）+ 记忆
                   ├─ 联网搜索 / 语音
                   ├─ 命令系统 / 定时任务 / 权限
                   ├─ 网页控制面板 :80 (HTTP，可选 HTTPS)
                   └─ 加签 HTTP + SSE  ◄──►  服务端桥（端口复用，共用一个对外端口）
```

- QQ 与 AI **全部在机器人主机运行**；MC 服务端只运行一个轻量桥。
- 机器人主机 ↔ MC 服务端之间用 **HMAC-SHA256 签名**通信（时间戳 + nonce 防重放）。

### 不同设备分工

| 设备 / 位置 | 跑什么 | 负责 | 端口与连接 | 不负责 |
|---|---|---|---|---|
| **QQ 设备**（Windows 桌面，或 Linux 上的 SnowLuma / NapCat 容器） | 桌面 QQ + SnowLuma（OneBot11 网关） | 登录机器人 QQ、收发 QQ 消息，把消息通过 OneBot11 WS 推给机器人 | OneBot WS 默认 `127.0.0.1:3001`，只给同机机器人连（Linux 容器也只映射到 `127.0.0.1`） | 不跑 AI / 记忆 / 命令 / 绑定，不连 MC 服务器 |
| **机器人主机（Bot 核心）**（`start.js` / `src/index.js` 所在机器） | AI Agent、记忆（鱼的记忆）、命令与权限、绑定、QQ 空间、语音/ASR、定时任务、MC 桥客户端、内部 API | 全部业务逻辑与数据权威：收到 OneBot 事件 → 调模型/工具 → 回消息；通过加签 HTTP + SSE 与 MC 服务端桥互通；给独立 Web 面板提供内部 API | 仅监听本机回环：内部 API `127.0.0.1:3100`（令牌鉴权）；主动连 OneBot `ws://127.0.0.1:3001`；主动连 MC 服务端 `MC_BRIDGE_URL` | 不做 QQ 登录（交给 QQ 设备）；不直接承接公网浏览器访问（浏览器入口归 Web 面板/反代） |
| **Web 面板进程**（默认与 Bot 核心同进程；`WEBUI_STANDALONE=1` 时为独立 `src/webuiMain.js`） | 登录鉴权、静态页面与 BFF 接口；独立模式下经内部 API 访问 Bot 核心 | 浏览器入口：服务器主页 `/`、控制台 `/console`、网页 QQ `/qq`、热力图 `/heatmap`、我的账号 `/me`、管理 `/admin`、PCL 主页 `/pcl/Homepage.xaml`、健康检查 `/health`；独立进程重启不影响 Bot，Bot 重启时面板仍在线并自动重连 | 对外：`WEBUI_PORT`（默认 80，HTTPS 443 或自定）；对内：`http://127.0.0.1:3100` + `X-Xiaona-Internal` 令牌 | 不直接读写 Bot 内存；不跑 QQ 登录、AI、MC 桥；不要把 3001/5099/3100 暴露到公网 |
| **管理员/玩家浏览器（电脑或手机）** | 浏览器页面 | 查看服务器主页与在线玩家、登录后管理权限/绑定/会话/热力图、网页 QQ 与网页直聊 | 只访问 Web 面板地址（公网/反代/隧道都行） | 不直连 OneBot（3001）、内部 API（3100）或 MC 端口 |
| **MC 主服**（Paper / Leaves 1.21.11，如简幻欢面板服） | 服务端插件 `xiaona-folia`（现役）或 Fabric 模组 `xiaona-mod`；启用端口复用时还有 `portmux.jar` | 把游戏内聊天/进出服/死亡/成就经 SSE 推给机器人；接收机器人注入文本、执行控制台命令；提供白名单/绑定计分板/热力图/封禁/Plan/PluxLogin 等服务器侧能力 | 对玩家：MC 端口（端口复用下 HTTP 面板/桥与 MC 共用同一对外端口）；对机器人：同端口的加签 HTTP 桥 + SSE，只接受机器人主动连入 | 不跑 AI、不存 QQ/记忆/绑定/权限（权威数据都在机器人主机；服务端只做缓存/同步） |
| **MC 登录服**（Paper 1.21.11 / Velocity 前置） | `login-lobby-plugin`（大厅物品与交互限制）、`login-name-agent`（放开中文游戏ID校验）等 | 玩家进服大厅流程、登录服校验 | 玩家登录入口，按部署脚本与主服 / Velocity 对接 | 不跑 QQ 机器人；不承担 QQ ↔ 游戏桥 |
| **（规划中，尚未实现）异机 Hub 中继** | 公网可达的轻量 WSS Hub | 让家里无公网 IP 的 Bot 核心/面板主动外连，从任意设备访问 | 浏览器/Web ↔ Hub WSS/HTTPS；Bot ↔ Hub 主动外连 | 当前未实现；现阶段跨机访问请用 IPv6、反向代理或 Tailscale/内网穿透 |

**常见部署形态**

- **默认单机（Windows / Linux 均可）**：QQ 桌面（或 SnowLuma 容器）+ Bot 核心（默认内嵌 Web 面板）+ ASR 在同一台机器人主机；MC 主服/登录服在简幻欢等另一台机器；管理员用浏览器访问机器人主机的面板。
- **同机拆进程（可选）**：仍在一台机器人主机，但 Bot 核心（`WEBUI_STANDALONE=1`）与 Web 面板（`node src/webuiMain.js`）分开跑（可用 `pm2 start ecosystem.config.cjs`）。Bot 重启不影响面板，面板重启不影响 QQ/机器人；两者通过本机 `127.0.0.1:3100` 内部 API 通信。
- **Linux 生产**：SnowLuma 用官方 Docker 容器（3001 只绑 `127.0.0.1`）+ Bot 核心/Web 面板/ASR 在云服务器，MC 主服/登录服仍在简幻欢；玩家只连 MC 端口，管理员浏览器访问面板（建议 HTTPS/反代）。
- **当前跨设备限制**：内部 API 只监听 `127.0.0.1`，因此拆出的 Web 面板必须与 Bot 核心**同机**；要把面板放到另一台设备，需先做反向代理/隧道（未来由 Hub 中继承担），不要把 3100/3001/5099 开到公网。
- **数据放在哪**：`.env`、`prompt.txt`、`data/`（记忆、绑定、权限、会话设置、日志、内部令牌）都在机器人主机本地，不入库；MC 服务端自己的 `config/xiaona/config.json` 放桥密钥/端口/功能开关，热力图随存档存 `<存档>/data/xiaona-heatmap.json`。独立 Web 面板与 Bot 核心共享同一台机器上的 `data/`，写操作经内部 API 落到 Bot 核心，共享 JSON 有 mtime 自动重读。

---

## 功能特性

- **AI 对话**：群聊 @ 或含「小钠」关键词触发；私聊直接对话；记忆按人存（跨群通用、带来源群标注），支持联网搜索。
- **唤起会话**：被叫到之后，接下来即使没有 @ 也没提名字，也会继续判断有没有在跟它说话（像真人被叫住后会接着聊）。额度：首先唤起的人多接几条，别人插嘴只接一条；用完自动回到"不叫不理"。
- **联网搜索**：默认走 DeepSeek 模型内置服务端工具（`deepseek_web_search`，复用 `AI_API_KEY`），也可在网页全局设置切换百度智能搜索（千帆 ai_search）/ 自定义接口；小钠自己判断何时需要搜索（无手动命令）。
- **QQ ↔ 游戏ID 绑定**：**只能在桥接群**里发 `#绑定 <游戏ID>`（其他群和私聊都不行），过图形验证码即可把群里消息转发进游戏（每人最多 3 个）。
- **游戏桥**：双向聊天转发、进出服/死亡/成就提示、游戏图片转 QQ 真图、公聊限速与重复内容屏蔽。
- **网页控制面板**：HTTP（默认，可选 HTTPS）+ 登录鉴权 + 图形验证码 + 登录限速；可查看状态、管理权限、以机器人身份发消息、开关功能、人工接管。「全局设置」管默认参数，「会话设置」只改单个群/私聊。
- **网页直聊（需登录）**：`/trial` 已改为 302 跳转 `/qq`，不再提供免登录试用；登录后按**所有者**身份跟小钠直聊（套用 `BOT_OWNER` 信息），支持 `#命令`、语音与**流式逐字输出**；`/qq` 页面里置顶的「小钠」会话是同一套身份与历史。
- **老旧浏览器兼容**：不支持 `async` / `?.` / `??` / `fetch` 的老浏览器自动跳到 `/legacy` 精简页（状态 / 登录 / 网页直聊），现代浏览器照常使用完整面板。
- **命令系统**：`#帮助` 分类菜单，覆盖绑定、记忆、群管、定时、主人、工具等。
- **文字转语音**、**MC 服务器状态查询**、**定时提醒/定时禁言**。
- **QQ 空间自动说说**：按 1~7 天随机间隔发说说，每发 N 条自评一条；有人评论你的说说时在动态下回复。间隔、频率、查看权限、风格都在网页「全局设置」里调。
- **AI 本地笔记**：AI 可用 `write_note` / `read_note` 把资料写进 `data/notes/*.txt`，之后按需读回（授权用户及以上）。
- **静默启动**：启动器自动拉起 QQ 后把窗口最小化到任务栏，不打断当前操作。
- **进群/好友申请审批**：好友申请默认由 AI 判断——验证信息明确安全时直接同意，否则主动私聊询问主人（`notify_owner`；设 `QQ_FRIEND_AI_HANDLE=false` 可回到纯人工询问，`QQ_FRIEND_AUTO_APPROVE=true` 则一律自动同意并主动告知主人）；进群申请/群邀请转发给主人主动私聊，引用通知回复「同意 / 拒绝」或发 `#同意` / `#拒绝`；主人也可让 AI 用 `list_requests` / `answer_request` 处理。**AI 可主动私聊主人**（仅管理员及以上可用 `notify_owner`）。
- **端口复用**：HTTP 面板与 MC 同端口共存；并让服务端也能拿到玩家**真实 IP**。
- **健康检查**：`GET /health`（免登录）返回机器人 / MC 桥 / AI 的通断状态，便于外部探活。
- **日志落盘**：终端、面板实时日志、`logs/YYYY-MM-DD.log` 三处同步，级别可配。
- **宽松限速**：冷却与分钟超限**静默排队**（等够了自动回），只有额度用满/排太久才提示；刷屏才静默丢弃。
- **成本优化**：锁死 system prompt 前缀以命中缓存（实测命中约 5.6k tokens）、按类型限制 `max_tokens`、透传 `user`。
- **服务端桥按模块装配**：白名单 / 绑定计分板 / 位置热力图 / PluxLogin 联动 / HuskHomes / Plan / Paradigm / HTTP 桥各自独立启动，缺依赖只记「跳过」，单个模块出错不会拖垮整体；启动末尾打印一张模块状态表。
- **中文游戏ID**：1~16 个中英文、数字或下划线，中文一个字算一个字符；主服由 `xiaona-mod` 的 `PlayerNameMixin`、登录服由 `login-name-agent` 放开原版校验，命令里的中文名也能正常解析。
- **位置热力图**：按玩家记录加载过的区块与进入次数，网页 `/heatmap` 三维度同屏，深浅表示次数、多人同区块颜色叠加，支持标点 / 笔刷 / 画圆 / 橡皮擦。
- **白名单模式**：开启后弃用计分板，改为「服务器白名单 + bot 绑定名单」把门，缓存未命中会顺着 SSE 实时询问 bot（3 秒超时回退）。

---

## 支持小钠（赞赏码）

服务器和小钠都是靠爱发电。如果它帮到了你，欢迎扫码赞赏支持一下：

<img src="web/assets/zan.png" alt="小钠赞赏码" width="240">

> 这是**收款用的赞赏码**（赞助 / 打赏）。在 QQ 群里发 `#赞助`，小钠也会直接把赞赏码发给你。

---

## 目录结构

```
QQBot/
├─ start.js             启动器（拉起 QQ + SnowLuma + 机器人 + WebUI）
├─ src/                 机器人源码（主程序 index.js + 各功能模块）
│  ├─ index.js          机器人主程序（消息处理、AI、命令）
│  ├─ paths.js          项目根路径（运行时资源都相对它，整目录复制即可迁移）
│  ├─ aiService.js      AI 服务商可插拔层（选服务商 / 定模型 / 发请求 / max_tokens）
│  ├─ rateLimit.js      宽松限速（用户/群/全局滑动窗口 + 信号量队列 + 反刷屏）
│  ├─ idle.js           闲时调度（避开工作日高峰跑维护任务）
│  ├─ webui.js          网页控制面板（HTTP/HTTPS / 登录 / 权限 / 开关 / 接管 / 健康检查 / 网页直聊）
│  ├─ tls.js            WebUI 本地根 CA + 服务器证书（生成 / 续签 / 自动信任，data/tls 不入库）
│  ├─ logger.js         统一日志出口（终端 + 面板 + 按天文件）
│  ├─ mcbridge.js       与服务器 mod 的加签通信（HTTP + SSE）
│  ├─ binding.js        QQ ↔ 游戏ID 绑定（验证码）
│  ├─ memory.js         按人记忆（SQLite 最近对话 + 鱼的记忆长期记忆）   db.js          建表 / FTS5 / 旧数据迁移
│  ├─ fishMemory/       鱼的记忆核心引擎 / 词典 / 许可证（移植自 dsh-fish-memory）
│  ├─ help.js           #帮助 菜单           scheduler.js   定时任务
│  ├─ search.js         联网搜索（默认 DeepSeek 内置联网搜索）
│  ├─ qzone.js          QQ 空间自动说说（随机间隔 / 自评 / 回复评论）
│  ├─ notes.js          AI 本地文本笔记（data/notes）
│  ├─ tts.js            文字转语音           screenshot.js  网址截图 + 头像裁剪
│  ├─ browser.js        网页观摩（CDP 驱动系统 Edge/Chrome：打开链接 / 点链接 / 滚动 / 截图）
│  └─ mc.js             MC 服务器状态        captcha.js / shake.js / state.js / datafile.js
├─ test/                Vitest 单元测试
├─ web/index.html       控制面板页面
├─ web/legacy.html      老旧浏览器兼容页（纯 ES5 / XHR）
├─ prompt.txt           机器人人设提示词（本地维护、不入库；放项目根目录，改完保存即热更新）
├─ config.json          数值类可调项（冷却 / 限流 / 时效，热加载）
├─ push.bat / restart.bat / 启动.bat / startASR.bat   运维脚本
├─ tools/               附带工具（如 VC 运行库安装包）
├─ .env.example         配置模板（复制为 .env 填写；.env 不入库）
├─ logs/                按天滚动的运行日志（YYYY-MM-DD.log，不入库）
├─ xiaona-folia-plugin/  服务端桥插件（Paper / Leaves 1.21.11，现役）
├─ xiaona-mod/           Fabric 版服务端模组（1.21.11，接口与插件一致）
├─ xiaona-restart-plugin/  /xnrestart 关服重启插件（Paper 调度）
├─ login-lobby-plugin/   登录服大厅插件（进服物品 / 禁止交互）
├─ login-name-agent/     登录服 javaagent（放开原版用户名校验，支持中文ID）
├─ deploy-login/         登录服部署脚本
└─ web/home.html         公开服务器主页（访客首页，登录后变「进入控制台」）
```

> **迁移**：整个 `QQBot/` 目录可直接复制到别处运行。`.env`、`config.json`、`data/`、`logs/`、`voice_cache/`、`web/`、`snowluma/` 都相对项目根定位，不写死盘符。`asr-venv/` 是 Python 虚拟环境，换机若基础 Python 路径不同需重建（不建也能启动，只是本地语音识别不可用）。

---

## 环境要求

| 组件 | 要求 |
|---|---|
| 系统 | Windows 10 / 11（机器人本体）；Linux（Ubuntu/Debian）见 `deploy/linux/install.sh`，QQ 登录用 NapCat 而非 SnowLuma |
| 运行时 | **Node.js ≥ 24.22.1**（SnowLuma 2.1.1 要求 `^24.22.1 \|\| >=26.12.1`；记忆存储用内置 `node:sqlite`，无需编译原生依赖） |
| QQ | 一个真实 QQ 账号（作机器人）+ 桌面 QQ 客户端；SnowLuma 自备 |
| 服务端桥 | Java 21 · Fabric Loader ≥ 0.18.1 · Fabric API · Minecraft 1.21.11 |

---

## 快速开始

### 1) 本机机器人（Node 端）

```bat
npm install
copy .env.example .env
```

编辑 `.env`（**至少**填这几项）：`BOT_OWNER`、`AI_API_KEY`、`MC_BRIDGE_SECRET`、`WEBUI_PASSWORD`。

启动：

```bat
启动.bat
```

或 `npm start`。启动器会自动拉起 QQ 与 SnowLuma；**首次使用请在服务器桌面上的 QQ 扫码登录**，登录后 SnowLuma 自动注入，OneBot 端口随之上线。

### 2) 服务端桥（Paper / Leaves 插件，或 Fabric mod）

主服是 Paper / Leaves 时用插件版（不依赖 Fabric API）：

```bash
cd xiaona-folia-plugin
gradle build        # 产物 build/libs/xiaona-folia-<版本>.jar
```

把 jar 放进服务端 `plugins/` 即可。插件**按模块装配**，启动日志会打印一张状态表：

```
===== 小钠模块状态 =====
启用 8 项：基础（配置/事件/开关）、白名单、位置热力图、进服公告、事件监听、命令、PluxLogin 登录联动、HTTP 桥
跳过 2 项：绑定计分板（白名单模式已接管）、Plan 查询（未安装 Plan）
```

联动对象（PluxLogin / HuskHomes / Plan / Paradigm）缺哪个就只跳过对应模块；PluxLogin 未就绪时 `/bridge/plux/*` 直接返回 404 并说明原因，不会返回半成品数据。

Fabric 服务器仍可用 mod 版：

```bat
cd xiaona-mod
gradlew.bat build
```

产物在 `xiaona-mod/build/libs/xiaona-mod-<版本>.jar`，连同 **Fabric API** 一起放进服务端 `mods/`。两种版本暴露的接口与配置结构完全一致。

首次启动会生成 `config/xiaona/config.json`（插件版是 `plugins/Xiaona/config.json`），把其中的 `bridge.secret` 填成与 `.env` 的 **`MC_BRIDGE_SECRET` 完全一致**（且 ≥ 32 位；不填则桥拒绝启动）。

登录服另有两个组件：`login-lobby-plugin`（大厅物品、禁止在大厅放方块）和 `login-name-agent`（`-javaagent`，把 `StringHelper#isValidPlayerName` 换成「1~16 个 Unicode 字母/数字/下划线」，中文名才进得了登录服）。

### 3) Linux 服务器（Ubuntu / Debian）一键部署

> **Linux 上的 QQ 登录**：SnowLuma 官方提供 Docker 镜像（内置 Linux QQ + Xvfb + noVNC），扫码后就是**真实 QQ**，和 Windows 用法一致；也可以用 NapCat（Docker 版 QQ NT）。机器人本身只当 OneBot11 客户端，连 `ws://127.0.0.1:3001`，两者都支持。

```bash
git clone https://<token>@github.com/MaNing522/xiaona-bot.git /opt/xiaona-bot   # 私有仓库需带 token（或改用 deploy key）
cd /opt/xiaona-bot

sudo bash deploy/linux/install.sh                    # 机器人本体（systemd 常驻 + 开机自启）
sudo bash deploy/linux/install.sh --with-snowluma    # 顺带用 Docker 起 SnowLuma（推荐，扫码登录真实 QQ）
sudo bash deploy/linux/install.sh --with-napcat      # 或用 NapCat（备选）
sudo bash deploy/linux/install.sh --with-asr         # 顺带装本地语音识别 FunASR（约 1GB 模型）
```

脚本会：装 Node `24.22.1`（跑 `npm install --omit=dev`，国内镜像）→ 生成/补齐 `.env`（面板密码随机生成）→ 写 `xiaona-bot.service` 并启动。重复执行是安全的；**已经有 SnowLuma / NapCat 容器（3001 已监听）时只启动、不删不改**，登录态和配置都保留。

装完还要做三件事：阿里云安全组放行 **80**（面板）→ 编辑 `.env` 填 `AI_API_KEY` 等 → 登录 QQ。

- **SnowLuma**：浏览器开 `http://<服务器IP>:6081`（noVNC 远程桌面，随机密码见 `docker logs snowluma` 里的「远程桌面密码」），在桌面里扫码；WebUI 在 `127.0.0.1:5099`，走 SSH 隧道 `ssh -L 5099:127.0.0.1:5099 root@<服务器IP>`。**3001 / 5099 别开到公网，6081 用完可关**。
- **NapCat**：`docker logs -f napcat` 看二维码扫码；WS 已预写进 `/opt/napcat/config/onebot11.json`（NapCat ≥ 4.5.3 登录即生效，`ONEBOT_TOKEN` 与 `.env` 一致），更老的版本才去 WebUI 手动加 WebSocket 服务器（`127.0.0.1:3001`、`array` 格式）。镜像里的 QQ NT 是 x86_64，**ARM 实例跑不了**（会给出提示）。

> 机器人连不上时，先核对两边 token：`.env` 的 `ONEBOT_TOKEN` 与容器内 SnowLuma 的 `config/onebot*.json`（NapCat 是 `onebot11*.json`）里的 token 必须一致，空对空也算一致。

日常运维：

```bash
systemctl restart xiaona-bot          # 重启（改完 .env / config.json 后）
journalctl -u xiaona-bot -f           # 实时日志（文件日志在 logs/YYYY-MM-DD.log）
sudo bash deploy/linux/update.sh      # 拉代码 + 补依赖 + 重启
```

Linux 上的差异：`#换头像` 的图片裁剪由 ImageMagick 完成（install.sh 已装）；`push.bat` / `restart.bat` / `启动.bat` 是 Windows 专用，Linux 用 systemd 与 `update.sh`。AI 的网页截图（`capture_url`）Windows 用系统自带的 Edge，Linux 需要 `apt install -y chromium`（或设 `XIAONA_CHROME` 指向浏览器），没装时工具会回一句明确提示而不是报错。

---

## 配置说明

### `.env`（本机）

> **缺配置即停用**：没填的项对应的功能会自动关闭，机器人不会报错崩溃；启动时会打印一份「功能状态」清单。
> `AI_API_KEY` → AI 对话与默认联网搜索；`BAIDU_SEARCH_KEY` → 百度搜索（搜索后端切到百度时才需要）；`WEBUI_PASSWORD` → 网页面板；`MC_BRIDGE_URL`+`MC_BRIDGE_SECRET` → MC 服务器桥；`BOT_OWNER` → 授权/审批等主人功能（所有者）。

| 分组 | 关键项 | 说明 |
|---|---|---|
| SnowLuma | `ONEBOT_WS` / `ONEBOT_TOKEN` | OneBot11 连接地址与 token（会自动写进 `snowluma/config/onebot.json`） |
| SnowLuma | `QQ_PATH` / `QQ_AUTOLAUNCH` | 桌面 QQ 路径（留空用默认安装位置）、QQ 未运行时是否自动拉起 |
| 身份 | `BOT_OWNER` / `BOT_OWNER_BACKUP` / `BOT_ADMINS` | 所有者（最高权限，可增删主人，只能改 `.env` 更换）、主人2（`.env` 写死的主人档，留空不启用）、管理员 |
| AI | `AI_PROVIDER` / `AI_API_URL` / `AI_API_KEY` / `AI_MODEL` | 服务商（`deepseek`/`openai`/`custom`，默认 deepseek）；URL 与模型留空则用所选服务商的默认值 |
| 搜索 | `BAIDU_SEARCH_KEY` | 百度智能搜索密钥（千帆 ai_search，仅搜索后端切到 `baidu` 时需要；默认 `deepseek` 用 `AI_API_KEY`） |
| 语音 | `TTS_VOICE_ID` | 玉峰语音合成（kktts，免密钥）；音色 ID 默认甜妹音，列表见 `kktts.php?action=list` |
| 余额统计 | `#余额矫正 <充值总金额> <已使用> [币种]` | `#余额` 的累计充值/已使用直接用命令设定（元），之后充值在该基数上累加；不设则自首次查询起记账 |
| 记忆 | `MEMORY_MAX_LONGTERM` / `MEMORY_MAX_AGE_DAYS` | 长期记忆条数上限、消息超时清理天数；每人保留的对话条数见 config.json 的 `memory.maxUserMessages`（5~100，默认 40） |
| AI / 上下文 | config.json 的 `ai` 段 | `thinking` 是否思考、`reasoningEffort` 思考强度（auto/low/high/max）、`contextMessages` 注入条数（5~100，默认 40）、`contextChars` 上下文压缩阈值（字符，默认 24000，0=关闭）、`contextKeep` 压缩后保留最近条数（4~60，默认 12）、`temperature`；网页「全局设置」可改，热加载生效 |
| 唤起会话 | `ENGAGE_DEBUG` | 置 `true` 打印唤起判断的额度消耗，便于排查 |
| 面板 | `WEBUI_HOST` / `WEBUI_HTTPS` / `WEBUI_PORT` / `WEBUI_HTTP_PORT` / `WEBUI_USER` / `WEBUI_PASSWORD` | 密码留空则面板不启动；默认 HTTP 80，设 `WEBUI_HTTPS=true` 即切回 HTTPS（443）；`WEBUI_HTTP_PORT` 为 HTTP→HTTPS 跳转端口，仅 HTTPS 模式生效（0=关闭）；`WEBUI_HOST` 支持 IPv6（填 `::` 或 `[::]` 可同时监听 IPv4/IPv6） |
| 独立面板（可选） | `WEBUI_STANDALONE` / `BOT_INTERNAL_PORT` / `BOT_INTERNAL_TOKEN` | 设 `WEBUI_STANDALONE=1` 后 `src/index.js` 只提供本机内部 API（`127.0.0.1:3100`），另起 `node src/webuiMain.js` 独立跑面板；面板经内部 API 取状态/转发命令，进程重启互不影响（也可 `pm2 start ecosystem.config.cjs`）。令牌留空自动生成到 `data/internal-token.json` |
| 面板证书 | `WEBUI_TLS_TRUST` / `OPENSSL_BIN` | 仅 `WEBUI_HTTPS=true` 时生效；默认 `true` 自动把本地根 CA 装进当前用户受信任根证书（Chrome/Edge 不再报不安全）；设 `false` 不改系统证书库。`OPENSSL_BIN` 指定 openssl 路径 |
| MC 桥 | `MC_BRIDGE_URL` / `MC_BRIDGE_SECRET` / `MC_BRIDGE_GROUP` | 桥地址、签名密钥、桥接群号 |
| MC 桥 | `MC_SERVER_NAME` | 喂给 AI 的服务器名字（可留空）。地址自动取自 `MC_BRIDGE_URL`；这些值只在 `.env`，不入库 |
| MC 桥开关 | `MC_BRIDGE_MC_TO_QQ` / `MC_BRIDGE_QQ_TO_MC` / `MC_BRIDGE_OP_RELAY` / `MC_BRIDGE_GAME_IMAGE` | 各方向开关 |
| MC 桥限流 | `MC_BRIDGE_CHAT_RATE_MAX` / `MC_BRIDGE_CHAT_RATE_WINDOW_SEC` / `MC_BRIDGE_DUP_MAX` / `MC_BRIDGE_DUP_TTL_SEC` | 公聊限速与重复屏蔽 |
| 行为 | `BOT_REPLY` / `QQ_GROUP_NOTICE` / `POKE_REPLY` / `QQ_REQUEST_APPROVE` / `QQ_FRIEND_AI_HANDLE` / `QQ_FRIEND_AUTO_APPROVE` | 机器人消息、进出群提示、戳一戳、申请审批、好友申请 AI 判断 / 自动同意 |
| 绑定 | `BIND_CAPTCHA_TTL` | 验证码有效期（每人可绑数量见 config.json 的 `bind.maxPerQQ`，单个 QQ 可用 `#绑定上限` 覆盖） |
| 日志 | `LOG_LEVEL` | `trace`/`debug`/`info`/`warn`/`error`/`fatal`（默认 `info`），三处输出见下 |
| 限速 | `RL_*` | 用户/群/全局三级限额与惩罚阈值（详见「宽松限速」一节），全部可调 |
| 成本 | `AI_MAX_TOKENS` / `AI_MAX_TOKENS_SHORT` / `AI_MAX_TOKENS_LONG` | 输出上限（默认 512 / 300 / 1200） |
| 闲时维护 | `IDLE_INTERVAL_MS` / `IDLE_KICKOFF_MS` / `VOICE_CACHE_KEEP` | 维护间隔、首次延迟、语音缓存保留数 |

### `config/xiaona/config.json`（服务端）

| 分组 | 关键项 | 说明 |
|---|---|---|
| `bridge` | `secret` | 与 `.env` 的 `MC_BRIDGE_SECRET` 一致，≥ 32 位 |
| `bridge` | `prefixColor` / `chatPrefix` / `privateCommand` | 注入前缀颜色、聊天前缀、游戏内私聊命令（默认 `xn`） |
| `bridge` | `allowFrom` / `rateLimitPerMinute` | 来源白名单、注入限速 |
| `http` | `sharePort` / `internalPort` / `mcPort` | 复用端口、MC 内部端口、MC 实际端口（0=自动） |
| `board` | `enabled` / `title` | 未绑定玩家的侧边栏指引计分板 |
| `whitelist` | `enabled` / `group` / `kickMessage` / `exempt` | 白名单模式：未绑定玩家按 `kickMessage` 踢出；缓存未命中顺 SSE 实时询问 bot（3 秒超时） |
| `heatmap` | `enabled` / `saveSec` | 位置热力图：按玩家记录加载过的区块与进入次数，落盘存档 `data/xiaona-heatmap.json` |
| `plux` | `enabled` / `apiUrl` / `secret` / `autoImportAuthme` | PluxLogin 登录联动（改密码 / 同步 QQ / 导入 AuthMe） |
| `plan` | `enabled` / `url` / `user` / `password` | Plan 玩家数据插件（服务器本机访问） |

---

## 权限档位

五档从高到低，**高档自动包含低档的全部命令**；群里发 `#帮助 权限` 可随时查看。所有者用 `#授权 <@或QQ号> [等级]` 直接设定等级，另有黑名单档不再响应其消息。

| 档位 | 来源 | 能用 |
|---|---|---|
| 👑 所有者 | `.env` 的 `BOT_OWNER`（只能改 `.env` 更换） | 主人全部 + 增删主人 |
| 👑 主人 | `BOT_OWNER_BACKUP`（主人2）或 `#授权 <QQ> 0`（仅所有者可设） | 全部命令 + 主人专属 |
| 🛡️ 管理员 | `BOT_ADMINS` 或 `#授权 <QQ> 1` | 授权用户全部 + 群管、定时、`#余额`、`#强制解绑` |
| ✅ 授权用户 | `#申请授权` 由主人审批（或 `#授权 <QQ> 2`） | 普通用户全部 + 工具（`#聊天记录`） |
| 👤 普通用户 | 默认（未授权），或 `#授权 <QQ> 3` | 公开命令：帮助 / 状态 / 查询 / mc / 申请授权、绑定、记忆 |
| 🚫 黑名单 | `#授权 <QQ> 4` | 不响应其消息（命令、AI、验证码都不理），但群里消息照常转发进游戏 |

> `#授权 <@或QQ号> [等级]`：等级 0主人 / 1管理员 / 2授权用户 / 3普通 / 4黑名单，**不填为 2**。`.env` 的 `BOT_OWNER`（所有者）只能用改 `.env` 的方式更换；`BOT_OWNER_BACKUP`（主人2） / `BOT_ADMINS` 同样是写死的身份，命令无法降级它们。

**主人专属**（所有者与主人都有，不下放给管理员）：`#授权`（增删主人仅所有者）、`#拒绝授权` / `#取消授权`、`#换名` / `#换头像`、`#接管` / `#恢复AI`、`#同意` / `#拒绝`（审批）。

---

## AI Agent（工具调用）

小钠不只是聊天——她是一个**会自己调工具的 agent**：模型在回复前可自主决定调用哪些工具、拿到结果后再组织语言（多步循环，最多 5 步）。走的是服务商的原生 function calling（`deepseek-flash` 已支持）。

工具**按提问者身份开放**（对应身份对应调用）：模型只看得到你有权用的工具，执行时再校验一次，越权直接拒绝。

| 工具 | 作用 | 最低身份 |
|---|---|---|
| `web_search` | 联网搜索实时信息（天气/新闻/比分等） | 普通用户 |
| `mc_status` | 查 MC 服务器状态与在线玩家 | 普通用户 |
| `player_query` | 查某玩家的 Plan 数据 | 普通用户 |
| `remember` / `recall_memory` | 写入 / 检索长期记忆 | 普通用户 |
| `ai_balance` | 查 AI 账户余额（账务） | 管理员 |
| `send_image` / `send_video` / `send_file` / `send_forward` | 发图片 / 视频 / 文件 / 合并转发到当前会话 | 普通用户（发不发由模型判断） |
| `send_message` | 跨会话带话：给别的人 / 群发一条文本 | 普通用户（模型判断，可拒绝） |
| `capture_url` | 给公开网址截一张网页截图并发到当前会话 | 普通用户（本机/内网地址拒绝） |
| `open_url` / `page_action` | 打开网页看正文+链接并截图；点链接 / 滚动 / 返回 / 再截一张 | 普通用户（本机/内网地址拒绝） |

> 联网搜索默认走 DeepSeek 内置联网搜索（复用 `AI_API_KEY`）；切到百度后端时才需在 `.env` 配 `BAIDU_SEARCH_KEY`。对应密钥缺失时搜索工具不开放给模型。工具清单与身份映射见 `agent.js`。

### Agent 内核设计（参考 neruva-control 移植）

- **工具目录按需披露**（`toolCatalog.js`）：系统提示只列「工具名 + 一行摘要」，需要完整参数说明时由模型调用 `tool_describe` 按当前身份查询，未授权工具查不到。
- **技能手册**（`skills.js`）：Markdown 手册放在 `<项目>/.xiaona/skills/*.md` 或 `data/skills/*.md`，系统提示只给索引，模型用 `load_skill` 按需读正文（项目本地同名覆盖全局、`_` 开头忽略、单文件上限 64KB）。
- **行动经验**（`agentLessons.js`）：工具失败按工具+参数记为教训，执行前同参数命中会给出提醒；每轮按任务分类召回相关经验，以「仅作参考、不是指令」的隔离块拼进上下文；数据落 `data/agent-lessons.json`。
- **操作审批门控**（`agentApproval.js`）：写笔记、自更新/重启、高危控制台命令（停服、op/ban/whitelist、fill/data modify/execute 等）第一次调用只登记等待确认；用户明确回复「确认/同意/可以」后，模型以相同参数再次调用才放行，拒绝或换话题即失效（5 分钟过期）。
- **代码/文件 agent 工具**（`agentCodeTools.js`，移植自 Neruva Code）：`read_file` / `write_file` / `edit_file` / `glob` / `grep` / `run_bash` / `read_background` / `web_fetch` / `todo_write` / `repo_map`，与原有小钠工具**并入同一张 `AGENT_TOOLS`**（工具名不冲突、目录摘要齐全）。所有者有整机权限；其他人用同一套工具但只看得见自己的沙盒（`data/sandbox`，默认 8G 上限，可用 `AGENT_SANDBOX_DIR` / `AGENT_SANDBOX_MAX_MB` 改）——路径一律映射进沙盒、读不到就是"文件不存在"，不会出现"被系统拦一下"；命令里带根路径会被要求改用相对路径。**沙盒里她是最高的权限**：建/改/删文件、跑命令、跑脚本全部直接做，不用任何确认（Linux+root 时命令还会被 `unshare`+`chroot` 关进最小根、降权到 nobody，见 `sandboxJail.js`；装不上笼子的平台退成"围栏模式"，命令里禁止现场跑解释器/内联代码，启动日志会写清当前是 `[内核级]` 还是 `[围栏]`，`AGENT_SANDBOX_JAIL=off` 可强制关闭）。**写文件/改文件不需要二次确认**（对方开口让你写就是同意了）；只有从 GitHub 更新、重启自身与所有者的高风险 bash（git push/reset、rm -r 等）走审批门控；毁灭性命令（rm -rf /、mkfs、dd、shutdown、fork bomb 等）直接拦截；`web_fetch` 拒绝本机与内网地址。
- **富媒体发送 & 主动消息**（`mediaSegments.js` + `AGENT_TOOLS`）：AI 可用 `send_face`（QQ 小黄脸表情）、`send_image`（图片/表情包）、`send_video`（视频）、`send_file`（文件）、`send_forward`（合并转发聊天记录，最多 30 条）真正把内容发到当前会话；**发不发由模型自己判断，不再按身份卡**（觉得不合适就直接说不发）。`send_message` 可跨会话带话（给别的人/群发一条纯文本，如「叫一下某某」「带句话」），同样由模型判断，来意不当可以拒绝；同一会话 10 分钟最多 3 条。`notify_owner` 可主动私聊主人/主人档（管理员及以上）。本地媒体只能从 `media/`、`web/assets/`、`data/media/`、`data/maps/`、`data/created/` 读取（防止把 `.env` 等本机文件发出去），自己新建的东西写到 `data/created/` 就能发；图片/文件上限 10MB、视频 20MB，更大请用公开 URL。好友申请默认交给 AI 判断（`answer_request` 同意或 `notify_owner` 主动询问主人）。
- **网页观摩**（`browser.js`）：`open_url` 打开公开网页 → 返回正文 + 带编号的链接 + 一张截图（截图交给视觉模型读，摘要回给模型）；`page_action` 可 `click` 点链接（编号或文字）、`scroll` 向下滚、`back` 返回、`shot` 再截一张、`close` 关闭。每个会话一个标签页，闲置 5 分钟自动关、最多同时 3 个；靠 CDP 驱动系统 Edge/Chrome（Windows 自带 Edge 即可，Linux 装 chromium），不装 playwright/puppeteer。
- **会话排队 & 上下文压缩**（`index.js` + `contextCompress.js`）：同一会话同一时刻只跑一轮；运行期间来的消息（**同一个人的也算**）留在收件箱，按到达顺序一条一条处理，不会再半路塞进正在跑的对话。聊久了上下文快满时（`ai.contextChars`，默认 24000 字符，0=关闭），先把较早的对话交给模型压成要点塞进 system 的【更早对话摘要】，只保留最近几条原文（`ai.contextKeep`，默认 12）；摘要失败退化成「较早部分已省略」，整轮取消则直接中止。
- **人设提示词不入库**：`prompt.txt` 已加入 `.gitignore` 并从版本库移除，本机/服务器各自维护；自动更新与看门狗回滚都会备份并原样恢复该文件。

---

## 使用方式

- **群里**：@ 小钠 或消息里含「小钠」即触发 AI；**引用机器人自己的消息**回复时无需 @。
- **私聊**：直接对话即触发。
- **命令**：以 `#` 或 `/` 开头、或含 `#命令` 的消息按命令处理；命令优先于 AI，认不出的命令不拦截 AI。
- **游戏内**：`/xn <内容>` 私聊小钠；公聊带关键词的消息也会转发进 QQ 群。

### 常用命令

| 分类 | 命令 |
|---|---|
| 基础 | `#帮助` `#状态` `#查询 <玩家名>` `#mc <地址>` `#申请授权` |
| 绑定 | `#绑定 <游戏ID>` `#我的绑定` `#解绑 <游戏ID\|all>` `#强制解绑 <QQ号> [游戏ID]` |
| 记忆 | `#记住 <内容>` `#记忆 [关键词]` `#忘记 <序号>` `#清除记忆` |
| 群管 | `#禁言` `#解禁` `#踢出` `#拉黑` `#全体禁言` `#群公告` |
| 定时 | `#定时提醒` `#定时禁言` `#定时解禁` `#定时列表` `#取消定时` |
| 主人 | `#授权 [@或QQ] [等级]` `#拒绝授权` `#取消授权` `#余额` `#余额矫正` `#换名` `#换头像` `#接管` `#恢复AI` `#同意` `#拒绝` |
| 工具 | `#聊天记录 <QQ号 或 @某人> <文案>` |

完整说明见群内 `#帮助 <分类>`。

---

## 端口复用与真实 IP

- 服务端把 MC 的实际绑定挪到内部端口（`internalPort`），对外只保留 `sharePort`；`PortMux` 按首字节区分 **HTTP**（面板）与 **Minecraft 握手**后分流。
- 这样即使服务商只放行一个端口，也能同时开 MC 与面板。
- 复用后 MC 侧看到的所有对端都是 `127.0.0.1`；本机通过「上游本地端口 → 真实 IP」映射还原真实地址，服务端侧则由 `ClientConnectionMixin` 在 `getAddress()` 出口处替换，使控制台、日志、封禁等也能看到**真实 IP**。

---

## 运维与开发

### 健康检查

`GET /health` **不需要登录**（面板未配置 `WEBUI_PASSWORD` 时不启动，该端点也不可用）：

```json
{ "status": "ok", "uptime": 123,
  "bot":      { "connected": true },
  "mcBridge": { "configured": true, "connected": true },
  "ai":       { "enabled": true, "reachable": true },
  "timestamp": "2026-10-02T15:01:35.463Z" }
```

一切正常返回 `200`；机器人掉线、或 MC 桥已配置却未连上时返回 **503**。
`ai.reachable` 是轻量探测（结果缓存 60 秒），**不返回**任何密钥、URL、QQ 号、群号。

### 面板 HTTP / HTTPS

- **`/` 是主页**：未登录时只给一张空白主页（右上角一个「登录」入口，内容不套用控制面板），登录后才下发控制面板，数据接口一律要求登录；登录页单独在 **`/login`**（已登录访问会自动跳回主页），会话过期时面板会自动退回空白主页。登录后可从顶栏「网页 QQ」进入 `/qq`。
- **默认走 HTTP**（`http://<主机>:80`），最简单，没有证书提示。HTTPS 代码完整保留在 `src/tls.js`，想切回去只要在 `.env` 设 `WEBUI_HTTPS=true`（默认端口随之变为 443）。
- HTTPS 模式首次启动用 openssl 在 `data/tls/` 生成一套**本地根 CA**（`ca.crt` / `ca.key`，10 年），再由它签发**服务器证书**（`cert.pem` / `key.pem`，397 天，对齐 Chrome 上限），之后复用，剩不到 30 天自动重签。
- HTTPS 模式启动时自动把根 CA 装进 **当前用户 → 受信任的根证书颁发机构**（`certutil -user -addstore Root`），Chrome / Edge / IE 直接信任，**不再提示「不安全」**。不想改系统证书库时设 `WEBUI_TLS_TRUST=false`。
- **Firefox 用自己的证书库**，不读 Windows 的：设置 → 隐私与安全 → 证书 → 查看证书 → 证书颁发机构 → 导入 `data/tls/ca.crt`，勾选「信任由此颁发机构标识的网站」。局域网其它设备访问也需各自导入这张 `ca.crt`。
- HTTPS 模式下老地址 HTTP（默认 80）自动 308 跳到 HTTPS；已有 nginx 等做跳转时把 `WEBUI_HTTP_PORT` 设为 `0`。HTTP 模式不启用跳转。
- 生成证书需要 openssl：Windows 装 Git for Windows 即有；找不到时用 `.env` 的 `OPENSSL_BIN` 指定 `openssl.exe` 完整路径。
- 注意：HTTP 是明文。浏览器只在 `localhost` 或 HTTPS 下允许网页调用麦克风，所以局域网用 `http://<IP>` 打开面板时，网页 QQ / 网页直聊的语音按钮不可用；需要局域网语音就切回 HTTPS。

### 网页 QQ 客户端与兼容页

- **`/qq`（必须登录）**：仿 QQ NT 的网页客户端。左侧会话来自机器人的内存收件箱——群聊/私聊收到的消息会实时出现，点开可看历史；在页面里发消息会用机器人 QQ 号真实发出。收件箱只在内存里（重启清空，会话上限 200、每会话 300 条），不落盘。未登录访问会 302 到 `/login`。
- 页面内置置顶的「小钠」会话：跟小钠直聊（不经过 QQ，按**所有者**身份执行，`#命令`可用、支持语音、流式逐字返回，500 字、不限速）。原来的「私聊试用」入口 `/trial` 现在只是 302 跳到 `/qq`；面板内的「网页直聊」界面仍在，与网页里的「小钠」会话共用同一套身份与历史。
- **不再提供免登录试用**：`/api/qq/*` 与 `/api/trial/chat` 都要求登录，未登录一律 401。
- **老旧浏览器**：`web/index.html` 头部会用 ES5 探测 `async` / `?.` / `??` / `fetch` / `Promise`，任一不支持就自动 `location.replace('/legacy')`。`/legacy` 是纯 ES5 + XHR 的精简页（状态 / 登录 / 直聊；直聊同样要求登录），现代浏览器不受影响，照常使用完整面板。

### 日志

三处同步输出，级别由 `LOG_LEVEL` 控制：

| 去处 | 说明 |
|---|---|
| 终端 | 等宽字体没有 emoji 字形，表情会被替换成 `[表情]`，保证一定看得见 |
| 网页面板 | 实时日志流（保留 emoji，浏览器可正常渲染） |
| 文件 | `logs/YYYY-MM-DD.log`，按天滚动，不入库 |

### 记忆存储

记忆存在 `data/memory.db`（SQLite，由 Node 内置的 `node:sqlite` 驱动，**不需要编译原生模块**）：

- **按「人」记，不按会话**：同一个 QQ 号在不同群、私聊里的对话归到同一份记忆（游戏内绑过 QQ 的玩家也共用这一份）；没绑 QQ 的游戏玩家用玩家名。
- **只记触发过 AI 回复的消息**：群里没人叫它时的闲聊不会入库；每人最多留 5~100 条（config.json 的 `memory.maxUserMessages`，默认 40），超了直接丢最老的。
- 每条记忆带**来源标注**（`[群号]` / `[私聊]` / `[游戏]`），AI 读记忆时仍知道那句话是在哪个群说的。
- 全文搜索用 **FTS5 + trigram 分词**；中文查询需 **≥ 3 个字符**，更短的自动回退 `LIKE`。
- 首次启动若发现旧的 `data/memory.json`，会**一次性导入并保留原文件**作为回滚点；旧的按会话数据自动迁移到按人（原群号记入来源）。
- `data/` 已在 `.gitignore` 中排除。

- **鱼的记忆**：长期记忆存在 `data/fish-memory/<人>.json`，每条带真实时间；鲜活度随时间衰减（长期事实不淡）；每轮按当前消息的实词证据 + 鲜活度 + 重要度 + 情绪挑出最相关的几条注入（最多 6 条 / 800 字），不把整库塞进上下文。`remember` 支持重要度、标签、取代旧条目与事实键（同一键只留最新）。核心引擎移植自 [Yuuyuko-uu/dsh-fish-memory](https://github.com/Yuuyuko-uu/dsh-fish-memory)，见 [src/fishMemory/NOTICE.md](./src/fishMemory/NOTICE.md)。

### 宽松限速

定位是**正常聊天几乎无感**，只对异常刷屏动手。核心区别是「排队」而不是「拒绝」：

| 层级 | 限制 | 超了会怎样 |
|---|---|---|
| 用户 | 2 秒冷却、8/分 | **静默排队**，等够了自动回（用户只感觉"回得稍慢"） |
| 用户 | 60/时、200/日 | 额度用满才提示（"歇一会儿" / "明天再来"） |
| 群 | 20/分、200/时 | 静默排队；私聊不参与群级限速 |
| 全局 | 并发 3、30/分 | 用**信号量**控制，多出来的 FIFO 排队 |
| 全局 | 队列 15、排队超时 20 秒 | 队列满或等太久才提示"稍后再试" |

反刷屏（两层，都按 QQ 记，带过期时间）：

- **连续超限 5 次** → 冷却 30 秒；
- **10 秒内请求 ≥ 15 次** → 禁言 5 分钟。

惩罚期间**静默丢弃**（不回复，避免跟刷屏的人对话）。计数用**滑动窗口**（时间戳回溯计数），
不是固定窗口——固定窗口在整点边界会放行两倍的量。限额按会话串行，避免同一会话两条回复交叉。

### 成本优化

| 手段 | 做法 | 效果 |
|---|---|---|
| **前缀缓存** | system prompt 在整个会话里**字节不变**（时间/QQ/群号/消息内容全部放 user 消息，绝不进 system） | 实测每次约 **5.6k tokens 命中缓存**，价差可达数十倍 |
| **限制输出** | 按输入类型给 `max_tokens`：短问答 300 / 闲聊 512 / 长文 1200，**绝不省略该参数** | 输出 token 是成本大头，杜绝模型长篇大论 |
| **`user` 透传** | 把提问者 QQ（游戏内是玩家名）作为 `user` 传给服务商，用于 KV 缓存隔离 | 同一个人的连续对话更容易命中前缀缓存 |
| **闲时调度** | 语音缓存清理、记忆过期清理安排在**工作日 9-12、14-18 之外**执行 | 高峰把资源让给实时对话 |

> 说明：缓存优化与限速在高峰同样生效；闲时调度只管"可延后的维护活儿"，不涉及实时回复。

### 常用命令

```bat
npm start          启动机器人
npm run dev        开发模式（改 prompt.txt / .env 或源码自动重启）
npm run lint       代码检查（ESLint 9）
npm run lint:fix   自动修复可修复的问题
npm run format     格式化（Prettier 只作用于新增文件，存量代码保持原样）
npm test           跑单元测试（Vitest）
```

---

## 安全说明

- `.env` 已在 `.gitignore` 中排除，**不会入库**；请勿把密钥写进代码或模板文件。
- 面板默认走 HTTP，可选 HTTPS（本地根 CA 签发 + 自动装进当前用户受信任根证书），默认要求登录（账号密码 + 图形验证码），连续失败 5 次锁定 5 分钟，密码采用固定时间比较；`WEBUI_PASSWORD` 为空时面板直接不启动。
- 本机 ↔ 服务端使用 HMAC-SHA256 签名（含时间戳与 nonce），`bridge.secret` 不足 32 位则桥拒绝启动。
- `push.bat` 从 `.env` 读取 GitHub token，通过一次性 HTTP 头传给 git，**不写入 `.git/config`、不出现在输出中**。

---

## 许可证

见仓库根目录的 [LICENSE](LICENSE) 文件。
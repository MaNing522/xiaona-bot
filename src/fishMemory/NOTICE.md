# 来源与修改说明

本目录（`src/fishMemory/`）的长期记忆机制派生自：

- 原项目：<https://github.com/Yuuyuko-uu/dsh-fish-memory>
- 原作者：**Yuuyuko-uu**
- 许可证：Yuuyuko-uu 插件许可 1.2（全文见同目录 `LICENSE`）
- 原项目版本：`dsh-fish-memory` 1.6.9

按原许可证要求：

1. 原许可证全文完整保留在 [`LICENSE`](./LICENSE)，未删改；
2. 在仓库 README 第一屏注明派生来源与原作者；
3. 本目录及其衍生修改继续适用同一许可（Yuuyuko-uu 插件许可 1.2），不改用更宽松的许可；
4. 不将原项目声称为原创。

## 改了哪些部分

- 只移植了核心记忆引擎（原 `lib/index.js` 中的分词、稀有度、鲜活度衰减、证据召回、事实键/取代、时间渲染等），重写为独立模块 [`engine.js`](./engine.js)。
- 去掉 DSH 插件宿主相关部分：`apply(ctx)` 事件挂载、systemPrompt section/context、Web 设置页与 HTML、会话/工作区扫描、旧档案导入、自动扩词（调用模型）、自更新、准入与 hostdeps。
- 存储从「每个 DSH 会话一个文件」改为「每个人一个文件」（`data/fish-memory/<记忆键>.json`），记忆键与机器人一致（`u:QQ号` / `n:玩家名`）；数据格式与字段保持兼容。
- 接入小钠机器人：
  - `src/memory.js` 的长期记忆改为调用本引擎，并迁移旧的 SQLite `memory` 表；
  - 每轮按当前用户消息调用 `fishRecall` 召回，注入带相对时间的【你记得的事】；
  - AI 工具 `remember` 扩展支持 `importance` / `tags` / `supersedes` / `fact_key`。
- 保留原实现里完全照抄的算法与中文注释说明；为接入做的改动均在上述范围内。

## 分词语料

- `词典.txt`、`词频.txt` 来自 [jieba](https://github.com/fxsjy/jieba) 的 `extra_dict/dict.txt.small`（MIT），详见 [`词典-来源.txt`](./词典-来源.txt)。

// ============================================================
// PM2 多进程配置（同机拆分：Bot 核心 + 独立 Web 面板）
//
// 用法（Linux 生产）：
//   pm2 start ecosystem.config.cjs
//   pm2 save
// 未启用拆分的老部署仍可继续 pm2 start start.js --name xiaona-bot。
//
// 说明：
//   · xiaona-bot 带 WEBUI_STANDALONE=1，只提供本机内部 API（127.0.0.1:3100），不启动 webui
//   · xiaona-webui 独立运行网页面板，经内部 API 取状态/转发命令；两者重启互不影响
//   · SnowLuma / NapCat 仍是独立容器/服务，OneBot WS 端口只绑 127.0.0.1
// ============================================================
module.exports = {
  apps: [
    {
      name: 'xiaona-bot',
      script: 'start.js',
      cwd: __dirname,
      interpreter: 'node',
      env: {
        WEBUI_STANDALONE: '1',
        BOT_INTERNAL_PORT: process.env.BOT_INTERNAL_PORT || '3100',
      },
      merge_logs: true,
      restart_delay: 3000,
    },
    {
      name: 'xiaona-webui',
      script: 'src/webuiMain.js',
      cwd: __dirname,
      interpreter: 'node',
      env: {
        WEBUI_STANDALONE: '1',
        BOT_INTERNAL_URL: process.env.BOT_INTERNAL_URL || 'http://127.0.0.1:3100',
      },
      merge_logs: true,
      restart_delay: 2000,
    },
  ],
};

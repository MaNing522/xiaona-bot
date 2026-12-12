package com.xiaona.restart;

import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Locale;

/**
 * 单独重启主服或登录服。
 *
 * - /xnrestart main：写 restart-main.flag 后让主服正常关服，
 *   由 start.sh 的循环检测标记并只把主服重新拉起来，登录服和代理不受影响。
 * - /xnrestart login：调 restart-login.sh，只杀登录服并按 pid 文件重新拉起。
 */
public final class RestartPlugin extends JavaPlugin {

    @Override
    public void onEnable() {
        getLogger().info("小钠重启助手已加载：/xnrestart <main|login>");
        // 主服 tick 循环跑起来（= 完全开启）5 秒后清掉“维护中”标记，登录服随即恢复放行
        try {
            Bukkit.getGlobalRegionScheduler().runDelayed(this, task -> clearMainClosedFlag(), 100L);
        } catch (Throwable t) {
            Thread th = new Thread(() -> {
                try { Thread.sleep(8000L); } catch (InterruptedException ignored) { }
                clearMainClosedFlag();
            }, "xiaona-restart-flag");
            th.setDaemon(true);
            th.start();
        }
    }

    private void clearMainClosedFlag() {
        try {
            File f = new File(Bukkit.getWorldContainer(), "main-restarting.flag");
            if (f.isFile() && f.delete()) getLogger().info("主服已完全开启，维护标记已清除。");
        } catch (Throwable ignored) { }
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!sender.hasPermission("xiaonarestart.use")) {
            sender.sendMessage("权限不足。");
            return true;
        }
        String what = args.length > 0 ? args[0].toLowerCase(Locale.ROOT) : "";
        File root = Bukkit.getWorldContainer();

        if ("main".equals(what)) {
            try {
                Files.writeString(new File(root, "restart-main.flag").toPath(),
                        Long.toString(System.currentTimeMillis()));
                // 同时立起“维护中”标记：从收到命令起登录服就不再放人，直到主服完全开启
                Files.writeString(new File(root, "main-restarting.flag").toPath(),
                        Long.toString(System.currentTimeMillis()));
            } catch (IOException e) {
                sender.sendMessage("写重启标记失败：" + e.getMessage());
                return true;
            }
            sender.sendMessage("§e主服约 1 秒后重启，登录服和代理不受影响。");
            try {
                Bukkit.getGlobalRegionScheduler().runDelayed(this, task -> Bukkit.shutdown(), 20L);
            } catch (Throwable t) {
                Bukkit.shutdown();
            }
            return true;
        }

        if ("login".equals(what)) {
            File script = new File(root, "restart-login.sh");
            if (!script.isFile()) {
                sender.sendMessage("找不到 restart-login.sh。");
                return true;
            }
            try {
                new ProcessBuilder("setsid", "bash", script.getAbsolutePath())
                        .redirectErrorStream(true)
                        .redirectOutput(new File(root, "logs/restart-login.log"))
                        .start();
            } catch (IOException e) {
                sender.sendMessage("启动重启脚本失败：" + e.getMessage());
                return true;
            }
            sender.sendMessage("§e登录服正在重启（约 10 秒），主服不受影响。");
            return true;
        }

        sender.sendMessage("用法：/xnrestart <main|login>");
        return true;
    }
}

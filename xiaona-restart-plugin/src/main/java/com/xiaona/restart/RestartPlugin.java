package com.xiaona.restart;

import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.server.ServerCommandEvent;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Locale;

/**
 * 单独重启主服或登录服：/xnrestart main|login。
 *
 * 主服通过写 main-restarting.flag / restart-main.flag，再由外部守护脚本重启；
 * 登录服直接拉起 restart-login.sh。全部走 Bukkit 主线程调度（Paper/Leaves），
 * 不调用任何 Folia 的 RegionScheduler。
 *
 * 同时拦住原版 /restart：原版会执行 ./start.sh 再起一份启动脚本，和正在退出的
 * 守护脚本抢端口，整个实例会被带停。这里统一改成“只重启主服”。
 */
public final class RestartPlugin extends JavaPlugin implements Listener {

    @Override
    public void onEnable() {
        getLogger().info("小钠重启助手已加载：/xnrestart <main|login>（/restart 已改为只重启主服）");
        getServer().getPluginManager().registerEvents(this, this);
        // 启动 5 秒后清掉上次重启留下的维护标记；调度失败就退化成独立线程等 8 秒
        try {
            Bukkit.getScheduler().runTaskLater(this, this::clearMainClosedFlag, 100L);
        } catch (Throwable t) {
            Thread th = new Thread(() -> {
                try {
                    Thread.sleep(8000L);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
                clearMainClosedFlag();
            }, "xiaona-restart-flag");
            th.setDaemon(true);
            th.start();
        }
    }

    private void clearMainClosedFlag() {
        try {
            File flag = new File(Bukkit.getWorldContainer(), "main-restarting.flag");
            if (flag.isFile() && flag.delete()) {
                getLogger().info("主服已完全开启，维护标记已清除。");
            }
        } catch (Throwable ignored) {
            // 标记文件删不掉不影响运行
        }
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = true)
    public void onPlayerCommand(PlayerCommandPreprocessEvent event) {
        if (!isRestartCommand(event.getMessage())) return;
        event.setCancelled(true);
        if (!event.getPlayer().hasPermission("xiaonarestart.use")) {
            event.getPlayer().sendMessage("权限不足。");
            return;
        }
        restartMain(event.getPlayer());
    }

    @EventHandler(priority = EventPriority.LOWEST, ignoreCancelled = true)
    public void onServerCommand(ServerCommandEvent event) {
        if (!isRestartCommand(event.getCommand())) return;
        event.setCancelled(true);
        if (!event.getSender().hasPermission("xiaonarestart.use")) {
            event.getSender().sendMessage("权限不足。");
            return;
        }
        restartMain(event.getSender());
    }

    private static boolean isRestartCommand(String raw) {
        if (raw == null) return false;
        String s = raw.trim();
        while (s.startsWith("/")) s = s.substring(1);
        int space = s.indexOf(' ');
        if (space >= 0) s = s.substring(0, space);
        s = s.toLowerCase(Locale.ROOT);
        return s.equals("restart") || s.endsWith(":restart");
    }

    private void restartMain(CommandSender sender) {
        File worldContainer = Bukkit.getWorldContainer();
        try {
            Files.writeString(new File(worldContainer, "restart-main.flag").toPath(),
                    Long.toString(System.currentTimeMillis()));
            Files.writeString(new File(worldContainer, "main-restarting.flag").toPath(),
                    Long.toString(System.currentTimeMillis()));
        } catch (IOException e) {
            sender.sendMessage("写重启标记失败：" + e.getMessage());
            return;
        }
        sender.sendMessage("§e主服约 1 秒后重启，登录服和代理不受影响。");
        try {
            Bukkit.getScheduler().runTaskLater(this, Bukkit::shutdown, 20L);
        } catch (Throwable t) {
            Bukkit.shutdown();
        }
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!sender.hasPermission("xiaonarestart.use")) {
            sender.sendMessage("权限不足。");
            return true;
        }
        String target = args.length > 0 ? args[0].toLowerCase(Locale.ROOT) : "";
        File worldContainer = Bukkit.getWorldContainer();

        if ("main".equals(target)) {
            restartMain(sender);
            return true;
        }

        if ("login".equals(target)) {
            File script = new File(worldContainer, "restart-login.sh");
            if (!script.isFile()) {
                sender.sendMessage("找不到 restart-login.sh。");
                return true;
            }
            try {
                new ProcessBuilder("setsid", "bash", script.getAbsolutePath())
                        .redirectErrorStream(true)
                        .redirectOutput(new File(worldContainer, "logs/restart-login.log"))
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

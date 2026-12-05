package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.command.BufferedCommandSender;
import org.bukkit.permissions.Permission;
import org.bukkit.plugin.Plugin;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * 在服务端区域线程执行一条游戏命令，并把它产生的反馈文本收集回来。
 *
 * 命令用服务器控制台身份（等同于控制台权限），所以能跑 /ban、/give 这类需要 OP 的命令；
 * 输出被收集到 {@link BufferedCommandSender}，不广播给在线 OP。
 */
public final class GameCommands {
    private GameCommands() {}

    private static final long TIMEOUT_MS = 3000L;

    /** 只能从 HTTP 线程调用（内部调度到区域线程并等待） */
    public static String run(Plugin plugin, String command) {
        if (command == null || command.isBlank()) return "";
        CapturingSender sender = new CapturingSender();
        CompletableFuture<Boolean> done = new CompletableFuture<>();
        try {
            Bukkit.getGlobalRegionScheduler().execute(plugin, () -> {
                try {
                    Bukkit.dispatchCommand(sender, command);
                } catch (Throwable t) {
                    sender.sendMessage("执行出错：" + t.getMessage());
                } finally {
                    done.complete(Boolean.TRUE);
                }
            });
        } catch (Exception e) {
            return "调度失败：" + e.getMessage();
        }
        try {
            done.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            // 超时：把已经收到的部分返回
        }
        String buf = sender.getBuffer();
        return buf == null ? "" : buf.trim();
    }

    /** 收集命令反馈；权限判断一律按"控制台"放行 */
    private static final class CapturingSender extends BufferedCommandSender {
        @Override public boolean isOp() { return true; }
        @Override public void setOp(boolean value) { /* 无状态 */ }
        @Override public boolean hasPermission(String name) { return true; }
        @Override public boolean hasPermission(Permission perm) { return true; }
        @Override public boolean isPermissionSet(String name) { return true; }
        @Override public boolean isPermissionSet(Permission perm) { return true; }
    }
}

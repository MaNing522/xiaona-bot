package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.plugin.Plugin;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * 在服务端主线程以**控制台身份**执行一条游戏命令，并把它产生的反馈文本收集回来。
 *
 * 发送者必须是真控制台：Paper 的 VanillaCommandWrapper 只接受 ConsoleCommandSender / Player，
 * 自造的 CommandSender 会被拒（"Cannot make ... a vanilla command listener"）。
 * 而控制台身份拿到之后，反馈并不回给发送者，是直接打进日志/终端的，
 * 所以另外挂 ConsoleCapture 把这段时间的输出抄回来。
 */
public final class GameCommands {
    private GameCommands() {}

    /** 等待命令反馈的时间：主线程执行 + 1 tick 收残留输出 */
    private static final long TIMEOUT_MS = 4000L;

    /** 只能从 HTTP 线程调用（内部调度到主线程并等待） */
    public static String run(Plugin plugin, String command) {
        if (command == null || command.isBlank()) return "";

        ConsoleCapture capture = new ConsoleCapture();
        CompletableFuture<Boolean> done = new CompletableFuture<>();
        try {
            capture.start(plugin);
            Sched.global(plugin, () -> {
                try {
                    Bukkit.dispatchCommand(Bukkit.getConsoleSender(), command);
                } catch (Throwable t) {
                    capture.add("执行出错：" + t.getMessage());
                } finally {
                    // 再等 2 tick，让异步日志/终端把最后几行刷出来
                    Bukkit.getScheduler().runTaskLater(plugin, () -> done.complete(Boolean.TRUE), 2L);
                }
            });
        } catch (Throwable t) {
            capture.add("调度失败：" + t.getMessage());
            done.complete(Boolean.TRUE);
        }
        try {
            done.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            // 超时：把已经收到的部分返回
        }
        capture.stop();
        return capture.text();
    }
}

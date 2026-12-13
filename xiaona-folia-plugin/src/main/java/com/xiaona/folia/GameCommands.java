package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.plugin.Plugin;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.logging.Handler;
import java.util.logging.Level;
import java.util.logging.LogRecord;
import java.util.logging.Logger;

/**
 * 在服务端主线程执行一条游戏命令，并把它产生的反馈文本收集回来。
 *
 * 必须用**真正的控制台**当发送者：Paper 的 VanillaCommandWrapper 只接受
 * ConsoleCommandSender / Player，自造的 CommandSender 会被拒（
 * "Cannot make ... a vanilla command listener"），/seed、/list 这类原版命令就跑不了。
 * 所以这里用 Bukkit.getConsoleSender() 执行，再临时挂一个日志 Handler 把
 * 这段时间打印到控制台的反馈抄回来。
 */
public final class GameCommands {
    private GameCommands() {}

    private static final long TIMEOUT_MS = 3000L;
    private static final int MAX_LINES = 40;

    /** 只能从 HTTP 线程调用（内部调度到主线程并等待） */
    public static String run(Plugin plugin, String command) {
        if (command == null || command.isBlank()) return "";
        final List<String> lines = Collections.synchronizedList(new ArrayList<>());
        Logger logger = Bukkit.getLogger();
        Handler handler = new Handler() {
            @Override public void publish(LogRecord record) {
                if (record == null || record.getLevel() != Level.INFO) return;
                String msg = record.getMessage();
                if (msg == null || msg.isBlank()) return;
                if (lines.size() < MAX_LINES) lines.add(msg);
            }
            @Override public void flush() { }
            @Override public void close() { }
        };
        handler.setLevel(Level.ALL);
        logger.addHandler(handler);

        CompletableFuture<Boolean> done = new CompletableFuture<>();
        try {
            Sched.global(plugin, () -> {
                try {
                    Bukkit.dispatchCommand(Bukkit.getConsoleSender(), command);
                } catch (Throwable t) {
                    lines.add("执行出错：" + t.getMessage());
                } finally {
                    done.complete(Boolean.TRUE);
                }
            });
        } catch (Exception e) {
            logger.removeHandler(handler);
            return "调度失败：" + e.getMessage();
        }
        try {
            done.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            // 超时：把已经收到的部分返回
        }
        logger.removeHandler(handler);

        StringBuilder sb = new StringBuilder();
        for (String line : lines) {
            String s = line.replaceAll("§.", "").trim();
            if (s.isEmpty()) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(s);
        }
        return sb.toString().trim();
    }
}

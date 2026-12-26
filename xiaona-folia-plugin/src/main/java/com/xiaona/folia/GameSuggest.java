package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandMap;
import org.bukkit.command.SimpleCommandMap;
import org.bukkit.plugin.Plugin;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * 拉取服务器命令补全（等同控制台里按 Tab）。
 *
 * 命令名与参数都由服务器自己的命令表给出：原版命令走 Brigadier 的 suggestion，
 * 插件命令走它们的 tabComplete；调用方拿到结果后就不必猜参数格式。
 */
public final class GameSuggest {
    private GameSuggest() {}

    private static final long TIMEOUT_MS = 2000L;
    private static final int MAX_SUGGESTIONS = 60;

    /** 只能从 HTTP 线程调用（内部调度到主线程并等待） */
    public static List<String> complete(Plugin plugin, String input) {
        String text = input == null ? "" : input.trim();
        while (text.startsWith("/")) text = text.substring(1);
        final String src = text;
        CompletableFuture<List<String>> done = new CompletableFuture<>();
        try {
            Sched.global(plugin, () -> {
                try {
                    done.complete(doComplete(src));
                } catch (Throwable t) {
                    done.complete(List.of());
                }
            });
        } catch (Exception e) {
            return List.of();
        }
        try {
            return done.get(TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            return List.of();
        }
    }

    private static List<String> doComplete(String src) {
        CommandMap map = Bukkit.getCommandMap();
        if (map == null) return List.of();

        boolean trailingSpace = src.endsWith(" ");
        String[] raw = src.isEmpty() ? new String[]{""} : src.split("\\s+", -1);
        String root = raw[0];
        String lower = root.toLowerCase(Locale.ROOT);
        Command cmd = lower.isEmpty() ? null : map.getCommand(lower);

        // 还没打出完整命令名：直接列命令名
        if (cmd == null || raw.length == 1 && !trailingSpace) {
            List<String> names = commandNames(map, lower);
            if (cmd == null) return names;
            // 命令存在且只打了命令名：把命令名本身也算一个候选
            if (!names.contains(lower)) names.add(0, lower);
            return names;
        }

        String[] args = Arrays.copyOfRange(raw, 1, raw.length);
        if (trailingSpace) {
            // "give Steve " 末尾的空格代表正在输入下一个参数
            args = Arrays.copyOf(args, args.length + 1);
            args[args.length - 1] = "";
        }
        try {
            List<String> out = cmd.tabComplete(Bukkit.getConsoleSender(), lower, args);
            if (out == null) return List.of();
            Set<String> uniq = new LinkedHashSet<>();
            for (String s : out) {
                if (s == null || s.isEmpty()) continue;
                uniq.add(s);
                if (uniq.size() >= MAX_SUGGESTIONS) break;
            }
            return new ArrayList<>(uniq);
        } catch (Throwable t) {
            return List.of();
        }
    }

    /** 命令名补全：knownCommands 里按前缀过滤，去掉带命名空间的重名 */
    @SuppressWarnings("deprecation")
    private static List<String> commandNames(CommandMap map, String prefix) {
        List<String> out = new ArrayList<>();
        if (!(map instanceof SimpleCommandMap scm)) return out;
        Map<String, Command> known = scm.getKnownCommands();
        if (known == null) return out;
        Set<String> seen = new LinkedHashSet<>();
        for (String name : known.keySet()) {
            String n = name.toLowerCase(Locale.ROOT);
            if (n.contains(":")) continue;
            if (!prefix.isEmpty() && !n.startsWith(prefix)) continue;
            if (seen.add(n)) out.add(n);
        }
        out.sort(String::compareTo);
        return out.size() > MAX_SUGGESTIONS ? new ArrayList<>(out.subList(0, MAX_SUGGESTIONS)) : out;
    }
}

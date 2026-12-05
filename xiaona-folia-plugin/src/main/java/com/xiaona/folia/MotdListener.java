package com.xiaona.folia;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.legacy.LegacyComponentSerializer;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.server.ServerListPingEvent;
import org.bukkit.plugin.Plugin;
import org.bukkit.util.CachedServerIcon;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 还原旧 Paradigm 的 MOTD（config/paradigm/motd.json）。
 *
 * <p>Paradigm 只有 Fabric/Forge/NeoForge 版本，Folia 装不了；这里只复刻它的展示逻辑：
 * <ul>
 *   <li>{@code motds.value[]}：服务器列表的两行文字、最大人数、图标</li>
 *   <li>{@code motdLines[]}：玩家进服时的欢迎语（支持 {player} 占位）</li>
 * </ul>
 * 读不到 motd.json 时什么都不做，保持 server.properties 里的原版 MOTD。
 */
public final class MotdListener implements Listener {
    private static final LegacyComponentSerializer LEGACY = LegacyComponentSerializer.legacySection();

    private final Path dir;
    private final List<Entry> entries = new ArrayList<>();
    private final List<String> joinLines = new ArrayList<>();
    private final AtomicInteger cursor = new AtomicInteger();
    private volatile boolean serverListEnabled = true;
    private volatile CachedServerIcon icon;

    public MotdListener(Plugin plugin) {
        this.dir = plugin.getServer().getWorldContainer().toPath().resolve("config").resolve("paradigm");
        load(plugin);
    }

    private void load(Plugin plugin) {
        Path f = dir.resolve("motd.json");
        if (!Files.isRegularFile(f)) {
            BotState.log("[MOTD] 没有 config/paradigm/motd.json，保持服务器原版 MOTD。");
            return;
        }
        try {
            JsonObject root = JsonParser.parseString(Files.readString(f, StandardCharsets.UTF_8)).getAsJsonObject();
            serverListEnabled = boolValue(root, "serverlistMotdEnabled", true);

            JsonObject motds = obj(root, "motds");
            if (motds != null && motds.has("value") && motds.get("value").isJsonArray()) {
                for (JsonElement el : motds.getAsJsonArray("value")) {
                    if (!el.isJsonObject()) continue;
                    JsonObject o = el.getAsJsonObject();
                    String line1 = str(o, "line1");
                    String line2 = str(o, "line2");
                    if (line1.isBlank() && line2.isBlank()) {
                        line1 = " ";
                    }
                    int max = 0;
                    JsonObject pc = obj(o, "playerCount");
                    if (pc != null && pc.has("maxPlayers")) {
                        try { max = pc.get("maxPlayers").getAsInt(); } catch (Exception ignored) {}
                    }
                    entries.add(new Entry(line1, line2, max));
                }
            }

            if (root.has("motdLines") && root.get("motdLines").isJsonArray()) {
                for (JsonElement el : root.getAsJsonArray("motdLines")) {
                    if (el != null && el.isJsonPrimitive()) joinLines.add(el.getAsString());
                }
            }

            if (boolValue(root, "iconEnabled", true)) loadIcon(plugin);

            BotState.log("[MOTD] 已载入 Paradigm 配置：" + entries.size() + " 条服务器列表 MOTD，"
                    + joinLines.size() + " 条进服欢迎语。");
        } catch (Throwable t) {
            BotState.log("[MOTD] 读取 motd.json 失败：" + msg(t));
        }
    }

    private void loadIcon(Plugin plugin) {
        Path root = plugin.getServer().getWorldContainer().toPath();
        // 旧服把 icon.png 放在服务器根目录；也兼容 Paradigm 自己的 config/paradigm 下
        Path[] candidates = {
                root.resolve("icon.png"),
                root.resolve("server-icon.png"),
                dir.resolve("icon.png"),
                dir.resolve("icons").resolve("icon.png")
        };
        for (Path p : candidates) {
            if (!Files.isRegularFile(p)) continue;
            try {
                icon = plugin.getServer().loadServerIcon(p.toFile());
                BotState.log("[MOTD] 已加载服务器图标：" + p);
                return;
            } catch (Throwable t) {
                BotState.log("[MOTD] 图标 " + p + " 加载失败（需要 64x64 PNG）：" + msg(t));
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void onPing(ServerListPingEvent event) {
        if (!serverListEnabled || entries.isEmpty()) return;
        Entry e = entries.get(Math.floorMod(cursor.getAndIncrement(), entries.size()));
        String text = e.line1 + (e.line2.isBlank() ? "" : "\n" + e.line2);
        event.motd(LEGACY.deserialize(colorize(text)));
        if (e.maxPlayers > 0) {
            try { event.setMaxPlayers(e.maxPlayers); } catch (Exception ignored) {}
        }
        if (icon != null) {
            try { event.setServerIcon(icon); } catch (Exception ignored) {}
        }
    }

    /** 玩家进服时的欢迎语（Paradigm 的 motdLines） */
    public void sendJoin(Player p) {
        if (p == null || joinLines.isEmpty()) return;
        for (String line : joinLines) {
            String s = line.replace("{player}", p.getName());
            p.sendMessage(LEGACY.deserialize(colorize(s)));
        }
    }

    /**
     * Paradigm 的 {@code <color:red>}/{@code <bold>}/{@code </color>} 转成 § 代码；
     * 不认识的标签（包括 {@code <center>}）直接去掉。
     */
    static String colorize(String s) {
        if (s == null) return "";
        String out = s;
        out = out.replace("<bold>", "\u00a7l").replace("</bold>", "\u00a7r");
        out = out.replace("<reset>", "\u00a7r").replace("</color>", "\u00a7r");
        out = out.replace("<center>", "").replace("</center>", "");
        String[][] colors = {
                {"dark_red", "\u00a74"}, {"red", "\u00a7c"}, {"gold", "\u00a76"}, {"yellow", "\u00a7e"},
                {"dark_green", "\u00a72"}, {"green", "\u00a7a"}, {"aqua", "\u00a7b"}, {"dark_aqua", "\u00a73"},
                {"dark_blue", "\u00a71"}, {"blue", "\u00a79"}, {"light_purple", "\u00a7d"}, {"dark_purple", "\u00a75"},
                {"white", "\u00a7f"}, {"gray", "\u00a77"}, {"dark_gray", "\u00a78"}, {"black", "\u00a70"}
        };
        for (String[] c : colors) {
            out = out.replace("<color:" + c[0] + ">", c[1]);
        }
        // 去掉剩下不认识的 <...> 标签（不能误删 § 代码）
        out = out.replaceAll("</?[a-zA-Z_][^>]*>", "");
        return out;
    }

    private static boolean boolValue(JsonObject o, String k, boolean def) {
        try {
            if (o.has(k) && o.get(k).isJsonObject()) {
                JsonObject v = o.getAsJsonObject(k);
                if (v.has("value") && !v.get("value").isJsonNull()) return v.get("value").getAsBoolean();
            }
        } catch (Exception ignored) {}
        return def;
    }

    private static JsonObject obj(JsonObject o, String k) {
        try {
            return o.has(k) && o.get(k).isJsonObject() ? o.getAsJsonObject(k) : null;
        } catch (Exception e) {
            return null;
        }
    }

    private static String str(JsonObject o, String k) {
        try {
            return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsString() : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static String msg(Throwable t) {
        return t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
    }

    private static final class Entry {
        final String line1;
        final String line2;
        final int maxPlayers;

        Entry(String line1, String line2, int maxPlayers) {
            this.line1 = line1;
            this.line2 = line2;
            this.maxPlayers = maxPlayers;
        }
    }
}

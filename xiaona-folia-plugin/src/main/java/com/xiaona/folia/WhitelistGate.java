package com.xiaona.folia;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import org.bukkit.Bukkit;
import org.bukkit.OfflinePlayer;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.plugin.Plugin;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * 白名单模式的判定闸门（config.json 的 whitelist.enabled=true 时生效）。
 *
 * 谁绑定了游戏ID只有机器人本机知道。服务端顺着 SSE 事件流推 {@code whitelist_query}（带请求 id），
 * 机器人收到后用 HTTP POST 回 {@code /bridge/whitelist_response}；先查缓存，未命中才实时询问。
 *
 * 判定挂在 {@link AsyncPlayerPreLoginEvent}：服务器原版白名单给出 KICK_WHITELIST 时接管，
 * 在绑定名单里则 allow() 并补进白名单，否则用 kickMessage 踢出。
 */
public class WhitelistGate {
    private static final long QUERY_TIMEOUT_MS = 3000L;

    private final Plugin plugin;
    private final Config.Whitelist cfg;
    private final Set<String> bound = ConcurrentHashMap.newKeySet();
    private final Set<String> managed = ConcurrentHashMap.newKeySet();
    private final Set<String> exempt = ConcurrentHashMap.newKeySet();
    /** key(小写) → 机器人给的名字原样大小写，用来清掉旧的重复大小写条目 */
    private final Map<String, String> canonical = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<Boolean>> pending = new ConcurrentHashMap<>();
    private volatile McEvents events;
    /** 是否收到过机器人推来的整张名单；收到后才允许按名单反向删除白名单 */
    private volatile boolean fullList = false;
    /** 绑定名单缓存落盘位置（机器人不在线/服务器重启时也能按上次名单把门） */
    private volatile Path storeFile;

    public WhitelistGate(Plugin plugin, Config.Whitelist cfg) {
        this.plugin = plugin;
        this.cfg = cfg;
        if (cfg != null && cfg.exempt != null) {
            for (String s : cfg.exempt) if (s != null && !s.isBlank()) exempt.add(key(s));
        }
    }

    public void setEvents(McEvents e) { this.events = e; }

    /** 指定缓存文件并加载上次同步的绑定名单 */
    public void setStore(Path file) {
        this.storeFile = file;
        load();
    }

    private synchronized void load() {
        Path f = storeFile;
        if (f == null || !Files.isRegularFile(f)) return;
        try {
            String raw = new String(Files.readAllBytes(f), StandardCharsets.UTF_8);
            com.google.gson.JsonElement el = com.google.gson.JsonParser.parseString(raw);
            if (!el.isJsonArray()) return;
            int n = 0;
            for (com.google.gson.JsonElement it : el.getAsJsonArray()) {
                if (it == null || it.isJsonNull()) continue;
                String name = it.getAsString();
                if (name == null || name.isBlank()) continue;
                String k = key(name);
                bound.add(k);
                canonical.put(k, name.trim());
                n++;
            }
            if (n > 0) BotState.log("[白名单] 已加载本地绑定名单缓存：" + n + " 个");
        } catch (Exception e) {
            BotState.log("[白名单] 读取本地绑定名单缓存失败：" + e.getMessage());
        }
    }

    private synchronized void save() {
        Path f = storeFile;
        if (f == null) return;
        try {
            if (f.getParent() != null) Files.createDirectories(f.getParent());
            com.google.gson.JsonArray arr = new com.google.gson.JsonArray();
            for (String k : bound) arr.add(canonical.getOrDefault(k, k));
            Path tmp = f.resolveSibling(f.getFileName() + ".tmp");
            Files.write(tmp, arr.toString().getBytes(StandardCharsets.UTF_8));
            try {
                Files.move(tmp, f, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Exception e) {
                Files.move(tmp, f, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            BotState.log("[白名单] 保存本地绑定名单缓存失败：" + e.getMessage());
        }
    }

    public boolean enabled() { return cfg != null && cfg.enabled; }

    public int size() { return bound.size(); }

    public boolean full() { return fullList; }

    /** 服务器启动：白名单模式开 → 打开原版白名单，并把已缓存的绑定名单热加载进去 */
    public void onServerStarted() {
        if (!enabled()) return;
        try {
            if (!Bukkit.hasWhitelist()) {
                Bukkit.setWhitelist(true);
                BotState.log("🔐 白名单模式已开启：已启用服务器白名单，未在 QQ 绑定名单里的玩家将无法进服。");
            }
        } catch (Exception e) {
            BotState.error("[白名单] 启用服务器白名单失败: " + e.getMessage());
            return;
        }
        syncLive(false);
    }

    /** 单个玩家的绑定状态变化：先更新缓存，再在区域线程同步原版白名单 */
    public void setBound(String player, boolean isBound) {
        if (player == null || player.isBlank()) return;
        String key = key(player);
        if (isBound) {
            bound.add(key);
            canonical.put(key, player.trim());
        } else {
            bound.remove(key);
            canonical.remove(key);
        }
        save();
        if (!enabled()) return;
        Sched.global(plugin, () -> {
            try {
                if (isBound) grantByName(player);
                else revokeByName(player);
            } catch (Exception ignored) {}
        });
    }

    /** 整张绑定名单：权威整表同步，补上绑定的、收回已解绑的 */
    public void setAll(List<String> names) {
        Set<String> next = new HashSet<>();
        Map<String, String> canon = new ConcurrentHashMap<>();
        if (names != null) {
            for (String n : names) {
                if (n == null || n.isBlank()) continue;
                String k = key(n);
                next.add(k);
                canon.put(k, n.trim());
            }
        }
        bound.clear();
        bound.addAll(next);
        canonical.clear();
        canonical.putAll(canon);
        fullList = true;
        save();
        BotState.log("[白名单] 收到机器人绑定名单：" + next.size() + " 个，开始同步服务器白名单。");
        if (enabled()) syncLive(true);
    }

    /**
     * @param full true = 已拿到机器人的整张名单，可以按名单反向清理原版白名单里的旧名字；
     *             false = 启动时只有本地缓存，只补人、不删人。
     */
    private void syncLive(boolean full) {
        Set<String> snapshot = new HashSet<>(bound);
        Sched.global(plugin, () -> {
            try {
                for (String k : snapshot) grantByName(canonical.getOrDefault(k, k));
                if (full) {
                    for (OfflinePlayer op : new ArrayList<>(Bukkit.getWhitelistedPlayers())) {
                        String name = op.getName();
                        if (name == null || name.isBlank()) continue;
                        String k = key(name);
                        if (!snapshot.contains(k)) {
                            if (!isExempt(op, name)) revoke(op, name);
                            continue;
                        }
                        String want = canonical.get(k);
                        if (want != null && !want.equals(name)) {
                            // 同一个名字的大小写重复项（旧 Fabric 白名单遗留），只保留机器人给的原样大小写
                            revoke(op, name);
                        }
                    }
                } else {
                    List<String> toRevoke = new ArrayList<>(managed);
                    for (String name : toRevoke) {
                        if (!snapshot.contains(key(name))) revokeByName(name);
                    }
                }
            } catch (Exception e) {
                BotState.error("[白名单] 同步服务器白名单失败：" + e.getMessage());
            }
        });
    }

    private boolean isExempt(OfflinePlayer op, String name) {
        try {
            if (op.isOp()) return true;
        } catch (Exception ignored) {}
        return exempt.contains(key(name));
    }

    private void revoke(OfflinePlayer op, String name) {
        managed.remove(key(name));
        try {
            if (op.isWhitelisted()) {
                op.setWhitelisted(false);
                BotState.log("🔐 已把 " + name + " 移出服务器白名单（机器人名单里没有）");
            }
        } catch (Exception ignored) {}
    }

    /** 玩家预登录：接管原版白名单的 KICK_WHITELIST */
    public void handlePreLogin(AsyncPlayerPreLoginEvent event) {
        if (!enabled()) return;
        try {
            AsyncPlayerPreLoginEvent.Result result = event.getLoginResult();
            String name = event.getName();
            if (name == null || name.isBlank()) return;
            String key = key(name);

            // 已在原版白名单里也可能是旧服务器遗留的条目：拿到机器人整张名单后，
            // 同样要按 QQ 绑定名单复核（OP / exempt 例外），否则旧白名单会绕过绑定。
            if (result == AsyncPlayerPreLoginEvent.Result.ALLOWED) {
                if (!fullList) return;
                if (isExempt(Bukkit.getOfflinePlayer(name), name)) return;
                if (bound.contains(key)) return;
                Boolean live = queryBot(name);
                if (Boolean.TRUE.equals(live)) {
                    bound.add(key);
                    canonical.put(key, name);
                    grantAsync(name);
                    return;
                }
                event.disallow(AsyncPlayerPreLoginEvent.Result.KICK_WHITELIST, kickText());
                return;
            }
            if (result != AsyncPlayerPreLoginEvent.Result.KICK_WHITELIST) return;

            boolean isBound = bound.contains(key);
            if (!isBound) {
                Boolean live = queryBot(name);
                if (live != null) {
                    isBound = live;
                    if (live) {
                        bound.add(key);
                        canonical.put(key, name);
                    } else {
                        bound.remove(key);
                        canonical.remove(key);
                    }
                }
            }
            if (isBound) {
                event.allow();
                grantAsync(name);
            } else {
                event.disallow(AsyncPlayerPreLoginEvent.Result.KICK_WHITELIST, kickText());
            }
        } catch (Exception e) {
            BotState.error("[白名单] 预登录判定异常: " + e.getMessage());
        }
    }

    private void grantAsync(String name) {
        Sched.global(plugin, () -> {
            try { grantByName(name); } catch (Exception ignored) {}
        });
    }

    /** 机器人对实时询问的回答；顺手把缓存校正成最新 */
    public void answer(String reqId, String player, boolean isBound) {
        if (player != null && !player.isBlank()) {
            String key = key(player);
            if (isBound) {
                bound.add(key);
                canonical.put(key, player.trim());
            } else {
                bound.remove(key);
                canonical.remove(key);
            }
        }
        save();
        if (reqId == null) return;
        CompletableFuture<Boolean> f = pending.remove(reqId);
        if (f != null) f.complete(isBound);
    }

    private Boolean queryBot(String name) {
        McEvents ev = events;
        if (ev == null || ev.streamClients() <= 0) return null;
        String reqId = UUID.randomUUID().toString().replace("-", "");
        CompletableFuture<Boolean> f = new CompletableFuture<>();
        pending.put(reqId, f);
        try {
            ev.whitelistQuery(name, reqId);
            return f.get(QUERY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception e) {
            BotState.log("🔐 向 QQ 侧询问 " + name + " 的绑定状态超时，按缓存判定。");
            return null;
        } finally {
            pending.remove(reqId);
        }
    }

    private Component kickText() {
        String tmpl = cfg == null || cfg.kickMessage == null ? "你还未绑定游戏ID" : cfg.kickMessage;
        String g = cfg == null || cfg.group == null ? "" : cfg.group;
        return Component.text(tmpl.replace("{group}", g), NamedTextColor.YELLOW);
    }

    private void grantByName(String name) {
        if (name == null || name.isBlank()) return;
        try {
            OfflinePlayer op = Bukkit.getOfflinePlayer(name);
            if (!op.isWhitelisted()) {
                op.setWhitelisted(true);
                managed.add(key(name));
                BotState.log("🔐 已把 " + name + " 加入服务器白名单（QQ 已绑定）");
            } else {
                managed.add(key(name));
            }
        } catch (Exception ignored) {}
    }

    private void revokeByName(String name) {
        if (name == null || name.isBlank()) return;
        managed.remove(key(name));
        try {
            OfflinePlayer op = Bukkit.getOfflinePlayer(name);
            if (op.isWhitelisted()) {
                op.setWhitelisted(false);
                BotState.log("🔐 已把 " + name + " 移出服务器白名单（QQ 已解绑）");
            }
        } catch (Exception ignored) {}
    }

    private static String key(String n) {
        return n == null ? "" : n.toLowerCase(Locale.ROOT);
    }
}

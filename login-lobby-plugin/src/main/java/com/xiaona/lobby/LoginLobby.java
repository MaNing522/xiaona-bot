package com.xiaona.lobby;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.WorldBorder;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.FileWriter;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * 登录服：
 * - 玩家进服固定旁观、停在虚空出生点，世界边境 8 区块（128 格）
 * - 等 PluxLogin 会话 isLoggedIn，成功后再等 5 秒，通过 BungeeCord 插件消息送到主服
 * - 首次启动自动把 AuthMe 的 authme.db 导入 PluxLogin（小钠插件不在登录服）
 */
public final class LoginLobby extends JavaPlugin implements Listener {
    private final Map<UUID, Long> loggedAt = new HashMap<>();
    private World world;

    @Override
    public void onEnable() {
        world = Bukkit.getWorlds().get(0);
        world.setSpawnLocation(0, 100, 0);
        WorldBorder border = world.getWorldBorder();
        border.setCenter(0, 0);
        border.setSize(128);
        border.setDamageAmount(0);
        border.setWarningDistance(0);
        Bukkit.getPluginManager().registerEvents(this, this);
        Bukkit.getScheduler().runTaskTimer(this, this::tick, 20L, 20L);
        Bukkit.getScheduler().runTaskLater(this, this::importAuthMe, 200L);
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent e) {
        enterLimbo(e.getPlayer());
        e.getPlayer().sendTitle("§b请先登录", "§7/login 或 /register", 10, 80, 20);
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent e) {
        loggedAt.remove(e.getPlayer().getUniqueId());
    }

    private void enterLimbo(Player p) {
        if (p.getGameMode() != GameMode.SPECTATOR) p.setGameMode(GameMode.SPECTATOR);
        p.setAllowFlight(true);
        p.setFlying(true);
        p.setInvulnerable(true);
        p.setCollidable(false);
        Location loc = new Location(world, 0.5, 100.5, 0.5);
        p.teleport(loc);
    }

    private void tick() {
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (!isLoggedIn(p)) {
                loggedAt.remove(p.getUniqueId());
                if (p.getGameMode() != GameMode.SPECTATOR) enterLimbo(p);
                continue;
            }
            long now = System.currentTimeMillis();
            long at = loggedAt.computeIfAbsent(p.getUniqueId(), k -> now);
            if (now - at >= 5000L) {
                loggedAt.remove(p.getUniqueId());
                sendToMain(p);
            }
        }
    }

    private boolean isLoggedIn(Player p) {
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) return false;
            Object session = plux.getClass().getMethod("getPlayerSession", UUID.class)
                    .invoke(plux, p.getUniqueId());
            if (session == null) return false;
            return Boolean.TRUE.equals(session.getClass().getMethod("isLoggedIn").invoke(session));
        } catch (Throwable t) {
            return false;
        }
    }

    private void sendToMain(Player p) {
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream out = new DataOutputStream(bytes);
            out.writeUTF("Connect");
            out.writeUTF("main");
            p.sendPluginMessage(this, "BungeeCord", bytes.toByteArray());
            getLogger().info("送 " + p.getName() + " 去主服");
        } catch (Throwable t) {
            getLogger().warning("送 " + p.getName() + " 失败：" + t.getMessage());
        }
    }

    private void importAuthMe() {
        File marker = new File(getDataFolder(), "plux-authme-imported.txt");
        if (marker.isFile()) return;
        File db = new File(getDataFolder().getParentFile(), "AuthMe/authme.db");
        if (!db.isFile()) {
            getLogger().warning("没有找到 " + db.getAbsolutePath() + "，跳过 AuthMe 导入");
            return;
        }
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) {
                Bukkit.getScheduler().runTaskLater(this, this::importAuthMe, 100L);
                return;
            }
            ClassLoader cl = plux.getClass().getClassLoader();
            Class<?> srcCls = Class.forName("com.plux.login.importer.authme.SourceConfig", true, cl);
            Object src = srcCls.getMethod("sqlite", String.class, String.class)
                    .invoke(null, db.getAbsolutePath(), "authme");
            Object service = plux.getClass().getMethod("getAuthMeImportService").invoke(plux);
            Method dry = service.getClass().getMethod("dryRun", srcCls);
            Method imp = service.getClass().getMethod("importData", srcCls);
            Object dryReport = ((CompletableFuture<?>) dry.invoke(service, src)).get(90, TimeUnit.SECONDS);
            getLogger().info("AuthMe 预检：" + reportText(dryReport));
            Object report = ((CompletableFuture<?>) imp.invoke(service, src)).get(180, TimeUnit.SECONDS);
            getLogger().info("AuthMe 导入完成：" + reportText(report));
            File parent = marker.getParentFile();
            if (parent != null) parent.mkdirs();
            try (FileWriter w = new FileWriter(marker)) { w.write(reportText(report)); }
        } catch (Throwable t) {
            getLogger().warning("AuthMe 导入失败：" + t);
        }
    }

    private static String reportText(Object r) {
        if (r == null) return "null";
        try {
            Class<?> c = r.getClass();
            return "total=" + c.getMethod("getTotal").invoke(r)
                    + " imported=" + c.getMethod("getImported").invoke(r)
                    + " skipped=" + c.getMethod("getSkipped").invoke(r)
                    + " conflicts=" + c.getMethod("getConflicts").invoke(r)
                    + " failed=" + c.getMethod("getFailed").invoke(r);
        } catch (Throwable t) {
            return String.valueOf(r);
        }
    }
}

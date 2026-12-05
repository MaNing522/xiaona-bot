package com.xiaona.folia;

import io.papermc.paper.event.player.AsyncChatEvent;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerAdvancementDoneEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;

/** 游戏事件 → 桥事件队列 */
public class EventListeners implements Listener {
    private final XiaonaPlugin plugin;

    public EventListeners(XiaonaPlugin plugin) {
        this.plugin = plugin;
    }

    private boolean pushEnabled() {
        RuntimeToggles t = plugin.toggles();
        return t != null && t.enabled && t.chatToBridge;
    }

    private static String plain(net.kyori.adventure.text.Component c) {
        return c == null ? "" : PlainTextComponentSerializer.plainText().serialize(c);
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onChat(AsyncChatEvent event) {
        if (!pushEnabled()) return;
        try {
            Player p = event.getPlayer();
            plugin.events().chat(p.getName(), plain(event.message()), p.isOp());
        } catch (Exception ignored) {}
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onJoin(PlayerJoinEvent event) {
        plugin.onPlayerJoin(event.getPlayer(), true);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent event) {
        plugin.onPlayerQuit(event.getPlayer(), true);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onRespawn(PlayerRespawnEvent event) {
        plugin.onPlayerRespawn(event.getPlayer());
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onDeath(PlayerDeathEvent event) {
        if (!pushEnabled()) return;
        try {
            Player p = event.getPlayer();
            String text = ZhText.render(event.deathMessage());
            if (!text.isBlank()) plugin.events().death(p.getName(), text);
        } catch (Exception ignored) {}
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onAdvancement(PlayerAdvancementDoneEvent event) {
        if (!pushEnabled()) return;
        try {
            String text = ZhText.render(event.message());
            if (!text.isBlank()) plugin.events().advancement(event.getPlayer().getName(), text);
        } catch (Exception ignored) {}
    }

    @EventHandler(priority = EventPriority.NORMAL)
    public void onPreLogin(AsyncPlayerPreLoginEvent event) {
        // Paradigm 名单优先：被封的直接按旧封禁屏踢掉，不再进白名单判定
        if (ParadigmStore.kickIfBanned(event)) return;
        WhitelistGate gate = plugin.whitelistGate();
        if (gate != null) gate.handlePreLogin(event);
    }
}

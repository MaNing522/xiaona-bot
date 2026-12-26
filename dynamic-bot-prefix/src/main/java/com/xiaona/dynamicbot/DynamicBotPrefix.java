package com.xiaona.dynamicbot;

import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.plugin.java.JavaPlugin;
import org.leavesmc.leaves.entity.bot.BotCreator;
import org.leavesmc.leaves.event.bot.BotCreateEvent;

import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Leaves 的 prefix/suffix 是静态字符串，不支持“召唤者ID”占位符。
 * 将 leaves.yml 的 prefix/suffix 置空，由本插件在 BotCreateEvent 中
 * 取消原事件，再用 <召唤者ID>_<原始名字>_bot 重新生成。
 */
public final class DynamicBotPrefix extends JavaPlugin implements Listener {
    private static final String SUFFIX = "_bot";
    private final Set<UUID> respawning = ConcurrentHashMap.newKeySet();

    @Override
    public void onEnable() {
        getServer().getPluginManager().registerEvents(this, this);
    }

    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onBotCreate(BotCreateEvent event) {
        if (event.getReason() != BotCreateEvent.CreateReason.COMMAND) return;
        if (!(event.getCreator() instanceof Player player)) return;
        if (respawning.remove(player.getUniqueId())) return;

        String raw = event.getBot();
        if (raw == null || raw.isBlank()) return;
        String creator = player.getName();
        int keep = Math.max(4, 16 - creator.length() - 1 - SUFFIX.length());
        if (raw.length() > keep) raw = raw.substring(0, keep);
        String full = creator + "_" + raw + SUFFIX;
        if (full.length() > 16) {
            getLogger().warning("假人名超过 16 字符，跳过动态前缀: " + full);
            return;
        }

        event.setCancelled(true);
        respawning.add(player.getUniqueId());
        try {
            BotCreator.of(raw, event.getCreateLocation() == null ? player.getLocation() : event.getCreateLocation())
                    .name(full)
                    .creator(player)
                    .spawn();
            getLogger().info("已生成 " + full);
        } catch (Throwable t) {
            getLogger().warning("生成 " + full + " 失败: " + t);
        } finally {
            respawning.remove(player.getUniqueId());
        }
    }
}

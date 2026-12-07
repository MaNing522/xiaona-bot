package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.entity.Entity;
import org.bukkit.plugin.Plugin;
import org.bukkit.scheduler.BukkitTask;

/**
 * Paper/Leaves 调度兼容层。
 *
 * Folia 的 RegionScheduler / AsyncScheduler / EntityScheduler 在 Paper、Leaves 上不存在，
 * 这里统一改回 Bukkit 主线程调度；HTTP 线程调用时会自动切回主线程，行为与 Folia 版本一致。
 */
public final class Sched {
    private Sched() {}

    /** 主线程执行（对应 Folia 的 global region） */
    public static void global(Plugin plugin, Runnable r) {
        Bukkit.getScheduler().runTask(plugin, r);
    }

    /** 实体线程执行（Paper 就是主线程） */
    public static void entity(Plugin plugin, Entity entity, Runnable r) {
        if (entity == null || !entity.isValid()) return;
        Bukkit.getScheduler().runTask(plugin, () -> {
            if (entity.isValid()) r.run();
        });
    }

    /** 兼容 Folia 的 5 参数调用（retired/delay 在 Paper 上忽略） */
    public static void entity(Plugin plugin, Entity entity, Runnable r, Runnable retired, long delayTicks) {
        entity(plugin, entity, r);
    }

    public static BukkitTask asyncTimer(Plugin plugin, Runnable r, long delayTicks, long periodTicks) {
        return Bukkit.getScheduler().runTaskTimerAsynchronously(plugin, r, delayTicks, periodTicks);
    }

    public static BukkitTask asyncLater(Plugin plugin, Runnable r, long delayTicks) {
        return Bukkit.getScheduler().runTaskLaterAsynchronously(plugin, r, delayTicks);
    }

    /** 实体固定周期任务（在线检测 + 主线程执行） */
    public static BukkitTask entityTimer(Plugin plugin, Entity entity, Runnable r, long delayTicks, long periodTicks) {
        return Bukkit.getScheduler().runTaskTimer(plugin, () -> {
            if (entity.isValid()) r.run();
        }, delayTicks, periodTicks);
    }
}

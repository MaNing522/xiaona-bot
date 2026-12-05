package com.xiaona.folia;

import org.bukkit.plugin.Plugin;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Plan 可用性判定：先看 Bukkit 插件列表里有没有 Plan，没有则探活面板（任何 HTTP 响应都算在线）。
 * 结果缓存 60 秒。
 */
public final class PlanAvailability {
    private final Plugin plugin;
    private final Config.Plan cfg;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();

    private volatile long checkedAt = 0L;
    private volatile boolean available = false;
    private volatile boolean modLoaded = false;
    private volatile String reason = "尚未检测";

    public PlanAvailability(Plugin plugin, Config.Plan cfg) {
        this.plugin = plugin;
        this.cfg = cfg;
    }

    public synchronized boolean available() { refresh(); return available; }
    public synchronized boolean modLoaded() { refresh(); return modLoaded; }

    public synchronized Map<String, Object> status() {
        refresh();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("available", available);
        m.put("modLoaded", modLoaded);
        m.put("reason", reason);
        return m;
    }

    private void refresh() {
        long now = System.currentTimeMillis();
        if (now - checkedAt < 60_000L) return;
        checkedAt = now;
        try {
            modLoaded = plugin.getServer().getPluginManager().isPluginEnabled("Plan");
        } catch (Exception e) {
            modLoaded = false;
        }
        if (cfg == null || !cfg.enabled) {
            available = false;
            reason = "plan.enabled=false，玩家数据查询已禁用";
            return;
        }
        if (modLoaded) {
            available = true;
            reason = "检测到 Plan 插件";
            return;
        }
        available = probe();
        reason = available ? "Plan 面板可访问" : "未安装 Plan，且面板连不上 " + cfg.url;
    }

    /** 任何 HTTP 响应都算在线（只有连不上/超时才判不可用） */
    private boolean probe() {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(cfg.url + "/v1/server"))
                    .timeout(Duration.ofMillis(Math.min(cfg.timeoutMs, 3000)))
                    .GET()
                    .build();
            http.send(req, HttpResponse.BodyHandlers.discarding());
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}

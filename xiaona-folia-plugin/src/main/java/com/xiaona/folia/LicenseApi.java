package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 外部 App 的卡密接口（{@code /app/license/activate|verify|deactivate}）。
 *
 * <p>和 {@code /bridge/*} 完全分开：<b>不复用</b> bot 与服之间的 HMAC 共享密钥
 * （那个 secret 只能留在服务端和机器人之间），外部程序拿到的凭据只有卡密本身。
 * 可选的 App 级 API Key（config 的 license.appKey，请求头 X-App-Key）用来挡住裸扫，
 * 再叠加「按 IP」「按卡密」两路每分钟限流，防爆破。
 */
public class LicenseApi {
    private static final int MAX_CODE_LEN = 64;
    private static final int MAX_DEVICE_LEN = 128;
    private static final int RATE_MAP_LIMIT = 4096;

    private final LicenseStore store;
    private final Config.License cfg;
    private final Gson gson = new Gson();
    private final Map<String, Deque<Long>> ipHits = new ConcurrentHashMap<>();
    private final Map<String, Deque<Long>> codeHits = new ConcurrentHashMap<>();

    public LicenseApi(LicenseStore store, Config.License cfg) {
        this.store = store;
        this.cfg = cfg == null ? new Config.License() : cfg;
    }

    /** 入口：body 已由调用方读完，ip 是真实来源地址 */
    public void handle(HttpExchange ex, String body, String ip) throws IOException {
        if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
            sendJson(ex, 405, Map.of("valid", false, "message", "只支持 POST"));
            return;
        }
        String action = actionOf(ex.getRequestURI().getPath());
        if (action == null) {
            sendJson(ex, 404, Map.of("valid", false, "message", "未知接口"));
            return;
        }

        // 1) App 级 API Key（可选，配置了才校验）
        if (!appKeyOk(header(ex, "X-App-Key"))) {
            sendJson(ex, 401, Map.of("valid", false, "message", "App Key 无效"));
            return;
        }

        // 2) 按 IP 限流
        trimRates();
        if (!allow(ipHits, "ip:" + ip, cfg.ipPerMinute)) {
            sendJson(ex, 429, Map.of("valid", false, "message", "请求过于频繁，请稍后再试"));
            return;
        }

        // 3) 解析参数
        String code;
        String deviceId;
        try {
            JsonObject obj = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
            code = str(obj, "code");
            deviceId = str(obj, "deviceId");
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("valid", false, "message", "请求体不是合法 JSON"));
            return;
        }
        if (code.isEmpty() || deviceId.isEmpty()) {
            sendJson(ex, 400, Map.of("valid", false, "message", "缺少 code 或 deviceId"));
            return;
        }
        if (code.length() > MAX_CODE_LEN || deviceId.length() > MAX_DEVICE_LEN) {
            sendJson(ex, 400, Map.of("valid", false, "message", "参数过长"));
            return;
        }

        // 4) 按卡密限流（防针对同一卡密的爆破）
        if (!allow(codeHits, "code:" + LicenseStore.normalize(code), cfg.codePerMinute)) {
            sendJson(ex, 429, Map.of("valid", false, "message", "请求过于频繁，请稍后再试"));
            return;
        }

        LicenseStore.Result r = switch (action) {
            case "activate" -> store.activate(code, deviceId);
            case "verify" -> store.verify(code, deviceId);
            case "deactivate" -> store.deactivate(code, deviceId);
            default -> null;
        };
        if (r == null) {
            sendJson(ex, 404, Map.of("valid", false, "message", "未知接口"));
            return;
        }
        if (r.valid() && ("activate".equals(action) || "deactivate".equals(action))) {
            BotState.log("[卡密] " + ("activate".equals(action) ? "激活" : "解绑")
                    + "成功 ip=" + ip + " device=" + shortId(deviceId));
        }
        sendResult(ex, r);
    }

    // ---------- 输出 ----------
    private void sendResult(HttpExchange ex, LicenseStore.Result r) throws IOException {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("valid", r.valid());
        out.put("message", r.message());
        out.put("status", r.status());
        out.put("expiresAt", r.expiresAt() > 0 ? Instant.ofEpochMilli(r.expiresAt()).toString() : null);
        sendJson(ex, 200, out);
    }

    private void sendJson(HttpExchange ex, int status, Map<String, ?> body) throws IOException {
        byte[] bytes = gson.toJson(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }

    // ---------- 工具 ----------
    private static String actionOf(String path) {
        if (path == null) return null;
        String p = path.endsWith("/") ? path.substring(0, path.length() - 1) : path;
        int i = p.lastIndexOf('/');
        String a = i >= 0 ? p.substring(i + 1) : p;
        return switch (a) {
            case "activate", "verify", "deactivate" -> a;
            default -> null;
        };
    }

    private boolean appKeyOk(String got) {
        String want = cfg.appKey;
        if (want == null || want.isBlank()) return true;
        if (got == null || got.isBlank()) return false;
        return MessageDigest.isEqual(want.trim().getBytes(StandardCharsets.UTF_8),
                got.trim().getBytes(StandardCharsets.UTF_8));
    }

    private static boolean allow(Map<String, Deque<Long>> map, String key, int perMinute) {
        if (perMinute <= 0) return true;
        long now = System.currentTimeMillis();
        Deque<Long> q = map.computeIfAbsent(key, k -> new ArrayDeque<>());
        synchronized (q) {
            while (!q.isEmpty() && now - q.peekFirst() > 60_000L) q.pollFirst();
            if (q.size() >= perMinute) return false;
            q.addLast(now);
        }
        return true;
    }

    /** 限流表防无限增长：超过阈值时清掉一分钟内没有新请求的键 */
    private void trimRates() {
        if (ipHits.size() + codeHits.size() < RATE_MAP_LIMIT) return;
        long now = System.currentTimeMillis();
        ipHits.entrySet().removeIf(e -> {
            Deque<Long> q = e.getValue();
            synchronized (q) {
                return q.isEmpty() || now - q.peekLast() > 60_000L;
            }
        });
        codeHits.entrySet().removeIf(e -> {
            Deque<Long> q = e.getValue();
            synchronized (q) {
                return q.isEmpty() || now - q.peekLast() > 60_000L;
            }
        });
    }

    private static String header(HttpExchange ex, String name) {
        String v = ex.getRequestHeaders().getFirst(name);
        return v == null ? "" : v;
    }

    private static String str(JsonObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) return "";
        try {
            return obj.get(key).getAsString().trim();
        } catch (Exception e) {
            return "";
        }
    }

    private static String shortId(String s) {
        if (s == null) return "";
        return s.length() <= 12 ? s : s.substring(0, 12);
    }

    /** 与 BridgeServer 的 clientIp 逻辑保持一致（取 X-Forwarded-For 首个地址，否则远端地址） */
    public static String clientIp(HttpExchange ex) {
        try {
            String xff = ex.getRequestHeaders().getFirst("X-Forwarded-For");
            if (xff != null && !xff.isBlank()) return xff.split(",")[0].trim();
            InetSocketAddress a = ex.getRemoteAddress();
            if (a != null && a.getAddress() != null) return a.getAddress().getHostAddress();
        } catch (Exception ignored) {}
        return "unknown";
    }
}

package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpContext;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpPrincipal;
import org.bukkit.BanEntry;
import org.bukkit.BanList;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.messaging.Messenger;
import org.bukkit.plugin.messaging.PluginMessageListener;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * 纯游戏内数据包桥（不再监听任何 HTTP 端口）。
 *
 * <p>机器人本机的小钠 MC 客户端（{@code bridge.player}，默认 xiaona）以玩家身份进主服，
 * 双方通过 Minecraft 自定义数据包通道 {@code xiaona:bridge} 交换 JSON：
 * <ul>
 *   <li>游戏事件（聊天/进出服/死亡/成就/私聊）→ 实时发给小钠客户端；</li>
 *   <li>机器人请求（注入文本 / 执行命令 / 同步白名单 / 查询状态等）→ 走同一条数据包通道，</li>
 *   <li>消息统一 gzip 压缩后按 16KB 分片，包内带 4 字节传输号 + 2 字节序号/总数。</li>
 * </ul>
 * 请求签名仍沿用 {@link BridgeAuth}（HMAC-SHA256）；接收端只认配置的桥玩家，签名不对直接拒绝。
 */
public class BridgeChannel {
    public static final String CHANNEL = "xiaona:bridge";
    private static final int CHUNK_BYTES = 16000;
    private static final int MAX_TEXT = 2000;
    private static final int MAX_TARGETS = 64;
    private static final int MAX_PLAN_BODY = 8 * 1024 * 1024;
    private static final List<String> PLAN_HEAVY_KEYS = List.of(
            "gm_series", "world_series", "world_pie_series", "server_pie_series", "server_pie_colors",
            "ping_graph", "calendar_series", "punchcard_series", "player_deaths", "player_kills",
            "extensions", "connections");
    private static final int PLAN_MAX_SESSIONS = 5;
    private static final Gson GSON = new Gson();
    private static final HttpClient PLAN_HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();
    private static final java.util.regex.Pattern PLAN_SERVER_UUID =
            java.util.regex.Pattern.compile("^\\s*UUID:\\s*\"?([0-9a-fA-F-]{36})\"?\\s*$");

    private final Plugin plugin;
    private final String version;
    private final Config cfg;
    private final Config.Bridge bcfg;
    private final Config.Plan pcfg;
    private final McEvents events;
    private final RuntimeToggles toggles;
    private final BridgeAuth auth;
    private final BindBoard board;
    private final WhitelistGate whitelistGate;
    private final PositionHistory positions;
    private final PlanAvailability planAvail;

    private final ExecutorService workers = Executors.newFixedThreadPool(4, r -> {
        Thread t = new Thread(r, "xiaona-channel-worker");
        t.setDaemon(true);
        return t;
    });
    private final AtomicInteger outTransferId = new AtomicInteger();
    private final Map<Integer, IncomingTransfer> incoming = new ConcurrentHashMap<>();
    private final Object streamLock = new Object();
    private volatile boolean started = false;
    private volatile Player bridgePlayer;
    private volatile Player streamPlayer;
    private volatile PluginMessageListener listener;

    private final AtomicInteger windowCount = new AtomicInteger();
    private volatile long windowStart = System.currentTimeMillis();
    private final AtomicInteger cmdCount = new AtomicInteger();
    private volatile long cmdWindowStart = System.currentTimeMillis();

    public BridgeChannel(Plugin plugin, String version, Config cfg, McEvents events, RuntimeToggles toggles,
                         BindBoard board, WhitelistGate whitelistGate, PositionHistory positions) {
        this.plugin = plugin;
        this.version = version;
        this.cfg = cfg;
        this.bcfg = cfg.bridge;
        this.pcfg = cfg.plan == null ? new Config.Plan() : cfg.plan;
        this.events = events;
        this.toggles = toggles;
        this.board = board;
        this.whitelistGate = whitelistGate;
        this.positions = positions;
        this.auth = new BridgeAuth(cfg.bridge);
        this.planAvail = new PlanAvailability(plugin, this.pcfg);
    }

    public boolean isRunning() { return started; }

    public String statusLine() {
        Player bp = bridgePlayer;
        Player sp = streamPlayer;
        if (bp == null || !bp.isOnline()) return "数据包桥：等待小钠客户端进主服（通道 " + CHANNEL + "）";
        if (sp == null) return "数据包桥：小钠客户端已进服（" + bp.getName() + "），尚未订阅事件";
        return "数据包桥：已连接（" + bp.getName() + "，纯游戏协议）";
    }

    public void logCapabilities() {
        BotState.log("[封禁] 使用原版封禁名单");
        if (!pcfg.enabled) {
            BotState.log("[Plan] plan.enabled=false，玩家数据查询已禁用");
        } else if (planAvail.modLoaded()) {
            BotState.log("[Plan] 检测到 Plan，玩家数据查询可用");
        } else {
            BotState.log("[Plan] 未检测到 Plan：按面板探活结果决定是否启用（连不上则禁用玩家查询）");
        }
    }

    public boolean start() {
        if (started) return true;
        if (bcfg == null || !bcfg.enabled) {
            BotState.log("桥已关闭（config.json 的 bridge.enabled=false），未启用数据包桥。");
            return false;
        }
        if (!auth.secretValid()) {
            BotState.error("桥未启动：bridge.secret 未配置或短于 " + BridgeAuth.MIN_SECRET_LEN + " 个字符。");
            BotState.log("👉 把机器人 .env 里的 MC_BRIDGE_SECRET（至少 32 字符）填进 plugins/Xiaona/config.json 的 bridge.secret。");
            return false;
        }
        try {
            Messenger m = Bukkit.getServer().getMessenger();
            m.registerOutgoingPluginChannel(plugin, CHANNEL);
            listener = (channel, player, message) -> {
                try { onPayload(player, message); }
                catch (Throwable t) { BotState.error("[桥] 处理数据包失败：" + t); }
            };
            m.registerIncomingPluginChannel(plugin, CHANNEL, listener);
        } catch (Throwable t) {
            BotState.error("注册数据包通道失败：" + t);
            return false;
        }
        events.setPushHook(this::onGameEvent);
        started = true;
        BotState.log("🛰️ 数据包桥已就绪：通道 " + CHANNEL + "（纯游戏协议，不监听任何端口）");
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (isBridgePlayer(p)) { onPlayerJoin(p); break; }
        }
        return true;
    }

    public void stop() {
        started = false;
        try { events.setPushHook(null); } catch (Exception ignored) {}
        PluginMessageListener l = listener;
        listener = null;
        if (l != null) {
            try { Bukkit.getServer().getMessenger().unregisterIncomingPluginChannel(plugin, CHANNEL, l); } catch (Exception ignored) {}
        }
        try { Bukkit.getServer().getMessenger().unregisterOutgoingPluginChannel(plugin, CHANNEL); } catch (Exception ignored) {}
        synchronized (streamLock) {
            if (streamPlayer != null) {
                try { events.removeStreamClient(); } catch (Exception ignored) {}
                streamPlayer = null;
            }
        }
        bridgePlayer = null;
        workers.shutdownNow();
    }

    // ---------- 玩家进出 ----------
    private boolean isBridgePlayer(Player p) {
        if (p == null || bcfg == null) return false;
        String want = bcfg.player == null || bcfg.player.isBlank() ? "xiaona" : bcfg.player.trim();
        return p.getName() != null && p.getName().equalsIgnoreCase(want);
    }

    public void onPlayerJoin(Player p) {
        if (!isBridgePlayer(p)) return;
        bridgePlayer = p;
        BotState.log("[桥] 小钠客户端已进入主服（" + p.getName() + "），数据包通道可用");
        JsonObject online = new JsonObject();
        online.addProperty("t", "online");
        online.addProperty("version", version);
        sendObj(p, online);
    }

    public void onPlayerQuit(Player p) {
        if (p == null) return;
        synchronized (streamLock) {
            if (streamPlayer != null && streamPlayer.getUniqueId().equals(p.getUniqueId())) {
                streamPlayer = null;
                try { events.removeStreamClient(); } catch (Exception ignored) {}
                BotState.log("[桥] 事件订阅已断开（" + p.getName() + " 离开主服）");
            }
        }
        if (bridgePlayer != null && bridgePlayer.getUniqueId().equals(p.getUniqueId())) {
            bridgePlayer = null;
        }
    }

    // ---------- 收包 / 分片重组 ----------
    private static final class IncomingTransfer {
        final int total;
        final byte[][] parts;
        int got = 0;
        IncomingTransfer(int total) { this.total = total; this.parts = new byte[total][]; }
    }

    private void onPayload(Player sender, byte[] data) {
        if (!isBridgePlayer(sender)) return;
        JsonObject msg = decode(data);
        if (msg == null) return;
        String t = opt(msg, "t");
        if ("req".equals(t)) handleReq(sender, msg);
        else if ("stream".equals(t)) handleStream(sender, msg);
        else if ("ping".equals(t)) {
            JsonObject pong = new JsonObject();
            pong.addProperty("t", "pong");
            sendObj(sender, pong);
        }
    }

    private JsonObject decode(byte[] data) {
        if (data == null || data.length < 8 || data.length > 33000) return null;
        ByteBuffer bb = ByteBuffer.wrap(data).order(ByteOrder.BIG_ENDIAN);
        int id = bb.getInt();
        int idx = bb.getShort() & 0xFFFF;
        int total = bb.getShort() & 0xFFFF;
        if (total < 1 || total > 4096 || idx >= total) return null;
        byte[] part = new byte[data.length - 8];
        bb.get(part);
        synchronized (incoming) {
            IncomingTransfer tr = incoming.computeIfAbsent(id, k -> new IncomingTransfer(total));
            if (tr.total != total || tr.parts[idx] != null) {
                incoming.remove(id);
                return null;
            }
            tr.parts[idx] = part;
            tr.got++;
            if (tr.got < tr.total) return null;
            incoming.remove(id);
            int len = 0;
            for (byte[] p : tr.parts) len += p.length;
            byte[] all = new byte[len];
            int off = 0;
            for (byte[] p : tr.parts) { System.arraycopy(p, 0, all, off, p.length); off += p.length; }
            try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(all))) {
                byte[] raw = in.readAllBytes();
                return JsonParser.parseString(new String(raw, StandardCharsets.UTF_8)).getAsJsonObject();
            } catch (Exception e) {
                BotState.error("[桥] 解包失败：" + e.getMessage());
                return null;
            }
        }
    }

    private void sendObj(Player p, JsonObject obj) {
        if (p == null || !p.isOnline()) return;
        byte[] raw;
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (GZIPOutputStream gz = new GZIPOutputStream(bos)) {
                gz.write(obj.toString().getBytes(StandardCharsets.UTF_8));
            }
            raw = bos.toByteArray();
        } catch (Exception e) {
            return;
        }
        int total = Math.max(1, (raw.length + CHUNK_BYTES - 1) / CHUNK_BYTES);
        int tid = outTransferId.incrementAndGet();
        for (int i = 0; i < total; i++) {
            final int off = i * CHUNK_BYTES;
            final int len = Math.min(CHUNK_BYTES, raw.length - off);
            final int partIdx = i;
            ByteBuffer bb = ByteBuffer.allocate(8 + len).order(ByteOrder.BIG_ENDIAN);
            bb.putInt(tid).putShort((short) partIdx).putShort((short) total).put(raw, off, len);
            final byte[] packet = bb.array();
            Sched.global(plugin, () -> {
                try {
                    if (plugin.isEnabled() && p.isOnline()) p.sendPluginMessage(plugin, CHANNEL, packet);
                } catch (Exception ignored) {}
            });
        }
    }

    // ---------- 事件推送 ----------
    private void onGameEvent(McEvents.Event e) {
        Player sp = streamPlayer;
        if (sp == null || !sp.isOnline()) return;
        JsonObject m = new JsonObject();
        m.addProperty("t", "event");
        m.add("event", GSON.toJsonTree(eventJson(e)));
        sendObj(sp, m);
    }

    private void sendHello(Player p) {
        JsonObject m = new JsonObject();
        m.addProperty("t", "hello");
        m.addProperty("lastSeq", events.lastSeq());
        m.addProperty("chatPrefix", bcfg.chatPrefix);
        m.addProperty("privateCommand", bcfg.privateCommand);
        sendObj(p, m);
    }

    private void handleStream(Player sender, JsonObject msg) {
        JsonObject headers = msg.has("headers") && msg.get("headers").isJsonObject()
                ? msg.getAsJsonObject("headers") : new JsonObject();
        String err = verifyHeaders(sender.getAddress(), headers, "");
        if (err != null) {
            BotState.error("[桥] 拒绝来自 " + sender.getName() + " 的事件订阅：" + err);
            return;
        }
        long since = 0;
        try {
            if (msg.has("since") && !msg.get("since").isJsonNull()) since = msg.get("since").getAsLong();
        } catch (Exception ignored) {}
        synchronized (streamLock) {
            if (streamPlayer == null) {
                if (!events.addStreamClient(bcfg.maxStreamClients)) {
                    BotState.error("[桥] 事件订阅数已达上限 " + bcfg.maxStreamClients + "，拒绝新订阅");
                    return;
                }
            }
            streamPlayer = sender;
        }
        long cur = events.lastSeq();
        long from;
        if (since <= 0) {
            from = cur;
        } else if (since > cur) {
            BotState.log("[桥] 客户端事件序号 " + since + " 大于服务端当前 " + cur + "（服务端重启过），已从当前位置重新对齐。");
            from = cur;
        } else {
            if (since < events.firstSeq() - 1) {
                JsonObject gap = new JsonObject();
                gap.addProperty("t", "gap");
                sendObj(sender, gap);
            }
            from = since;
        }
        sendHello(sender);
        for (McEvents.Event e : events.after(from)) {
            JsonObject m = new JsonObject();
            m.addProperty("t", "event");
            m.add("event", GSON.toJsonTree(eventJson(e)));
            sendObj(sender, m);
        }
    }

    private static Map<String, Object> eventJson(McEvents.Event e) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("seq", e.seq);
        m.put("type", e.type);
        m.put("player", e.player);
        m.put("text", e.text);
        m.put("time", e.time);
        m.put("op", e.op);
        if (e.ip != null && !e.ip.isEmpty()) m.put("ip", e.ip);
        return m;
    }

    // ---------- 请求分发（类 HTTP 语义，但只走数据包通道） ----------
    private static final class Resp {
        final int status;
        final String body;
        Resp(int status, String body) { this.status = status; this.body = body == null ? "" : body; }
    }

    private void handleReq(Player sender, JsonObject msg) {
        int id = 0;
        try { if (msg.has("id")) id = msg.get("id").getAsInt(); } catch (Exception ignored) {}
        String method = opt(msg, "method");
        String path = opt(msg, "path");
        String body = "";
        try {
            if (msg.has("body") && !msg.get("body").isJsonNull()) body = msg.get("body").getAsString();
        } catch (Exception ignored) {}
        final String bodyF = body == null ? "" : body;
        JsonObject headers = msg.has("headers") && msg.get("headers").isJsonObject()
                ? msg.getAsJsonObject("headers") : new JsonObject();
        String ip = realIpOf(sender);
        String err = auth.verify(ip, hget(headers, "X-Xiaona-Ts"), hget(headers, "X-Xiaona-Nonce"),
                hget(headers, "X-Xiaona-Sig"), bodyF);
        if (err != null) {
            BotState.error("[桥] 拒绝来自 " + sender.getName() + " 的 " + path + "：" + err);
            sendRes(sender, id, 401, GSON.toJson(Map.of("ok", false, "error", err)));
            return;
        }
        final String methodF = method == null || method.isBlank() ? "GET" : method;
        final String pathF = path;
        final int reqId = id;
        final JsonObject headersF = headers;
        workers.submit(() -> {
            Resp r;
            try {
                r = dispatch(sender, methodF, pathF, headersF, bodyF);
            } catch (Throwable t) {
                r = new Resp(500, GSON.toJson(Map.of("ok", false, "error", String.valueOf(t.getMessage()))));
            }
            sendRes(sender, reqId, r.status, r.body);
        });
    }

    private void sendRes(Player p, int id, int status, String body) {
        JsonObject out = new JsonObject();
        out.addProperty("t", "res");
        out.addProperty("id", id);
        out.addProperty("status", status);
        out.addProperty("body", body == null ? "" : body);
        sendObj(p, out);
    }

    private interface Handler { void handle(HttpExchange ex, String body) throws IOException; }

    private Handler handlerFor(String path) {
        if (path == null) return null;
        switch (path) {
            case "/bridge/status": return this::handleStatus;
            case "/bridge/send": return this::handleSend;
            case "/bridge/players": return this::handlePlayers;
            case "/bridge/positions": return this::handlePositions;
            case "/bridge/homes": return this::handleHomes;
            case "/bridge/plux/account": return this::handlePluxAccount;
            case "/bridge/plux/password": return this::handlePluxPassword;
            case "/bridge/plux/qq": return this::handlePluxQQ;
            case "/bridge/plux/import-authme": return this::handlePluxImportAuthme;
            case "/bridge/player": return this::handlePlanPlayer;
            case "/bridge/bindcheck": return this::handleBindCheck;
            case "/bridge/whitelist": return this::handleWhitelist;
            case "/bridge/whitelist_response": return this::handleWhitelistResponse;
            case "/bridge/command": return this::handleCommand;
            case "/bridge/suggest": return this::handleSuggest;
            case "/bridge/ban": return this::handleBan;
            case "/bridge/bans": return this::handleBans;
            default: return null;
        }
    }

    private Resp dispatch(Player sender, String method, String pathWithQuery, JsonObject headers, String body) {
        if (pathWithQuery == null || pathWithQuery.isBlank()) {
            return new Resp(400, GSON.toJson(Map.of("ok", false, "error", "缺少 path")));
        }
        String path = pathWithQuery.startsWith("/") ? pathWithQuery : "/" + pathWithQuery;
        URI uri;
        try {
            uri = URI.create(path);
        } catch (Exception e) {
            return new Resp(400, GSON.toJson(Map.of("ok", false, "error", "path 不合法")));
        }
        Handler h = handlerFor(uri.getPath());
        if (h == null) {
            return new Resp(404, GSON.toJson(Map.of("ok", false, "error", "unknown endpoint")));
        }
        FakeExchange ex = new FakeExchange(method, uri, headers, body);
        try {
            h.handle(ex, body);
        } catch (Exception e) {
            return new Resp(500, GSON.toJson(Map.of("ok", false, "error", String.valueOf(e.getMessage()))));
        }
        return new Resp(ex.code(), ex.bodyText());
    }

    private String verifyHeaders(InetSocketAddress addr, JsonObject headers, String body) {
        return auth.verify(realIp(addr), hget(headers, "X-Xiaona-Ts"), hget(headers, "X-Xiaona-Nonce"),
                hget(headers, "X-Xiaona-Sig"), body);
    }

    private static String hget(JsonObject headers, String name) {
        if (headers == null || name == null) return null;
        for (Map.Entry<String, JsonElement> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) {
                try {
                    return e.getValue() == null || e.getValue().isJsonNull() ? null : e.getValue().getAsString();
                } catch (Exception ignored) {
                    return null;
                }
            }
        }
        return null;
    }

    private static String realIpOf(Player p) {
        try {
            return realIp(p.getAddress());
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String realIp(InetSocketAddress addr) {
        try {
            if (addr != null && addr.getAddress() != null) return addr.getAddress().getHostAddress();
        } catch (Exception ignored) {}
        return "";
    }

    /** 把内存里的请求/响应包装成 HttpExchange，让原有 handler 逻辑原样复用 */
    private static final class FakeExchange extends HttpExchange {
        private final String method;
        private final URI uri;
        private final Headers reqHeaders = new Headers();
        private final Headers respHeaders = new Headers();
        private final byte[] body;
        private final ByteArrayOutputStream out = new ByteArrayOutputStream();
        private int code = 200;

        FakeExchange(String method, URI uri, JsonObject headers, String body) {
            this.method = method;
            this.uri = uri;
            if (headers != null) {
                for (Map.Entry<String, JsonElement> e : headers.entrySet()) {
                    try {
                        if (e.getValue() != null && e.getValue().isJsonPrimitive()) {
                            reqHeaders.add(e.getKey(), e.getValue().getAsString());
                        }
                    } catch (Exception ignored) {}
                }
            }
            this.body = (body == null ? "" : body).getBytes(StandardCharsets.UTF_8);
        }

        @Override public Headers getRequestHeaders() { return reqHeaders; }
        @Override public Headers getResponseHeaders() { return respHeaders; }
        @Override public URI getRequestURI() { return uri; }
        @Override public String getRequestMethod() { return method; }
        @Override public HttpContext getHttpContext() { return null; }
        @Override public void close() {}
        @Override public InputStream getRequestBody() { return new ByteArrayInputStream(body); }
        @Override public OutputStream getResponseBody() { return out; }
        @Override public void sendResponseHeaders(int rCode, long responseLength) { this.code = rCode; }
        @Override public InetSocketAddress getRemoteAddress() { return null; }
        @Override public int getResponseCode() { return code; }
        @Override public InetSocketAddress getLocalAddress() { return null; }
        @Override public String getProtocol() { return "HTTP/1.1"; }
        @Override public Object getAttribute(String name) { return null; }
        @Override public void setAttribute(String name, Object value) {}
        @Override public void setStreams(InputStream i, OutputStream o) {}
        @Override public HttpPrincipal getPrincipal() { return null; }

        int code() { return code; }
        String bodyText() { return new String(out.toByteArray(), StandardCharsets.UTF_8); }
    }

    // ---------- PluxLogin ----------
    /** PluxLogin 未安装/未启用时，这一组接口整体不可用（404），不再返回半成品结果。 */
    private boolean pluxReady(HttpExchange ex) throws IOException {
        if (PluxHook.init()) return true;
        sendJson(ex, 404, Map.of("ok", false, "error", "PluxLogin 未安装或未启用，该模块已跳过"));
        return false;
    }

    /** GET /bridge/plux/account?name=玩家 —— 是否注册、绑定的 QQ / 邮箱 / 2FA */
    private void handlePluxAccount(HttpExchange ex, String body) throws IOException {
        if (!pluxReady(ex)) return;
        String name = "";
        String q = ex.getRequestURI().getRawQuery();
        if (q != null) {
            for (String kv : q.split("&")) {
                int i = kv.indexOf('=');
                if (i > 0 && "name".equals(kv.substring(0, i))) {
                    name = java.net.URLDecoder.decode(kv.substring(i + 1), java.nio.charset.StandardCharsets.UTF_8);
                    break;
                }
            }
        }
        if (name.isBlank()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "缺少 name"));
            return;
        }
        Map<String, Object> out = PluxHook.account(name);
        out.put("ok", !out.containsKey("error"));
        sendJson(ex, 200, out);
    }

    /** POST /bridge/plux/password {name, oldPassword, newPassword, allowRegister} */
    private void handlePluxPassword(HttpExchange ex, String body) throws IOException {
        if (!pluxReady(ex)) return;
        JsonObject req = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        String name = opt(req, "name");
        String oldPwd = opt(req, "oldPassword");
        String newPwd = opt(req, "newPassword");
        boolean allowRegister = req.has("allowRegister") && req.get("allowRegister").getAsBoolean();
        if (name.isBlank() || newPwd.length() < 6 || newPwd.length() > 32) {
            sendJson(ex, 400, Map.of("ok", false, "error", "参数不完整（密码 6~32 位）"));
            return;
        }
        if (!newPwd.matches("[a-zA-Z0-9_!@#$%^&*]+")) {
            sendJson(ex, 400, Map.of("ok", false, "error", "游戏密码只能包含英文、数字和 _!@#$%^&*"));
            return;
        }
        String err = PluxHook.setPassword(name, oldPwd, newPwd, allowRegister);
        sendJson(ex, 200, err == null ? Map.of("ok", true) : Map.of("ok", false, "error", err));
    }

    /** POST /bridge/plux/qq {name, qq} —— 小钠绑定变化时把 QQ 写进 PluxLogin（qq 为空 = 解绑） */
    private void handlePluxQQ(HttpExchange ex, String body) throws IOException {
        if (!pluxReady(ex)) return;
        JsonObject req = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        String name = opt(req, "name");
        String qq = opt(req, "qq");
        if (name.isBlank()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "缺少 name"));
            return;
        }
        String err = PluxHook.setQQ(name, qq);
        sendJson(ex, 200, err == null ? Map.of("ok", true) : Map.of("ok", false, "error", err));
    }

    /** POST /bridge/plux/import-authme {path?, table?} —— 通过 PluxLogin REST API 导入 AuthMe 账号 */
    private void handlePluxImportAuthme(HttpExchange ex, String body) throws IOException {
        JsonObject req = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        String path = opt(req, "path");
        if (path.isBlank()) path = detectAuthmeDb();
        if (path.isBlank()) {
            sendJson(ex, 200, Map.of("ok", false, "error", "没找到 plugins/AuthMe/authme.db"));
            return;
        }
        String table = opt(req, "table");
        Plugin hh = Bukkit.getPluginManager().getPlugin("PluxLogin");
        if (hh == null || !hh.isEnabled()) {
            sendJson(ex, 200, Map.of("ok", false, "error", "PluxLogin 未安装或未启用"));
            return;
        }
        String r = PluxHook.importAuthme(hh, path, table);
        boolean ok = r != null && !r.startsWith("导入失败") && !r.startsWith("预检失败");
        Map<String, Object> out = new java.util.LinkedHashMap<>();
        out.put("ok", ok);
        out.put("path", path);
        out.put("result", r);
        sendJson(ex, 200, out);
    }

    private static String detectAuthmeDb() {
        String[] candidates = {"plugins/AuthMe/authme.db", "plugins/AuthMe/authme.sqlite", "plugins/AuthMe/authme.db3"};
        for (String c : candidates) {
            if (java.nio.file.Files.isRegularFile(java.nio.file.Path.of(c))) return c;
        }
        return "";
    }

    private void handleNotFound(HttpExchange ex, String body) throws IOException {
        sendJson(ex, 404, Map.of("ok", false, "error", "unknown endpoint"));
    }

    private void handleStatus(HttpExchange ex, String body) throws IOException {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("version", version);
        m.put("players", events.playerCount());
        m.put("streamClients", events.streamClients());
        m.put("lastSeq", events.lastSeq());
        m.put("enabled", toggles.enabled);
        m.put("chatToBridge", toggles.chatToBridge);
        m.put("bridgeToChat", toggles.bridgeToChat);
        m.put("privateCommand", bcfg.privateCommand);
        m.put("chatPrefix", bcfg.chatPrefix);
        m.put("commandsEnabled", bcfg.commandsEnabled);
        m.put("ban", Map.of("provider", "vanilla"));
        Map<String, Object> wl = new LinkedHashMap<>();
        wl.put("enabled", whitelistGate != null && whitelistGate.enabled());
        wl.put("count", whitelistGate == null ? 0 : whitelistGate.size());
        wl.put("full", whitelistGate != null && whitelistGate.full());
        m.put("whitelist", wl);
        m.put("plan", planAvail.status());
        sendJson(ex, 200, m);
    }

    private void handlePlayers(HttpExchange ex, String body) throws IOException {
        List<Map<String, Object>> list = new ArrayList<>();
        for (String[] p : events.players()) {
            Map<String, Object> o = new LinkedHashMap<>();
            o.put("name", p[0]);
            o.put("op", Boolean.parseBoolean(p[1]));
            o.put("dim", p.length > 2 ? p[2] : "");
            list.add(o);
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("players", list);
        sendJson(ex, 200, m);
    }

    private void handlePositions(HttpExchange ex, String body) throws IOException {
        long since = 0;
        String q = ex.getRequestURI().getRawQuery();
        if (q != null) {
            for (String kv : q.split("&")) {
                if (kv.startsWith("since=")) {
                    try { since = Long.parseLong(kv.substring(6)); } catch (NumberFormatException ignored) {}
                }
            }
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("unit", "chunk");
        m.put("since", since);
        m.put("players", positions == null ? List.of() : positions.snapshot(since));
        sendJson(ex, 200, m);
    }

    private void handleBindCheck(HttpExchange ex, String body) throws IOException {
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        String player = opt(o, "player").trim();
        if (player.isBlank()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "player 不能为空"));
            return;
        }
        boolean bound = o.has("bound") && !o.get("bound").isJsonNull() && o.get("bound").getAsBoolean();
        String group = opt(o, "group").trim();
        if (board != null) board.checkBound(player, bound, group);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("player", player);
        m.put("bound", bound);
        sendJson(ex, 200, m);
    }

    private void handleWhitelist(HttpExchange ex, String body) throws IOException {
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        if (whitelistGate == null) {
            sendJson(ex, 503, Map.of("ok", false, "error", "白名单闸门未就绪"));
            return;
        }
        Map<String, Object> m = new LinkedHashMap<>();
        if (o.has("players") && o.get("players").isJsonArray()) {
            List<String> names = strList(o, "players", 1000);
            whitelistGate.setAll(names);
            BotState.log("[白名单] 机器人推送整张绑定名单：" + names.size() + " 个");
            m.put("ok", true);
            m.put("players", names.size());
        } else {
            String player = opt(o, "player").trim();
            if (player.isBlank()) {
                sendJson(ex, 400, Map.of("ok", false, "error", "需要 player，或 players 数组"));
                return;
            }
            boolean bound = o.has("bound") && !o.get("bound").isJsonNull() && o.get("bound").getAsBoolean();
            whitelistGate.setBound(player, bound);
            m.put("ok", true);
            m.put("player", player);
            m.put("bound", bound);
        }
        m.put("mode", whitelistGate.enabled());
        m.put("count", whitelistGate.size());
        sendJson(ex, 200, m);
    }

    private void handleWhitelistResponse(HttpExchange ex, String body) throws IOException {
        if (whitelistGate == null) {
            sendJson(ex, 503, Map.of("ok", false, "error", "白名单闸门未就绪"));
            return;
        }
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        String player = opt(o, "player").trim();
        boolean bound = o.has("bound") && !o.get("bound").isJsonNull() && o.get("bound").getAsBoolean();
        whitelistGate.answer(opt(o, "id").trim(), player, bound);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("player", player);
        m.put("bound", bound);
        sendJson(ex, 200, m);
    }

    private boolean commandAllowed(String root) {
        List<String> allow = bcfg.allowCommands;
        if (allow == null || allow.isEmpty()) return false;
        for (String a : allow) {
            if ("*".equals(a) || a.equalsIgnoreCase(root)) return true;
        }
        return false;
    }

    private boolean allowCommandRate() {
        int limit = bcfg.commandRateLimitPerMinute;
        if (limit <= 0) return true;
        long now = System.currentTimeMillis();
        if (now - cmdWindowStart >= 60_000L) {
            cmdWindowStart = now;
            cmdCount.set(0);
        }
        return cmdCount.incrementAndGet() <= limit;
    }

    private void handleCommand(HttpExchange ex, String body) throws IOException {
        if (!toggles.enabled) { sendJson(ex, 403, Map.of("ok", false, "error", "整机已关闭")); return; }
        if (!bcfg.commandsEnabled) {
            sendJson(ex, 403, Map.of("ok", false, "error", "游戏命令执行未启用（config.json 的 bridge.commandsEnabled=false）"));
            return;
        }
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        String command = opt(o, "command").trim();
        if (command.isBlank()) { sendJson(ex, 400, Map.of("ok", false, "error", "command 不能为空")); return; }
        if (command.startsWith("/")) command = command.substring(1);
        if (command.length() > MAX_TEXT) command = command.substring(0, MAX_TEXT);
        String root = command.split("\\s+", 2)[0].toLowerCase(java.util.Locale.ROOT);
        boolean allAllowed = bcfg.allowCommands != null && bcfg.allowCommands.contains("*");
        if (!allAllowed && "data".equals(root) && !command.toLowerCase(java.util.Locale.ROOT).matches("^data\\s+get\\b.*")) {
            sendJson(ex, 403, Map.of("ok", false, "error", "只允许 data get（查询），不允许改数据"));
            return;
        }
        if (!commandAllowed(root)) {
            sendJson(ex, 403, Map.of("ok", false, "error", "命令不在允许列表：" + root));
            return;
        }
        if (!allowCommandRate()) { sendJson(ex, 429, Map.of("ok", false, "error", "超过每分钟命令上限")); return; }
        if (!plugin.isEnabled()) { sendJson(ex, 503, Map.of("ok", false, "error", "服务器未就绪")); return; }

        String out = GameCommands.run(plugin, command);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("command", command);
        if (!out.isBlank()) m.put("result", out.length() > MAX_TEXT ? out.substring(0, MAX_TEXT) : out);
        sendJson(ex, 200, m);
    }

    /**
     * 拉取命令补全。请求体和 /bridge/command 一样是 {"command": "..."}，
     * 只是不执行，只返回候选（原版命令走 Brigadier，插件命令走各自的 tabComplete）。
     */
    private void handleSuggest(HttpExchange ex, String body) throws IOException {
        if (!toggles.enabled) { sendJson(ex, 403, Map.of("ok", false, "error", "整机已关闭")); return; }
        if (!bcfg.commandsEnabled) {
            sendJson(ex, 403, Map.of("ok", false, "error", "游戏命令执行未启用（config.json 的 bridge.commandsEnabled=false）"));
            return;
        }
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        String command = opt(o, "command").trim();
        if (command.length() > MAX_TEXT) command = command.substring(0, MAX_TEXT);
        List<String> suggestions = GameSuggest.complete(plugin, command);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("command", command);
        m.put("suggestions", suggestions);
        sendJson(ex, 200, m);
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private void handleBan(HttpExchange ex, String body) throws IOException {
        if (!toggles.enabled) { sendJson(ex, 403, Map.of("ok", false, "error", "整机已关闭")); return; }
        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        List<String> names = strList(o, "players", MAX_TARGETS);
        List<String> ids = strList(o, "ids", MAX_TARGETS);
        if (names.isEmpty() && ids.isEmpty()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "players / ids 不能同时为空"));
            return;
        }
        boolean banned = !o.has("banned") || o.get("banned").isJsonNull() || o.get("banned").getAsBoolean();
        if (banned && names.isEmpty()) {
            sendJson(ex, 400, Map.of("ok", false, "error", "封禁要用 players 传玩家名"));
            return;
        }
        String reason0 = opt(o, "reason").replaceAll("[\\r\\n\\t]+", " ").trim();
        if (reason0.length() > 100) reason0 = reason0.substring(0, 100);
        final String reason = reason0.isBlank() ? "QQ黑名单同步" : reason0;

        if (!allowCommandRate()) { sendJson(ex, 429, Map.of("ok", false, "error", "超过每分钟命令上限")); return; }

        if (!banned && !ids.isEmpty()) {
            sendJson(ex, 200, Map.of("ok", false, "provider", "vanilla",
                    "error", "当前封禁来源（vanilla）不支持按惩罚ID撤销，请按玩家名解封"));
            return;
        }

        BanList banList;
        try {
            banList = Bukkit.getBanList(BanList.Type.NAME);
        } catch (Exception e) {
            sendJson(ex, 200, Map.of("ok", false, "provider", "vanilla", "error", "读取封禁名单失败：" + e.getMessage()));
            return;
        }
        List<String> done = new ArrayList<>();
        List<String> failed = new ArrayList<>();
        List<String> errors = new ArrayList<>();
        for (String name : names) {
            try {
                if (banned) {
                    banList.addBan(name, reason, (Date) null, "XiaonaBridge");
                    if (banList.isBanned(name)) done.add(name);
                    else failed.add(name);
                } else {
                    banList.pardon(name);
                    if (!banList.isBanned(name)) done.add(name);
                    else failed.add(name);
                }
            } catch (Exception e) {
                failed.add(name);
                errors.add(name + ": " + e.getMessage());
            }
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("provider", "vanilla");
        m.put("banned", banned);
        m.put("done", done);
        m.put("failed", failed);
        if (!errors.isEmpty()) m.put("errors", errors);
        sendJson(ex, 200, m);
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private void handleBans(HttpExchange ex, String body) throws IOException {
        if (!toggles.enabled) { sendJson(ex, 403, Map.of("ok", false, "error", "整机已关闭")); return; }
        try {
            BanList banList = Bukkit.getBanList(BanList.Type.NAME);
            List<Map<String, Object>> list = new ArrayList<>();
            for (Object obj : banList.getBanEntries()) {
                BanEntry be = (BanEntry) obj;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("id", "");
                m.put("type", "BAN");
                m.put("status", "ACTIVE");
                m.put("name", be.getTarget());
                m.put("uuid", "");
                m.put("reason", be.getReason());
                m.put("source", be.getSource());
                Date created = be.getCreated();
                m.put("created", created == null ? 0 : created.getTime());
                Date expires = be.getExpiration();
                m.put("expires", expires == null ? 0 : expires.getTime());
                m.put("revokedAt", 0);
                list.add(m);
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("ok", true);
            m.put("provider", "vanilla");
            m.put("bans", list);
            sendJson(ex, 200, m);
        } catch (Throwable t) {
            BotState.error("[桥] 读取封禁名单失败：" + t.getMessage());
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("ok", false);
            m.put("provider", "vanilla");
            m.put("error", "读取封禁名单失败：" + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()));
            sendJson(ex, 200, m);
        }
    }

    private void handleSend(HttpExchange ex, String body) throws IOException {
        if (!toggles.enabled) { sendJson(ex, 403, Map.of("ok", false, "error", "整机已关闭")); return; }
        if (!toggles.bridgeToChat) { sendJson(ex, 403, Map.of("ok", false, "error", "本机→游戏 已关闭")); return; }

        JsonObject o;
        try {
            o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON")); return;
        }
        String text = opt(o, "text");
        if (text.isBlank()) { sendJson(ex, 400, Map.of("ok", false, "error", "text 不能为空")); return; }
        if (text.length() > MAX_TEXT) text = text.substring(0, MAX_TEXT);

        String prefix = opt(o, "prefix");
        String full = prefix + text;

        if (!allowRate()) {
            sendJson(ex, 429, Map.of("ok", false, "error", "超过每分钟注入上限")); return;
        }

        String target = opt(o, "target");
        Map<String, Object> m = new LinkedHashMap<>();
        if ("player".equalsIgnoreCase(target)) {
            String who = opt(o, "player");
            if (who.isBlank()) { sendJson(ex, 400, Map.of("ok", false, "error", "target=player 时必须给 player")); return; }
            boolean ok = events.sendToPlayer(who, full);
            m.put("ok", ok);
            m.put("to", who);
            if (!ok) m.put("error", "未找到该玩家或服务器未就绪");
        } else if ("players".equalsIgnoreCase(target)) {
            List<String> who = strList(o, "players", MAX_TARGETS);
            if (who.isEmpty()) { sendJson(ex, 400, Map.of("ok", false, "error", "target=players 时必须给非空 players 数组")); return; }
            int delivered = events.sendToPlayers(who, full);
            m.put("ok", delivered > 0);
            m.put("to", who.size());
            m.put("delivered", delivered);
            if (delivered == 0) m.put("error", "名单里没有在线玩家，或服务器未就绪");
        } else if (target.isBlank() || "all".equalsIgnoreCase(target)) {
            boolean ok = events.broadcast(full);
            m.put("ok", ok);
            m.put("to", "all");
            if (!ok) m.put("error", "服务器未就绪");
        } else {
            sendJson(ex, 400, Map.of("ok", false, "error", "未知 target: " + target));
            return;
        }
        sendJson(ex, 200, m);
    }

    // ---------- HuskHomes ----------
    /** GET /bridge/homes?name=玩家 —— 列出该玩家在 HuskHomes 里的家（名字+维度+坐标） */
    private void handleHomes(HttpExchange ex, String body) throws IOException {
        String name = "";
        String q = ex.getRequestURI().getRawQuery();
        if (q != null) {
            for (String kv : q.split("&")) {
                if (kv.startsWith("name=")) {
                    try {
                        name = java.net.URLDecoder.decode(kv.substring(5), StandardCharsets.UTF_8);
                    } catch (Exception e) {
                        name = kv.substring(5);
                    }
                    break;
                }
            }
        }
        if (name.isBlank() && body != null && !body.isBlank()) {
            try {
                JsonObject o = JsonParser.parseString(body).getAsJsonObject();
                name = opt(o, "name");
            } catch (Exception ignored) {
            }
        }
        name = name.trim();
        if (!PlayerNames.valid(name)) {
            sendJson(ex, 400, Map.of("ok", false, "error", "玩家名不合法（应为 1-16 位中英文、数字或下划线）"));
            return;
        }
        Plugin hh = Bukkit.getPluginManager().getPlugin("HuskHomes");
        if (hh == null || !hh.isEnabled()) {
            sendJson(ex, 200, Map.of("ok", false, "error", "服务器未安装 HuskHomes，无法查询家"));
            return;
        }
        if (!HuskHomesHook.init(hh.getClass().getClassLoader())) {
            sendJson(ex, 200, Map.of("ok", false, "error", "HuskHomes API 不可用（版本不兼容？）"));
            return;
        }
        List<Map<String, Object>> homes = HuskHomesHook.homesOf(name, 4000);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("ok", true);
        m.put("player", name);
        m.put("homes", homes);
        sendJson(ex, 200, m);
    }

    // ---------- Plan ----------
    private void handlePlanPlayer(HttpExchange ex, String body) throws IOException {
        if (pcfg == null || !pcfg.enabled) {
            sendJson(ex, 403, Map.of("ok", false, "error", "Plan 查询未启用（config.json 的 plan.enabled=false）"));
            return;
        }
        if (!planAvail.available()) {
            sendJson(ex, 200, Map.of("ok", false, "error",
                    "服务器没有安装 Plan，玩家数据查询已禁用（" + planAvail.status().get("reason") + "）"));
            return;
        }
        String name;
        try {
            JsonObject o = JsonParser.parseString(body == null || body.isBlank() ? "{}" : body).getAsJsonObject();
            name = opt(o, "name").trim();
        } catch (Exception e) {
            sendJson(ex, 400, Map.of("ok", false, "error", "请求体不是合法 JSON"));
            return;
        }
        if (!PlayerNames.valid(name)) {
            sendJson(ex, 400, Map.of("ok", false, "error", "玩家名不合法（应为 1-16 位中英文、数字或下划线）"));
            return;
        }

        String base = pcfg.url + "/v1/player?player=" + URLEncoder.encode(name, StandardCharsets.UTF_8);
        // server 参数只认服务器 UUID（不是 Plan 的显示名，传显示名会让 Plan 5.9 直接 500）
        String srv = planServerId();
        List<String> urls = new ArrayList<>();
        if (!srv.isBlank()) urls.add(base + "&server=" + URLEncoder.encode(srv, StandardCharsets.UTF_8));
        urls.add(base);   // 始终保留不带 server 的地址做兜底

        String lastErr = "";
        for (String url : urls) {
            int code;
            String t;
            PlanResp resp;
            try {
                resp = fetchPlan(url);
                code = resp.status;
                t = resp.text == null ? "" : resp.text;
            } catch (java.net.http.HttpTimeoutException e) {
                sendJson(ex, 200, Map.of("ok", false, "error",
                        "Plan 面板响应超时（" + pcfg.timeoutMs + "ms）：" + pcfg.url));
                return;
            } catch (Exception e) {
                String msg = String.valueOf(e.getMessage());
                String low = msg.toLowerCase(java.util.Locale.ROOT);
                boolean refused = e instanceof java.net.ConnectException
                        || low.contains("refused") || low.contains("failed to connect");
                sendJson(ex, 200, Map.of("ok", false, "error", refused
                        ? "连不上 Plan 面板 " + pcfg.url + "：Plan 没在跑？端口不对？或面板只监听了别的地址"
                        : "取 Plan 数据失败：" + e.getClass().getSimpleName() + " " + msg));
                return;
            }

            if (code == 401 || code == 403) {
                sendJson(ex, 200, Map.of("ok", false, "error", "Plan 面板要求登录（HTTP " + code + "）："
                        + "请在 Plan 里放开 API 访问，或在 config.json 填 plan.user / plan.password"));
                return;
            }
            if (code != 200) {
                // 400/404/500 都先记为错误并尝试下一个地址（通常是去掉 server 的兜底）
                lastErr = "Plan 返回 HTTP " + code + " " + head(t.trim(), 120);
                continue;
            }
            if (t.isBlank()) {
                sendJson(ex, 200, Map.of("ok", false, "error", "Plan 返回了空内容"));
                return;
            }
            if (t.length() > MAX_PLAN_BODY) {
                sendJson(ex, 200, Map.of("ok", false, "error", "Plan 返回内容过大（" + t.length() + " 字符），已放弃"));
                return;
            }

            JsonElement parsed;
            try {
                parsed = JsonParser.parseString(t);
            } catch (Exception e) {
                sendJson(ex, 200, Map.of("ok", false, "error",
                        "Plan 返回的不是 JSON。HTTP " + resp.status
                        + "，Content-Type=" + resp.contentType
                        + "，Content-Encoding=" + resp.contentEncoding
                        + "，开头字节 " + bytesPreview(resp.raw, 16)));
                return;
            }
            if (parsed.isJsonArray() && !parsed.getAsJsonArray().isEmpty()) {
                parsed = parsed.getAsJsonArray().get(0);
            }
            if (!parsed.isJsonObject()) {
                if (parsed.isJsonArray()) {
                    sendJson(ex, 200, Map.of("ok", false, "error", "Plan 里没有玩家 " + name + "（可能从没进过服）"));
                } else {
                    sendJson(ex, 200, Map.of("ok", false, "error",
                            "Plan 返回的不是玩家数据（拿到的是" + jsonKind(parsed) + "）。HTTP " + resp.status
                            + "，Content-Type=" + resp.contentType + "，开头字节 " + bytesPreview(resp.raw, 16)));
                }
                return;
            }
            Map<String, Object> m = new LinkedHashMap<>();
            JsonObject slim = slimPlan(parsed.getAsJsonObject());
            int after = GSON.toJson(slim).length();
            m.put("ok", true);
            m.put("player", slim);
            if (after < t.length() - 64) {
                m.put("trimmed", true);
                m.put("rawSize", t.length());
                BotState.log("[Plan] " + name + " 的数据已裁剪：" + t.length() + " → " + after + " 字符");
            }
            sendJson(ex, 200, m);
            return;
        }
        sendJson(ex, 200, Map.of("ok", false, "error", lastErr.isBlank() ? "取 Plan 数据失败" : lastErr));
    }

    private static String head(String s, int n) {
        return s.length() <= n ? s : s.substring(0, n);
    }

    static String jsonKind(JsonElement e) {
        if (e == null || e.isJsonNull()) return "null";
        if (e.isJsonArray()) return "数组";
        if (e.isJsonObject()) return "对象";
        if (e.getAsJsonPrimitive().isString()) return "字符串";
        if (e.getAsJsonPrimitive().isNumber()) return "数字";
        return "布尔值";
    }

    static JsonObject slimPlan(JsonObject src) {
        JsonObject out = src.deepCopy();
        for (String k : PLAN_HEAVY_KEYS) out.remove(k);
        for (String arrKey : new String[]{"sessions", "servers"}) {
            JsonElement el = out.get(arrKey);
            if (el == null || !el.isJsonArray()) continue;
            com.google.gson.JsonArray items = el.getAsJsonArray();
            com.google.gson.JsonArray kept = new com.google.gson.JsonArray();
            int n = 0;
            for (JsonElement item : items) {
                if ("sessions".equals(arrKey) && n >= PLAN_MAX_SESSIONS) break;
                n++;
                if (!item.isJsonObject()) continue;
                JsonObject o = item.getAsJsonObject().deepCopy();
                for (String k : PLAN_HEAVY_KEYS) o.remove(k);
                kept.add(o);
            }
            out.add(arrKey, kept);
            if ("sessions".equals(arrKey)) out.addProperty("sessions_total", items.size());
        }
        return out;
    }

    private PlanResp fetchPlan(String url) throws Exception {
        HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofMillis(pcfg.timeoutMs))
                .header("Accept", "application/json")
                .header("Accept-Encoding", "identity")
                .GET();
        if (!pcfg.user.isBlank()) {
            String token = Base64.getEncoder().encodeToString(
                    (pcfg.user + ":" + pcfg.password).getBytes(StandardCharsets.UTF_8));
            rb.header("Authorization", "Basic " + token);
        }
        HttpResponse<byte[]> r = PLAN_HTTP.send(rb.build(), HttpResponse.BodyHandlers.ofByteArray());
        byte[] raw = r.body() == null ? new byte[0] : r.body();
        String enc = r.headers().firstValue("Content-Encoding").orElse("");
        byte[] body = decodeBody(raw, enc);
        return new PlanResp(r.statusCode(), new String(body, StandardCharsets.UTF_8),
                r.headers().firstValue("Content-Type").orElse(""), enc, raw);
    }

    private static byte[] decodeBody(byte[] b, String enc) {
        String e = enc == null ? "" : enc.toLowerCase(java.util.Locale.ROOT).trim();
        boolean gz = e.contains("gzip") || (b.length > 2 && (b[0] & 0xFF) == 0x1F && (b[1] & 0xFF) == 0x8B);
        try {
            if (gz) {
                try (java.util.zip.GZIPInputStream in =
                             new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(b))) {
                    return in.readAllBytes();
                }
            }
            if (e.contains("deflate")) {
                try (java.util.zip.InflaterInputStream in =
                             new java.util.zip.InflaterInputStream(new java.io.ByteArrayInputStream(b))) {
                    return in.readAllBytes();
                }
            }
        } catch (Exception ignored) {}
        return b;
    }

    static String bytesPreview(byte[] b, int n) {
        if (b == null || b.length == 0) return "len=0";
        int len = Math.min(n, b.length);
        StringBuilder hex = new StringBuilder();
        StringBuilder asc = new StringBuilder();
        for (int i = 0; i < len; i++) {
            hex.append(String.format("%02x ", b[i]));
            int c = b[i] & 0xFF;
            asc.append(c >= 32 && c < 127 ? (char) c : '.');
        }
        return "len=" + b.length + " hex=[" + hex.toString().trim() + "] ascii=[" + asc + "]";
    }

    private static final class PlanResp {
        final int status;
        final String text;
        final String contentType;
        final String contentEncoding;
        final byte[] raw;

        PlanResp(int status, String text, String contentType, String contentEncoding, byte[] raw) {
            this.status = status;
            this.text = text;
            this.contentType = contentType;
            this.contentEncoding = contentEncoding;
            this.raw = raw;
        }
    }

    /** server 参数：优先 config 的 plan.server，否则读 Plan 的 ServerInfoFile.yml 里的服务器 UUID */
    private String planServerId() {
        if (pcfg.server != null && !pcfg.server.isBlank()) return pcfg.server.trim();
        try {
            Path root = plugin.getServer().getWorldContainer().toPath();
            Path f = root.resolve("plugins").resolve("Plan").resolve("ServerInfoFile.yml");
            if (Files.isRegularFile(f)) {
                String s = serverUuidFrom(Files.readString(f, StandardCharsets.UTF_8));
                if (!s.isBlank()) return s;
            }
        } catch (Exception ignored) {}
        return "";
    }

    static String serverUuidFrom(String yaml) {
        if (yaml == null) return "";
        for (String line : yaml.split("\r?\n")) {
            java.util.regex.Matcher m = PLAN_SERVER_UUID.matcher(line);
            if (m.find()) return m.group(1).trim();
        }
        return "";
    }

    // ---------- 工具 ----------
    private long sinceOf(HttpExchange ex) {
        String lei = header(ex, "Last-Event-ID");
        String q = null;
        String query = ex.getRequestURI().getRawQuery();
        if (query != null) {
            for (String kv : query.split("&")) {
                int i = kv.indexOf('=');
                if (i > 0 && "since".equals(kv.substring(0, i))) q = kv.substring(i + 1);
            }
        }
        long cur = events.lastSeq();
        String v = (q != null && !q.isBlank()) ? q : lei;
        if (v != null && !v.isBlank()) {
            try {
                long n = Long.parseLong(v.trim());
                if (n > cur) {
                    BotState.log("[桥] 客户端事件序号 " + n + " 大于服务端当前 " + cur + "（服务端重启过），已从当前位置重新对齐。");
                    return cur;
                }
                return n;
            } catch (Exception ignored) {}
        }
        return cur;
    }

    private static String header(HttpExchange ex, String name) {
        return ex.getRequestHeaders().getFirst(name);
    }

    private static String opt(JsonObject o, String key) {
        try {
            if (o.has(key) && !o.get(key).isJsonNull()) {
                String v = o.get(key).getAsString();
                return v == null ? "" : v;
            }
        } catch (Exception ignored) {}
        return "";
    }

    private static List<String> strList(JsonObject o, String key, int max) {
        List<String> out = new ArrayList<>();
        try {
            if (!o.has(key) || o.get(key).isJsonNull() || !o.get(key).isJsonArray()) return out;
            for (JsonElement el : o.getAsJsonArray(key)) {
                if (out.size() >= max) break;
                if (el == null || el.isJsonNull()) continue;
                String v = el.getAsString();
                if (v == null) continue;
                v = v.trim();
                if (v.isEmpty() || out.contains(v)) continue;
                out.add(v);
            }
        } catch (Exception ignored) {}
        return out;
    }

    private boolean allowRate() {
        int limit = bcfg.rateLimitPerMinute;
        if (limit <= 0) return true;
        long now = System.currentTimeMillis();
        if (now - windowStart >= 60_000L) {
            windowStart = now;
            windowCount.set(0);
        }
        return windowCount.incrementAndGet() <= limit;
    }

    private static void sendJson(HttpExchange ex, int code, Object obj) throws IOException {
        byte[] data = GSON.toJson(obj).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(code, data.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(data);
        }
    }

}

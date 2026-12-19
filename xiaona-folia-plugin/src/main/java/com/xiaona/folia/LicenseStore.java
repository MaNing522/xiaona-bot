package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.reflect.TypeToken;

import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 外部 App 卡密存储（文件版，落盘在 {@code data/licenses.json}）。
 *
 * <p>卡密按<b>使用次数</b>计：每次成功调用 acticate/verify 扣 1 次，
 * {@code -1} 表示不限次数。
 *
 * <p>只存卡密的 SHA-256 哈希，明文只在生成时返回一次；卡密先做归一化
 * （去掉空格/连字符、转大写）再哈希，所以用户输入带不带连字符都能对上。
 */
public class LicenseStore {
    public static final int UNLIMITED = -1;
    public static final int STATUS_OK = 0;
    public static final int STATUS_REVOKED = 2;

    private static final String ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private static final int GROUP_LEN = 4;
    private static final int GROUP_COUNT = 4;
    private static final Type MAP_TYPE = new TypeToken<LinkedHashMap<String, Entry>>() {}.getType();

    /** 一次使用记录（仅用于展示，不限制数量） */
    public static class Device {
        public String id = "";
        public long firstUsedAt;
        public long lastUsedAt;
    }

    /** 一条卡密记录（哈希为键，不保存明文） */
    public static class Entry {
        public String hash = "";
        public long createdAt;
        public int total = 0;              // 总次数，-1 = 不限
        public int used = 0;               // 已用次数
        public int status = STATUS_OK;     // 0 正常 / 2 已吊销
        public List<Device> devices = new ArrayList<>();
        public String note = "";
    }

    /** 接口返回结果 */
    public record Result(boolean valid, String message, int remaining, int total, int status) {}

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();
    private final Path file;
    private final Map<String, Entry> codes = new LinkedHashMap<>();
    private final SecureRandom random = new SecureRandom();

    public LicenseStore(Path file) {
        this.file = file;
        load();
    }

    // ---------- 持久化 ----------
    private synchronized void load() {
        codes.clear();
        try {
            if (file == null || !Files.isRegularFile(file)) return;
            String raw = Files.readString(file, StandardCharsets.UTF_8);
            JsonObject root = JsonParser.parseString(raw).getAsJsonObject();
            JsonElement arr = root.get("codes");
            if (arr == null || !arr.isJsonObject()) return;
            Map<String, Entry> loaded = GSON.fromJson(arr, MAP_TYPE);
            if (loaded != null) {
                loaded.forEach((k, v) -> {
                    if (k == null || v == null) return;
                    if (v.devices == null) v.devices = new ArrayList<>();
                    codes.put(k, v);
                });
            }
        } catch (Exception e) {
            BotState.error("[卡密] 读取 " + file + " 失败（按空库处理）：" + e.getMessage());
        }
    }

    private synchronized void save() {
        try {
            Files.createDirectories(file.getParent());
            JsonObject root = new JsonObject();
            root.add("codes", GSON.toJsonTree(codes, MAP_TYPE));
            Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
            Files.writeString(tmp, GSON.toJson(root), StandardCharsets.UTF_8);
            try {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (Exception e) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception e) {
            BotState.error("[卡密] 保存 " + file + " 失败：" + e.getMessage());
        }
    }

    // ---------- 生成 / 吊销 ----------
    /** 批量生成卡密，返回明文列表（只在此刻可见）；times ≤ -1 表示不限次数 */
    public synchronized List<String> generate(int times, int count, String note) {
        int n = Math.max(1, Math.min(count, 1000));
        int total = times < 0 ? UNLIMITED : times;
        long now = System.currentTimeMillis();
        List<String> plain = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            String code = randomCode();
            Entry e = new Entry();
            e.hash = sha256(normalize(code));
            e.createdAt = now;
            e.total = total;
            e.used = 0;
            e.status = STATUS_OK;
            e.note = note == null ? "" : note;
            codes.put(e.hash, e);
            plain.add(code);
        }
        save();
        return plain;
    }

    /** 吊销：立即失效，剩余次数一并作废 */
    public synchronized boolean revoke(String code) {
        Entry e = lookup(code);
        if (e == null) return false;
        e.status = STATUS_REVOKED;
        save();
        return true;
    }

    // ---------- App 调用 ----------
    /** 激活：只登记设备，不消耗次数 */
    public synchronized Result activate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", remaining(e), e.total, e.status);
        if (e.total >= 0 && e.used >= e.total) {
            return new Result(false, "使用次数已用完", 0, e.total, e.status);
        }
        long now = System.currentTimeMillis();
        if (!dev.isEmpty()) {
            Device d = find(e, dev);
            if (d == null) {
                d = new Device();
                d.id = dev;
                d.firstUsedAt = now;
                e.devices.add(d);
            }
            d.lastUsedAt = now;
        }
        save();
        return new Result(true, "ok", remaining(e), e.total, e.status);
    }

    /** 校验：每次使用消耗 1 次机会（激活本身不扣） */
    public synchronized Result verify(String code, String deviceId) {
        return consume(code, deviceId);
    }

    /** 解绑设备：不消耗次数，只清掉该设备的记录 */
    public synchronized Result deactivate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", remaining(e), e.total, e.status);
        if (e.devices != null) e.devices.removeIf(d -> d != null && dev.equals(d.id));
        save();
        return new Result(true, "ok", remaining(e), e.total, e.status);
    }

    private Result consume(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", remaining(e), e.total, e.status);
        if (e.total >= 0 && e.used >= e.total) {
            return new Result(false, "使用次数已用完", 0, e.total, e.status);
        }
        long now = System.currentTimeMillis();
        e.used++;
        if (!dev.isEmpty()) {
            Device d = find(e, dev);
            if (d == null) {
                d = new Device();
                d.id = dev;
                d.firstUsedAt = now;
                e.devices.add(d);
            }
            d.lastUsedAt = now;
        }
        save();
        return new Result(true, "ok", remaining(e), e.total, e.status);
    }

    // ---------- 管理命令用 ----------
    /** 列表：哈希前 8 位、状态、剩余/总次数、用过的设备前缀 */
    public synchronized List<Map<String, Object>> list(int limit) {
        List<Map<String, Object>> out = new ArrayList<>();
        int max = limit <= 0 ? 200 : Math.min(limit, 1000);
        for (Entry e : codes.values()) {
            if (out.size() >= max) break;
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", e.hash == null ? "" : e.hash.substring(0, Math.min(8, e.hash.length())));
            m.put("status", statusName(e.status));
            m.put("remaining", remaining(e));
            m.put("total", e.total);
            m.put("devices", deviceBrief(e));
            out.add(m);
        }
        return out;
    }

    public synchronized int count(int status) {
        int n = 0;
        for (Entry e : codes.values()) if (e.status == status) n++;
        return n;
    }

    /** 次数已用完（不含不限与吊销）的卡密数量 */
    public synchronized int exhaustedCount() {
        int n = 0;
        for (Entry e : codes.values()) {
            if (e.status == STATUS_OK && e.total >= 0 && e.used >= e.total) n++;
        }
        return n;
    }

    public synchronized int size() {
        return codes.size();
    }

    // ---------- 工具 ----------
    private Entry lookup(String code) {
        if (code == null || code.isBlank()) return null;
        return codes.get(sha256(normalize(code)));
    }

    /** 剩余次数；-1 = 不限 */
    private static int remaining(Entry e) {
        if (e.total < 0) return UNLIMITED;
        return Math.max(0, e.total - e.used);
    }

    private static Device find(Entry e, String dev) {
        if (e.devices == null) return null;
        for (Device d : e.devices) {
            if (d != null && dev.equals(d.id)) return d;
        }
        return null;
    }

    private static String deviceBrief(Entry e) {
        if (e.devices == null || e.devices.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (Device d : e.devices) {
            if (sb.length() > 0) sb.append(',');
            String id = d.id == null ? "" : d.id;
            sb.append(id.substring(0, Math.min(12, id.length())));
        }
        return sb.toString();
    }

    private static String statusName(int status) {
        return status == STATUS_REVOKED ? "已吊销" : "正常";
    }

    /** 归一化：去掉空格与连字符等分隔符，统一大写，再用它算哈希 */
    static String normalize(String code) {
        return code == null ? "" : code.replaceAll("[^A-Za-z0-9]", "").toUpperCase(Locale.ROOT);
    }

    static String sha256(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 不可用", e);
        }
    }

    private String randomCode() {
        StringBuilder sb = new StringBuilder(GROUP_LEN * GROUP_COUNT + GROUP_COUNT - 1);
        for (int g = 0; g < GROUP_COUNT; g++) {
            if (g > 0) sb.append('-');
            for (int i = 0; i < GROUP_LEN; i++) {
                sb.append(ALPHABET.charAt(random.nextInt(ALPHABET.length())));
            }
        }
        return sb.toString();
    }
}

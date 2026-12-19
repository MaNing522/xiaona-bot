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
 * <p>只存卡密的 SHA-256 哈希，明文只在生成时返回一次；卡密先做归一化
 * （去掉空格/连字符、转大写）再哈希，所以用户输入带不带连字符都能对上。
 *
 * <p>激活是「查状态再改状态」的原子操作（整个方法 synchronized），
 * 一个卡密只能绑定一台设备，重复激活同一设备是幂等成功，换设备则拒绝。
 */
public class LicenseStore {
    public static final int STATUS_UNUSED = 0;
    public static final int STATUS_ACTIVE = 1;
    public static final int STATUS_REVOKED = 2;

    private static final String ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private static final int GROUP_LEN = 4;
    private static final int GROUP_COUNT = 4;
    private static final Type MAP_TYPE = new TypeToken<LinkedHashMap<String, Entry>>() {}.getType();

    /** 一条卡密记录（哈希为键，不保存明文） */
    public static class Entry {
        public String hash = "";
        public long createdAt;
        public long expiresAt;   // 0 = 永久
        public int status;
        public String device = "";
        public long activatedAt;
        public long lastSeenAt;
        public String note = "";
    }

    /** 接口返回结果；expiresAt 为 0 表示永久 */
    public record Result(boolean valid, String message, long expiresAt, int status) {}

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
                    if (k != null && v != null) codes.put(k, v);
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
    /** 批量生成卡密，返回明文列表（只在此刻可见）；days ≤ 0 表示永久 */
    public synchronized List<String> generate(int days, int count, String note) {
        int n = Math.max(1, Math.min(count, 1000));
        long now = System.currentTimeMillis();
        long expires = days > 0 ? now + days * 86_400_000L : 0L;
        List<String> plain = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            String code = randomCode();
            Entry e = new Entry();
            e.hash = sha256(normalize(code));
            e.createdAt = now;
            e.expiresAt = expires;
            e.status = STATUS_UNUSED;
            e.note = note == null ? "" : note;
            codes.put(e.hash, e);
            plain.add(code);
        }
        save();
        return plain;
    }

    /** 吊销：立即失效，已绑定的设备也会被解绑 */
    public synchronized boolean revoke(String code) {
        Entry e = codes.get(sha256(normalize(code)));
        if (e == null) return false;
        e.status = STATUS_REVOKED;
        e.device = "";
        save();
        return true;
    }

    // ---------- App 调用 ----------
    /** 首次激活：未激活的卡密绑定设备；同一设备重复激活幂等成功 */
    public synchronized Result activate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", 0, e.status);
        long now = System.currentTimeMillis();
        if (expired(e, now)) return new Result(false, "卡密已过期", e.expiresAt, e.status);
        if (e.status == STATUS_ACTIVE) {
            if (dev.equals(e.device)) {
                e.lastSeenAt = now;
                save();
                return new Result(true, "ok", e.expiresAt, e.status);
            }
            return new Result(false, "卡密已绑定其他设备", e.expiresAt, e.status);
        }
        e.status = STATUS_ACTIVE;
        e.device = dev;
        e.activatedAt = now;
        e.lastSeenAt = now;
        save();
        return new Result(true, "ok", e.expiresAt, e.status);
    }

    /** 后续校验：只读，不改绑定关系（只刷新最近使用时间） */
    public synchronized Result verify(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", 0, e.status);
        long now = System.currentTimeMillis();
        if (expired(e, now)) return new Result(false, "卡密已过期", e.expiresAt, e.status);
        if (e.status != STATUS_ACTIVE) return new Result(false, "卡密尚未激活", e.expiresAt, e.status);
        if (!dev.equals(e.device)) return new Result(false, "卡密已绑定其他设备", e.expiresAt, e.status);
        e.lastSeenAt = now;
        save();
        return new Result(true, "ok", e.expiresAt, e.status);
    }

    /** 解绑设备：只有当前绑定设备自己能解绑，解绑后可换机重新激活 */
    public synchronized Result deactivate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, -1);
        if (e.status != STATUS_ACTIVE) return new Result(false, "卡密未处于激活状态", e.expiresAt, e.status);
        if (!dev.equals(e.device)) return new Result(false, "设备不匹配", e.expiresAt, e.status);
        e.status = STATUS_UNUSED;
        e.device = "";
        e.activatedAt = 0;
        e.lastSeenAt = System.currentTimeMillis();
        save();
        return new Result(true, "ok", e.expiresAt, e.status);
    }

    // ---------- 管理命令用 ----------
    /** 列表：哈希前 8 位、状态、到期时间、绑定设备前缀 */
    public synchronized List<Map<String, Object>> list(int limit) {
        long now = System.currentTimeMillis();
        List<Map<String, Object>> out = new ArrayList<>();
        int max = limit <= 0 ? 200 : Math.min(limit, 1000);
        for (Entry e : codes.values()) {
            if (out.size() >= max) break;
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", e.hash == null ? "" : e.hash.substring(0, Math.min(8, e.hash.length())));
            m.put("status", statusName(e.status));
            m.put("expiresAt", e.expiresAt <= 0 ? "永久" : (expired(e, now) ? "已过期" : java.time.Instant.ofEpochMilli(e.expiresAt).toString()));
            m.put("device", e.device == null || e.device.isBlank() ? "" : e.device.substring(0, Math.min(12, e.device.length())));
            out.add(m);
        }
        return out;
    }

    public synchronized int count(int status) {
        int n = 0;
        for (Entry e : codes.values()) if (e.status == status) n++;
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

    private static boolean expired(Entry e, long now) {
        return e.expiresAt > 0 && now > e.expiresAt;
    }

    private static String statusName(int status) {
        return switch (status) {
            case STATUS_ACTIVE -> "已激活";
            case STATUS_REVOKED -> "已吊销";
            default -> "未激活";
        };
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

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
 * <p>卡密按<b>数量</b>计：一张卡密可以绑定多少台设备，{@code -1} 表示不限。
 * 不再有到期时间，卡密失效只有「被吊销」和「设备名额用满」两种情况。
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

    /** 一台已绑定的设备 */
    public static class Device {
        public String id = "";
        public long activatedAt;
        public long lastSeenAt;
    }

    /** 一条卡密记录（哈希为键，不保存明文） */
    public static class Entry {
        public String hash = "";
        public long createdAt;
        public int limit = UNLIMITED;      // 可绑定设备数，-1 = 不限
        public int status = STATUS_OK;     // 0 正常 / 2 已吊销
        public List<Device> devices = new ArrayList<>();
        public String note = "";
    }

    /** 接口返回结果 */
    public record Result(boolean valid, String message, int limit, int used, int status) {}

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
    /** 批量生成卡密，返回明文列表（只在此刻可见）；limit ≤ -1 表示不限设备 */
    public synchronized List<String> generate(int limit, int count, String note) {
        int n = Math.max(1, Math.min(count, 1000));
        int lim = limit < 0 ? UNLIMITED : limit;
        long now = System.currentTimeMillis();
        List<String> plain = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
            String code = randomCode();
            Entry e = new Entry();
            e.hash = sha256(normalize(code));
            e.createdAt = now;
            e.limit = lim;
            e.status = STATUS_OK;
            e.note = note == null ? "" : note;
            codes.put(e.hash, e);
            plain.add(code);
        }
        save();
        return plain;
    }

    /** 吊销：立即失效，已绑定的设备也全部解绑 */
    public synchronized boolean revoke(String code) {
        Entry e = lookup(code);
        if (e == null) return false;
        e.status = STATUS_REVOKED;
        e.devices.clear();
        save();
        return true;
    }

    // ---------- App 调用 ----------
    /** 激活：设备未绑定且还有名额就占一个；同一设备重复激活幂等成功 */
    public synchronized Result activate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", e.limit, used(e), e.status);
        long now = System.currentTimeMillis();
        Device d = find(e, dev);
        if (d != null) {
            d.lastSeenAt = now;
            save();
            return new Result(true, "ok", e.limit, used(e), e.status);
        }
        if (e.limit >= 0 && e.devices.size() >= e.limit) {
            return new Result(false, "已达设备数量上限", e.limit, used(e), e.status);
        }
        Device nd = new Device();
        nd.id = dev;
        nd.activatedAt = now;
        nd.lastSeenAt = now;
        e.devices.add(nd);
        save();
        return new Result(true, "ok", e.limit, used(e), e.status);
    }

    /** 校验：只认已绑定过的设备，只刷新最近使用时间 */
    public synchronized Result verify(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", e.limit, used(e), e.status);
        Device d = find(e, dev);
        if (d == null) return new Result(false, "该设备未激活", e.limit, used(e), e.status);
        d.lastSeenAt = System.currentTimeMillis();
        save();
        return new Result(true, "ok", e.limit, used(e), e.status);
    }

    /** 解绑：只有当前绑定的设备自己能解绑，解绑后释放一个名额 */
    public synchronized Result deactivate(String code, String deviceId) {
        String dev = deviceId == null ? "" : deviceId.trim();
        Entry e = lookup(code);
        if (e == null) return new Result(false, "卡密不存在", 0, 0, -1);
        if (e.status == STATUS_REVOKED) return new Result(false, "卡密已被吊销", e.limit, used(e), e.status);
        boolean removed = e.devices.removeIf(d -> d != null && dev.equals(d.id));
        if (!removed) return new Result(false, "设备不匹配", e.limit, used(e), e.status);
        save();
        return new Result(true, "ok", e.limit, used(e), e.status);
    }

    // ---------- 管理命令用 ----------
    /** 列表：哈希前 8 位、状态、已用/上限、已绑设备前缀 */
    public synchronized List<Map<String, Object>> list(int limit) {
        List<Map<String, Object>> out = new ArrayList<>();
        int max = limit <= 0 ? 200 : Math.min(limit, 1000);
        for (Entry e : codes.values()) {
            if (out.size() >= max) break;
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", e.hash == null ? "" : e.hash.substring(0, Math.min(8, e.hash.length())));
            m.put("status", statusName(e.status));
            m.put("limit", e.limit < 0 ? "不限" : String.valueOf(e.limit));
            m.put("used", used(e));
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

    /** 名额已用满（不含不限与吊销）的卡密数量 */
    public synchronized int fullCount() {
        int n = 0;
        for (Entry e : codes.values()) {
            if (e.status == STATUS_OK && e.limit >= 0 && e.devices.size() >= e.limit) n++;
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

    private static int used(Entry e) {
        return e.devices == null ? 0 : e.devices.size();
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

package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.bukkit.plugin.Plugin;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 玩家"加载过的区块"记录（网页「位置热力图」）。
 *
 * 玩家每踏进一个新区块就记一条区块坐标（同一区块只更新最近时间，重新踏进来才累加次数）。
 * 数据**跟随存档**保存在 {@code <世界目录>/data/xiaona-heatmap.json}（与 Fabric 2.14.1+ 一致，
 * 删档/换档时数据一起走）；首次启动若目标不存在，会尝试从插件目录或旧的
 * {@code config/xiaona-heatmap.json} 迁移。
 */
public final class PositionHistory {
    private static final class Series {
        final Map<Long, long[]> chunks = new HashMap<>();
        double lastX;
        double lastZ;
        long lastT;
    }

    private static final Gson GSON = new Gson();
    private final Object lock = new Object();
    private final Map<String, Map<String, Series>> data = new HashMap<>();
    private final Map<String, String> lastPlace = new HashMap<>();

    private final Plugin plugin;
    private Path file;
    private final long saveMs;
    private long lastSave = System.currentTimeMillis();

    public PositionHistory(Plugin plugin, int saveSec) {
        this.plugin = plugin;
        this.saveMs = Math.max(5, saveSec) * 1000L;
    }

    /** 确定数据文件（跟随存档），并尝试迁移旧数据 */
    public void init() {
        Path target = saveFile();
        try {
            Files.createDirectories(target.getParent());
        } catch (Exception ignored) {}
        // 目标不存在，或只是上一版留下的空表（< 32 字节）时才迁移，避免覆盖已有数据
        if (!Files.isRegularFile(target) || sizeOf(target) < 32) migrateLegacy(target);
        file = target;
        load();
        BotState.log("[热力图] 数据文件: " + file);
    }

    /** 存档目录下的 data/xiaona-heatmap.json（和 Fabric 2.14.1+ 一致） */
    private Path saveFile() {
        try {
            if (!plugin.getServer().getWorlds().isEmpty()) {
                Path worldDir = plugin.getServer().getWorlds().get(0).getWorldFolder().toPath();
                return worldDir.resolve("data").resolve("xiaona-heatmap.json");
            }
        } catch (Exception ignored) {}
        return plugin.getDataFolder().toPath().resolve("xiaona-heatmap.json");
    }

    private static long sizeOf(Path p) {
        try {
            return Files.size(p);
        } catch (Exception e) {
            return -1;
        }
    }

    /** 旧数据候选：插件目录（上一版）、服务器根 config/、config/xiaona/ */
    private void migrateLegacy(Path target) {
        try {
            List<Path> candidates = new ArrayList<>();
            candidates.add(plugin.getDataFolder().toPath().resolve("xiaona-heatmap.json"));
            Path root = plugin.getServer().getWorldContainer().toPath();
            candidates.add(root.resolve("config").resolve("xiaona-heatmap.json"));
            candidates.add(root.resolve("config").resolve("xiaona").resolve("xiaona-heatmap.json"));
            for (Path c : candidates) {
                if (c.equals(target) || !Files.isRegularFile(c) || sizeOf(c) < 32) continue;
                Files.createDirectories(target.getParent());
                Files.copy(c, target, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                BotState.log("[热力图] 已迁移旧数据: " + c + " -> " + target);
                return;
            }
        } catch (Exception e) {
            BotState.error("[热力图] 旧数据迁移失败: " + e.getMessage());
        }
    }

    /** 记录一次玩家位置（同一区块只刷新最近时间，重新踏进来才 +1 次） */
    public void record(String name, String dim, double x, double z) {
        if (name == null || dim == null) return;
        long now = System.currentTimeMillis();
        int cx = ((int) Math.floor(x)) >> 4;
        int cz = ((int) Math.floor(z)) >> 4;
        long key = key(cx, cz);
        String place = dim + "|" + key;
        synchronized (lock) {
            Series s = data.computeIfAbsent(name, k -> new HashMap<>())
                    .computeIfAbsent(dim, k -> new Series());
            long[] rec = s.chunks.get(key);
            if (rec == null) {
                s.chunks.put(key, new long[]{now, now, 1});
            } else {
                rec[1] = now;
                if (!place.equals(lastPlace.get(name))) rec[2] += 1;
            }
            lastPlace.put(name, place);
            s.lastX = round(x);
            s.lastZ = round(z);
            s.lastT = now;
        }
        // 落盘不在这里做：record() 跑在主线程（每个玩家每秒一次），
        // 以前在这里直接 saveNow() 会在主线程序列化整张热力图（几 MB）+ 写盘，
        // 每次都会卡住一个tick（表现为每分钟一次网络高延迟）。
        // 现在只由 XiaonaPlugin 的异步定时器负责保存。
    }

    /**
     * 落盘。可以在任意线程调用。
     *
     * 关键点：只在 {@link #lock} 里做「把数据拷成 long[]」，JSON 构造、序列化和写文件
     * 全部放到锁外，避免异步保存期间卡住主线程里每秒一次的 record()。
     */
    public void saveNow() {
        Path f = file;
        if (f == null) return;

        // 1) 锁内：轻量拷贝（每个区块 5 个 long：cx, cz, 首次时间, 最近时间, 次数）
        List<Object[]> copied = new ArrayList<>();
        synchronized (lock) {
            for (Map.Entry<String, Map<String, Series>> pe : data.entrySet()) {
                for (Map.Entry<String, Series> de : pe.getValue().entrySet()) {
                    Map<Long, long[]> chunks = de.getValue().chunks;
                    if (chunks.isEmpty()) continue;
                    long[] flat = new long[chunks.size() * 5];
                    int i = 0;
                    for (Map.Entry<Long, long[]> ce : chunks.entrySet()) {
                        long k = ce.getKey();
                        long[] v = ce.getValue();
                        flat[i++] = k >> 32;
                        flat[i++] = k;
                        flat[i++] = v[0];
                        flat[i++] = v[1];
                        flat[i++] = v[2];
                    }
                    copied.add(new Object[]{pe.getKey(), de.getKey(), flat});
                }
            }
        }

        // 2) 锁外：拼 JSON
        Map<String, JsonObject> byPlayer = new LinkedHashMap<>();
        for (Object[] e : copied) {
            String name = (String) e[0];
            String dim = (String) e[1];
            long[] flat = (long[]) e[2];
            JsonArray arr = new JsonArray(flat.length / 5);
            for (int i = 0; i < flat.length; i += 5) {
                JsonArray q = new JsonArray(5);
                q.add((int) flat[i]);
                q.add((int) flat[i + 1]);
                q.add(flat[i + 2]);
                q.add(flat[i + 3]);
                q.add(flat[i + 4]);
                arr.add(q);
            }
            byPlayer.computeIfAbsent(name, k -> new JsonObject()).add(dim, arr);
        }
        JsonObject players = new JsonObject();
        byPlayer.forEach(players::add);
        JsonObject root = new JsonObject();
        root.addProperty("version", 2);
        root.add("players", players);

        // 3) 锁外：序列化 + 写盘
        try {
            Files.createDirectories(f.getParent());
            Files.writeString(f, GSON.toJson(root), StandardCharsets.UTF_8);
            lastSave = System.currentTimeMillis();
        } catch (Exception ignored) {}
    }

    /** HTTP 线程读快照：只返回"最近时间 >= since"的区块 */
    public List<Map<String, Object>> snapshot(long since) {
        List<Map<String, Object>> out = new ArrayList<>();
        synchronized (lock) {
            for (Map.Entry<String, Map<String, Series>> pe : data.entrySet()) {
                for (Map.Entry<String, Series> de : pe.getValue().entrySet()) {
                    Series s = de.getValue();
                    List<List<Object>> pts = new ArrayList<>();
                    for (Map.Entry<Long, long[]> ce : s.chunks.entrySet()) {
                        long[] v = ce.getValue();
                        if (v[1] < since) continue;
                        long k = ce.getKey();
                        pts.add(Arrays.asList((int) (k >> 32), (int) k, v[2], v[1]));
                    }
                    if (pts.isEmpty()) continue;
                    Map<String, Object> o = new LinkedHashMap<>();
                    o.put("name", pe.getKey());
                    o.put("dim", de.getKey());
                    o.put("pts", pts);
                    if (s.lastT > 0) {
                        Map<String, Object> l = new LinkedHashMap<>();
                        l.put("x", s.lastX);
                        l.put("z", s.lastZ);
                        l.put("t", s.lastT);
                        o.put("last", l);
                    }
                    out.add(o);
                }
            }
        }
        out.sort((a, b) -> String.valueOf(a.get("name")).compareTo(String.valueOf(b.get("name"))));
        return out;
    }

    private void load() {
        Path f = file;
        if (f == null || !Files.isRegularFile(f)) return;
        try {
            JsonObject root = JsonParser.parseString(Files.readString(f, StandardCharsets.UTF_8)).getAsJsonObject();
            JsonElement pj = root.get("players");
            if (pj == null || !pj.isJsonObject()) return;
            for (Map.Entry<String, JsonElement> pe : pj.getAsJsonObject().entrySet()) {
                if (!pe.getValue().isJsonObject()) continue;
                Map<String, Series> dims = new HashMap<>();
                for (Map.Entry<String, JsonElement> de : pe.getValue().getAsJsonObject().entrySet()) {
                    if (!de.getValue().isJsonArray()) continue;
                    Series s = new Series();
                    for (JsonElement it : de.getValue().getAsJsonArray()) {
                        if (!it.isJsonArray()) continue;
                        JsonArray q = it.getAsJsonArray();
                        if (q.size() < 4) continue;
                        long cnt = q.size() >= 5 ? q.get(4).getAsLong() : 1;
                        s.chunks.put(key(q.get(0).getAsInt(), q.get(1).getAsInt()),
                                new long[]{q.get(2).getAsLong(), q.get(3).getAsLong(), Math.max(1, cnt)});
                    }
                    if (!s.chunks.isEmpty()) dims.put(de.getKey(), s);
                }
                if (!dims.isEmpty()) data.put(pe.getKey(), dims);
            }
        } catch (Exception ignored) {}
    }

    private static long key(int cx, int cz) {
        return (((long) cx) << 32) | (cz & 0xffffffffL);
    }

    private static double round(double v) {
        return Math.round(v * 10.0) / 10.0;
    }
}

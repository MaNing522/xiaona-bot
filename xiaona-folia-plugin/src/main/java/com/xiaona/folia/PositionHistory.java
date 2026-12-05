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
 * 数据保存在插件数据目录的 {@code xiaona-heatmap.json}；旧版 Fabric 数据在
 * {@code config/xiaona-heatmap.json}，首次启动时会自动迁移。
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

    /** 确定数据文件，并尝试迁移旧 Fabric 数据 */
    public void init() {
        Path target = plugin.getDataFolder().toPath().resolve("xiaona-heatmap.json");
        try {
            Files.createDirectories(target.getParent());
        } catch (Exception ignored) {}
        if (!Files.isRegularFile(target)) {
            // 旧 Fabric 版数据在服务器根目录 config/xiaona-heatmap.json
            try {
                Path root = plugin.getServer().getWorldContainer().toPath();
                Path legacy = root.resolve("config").resolve("xiaona-heatmap.json");
                if (Files.isRegularFile(legacy)) {
                    Files.copy(legacy, target);
                    BotState.log("[热力图] 已把旧数据从 config/ 迁移到插件目录: " + target);
                }
            } catch (Exception e) {
                BotState.error("[热力图] 旧数据迁移失败: " + e.getMessage());
            }
        }
        file = target;
        load();
        BotState.log("[热力图] 数据文件: " + file);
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
        if (now - lastSave >= saveMs) saveNow();
    }

    public void saveNow() {
        Path f = file;
        if (f == null) return;
        JsonObject root = new JsonObject();
        root.addProperty("version", 2);
        JsonObject players = new JsonObject();
        synchronized (lock) {
            for (Map.Entry<String, Map<String, Series>> pe : data.entrySet()) {
                JsonObject dims = new JsonObject();
                for (Map.Entry<String, Series> de : pe.getValue().entrySet()) {
                    JsonArray arr = new JsonArray();
                    for (Map.Entry<Long, long[]> ce : de.getValue().chunks.entrySet()) {
                        long k = ce.getKey();
                        JsonArray q = new JsonArray();
                        q.add((int) (k >> 32));
                        q.add((int) k);
                        q.add(ce.getValue()[0]);
                        q.add(ce.getValue()[1]);
                        q.add(ce.getValue()[2]);
                        arr.add(q);
                    }
                    dims.add(de.getKey(), arr);
                }
                players.add(pe.getKey(), dims);
            }
        }
        root.add("players", players);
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

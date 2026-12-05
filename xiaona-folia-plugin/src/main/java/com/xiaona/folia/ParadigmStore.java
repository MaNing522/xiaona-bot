package com.xiaona.folia;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.legacy.LegacyComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Paradigm 封禁兼容层。
 *
 * <p>Paradigm 只有 Fabric/Forge/NeoForge 版本，装不到 Folia 上；这里直接读写它留下的
 * sqlite 库（{@code config/paradigm/data/paradigm.db}），让旧名单继续生效：
 * 读 {@code paradigm_v_punishments_public} / {@code paradigm_v_active_bans}，
 * 新封禁写 {@code moderation_punishment_ledger}，并按 {@code moderation-settings.json}
 * 的封禁屏在登录前踢人。
 */
public final class ParadigmStore {
    private static final Object WRITE_LOCK = new Object();
    private static final String COLS = "punishment_id, punishment_type, status, player_name, player_uuid, "
            + "reason, actor_name, created_at_ms, expires_at_ms, revoked_at_ms";

    private static Path dbPath;
    private static String networkId = "default";
    private static String serverId = "default";
    private static JsonObject screenSettings;
    private static boolean announced;
    private static long lastCheck;

    private ParadigmStore() {}

    /** 数据库可用时返回 true；每 5 秒最多重新探测一次，方便运行中补文件。 */
    public static synchronized boolean available() {
        if (dbPath != null && Files.isRegularFile(dbPath)) return true;
        long now = System.currentTimeMillis();
        if (dbPath != null && now - lastCheck < 5000) return false;
        lastCheck = now;
        dbPath = resolveDb();
        screenSettings = null;
        if (dbPath == null) return false;
        try {
            Class.forName("org.sqlite.JDBC");
        } catch (Throwable t) {
            BotState.error("[Paradigm] 缺少 SQLite 驱动，无法读取封禁库");
            dbPath = null;
            return false;
        }
        if (!announced) {
            announced = true;
            BotState.log("[Paradigm] 已接管封禁名单：" + dbPath);
        }
        return true;
    }

    public static String provider() {
        return available() ? "paradigm" : "vanilla";
    }

    private static Path resolveDb() {
        Path root = Bukkit.getWorldContainer().toPath().toAbsolutePath().normalize();
        Path storage = root.resolve("config/paradigm/storage.json");
        Path candidate = root.resolve("config/paradigm/data/paradigm.db");
        try {
            if (Files.isRegularFile(storage)) {
                JsonObject o = JsonParser.parseString(Files.readString(storage, StandardCharsets.UTF_8)).getAsJsonObject();
                String provider = str(o, "provider");
                if (!provider.isBlank() && !"sqlite".equalsIgnoreCase(provider)) {
                    BotState.log("[Paradigm] 存储后端是 " + provider + "，这里只支持 sqlite，封禁名单不会接管。");
                    return null;
                }
                JsonObject sq = o.has("sqlite") && o.get("sqlite").isJsonObject() ? o.getAsJsonObject("sqlite") : null;
                String p = sq == null ? "" : str(sq, "path");
                if (!p.isBlank()) candidate = root.resolve(p).normalize();
                networkId = or(str(o, "networkId"), "default");
                serverId = or(str(o, "serverId"), "default");
            }
        } catch (Exception e) {
            BotState.error("[Paradigm] 解析 storage.json 失败：" + msg(e));
            return null;
        }
        if (!Files.isRegularFile(candidate)) return null;
        return candidate;
    }

    /** 惩罚历史（含已撤销/已过期），给 /bridge/bans 用。 */
    public static List<Map<String, Object>> listHistory(int limit) {
        if (!available()) throw new IllegalStateException("Paradigm 数据库不可用");
        String sql = "SELECT " + COLS + " FROM paradigm_v_punishments_public "
                + "WHERE punishment_type='BAN' ORDER BY created_at_ms DESC LIMIT ?";
        List<Map<String, Object>> out = new ArrayList<>();
        try (Connection c = openRo(); PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setInt(1, Math.max(1, Math.min(limit, 500)));
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) out.add(row(rs));
            }
        } catch (SQLException e) {
            throw new IllegalStateException(msg(e), e);
        }
        return out;
    }

    /** 生效中的封禁；没有返回 null。 */
    public static Map<String, Object> findActive(String name, UUID uuid) {
        if (!available()) return null;
        String sql = "SELECT " + COLS + " FROM paradigm_v_active_bans "
                + "WHERE lower(player_name)=lower(?) OR player_uuid=? ORDER BY created_at_ms DESC LIMIT 1";
        try (Connection c = openRo(); PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, name == null ? "" : name);
            ps.setString(2, uuid == null ? "" : uuid.toString());
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? row(rs) : null;
            }
        } catch (SQLException e) {
            BotState.error("[Paradigm] 查询封禁失败：" + msg(e));
            return null;
        }
    }

    /** 登录前拦截；踢掉返回 true。 */
    public static boolean kickIfBanned(AsyncPlayerPreLoginEvent event) {
        if (!available()) return false;
        Map<String, Object> ban = findActive(event.getName(), event.getUniqueId());
        if (ban == null) return false;
        event.disallow(AsyncPlayerPreLoginEvent.Result.KICK_BANNED, screen(ban));
        return true;
    }

    /** 封禁；返回惩罚ID（已有生效封禁时直接返回旧ID）。 */
    public static String ban(String name, String reason, long expiresAt) throws SQLException {
        if (!available()) throw new SQLException("Paradigm 数据库不可用");
        if (!validName(name)) throw new SQLException("玩家名不合法（1~16 位中英文、数字、下划线）");
        String existing = activeId(name);
        if (existing != null) return existing;
        synchronized (WRITE_LOCK) {
            try (Connection c = openRw()) {
                String id = "P-" + UUID.randomUUID().toString().replace("-", "").toUpperCase(Locale.ROOT);
                long now = System.currentTimeMillis();
                // Paradigm 的视图按「秒」比较 starts_at_ms；带毫秒会被判成 PENDING，这里抹掉毫秒
                long starts = now - (now % 1000);
                String sql = "INSERT INTO moderation_punishment_ledger"
                        + "(punishment_id,punishment_type,scope,network_id,server_id,subject_uuid,subject_name,"
                        + "reason,actor_uuid,actor_name,created_at_ms,starts_at_ms,expires_at_ms,updated_at_ms,metadata_json)"
                        + " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
                try (PreparedStatement ps = c.prepareStatement(sql)) {
                    int i = 1;
                    ps.setString(i++, id);
                    ps.setString(i++, "BAN");
                    ps.setString(i++, "GLOBAL");
                    ps.setString(i++, networkId);
                    ps.setString(i++, null);
                    ps.setString(i++, offlineUuid(name).toString());
                    ps.setString(i++, name);
                    ps.setString(i++, reasonStr(reason));
                    ps.setString(i++, null);
                    ps.setString(i++, "XiaonaBridge");
                    ps.setLong(i++, now);
                    ps.setLong(i++, starts);
                    if (expiresAt > 0) ps.setLong(i++, expiresAt);
                    else ps.setNull(i++, Types.INTEGER);
                    ps.setLong(i++, now);
                    ps.setString(i, "{}");
                    ps.executeUpdate();
                }
                return id;
            }
        }
    }

    public static boolean revokeById(String id, String reason) throws SQLException {
        if (!available()) throw new SQLException("Paradigm 数据库不可用");
        synchronized (WRITE_LOCK) {
            try (Connection c = openRw(); PreparedStatement ps = c.prepareStatement(
                    "UPDATE moderation_punishment_ledger SET revoked_at_ms=?, revoked_by_name=?, revoke_reason=?, "
                            + "updated_at_ms=? WHERE punishment_id=? AND revoked_at_ms IS NULL")) {
                long now = System.currentTimeMillis();
                ps.setLong(1, now);
                ps.setString(2, "XiaonaBridge");
                ps.setString(3, reasonStr(reason));
                ps.setLong(4, now);
                ps.setString(5, id);
                return ps.executeUpdate() > 0;
            }
        }
    }

    /** 按玩家名撤销所有生效中的 BAN；返回被撤销的惩罚ID。 */
    public static List<String> revokeByName(String name, String reason) throws SQLException {
        if (!available()) throw new SQLException("Paradigm 数据库不可用");
        List<String> ids = new ArrayList<>();
        try (Connection c = openRo(); PreparedStatement ps = c.prepareStatement(
                "SELECT punishment_id FROM paradigm_v_active_bans WHERE lower(player_name)=lower(?)")) {
            ps.setString(1, name == null ? "" : name);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) ids.add(rs.getString(1));
            }
        }
        List<String> done = new ArrayList<>();
        for (String id : ids) {
            if (revokeById(id, reason)) done.add(id);
        }
        return done;
    }

    private static String activeId(String name) throws SQLException {
        try (Connection c = openRo(); PreparedStatement ps = c.prepareStatement(
                "SELECT punishment_id FROM paradigm_v_active_bans WHERE lower(player_name)=lower(?) LIMIT 1")) {
            ps.setString(1, name);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? rs.getString(1) : null;
            }
        }
    }

    private static Map<String, Object> row(ResultSet rs) throws SQLException {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", str(rs, "punishment_id"));
        m.put("type", "BAN");
        m.put("status", str(rs, "status"));
        m.put("name", str(rs, "player_name"));
        m.put("uuid", str(rs, "player_uuid"));
        m.put("reason", str(rs, "reason"));
        m.put("source", str(rs, "actor_name"));
        m.put("created", num(rs, "created_at_ms"));
        m.put("expires", num(rs, "expires_at_ms"));
        m.put("revokedAt", num(rs, "revoked_at_ms"));
        return m;
    }

    private static Component screen(Map<String, Object> ban) {
        String reason = String.valueOf(ban.getOrDefault("reason", ""));
        String actor = String.valueOf(ban.getOrDefault("source", ""));
        String name = String.valueOf(ban.getOrDefault("name", ""));
        String id = String.valueOf(ban.getOrDefault("id", ""));
        long expires = ((Number) ban.getOrDefault("expires", 0L)).longValue();

        JsonObject st = settings();
        boolean enabled = true;
        JsonArray lines = null;
        String appeal = "";
        if (st != null) {
            try {
                if (st.has("banScreenEnabled") && st.getAsJsonObject("banScreenEnabled").has("value")) {
                    enabled = st.getAsJsonObject("banScreenEnabled").get("value").getAsBoolean();
                }
                if (st.has("banScreenLines") && st.getAsJsonObject("banScreenLines").has("value")) {
                    lines = st.getAsJsonObject("banScreenLines").getAsJsonArray("value");
                }
                if (st.has("appealUrl") && st.getAsJsonObject("appealUrl").has("value")) {
                    appeal = st.getAsJsonObject("appealUrl").get("value").getAsString();
                }
            } catch (Exception ignored) {}
        }
        if (!enabled || lines == null || lines.isEmpty()) {
            return legacy("§c你已被封禁\n§7原因：§f" + reason + "\n§7操作人：§f"
                    + (actor.isBlank() ? "控制台" : actor) + "\n§7到期：§f" + fmt(expires));
        }
        StringBuilder sb = new StringBuilder();
        for (JsonElement el : lines) {
            String line = el == null ? "" : el.getAsString();
            line = line.replace("{reason}", reason)
                    .replace("{actor}", actor.isBlank() ? "控制台" : actor)
                    .replace("{expiry}", fmt(expires))
                    .replace("{punishment_id}", id)
                    .replace("{appeal_url}", appeal)
                    .replace("{player}", name);
            if (sb.length() > 0) sb.append('\n');
            sb.append(toLegacy(line));
        }
        return legacy(sb.toString());
    }

    private static Component legacy(String text) {
        return LegacyComponentSerializer.legacySection().deserialize(text);
    }

    /** 把 Paradigm 配置里的 MiniMessage 风格标签降级成 § 代码（踢出界面不支持点击事件）。 */
    private static String toLegacy(String s) {
        if (s == null) return "";
        String out = s;
        out = out.replaceAll("(?i)<click:[^>]+>", "").replace("</click>", "");
        out = out.replace("<bold>", "§l").replace("</bold>", "§r");
        out = out.replace("<color:red>", "§c").replace("<color:gray>", "§7")
                .replace("<color:aqua>", "§b").replace("<color:yellow>", "§e")
                .replace("<color:green>", "§a").replace("<color:white>", "§f");
        out = out.replace("</color>", "§r");
        out = out.replace("<red>", "§c").replace("<gray>", "§7").replace("<aqua>", "§b")
                .replace("<yellow>", "§e").replace("<green>", "§a").replace("<white>", "§f")
                .replace("<reset>", "§r");
        out = out.replaceAll("(?i)<br\\s*/?>", "\n");
        return out.replaceAll("<[^>]+>", "");
    }

    private static JsonObject settings() {
        if (screenSettings != null) return screenSettings;
        try {
            Path p = Bukkit.getWorldContainer().toPath().toAbsolutePath().normalize()
                    .resolve("config/paradigm/moderation-settings.json");
            if (Files.isRegularFile(p)) {
                screenSettings = JsonParser.parseString(Files.readString(p, StandardCharsets.UTF_8)).getAsJsonObject();
            }
        } catch (Exception ignored) {}
        return screenSettings;
    }

    private static Connection openRo() throws SQLException {
        String url = "jdbc:sqlite:" + dbPath.toAbsolutePath().toUri() + "?mode=ro";
        Connection c = DriverManager.getConnection(url);
        try (Statement st = c.createStatement()) {
            st.execute("PRAGMA busy_timeout=2000");
            st.execute("PRAGMA query_only=true");
        }
        return c;
    }

    private static Connection openRw() throws SQLException {
        Connection c = DriverManager.getConnection("jdbc:sqlite:" + dbPath.toAbsolutePath());
        try (Statement st = c.createStatement()) {
            st.execute("PRAGMA busy_timeout=3000");
        }
        return c;
    }

    public static UUID offlineUuid(String name) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
    }

    private static boolean validName(String n) {
        return n != null && n.matches("[\\p{L}\\p{N}_]{1,16}");
    }

    private static String reasonStr(String reason) {
        String r = reason == null ? "" : reason.replaceAll("[\\r\\n\\t]+", " ").trim();
        if (r.isBlank()) r = "QQ黑名单同步";
        return r.length() > 200 ? r.substring(0, 200) : r;
    }

    private static String fmt(long ms) {
        if (ms <= 0) return "永久";
        return new SimpleDateFormat("yyyy-MM-dd HH:mm").format(new Date(ms));
    }

    private static String str(JsonObject o, String key) {
        try {
            return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsString() : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static String or(String v, String def) {
        return v == null || v.isBlank() ? def : v;
    }

    private static String str(ResultSet rs, String col) throws SQLException {
        String v = rs.getString(col);
        return v == null ? "" : v;
    }

    private static long num(ResultSet rs, String col) throws SQLException {
        long v = rs.getLong(col);
        return rs.wasNull() ? 0 : v;
    }

    private static String msg(Throwable t) {
        return t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
    }
}

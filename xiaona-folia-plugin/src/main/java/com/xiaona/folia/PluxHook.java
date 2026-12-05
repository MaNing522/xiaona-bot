package com.xiaona.folia;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.bukkit.Bukkit;
import org.bukkit.plugin.Plugin;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/**
 * PluxLogin 登录插件适配层。
 *
 * 密码与 QQ 绑定直接反射调用 PluxLogin 的 {@code DatabaseManager} / {@code PasswordService}
 * （它支持 BCrypt 和 AuthMe 的 {@code $SHA$}，旧 AuthMe 账号首次登录会自动重哈希）；
 * AuthMe 批量导入走它的 REST API（{@code /api/v1/imports/authme/...}，需要 settings.yml 里开启 api）。
 *
 * 反射只在第一次用到时初始化，失败后每 5 秒允许重试一次（插件加载顺序可能晚于本插件）。
 */
public final class PluxHook {
    private static final Object LOCK = new Object();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();

    private static boolean tried;
    private static long lastTry;
    private static boolean ready;
    private static Object db;
    private static Object passwordService;
    private static Method mFindByName;
    private static Method mUpdatePassword;
    private static Method mUpdateQQ;
    private static Method mRegister;
    private static Method mHash;
    private static Method mVerify;
    private static Method mGetUuid;
    private static Method mGetUsername;
    private static Method mGetPasswordHash;
    private static Method mGetEmail;
    private static Method mGetQq;
    private static Method mIs2FA;

    private PluxHook() {}

    /** 初始化反射；PluxLogin 没装/没启用时返回 false。5 秒内不重复尝试。 */
    public static boolean init() {
        synchronized (LOCK) {
            if (ready) return true;
            long now = System.currentTimeMillis();
            if (tried && now - lastTry < 5000) return false;
            tried = true;
            lastTry = now;
            try {
                Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
                if (plux == null || !plux.isEnabled()) return false;
                ClassLoader cl = plux.getClass().getClassLoader();
                db = plux.getClass().getMethod("getDatabaseManager").invoke(plux);
                Class<?> dbCls = db.getClass();
                mFindByName = dbCls.getMethod("findPlayerByName", String.class);
                mUpdatePassword = dbCls.getMethod("updatePassword", UUID.class, String.class);
                mUpdateQQ = dbCls.getMethod("updateQQ", UUID.class, String.class);
                mRegister = dbCls.getMethod("registerPlayer", UUID.class, String.class, String.class);

                Class<?> ps = Class.forName("com.plux.login.security.PasswordService", true, cl);
                passwordService = ps.getConstructor(int.class).newInstance(12);
                mHash = ps.getMethod("hash", String.class);
                mVerify = ps.getMethod("verify", String.class, String.class);

                Class<?> data = Class.forName("com.plux.login.PlayerData", true, cl);
                mGetUuid = data.getMethod("getUuid");
                mGetUsername = data.getMethod("getUsername");
                mGetPasswordHash = data.getMethod("getPasswordHash");
                mGetEmail = data.getMethod("getEmail");
                mGetQq = data.getMethod("getQq");
                mIs2FA = data.getMethod("is2FAEnabled");

                ready = true;
                BotState.log("[PluxLogin] 已连接：网页改密码与 QQ 绑定同步可用。");
            } catch (Throwable t) {
                ready = false;
                BotState.log("[PluxLogin] 未就绪：" + msg(t));
            }
            return ready;
        }
    }

    public static boolean ready() { return ready; }

    /** 账号状态：registered / username / qq / email / twoFA */
    public static Map<String, Object> account(String name) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("name", name);
        if (!init()) {
            out.put("error", "PluxLogin 未安装或未就绪");
            return out;
        }
        try {
            Object data = mFindByName.invoke(db, name);
            if (data == null) {
                out.put("registered", false);
                return out;
            }
            out.put("registered", true);
            out.put("username", str(mGetUsername, data));
            out.put("qq", str(mGetQq, data));
            out.put("email", str(mGetEmail, data));
            out.put("twoFA", Boolean.TRUE.equals(mIs2FA.invoke(data)));
        } catch (Throwable t) {
            out.put("error", msg(t));
        }
        return out;
    }

    /**
     * 设置/修改游戏密码。
     * @param allowRegister 未注册时是否直接注册（网页里已通过 QQ 验证，允许设初始密码）
     * @return null = 成功；否则为错误文案
     */
    public static String setPassword(String name, String oldPassword, String newPassword, boolean allowRegister) {
        if (!init()) return "PluxLogin 未安装或未就绪";
        try {
            Object data = mFindByName.invoke(db, name);
            if (data == null) {
                if (!allowRegister) return "该游戏ID还没注册，请先在游戏里 /register";
                UUID uuid = offlineUuid(name);
                Object ok = mRegister.invoke(db, uuid, name, hash(newPassword));
                return Boolean.TRUE.equals(ok) ? null : "注册失败";
            }
            if (oldPassword == null || oldPassword.isEmpty()) return "请输入原密码";
            if (!verify(oldPassword, str(mGetPasswordHash, data))) return "原密码不正确";
            Object ok = mUpdatePassword.invoke(db, uuidOf(data), hash(newPassword));
            return Boolean.TRUE.equals(ok) ? null : "修改失败";
        } catch (Throwable t) {
            return "修改失败：" + msg(t);
        }
    }

    /** 把 QQ 绑定写进 PluxLogin（qq 为空 = 解绑）。成功返回 null。 */
    public static String setQQ(String name, String qq) {
        if (!init()) return "PluxLogin 未安装或未就绪";
        try {
            Object data = mFindByName.invoke(db, name);
            if (data == null) return "该游戏ID还没注册";
            Object ok = mUpdateQQ.invoke(db, uuidOf(data), qq == null ? "" : qq.trim());
            return Boolean.TRUE.equals(ok) ? null : "更新失败";
        } catch (Throwable t) {
            return "更新失败：" + msg(t);
        }
    }

    /** 通过 PluxLogin REST API 导入 AuthMe 的 SQLite 数据库（dry-run → confirm）。 */
    public static String importAuthme(String apiUrl, String secret, String path, String table) {
        if (!init()) return "PluxLogin 未安装或未就绪";
        try {
            JsonObject src = new JsonObject();
            src.addProperty("type", "sqlite");
            src.addProperty("path", path);
            src.addProperty("table", table == null || table.isBlank() ? "authme" : table);
            String dry = post(apiUrl, secret, "/api/v1/imports/authme/dry-run", src.toString());
            JsonObject d = JsonParser.parseString(dry).getAsJsonObject();
            JsonObject body = d.has("data") && d.get("data").isJsonObject() ? d.getAsJsonObject("data") : d;
            String jobId = text(body, "id");
            String token = text(body, "confirmationToken");
            if (jobId.isEmpty() || token.isEmpty()) return "预检失败：" + dry;
            JsonObject confirm = new JsonObject();
            confirm.addProperty("jobId", jobId);
            confirm.addProperty("confirmationToken", token);
            return post(apiUrl, secret, "/api/v1/imports/authme/confirm", confirm.toString());
        } catch (Throwable t) {
            return "导入失败：" + msg(t);
        }
    }

    private static String post(String apiUrl, String secret, String path, String body) throws Exception {
        String base = (apiUrl == null || apiUrl.isBlank()) ? "http://127.0.0.1:8701"
                : apiUrl.trim().replaceAll("/+$", "");
        HttpRequest req = HttpRequest.newBuilder(URI.create(base + path))
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + (secret == null ? "" : secret))
                .header("Content-Type", "application/json; charset=utf-8")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> res = HTTP.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (res.statusCode() >= 300) {
            throw new IllegalStateException("HTTP " + res.statusCode() + " " + res.body());
        }
        return res.body();
    }

    private static String text(JsonObject o, String key) {
        try {
            return o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsString() : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static String str(Method m, Object target) {
        try {
            Object v = m.invoke(target);
            return v == null ? "" : String.valueOf(v);
        } catch (Throwable t) {
            return "";
        }
    }

    private static UUID uuidOf(Object data) {
        try {
            return (UUID) mGetUuid.invoke(data);
        } catch (Throwable t) {
            return null;
        }
    }

    private static UUID offlineUuid(String name) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
    }

    private static String hash(String pwd) throws Exception {
        return (String) mHash.invoke(passwordService, pwd);
    }

    private static boolean verify(String pwd, String hash) throws Exception {
        Object v = mVerify.invoke(passwordService, pwd, hash);
        return Boolean.TRUE.equals(v.getClass().getMethod("isSuccess").invoke(v));
    }

    private static String msg(Throwable t) {
        Throwable c = (t instanceof InvocationTargetException && t.getCause() != null) ? t.getCause() : t;
        return c.getMessage() == null ? c.getClass().getSimpleName() : c.getMessage();
    }
}

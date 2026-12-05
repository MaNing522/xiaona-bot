package com.xiaona.folia;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * HuskHomes 反射桥：列出某个玩家在 HuskHomes 里的家（名字 + 世界 + 坐标）。
 *
 * 用反射而不是编译期依赖，这样没装 HuskHomes（或版本不兼容）时插件照常启动，
 * 只是 /bridge/homes 返回“未安装/不可用”，不会因为找不到类而崩。
 */
final class HuskHomesHook {
    private static boolean tried;
    private static boolean ready;
    private static ClassLoader triedLoader;
    private static Object api;
    private static Method mGetUserData;
    private static Method mGetUserHomes;
    private static Method mSavedGetUser;
    private static Method mHomeGetName;
    private static Method mLocGetX;
    private static Method mLocGetY;
    private static Method mLocGetZ;
    private static Method mLocGetWorld;
    private static Method mWorldGetName;

    private HuskHomesHook() {}

    static synchronized boolean init(ClassLoader loader) {
        if (ready) return true;
        if (tried && loader == triedLoader) return false;
        tried = true;
        triedLoader = loader;
        try {
            Class<?> apiCls = Class.forName("net.william278.huskhomes.api.HuskHomesAPI", true, loader);
            api = apiCls.getMethod("getInstance").invoke(null);
            mGetUserData = apiCls.getMethod("getUserData", String.class);
            mGetUserHomes = apiCls.getMethod("getUserHomes",
                    Class.forName("net.william278.huskhomes.user.User", true, loader));
            mSavedGetUser = Class.forName("net.william278.huskhomes.user.SavedUser", true, loader)
                    .getMethod("getUser");
            Class<?> home = Class.forName("net.william278.huskhomes.position.Home", true, loader);
            mHomeGetName = home.getMethod("getName");
            Class<?> loc = Class.forName("net.william278.huskhomes.position.Location", true, loader);
            mLocGetX = loc.getMethod("getX");
            mLocGetY = loc.getMethod("getY");
            mLocGetZ = loc.getMethod("getZ");
            mLocGetWorld = loc.getMethod("getWorld");
            mWorldGetName = Class.forName("net.william278.huskhomes.position.World", true, loader)
                    .getMethod("getName");
            ready = api != null;
        } catch (Throwable t) {
            ready = false;
        }
        return ready;
    }

    /** 查询失败/超时就返回空列表，不抛异常 */
    static List<Map<String, Object>> homesOf(String player, long timeoutMs) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (!ready || player == null || player.isBlank()) return out;
        try {
            Object f = mGetUserData.invoke(api, player);
            Object got = ((CompletableFuture<?>) f).get(timeoutMs, TimeUnit.MILLISECONDS);
            if (!(got instanceof Optional<?> opt) || opt.isEmpty()) return out;
            Object user = mSavedGetUser.invoke(opt.get());
            Object hf = mGetUserHomes.invoke(api, user);
            Object homes = ((CompletableFuture<?>) hf).get(timeoutMs, TimeUnit.MILLISECONDS);
            if (!(homes instanceof List<?> list)) return out;
            for (Object h : list) {
                if (h == null) continue;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("name", String.valueOf(mHomeGetName.invoke(h)));
                m.put("x", round((Double) mLocGetX.invoke(h)));
                m.put("y", round((Double) mLocGetY.invoke(h)));
                m.put("z", round((Double) mLocGetZ.invoke(h)));
                Object w = mLocGetWorld.invoke(h);
                m.put("world", w == null ? "" : String.valueOf(mWorldGetName.invoke(w)));
                out.add(m);
            }
        } catch (Throwable ignored) {
        }
        return out;
    }

    private static double round(double v) {
        return Math.round(v * 10.0) / 10.0;
    }
}

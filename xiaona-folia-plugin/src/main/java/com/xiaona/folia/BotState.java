package com.xiaona.folia;

import java.util.logging.Logger;

/** 共享日志出口（统一带上 [Xiaona] 前缀，方便在控制台里过滤） */
public final class BotState {
    private static volatile Logger logger;

    private BotState() {}

    public static void init(Logger l) {
        logger = l;
    }

    public static void log(String line) {
        Logger l = logger;
        if (l != null) l.info(line);
        else System.out.println("[Xiaona] " + line);
    }

    public static void error(String line) {
        Logger l = logger;
        if (l != null) l.warning(line);
        else System.err.println("[Xiaona] " + line);
    }
}

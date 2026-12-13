package com.xiaona.folia;

import org.bukkit.Bukkit;
import org.bukkit.plugin.Plugin;

import java.io.OutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.logging.Handler;
import java.util.logging.Level;
import java.util.logging.LogRecord;
import java.util.logging.Logger;
import java.util.regex.Pattern;

/**
 * 抓取控制台在一小段时间内输出的文本。
 *
 * 为什么不能只挂 java.util.logging.Handler：Paper 的日志后端是 log4j2，
 * 原版命令的反馈（`Seed: [...]`、`There are 3 of a max of 20 players online`）
 * 走 log4j2 打印，JUL 的 Handler 收不到，所以 3.2.3 里 /seed 返回空。
 * 这里三路同时抓，哪条路通就用哪条：
 *   1) log4j2 根 Logger 上临时挂 Appender（Paper 真正在用的通道）
 *   2) JUL 的 Minecraft logger（纯净 Paper / 旧版兼容）
 *   3) System.out（兜底，终端 appender 最后都往这里写）
 * 抓到的行会去掉颜色码、时间与线程前缀，并过滤掉与命令无关的噪声。
 */
final class ConsoleCapture {
    private static final int MAX_LINES = 60;
    private static final Pattern NOISE = Pattern.compile(
            "^\\S+ issued server command|^<[^>]{1,40}>|joined the game|left the game"
                    + "|logged in with entity id|^\\[Xiaona");
    private static final Pattern LOG_PREFIX = Pattern.compile("^\\[[^\\]]*\\]\\s*(?:\\[[^\\]]*\\]:?\\s*)?");

    private final List<String> lines = Collections.synchronizedList(new ArrayList<>());

    private org.apache.logging.log4j.core.Appender appender;
    private Object context;
    private Handler julHandler;
    private PrintStream originalOut;
    private PrintStream teeOut;

    void start(Plugin plugin) {
        startLog4j();
        startJul();
        startTee();
    }

    /** 直接塞一行（用于我们自己发现的错误） */
    void add(String raw) {
        if (raw == null) return;
        String s = raw.replaceAll("\u00a7.", "").trim();
        if (s.isEmpty()) return;
        if (NOISE.matcher(s).find()) return;
        if (lines.size() >= MAX_LINES) return;
        if (!lines.contains(s)) lines.add(s);
    }

    void stop() {
        stopTee();
        stopLog4j();
        stopJul();
    }

    String text() {
        StringBuilder sb = new StringBuilder();
        synchronized (lines) {
            for (String line : lines) {
                if (sb.length() > 0) sb.append('\n');
                sb.append(line);
            }
        }
        return sb.toString().trim();
    }

    // ---------- log4j2（Paper 的实际通道） ----------
    private void startLog4j() {
        try {
            org.apache.logging.log4j.core.LoggerContext lc =
                    (org.apache.logging.log4j.core.LoggerContext) org.apache.logging.log4j.LogManager.getContext(false);
            org.apache.logging.log4j.core.Appender ap = new org.apache.logging.log4j.core.appender.AbstractAppender(
                    "XiaonaCapture", null, null, false, null) {
                @Override
                public void append(org.apache.logging.log4j.core.LogEvent event) {
                    if (event == null || event.getMessage() == null) return;
                    if (event.getLevel().intLevel() > org.apache.logging.log4j.Level.INFO.intLevel()) return;
                    String name = event.getLoggerName();
                    if (name != null && name.startsWith("com.xiaona")) return;
                    add(event.getMessage().getFormattedMessage());
                }
            };
            ap.start();
            lc.getRootLogger().addAppender(ap);
            lc.updateLoggers();
            appender = ap;
            context = lc;
        } catch (Throwable ignored) {
            // 没有 log4j2 就算了，走后面两路
        }
    }

    private void stopLog4j() {
        try {
            if (appender != null && context != null) {
                org.apache.logging.log4j.core.LoggerContext lc = (org.apache.logging.log4j.core.LoggerContext) context;
                lc.getRootLogger().removeAppender(appender);
                appender.stop();
                lc.updateLoggers();
            }
        } catch (Throwable ignored) {
            // ignore
        }
        appender = null;
        context = null;
    }

    // ---------- JUL（旧版/纯净 Paper 兼容） ----------
    private void startJul() {
        try {
            julHandler = new Handler() {
                @Override public void publish(LogRecord record) {
                    if (record == null || record.getLevel().intValue() < Level.INFO.intValue()) return;
                    add(record.getMessage());
                }
                @Override public void flush() { }
                @Override public void close() { }
            };
            julHandler.setLevel(Level.ALL);
            Logger.getLogger("Minecraft").addHandler(julHandler);
            Bukkit.getLogger().addHandler(julHandler);
        } catch (Throwable ignored) {
            julHandler = null;
        }
    }

    private void stopJul() {
        try {
            if (julHandler != null) {
                Logger.getLogger("Minecraft").removeHandler(julHandler);
                Bukkit.getLogger().removeHandler(julHandler);
            }
        } catch (Throwable ignored) {
            // ignore
        }
        julHandler = null;
    }

    // ---------- System.out（兜底） ----------
    private void startTee() {
        try {
            originalOut = System.out;
            final PrintStream out = originalOut;
            teeOut = new PrintStream(new OutputStream() {
                private final java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();

                @Override public void write(int b) {
                    out.write(b);
                    if (b == '\n') {
                        String line = new String(buf.toByteArray(), StandardCharsets.UTF_8);
                        buf.reset();
                        add(stripPrefix(line));
                    } else {
                        buf.write(b);
                    }
                }

                @Override public void flush() { out.flush(); }
            }, true, StandardCharsets.UTF_8);
            System.setOut(teeOut);
        } catch (Throwable ignored) {
            teeOut = null;
        }
    }

    private void stopTee() {
        try {
            if (teeOut != null && originalOut != null) {
                System.setOut(originalOut);
                teeOut.flush();
            }
        } catch (Throwable ignored) {
            // ignore
        }
        teeOut = null;
    }

    /** 去掉 `[13:24:01] [Server thread/INFO]: ` 这类前缀 */
    private static String stripPrefix(String line) {
        if (line == null) return null;
        String s = line.trim();
        s = LOG_PREFIX.matcher(s).replaceFirst("");
        return s.trim();
    }
}

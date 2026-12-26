package com.xiaona.folia;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextColor;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.entity.Player;
import org.bukkit.plugin.Plugin;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;

/**
 * 游戏侧事件的收集与消息注入。
 *
 * 事件只进内存环形缓冲，由桥的 SSE 流推给机器人；注入一律回到对应区域线程执行，
 * 绝不让 HTTP 线程直接触碰游戏 API。
 */
public class McEvents {
    public static class Event {
        public final long seq;
        public final String type;   // chat | private | join | leave | death | advancement | whitelist_query
        public final String player;
        public final String text;
        public final long time;
        public final boolean op;
        public final String ip;

        public Event(long seq, String type, String player, String text, long time, boolean op, String ip) {
            this.seq = seq;
            this.type = type;
            this.player = player;
            this.text = text;
            this.time = time;
            this.op = op;
            this.ip = ip == null ? "" : ip;
        }
    }

    public static class Batch {
        public final List<Event> events;
        public final boolean gap;

        public Batch(List<Event> events, boolean gap) {
            this.events = events;
            this.gap = gap;
        }
    }

    private final Plugin plugin;
    private final Object lock = new Object();
    private final Deque<Event> queue = new ArrayDeque<>();
    private final int capacity;

    private long nextSeq = 1;
    private long firstSeq = 1;
    private int streamClients = 0;
    private volatile TextColor tagColor = parseColor("gold");
    private volatile java.util.function.Consumer<Event> pushHook;

    public McEvents(Plugin plugin, int capacity) {
        this.plugin = plugin;
        this.capacity = Math.max(16, capacity);
    }

    public void setTagColor(String spec) { this.tagColor = parseColor(spec); }

    /** 新事件入队的回调（数据包桥用来实时推给机器人） */
    public void setPushHook(java.util.function.Consumer<Event> hook) { this.pushHook = hook; }

    // ---------- SSE 连接数控制 ----------
    public int streamClients() {
        synchronized (lock) { return streamClients; }
    }

    public boolean addStreamClient(int max) {
        synchronized (lock) {
            if (streamClients >= max) return false;
            streamClients++;
            return true;
        }
    }

    public void removeStreamClient() {
        synchronized (lock) {
            if (streamClients > 0) streamClients--;
        }
    }

    // ---------- 采集 ----------
    public void chat(String player, String text, boolean op) { push("chat", player, text, op, ""); }
    public void privateMsg(String player, String text, boolean op) { push("private", player, text, op, ""); }
    public void join(String player, boolean op, String ip) { push("join", player, "", op, ip); }
    public void leave(String player, boolean op) { push("leave", player, "", op, ""); }
    public void death(String player, String text) { push("death", player, text, false, ""); }
    public void advancement(String player, String text) { push("advancement", player, text, false, ""); }
    public void whitelistQuery(String player, String reqId) { push("whitelist_query", player, reqId, false, ""); }

    private void push(String type, String player, String text, boolean op, String ip) {
        Event ev = new Event(nextSeq++, type, player, text, System.currentTimeMillis(), op, ip);
        synchronized (lock) {
            queue.addLast(ev);
            while (queue.size() > capacity) {
                queue.removeFirst();
                firstSeq++;
            }
            lock.notifyAll();
        }
        java.util.function.Consumer<Event> hook = pushHook;
        if (hook != null) {
            try { hook.accept(ev); } catch (Exception ignored) {}
        }
    }

    public long lastSeq() {
        synchronized (lock) { return nextSeq - 1; }
    }

    public long firstSeq() {
        synchronized (lock) { return firstSeq; }
    }

    /** 取出 seq > since 的缓冲事件（供数据包桥重放） */
    public List<Event> after(long since) {
        synchronized (lock) {
            List<Event> hit = new ArrayList<>();
            for (Event e : queue) if (e.seq > since) hit.add(e);
            return hit;
        }
    }

    /** 等待 since 之后的新事件，最多阻塞 timeoutMs 毫秒；空列表 = 只是超时 */
    public Batch await(long since, long timeoutMs) {
        long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
        synchronized (lock) {
            while (true) {
                boolean gap = since < firstSeq - 1;
                List<Event> hit = new ArrayList<>();
                for (Event e : queue) if (e.seq > since) hit.add(e);
                if (!hit.isEmpty() || gap) return new Batch(hit, gap);

                long remainNanos = deadline - System.nanoTime();
                if (remainNanos <= 0) return new Batch(List.of(), false);
                try {
                    lock.wait(remainNanos / 1_000_000L, (int) (remainNanos % 1_000_000L));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return new Batch(List.of(), false);
                }
            }
        }
    }

    // ---------- 注入（回区域线程） ----------
    public boolean broadcast(String text) {
        if (text == null || text.isEmpty()) return false;
        Component msg = render(text, tagColor);
        try {
            Sched.global(plugin, () -> {
                try { Bukkit.broadcast(msg); } catch (Exception ignored) {}
            });
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public boolean sendToPlayer(String name, String text) {
        if (name == null || name.isBlank() || text == null || text.isEmpty()) return false;
        Player p = Bukkit.getPlayerExact(name);
        if (p == null) return false;
        Component msg = render(text, tagColor);
        try {
            Sched.entity(plugin, p, () -> {
                try { p.sendMessage(msg); } catch (Exception ignored) {}
            }, null, 0L);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public int sendToPlayers(List<String> names, String text) {
        if (names == null || names.isEmpty() || text == null || text.isEmpty()) return 0;
        Component msg = render(text, tagColor);
        int delivered = 0;
        for (String name : names) {
            Player p = Bukkit.getPlayerExact(name);
            if (p == null) continue;
            delivered++;
            try {
                Sched.entity(plugin, p, () -> {
                    try { p.sendMessage(msg); } catch (Exception ignored) {}
                }, null, 0L);
            } catch (Exception ignored) {}
        }
        return delivered;
    }

    // ---------- 注入文本渲染 ----------
    private static final int MAX_TAG_LEN = 24;
    private static final TextColor BODY_COLOR = NamedTextColor.WHITE;

    /**
     * 把开头连续的 [标签]（如 [QQ] [123456]）染成 tagColor，其余部分保持白色。
     */
    public static Component render(String text, TextColor tagColor) {
        if (text == null || text.isEmpty()) return Component.empty();
        if (tagColor == null || text.charAt(0) != '[') return Component.text(text);

        List<int[]> tags = new ArrayList<>();
        int pos = 0;
        while (true) {
            int close = tagEnd(text, pos);
            if (close < 0) break;
            tags.add(new int[]{pos, close});
            pos = close + 1;
            int n = pos;
            while (n < text.length() && text.charAt(n) == ' ') n++;
            if (n < text.length() && tagEnd(text, n) >= 0) pos = n;
            else break;
        }
        if (tags.isEmpty()) return Component.text(text);

        Component out = null;
        int prev = 0;
        for (int[] t : tags) {
            Component seg = Component.text(text.substring(prev, t[1] + 1), tagColor);
            out = out == null ? seg : out.append(seg);
            prev = t[1] + 1;
        }
        String rest = text.substring(prev);
        if (!rest.isEmpty()) {
            out = out.append(Component.text(rest, BODY_COLOR));
        }
        return out == null ? Component.text(text) : out;
    }

    private static int tagEnd(String text, int start) {
        if (start < 0 || start >= text.length() || text.charAt(start) != '[') return -1;
        int close = text.indexOf(']', start + 1);
        if (close < 0) return -1;
        if (close < start + 2) return -1;
        if (close - start > MAX_TAG_LEN) return -1;
        return close;
    }

    /** 颜色写法：gold / yellow / red / #RRGGBB 等；none/off/空 = 不染色 */
    public static TextColor parseColor(String spec) {
        if (spec == null) return null;
        String s = spec.trim();
        if (s.isEmpty() || "none".equalsIgnoreCase(s) || "off".equalsIgnoreCase(s)) return null;
        if (s.startsWith("#") && s.length() == 7) {
            try {
                return TextColor.color(Integer.parseInt(s.substring(1), 16));
            } catch (Exception ignored) {
                return null;
            }
        }
        NamedTextColor named = NamedTextColor.NAMES.value(s.toLowerCase(Locale.ROOT));
        return named;
    }

    // ---------- 查询 ----------
    /** 在线玩家：[名字, 是否OP, 维度] */
    public List<String[]> players() {
        List<String[]> out = new ArrayList<>();
        try {
            for (Player p : Bukkit.getOnlinePlayers()) {
                String dim = "";
                try {
                    World w = p.getWorld();
                    if (w != null) dim = w.getKey().toString();
                } catch (Exception ignored) {}
                out.add(new String[]{p.getName(), String.valueOf(p.isOp()), dim});
            }
        } catch (Exception ignored) {}
        return out;
    }

    public int playerCount() {
        try { return Bukkit.getOnlinePlayers().size(); } catch (Exception e) { return 0; }
    }
}

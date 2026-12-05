package com.xiaona.folia;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import org.bukkit.Bukkit;
import org.bukkit.scoreboard.DisplaySlot;
import org.bukkit.scoreboard.Objective;
import org.bukkit.scoreboard.Score;
import org.bukkit.scoreboard.Scoreboard;
import org.bukkit.scoreboard.ScoreboardManager;
import io.papermc.paper.scoreboard.numbers.NumberFormat;
import org.bukkit.entity.Player;
import org.bukkit.plugin.Plugin;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 未绑定玩家的侧边栏计分板（指引去 QQ 群绑定）。
 *
 * Paper/Folia 里每个玩家可以拥有独立的 Scoreboard，所以直接给单个玩家换一块新记分板即可，
 * 不需要像 Fabric 版那样手发封包。规则同旧版：**已知未绑定才挂板**，上线时先不挂、等
 * bindcheck 的答复；已绑定的玩家始终不挂。
 */
public class BindBoard {
    private static final String OBJECTIVE = "xiaona_bind";
    private static final int MAX_VERDICTS = 500;

    private final Plugin plugin;
    private final Config.Board cfg;
    private final Map<String, Boolean> verdict = new ConcurrentHashMap<>();
    private volatile String group = "";

    public BindBoard(Plugin plugin, Config.Board cfg) {
        this.plugin = plugin;
        this.cfg = cfg;
    }

    public void checkBound(String player, boolean bound, String group) {
        if (player == null || player.isBlank()) return;
        if (group != null && !group.isBlank()) this.group = group.trim();
        remember(player, bound);
        Player p = Bukkit.getPlayerExact(player);
        if (p == null) return;
        if (bound || !enabled()) hide(p);
        else show(p);
    }

    public void onJoin(Player p) {
        if (p == null || !enabled()) return;
        if (Boolean.FALSE.equals(verdict.get(key(p.getName())))) show(p);
    }

    public void onRespawn(Player p) {
        if (p == null) return;
        if (!enabled()) { hide(p); return; }
        Boolean v = verdict.get(key(p.getName()));
        if (Boolean.FALSE.equals(v)) show(p);
        else hide(p);
    }

    private boolean enabled() {
        return cfg != null && cfg.enabled;
    }

    private void remember(String name, boolean bound) {
        String k = key(name);
        if (!verdict.containsKey(k) && verdict.size() >= MAX_VERDICTS) {
            Iterator<String> it = verdict.keySet().iterator();
            if (it.hasNext()) { it.next(); it.remove(); }
        }
        verdict.put(k, bound);
    }

    private String key(String name) {
        return name == null ? "" : name.toLowerCase(Locale.ROOT);
    }

    private void show(Player p) {
        p.getScheduler().execute(plugin, () -> {
            try {
                ScoreboardManager mgr = Bukkit.getScoreboardManager();
                if (mgr == null) return;
                Scoreboard sb = mgr.getNewScoreboard();
                Objective obj = sb.registerNewObjective(OBJECTIVE, "dummy",
                        Component.text(cfg == null || cfg.title == null ? "小钠 · QQ 绑定" : cfg.title));
                obj.setDisplaySlot(DisplaySlot.SIDEBAR);
                List<Component> lines = lines();
                int n = lines.size();
                for (int i = 0; i < n; i++) {
                    Score sc = obj.getScore("xna_" + i);
                    sc.customName(lines.get(i));
                    sc.numberFormat(NumberFormat.blank());
                    sc.setScore(n - i);
                }
                p.setScoreboard(sb);
            } catch (Exception ignored) {}
        }, null, 0L);
    }

    private void hide(Player p) {
        p.getScheduler().execute(plugin, () -> {
            try {
                ScoreboardManager mgr = Bukkit.getScoreboardManager();
                if (mgr != null) p.setScoreboard(mgr.getMainScoreboard());
            } catch (Exception ignored) {}
        }, null, 0L);
    }

    private List<Component> lines() {
        List<Component> out = new ArrayList<>();
        out.add(Component.text("你还没有绑定游戏ID", NamedTextColor.YELLOW));
        out.add(Component.empty());
        String g = group;
        if (g != null && !g.isEmpty()) {
            out.add(Component.text("QQ群：", NamedTextColor.WHITE).append(Component.text(g, NamedTextColor.AQUA)));
            out.add(Component.text("发送 ", NamedTextColor.WHITE).append(Component.text("#绑定 <游戏ID>", NamedTextColor.GREEN)));
        } else {
            out.add(Component.text("请进 QQ 群发送 #绑定", NamedTextColor.WHITE));
            out.add(Component.text("（群号问服主要）", NamedTextColor.DARK_GRAY));
        }
        out.add(Component.empty());
        out.add(Component.text("绑定后可与群里互通聊天", NamedTextColor.GRAY));
        out.add(Component.text("若状态未刷新，请重新进服", NamedTextColor.DARK_GRAY));
        return out;
    }
}

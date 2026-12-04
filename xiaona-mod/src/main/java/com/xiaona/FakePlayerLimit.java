package com.xiaona;

import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.command.ServerCommandSource;
import net.minecraft.server.network.ServerPlayerEntity;
import net.minecraft.text.Text;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * carpet 假人（{@code /player <名字> spawn}）的数量限制、召唤者前缀与归属保护。
 *
 * <p>规则：
 * <ul>
 *   <li>非 OP 玩家最多同时拥有 {@code carpet.maxFakePlayersPerPlayer} 个假人（默认 5），
 *       OP 和后台不限。</li>
 *   <li>非 OP 召唤时，假人实际名字自动加召唤者前缀：{@code <玩家名>_<请求名>}，
 *       例如 {@code steve_bot}，不同玩家的假人不会同名互踢。</li>
 *   <li>非 OP 不能 leave / kill / 操控别人召唤的假人；OP 和后台可以。</li>
 *   <li>服务端没装 carpet 时整段逻辑不介入。</li>
 * </ul>
 *
 * <p>carpet 不记录"假人是谁召唤的"，这里自己记账：命令放行时把假人名字记到执行者名下，
 * 每次判定前把已经下线的名字剔掉（假人 leave / 被杀 / 掉线都会从玩家列表消失），
 * 所以名额会被自动回收；服务端重启后假人也不会存活，记账从头开始。
 */
public final class FakePlayerLimit {
    private FakePlayerLimit() {}

    private static final int MAX_NAME_LENGTH = 16;

    /** 执行者 UUID → 他召唤的假人名字 */
    private static final Map<UUID, Set<String>> OWNED = new ConcurrentHashMap<>();

    private static Config.Carpet cfg;

    public static void init(Config.Carpet carpet) {
        cfg = carpet;
    }

    /**
     * 命令入口调用：返回 true 表示拦下这条命令（并已给执行者发提示），false 表示放行。
     *
     * @param command 不带前导斜杠的原始命令（兼容带斜杠）
     */
    public static boolean blocked(MinecraftServer server, ServerCommandSource source, String command) {
        Config.Carpet c = cfg;
        if (c == null || server == null || source == null || command == null) return false;
        // 没装 carpet：/player 不存在，这个功能整体禁用
        if (!FabricLoader.getInstance().isModLoaded("carpet")) return false;

        Parsed parsed = parse(command);
        if (parsed == null) return false;

        ServerPlayerEntity player = source.getPlayer();
        if (player == null) return false;                 // 后台/命令方块不限
        boolean op = Compat.isOp(server, player);
        Set<String> owned = OWNED.computeIfAbsent(player.getUuid(), k -> ConcurrentHashMap.newKeySet());
        // 已经下线的假人不再占名额
        owned.removeIf(n -> server.getPlayerManager().getPlayer(n) == null);

        if (parsed.action().equalsIgnoreCase("spawn")) {
            // 前缀开关关闭时按原名记账，否则会把实际不存在的名字算进名额
            String actual = (op || !c.prefixFakePlayerWithOwner)
                    ? parsed.name()
                    : actualSpawnName(player, parsed.name(), false);
            if (actual == null) {
                player.sendMessage(Text.literal("[小钠] 你的名字太长，加召唤者前缀后放不下假人名，"
                        + "请让 OP 帮你召唤，或者换一个短一点的假人名。"));
                return true;
            }
            if (!op && c.limitFakePlayers) {
                int max = Math.max(1, c.maxFakePlayersPerPlayer);
                if (owned.size() >= max && !owned.contains(actual)) {
                    player.sendMessage(Text.literal("[小钠] 非 OP 最多同时召唤 " + max + " 个假人（当前 "
                            + owned.size() + " 个）；先 /player <名字> leave 一个再来。"));
                    BotState.log("[假人限制] " + player.getName().getString() + " 想召唤 " + actual
                            + "，已有 " + owned.size() + " 个，已拦截。");
                    return true;
                }
            }
            // OP 的假人也记账，只是不占非 OP 的上限；这样非 OP 也不能操控 OP 的假人
            owned.add(actual);
            return false;
        }

        // 非 spawn 的 /player 命令：不允许动别人的假人
        if (op) return false;
        if (server.getPlayerManager().getPlayer(parsed.name()) == null) {
            // 假人不在线（可能用了不带前缀的短名，交给 rewrite 处理），让 carpet 自己报错
            return false;
        }
        UUID owner = findOwner(parsed.name());
        if (owner != null && !owner.equals(player.getUuid())) {
            ServerPlayerEntity ownerPlayer = server.getPlayerManager().getPlayer(owner);
            String ownerName = ownerPlayer != null ? ownerPlayer.getName().getString() : "其他玩家";
            player.sendMessage(Text.literal("[小钠] 假人 " + parsed.name() + " 是 " + ownerName
                    + " 召唤的，只有他本人或 OP 能操控/踢掉。"));
            BotState.log("[假人保护] " + player.getName().getString() + " 想操控 " + parsed.name()
                    + "（属于 " + ownerName + "），已拦截。");
            return true;
        }
        return false;
    }

    /**
     * 命令入口调用：需要改写时执行改写后的命令，并返回 true（调用方应取消原命令）。
     *
     * <p>不使用 {@code @ModifyVariable}，而是取消原命令后从同一个 source 重新执行，
     * 这样 1.21.11 的 {@code parseAndExecute} 和旧版 {@code executeWithPrefix} 可以共用一套逻辑。
     */
    public static boolean rewriteAndRun(MinecraftServer server, ServerCommandSource source, String command) {
        String rewritten = rewrite(source, command);
        if (rewritten.equals(command)) return false;
        String toRun = rewritten.startsWith("/") ? rewritten.substring(1) : rewritten;
        try {
            Compat.executeCommand(server, source, toRun);
        } catch (Throwable t) {
            BotState.error("[假人前缀] 执行改写命令失败: " + t.getMessage());
        }
        return true;
    }

    /** 计算改写后的命令；不需要改写时原样返回。 */
    private static String rewrite(ServerCommandSource source, String command) {
        Config.Carpet c = cfg;
        if (c == null || source == null || command == null || !c.prefixFakePlayerWithOwner) return command;
        if (!FabricLoader.getInstance().isModLoaded("carpet")) return command;
        MinecraftServer server = source.getServer();
        ServerPlayerEntity player = source.getPlayer();
        if (server == null || player == null || Compat.isOp(server, player)) return command;

        Parsed parsed = parse(command);
        if (parsed == null) return command;

        if (parsed.action().equalsIgnoreCase("spawn")) {
            String actual = actualSpawnName(player, parsed.name(), false);
            if (actual == null || actual.equals(parsed.name())) return command;
            return command.substring(0, parsed.nameStart()) + actual + command.substring(parsed.nameEnd());
        }

        // 非 spawn：允许用不带前缀的短名操作自己的假人（/player bot leave → /player steve_bot leave）
        if (server.getPlayerManager().getPlayer(parsed.name()) == null) {
            String prefixed = player.getName().getString() + "_" + parsed.name();
            if (server.getPlayerManager().getPlayer(prefixed) != null
                    && player.getUuid().equals(findOwner(prefixed))) {
                return command.substring(0, parsed.nameStart()) + prefixed + command.substring(parsed.nameEnd());
            }
        }
        return command;
    }

    private static UUID findOwner(String name) {
        for (Map.Entry<UUID, Set<String>> e : OWNED.entrySet()) {
            if (e.getValue().contains(name)) return e.getKey();
        }
        return null;
    }

    /**
     * 假人的实际名字：非 OP 加 {@code <玩家名>_} 前缀，并保证不超过 16 个字符。
     * 已经是该前缀开头的名字不重复加。
     */
    private static String actualSpawnName(ServerPlayerEntity player, String requested, boolean op) {
        if (op) return requested; // OP 保持原名，不改写
        String prefix = player.getName().getString() + "_";
        if (requested.startsWith(prefix)) {
            return requested.codePointCount(0, requested.length()) <= MAX_NAME_LENGTH
                    ? requested : truncate(requested, MAX_NAME_LENGTH);
        }
        int room = MAX_NAME_LENGTH - prefix.codePointCount(0, prefix.length());
        if (room <= 0) return null;
        String base = truncate(requested, room);
        return base.isEmpty() ? null : prefix + base;
    }

    private static String truncate(String s, int maxCodePoints) {
        if (s.codePointCount(0, s.length()) <= maxCodePoints) return s;
        return s.substring(0, s.offsetByCodePoints(0, maxCodePoints));
    }

    /** 找到命令里第一个 {@code player <名字> <动作>}（支持 /execute ... run 包装）。 */
    private static Parsed parse(String command) {
        List<Tok> toks = tokens(command);
        if (toks.isEmpty()) return null;
        String first = stripSlash(toks.get(0).text());
        for (int i = 0; i + 2 < toks.size(); i++) {
            String word = toks.get(i).text();
            if (i == 0) word = stripSlash(word);
            if (!word.equalsIgnoreCase("player")) continue;
            if (i != 0) {
                // 只认 /execute ... run player ...，避免 /say player x spawn 之类的误伤
                if (!first.equalsIgnoreCase("execute")) continue;
                if (!toks.get(i - 1).text().equalsIgnoreCase("run")) continue;
            }
            Tok name = toks.get(i + 1);
            return new Parsed(name.text(), toks.get(i + 2).text(), name.start(), name.end());
        }
        return null;
    }

    private static String stripSlash(String s) {
        return s.startsWith("/") ? s.substring(1) : s;
    }

    private static List<Tok> tokens(String s) {
        List<Tok> out = new ArrayList<>();
        int i = 0;
        while (i < s.length()) {
            while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
            if (i >= s.length()) break;
            int start = i;
            while (i < s.length() && !Character.isWhitespace(s.charAt(i))) i++;
            out.add(new Tok(start, i, s.substring(start, i)));
        }
        return out;
    }

    private record Tok(int start, int end, String text) {}

    private record Parsed(String name, String action, int nameStart, int nameEnd) {}
}

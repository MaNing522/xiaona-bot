package com.xiaona.folia;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.PluginCommand;
import org.bukkit.entity.Player;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 小钠桥 Folia/Paper 插件入口。
 *
 * 机器人（Node）仍跑在别处：它主动调用本插件的 HTTP 接口，并挂着 SSE 长连接收游戏事件。
 * 插件只做"MC 服务器侧的桥"，不做端口复用 —— 对外端口的 HTTP 转发由 start.sh 里的 portmux.jar 负责。
 */
public class XiaonaPlugin extends JavaPlugin {
    private Config config;
    private RuntimeToggles toggles;
    private McEvents events;
    private BridgeServer bridge;
    private BindBoard bindBoard;
    private WhitelistGate whitelistGate;
    private PositionHistory positions;
    private LicenseStore licenseStore;
    private MotdListener motd;
    private final Map<UUID, BukkitTask> trackTasks = new ConcurrentHashMap<>();

    @Override
    public void onEnable() {
        BotState.init(getLogger());
        BotState.log("小钠桥插件初始化中 ...");
        try {
            getServer().getMessenger().registerOutgoingPluginChannel(this, "BungeeCord");
        } catch (Throwable ignored) {
            // 其他插件可能已注册同一通道
        }

        Modules mods = new Modules();

        // ---- 基础：配置 / 事件 / 开关。这块起不来后面都没意义 ----
        try {
            config = Config.load(getDataFolder().toPath());
            migrateLegacySecret();
            if (!config.enabled) {
                BotState.log("总开关已关闭（config.json 的 enabled=false），小钠桥插件已跳过启动。");
                return;
            }
            toggles = new RuntimeToggles(config);
            events = new McEvents(this, config.bridge.queueSize);
            events.setTagColor(config.bridge.prefixColor);
        } catch (Throwable t) {
            BotState.error("基础初始化失败（配置/事件/开关）：" + t);
            getLogger().log(java.util.logging.Level.SEVERE, "小钠桥插件初始化失败", t);
            return;
        }
        mods.ok("基础（配置/事件/开关）");

        int zh = ZhText.size();
        BotState.log(zh > 0
                ? "🌏 中文语言表已就绪（" + zh + " 条）：死亡消息与成就播报会以中文推送。"
                : "⚠️ 中文语言表未加载：死亡消息与成就播报将保持英文。");

        // ---- 白名单 ----
        boolean whitelistMode = config.whitelist != null && config.whitelist.enabled;
        if (whitelistMode) {
            mods.run("白名单", () -> {
                whitelistGate = new WhitelistGate(this, config.whitelist);
                whitelistGate.setEvents(events);
            });
        } else {
            mods.skip("白名单", "config.whitelist.enabled=false");
        }

        // ---- 绑定计分板（白名单模式下自动让位）----
        if (whitelistMode) {
            mods.skip("绑定计分板", "白名单模式已接管");
        } else if (config.board == null || !config.board.enabled) {
            mods.skip("绑定计分板", "config.board.enabled=false");
        } else {
            mods.run("绑定计分板", () -> bindBoard = new BindBoard(this, config.board));
        }

        // ---- 位置热力图 ----
        if (config.heatmap != null && config.heatmap.enabled) {
            mods.run("位置热力图", () -> positions = new PositionHistory(this, config.heatmap.saveSec));
        } else {
            mods.skip("位置热力图", "config.heatmap.enabled=false");
        }

        // ---- 卡密：存储始终可用（管理命令要用），外部路由由 config.license.enabled 决定 ----
        mods.run("卡密存储", () -> licenseStore = new LicenseStore(
                getDataFolder().toPath().resolve("data").resolve("licenses.json")));
        if (config.license == null || !config.license.enabled) {
            mods.skip("卡密接口 /app/license/*", "config.license.enabled=false");
        }

        // ---- 进服公告 / 事件监听 / 命令 ----
        mods.run("进服公告", () -> {
            motd = new MotdListener(this);
            getServer().getPluginManager().registerEvents(motd, this);
        });
        mods.run("事件监听", () -> getServer().getPluginManager().registerEvents(new EventListeners(this), this));
        mods.run("命令", this::registerCommands);

        // ---- 外部依赖联动：装了才启用，没装只记跳过 ----
        Plugin plux = getServer().getPluginManager().getPlugin("PluxLogin");
        if (config.plux == null || !config.plux.enabled) {
            mods.skip("PluxLogin 登录联动", "config.plux.enabled=false");
        } else if (plux == null || !plux.isEnabled()) {
            mods.skip("PluxLogin 登录联动", "未安装/未启用 PluxLogin");
        } else {
            mods.run("PluxLogin 登录联动", () -> {
                if (!PluxHook.init()) throw new IllegalStateException("反射初始化失败，详见上方日志");
            });
        }
        reportOptional(mods, "HuskHomes 家", "HuskHomes");
        reportOptional(mods, "Plan 查询", "Plan");
        reportOptional(mods, "Paradigm 封禁", "Paradigm");

        // ---- HTTP 桥（核心出口，起不来要显式记失败）----
        mods.run("HTTP 桥", () -> {
            bridge = new BridgeServer(this, getPluginMeta().getVersion(), config, events, toggles,
                    bindBoard, whitelistGate, positions, licenseStore);
            bridge.start(config.http.host, config.http.port);
            bridge.logCapabilities();
        });

        // ---- 启动后收尾 ----
        if (whitelistGate != null && whitelistGate.enabled()) whitelistGate.onServerStarted();
        if (positions != null) {
            positions.init();
            long sec = Math.max(5, config.heatmap.saveSec);
            Sched.asyncTimer(this, () -> positions.saveNow(), sec * 20, sec * 20);
        }
        maybeAutoImportAuthme();
        // 插件热载/重载时，把已在线的玩家纳入热力图跟踪
        for (Player p : Bukkit.getOnlinePlayers()) onPlayerJoin(p, false);

        BotState.log(mods.report());
        BotState.log("小钠桥插件加载完成。配置目录: " + getDataFolder());
    }

    /** 可选插件联动：装了记为启用，没装记为跳过。 */
    private void reportOptional(Modules mods, String name, String pluginName) {
        Plugin p = getServer().getPluginManager().getPlugin(pluginName);
        if (p != null && p.isEnabled()) mods.ok(name);
        else mods.skip(name, "未安装 " + pluginName);
    }

    /**
     * 首次启动时把 AuthMe 的账号通过 PluxLogin 的 REST API 导入（只成功一次，结果写标记文件）。
     * 失败不写标记，下次启动会重试；删除 plugins/Xiaona/plux-authme-imported.txt 可强制重导。
     */
    private void maybeAutoImportAuthme() {
        if (config == null || config.plux == null || !config.plux.enabled || !config.plux.autoImportAuthme) return;
        Path marker = getDataFolder().toPath().resolve("plux-authme-imported.txt");
        if (Files.exists(marker)) return;
        Sched.asyncLater(this, () -> {
            try {
                String path = authmeDbPath();
                if (path == null) {
                    BotState.log("[PluxLogin] 没找到 AuthMe 数据库（plugins/AuthMe/authme.db），跳过导入。");
                    return;
                }
                String r = PluxHook.importAuthme(this, path, "authme");
                boolean ok = r != null && !r.startsWith("导入失败") && !r.startsWith("预检失败");
                if (ok) Files.writeString(marker, r, StandardCharsets.UTF_8);
                BotState.log("[PluxLogin] AuthMe 导入" + (ok ? "已提交" : "失败") + "：" + r);
            } catch (Throwable e) {
                BotState.log("[PluxLogin] AuthMe 自动导入失败：" + e);
            }
        }, 8 * 20);
    }

    private static String authmeDbPath() {
        String[] candidates = {"plugins/AuthMe/authme.db", "plugins/AuthMe/authme.sqlite", "plugins/AuthMe/authme.db3"};
        for (String c : candidates) {
            if (Files.isRegularFile(Path.of(c))) return c;
        }
        return null;
    }

    /** 首次启动时，如果本插件还没配密钥，尝试复用旧 Fabric 版 config/xiaona/config.json 里的 bridge.secret */
    private void migrateLegacySecret() {
        try {
            if (config == null || config.bridge == null) return;
            if (config.bridge.secret != null && !config.bridge.secret.isBlank()) return;
            Path root = getServer().getWorldContainer().toPath();
            Path legacy = root.resolve("config").resolve("xiaona").resolve("config.json");
            if (!Files.isRegularFile(legacy)) return;
            JsonObject obj = JsonParser.parseString(Files.readString(legacy, StandardCharsets.UTF_8)).getAsJsonObject();
            if (!obj.has("bridge") || !obj.get("bridge").isJsonObject()) return;
            JsonObject b = obj.getAsJsonObject("bridge");
            String s = b.has("secret") && !b.get("secret").isJsonNull() ? b.get("secret").getAsString() : "";
            if (s != null && s.trim().length() >= BridgeAuth.MIN_SECRET_LEN) {
                config.bridge.secret = s.trim();
                config.save(getDataFolder().toPath());
                BotState.log("[配置] 已从旧 Fabric 配置迁移 bridge.secret");
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onDisable() {
        if (positions != null) positions.saveNow();
        if (bridge != null) bridge.stop();
        trackTasks.clear();
    }

    // ---------- 玩家进出 ----------
    public void onPlayerJoin(Player p, boolean announce) {
        if (p == null) return;
        if (bindBoard != null) bindBoard.onJoin(p);
        if (positions != null) track(p);
        if (announce && motd != null) motd.sendJoin(p);
        RuntimeToggles t = toggles;
        if (announce && t != null && t.enabled && t.chatToBridge && events != null) {
            events.join(p.getName(), p.isOp(), realIpOf(p));
        }
    }

    public void onPlayerQuit(Player p, boolean announce) {
        if (p == null) return;
        cancelTrack(p);
        RuntimeToggles t = toggles;
        if (announce && t != null && t.enabled && t.chatToBridge && events != null) {
            events.leave(p.getName(), p.isOp());
        }
    }

    public void onPlayerRespawn(Player p) {
        if (p == null) return;
        if (bindBoard != null) bindBoard.onRespawn(p);
        if (positions != null) {
            cancelTrack(p);
            track(p);
        }
    }

    private void track(Player p) {
        UUID id = p.getUniqueId();
        if (trackTasks.containsKey(id)) return;
        try {
            BukkitTask task = Sched.entityTimer(this, p, () -> {
                try {
                    String dim = p.getWorld().getKey().toString();
                    positions.record(p.getName(), dim, p.getLocation().getX(), p.getLocation().getZ());
                } catch (Exception ignored) {}
            }, 20L, 20L);
            trackTasks.put(id, task);
        } catch (Exception ignored) {}
    }

    private void cancelTrack(Player p) {
        BukkitTask task = trackTasks.remove(p.getUniqueId());
        if (task != null) {
            try { task.cancel(); } catch (Exception ignored) {}
        }
    }

    private static String realIpOf(Player p) {
        try {
            InetSocketAddress addr = p.getAddress();
            if (addr != null && addr.getAddress() != null) return addr.getAddress().getHostAddress();
        } catch (Exception ignored) {}
        return "";
    }

    // ---------- 命令 ----------
    private void registerCommands() {
        PluginCommand xn = getCommand("xn");
        if (xn != null) xn.setExecutor(this::onXn);
        PluginCommand manage = getCommand("xiaona");
        if (manage != null) manage.setExecutor(this::onManage);
        PluginCommand hub = getCommand("hub");
        if (hub != null) hub.setExecutor(this::onHub);
    }

    private boolean onHub(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player p)) {
            sender.sendMessage("该命令仅玩家可用。");
            return true;
        }
        try {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            java.io.DataOutputStream out = new java.io.DataOutputStream(bytes);
            out.writeUTF("Connect");
            out.writeUTF("login");
            p.sendPluginMessage(this, "BungeeCord", bytes.toByteArray());
            p.sendMessage("正在前往登录服...");
        } catch (Throwable t) {
            p.sendMessage("无法连接登录服：" + t.getMessage());
        }
        return true;
    }

    private boolean onXn(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player p)) {
            sender.sendMessage("该命令仅玩家可用。");
            return true;
        }
        RuntimeToggles t = toggles;
        if (t == null || !t.enabled || !t.chatToBridge) {
            p.sendMessage("小钠当前已关闭。");
            return true;
        }
        if (events.streamClients() == 0) {
            p.sendMessage("小钠当前不在线（本机机器人未连接服务器）。");
            return true;
        }
        String text = String.join(" ", args).trim();
        if (text.isEmpty()) {
            p.sendMessage("用法：/xn <内容>");
            return true;
        }
        events.privateMsg(p.getName(), text, p.isOp());
        return true;
    }

    private boolean onManage(CommandSender sender, Command command, String label, String[] args) {
        if (sender instanceof Player p && !p.isOp()) {
            sender.sendMessage("权限不足。");
            return true;
        }
        if (toggles == null) {
            sender.sendMessage("小钠桥未初始化。");
            return true;
        }
        if (args.length == 0) {
            sender.sendMessage(statusLine());
            return true;
        }
        String sub = args[0].toLowerCase();
        if ("list".equals(sub)) {
            sender.sendMessage(toggles.status());
            return true;
        }
        if ("on".equals(sub) || "off".equals(sub)) {
            boolean on = "on".equals(sub);
            toggles.enabled = on;
            sender.sendMessage("✅ 整机已" + (on ? "开启" : "关闭") + "。");
            return true;
        }
        if (("mcto".equals(sub) || "tomc".equals(sub)) && args.length >= 2) {
            boolean on = "on".equalsIgnoreCase(args[1]);
            String r = toggles.toggle(sub, on);
            if (r != null) sender.sendMessage("✅ " + r);
            else sender.sendMessage("未知项：" + sub);
            return true;
        }
        if ("license".equals(sub)) {
            onLicenseCommand(sender, args);
            return true;
        }
        sender.sendMessage("用法：/xiaona [list|on|off|mcto on|off|tomc on|off|license ...]");
        return true;
    }

    /** /xiaona license generate <使用次数> <张数> | revoke <卡密> | list */
    private void onLicenseCommand(CommandSender sender, String[] args) {
        if (licenseStore == null) {
            sender.sendMessage("卡密存储未初始化。");
            return;
        }
        if (args.length < 2) {
            sender.sendMessage("用法：/xiaona license <generate <使用次数> <张数>|revoke <卡密>|list>（次数 -1 = 不限）");
            return;
        }
        String op = args[1].toLowerCase();
        if ("generate".equals(op)) {
            int times = args.length >= 3 ? parseInt(args[2], 1) : 1;
            int count = args.length >= 4 ? parseInt(args[3], 1) : 1;
            List<String> codes = licenseStore.generate(times, count, "");
            sender.sendMessage("✅ 已生成 " + codes.size() + " 个卡密（每张 "
                    + (times < 0 ? "不限次数" : times + " 次使用") + "）：");
            for (String c : codes) sender.sendMessage("  " + c);
            return;
        }
        if ("revoke".equals(op) && args.length >= 3) {
            boolean ok = licenseStore.revoke(args[2]);
            sender.sendMessage(ok ? "✅ 已吊销该卡密，已绑定的设备同时解绑。" : "❌ 没找到这个卡密。");
            return;
        }
        if ("list".equals(op)) {
            int limit = args.length >= 3 ? parseInt(args[2], 200) : 200;
            List<Map<String, Object>> list = licenseStore.list(limit);
            sender.sendMessage("[卡密] 共 " + licenseStore.size() + " 条（正常 "
                    + licenseStore.count(LicenseStore.STATUS_OK) + " / 次数已用完 "
                    + licenseStore.exhaustedCount() + " / 已吊销 "
                    + licenseStore.count(LicenseStore.STATUS_REVOKED) + "）");
            for (Map<String, Object> m : list) {
                String dev = String.valueOf(m.get("devices"));
                Object total = m.get("total");
                Object rem = m.get("remaining");
                String times = (total instanceof Integer t && t < 0)
                        ? "不限次数" : ("剩余 " + rem + "/" + total);
                sender.sendMessage("  " + m.get("id") + " · " + m.get("status") + " · " + times
                        + (dev.isEmpty() ? "" : " · " + dev));
            }
            return;
        }
        sender.sendMessage("用法：/xiaona license <generate <使用次数> <张数>|revoke <卡密>|list>（次数 -1 = 不限）");
    }

    private static int parseInt(String s, int def) {
        try {
            return Integer.parseInt(s == null ? "" : s.trim());
        } catch (Exception e) {
            return def;
        }
    }

    private String statusLine() {
        String net;
        if (bridge != null && bridge.isRunning()) net = "监听 127.0.0.1:" + bridge.boundPort();
        else net = "未启动";
        return "[小钠桥] 整机: " + (toggles.enabled ? "开" : "关")
                + " | " + net
                + " | 在线: " + (events == null ? 0 : events.playerCount())
                + " | 本机连接: " + (events != null && events.streamClients() > 0 ? "已连接" : "未连接")
                + " | 白名单模式: " + (whitelistGate != null && whitelistGate.enabled() ? "开" : "关")
                + " | 私聊命令: /xn";
    }

    // ---------- 供监听器使用 ----------
    public McEvents events() { return events; }
    public RuntimeToggles toggles() { return toggles; }
    public WhitelistGate whitelistGate() { return whitelistGate; }
    public BridgeServer bridge() { return bridge; }
    public PositionHistory positions() { return positions; }
}

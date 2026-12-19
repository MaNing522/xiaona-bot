package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * 插件配置：plugins/xiaona/config.json
 *
 * 只保留"服务器侧桥"需要的项 —— QQ 登录、AI、命令、控制面板全部在机器人本机运行。
 * 字段与 Fabric 版保持一致，方便直接复用旧配置；HTTP 段改为"监听本机端口"，
 * 不再做端口复用（对外端口由 start.sh 里的 portmux.jar 负责）。
 */
public class Config {
    public boolean enabled = true;
    public Bridge bridge = new Bridge();
    public Http http = new Http();
    public Plan plan = new Plan();
    public Board board = new Board();
    public Whitelist whitelist = new Whitelist();
    public Heatmap heatmap = new Heatmap();
    public Plux plux = new Plux();
    public License license = new License();

    /**
     * PluxLogin 登录插件：改密码 / 同步 QQ 绑定由小钠桥直接调用它的内部方法；
     * AuthMe 旧账号在首次启动时通过它的 REST API 导入（需要 api.enabled=true）。
     */
    public static class Plux {
        public boolean enabled = true;
        public String apiUrl = "http://127.0.0.1:8701";
        public String secret = "";              // 与 plugins/PluxLogin/settings.yml 的 api.secret 一致
        public boolean autoImportAuthme = true; // 首次启动自动导入 plugins/AuthMe/authme.db
    }

    /** 位置热力图：记录每个玩家加载过的区块，定期落盘到插件数据目录 */
    public static class Heatmap {
        public boolean enabled = true;
        public int saveSec = 60;   // 落盘间隔（秒），5~3600
    }

    /**
     * 外部 App 的卡密接口（/app/license/*）。与 bridge 分开：不复用 bot 的 HMAC 密钥，
     * 凭据只有卡密本身；appKey 是用来挡裸扫的可选 App 级密钥。
     */
    public static class License {
        public boolean enabled = true;
        public String appKey = "";          // 可选；非空时请求必须带 X-App-Key
        public int ipPerMinute = 20;        // 同一 IP 每分钟请求上限，0 = 不限
        public int codePerMinute = 10;      // 同一卡密每分钟请求上限，0 = 不限
    }

    /** 未绑定玩家的侧边栏计分板（白名单模式下自动停用） */
    public static class Board {
        public boolean enabled = true;
        public String title = "小钠 · QQ 绑定";
    }

    /**
     * 白名单模式：开启后弃用计分板，改用服务器白名单把门。
     * 已在白名单里的玩家照常进；其余玩家由机器人推来的绑定名单决定。
     */
    public static class Whitelist {
        public boolean enabled = false;
        public String group = "714965699";
        public String kickMessage = "你还未绑定游戏ID。\n请加入 QQ 群 {group}，发送 #绑定 <游戏ID>（支持中文名，如 小明）完成绑定后再进服。";
        /** 白名单全量同步时始终保留的名字（不区分大小写），默认保留小钠自己的 MC 账号 */
        public List<String> exempt = new ArrayList<>(List.of("xiaona"));
    }

    /** MC 服务器侧的桥：向机器人推送游戏事件、接收它投递的文本 */
    public static class Bridge {
        public boolean enabled = true;
        public String secret = "";            // 必填，至少 32 字符；为空则桥不启动（fail-closed）
        public List<String> allowFrom = new ArrayList<>(); // 允许来源 IP，空 = 不限制
        public int timestampWindowSec = 300;  // 签名时间戳容差（秒）
        public String chatPrefix = "[MC]";    // 事件里游戏聊天的前缀
        public String privateCommand = "xn";  // 游戏内私聊命令：/xn <内容>
        public String prefixColor = "gold";   // 注入文本开头 [标签] 的颜色
        public int queueSize = 200;           // 事件回放缓冲条数
        public int maxStreamClients = 4;      // 同时允许的 SSE 连接数
        public int rateLimitPerMinute = 120;  // 注入文本每分钟上限，0 = 不限
        public boolean commandsEnabled = true;
        public List<String> allowCommands = new ArrayList<>(List.of(
                "tp", "give", "gamemode", "gm", "time", "weather", "say", "tell", "msg", "w",
                "kill", "clear", "effect", "xp", "experience", "summon", "difficulty",
                "spawnpoint", "setworldspawn", "setblock", "fill", "clone", "day", "night",
                "ban", "pardon", "kick", "whitelist", "banlist", "enchant", "damage", "heal",
                "title", "bossbar", "particle", "playsound", "stopsound", "spectate", "tag",
                "team", "scoreboard", "recipe", "advancement", "place", "random", "seed", "list", "data"));
        public int commandRateLimitPerMinute = 30;
    }

    /** 桥的监听地址：由 portmux 把对外端口的 HTTP 流量转到这个本机端口 */
    public static class Http {
        public String host = "127.0.0.1";
        public int port = 25567;
    }

    /** Plan 玩家分析插件：面板端口不对外开放，由桥在服务器本机去取 */
    public static class Plan {
        public boolean enabled = true;
        public String url = "http://127.0.0.1:8804";
        public String user = "";
        public String password = "";
        public String server = "";
        public int timeoutMs = 8000;
    }

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();

    public static Config load(Path dir) {
        try {
            Path file = dir.resolve("config.json");
            Config cfg;
            if (Files.exists(file)) {
                String raw = new String(Files.readAllBytes(file), StandardCharsets.UTF_8);
                JsonObject obj = JsonParser.parseString(raw).getAsJsonObject();
                cfg = GSON.fromJson(obj, Config.class);
                if (cfg == null) cfg = new Config();
            } else {
                cfg = new Config();
            }
            cfg.normalize();
            cfg.save(dir);
            return cfg;
        } catch (Exception e) {
            throw new RuntimeException("加载配置失败", e);
        }
    }

    public void save(Path dir) {
        try {
            Files.createDirectories(dir);
            normalize();
            Files.write(dir.resolve("config.json"), GSON.toJson(this).getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new RuntimeException("保存配置失败", e);
        }
    }

    private void normalize() {
        if (license == null) license = new License();
        if (license.appKey == null) license.appKey = "";
        license.appKey = license.appKey.trim();
        if (license.ipPerMinute < 0) license.ipPerMinute = 20;
        if (license.codePerMinute < 0) license.codePerMinute = 10;
        if (bridge == null) bridge = new Bridge();
        if (bridge.secret == null) bridge.secret = "";
        bridge.secret = bridge.secret.trim();
        if (bridge.allowFrom == null) bridge.allowFrom = new ArrayList<>();
        if (bridge.chatPrefix == null) bridge.chatPrefix = "[MC]";
        if (bridge.privateCommand == null || bridge.privateCommand.isBlank()) bridge.privateCommand = "xn";
        bridge.privateCommand = bridge.privateCommand.trim().toLowerCase();
        if (bridge.prefixColor == null) bridge.prefixColor = "gold";
        bridge.prefixColor = bridge.prefixColor.trim();
        if (bridge.timestampWindowSec < 30) bridge.timestampWindowSec = 300;
        if (bridge.queueSize < 16) bridge.queueSize = 200;
        if (bridge.maxStreamClients < 1) bridge.maxStreamClients = 4;
        if (bridge.rateLimitPerMinute < 0) bridge.rateLimitPerMinute = 120;
        if (bridge.allowCommands == null) bridge.allowCommands = new ArrayList<>();
        for (int i = 0; i < bridge.allowCommands.size(); i++) {
            String c = bridge.allowCommands.get(i);
            bridge.allowCommands.set(i, c == null ? "" : c.trim().toLowerCase());
        }
        bridge.allowCommands.removeIf(String::isBlank);
        if (!bridge.allowCommands.contains("*") && !bridge.allowCommands.contains("data")) {
            bridge.allowCommands.add("data");
        }
        if (bridge.commandRateLimitPerMinute < 0) bridge.commandRateLimitPerMinute = 30;

        if (http == null) http = new Http();
        if (http.host == null || http.host.isBlank()) http.host = "127.0.0.1";
        http.host = http.host.trim();
        if (http.port <= 0 || http.port > 65535) http.port = 25567;

        if (plan == null) plan = new Plan();
        if (plan.url == null || plan.url.isBlank()) plan.url = "http://127.0.0.1:8804";
        plan.url = plan.url.trim().replaceAll("/+$", "");
        if (plan.user == null) plan.user = "";
        plan.user = plan.user.trim();
        if (plan.password == null) plan.password = "";
        if (plan.server == null) plan.server = "";
        plan.server = plan.server.trim();
        if (plan.timeoutMs < 1000) plan.timeoutMs = 8000;

        if (board == null) board = new Board();
        if (board.title == null || board.title.isBlank()) board.title = "小钠 · QQ 绑定";
        board.title = board.title.trim();

        if (whitelist == null) whitelist = new Whitelist();
        if (whitelist.group == null) whitelist.group = "";
        whitelist.group = whitelist.group.trim();
        if (whitelist.kickMessage == null || whitelist.kickMessage.isBlank()) {
            whitelist.kickMessage = "你还未绑定游戏ID。\n请加入 QQ 群 {group}，发送 #绑定 <游戏ID>（支持中文名，如 小明）完成绑定后再进服。";
        }
        if (whitelist.exempt == null) whitelist.exempt = new ArrayList<>();
        whitelist.exempt.removeIf(s -> s == null || s.isBlank());
        whitelist.exempt.replaceAll(s -> s.trim().toLowerCase(java.util.Locale.ROOT));
        if (!whitelist.exempt.contains("xiaona")) whitelist.exempt.add("xiaona");

        if (heatmap == null) heatmap = new Heatmap();
        heatmap.saveSec = Math.min(3600, Math.max(5, heatmap.saveSec));

        if (plux == null) plux = new Plux();
        if (plux.apiUrl == null || plux.apiUrl.isBlank()) plux.apiUrl = "http://127.0.0.1:8701";
        plux.apiUrl = plux.apiUrl.trim().replaceAll("/+$", "");
        if (plux.secret == null) plux.secret = "";
        plux.secret = plux.secret.trim();
    }
}

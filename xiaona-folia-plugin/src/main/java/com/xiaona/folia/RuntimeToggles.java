package com.xiaona.folia;

/** 运行时功能开关（游戏内 /xiaona 命令，无需重启） */
public class RuntimeToggles {
    /** 整机开关：false 时不推送事件、也不接受注入 */
    public volatile boolean enabled = true;
    /** 游戏聊天/进出服 → 机器人 */
    public volatile boolean chatToBridge = true;
    /** 机器人 → 游戏（注入文本） */
    public volatile boolean bridgeToChat = true;

    public RuntimeToggles(Config cfg) {
        if (cfg != null && cfg.bridge != null) {
            this.enabled = cfg.bridge.enabled;
        }
    }

    public String status() {
        return "🔘 桥开关状态：\n"
                + " 整机: " + on(enabled) + "  (mod)\n"
                + " 游戏→机器人: " + on(chatToBridge) + "  (mcto)\n"
                + " 机器人→游戏: " + on(bridgeToChat) + "  (tomc)\n"
                + "使用：/xiaona on|off  ·  /xiaona <项> on|off  ·  /xiaona list";
    }

    private static String on(boolean v) { return v ? "✅开" : "⛔关"; }

    public Boolean get(String what) {
        switch (what == null ? "" : what.toLowerCase()) {
            case "": case "mod": case "整机": case "all":
                return this.enabled;
            case "mcto": case "游戏转发": case "toserver":
                return this.chatToBridge;
            case "tomc": case "本机转发": case "togame":
                return this.bridgeToChat;
            default:
                return null;
        }
    }

    public String toggle(String what, boolean on) {
        switch (what == null ? "" : what.toLowerCase()) {
            case "": case "mod": case "整机": case "all":
                this.enabled = on;
                return "整机已" + (on ? "开启" : "关闭");
            case "mcto": case "游戏转发": case "toserver":
                this.chatToBridge = on;
                return "游戏→机器人 已" + (on ? "开启" : "关闭");
            case "tomc": case "本机转发": case "togame":
                this.bridgeToChat = on;
                return "机器人→游戏 已" + (on ? "开启" : "关闭");
            default:
                return null;
        }
    }
}

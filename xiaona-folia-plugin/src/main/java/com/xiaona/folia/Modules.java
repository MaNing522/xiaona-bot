package com.xiaona.folia;

import java.util.ArrayList;
import java.util.List;

/**
 * 模块装配登记表。
 *
 * <p>插件的每个子功能（白名单、计分板、热力图、卡密、PluxLogin 登录联动、HTTP 桥…）
 * 都当成独立模块启动：缺依赖插件或配置没开就记为「跳过」，启动出错只影响自己并记为「失败」，
 * 启动结束后统一打印一张模块状态表，方便现场判断到底哪块没起来。
 */
public final class Modules {
    private final List<String> started = new ArrayList<>();
    private final List<String> skipped = new ArrayList<>();
    private final List<String> failed = new ArrayList<>();

    /** 启动一个模块；异常被吞掉并记录，不影响其它模块。 */
    public void run(String name, Runnable action) {
        try {
            action.run();
            started.add(name);
        } catch (Throwable t) {
            failed.add(name + "（" + t + "）");
            BotState.error("模块「" + name + "」启动失败：" + t);
        }
    }

    public void ok(String name) {
        started.add(name);
    }

    public void skip(String name, String reason) {
        skipped.add(name + "（" + reason + "）");
    }

    public String report() {
        StringBuilder sb = new StringBuilder();
        sb.append("===== 小钠模块状态 =====");
        sb.append("\n启用 ").append(started.size()).append(" 项：")
                .append(started.isEmpty() ? "无" : String.join("、", started));
        if (!skipped.isEmpty()) {
            sb.append("\n跳过 ").append(skipped.size()).append(" 项：")
                    .append(String.join("、", skipped));
        }
        if (!failed.isEmpty()) {
            sb.append("\n失败 ").append(failed.size()).append(" 项：")
                    .append(String.join("、", failed));
        }
        return sb.toString();
    }
}

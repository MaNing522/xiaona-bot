package com.xiaona.folia;

import com.google.gson.Gson;
import com.google.gson.reflect.TypeToken;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.TextComponent;
import net.kyori.adventure.text.TranslatableComponent;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * 死亡消息 / 成就播报的中文化（只作用于推给 QQ 的文本）。
 *
 * Paper 服务端只会按英文渲染可翻译组件（中文由各玩家客户端按自己的语言显示，服务端拿不到），
 * 所以这里自带一份从官方 1.21.11 zh_cn.json 抽出的中文语言表
 * （资源 assets/xiaona/lang/zh_cn.json：death / entity / item / advancements / chat.type.advancement），
 * 按 Adventure 组件结构递归渲染；查不到的中文键退回 Paper 的默认序列化。
 */
public final class ZhText {
    private static final String RES_PATH = "/assets/xiaona/lang/zh_cn.json";
    private static final PlainTextComponentSerializer PLAIN = PlainTextComponentSerializer.plainText();

    private static volatile Map<String, String> table = null;
    private static volatile boolean loaded = false;

    private ZhText() {}

    /** 语言表条数；0 = 没加载成功（死亡/成就将保持英文） */
    public static int size() {
        load();
        Map<String, String> t = table;
        return t == null ? 0 : t.size();
    }

    private static void load() {
        if (loaded) return;
        synchronized (ZhText.class) {
            if (loaded) return;
            Map<String, String> map = null;
            try (InputStream in = ZhText.class.getResourceAsStream(RES_PATH)) {
                if (in == null) {
                    BotState.error("[中文] 未找到语言表 " + RES_PATH + "，死亡/成就将保持英文。");
                } else {
                    String json = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                    map = new Gson().fromJson(json, new TypeToken<Map<String, String>>() {}.getType());
                    if (map == null || map.isEmpty()) map = null;
                }
            } catch (Exception e) {
                BotState.error("[中文] 语言表解析失败：" + e.getMessage());
            }
            table = map;
            loaded = true;
        }
    }

    /** 渲染成中文；任何异常都退回默认序列化，绝不让转发本身失败 */
    public static String render(Component component) {
        if (component == null) return "";
        load();
        try {
            return renderComponent(component);
        } catch (Exception e) {
            try {
                return PLAIN.serialize(component);
            } catch (Exception e2) {
                return "";
            }
        }
    }

    private static String renderComponent(Component c) {
        StringBuilder sb = new StringBuilder();
        renderInto(c, sb);
        return sb.toString();
    }

    private static void renderInto(Component c, StringBuilder sb) {
        if (c instanceof TextComponent tc) {
            sb.append(tc.content());
        } else if (c instanceof TranslatableComponent tc) {
            String pattern = table == null ? null : table.get(tc.key());
            if (pattern == null) {
                // 没有中文（模组自定义消息等）：整段交给默认序列化（含它的 children）
                sb.append(PLAIN.serialize(tc));
                return;
            }
            List<Component> args = tc.args();
            if (args.isEmpty()) {
                sb.append(pattern);
            } else {
                Object[] rendered = new Object[args.size()];
                for (int i = 0; i < args.size(); i++) rendered[i] = renderComponent(args.get(i));
                sb.append(substitute(pattern, rendered));
            }
        } else {
            // selector / score / keybind 等：默认序列化（含 children）
            sb.append(PLAIN.serialize(c));
            return;
        }
        for (Component child : c.children()) renderInto(child, sb);
    }

    /**
     * 占位符替换，同时支持顺序 {@code %s} 与带序号 {@code %1$s} 两种写法，
     * 并处理 {@code %%}。不认识的形式原样保留，不做抛异常的强解析。
     */
    static String substitute(String pattern, Object[] args) {
        StringBuilder out = new StringBuilder(pattern.length() + 16);
        int auto = 0;
        for (int i = 0; i < pattern.length(); i++) {
            char c = pattern.charAt(i);
            if (c != '%' || i + 1 >= pattern.length()) {
                out.append(c);
                continue;
            }
            int j = i + 1;
            int num = 0;
            boolean hasNum = false;
            while (j < pattern.length() && Character.isDigit(pattern.charAt(j))) {
                num = num * 10 + (pattern.charAt(j) - '0');
                hasNum = true;
                j++;
            }
            if (hasNum && j < pattern.length() && pattern.charAt(j) == '$') j++;
            if (j < pattern.length() && pattern.charAt(j) == 's') {
                int idx = hasNum ? num - 1 : auto++;
                out.append(idx >= 0 && idx < args.length ? String.valueOf(args[idx]) : "");
                i = j;
                continue;
            }
            if (j < pattern.length() && pattern.charAt(j) == '%') {
                out.append('%');
                i = j;
                continue;
            }
            out.append(c);
        }
        return out.toString();
    }
}

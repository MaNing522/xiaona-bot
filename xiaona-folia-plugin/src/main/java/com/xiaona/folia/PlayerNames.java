package com.xiaona.folia;

/**
 * 玩家名规则（支持中文游戏ID）：1~16 个码点，只允许 Unicode 字母、数字、下划线。
 * 与 Fabric 版一致，供封禁 / Plan 查询等按名字收参的接口复用。
 */
public final class PlayerNames {
    private PlayerNames() {}

    public static boolean valid(String name) {
        if (name == null || name.isEmpty()) return false;
        if (name.codePointCount(0, name.length()) > 16) return false;
        for (int i = 0; i < name.length(); ) {
            int cp = name.codePointAt(i);
            if (cp != '_' && !Character.isLetterOrDigit(cp)) return false;
            i += Character.charCount(cp);
        }
        return true;
    }
}

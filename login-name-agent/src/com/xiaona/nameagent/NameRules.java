package com.xiaona.nameagent;

import java.util.regex.Pattern;

/**
 * 用户名规则：1~16 个 Unicode 字母 / 数字 / 下划线（一个汉字算一个字符）。
 * 与主服 xiaona-mod 的 PlayerNames 规则保持一致。
 */
public final class NameRules {
    private static final Pattern VALID = Pattern.compile("^[\\p{L}\\p{N}_]{1,16}$");

    private NameRules() {}

    public static boolean isValid(String name) {
        return name != null && VALID.matcher(name).matches();
    }
}

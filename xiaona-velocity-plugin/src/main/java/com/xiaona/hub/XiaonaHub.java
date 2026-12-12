package com.xiaona.hub;

import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.player.KickedFromServerEvent;
import com.velocitypowered.api.plugin.Plugin;
import com.velocitypowered.api.proxy.ProxyServer;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;

/**
 * 玩家被主服踢出（重启、崩服、意外断开）时，自动把他们送回登录服，
 * 而不是直接掉到「已断开连接」的标题界面。
 *
 * 只处理「已经连上某个后端后被踢」的情况：
 *   - 连服途中被踢（kickedDuringServerConnect）不重定向，避免绕圈；
 *   - 从登录服被踢不重定向，否则会原地打转。
 */
@Plugin(id = "xiaona-hub", name = "XiaonaHub", version = "1.0.0",
        description = "掉线/踢出时把玩家送回登录服", authors = {"xiaona"})
public final class XiaonaHub {
    private static final String LOGIN_SERVER = "login";

    private final ProxyServer proxy;

    public XiaonaHub(ProxyServer proxy) {
        this.proxy = proxy;
    }

    @Subscribe
    public void onKicked(KickedFromServerEvent event) {
        if (event.kickedDuringServerConnect() || event.kickedDuringLogin()) return;

        String from = event.getServer().getServerInfo().getName();
        if (LOGIN_SERVER.equalsIgnoreCase(from)) return;

        proxy.getServer(LOGIN_SERVER).ifPresent((login) -> event.setResult(
                KickedFromServerEvent.RedirectPlayer.create(
                        login,
                        Component.text("已与主服断开，正在把你送回登录服…", NamedTextColor.YELLOW))));
    }
}

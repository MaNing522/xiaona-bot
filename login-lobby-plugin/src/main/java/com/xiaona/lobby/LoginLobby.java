/*
 * Decompiled with CFR 0.152.
 * 
 * Could not load the following classes:
 *  net.kyori.adventure.text.Component
 *  net.kyori.adventure.text.format.NamedTextColor
 *  net.kyori.adventure.text.format.TextColor
 *  net.kyori.adventure.title.Title
 *  org.bukkit.Bukkit
 *  org.bukkit.Difficulty
 *  org.bukkit.GameMode
 *  org.bukkit.GameRule
 *  org.bukkit.Location
 *  org.bukkit.Material
 *  org.bukkit.World
 *  org.bukkit.WorldBorder
 *  org.bukkit.entity.HumanEntity
 *  org.bukkit.entity.Player
 *  org.bukkit.event.EventHandler
 *  org.bukkit.event.Listener
 *  org.bukkit.event.block.Action
 *  org.bukkit.event.inventory.InventoryClickEvent
 *  org.bukkit.event.inventory.InventoryDragEvent
 *  org.bukkit.event.player.PlayerDropItemEvent
 *  org.bukkit.event.player.PlayerInteractEvent
 *  org.bukkit.event.player.PlayerJoinEvent
 *  org.bukkit.event.player.PlayerQuitEvent
 *  org.bukkit.event.player.PlayerRespawnEvent
 *  org.bukkit.event.player.PlayerSwapHandItemsEvent
 *  org.bukkit.inventory.EquipmentSlot
 *  org.bukkit.inventory.ItemStack
 *  org.bukkit.inventory.meta.ItemMeta
 *  org.bukkit.inventory.meta.MapMeta
 *  org.bukkit.map.MapCanvas
 *  org.bukkit.map.MapPalette
 *  org.bukkit.map.MapRenderer
 *  org.bukkit.map.MapView
 *  org.bukkit.plugin.Plugin
 *  org.bukkit.plugin.java.JavaPlugin
 */
package com.xiaona.lobby;

import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileWriter;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.OpenOption;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import javax.imageio.ImageIO;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextColor;
import net.kyori.adventure.title.Title;
import org.bukkit.Bukkit;
import org.bukkit.Difficulty;
import org.bukkit.GameMode;
import org.bukkit.GameRule;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.WorldBorder;
import org.bukkit.entity.HumanEntity;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.block.Action;
import org.bukkit.event.inventory.InventoryClickEvent;
import org.bukkit.event.inventory.InventoryDragEvent;
import org.bukkit.event.player.PlayerDropItemEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.event.player.PlayerSwapHandItemsEvent;
import org.bukkit.inventory.EquipmentSlot;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.ItemMeta;
import org.bukkit.inventory.meta.MapMeta;
import org.bukkit.map.MapCanvas;
import org.bukkit.map.MapPalette;
import org.bukkit.map.MapRenderer;
import org.bukkit.map.MapView;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

public final class LoginLobby
extends JavaPlugin
implements Listener {
    private static final long IP_TRUST_MS = 604800000L;
    private final Set<UUID> ready = new HashSet<UUID>();
    private final Set<UUID> sending = new HashSet<UUID>();
    private final Map<String, Long> trustedIps = new ConcurrentHashMap<String, Long>();
    private File ipTrustFile;
    private World world;
    private byte[] donatePixels;

    public void onEnable() {
        this.world = (World)Bukkit.getWorlds().get(0);
        this.world.setSpawnLocation(0, 101, 0);
        this.world.setDifficulty(Difficulty.PEACEFUL);
        this.world.setGameRule(GameRule.DO_DAYLIGHT_CYCLE, false);
        this.world.setGameRule(GameRule.DO_WEATHER_CYCLE, false);
        this.world.setGameRule(GameRule.DO_MOB_SPAWNING, false);
        this.world.setGameRule(GameRule.KEEP_INVENTORY, true);
        this.world.setTime(6000L);
        this.world.setStorm(false);
        WorldBorder border = this.world.getWorldBorder();
        border.setCenter(0.0, 0.0);
        border.setSize(128.0);
        border.setDamageAmount(0.0);
        border.setWarningDistance(0);
        this.buildPlatform();
        this.donatePixels = this.loadDonateImage();
        this.loadIpTrust();
        this.getServer().getMessenger().registerOutgoingPluginChannel((Plugin)this, "BungeeCord");
        Bukkit.getPluginManager().registerEvents((Listener)this, (Plugin)this);
        Bukkit.getScheduler().runTaskTimer((Plugin)this, this::tick, 20L, 10L);
        Bukkit.getScheduler().runTaskLater((Plugin)this, this::importAuthMe, 200L);
    }

    private void buildPlatform() {
        for (int x = -2; x <= 2; ++x) {
            for (int z = -2; z <= 2; ++z) {
                this.world.getBlockAt(x, 100, z).setType(Material.BARRIER, false);
            }
        }
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent e) {
        this.enterLimbo(e.getPlayer());
        e.getPlayer().sendTitle("\u00a7b\u8bf7\u5148\u767b\u5f55", "\u00a77/login \u6216 /register", 10, 80, 20);
        Bukkit.getScheduler().runTaskLater((Plugin)this, () -> this.tryIpAutoLogin(e.getPlayer()), 20L);
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent e) {
        this.ready.remove(e.getPlayer().getUniqueId());
        this.sending.remove(e.getPlayer().getUniqueId());
    }

    @EventHandler
    public void onRespawn(PlayerRespawnEvent e) {
        this.enterLimbo(e.getPlayer());
    }

    private void enterLimbo(Player p) {
        if (p.getGameMode() != GameMode.SURVIVAL) {
            p.setGameMode(GameMode.SURVIVAL);
        }
        p.setAllowFlight(false);
        p.setFlying(false);
        p.setInvulnerable(true);
        p.setCollidable(false);
        p.setFallDistance(0.0f);
        p.setFireTicks(0);
        p.setFoodLevel(20);
        p.setSaturation(20.0f);
        p.teleport(this.spawn());
        this.giveItems(p);
        this.isolate(p);
    }

    private Location spawn() {
        return new Location(this.world, 0.5, 101.0, 0.5, 0.0f, 0.0f);
    }

    private void isolate(Player p) {
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other.equals((Object)p)) continue;
            p.hidePlayer((Plugin)this, other);
            other.hidePlayer((Plugin)this, p);
        }
    }

    private void giveItems(Player p) {
        p.getInventory().clear();
        p.getInventory().setArmorContents(new ItemStack[4]);
        p.getInventory().setItemInOffHand(null);
        ItemStack star = new ItemStack(Material.NETHER_STAR);
        ItemMeta starMeta = star.getItemMeta();
        starMeta.displayName((Component)Component.text((String)"\u70b9\u51fb\u8fdb\u5165\u6e38\u620f", (TextColor)NamedTextColor.AQUA));
        starMeta.lore(List.of(Component.text((String)"\u53f3\u952e\u6216\u70b9\u51fb\u672c\u7269\u54c1\u8fdb\u5165\u4e3b\u670d", (TextColor)NamedTextColor.GRAY)));
        star.setItemMeta(starMeta);
        p.getInventory().setItem(2, star);
        ItemStack map = this.createDonateMap();
        p.getInventory().setItem(6, map);
        p.getInventory().setHeldItemSlot(0);
    }

    private ItemStack createDonateMap() {
        MapView view = Bukkit.createMap((World)this.world);
        for (MapRenderer renderer : new ArrayList<MapRenderer>(view.getRenderers())) {
            view.removeRenderer(renderer);
        }
        view.addRenderer((MapRenderer)new ImageRenderer(this.donatePixels));
        ItemStack item = new ItemStack(Material.FILLED_MAP);
        MapMeta meta = (MapMeta)item.getItemMeta();
        meta.setMapView(view);
        meta.displayName((Component)Component.text((String)"\u8d5e\u8d4f\u7801", (TextColor)NamedTextColor.GOLD));
        meta.lore(List.of(Component.text((String)"\u611f\u8c22\u6295\u5582", (TextColor)NamedTextColor.GRAY)));
        item.setItemMeta((ItemMeta)meta);
        return item;
    }

    private void tick() {
        for (Player p : this.world.getPlayers()) {
            this.keepStill(p);
            if (!this.isLoggedIn(p)) {
                this.ready.remove(p.getUniqueId());
                continue;
            }
            if (this.ready.add(p.getUniqueId())) {
                this.rememberIp(p);
                p.showTitle(Title.title((Component)Component.text((String)"\u767b\u5f55\u6210\u529f", (TextColor)NamedTextColor.GREEN), (Component)Component.text((String)"\u70b9\u51fb\u4e0b\u754c\u4e4b\u661f\u8fdb\u5165\u4e3b\u670d", (TextColor)NamedTextColor.GRAY)));
            }
            p.sendActionBar((Component)Component.text((String)"\u70b9\u51fb\u5feb\u6377\u680f\u7b2c 3 \u683c\u7684\u4e0b\u754c\u4e4b\u661f\u8fdb\u5165\u4e3b\u670d", (TextColor)NamedTextColor.AQUA));
        }
    }

    private void keepStill(Player p) {
        if (!p.getWorld().equals((Object)this.world)) {
            return;
        }
        p.setFallDistance(0.0f);
        p.setFireTicks(0);
        if (p.getLocation().distanceSquared(this.spawn()) > 0.25 || p.getLocation().getBlockY() < 100 || p.getLocation().getBlockY() > 110) {
            p.teleport(this.spawn());
        }
    }

    private boolean isLoggedIn(Player p) {
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) {
                return false;
            }
            Object session = this.sessionOf(plux, p);
            if (session == null) {
                return false;
            }
            return Boolean.TRUE.equals(session.getClass().getMethod("isLoggedIn", new Class[0]).invoke(session, new Object[0]));
        }
        catch (Throwable t) {
            return false;
        }
    }

    private Object sessionOf(Plugin plux, Player p) throws Exception {
        return plux.getClass().getMethod("getPlayerSession", UUID.class).invoke((Object)plux, p.getUniqueId());
    }

    private void tryIpAutoLogin(Player p) {
        if (!p.isOnline() || !p.getWorld().equals((Object)this.world) || this.isLoggedIn(p)) {
            return;
        }
        String ip = this.realIp(p);
        if (ip == null || !this.isIpTrusted(p, ip)) {
            return;
        }
        Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
        if (plux == null || !plux.isEnabled()) {
            return;
        }
        try {
            Object session = this.sessionOf(plux, p);
            if (session == null) {
                if (p.getTicksLived() < 120) {
                    Bukkit.getScheduler().runTaskLater((Plugin)this, () -> this.tryIpAutoLogin(p), 20L);
                }
                return;
            }
            Object database = plux.getClass().getMethod("getDatabaseManager", new Class[0]).invoke((Object)plux, new Object[0]);
            Object registered = database.getClass().getMethod("isPlayerRegistered", UUID.class).invoke(database, p.getUniqueId());
            if (!Boolean.TRUE.equals(registered)) {
                return;
            }
            Object auth = plux.getClass().getMethod("getAuthenticationService", new Class[0]).invoke((Object)plux, new Object[0]);
            auth.getClass().getMethod("completeAuthentication", Player.class, session.getClass()).invoke(auth, p, session);
            this.rememberIp(p);
            p.sendMessage((Component)Component.text((String)"\u540c IP \u4e00\u5468\u5185\u514d\u767b\u5f55\uff0c\u5df2\u81ea\u52a8\u767b\u5f55", (TextColor)NamedTextColor.GREEN));
        }
        catch (Throwable t) {
            this.getLogger().warning("IP \u81ea\u52a8\u767b\u5f55\u5931\u8d25 " + p.getName() + "\uff1a" + t.getMessage());
        }
    }

    private boolean isIpTrusted(Player p, String ip) {
        String key = LoginLobby.trustKey(p, ip);
        Long last = this.trustedIps.get(key);
        if (last == null) {
            return false;
        }
        if (System.currentTimeMillis() - last > 604800000L) {
            this.trustedIps.remove(key);
            this.saveIpTrust();
            return false;
        }
        return true;
    }

    private static String trustKey(Player p, String ip) {
        return ip + "|" + String.valueOf(p.getUniqueId());
    }

    private String realIp(Player p) {
        try {
            InetSocketAddress address = p.getAddress();
            if (address == null || address.getAddress() == null) {
                return null;
            }
            String ip = address.getAddress().getHostAddress();
            if (ip.startsWith("127.") || ip.equals("0:0:0:0:0:0:0:1")) {
                return null;
            }
            return ip;
        }
        catch (Throwable ignored) {
            return null;
        }
    }

    private void rememberIp(Player p) {
        String ip = this.realIp(p);
        if (ip == null) {
            return;
        }
        this.trustedIps.put(LoginLobby.trustKey(p, ip), System.currentTimeMillis());
        this.saveIpTrust();
    }

    private void loadIpTrust() {
        this.ipTrustFile = new File(this.getDataFolder(), "ip-trust.txt");
        if (!this.ipTrustFile.isFile()) {
            return;
        }
        try {
            for (String line : Files.readAllLines(this.ipTrustFile.toPath(), StandardCharsets.UTF_8)) {
                int split = line.indexOf(32);
                if (split <= 0) continue;
                long ts = Long.parseLong(line.substring(0, split));
                String ip = line.substring(split + 1).trim();
                if (ip.isEmpty() || System.currentTimeMillis() - ts > 604800000L) continue;
                this.trustedIps.put(ip, ts);
            }
        }
        catch (Throwable t) {
            this.getLogger().warning("IP \u514d\u767b\u5f55\u8bb0\u5f55\u52a0\u8f7d\u5931\u8d25\uff1a" + t.getMessage());
        }
    }

    private void saveIpTrust() {
        if (this.ipTrustFile == null) {
            this.ipTrustFile = new File(this.getDataFolder(), "ip-trust.txt");
        }
        try {
            this.getDataFolder().mkdirs();
            StringBuilder text = new StringBuilder();
            for (Map.Entry<String, Long> entry : this.trustedIps.entrySet()) {
                text.append(entry.getValue()).append(' ').append(entry.getKey()).append('\n');
            }
            File temp = new File(this.ipTrustFile.getParentFile(), this.ipTrustFile.getName() + ".tmp");
            Files.writeString(temp.toPath(), (CharSequence)text.toString(), StandardCharsets.UTF_8, new OpenOption[0]);
            Files.move(temp.toPath(), this.ipTrustFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
        catch (Throwable t) {
            this.getLogger().warning("IP \u514d\u767b\u5f55\u8bb0\u5f55\u4fdd\u5b58\u5931\u8d25\uff1a" + t.getMessage());
        }
    }

    /** 主服正在重启/关闭时由主服侧写的标记文件（与本登录服同一台机器，位于登录服目录的上一级） */
    private boolean isMainClosed() {
        try {
            File root = new File(System.getProperty("user.dir", ".")).getParentFile();
            return root != null && new File(root, "main-restarting.flag").isFile();
        } catch (Throwable t) {
            return false;
        }
    }

    private void enterGame(Player p) {
        if (!this.isLoggedIn(p)) {
            p.sendMessage((Component)Component.text((String)"\u8bf7\u5148\u767b\u5f55\uff1a/login \u6216 /register", (TextColor)NamedTextColor.RED));
            return;
        }
        if (this.isMainClosed()) {
            p.sendMessage((Component)Component.text((String)"\u670d\u52a1\u5668\u5df2\u5173\u95ed\uff0c\u8bf7\u7a0d\u540e\u3002\u5982\u679c\u957f\u65f6\u95f4\u65e0\u54cd\u5e94\u8bf7\u8054\u7cfb\u7ba1\u7406\u5458", (TextColor)NamedTextColor.RED));
            return;
        }
        if (!this.sending.add(p.getUniqueId())) {
            return;
        }
        Bukkit.getScheduler().runTaskLater((Plugin)this, () -> this.sending.remove(p.getUniqueId()), 100L);
        this.sendToMain(p);
    }

    private boolean isStar(ItemStack item) {
        return item != null && item.getType() == Material.NETHER_STAR;
    }

    @EventHandler
    public void onInteract(PlayerInteractEvent e) {
        Player p = e.getPlayer();
        if (!p.getWorld().equals((Object)this.world)) {
            return;
        }
        if (e.getHand() != EquipmentSlot.HAND) {
            return;
        }
        if (this.isStar(e.getItem())) {
            e.setCancelled(true);
            if (e.getAction() == Action.RIGHT_CLICK_AIR || e.getAction() == Action.RIGHT_CLICK_BLOCK) {
                this.enterGame(p);
            }
        }
    }

    @EventHandler
    public void onInventoryClick(InventoryClickEvent e) {
        Player p;
        HumanEntity humanEntity = e.getWhoClicked();
        if (!(humanEntity instanceof Player) || !(p = (Player)humanEntity).getWorld().equals((Object)this.world)) {
            return;
        }
        ItemStack current = e.getCurrentItem();
        e.setCancelled(true);
        if (this.isStar(current)) {
            this.enterGame(p);
        }
    }

    @EventHandler
    public void onInventoryDrag(InventoryDragEvent e) {
        Player p;
        HumanEntity humanEntity = e.getWhoClicked();
        if (humanEntity instanceof Player && (p = (Player)humanEntity).getWorld().equals((Object)this.world)) {
            e.setCancelled(true);
        }
    }

    @EventHandler
    public void onDrop(PlayerDropItemEvent e) {
        if (e.getPlayer().getWorld().equals((Object)this.world)) {
            e.setCancelled(true);
        }
    }

    @EventHandler
    public void onSwap(PlayerSwapHandItemsEvent e) {
        if (e.getPlayer().getWorld().equals((Object)this.world)) {
            e.setCancelled(true);
        }
    }

    private void sendToMain(Player p) {
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream out = new DataOutputStream(bytes);
            out.writeUTF("Connect");
            out.writeUTF("main");
            p.sendPluginMessage((Plugin)this, "BungeeCord", bytes.toByteArray());
            this.getLogger().info("\u9001 " + p.getName() + " \u53bb\u4e3b\u670d");
        }
        catch (Throwable t) {
            this.getLogger().warning("\u9001 " + p.getName() + " \u5931\u8d25\uff1a" + t.getMessage());
        }
    }

    /*
     * Enabled aggressive block sorting
     * Enabled unnecessary exception pruning
     * Enabled aggressive exception aggregation
     */
    private byte[] loadDonateImage() {
        byte[] pixels = new byte[16384];
        try (InputStream in = this.getResource("donate.png");){
            if (in == null) {
                byte[] byArray = pixels;
                return byArray;
            }
            BufferedImage source = ImageIO.read(in);
            if (source == null) {
                byte[] byArray = pixels;
                return byArray;
            }
            BufferedImage scaled = new BufferedImage(128, 128, 1);
            Graphics2D g = scaled.createGraphics();
            g.setColor(Color.WHITE);
            g.fillRect(0, 0, 128, 128);
            g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
            g.drawImage(source, 0, 0, 128, 128, null);
            g.dispose();
            int y = 0;
            while (y < 128) {
                for (int x = 0; x < 128; ++x) {
                    pixels[y * 128 + x] = MapPalette.matchColor((Color)new Color(scaled.getRGB(x, y)));
                }
                ++y;
            }
            return pixels;
        }
        catch (Throwable t) {
            this.getLogger().warning("\u8d5e\u8d4f\u7801\u56fe\u7247\u52a0\u8f7d\u5931\u8d25\uff1a" + t.getMessage());
        }
        return pixels;
    }

    private void importAuthMe() {
        File marker = new File(this.getDataFolder(), "plux-authme-imported.txt");
        if (marker.isFile()) {
            return;
        }
        File db = new File(this.getDataFolder().getParentFile(), "AuthMe/authme.db");
        if (!db.isFile()) {
            this.getLogger().warning("\u6ca1\u6709\u627e\u5230 " + db.getAbsolutePath() + "\uff0c\u8df3\u8fc7 AuthMe \u5bfc\u5165");
            return;
        }
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) {
                Bukkit.getScheduler().runTaskLater((Plugin)this, this::importAuthMe, 100L);
                return;
            }
            ClassLoader cl = plux.getClass().getClassLoader();
            Class<?> srcCls = Class.forName("com.plux.login.importer.authme.SourceConfig", true, cl);
            Object src = srcCls.getMethod("sqlite", String.class, String.class).invoke(null, db.getAbsolutePath(), "authme");
            Object service = plux.getClass().getMethod("getAuthMeImportService", new Class[0]).invoke((Object)plux, new Object[0]);
            Method dry = service.getClass().getMethod("dryRun", srcCls);
            Method imp = service.getClass().getMethod("importData", srcCls);
            Object dryReport = ((CompletableFuture)dry.invoke(service, src)).get(90L, TimeUnit.SECONDS);
            this.getLogger().info("AuthMe \u9884\u68c0\uff1a" + LoginLobby.reportText(dryReport));
            Object report = ((CompletableFuture)imp.invoke(service, src)).get(180L, TimeUnit.SECONDS);
            this.getLogger().info("AuthMe \u5bfc\u5165\u5b8c\u6210\uff1a" + LoginLobby.reportText(report));
            File parent = marker.getParentFile();
            if (parent != null) {
                parent.mkdirs();
            }
            try (FileWriter w = new FileWriter(marker);){
                w.write(LoginLobby.reportText(report));
            }
        }
        catch (Throwable t) {
            this.getLogger().warning("AuthMe \u5bfc\u5165\u5931\u8d25\uff1a" + String.valueOf(t));
        }
    }

    private static String reportText(Object r) {
        if (r == null) {
            return "null";
        }
        try {
            Class<?> c = r.getClass();
            return "total=" + String.valueOf(c.getMethod("getTotal", new Class[0]).invoke(r, new Object[0])) + " imported=" + String.valueOf(c.getMethod("getImported", new Class[0]).invoke(r, new Object[0])) + " skipped=" + String.valueOf(c.getMethod("getSkipped", new Class[0]).invoke(r, new Object[0])) + " conflicts=" + String.valueOf(c.getMethod("getConflicts", new Class[0]).invoke(r, new Object[0])) + " failed=" + String.valueOf(c.getMethod("getFailed", new Class[0]).invoke(r, new Object[0]));
        }
        catch (Throwable t) {
            return String.valueOf(r);
        }
    }

    private static final class ImageRenderer
    extends MapRenderer {
        private final byte[] pixels;

        private ImageRenderer(byte[] pixels) {
            this.pixels = pixels;
        }

        public void render(MapView map, MapCanvas canvas, Player player) {
            for (int y = 0; y < 128; ++y) {
                for (int x = 0; x < 128; ++x) {
                    canvas.setPixel(x, y, this.pixels[y * 128 + x]);
                }
            }
        }
    }
}


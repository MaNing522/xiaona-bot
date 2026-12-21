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
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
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
import net.kyori.adventure.title.Title;
import org.bukkit.Bukkit;
import org.bukkit.Difficulty;
import org.bukkit.GameMode;
import org.bukkit.GameRule;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.WorldBorder;
import org.bukkit.enchantments.Enchantment;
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

/**
 * 登录服：
 * - 玩家固定生存模式站在 0,0 虚空平台，反复拉回出生点
 * - 每个玩家互相隐藏，看不到彼此
 * - 快捷栏第 3 格下界之星：右键或背包点击进入主服
 * - 快捷栏第 7 格地图画：赞赏码
 */
public final class LoginLobby extends JavaPlugin implements Listener {
    private static final long IP_TRUST_MS = 7L * 24 * 60 * 60 * 1000;
    private final Set<UUID> ready = new HashSet<>();
    private final Set<UUID> sending = new HashSet<>();
    private final Map<String, Long> trustedIps = new ConcurrentHashMap<>();
    private File ipTrustFile;
    private World world;
    private byte[] donatePixels;

    @Override
    public void onEnable() {
        world = Bukkit.getWorlds().get(0);
        world.setSpawnLocation(0, 101, 0);
        world.setDifficulty(Difficulty.PEACEFUL);
        world.setGameRule(GameRule.DO_DAYLIGHT_CYCLE, false);
        world.setGameRule(GameRule.DO_WEATHER_CYCLE, false);
        world.setGameRule(GameRule.DO_MOB_SPAWNING, false);
        world.setGameRule(GameRule.KEEP_INVENTORY, true);
        world.setTime(6000);
        world.setStorm(false);
        WorldBorder border = world.getWorldBorder();
        border.setCenter(0, 0);
        border.setSize(128);
        border.setDamageAmount(0);
        border.setWarningDistance(0);
        buildPlatform();
        donatePixels = loadDonateImage();
        loadIpTrust();
        getServer().getMessenger().registerOutgoingPluginChannel(this, "BungeeCord");
        Bukkit.getPluginManager().registerEvents(this, this);
        Bukkit.getScheduler().runTaskTimer(this, this::tick, 20L, 10L);
        Bukkit.getScheduler().runTaskLater(this, this::importAuthMe, 200L);
    }

    private void buildPlatform() {
        for (int x = -2; x <= 2; x++) {
            for (int z = -2; z <= 2; z++) {
                world.getBlockAt(x, 100, z).setType(Material.BARRIER, false);
            }
        }
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent e) {
        enterLimbo(e.getPlayer());
        e.getPlayer().sendTitle("§b请先登录", "§7/login 或 /register", 10, 80, 20);
        Bukkit.getScheduler().runTaskLater(this, () -> tryIpAutoLogin(e.getPlayer()), 20L);
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent e) {
        ready.remove(e.getPlayer().getUniqueId());
        sending.remove(e.getPlayer().getUniqueId());
    }

    @EventHandler
    public void onRespawn(PlayerRespawnEvent e) {
        enterLimbo(e.getPlayer());
    }

    private void enterLimbo(Player p) {
        if (p.getGameMode() != GameMode.SURVIVAL) p.setGameMode(GameMode.SURVIVAL);
        p.setAllowFlight(false);
        p.setFlying(false);
        p.setInvulnerable(true);
        p.setCollidable(false);
        p.setFallDistance(0);
        p.setFireTicks(0);
        p.setFoodLevel(20);
        p.setSaturation(20);
        p.teleport(spawn());
        giveItems(p);
        isolate(p);
    }

    private Location spawn() {
        return new Location(world, 0.5, 101.0, 0.5, 0f, 0f);
    }

    private void isolate(Player p) {
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other.equals(p)) continue;
            p.hidePlayer(this, other);
            other.hidePlayer(this, p);
        }
    }

    private void giveItems(Player p) {
        p.getInventory().clear();
        p.getInventory().setArmorContents(new ItemStack[4]);
        p.getInventory().setItemInOffHand(null);

        ItemStack star = new ItemStack(Material.NETHER_STAR);
        ItemMeta starMeta = star.getItemMeta();
        starMeta.displayName(Component.text("点击进入游戏", NamedTextColor.AQUA));
        starMeta.lore(List.of(
                Component.text("右键或点击本物品进入主服", NamedTextColor.GRAY)));
        star.setItemMeta(starMeta);
        p.getInventory().setItem(2, star);

        // 大厅纪念品：末地烛 + 锋利 255（只作装饰，附魔对末地烛不改变伤害）
        ItemStack rod = new ItemStack(Material.END_ROD);
        ItemMeta rodMeta = rod.getItemMeta();
        rodMeta.displayName(Component.text("大厅末地烛", NamedTextColor.LIGHT_PURPLE));
        rodMeta.addEnchant(Enchantment.SHARPNESS, 255, true);
        rod.setItemMeta(rodMeta);
        p.getInventory().setItem(0, rod);

        ItemStack map = createDonateMap();
        p.getInventory().setItem(6, map);
        p.getInventory().setHeldItemSlot(0);
    }

    private ItemStack createDonateMap() {
        MapView view = Bukkit.createMap(world);
        for (MapRenderer renderer : new java.util.ArrayList<>(view.getRenderers())) {
            view.removeRenderer(renderer);
        }
        view.addRenderer(new ImageRenderer(donatePixels));

        ItemStack item = new ItemStack(Material.FILLED_MAP);
        MapMeta meta = (MapMeta) item.getItemMeta();
        meta.setMapView(view);
        meta.displayName(Component.text("赞赏码", NamedTextColor.GOLD));
        meta.lore(List.of(Component.text("感谢投喂", NamedTextColor.GRAY)));
        item.setItemMeta(meta);
        return item;
    }

    private void tick() {
        for (Player p : world.getPlayers()) {
            keepStill(p);
            if (!isLoggedIn(p)) {
                ready.remove(p.getUniqueId());
                continue;
            }
            if (ready.add(p.getUniqueId())) {
                rememberIp(p);
                p.showTitle(Title.title(
                        Component.text("登录成功", NamedTextColor.GREEN),
                        Component.text("点击下界之星进入主服", NamedTextColor.GRAY)));
            }
            p.sendActionBar(Component.text("点击快捷栏第 3 格的下界之星进入主服", NamedTextColor.AQUA));
        }
    }

    private void keepStill(Player p) {
        if (!p.getWorld().equals(world)) return;
        p.setFallDistance(0f);
        p.setFireTicks(0);
        if (p.getLocation().distanceSquared(spawn()) > 0.25
                || p.getLocation().getBlockY() < 100
                || p.getLocation().getBlockY() > 110) {
            p.teleport(spawn());
        }
    }

    private boolean isLoggedIn(Player p) {
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) return false;
            Object session = sessionOf(plux, p);
            if (session == null) return false;
            return Boolean.TRUE.equals(session.getClass().getMethod("isLoggedIn").invoke(session));
        } catch (Throwable t) {
            return false;
        }
    }

    private Object sessionOf(Plugin plux, Player p) throws Exception {
        return plux.getClass().getMethod("getPlayerSession", UUID.class)
                .invoke(plux, p.getUniqueId());
    }

    private void tryIpAutoLogin(Player p) {
        if (!p.isOnline() || !p.getWorld().equals(world) || isLoggedIn(p)) return;
        String ip = realIp(p);
        if (ip == null || !isIpTrusted(p, ip)) return;

        Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
        if (plux == null || !plux.isEnabled()) return;
        try {
            Object session = sessionOf(plux, p);
            if (session == null) {
                // PluxLogin 的会话可能比 PlayerJoinEvent 晚一拍创建
                if (p.getTicksLived() < 120) {
                    Bukkit.getScheduler().runTaskLater(this, () -> tryIpAutoLogin(p), 20L);
                }
                return;
            }
            Object database = plux.getClass().getMethod("getDatabaseManager").invoke(plux);
            Object registered = database.getClass().getMethod("isPlayerRegistered", UUID.class)
                    .invoke(database, p.getUniqueId());
            if (!Boolean.TRUE.equals(registered)) return;

            Object auth = plux.getClass().getMethod("getAuthenticationService").invoke(plux);
            auth.getClass().getMethod("completeAuthentication", Player.class, session.getClass())
                    .invoke(auth, p, session);
            rememberIp(p);
            p.sendMessage(Component.text("同 IP 一周内免登录，已自动登录", NamedTextColor.GREEN));
        } catch (Throwable t) {
            getLogger().warning("IP 自动登录失败 " + p.getName() + "：" + t.getMessage());
        }
    }

    private boolean isIpTrusted(Player p, String ip) {
        String key = trustKey(p, ip);
        Long last = trustedIps.get(key);
        if (last == null) return false;
        if (System.currentTimeMillis() - last > IP_TRUST_MS) {
            trustedIps.remove(key);
            saveIpTrust();
            return false;
        }
        return true;
    }

    private static String trustKey(Player p, String ip) {
        return ip + "|" + p.getUniqueId();
    }

    private String realIp(Player p) {
        try {
            java.net.InetSocketAddress address = p.getAddress();
            if (address == null || address.getAddress() == null) return null;
            String ip = address.getAddress().getHostAddress();
            if (ip.startsWith("127.") || ip.equals("0:0:0:0:0:0:0:1")) return null;
            return ip;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void rememberIp(Player p) {
        String ip = realIp(p);
        if (ip == null) return;
        trustedIps.put(trustKey(p, ip), System.currentTimeMillis());
        saveIpTrust();
    }

    private void loadIpTrust() {
        ipTrustFile = new File(getDataFolder(), "ip-trust.txt");
        if (!ipTrustFile.isFile()) return;
        try {
            for (String line : Files.readAllLines(ipTrustFile.toPath(), StandardCharsets.UTF_8)) {
                int split = line.indexOf(' ');
                if (split <= 0) continue;
                long ts = Long.parseLong(line.substring(0, split));
                String ip = line.substring(split + 1).trim();
                if (!ip.isEmpty() && System.currentTimeMillis() - ts <= IP_TRUST_MS) {
                    trustedIps.put(ip, ts);
                }
            }
        } catch (Throwable t) {
            getLogger().warning("IP 免登录记录加载失败：" + t.getMessage());
        }
    }

    private void saveIpTrust() {
        if (ipTrustFile == null) ipTrustFile = new File(getDataFolder(), "ip-trust.txt");
        try {
            getDataFolder().mkdirs();
            StringBuilder text = new StringBuilder();
            for (Map.Entry<String, Long> entry : trustedIps.entrySet()) {
                text.append(entry.getValue()).append(' ').append(entry.getKey()).append('\n');
            }
            File temp = new File(ipTrustFile.getParentFile(), ipTrustFile.getName() + ".tmp");
            Files.writeString(temp.toPath(), text.toString(), StandardCharsets.UTF_8);
            Files.move(temp.toPath(), ipTrustFile.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        } catch (Throwable t) {
            getLogger().warning("IP 免登录记录保存失败：" + t.getMessage());
        }
    }

    private void enterGame(Player p) {
        if (!isLoggedIn(p)) {
            p.sendMessage(Component.text("请先登录：/login 或 /register", NamedTextColor.RED));
            return;
        }
        if (!sending.add(p.getUniqueId())) return;
        Bukkit.getScheduler().runTaskLater(this, () -> sending.remove(p.getUniqueId()), 100L);
        sendToMain(p);
    }

    private boolean isStar(ItemStack item) {
        return item != null && item.getType() == Material.NETHER_STAR;
    }

    @EventHandler
    public void onInteract(PlayerInteractEvent e) {
        Player p = e.getPlayer();
        if (!p.getWorld().equals(world)) return;
        if (e.getHand() != EquipmentSlot.HAND) return;
        if (isStar(e.getItem())) {
            e.setCancelled(true);
            if (e.getAction() == Action.RIGHT_CLICK_AIR || e.getAction() == Action.RIGHT_CLICK_BLOCK) {
                enterGame(p);
            }
            return;
        }
        // 大厅里禁止用其他物品（末地烛、地图）交互，避免在虚空平台放方块
        if (e.getAction() == Action.RIGHT_CLICK_BLOCK || e.getAction() == Action.RIGHT_CLICK_AIR) {
            e.setCancelled(true);
        }
    }

    @EventHandler
    public void onInventoryClick(InventoryClickEvent e) {
        if (!(e.getWhoClicked() instanceof Player p) || !p.getWorld().equals(world)) return;
        ItemStack current = e.getCurrentItem();
        e.setCancelled(true);
        if (isStar(current)) {
            enterGame(p);
        }
    }

    @EventHandler
    public void onInventoryDrag(InventoryDragEvent e) {
        if (e.getWhoClicked() instanceof Player p && p.getWorld().equals(world)) {
            e.setCancelled(true);
        }
    }

    @EventHandler
    public void onDrop(PlayerDropItemEvent e) {
        if (e.getPlayer().getWorld().equals(world)) e.setCancelled(true);
    }

    @EventHandler
    public void onSwap(PlayerSwapHandItemsEvent e) {
        if (e.getPlayer().getWorld().equals(world)) e.setCancelled(true);
    }

    private void sendToMain(Player p) {
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream out = new DataOutputStream(bytes);
            out.writeUTF("Connect");
            out.writeUTF("main");
            p.sendPluginMessage(this, "BungeeCord", bytes.toByteArray());
            getLogger().info("送 " + p.getName() + " 去主服");
        } catch (Throwable t) {
            getLogger().warning("送 " + p.getName() + " 失败：" + t.getMessage());
        }
    }

    private byte[] loadDonateImage() {
        byte[] pixels = new byte[128 * 128];
        try (InputStream in = getResource("donate.png")) {
            if (in == null) return pixels;
            BufferedImage source = ImageIO.read(in);
            if (source == null) return pixels;
            BufferedImage scaled = new BufferedImage(128, 128, BufferedImage.TYPE_INT_RGB);
            Graphics2D g = scaled.createGraphics();
            g.setColor(Color.WHITE);
            g.fillRect(0, 0, 128, 128);
            g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
            g.drawImage(source, 0, 0, 128, 128, null);
            g.dispose();
            for (int y = 0; y < 128; y++) {
                for (int x = 0; x < 128; x++) {
                    pixels[y * 128 + x] = MapPalette.matchColor(new Color(scaled.getRGB(x, y)));
                }
            }
        } catch (Throwable t) {
            getLogger().warning("赞赏码图片加载失败：" + t.getMessage());
        }
        return pixels;
    }

    private static final class ImageRenderer extends MapRenderer {
        private final byte[] pixels;

        private ImageRenderer(byte[] pixels) {
            this.pixels = pixels;
        }

        @Override
        public void render(MapView map, MapCanvas canvas, Player player) {
            for (int y = 0; y < 128; y++) {
                for (int x = 0; x < 128; x++) {
                    canvas.setPixel(x, y, pixels[y * 128 + x]);
                }
            }
        }
    }

    private void importAuthMe() {
        File marker = new File(getDataFolder(), "plux-authme-imported.txt");
        if (marker.isFile()) return;
        File db = new File(getDataFolder().getParentFile(), "AuthMe/authme.db");
        if (!db.isFile()) {
            getLogger().warning("没有找到 " + db.getAbsolutePath() + "，跳过 AuthMe 导入");
            return;
        }
        try {
            Plugin plux = Bukkit.getPluginManager().getPlugin("PluxLogin");
            if (plux == null || !plux.isEnabled()) {
                Bukkit.getScheduler().runTaskLater(this, this::importAuthMe, 100L);
                return;
            }
            ClassLoader cl = plux.getClass().getClassLoader();
            Class<?> srcCls = Class.forName("com.plux.login.importer.authme.SourceConfig", true, cl);
            Object src = srcCls.getMethod("sqlite", String.class, String.class)
                    .invoke(null, db.getAbsolutePath(), "authme");
            Object service = plux.getClass().getMethod("getAuthMeImportService").invoke(plux);
            Method dry = service.getClass().getMethod("dryRun", srcCls);
            Method imp = service.getClass().getMethod("importData", srcCls);
            Object dryReport = ((CompletableFuture<?>) dry.invoke(service, src)).get(90, TimeUnit.SECONDS);
            getLogger().info("AuthMe 预检：" + reportText(dryReport));
            Object report = ((CompletableFuture<?>) imp.invoke(service, src)).get(180, TimeUnit.SECONDS);
            getLogger().info("AuthMe 导入完成：" + reportText(report));
            File parent = marker.getParentFile();
            if (parent != null) parent.mkdirs();
            try (FileWriter w = new FileWriter(marker)) { w.write(reportText(report)); }
        } catch (Throwable t) {
            getLogger().warning("AuthMe 导入失败：" + t);
        }
    }

    private static String reportText(Object r) {
        if (r == null) return "null";
        try {
            Class<?> c = r.getClass();
            return "total=" + c.getMethod("getTotal").invoke(r)
                    + " imported=" + c.getMethod("getImported").invoke(r)
                    + " skipped=" + c.getMethod("getSkipped").invoke(r)
                    + " conflicts=" + c.getMethod("getConflicts").invoke(r)
                    + " failed=" + c.getMethod("getFailed").invoke(r);
        } catch (Throwable t) {
            return String.valueOf(r);
        }
    }
}

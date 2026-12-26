package com.xiaona;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 纯 Minecraft 端口转发（不再做 HTTP 分流）。
 *
 * 只把对外端口的 TCP 转发给 MC 内部端口，并补一行 HAProxy PROXY v1（Velocity/代理据此拿真实 IP）。
 * 简幻欢合规要求：游戏端口不承载任何 HTTP 响应；机器人桥改走 Minecraft 自定义数据包通道。
 */
public class PortMux {
    private final int listenPort;
    /** 兼容旧构造参数保留，已不再使用（不再转发任何 HTTP） */
    @SuppressWarnings("unused")
    private final int webPort;
    private final int mcPort;

    private volatile ServerSocket serverSocket;
    private final ServerSocket prebound;
    /**
     * 上游本地端口 → 真实客户端 IP。
     * 复用模式下 MC 侧看到的对端都是 127.0.0.1:<upstream 的本地端口>，用这个端口反查真实 IP。
     */
    private final java.util.concurrent.ConcurrentHashMap<Integer, String> realByUpstreamPort =
            new java.util.concurrent.ConcurrentHashMap<>();

    /** 当前生效的复用实例（给 mixin 反查真实 IP 用；同一时刻只可能有一个） */
    private static volatile PortMux active;
    private final ExecutorService pool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "xiaona-mux-worker");
        t.setDaemon(true);
        return t;
    });

    public PortMux(int listenPort, int webPort, int mcPort) {
        this.listenPort = listenPort;
        this.webPort = webPort;
        this.mcPort = mcPort;
        this.prebound = null;
    }

    public PortMux(ServerSocket prebound, int listenPort, int webPort, int mcPort) {
        this.listenPort = listenPort;
        this.webPort = webPort;
        this.mcPort = mcPort;
        this.prebound = prebound;
    }

    /** 启动转发监听；失败（端口被占用等）返回 false 且不影响 MC 原有端口 */
    public boolean start() {
        if (prebound != null) {
            this.serverSocket = prebound;
        } else {
            try {
                ServerSocket s = new ServerSocket();
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress(listenPort), 128);
                this.serverSocket = s;
            } catch (IOException e) {
                BotState.error("❌ 端口转发监听失败(" + listenPort + ")： " + e.getMessage());
                return false;
            }
        }
        active = this;
        Thread acc = new Thread(this::acceptLoop, "xiaona-mux-accept");
        acc.setDaemon(true);
        acc.start();
        BotState.log("🔀 端口转发已启用： " + listenPort + " → MC(" + mcPort + ")（纯 MC，无 HTTP）");
        return true;
    }

    public void stop() {
        ServerSocket s = serverSocket;
        serverSocket = null;
        if (s != null) {
            try { s.close(); } catch (IOException ignored) {}
        }
        realByUpstreamPort.clear();
        if (active == this) active = null;
        pool.shutdownNow();
    }

    public boolean isRunning() { return serverSocket != null; }

    /**
     * 按"MC 侧看到的上游本地端口"反查真实客户端 IP。
     * @return 真实 IP；没有记录（非复用连接、或连接已关闭）时返回 null
     */
    public String realIpOf(int upstreamPort) {
        return realByUpstreamPort.get(upstreamPort);
    }

    /**
     * 静态反查入口（供 mixin 使用）：按"MC 侧看到的上游本地端口"找回真实客户端 IP。
     * @return 真实 IP；当前没有生效的复用实例、或该端口无记录时返回 null
     */
    public static String realIpOfActive(int upstreamPort) {
        PortMux m = active;
        return m == null ? null : m.realByUpstreamPort.get(upstreamPort);
    }

    private void acceptLoop() {
        while (true) {
            ServerSocket s = serverSocket;
            if (s == null || s.isClosed()) return;
            try {
                Socket client = s.accept();
                pool.submit(() -> handle(client));
            } catch (IOException e) {
                if (serverSocket == null || serverSocket.isClosed()) return;
            }
        }
    }

    private void handle(Socket client) {
        Socket upstream = null;
        Integer upPort = null;
        String peer = peerIp(client);
        try {
            client.setTcpNoDelay(true);
            upstream = new Socket();
            upstream.setTcpNoDelay(true);
            upstream.connect(new InetSocketAddress("127.0.0.1", mcPort), 5000);
            writeProxyHeader(client, upstream);
            int lp = upstream.getLocalPort();
            String real = peerIp(client);
            if (lp > 0 && real != null) {
                realByUpstreamPort.put(lp, real);
                upPort = lp;
            }
            client.setSoTimeout(0);
            upstream.setSoTimeout(0);
            Socket up = upstream;
            Thread t1 = pump(client.getInputStream(), up.getOutputStream(), client, up);
            Thread t2 = pump(up.getInputStream(), client.getOutputStream(), up, client);
            t1.join();
            t2.join();
        } catch (Exception e) {
            System.out.println("[PortMux] " + peer + " error: " + e);
            close(client);
            close(upstream);
        } finally {
            if (upPort != null) realByUpstreamPort.remove(upPort);
        }
    }

    /**
     * 在 MC 数据前补一行 HAProxy PROXY protocol v1，让 Velocity 能拿到真实客户端 IP。
     * Velocity 的 advanced.haproxy-protocol 必须同步开启；HTTP 连接不写这行。
     */
    private static void writeProxyHeader(Socket client, Socket upstream) throws IOException {
        String src = peerIp(client);
        if (src == null) return;
        String line;
        if (src.indexOf(':') >= 0) {
            // 目的地是 127.0.0.1（IPv4），PROXY v1 不允许混用 TCP6/TCP4，退回 UNKNOWN。
            line = "PROXY UNKNOWN\r\n";
        } else {
            line = "PROXY TCP4 " + src + " 127.0.0.1 "
                    + client.getPort() + " " + upstream.getPort() + "\r\n";
        }
        OutputStream out = upstream.getOutputStream();
        out.write(line.getBytes(java.nio.charset.StandardCharsets.US_ASCII));
        out.flush();
    }

    /** 连接对端的 IP（真实客户端地址） */
    private static String peerIp(Socket s) {
        try {
            java.net.SocketAddress a = s.getRemoteSocketAddress();
            if (a instanceof InetSocketAddress isa && isa.getAddress() != null) {
                return isa.getAddress().getHostAddress();
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    /** 双向转发；任一端关闭则整对连接关闭 */
    private static Thread pump(InputStream in, OutputStream out, Socket a, Socket b) {
        Thread t = new Thread(() -> {
            byte[] buf = new byte[8192];
            try {
                int r;
                while ((r = in.read(buf)) > 0) {
                    out.write(buf, 0, r);
                    out.flush();
                }
            } catch (Exception ignored) {
            } finally {
                close(a);
                close(b);
            }
        }, "xiaona-mux-pipe");
        t.setDaemon(true);
        t.start();
        return t;
    }

    private static void close(Socket s) {
        if (s != null) {
            try { s.close(); } catch (IOException ignored) {}
        }
    }

    /** 独立进程入口：listenPort mcHost mcPort [ignoredWebHost ignoredWebPort] */
    public static void main(String[] args) throws Exception {
        if (args.length < 3) {
            System.out.println("usage: PortMux <listenPort> <mcHost> <mcPort>");
            return;
        }
        int listenPort = Integer.parseInt(args[0]);
        int mcPort = Integer.parseInt(args[2]);
        PortMux mux = new PortMux(listenPort, 0, mcPort);
        if (!mux.start()) {
            System.exit(1);
        }
        System.out.println("[PortMux] listen=" + listenPort + " mc=127.0.0.1:" + mcPort + "（纯 MC，无 HTTP）");
        new java.util.concurrent.CountDownLatch(1).await();
    }
}

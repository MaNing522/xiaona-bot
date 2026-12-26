package com.xiaona;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 纯 Minecraft 端口转发（不做任何 HTTP 分流）。
 *
 * 简幻欢只放行一个对外端口，而服务器内部还有 Velocity / 登录服 / 主服，
 * 这里只负责把对外端口的 TCP 原样转给 Velocity，并补一行 HAProxy PROXY v1，
 * 让 Velocity（advanced.haproxy-protocol = true）拿到玩家真实 IP。
 *
 * 不再嗅探协议、不再承载任何 HTTP 响应。
 * 用法：PortMux <listenPort> <mcHost> <mcPort>
 */
public final class PortMux {
    private final int listenPort;
    private final String mcHost;
    private final int mcPort;
    private volatile ServerSocket serverSocket;
    private final ExecutorService pool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "xiaona-mux-worker");
        t.setDaemon(true);
        return t;
    });

    public PortMux(int listenPort, String mcHost, int mcPort) {
        this.listenPort = listenPort;
        this.mcHost = mcHost;
        this.mcPort = mcPort;
    }

    public boolean start() {
        try {
            ServerSocket s = new ServerSocket();
            s.setReuseAddress(true);
            s.bind(new InetSocketAddress(listenPort), 128);
            this.serverSocket = s;
        } catch (IOException e) {
            System.out.println("[PortMux] 监听 " + listenPort + " 失败：" + e.getMessage());
            return false;
        }
        Thread acc = new Thread(this::acceptLoop, "xiaona-mux-accept");
        acc.setDaemon(true);
        acc.start();
        System.out.println("[PortMux] 已启用： " + listenPort + " -> MC(" + mcHost + ":" + mcPort + ")");
        return true;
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
        try {
            client.setTcpNoDelay(true);
            upstream = new Socket();
            upstream.setTcpNoDelay(true);
            upstream.connect(new InetSocketAddress(mcHost, mcPort), 5000);
            writeProxyHeader(client, upstream);
            Socket up = upstream;
            Thread t1 = pump(client.getInputStream(), up.getOutputStream(), client, up);
            Thread t2 = pump(up.getInputStream(), client.getOutputStream(), up, client);
            t1.join();
            t2.join();
        } catch (Exception e) {
            System.out.println("[PortMux] 连接出错：" + e);
            close(client);
            close(upstream);
        }
    }

    /** 在 MC 数据前补一行 HAProxy PROXY protocol v1，Velocity 据此还原真实客户端 IP */
    private static void writeProxyHeader(Socket client, Socket upstream) throws IOException {
        String src = peerIp(client);
        if (src == null) return;
        String line;
        if (src.indexOf(':') >= 0) {
            // 目的地是 IPv4，PROXY v1 不允许混用 TCP6/TCP4，退回 UNKNOWN
            line = "PROXY UNKNOWN\r\n";
        } else {
            line = "PROXY TCP4 " + src + " 127.0.0.1 "
                    + client.getPort() + " " + upstream.getPort() + "\r\n";
        }
        OutputStream out = upstream.getOutputStream();
        out.write(line.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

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

    public static void main(String[] args) throws Exception {
        if (args.length < 3) {
            System.out.println("usage: PortMux <listenPort> <mcHost> <mcPort>");
            return;
        }
        int listenPort = Integer.parseInt(args[0]);
        String mcHost = args[1];
        int mcPort = Integer.parseInt(args[2]);
        PortMux mux = new PortMux(listenPort, mcHost, mcPort);
        if (!mux.start()) System.exit(1);
        new java.util.concurrent.CountDownLatch(1).await();
    }
}

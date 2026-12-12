#!/bin/bash
JAVA="/usr/bin/jdk/jdk-25.0.2/bin/java"
PUBLIC_PORT=43733
MC_PORT=25566
HTTP_PORT=25567
MAIN_PORT=25568
LOGIN_PORT=25569
MAIN_MEM=8192
LOGIN_MEM=1024
VELOCITY_MEM=512

cd "$(dirname "$0")" || exit 1
mkdir -p logs login/logs velocity

pkill -f 'PortMux' 2>/dev/null || true
pkill -f 'portmux.jar' 2>/dev/null || true
pkill -f 'leaves-1.21.11-' 2>/dev/null || true
pkill -f 'paper-1.21.11-132.jar' 2>/dev/null || true
pkill -f 'velocity.jar' 2>/dev/null || true
kill_port() {
    local port="$1"
    if command -v fuser >/dev/null 2>&1; then fuser -k "${port}/tcp" 2>/dev/null || true; fi
    if command -v lsof >/dev/null 2>&1; then lsof -ti "tcp:${port}" 2>/dev/null | xargs -r kill 2>/dev/null || true; fi
}
sleep 1
for p in "${PUBLIC_PORT}" "${MC_PORT}" "${MAIN_PORT}" "${LOGIN_PORT}"; do kill_port "$p"; done

sed -i "s/^server-port=.*/server-port=${MAIN_PORT}/" server.properties
sed -i "s/^query.port=.*/query.port=${MAIN_PORT}/" server.properties
sed -i "s/^server-port=.*/server-port=${LOGIN_PORT}/" login/server.properties

if [ -f portmux.pid ]; then kill "$(cat portmux.pid)" 2>/dev/null; rm -f portmux.pid; fi
${JAVA} -cp portmux.jar com.xiaona.PortMux "${PUBLIC_PORT}" 127.0.0.1 "${MC_PORT}" 127.0.0.1 "${HTTP_PORT}" > logs/portmux.log 2>&1 &
MUX_PID=$!
echo "${MUX_PID}" > portmux.pid
# 同时监听 25565，兼容服务商只映射默认 MC 端口的情况
${JAVA} -cp portmux.jar com.xiaona.PortMux 25565 127.0.0.1 "${MC_PORT}" 127.0.0.1 "${HTTP_PORT}" > logs/portmux-25565.log 2>&1 &
MUX2_PID=$!
echo "${MUX2_PID}" > portmux-25565.pid
sleep 1
if ! kill -0 "${MUX_PID}" 2>/dev/null; then echo "PortMux 启动失败"; cat logs/portmux.log; exit 1; fi

cleanup() {
    kill "${MUX_PID}" 2>/dev/null
    [ -n "${MUX2_PID}" ] && kill "${MUX2_PID}" 2>/dev/null
    [ -n "${MAIN_PID}" ] && kill "${MAIN_PID}" 2>/dev/null
    pkill -f 'leaves-1.21.11-' 2>/dev/null
    for f in portmux.pid portmux-25565.pid velocity.pid login.pid main.pid; do
        [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null
    done
    rm -f portmux.pid portmux-25565.pid velocity.pid login.pid main.pid
}
trap cleanup EXIT INT TERM

echo "[$(date '+%F %T')] 公开端口 ${PUBLIC_PORT} -> Velocity ${MC_PORT} / HTTP ${HTTP_PORT}"

# 等某个端口能连上（后端真正在监听）再继续
wait_port() {
    local port="$1" label="$2" i
    for i in $(seq 1 420); do
        if (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then
            exec 3>&- 3<&- 2>/dev/null
            echo "[$(date '+%F %T')] ${label} ${port} 已就绪"
            return 0
        fi
        sleep 1
    done
    echo "[$(date '+%F %T')] 等待 ${label}（${port}）超时，仍继续启动代理"
    return 1
}

echo "[$(date '+%F %T')] 启动登录服 ${LOGIN_PORT}..."
(cd login && exec ${JAVA} -Xms256M -Xmx${LOGIN_MEM}M -XX:+UseG1GC -XX:+UseCompactObjectHeaders -jar paper-1.21.11-132.jar nogui) > logs/login.log 2>&1 &
LOGIN_PID=$!
echo "${LOGIN_PID}" > login.pid

rm -f restart-main.flag
# 主服启动/运行期间登录服先显示“已关闭”，主服完全开启后由 xiaona-restart 插件删除
echo "[$(date '+%F %T')] 主服启动中" > main-restarting.flag

run_main() {
    while :; do
        echo "[$(date '+%F %T')] 启动主服 ${MAIN_PORT}..."
        ${JAVA} \
            -Xms${MAIN_MEM}M -Xmx${MAIN_MEM}M \
            -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 \
            -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch \
            -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=16M \
            -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 \
            -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 \
            -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:MaxTenuringThreshold=1 \
            -XX:+UseCompactObjectHeaders -XX:ReservedCodeCacheSize=512M -XX:MaxMetaspaceSize=2048M \
            -jar leaves-1.21.11-160.jar nogui

        # 主服退出（正常关闭 / 崩溃）后立刻恢复“维护中”标记，等下一次完全开启再清除
        echo "[$(date '+%F %T')] 主服已退出" > main-restarting.flag

        if [ -f restart-main.flag ]; then
            rm -f restart-main.flag
            echo "[$(date '+%F %T')] 收到 /xnrestart main，2 秒后只重启主服（登录服/代理保持运行）..."
            sleep 2
            continue
        fi
        break
    done
    echo "[$(date '+%F %T')] 主服已停止"
}

run_main &
MAIN_PID=$!
echo "${MAIN_PID}" > main.pid

# 后端先起来、再启动代理：Velocity 会在启动时 ping 后端版本，
# 后端还端口都没开就起代理，ViaVersion 会把目标版本误判成最低版（1.13），
# 玩家从登录服进主服时会被后端当成错误包踢掉。
wait_port "${LOGIN_PORT}" "登录服"
wait_port "${MAIN_PORT}" "主服"

echo "[$(date '+%F %T')] 启动 Velocity..."
(cd velocity && exec ${JAVA} -Xms256M -Xmx${VELOCITY_MEM}M -XX:+UseG1GC -jar velocity.jar) > logs/velocity.log 2>&1 &
VEL_PID=$!
echo "${VEL_PID}" > velocity.pid

wait "${MAIN_PID}"

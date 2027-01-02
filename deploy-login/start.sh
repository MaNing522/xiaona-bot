#!/bin/bash
JAVA="/usr/bin/jdk/jdk-25.0.2/bin/java"
PUBLIC_PORT=43733
MC_PORT=25566
HTTP_PORT=25567
MAIN_PORT=25568
LOGIN_PORT=25569
MAIN_MEM=8192
LOGIN_MEM=3072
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
    [ -n "${VEL_PID}" ] && kill "${VEL_PID}" 2>/dev/null
    [ -n "${LOGIN_PID}" ] && kill "${LOGIN_PID}" 2>/dev/null
    pkill -f 'paper-1.21.11-132.jar' 2>/dev/null
    pkill -f 'leaves-1.21.11-' 2>/dev/null
    rm -f portmux.pid portmux-25565.pid velocity.pid login.pid
}
trap cleanup EXIT INT TERM

# 等后端真正启动完（日志里出现 Done）再继续。
# 不用 /dev/tcp：简幻欢可能用 sh 而不是 bash 跑启动脚本，/dev/tcp 在那里面不存在，
# 会让脚本空等十几分钟，玩家一直“连接超时”。
wait_done() {
    local file="$1" label="$2" i
    for i in $(seq 1 300); do
        if [ -f "$file" ] && grep -q "Done (" "$file" 2>/dev/null; then
            echo "[$(date '+%F %T')] ${label} 已就绪"
            return 0
        fi
        sleep 1
    done
    echo "[$(date '+%F %T')] 等待 ${label} 超时，仍继续"
    return 1
}

echo "[$(date '+%F %T')] 公开端口 ${PUBLIC_PORT} -> Velocity ${MC_PORT} / HTTP ${HTTP_PORT}"

echo "[$(date '+%F %T')] 启动登录服 ${LOGIN_PORT}..."
# 登录服单独守护：进程退出（崩溃 / 被 OOM 杀 / 被外部 kill）后 5 秒自动拉起。
# 以前只启动一次，登录服一挂 Velocity 唯一的 try 后端就没了，玩家表现为“连不上”。
# 崩溃日志留在 logs/login.log.last，OOM 会写 login/heapdump.hprof。
: > logs/login.log
(
    while :; do
        (cd login && exec ${JAVA} -javaagent:xiaona-nameagent.jar -Xms256M -Xmx${LOGIN_MEM}M -XX:+UseG1GC -XX:+UseCompactObjectHeaders \
            -XX:+ExitOnOutOfMemoryError -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=login/heapdump.hprof \
            -jar paper-1.21.11-132.jar nogui) >> logs/login.log 2>&1 &
        LOGIN_JAVA=$!
        echo "${LOGIN_JAVA}" > login.pid
        wait "${LOGIN_JAVA}"
        LOGIN_CODE=$?
        echo "[$(date '+%F %T')] 登录服已退出（code=${LOGIN_CODE}），5 秒后自动重启" >> logs/login.log
        [ -f logs/login.log ] && mv -f logs/login.log logs/login.log.last
        sleep 5
    done
) &
LOGIN_PID=$!
# 不要把守护子 shell 的 PID 写进 login.pid：restart-login.sh 会按它 kill，
# 覆盖掉 java PID 时会误杀守护循环，之后登录服退出就再也没人拉起。login.pid 由守护内部写 java PID。

# 登录服就绪再拉代理：主服还在加载时登录服会按“服务器已关闭”提示，
# 总比玩家在启动窗口期一直被“连接超时”好。
wait_done logs/login.log "登录服"

echo "[$(date '+%F %T')] 启动 Velocity..."
(cd velocity && exec ${JAVA} -Xms256M -Xmx${VELOCITY_MEM}M -XX:+UseG1GC -jar velocity.jar) > logs/velocity.log 2>&1 &
VEL_PID=$!
echo "${VEL_PID}" > velocity.pid

rm -f restart-main.flag
# 主服启动/运行期间登录服先显示“已关闭”，主服完全开启后由 xiaona-restart 插件删除
echo "[$(date '+%F %T')] 主服启动中" > main-restarting.flag

# 主服必须在前台跑：简幻欢面板的“停止”是往控制台发 stop 命令，
# 只有前台进程能收到 stdin；放后台会收不到，面板就一直卡在“停止中”。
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
        -DGrimKickOnViaProxy=false -DGrimWarnOnViaProxy=false \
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

echo "[$(date '+%F %T')] 主服已停止，正在关闭登录服与代理"

#!/bin/bash
# 单独重启登录服。由 /xnrestart login 调用（setsid 脱离主服进程树），也可手动执行。
# 直接杀掉旧 Paper 进程并拉起新的（不依赖 start.sh 的守护循环是否还活着——
# 以前依赖守护，结果守护被误杀后登录服就再也起不来了）。
cd "$(dirname "$0")" || exit 1

JAVA="/usr/bin/jdk/jdk-25.0.2/bin/java"
LOGIN_MEM=3072
PORT=25569

mkdir -p logs login/logs

# 1. 停掉旧登录服（只杀 Paper 进程，不碰 start.sh 的守护循环）
pkill -f 'paper-1.21.11-132.jar' 2>/dev/null || true
sleep 2
pkill -9 -f 'paper-1.21.11-132.jar' 2>/dev/null || true
sleep 1

# 2. 直接拉起新登录服
(
    cd login && exec ${JAVA} -javaagent:xiaona-nameagent.jar -Xms256M -Xmx${LOGIN_MEM}M -XX:+UseG1GC -XX:+UseCompactObjectHeaders \
        -XX:+ExitOnOutOfMemoryError -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=login/heapdump.hprof \
        -jar paper-1.21.11-132.jar nogui
) >> logs/login.log 2>&1 < /dev/null &
echo $! > login.pid
echo "[$(date '+%F %T')] 已直接拉起登录服 pid=$(cat login.pid)" >> logs/restart-login.log

#!/bin/bash
# 单独重启登录服。由 /xnrestart login 调用（setsid 脱离主服进程树），也可手动执行。
cd "$(dirname "$0")" || exit 1

JAVA="/usr/bin/jdk/jdk-25.0.2/bin/java"
LOGIN_MEM=1024
PORT=25569

mkdir -p logs login/logs

# 1. 正常停掉旧登录服
if [ -f login.pid ]; then
    kill "$(cat login.pid)" 2>/dev/null || true
fi
if command -v fuser >/dev/null 2>&1; then
    for _ in $(seq 1 30); do
        fuser "${PORT}/tcp" >/dev/null 2>&1 || break
        sleep 0.5
    done
    fuser -k "${PORT}/tcp" >/dev/null 2>&1 || true
else
    sleep 3
fi

# 2. 重新拉起（stdout 与 start.sh 一致，写 logs/login.log）
(cd login && exec ${JAVA} -Xms256M -Xmx${LOGIN_MEM}M -XX:+UseG1GC -XX:+UseCompactObjectHeaders \
    -jar paper-1.21.11-132.jar nogui) > logs/login.log 2>&1 < /dev/null &
echo $! > login.pid

echo "[$(date '+%F %T')] 登录服已重启 pid=$(cat login.pid)" >> logs/restart-login.log

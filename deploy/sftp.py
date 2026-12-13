#!/usr/bin/env python3
"""主服（简幻欢面板）SFTP 小工具。

这个环境只放行 HTTP 代理（裸 TCP 出不去），所以先 CONNECT 打隧道再交给 paramiko。
凭据来源优先级：环境变量 → .deploy/sftp.env → 本地 git config（xiaona.sftp*，不会被 push）。
工作区重置会清掉未跟踪文件，git config 里的那份能活下来。

用法（仓库根执行）：
    python3 deploy/sftp.py ls /plugins
    python3 deploy/sftp.py get /plugins/a.jar /tmp/a.jar
    python3 deploy/sftp.py put /tmp/a.jar /plugins/a.jar
    python3 deploy/sftp.py rm /plugins/a.jar.bak
    python3 deploy/sftp.py mkdir /plugins/Xiaona

依赖：pip3 install paramiko -i https://pypi.tuna.tsinghua.edu.cn/simple
"""
import os
import socket
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def git_cfg(key):
    try:
        out = subprocess.run(
            ['git', '-C', str(ROOT), 'config', '--get', key],
            capture_output=True, text=True, timeout=10,
        )
        return out.stdout.strip()
    except Exception:
        return ''


def load_creds():
    f = ROOT / '.deploy' / 'sftp.env'
    if f.exists():
        for line in f.read_text(encoding='utf-8').splitlines():
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            k, v = line.split('=', 1)
            os.environ.setdefault(k.strip(), v.strip())
    return {
        'host': os.environ.get('SFTP_HOST') or git_cfg('xiaona.sftpHost'),
        'port': int(os.environ.get('SFTP_PORT') or git_cfg('xiaona.sftpPort') or 22),
        'user': os.environ.get('SFTP_USER') or git_cfg('xiaona.sftpUser'),
        'pass': os.environ.get('SFTP_PASS') or git_cfg('xiaona.sftpPass'),
    }


def connect():
    c = load_creds()
    if not (c['host'] and c['user'] and c['pass']):
        sys.exit('缺少 SFTP 凭据：写 .deploy/sftp.env，'
                 '或 git config xiaona.sftpHost/sftpPort/sftpUser/sftpPass')

    import paramiko

    proxy = os.environ.get('HTTP_PROXY') or os.environ.get('http_proxy') or ''
    if proxy:
        p = proxy.split('://', 1)[-1]
        phost, _, pport = p.partition(':')
        sock = socket.create_connection((phost, int(pport or 80)), timeout=30)
        sock.sendall(f"CONNECT {c['host']}:{c['port']} HTTP/1.1\r\n"
                     f"Host: {c['host']}:{c['port']}\r\n\r\n".encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                sys.exit('代理隧道被关闭')
            buf += chunk
        status = buf.split(b'\r\n', 1)[0].decode(errors='replace')
        if ' 200' not in status:
            sys.exit(f'代理 CONNECT 失败：{status}')
    else:
        sock = socket.create_connection((c['host'], c['port']), timeout=30)

    t = paramiko.Transport(sock)
    t.banner_timeout = 30
    t.connect(username=c['user'], password=c['pass'])
    return paramiko.SFTPClient.from_transport(t)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    cmd, args = sys.argv[1], sys.argv[2:]
    cli = connect()
    try:
        if cmd == 'ls':
            for a in cli.listdir_attr(args[0]):
                kind = 'd' if a.st_mode & 0o040000 else '-'
                print(f'{kind} {a.st_size:>12} {a.filename}')
        elif cmd == 'get':
            cli.get(args[0], args[1])
            print(f'已下载 {args[0]} -> {args[1]}')
        elif cmd == 'put':
            cli.put(args[0], args[1])
            print(f'已上传 {args[0]} -> {args[1]}')
        elif cmd == 'rm':
            cli.remove(args[0])
            print(f'已删除 {args[0]}')
        elif cmd == 'mkdir':
            try:
                cli.mkdir(args[0])
            except OSError as e:
                if 'exists' not in str(e).lower():
                    raise
            print(f'已建目录 {args[0]}')
        else:
            sys.exit(f'未知命令 {cmd}')
    finally:
        cli.close()


if __name__ == '__main__':
    main()

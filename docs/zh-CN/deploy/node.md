# 在 Node.js 上运行

[English](../../deploy/node.md) · sub2api-ticket 是非 sub2api 官方项目。

直接在服务器上运行本应用，数据库用 SQLite 或 PostgreSQL，存储用本地磁盘或 S3 兼容存储。对大多数人来说
Docker 更简单（见 [Docker](docker.md)）；本页适合更喜欢用 systemd 服务的主机。

## 环境要求

- **Node.js 22 或更高版本**（CI 和 Docker 镜像用的是 24）。
- `corepack`（随 Node 提供）用于 pnpm；pnpm 版本由 `package.json` 决定。
- C/C++ 编译工具（`python3`、`make`、`g++`），以防 `better-sqlite3` 没有适合你的平台的预编译版本。
- 不用 SQLite 时需要 PostgreSQL（CI 用 PostgreSQL 17 测试）。

## 从源码构建

```sh
sudo mkdir -p /opt/sub2api-ticket && sudo chown "$USER" /opt/sub2api-ticket
git clone https://github.com/zmq175/sub2api-ticket.git /opt/sub2api-ticket
cd /opt/sub2api-ticket
git checkout v0.1.0            # 某个 release tag（v0.1.0 起）；不写则运行 main
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @sub2api-ticket/web build
pnpm --filter @sub2api-ticket/server build
```

构建产物是 `packages/web/dist`（前端）、`packages/server/dist/node.js`（服务端）和
`packages/server/dist/cli.js`（备份命令行）。服务端会在 `packages/server/migrations` 里找到迁移，并在每次
启动时执行。

## 配置

把环境变量写进一个只有 root 和服务能读的文件，例如 `/etc/sub2api-ticket/env`（`chmod 600`）：

```sh
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
DB_DRIVER=sqlite
SQLITE_PATH=/var/lib/sub2api-ticket/tickets.db
STORAGE_DRIVER=local
STORAGE_DIR=/var/lib/sub2api-ticket/attachments
TRUST_PROXY=1
# 改用 PostgreSQL：
# DB_DRIVER=postgres
# DATABASE_URL=postgres://sub2api_ticket:PASSWORD@127.0.0.1:5432/sub2api_ticket
```

请在密码管理器里另存一份 `APP_SECRET`（[原因](../backup-restore.md#现在就保存-app_secret)）。全部变量见
[配置](../configuration.md)。`DATABASE_URL` 里 PostgreSQL 密码的特殊字符要做 URL 编码。

即使服务端默认就是 `local`，也请保留 `STORAGE_DRIVER=local`：备份命令行读取同一个文件，但没有默认值，缺了这
一行就找不到附件文件（恢复带附件的归档时会以退出码 1 停止）。

## systemd

```ini
# /etc/systemd/system/sub2api-ticket.service
[Unit]
Description=sub2api-ticket
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sub2api-ticket
Group=sub2api-ticket
WorkingDirectory=/opt/sub2api-ticket/packages/server
EnvironmentFile=/etc/sub2api-ticket/env
Environment=NODE_ENV=production
Environment=WEB_DIST=/opt/sub2api-ticket/packages/web/dist
ExecStart=/usr/bin/node dist/node.js
Restart=on-failure
TimeoutStopSec=20
# 创建属于服务用户的 /var/lib/sub2api-ticket。
StateDirectory=sub2api-ticket
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --home /var/lib/sub2api-ticket --shell /usr/sbin/nologin sub2api-ticket
sudo systemctl daemon-reload
sudo systemctl enable --now sub2api-ticket
curl -s http://127.0.0.1:8080/healthz
journalctl -u sub2api-ticket -f          # JSON 格式的日志
```

## 反向代理

在前面放一个带 TLS 的 nginx（或其他代理），并按上面的配置设置 `TRUST_PROXY=1`。应用在 `PORT`（8080）上监听
所有网卡：**请用防火墙挡住这个端口的外部访问**，让代理成为唯一入口。否则客户端可以自己发送
`X-Forwarded-For`（[原因](../configuration.md#反向代理后面trust_proxy)）。

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name tickets.example.com;
    # ssl_certificate / ssl_certificate_key ...

    # 不小于"附件设置 → 单张图片上限（MB）"（默认 10 MB，最大 25 MB）。
    client_max_body_size 26m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- **`client_max_body_size`**：不设置时，nginx 会以 `413` 拒绝超过 1 MB 的上传。
- **`X-Forwarded-For`**：`$proxy_add_x_forwarded_for` 会追加客户端地址；应用取最右边的一个。
- **不要在代理上添加 `X-Frame-Options`** 或 `Content-Security-Policy`：应用自己发送的 CSP 里，
  `frame-ancestors` 只允许你的 sub2api；多加的头会让 sub2api 无法嵌入本应用。
- 原样转发 `POST /unsubscribe`（邮件客户端用它实现一键退订）。
- 按[配置](../configuration.md#为登录交换接口加限流)为 `/api/auth/exchange` 加限流。

## 备份

应用内备份（**设置 → 备份**）写到 `STORAGE_DIR/backups/` 或 S3 bucket 里，用命令行恢复：

```sh
# 以服务用户、使用服务的环境运行命令行（环境变量文件只有 root 能读；/var/lib/sub2api-ticket 下的
# 数据库和附件属于 sub2api-ticket）。
ticket_cli() {
  sudo systemd-run --uid=sub2api-ticket --gid=sub2api-ticket \
    -p EnvironmentFile=/etc/sub2api-ticket/env \
    -p WorkingDirectory=/opt/sub2api-ticket/packages/server \
    --wait --pty /usr/bin/node dist/cli.js "$@"
}
ticket_cli --help
ticket_cli backup --out /var/lib/sub2api-ticket/manual-backup.tar.gz
```

命令行读写的文件必须对 `sub2api-ticket` 可访问（例如放在 `/var/lib/sub2api-ticket` 下）。恢复见
[备份与恢复](../backup-restore.md#node)。

另外请用你常用的工具备份 SQLite 文件（或执行 `pg_dump`）和附件
目录。

## 升级

1. 阅读新版本的 [UPGRADING](../../UPGRADING.md)，并先做一次备份。
2. 构建新版本并重启：

   ```sh
   cd /opt/sub2api-ticket
   git fetch --tags && git checkout vX.Y.Z
   pnpm install --frozen-lockfile
   pnpm --filter @sub2api-ticket/web build
   pnpm --filter @sub2api-ticket/server build
   sudo systemctl restart sub2api-ticket
   ```

3. 启动时执行迁移；查看 `journalctl -u sub2api-ticket` 和 `/healthz`。

# 用 Docker 部署

[English](../../deploy/docker.md) · sub2api-ticket 是非 sub2api 官方项目。

仓库根目录有两个 compose 文件：

| 文件 | 数据库 | 附件和备份 |
| --- | --- | --- |
| `docker-compose.yml` | SQLite，放在 `tickets-data` 卷里 | 同一个卷（或 S3） |
| `docker-compose.postgres.yml` | PostgreSQL 17（单独的容器，或 sub2api 的数据库服务器） | `tickets-data` 卷（或 S3） |

应用监听 8080 端口，每次启动时执行数据库迁移。

## 镜像

正式镜像**从 v0.1.0 起**发布到 GHCR：`ghcr.io/zmq175/sub2api-ticket`，支持 `linux/amd64` 和 `linux/arm64`，
标签有 `X.Y.Z`、`X.Y` 和 `latest`。**在 v0.1.0 发布之前，请用 `docker compose up --build` 从源码构建**；
compose 文件为此保留了 `build: .`。

请在 `.env` 里固定版本，这样升级是你主动决定的，而不是 `docker compose pull` 的副作用：

```sh
TICKET_VERSION=0.1.0
```

不设置时，compose 文件使用 `latest`。

## 快速开始（SQLite）

```sh
git clone https://github.com/zmq175/sub2api-ticket.git
cd sub2api-ticket
cat > .env <<'EOF'
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
BOOTSTRAP_ADMIN_EMAILS=
TICKET_VERSION=0.1.0
EOF
```

然后二选一启动：

- **使用正式镜像**（v0.1.0 起）：

  ```sh
  docker compose up -d
  ```

- **v0.1.0 发布之前，或从源码构建：**

  ```sh
  docker compose up -d --build
  ```

确认运行正常：`curl -s http://localhost:8080/healthz`。

- `APP_SECRET`：用 `openssl rand -hex 32` 生成，并**在密码管理器里另存一份**：连同密钥一起恢复备份需要
  同一个值（见[备份与恢复](../backup-restore.md#现在就保存-app_secret)）。
- 全部变量见[配置](../configuration.md)。然后在前面加一个带 TLS 的反向代理（见
  [Node：反向代理](node.md#反向代理)，并按其中的说明设置 `TRUST_PROXY=1`），再添加
  [sub2api 菜单](../sub2api-menu.md)。

## PostgreSQL

```sh
echo 'POSTGRES_PASSWORD=REPLACE_WITH_openssl_rand_hex_24' >> .env
docker compose -f docker-compose.postgres.yml up -d
```

**密码会被拼进连接 URL。** compose 文件拼出的是
`DATABASE_URL=postgres://tickets:${POSTGRES_PASSWORD}@db:5432/tickets`，所以密码里的 `@`、`:`、`/`、`#`、
`?`、`%` 等字符会让它出错。两种办法：

- 用不含这些字符的密码（`openssl rand -hex 24` 只会生成 `0-9a-f`）；或者
- 把 compose 文件里 `DATABASE_URL` 那一行改成 `DATABASE_URL: ${DATABASE_URL}`，在 `.env` 里设置
  `DATABASE_URL`，其中的密码做 URL 编码，例如
  `node -e 'console.log(encodeURIComponent(process.argv[1]))' 'p@ss:w/rd'` 输出 `p%40ss%3Aw%2Frd`。

### 复用 sub2api 的 PostgreSQL

可以使用 sub2api 已有的 PostgreSQL 服务器，但**一定要单独建库**，这样本应用的表不会和 sub2api 的混在一起，
本应用的迁移也永远不会碰 sub2api 的数据：

```sql
CREATE ROLE sub2api_ticket LOGIN PASSWORD 'REPLACE_ME';
CREATE DATABASE sub2api_ticket OWNER sub2api_ticket;
```

然后在 `docker-compose.postgres.yml` 里删除 `db` 服务、`depends_on` 段和 `pgdata` 卷，并设置
`DATABASE_URL: postgres://sub2api_ticket:<密码>@<postgres 主机>:5432/sub2api_ticket`。应用容器必须能访问
这个主机（例如与 sub2api 的数据库在同一个 Docker 网络）。请把这个库与 sub2api 的库分开备份。

## S3 兼容存储（S3、R2、OSS、MinIO）

默认情况下，附件和应用内备份存放在本地磁盘的 `/data` 下（`tickets-data` 卷）。要改用对象存储，取消
compose 文件里 `STORAGE_DRIVER` / `S3_*` 那一段的注释，并在 `.env` 里填写 `S3_*`，例如：

```ini
S3_ENDPOINT=https://<账号 ID>.r2.cloudflarestorage.com
S3_BUCKET=sub2api-ticket-attachments
S3_REGION=auto
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_FORCE_PATH_STYLE=true
```

compose 文件里每一行 `S3_*` 都从 `.env` 读取取值。`.env` 没有设置时，`S3_ENDPOINT`、`S3_BUCKET`、`S3_REGION`
和 `S3_FORCE_PATH_STYLE` 使用 `:-` 后面写的默认值；其中端点的默认值 `https://s3.example.com` 只是占位符，
所以 `S3_ENDPOINT` 一定要设置。bucket **必须私有**：图片只通过带签名的地址提供，备份也存放在它的
`backups/` 下。

| 服务商 | `S3_ENDPOINT` | `S3_REGION` | `S3_FORCE_PATH_STYLE` |
| --- | --- | --- | --- |
| Cloudflare R2 | `https://<账号 ID>.r2.cloudflarestorage.com` | `auto` | `true` |
| 阿里云 OSS | `https://oss-cn-hangzhou.aliyuncs.com` | `oss-cn-hangzhou` | `false` |
| AWS S3 | `https://s3.us-east-1.amazonaws.com` | `us-east-1` | `true` |
| MinIO | `https://minio.example.com` | `us-east-1`（或你的 MinIO region） | `true` |

密钥需要对象的读、写、删权限，以及 `s3:ListBucket`（或 bucket 级 HEAD）：`/healthz` 会检查 bucket。请为
bucket 开启版本控制或复制：见[备份与恢复](../backup-restore.md#附件存储的版本控制与复制)。

已有的部署从本地磁盘切换到 S3 时，文件不会自动搬过去：请先把 `/data/attachments/` 下的全部内容（`att/…` 和
`backups/…`）按相同的 key 复制到 bucket 里。

## 备份

- **应用内备份**：**设置 → 备份**，默认每天一次。使用本地存储时，它们和数据库在同一个卷里：请定期下载到
  别处。详细说明和恢复命令见[备份与恢复](../backup-restore.md)：

  ```sh
  docker compose run --rm app sub2api-ticket --help
  ```

- **整个卷**（SQLite 数据库和本地附件）。先停止应用，得到一致的副本：

  ```sh
  docker compose stop app
  docker run --rm -v sub2api-ticket_tickets-data:/data -v "$PWD":/backup busybox \
    tar czf /backup/tickets-data-$(date +%F).tgz -C /data .
  docker compose start app
  ```

  卷名是 `<项目名>_tickets-data`（用 `docker volume ls` 查看）。恢复时用同样的方式把文件解压（`tar xzf`）
  到一个空卷里。
- **PostgreSQL 配置**：用 `pg_dump` 备份数据库（见[平台自带的能力](../backup-restore.md#平台自带的能力)），
  **同时**备份 `tickets-data` 卷，里面有本地附件和应用内备份。

## 升级

1. 阅读新版本的 [UPGRADING](../../UPGRADING.md)，并先做一次备份。
2. 把 `.env` 里的 `TICKET_VERSION` 改成新版本，然后：

   ```sh
   docker compose pull
   docker compose up -d
   ```

   从源码构建时：`git fetch --tags && git checkout vX.Y.Z`，然后 `docker compose up -d --build`。
3. 容器启动时执行迁移；查看 `docker compose logs app` 和 `/healthz`。

使用 PostgreSQL 配置时，每条命令都加 `-f docker-compose.postgres.yml`。

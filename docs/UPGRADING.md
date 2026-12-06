# Upgrading

- [English](#p1--p2-image-attachments)
- [中文](#p1--p2图片附件)

## P1 → P2 (image attachments)

P2 adds image attachments (PNG / JPEG / WebP / GIF) to tickets and replies. Database migrations
(`0003_attachments`) run automatically on start (Docker) or as part of `deploy:cf` (Cloudflare).
There are no breaking API changes for existing clients.

### Cloudflare Workers

Do these **before** running `pnpm --filter @sub2api-ticket/server deploy:cf`:

1. Create the private attachments bucket:

   ```sh
   wrangler r2 bucket create sub2api-ticket-attachments
   ```

   Keep it private: no public access, no custom domain. Files are only served through signed
   `/api/files` URLs.
2. Make sure your `wrangler.jsonc` has the `r2_buckets` block (copy it from
   `packages/server/wrangler.jsonc` if you keep your own copy):

   ```jsonc
   "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "sub2api-ticket-attachments" }],
   ```

   Without it the Worker answers `/api/*` and `/healthz` with `503 STORAGE_UNAVAILABLE` and logs
   `R2 binding ATTACHMENTS is not configured`.
3. A cron trigger was added (`"triggers": { "crons": ["*/15 * * * *"] }`). It deletes uploads that
   were never attached to a message after 48 hours. Keep it in your config.
4. Workers have 128 MB of memory and each upload is processed in memory: keep the admin setting
   **Max size per image** at 10 MB or less (the default is 10 MB).

### Docker

- New optional environment variables. The defaults store attachments on the local disk, so an
  existing `.env` keeps working unchanged:

  | Variable | Default | Notes |
  | --- | --- | --- |
  | `STORAGE_DRIVER` | `local` | `local` or `s3` |
  | `STORAGE_DIR` | `/data/attachments` in the image | local driver only |
  | `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | – | required when `STORAGE_DRIVER=s3` |
  | `S3_REGION` | `auto` | `auto` is for Cloudflare R2 only; AWS and OSS need the real region |
  | `S3_FORCE_PATH_STYLE` | `true` | MinIO / R2: `true`; Alibaba Cloud OSS: `false` |

  Examples: Alibaba Cloud OSS — `S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com`,
  `S3_REGION=oss-cn-hangzhou`, `S3_FORCE_PATH_STYLE=false`. AWS S3 —
  `S3_ENDPOINT=https://s3.us-east-1.amazonaws.com`, `S3_REGION=us-east-1`. The bucket must be
  private. `/healthz` checks it with HEAD bucket, so the key needs `s3:ListBucket` (or bucket-level
  HEAD) permission besides object get/put/delete.
- With the local driver, attachments live under `/data/attachments`, inside the same `/data` volume
  as the SQLite database. **Back up the whole `/data` volume** (see the comments at the end of
  `docker-compose.yml`).
- `docker-compose.postgres.yml` now also mounts a `tickets-data` volume at `/data` for local
  attachments. `docker compose up -d` creates it; back it up together with the PostgreSQL data.
- Reverse proxies in front of the app must accept request bodies at least as large as the
  configured max image size (default 10 MB, at most 25 MB). For nginx:

  ```nginx
  client_max_body_size 26m;
  ```

  Otherwise uploads fail with `413` from the proxy (the app shows "file too large").

---

## P1 → P2：图片附件

P2 为工单和回复增加了图片附件（PNG / JPEG / WebP / GIF）。数据库迁移（`0003_attachments`）在
Docker 启动时自动执行，Cloudflare 上由 `deploy:cf` 执行。对现有客户端没有不兼容的 API 变更。

### Cloudflare Workers

以下步骤必须在运行 `pnpm --filter @sub2api-ticket/server deploy:cf` **之前**完成：

1. 创建私有的附件 bucket：

   ```sh
   wrangler r2 bucket create sub2api-ticket-attachments
   ```

   bucket 必须私有：不要开公共访问，不要绑定自定义域名。文件只通过带签名的 `/api/files` 链接提供。
2. 确认 `wrangler.jsonc` 里有 `r2_buckets` 配置（如果你维护自己的配置文件，从
   `packages/server/wrangler.jsonc` 复制）：

   ```jsonc
   "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "sub2api-ticket-attachments" }],
   ```

   缺少它时，Worker 对 `/api/*` 和 `/healthz` 返回 `503 STORAGE_UNAVAILABLE`，并记录日志
   `R2 binding ATTACHMENTS is not configured`。
3. 新增了定时触发器（`"triggers": { "crons": ["*/15 * * * *"] }`），用于删除上传后 48 小时仍未被
   任何消息引用的附件。请保留这项配置。
4. Workers 内存只有 128 MB，每次上传都在内存中处理：管理后台的「单张图片大小上限」请设为
   10 MB 或更小（默认就是 10 MB）。

### Docker

- 新增可选环境变量。默认把附件存到本地磁盘，现有 `.env` 无需修改：

  | 变量 | 默认值 | 说明 |
  | --- | --- | --- |
  | `STORAGE_DRIVER` | `local` | `local` 或 `s3` |
  | `STORAGE_DIR` | 镜像内为 `/data/attachments` | 仅 local 驱动 |
  | `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` | – | `STORAGE_DRIVER=s3` 时必填 |
  | `S3_REGION` | `auto` | `auto` 只适用于 Cloudflare R2；AWS 和阿里云 OSS 必须填真实 region |
  | `S3_FORCE_PATH_STYLE` | `true` | MinIO / R2 用 `true`；阿里云 OSS 用 `false` |

  示例：阿里云 OSS —— `S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com`、
  `S3_REGION=oss-cn-hangzhou`、`S3_FORCE_PATH_STYLE=false`。AWS S3 ——
  `S3_ENDPOINT=https://s3.us-east-1.amazonaws.com`、`S3_REGION=us-east-1`。bucket 必须私有。
  `/healthz` 用 HEAD bucket 检查存储，因此密钥除了对象的读/写/删权限外，还需要 `s3:ListBucket`
  （或 bucket 级 HEAD）权限。
- 使用 local 驱动时，附件保存在 `/data/attachments`，和 SQLite 数据库在同一个 `/data` 卷里。
  **请备份整个 `/data` 卷**（方法见 `docker-compose.yml` 末尾的注释）。
- `docker-compose.postgres.yml` 现在也把 `tickets-data` 卷挂载到 `/data`，用于存放本地附件。
  `docker compose up -d` 会自动创建它；请和 PostgreSQL 数据一起备份。
- 应用前面的反向代理必须允许不小于「单张图片大小上限」的请求体（默认 10 MB，最大 25 MB）。
  nginx 示例：

  ```nginx
  client_max_body_size 26m;
  ```

  否则上传会被代理直接返回 `413`（页面提示「文件过大」）。

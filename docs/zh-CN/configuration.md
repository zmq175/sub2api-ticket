# 配置

[English](../configuration.md) · sub2api-ticket 是非 sub2api 官方项目。

只有少数几项通过环境变量设置：sub2api 的地址、本应用自己的地址、密钥，以及数据库和存储的连接参数。
其余一切（邮件、SLA、品牌、限额、备份、数据保留）都由管理员在应用后台配置。

## 环境变量

布尔型变量接受 `true` / `false` / `1` / `0`，不区分大小写。留空表示使用默认值。

| 变量 | 必填 | 默认值 | 运行环境 | 用途 |
| --- | --- | --- | --- | --- |
| `SUB2API_BASE_URL` | 是 | – | 全部 | sub2api 的根地址，例如 `https://sub2api.example.com`。服务端只拿这个地址校验登录令牌（绝不使用请求里传来的地址），它也是唯一允许嵌入本应用的来源（`frame-ancestors`）。 |
| `PUBLIC_URL` | 是 | – | 全部 | 用户访问本应用的地址，例如 `https://tickets.example.com`。邮件里的链接、退订链接和 `Message-ID` 的主机名都用它。 |
| `APP_SECRET` | 是 | – | 全部 | 至少 32 个随机字符（`openssl rand -hex 32`）。用于签名会话、邮件链接、图片地址和备份下载链接，并加密保存的 SMTP 密码、Resend API Key、Turnstile 密钥和 sub2api 管理 API Key。**请在密码管理器里另存一份**：只有用同一个 `APP_SECRET` 才能连同密钥一起恢复备份（见[备份与恢复](backup-restore.md#app_secret-与---drop-secrets)）。 |
| `DB_DRIVER` | 是（Node） | Docker 镜像内为 `sqlite` | Node | `sqlite` 或 `postgres`。Workers 固定使用 D1（`d1`，由 Worker 自己设置）。 |
| `SQLITE_PATH` | 否 | `./data/tickets.db`（镜像内 `/data/tickets.db`） | Node | SQLite 数据库文件。 |
| `DATABASE_URL` | `postgres` 时必填 | – | Node | `postgres://用户名:密码@主机:5432/库名`。密码里的特殊字符要做 URL 编码（见 [Docker](deploy/docker.md#postgresql)）。 |
| `STORAGE_DRIVER` | 否 | `local` | Node | `local` 或 `s3`。Workers 固定使用 R2（`r2`，通过 `ATTACHMENTS` 绑定）。 |
| `STORAGE_DIR` | 否 | `./data/attachments`（镜像内 `/data/attachments`） | Node | `local` 驱动的目录：附件在 `att/` 下，应用内备份在 `backups/` 下。 |
| `S3_ENDPOINT` | `s3` 时必填 | – | Node | S3 接口地址，例如 `https://<账号 ID>.r2.cloudflarestorage.com` 或 `https://oss-cn-hangzhou.aliyuncs.com`。 |
| `S3_BUCKET` | `s3` 时必填 | – | Node | bucket 名称。bucket 必须私有。 |
| `S3_ACCESS_KEY_ID` | `s3` 时必填 | – | Node | Access Key。需要对象的读、写、删权限，以及 `s3:ListBucket`（或 bucket 级 HEAD：`/healthz` 会检查 bucket）。 |
| `S3_SECRET_ACCESS_KEY` | `s3` 时必填 | – | Node | Secret Key。 |
| `S3_REGION` | 否 | `auto` | Node | `auto` 只适用于 Cloudflare R2。AWS 和阿里云 OSS 必须填真实 region（`us-east-1`、`oss-cn-hangzhou`）。 |
| `S3_FORCE_PATH_STYLE` | 否 | `true` | Node | MinIO 和 R2 用 `true`；阿里云 OSS 用 `false`。 |
| `PORT` | 否 | `8080` | Node | HTTP 端口。 |
| `BOOTSTRAP_ADMIN_EMAILS` | 否 | 空 | 全部 | 逗号分隔的邮箱，这些用户在这里始终是管理员。填写前请先看[谁是管理员](#谁是管理员)。 |
| `TRUST_PROXY` | 否 | `false` | Node | 从 `X-Forwarded-For` 取客户端地址。只在反向代理后面使用，见[下文](#反向代理后面trust_proxy)。Workers 上忽略。 |
| `LOG_LEVEL` | 否 | `info` | 全部 | `debug`、`info`、`warn` 或 `error`。日志是 JSON 行，令牌和密钥已脱敏。 |
| `WORKERS_PLAN` | 否 | `free` | Workers | `free` 或 `paid`，即你的 Workers 套餐。`paid`：一次 cron 调用就跑完整个备份（而不是每 5 分钟走一小步），管理员创建备份后立即开始。Free 套餐请保持 `free`，一次跑完会超出它的限制。 |
| `SCHEDULER_INTERVAL_MS` | 否 | `60000` | Node | 进程内定时任务的间隔。保持默认即可，其他取值用于测试。Workers 用 Cron 触发器。 |

`WEB_DIST`（Node，默认 `./web`，镜像内为 `/app/web`）指向构建好的前端（`packages/web/dist`）。它只在
服务启动时读取，不属于上表校验的配置。

**Cloudflare Workers 上**只读取 `SUB2API_BASE_URL`、`PUBLIC_URL`、`BOOTSTRAP_ADMIN_EMAILS`（vars）、
`APP_SECRET`（secret），以及可选的 `LOG_LEVEL` 和 `WORKERS_PLAN`。数据库、存储和 Cloudflare Email 来自
`wrangler.jsonc` 里的 `DB`、`ATTACHMENTS` 和 `EMAIL` 绑定，见 [Cloudflare](deploy/cloudflare.md)。

备份命令行和 Cloudflare 备份脚本使用同样的变量（每个命令只要求它用到的那些），另有几个自己的变量，
见[备份与恢复](backup-restore.md#各命令需要的环境变量)。

## 首次运行

1. **从 sub2api 打开应用。** 先添加菜单项（[sub2api 菜单](sub2api-menu.md)）。本应用没有登录页：用户从
   sub2api 进入时带着令牌，令牌会被换成一个 12 小时的会话。
2. **管理员。** 见[谁是管理员](#谁是管理员)。然后在 **团队** 中添加客服。
3. **分类。** 迁移 `0002_default_category` 会创建一个分类"一般问题 / General"。可以在 **分类** 中改名或新增。
4. **常规设置。** 在 **设置 → 常规** 中设置站点名称、Logo、主题色、默认语言；在配置营业时间之前先设好
   时区。
5. **邮件。** 邮件默认关闭，由管理员在 **设置 → 邮件设置** 中开启（SMTP、Resend，Workers 上还可以用
   Cloudflare Email）。可以在该页面发送测试邮件。详见
   [UPGRADING：开启邮件](../UPGRADING.md#开启邮件)。
6. **备份。** 定时备份默认开启（每天 03:00，按常规设置里的时区）。定时备份只在该时间之后的 2 小时内开始，
   所以部署当天如果已经晚于这个时段，第一次定时备份在第二天执行。请检查 **设置 → 备份**，并把
   `APP_SECRET` 妥善保存：见[备份与恢复](backup-restore.md)。

### 谁是管理员

- **sub2api 管理员在这里自动成为管理员。** 角色在每次登录时从 sub2api 读取，所以 sub2api 里的变化在
  用户下次进入时生效（会话最长 12 小时）。
- **其他人由管理员在 团队 中添加**，可设为客服或管理员。优先填写 **sub2api 用户 ID** 而不是邮箱：对方
  第一次进入时，成员会与这个 sub2api 账号关联。
- **`BOOTSTRAP_ADMIN_EMAILS`** 会让列出的邮箱成为管理员，不论其在 sub2api 中的角色。**只填 sub2api 已经
  验证过的邮箱**：匹配的是 sub2api 资料里的邮箱，如果你的 sub2api 允许不验证邮箱就注册，任何用列出的
  地址注册的人都会在这里成为管理员。能由 sub2api 管理员来设置团队时，请留空。

## 反向代理后面（`TRUST_PROXY`）

按 IP 的限流（邮件链接和退订这两个无需登录的接口）以客户端地址为键。在 Node / Docker 上，应用看到的是
直接连接它的那一方的地址：

- **部署在反向代理后面时，设置 `TRUST_PROXY=1`**，但只有当应用**只能**通过反向代理访问、且代理会把
  客户端地址追加到 `X-Forwarded-For`（nginx：`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`）
  时才这样设置。应用会取最右边的一跳。不设置时，代理后面的所有客户端共用同一个限流桶。
- **客户端直接连接应用时不要设置**，否则客户端可以自己发送这个头来选择限流桶。
- Cloudflare Workers 上该变量被忽略：客户端地址由 Cloudflare 提供。

代理还必须转发 `POST /unsubscribe`（RFC 8058 一键退订），并允许不小于图片大小上限的请求体，见
[Node](deploy/node.md#反向代理)。

## 为登录交换接口加限流

`POST /api/auth/exchange`（sub2api 令牌换会话）在应用里**没有按 IP 限流**。每次调用都会请求一次 sub2api
的 `/api/v1/user/profile`，所以大量伪造令牌的请求会变成对 sub2api 的大量请求。请在应用前面加限流：

- **nginx：**

  ```nginx
  limit_req_zone $binary_remote_addr zone=exchange:10m rate=30r/m;
  location = /api/auth/exchange {
      limit_req zone=exchange burst=10 nodelay;
      proxy_pass http://127.0.0.1:8080;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
  ```

- **Cloudflare**（自定义域名）：**Security → WAF → Rate limiting rules**，匹配
  `http.request.uri.path eq "/api/auth/exchange"` 且方法为 `POST`，例如每个 IP 每分钟 30 次，动作为
  Block。访问 `workers.dev` 地址的请求不经过你的域名的 WAF，需要这条规则时请使用自定义域名。

正常用户每次打开嵌入页面调用一次。

## 邮件

邮件在应用里配置，不用环境变量：

- 发信方式：**SMTP**（TLS 或 STARTTLS；不加密的 `none` 只在 Node / Docker 上提供，用于内网中继）、
  **Resend**、**Cloudflare Email**（Workers 付费套餐，`send_email` 绑定名为 `EMAIL`）。Workers 上 SMTP
  只能用 465 或 587 端口。
- 中英文模板在 **设置 → 模板**，带重试和重发的投递记录在 **设置 → 投递记录**。投递记录默认 90 天后
  清理（**设置 → 数据保留**）。
- `/healthz` 报告 `email: disabled | ok | failing`，建议接入监控。

详细行为（包括邮件深链接和吊销）见 [UPGRADING：P2 → P3](../UPGRADING.md#p2--p3邮件通知) 和
[吊销邮件链接](../UPGRADING.md#吊销邮件链接代替更换-app_secret)。

# Upgrading

- P2 → P3 (email notifications): [English](#p2--p3-email-notifications) · [中文](#p2--p3邮件通知)
- P1 → P2 (image attachments): [English](#p1--p2-image-attachments) · [中文](#p1--p2图片附件)

## P2 → P3 (email notifications)

P3 sends email when a ticket changes: new ticket, user reply, agent reply, information requested,
resolved and assigned. The database migration (`0004_email`) runs automatically on start (Docker /
Node) or as part of `deploy:cf` (Cloudflare). There are no breaking API changes and **no new
required environment variables**: email is configured in the admin UI and is **off until an admin
turns it on**. While it is off nothing is queued, so turning it on later does not send a backlog of
old notifications.

### Turning email on

As an admin open **Email → Settings**:

1. Pick a provider and fill in the sender (from address, optional name and reply-to):
   - **SMTP**: host, port, encryption, user name and password. Encryption is `TLS` (implicit TLS,
     usually port 465), `STARTTLS` (usually 587) or `none`. `none` is offered on Node / Docker only
     and is meant for a relay on your internal network.
   - **Resend**: an API key.
   - **Cloudflare Email**: Workers only, see below.

   The SMTP password and the Resend API key are stored encrypted with a key derived from
   `APP_SECRET`; the page only shows whether one is set. Changing the SMTP host or user name
   without typing the password again removes the saved password (so it is never sent to a host it
   was not entered for): enter it again in the same save.
2. Tick **Enable email notifications**, save, then use **Send test email**. The test is sent
   synchronously and shows the provider's error message if it fails.
3. Check the notification settings on the same page: deep links (below), the coalescing window
   (default 120 s, 0–600: several changes to one ticket for one recipient inside the window become
   one email), the site name, the "open in site" URL (defaults to `SUB2API_BASE_URL`) and the
   default language for users who never chose one.

Templates (Chinese and English) are under **Email → Templates**; **Email → Delivery log** shows every
queued mail with its status, and failed mails can be re-sent there, one by one or all at once with
**Resend all failed**. Failed deliveries are retried with back-off (6 attempts over about an hour);
permanent errors for one message (for example the recipient is rejected with SMTP 550) are not
retried. Configuration problems (wrong SMTP password or API key, TLS or certificate errors, an
unreachable server, a secret that can no longer be decrypted) do not fail any mail: delivery
**pauses**, the waiting mails keep their attempts, the delivery log shows the error on the mail that
hit it, and sending resumes on its own within a minute of the settings being fixed. Mail that is
still undelivered 14 days after it was queued is not sent any more: it is marked failed with
"expired" (the access links in it have expired too). It can still be re-sent from the delivery log;
the sign-in-free link in it then no longer works, and the recipient is offered "Open in site"
instead. Agents and admins choose which notifications they get under **Notification
preferences**; requesters use the checkbox on a ticket or the unsubscribe link in the mail.
"Resolved" mails are always sent.

`/healthz` now reports `email: disabled | ok | failing`; it never changes `ok` or the status code.
`failing` means mail is not going out: the last delivery attempt failed (and none succeeded since),
the settings cannot be used (for example after `APP_SECRET` changed), or a mail has been due for
more than 10 minutes without being sent (no scheduler is running: see the cron note below). Point
your monitoring at it.

`PUBLIC_URL` must be the address your users reach this app at: it is used for the links in every
mail, for the unsubscribe link and as the host part of `Message-ID`.

### Cloudflare Workers

- **Cron**: P3 runs notification mail every minute. Replace the P2 trigger
  (`"crons": ["*/15 * * * *"]`) with **two** triggers:

  ```jsonc
  "triggers": { "crons": ["* * * * *", "*/15 * * * *"] },
  ```

  `"* * * * *"` coalesces and delivers mail; `"*/15 * * * *"` deletes orphaned uploads and expired
  rate-limit rows. They are separate because a Workers Free invocation may run at most 50 D1
  queries; each trigger stays inside that budget. 1,440 + 96 scheduled runs a day fit easily in the
  Free plan.

  **After deploying, check that both triggers are there** (Cloudflare dashboard → your Worker →
  Settings → Triggers → Cron Triggers, or the `triggers` line printed by `wrangler deploy`). A
  deployment that kept only the old `*/15` trigger queues mail but never sends it. Once email is on,
  `GET /healthz` shows `"email": "failing"` when mail is stuck like this (a mail has been due for
  more than 10 minutes), so you can also verify by sending a test notification and checking that
  `/healthz` stays `"ok"`.
- **SMTP on Workers** can only use port **465** (`TLS`) or **587** (`STARTTLS`). `none` is not
  available, and port 25 is blocked by the platform; the settings page refuses both when you save.
- **Cloudflare Email** (provider "Cloudflare Email") needs a **Workers paid plan**:
  1. Add the binding to `wrangler.jsonc` (it is already there, commented out):

     ```jsonc
     "send_email": [{ "name": "EMAIL" }],
     ```

  2. Onboard your sending domain: `wrangler email sending enable <domain>`.
  3. Deploy, then pick "Cloudflare Email" in **Email → Settings**. The from address must be on the
     onboarded domain. The option stays disabled while the `EMAIL` binding is missing.
- The `TRUST_PROXY` variable (below) is ignored on Workers: the client address comes from
  Cloudflare.

### Docker / Node

- Nothing to add to `.env`. Email runs on the in-process scheduler (once a minute).
- The server needs outbound access to your SMTP server's port (or to `api.resend.com:443` for
  Resend).
- **Behind a reverse proxy, set `TRUST_PROXY=1`.** Per-IP rate limits (the unsubscribe and email
  link endpoints, which need no login) are keyed on the client address. Without `TRUST_PROXY` the
  app sees the proxy's address, so every client behind the proxy shares one rate-limit bucket.
  - Set `TRUST_PROXY=1` on Node / Docker only when the app is reachable *solely* through a reverse
    proxy that appends the client address to `X-Forwarded-For` (for example nginx
    `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`).
  - Leave it unset when clients connect directly. Otherwise they can choose their own rate-limit
    bucket.
  - On Cloudflare Workers it is ignored.

  Both compose files contain the line commented out.
- The proxy must pass `POST /unsubscribe` through to the app: mail clients use it for RFC 8058
  one-click unsubscribe.

### Deep links in emails

Every notification links straight to its ticket with a signed access code
(`/t/<number>?k=…` for requesters, `/agent/t/<number>?k=…` for agents and admins), so recipients can
read and answer the ticket without going through sub2api first.

- A code is valid for **14 days**, for **one ticket and one recipient**. Opening it removes `k` from
  the address bar and starts a restricted session of at most **12 hours** (never longer than the code
  itself). That session can only view this ticket, post public replies with images and read the
  category names. Everything else (other tickets, closing the ticket, internal notes, status changes,
  admin pages) answers `403 SCOPE_RESTRICTED` and is hidden in the UI. Staff who need the full
  workbench use **Open in site**.
- **Turning deep links off**: **Email → Settings → Notification settings**, untick **Use sign-in-free
  deep links in emails**, save. From then on mails link to the "open in site" URL, and opening an
  existing link (or using a restricted session) shows "links are turned off" with an **Open in site**
  button.
- **This is a pause, not a revocation.** Turning the setting back on makes every code that has not
  expired work again (up to 14 days after it was mailed), and restricted sessions that have not
  expired work again too (up to 12 hours).
- **To revoke every link for good, rotate `APP_SECRET`** (`wrangler secret put APP_SECRET` on
  Workers; change it in `.env` and recreate the container on Docker). This also:
  - signs everyone out: all sessions, ordinary and restricted, become invalid. Users of the
    embedded app just reload sub2api;
  - invalidates every mailed ticket link and unsubscribe link, including mails still waiting in the
    delivery log;
  - makes the stored SMTP password and Resend API key unreadable (they are encrypted with a key
    derived from `APP_SECRET`). Mail delivery pauses, `/healthz` shows `"email": "failing"`
    and the log says `email secret cannot be opened
    (APP_SECRET changed?)`. **Re-enter the password or API key** in **Email → Settings** and save
    (the page still shows "set", because the old encrypted value is still stored). Queued mail is
    then delivered. Cloudflare Email has no stored secret and is not affected.

---

## P2 → P3：邮件通知

P3 会在工单变化时发邮件：新工单、用户回复、客服回复、请求补充信息、已解决、被分配。数据库迁移
（`0004_email`）在 Docker / Node 启动时自动执行，Cloudflare 上由 `deploy:cf` 执行。没有不兼容的 API
变更，也**没有新增必填环境变量**：邮件在管理后台配置，**管理员开启之前一直是关闭的**。关闭期间不会
记录任何通知，所以日后开启时不会补发一大批旧邮件。

### 开启邮件

管理员打开 **邮件 → 设置**：

1. 选择发信方式，填写发件人（发件人地址，可选的发件人名称和回复地址）：
   - **SMTP**：主机、端口、加密方式、用户名和密码。加密方式有 `TLS`（隐式 TLS，常用 465 端口）、
     `STARTTLS`（常用 587）和 `none`。`none` 只在 Node / Docker 上提供，仅用于内网中继。
   - **Resend**：填写 API Key。
   - **Cloudflare Email**：仅限 Workers，见下文。

   SMTP 密码和 Resend API Key 用从 `APP_SECRET` 派生的密钥加密存储，页面上只显示"已设置"与否。
   修改 SMTP 主机或用户名而没有重新输入密码时，已保存的密码会被清除（密码不会被发往并非为它填写的
   主机）：请在同一次保存时重新输入密码。
2. 勾选 **启用邮件通知** 并保存，然后点 **发送测试邮件**。测试邮件同步发送，失败时会显示发信服务
   返回的原因。
3. 检查同一页面的通知设置：深链接（见下文）、合并窗口（默认 120 秒，可设 0–600：同一收件人在窗口内
   收到的同一工单的多次变化合并成一封）、站点名称、"站内打开地址"（默认是 `SUB2API_BASE_URL`），
   以及没有选过语言的用户使用的默认语言。

中英文模板在 **邮件 → 模板** 中编辑；**邮件 → 投递记录** 列出每封排队的邮件及其状态，发送失败的
可以在这里逐封重发，也可以点 **全部失败重发** 一次重新排队。投递失败会退避重试（共 6 次，约一小时
内）；针对单封邮件的永久性错误（例如收件人被 SMTP 550 拒绝）不重试。配置问题（SMTP 密码或 API Key
错误、TLS 或证书错误、服务器连不上、密钥无法解密）不会让任何邮件失败：投递会**暂停**，排队的邮件
不消耗重试次数，投递记录里遇到错误的那封会显示原因；配置修好后一分钟内自动恢复发送。排队超过 14 天仍未送达的邮件不再发送，标为失败并注明
"expired"（其中的访问链接也已过期）；它仍可在投递记录里重发，但里面的免登录链接已失效，收件人会
看到"在站内打开"按钮。客服和管理员在 **通知偏好** 中选择接收
哪些通知；提交人可以用工单页上的勾选框或邮件里的退订链接。"已解决"邮件始终发送。

`/healthz` 新增 `email: disabled | ok | failing`，它不影响 `ok` 和状态码。`failing` 表示邮件发不
出去：最近一次投递失败（且之后没有成功过）、配置无法使用（例如更换了 `APP_SECRET`），或者有邮件
到期超过 10 分钟仍未发送（没有定时任务在运行，见下文的触发器说明）。建议把它接入监控。

`PUBLIC_URL` 必须是用户实际访问本应用的地址：每封邮件里的链接、退订链接以及 `Message-ID` 的主机名
都用它。

### Cloudflare Workers

- **定时触发器**：P3 每分钟处理一次通知邮件。把 P2 的触发器（`"crons": ["*/15 * * * *"]`）换成
  **两个**：

  ```jsonc
  "triggers": { "crons": ["* * * * *", "*/15 * * * *"] },
  ```

  `"* * * * *"` 负责合并和投递邮件；`"*/15 * * * *"` 负责删除孤立的上传文件和过期的限流记录。
  分成两个是因为 Workers 免费套餐每次调用最多执行 50 次 D1 查询，每个触发器各自都在这个额度内。
  每天 1440 + 96 次定时调用，免费套餐完全够用。

  **部署后请确认两个触发器都在**（Cloudflare 控制台 → 你的 Worker → Settings → Triggers → Cron
  Triggers，或看 `wrangler deploy` 输出的 `triggers` 一行）。只保留旧的 `*/15` 触发器时，邮件会
  排队但永远不会发出。开启邮件后，如果邮件这样卡住（有邮件到期超过 10 分钟未发送），
  `GET /healthz` 会显示 `"email": "failing"`；也可以触发一封测试通知，确认 `/healthz` 保持 `"ok"`。
- **Workers 上的 SMTP** 只能用 **465**（`TLS`）或 **587**（`STARTTLS`）端口。Workers 上不提供 `none`，
  平台也禁止连接 25 端口；设置页面保存时会拒绝这两种配置。
- **Cloudflare Email**（发信方式选"Cloudflare Email"）需要 **Workers 付费套餐**：
  1. 在 `wrangler.jsonc` 中加入绑定（模板里已有这一行，取消注释即可）：

     ```jsonc
     "send_email": [{ "name": "EMAIL" }],
     ```

  2. 接入发信域名：`wrangler email sending enable <域名>`。
  3. 部署后在 **邮件 → 设置** 中选择"Cloudflare Email"。发件人地址必须属于已接入的域名。缺少
     `EMAIL` 绑定时该选项不可选。
- 下文的 `TRUST_PROXY` 在 Workers 上无效：客户端地址由 Cloudflare 提供。

### Docker / Node

- `.env` 无需新增任何变量。邮件由进程内的定时任务处理（每分钟一次）。
- 服务器需要能访问 SMTP 服务器的端口（使用 Resend 时为 `api.resend.com:443`）。
- **部署在反向代理后面时，请设置 `TRUST_PROXY=1`。** 按 IP 的限流（退订和邮件链接这两个无需登录的
  接口）以客户端地址为键。不设置 `TRUST_PROXY` 时应用看到的是代理的地址，代理后面的所有客户端会共用
  同一个限流桶。
  - 只有当应用**只能**通过反向代理访问、且代理会把客户端地址追加到 `X-Forwarded-For`（例如 nginx
    `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`）时，才在 Node / Docker 上设置
    `TRUST_PROXY=1`。
  - 客户端直接连接应用时不要设置，否则客户端可以自己伪造 IP、选择限流桶。
  - 在 Cloudflare Workers 上该变量被忽略。

  两个 compose 文件里都有这一行（已注释）。
- 代理必须把 `POST /unsubscribe` 转发给应用：邮件客户端用它实现 RFC 8058 一键退订。

### 邮件中的深链接

每封通知都直接链接到对应工单，并带有签名访问码（提交人是 `/t/<编号>?k=…`，客服和管理员是
`/agent/t/<编号>?k=…`），收件人不必先进入 sub2api 就能查看和回复这张工单。

- 访问码有效期 **14 天**，只对**一张工单、一个收件人**有效。打开后地址栏里的 `k` 会被去掉，并建立
  一个最长 **12 小时**（不超过访问码本身的有效期）的受限会话。受限会话只能查看这张工单、发公开回复
  （可带图片）和读取分类名称。其他操作（别的工单、关闭工单、内部备注、改状态、管理页面）一律返回
  `403 SCOPE_RESTRICTED`，界面上也不显示。需要完整工作台的客服请点 **在站内打开**。
- **关闭深链接**：**邮件 → 设置 → 通知设置**，取消勾选 **邮件中使用免登录深链接** 并保存。此后邮件里
  的链接改为"站内打开地址"；打开已发出的链接（或继续使用受限会话）会提示链接已关闭，并提供
  **在站内打开** 按钮。
- **这是暂停，不是作废。** 重新开启后，所有未过期的访问码（发出后 14 天内）重新可用，未过期的受限
  会话（12 小时内）也重新可用。
- **要永久作废所有链接，请更换 `APP_SECRET`**（Workers 上用 `wrangler secret put APP_SECRET`；
  Docker 上修改 `.env` 后重建容器）。这同时会：
  - 让所有人退出登录：普通会话和受限会话全部失效。嵌入 sub2api 使用的用户刷新 sub2api 页面即可；
  - 让所有已发出的工单链接和退订链接失效，包括投递记录里还在排队的邮件；
  - 让已保存的 SMTP 密码和 Resend API Key 无法解密（它们用从 `APP_SECRET` 派生的密钥加密）。邮件投递
    会暂停，`/healthz` 显示 `"email": "failing"`，日志里出现
    `email secret cannot be opened (APP_SECRET changed?)`。请在 **邮件 → 设置** 中
    **重新填写密码或 API Key** 并保存（页面仍显示"已设置"，因为旧的密文还在）。之后排队的邮件会继续
    投递。Cloudflare Email 没有保存密钥，不受影响。

---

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

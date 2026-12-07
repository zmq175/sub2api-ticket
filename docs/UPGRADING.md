# Upgrading

- P4 → P5 (backups, retention and releases, version 0.1.0): [English](#p4--p5-backups-retention-and-releases) · [中文](#p4--p5备份数据保留与发布)
- P3 → P4 (agent workspace): [English](#p3--p4-agent-workspace) · [中文](#p3--p4客服工作台)
- P2 → P3 (email notifications): [English](#p2--p3-email-notifications) · [中文](#p2--p3邮件通知)
- P1 → P2 (image attachments): [English](#p1--p2-image-attachments) · [中文](#p1--p2图片附件)

## P4 → P5 (backups, retention and releases)

P5 adds backups that work the same on every runtime, data retention, and the first numbered
release, **0.1.0**: multi-arch images on GHCR, a Cloudflare Workers bundle on each GitHub release
and a Deploy to Cloudflare button. Changes are listed in `CHANGELOG.md`.

The database migration (`0006_backup`) runs automatically on start (Docker / Node) or as part of the
deploy (Cloudflare). There are **no new environment variables** and **no new cron trigger** on
Workers: backups and retention run on the existing `*/5 * * * *` trigger. Read these before you
deploy:

1. **The first cleanup deletes old delivery records** (below).
2. **Scheduled backups start on their own**, at 03:00 by default: keep your `APP_SECRET` (below).
   A scheduled backup starts only within 2 hours after its time, so if you deploy between 03:00 and
   05:00 the first one starts within minutes; later in the day it runs the next morning.
3. **Docker: the compose files now name the GHCR image.** Until v0.1.0 is published, keep building
   with `docker compose up -d --build` (below).

### The delivery log is now kept for 90 days

New page **Settings → Retention** (admins). These are the retention settings and their defaults:

| Data | Default | Allowed |
| --- | --- | --- |
| Email delivery log (sent and failed mail, and their notification records) | **90 days** | 0 (forever) or 7–3650 days |
| Audit log | **0 (forever)** | 0 (forever) or 30–3650 days |
| Attachments of closed tickets | 0 (kept, off) | 0 or 30–3650 days after closing |

**The audit log is kept forever** unless you set a number of days.

Expired data is deleted a little at a time, **once an hour** (on the first 5-minute run of each
hour):

- Docker / Node: up to **500 rows per table per hour**, oldest first: about 12,000 rows per table a
  day;
- Cloudflare: up to **50 rows per table per hour**, about 1,200 rows per table a day. D1 Free allows
  only 100,000 rows written per day, and Cloudflare also counts the index entries a deleted row
  writes, so retention stays at roughly 4,000–15,000 rows written a day (about 3,900 measured on a
  local D1; the real figure will be checked on a deployed D1); see
  [D1 Free write budget](backup-restore.md#cloudflare-free-plan);
- up to **10 attachment files per hour** on Cloudflare (each is an R2 call inside a Free
  invocation's limits), about 240 a day; 100 per hour on Docker / Node.

So a large backlog drains over days, not at once: turning on **Attachments of closed tickets** on a
site with years of closed tickets, or a short delivery-log period on a busy one, keeps deleting for
days until it has caught up. On Cloudflare it takes about one day per 1,200 old rows of a table:
20,000 old delivery records take about 17 days, 100,000 about 12 weeks. Nothing else waits for it.

**The first cleanup after the upgrade deletes sent and failed mail records older than 90 days**,
within the first hour of the new version running (500 or, on Cloudflare, 50 rows per table per
hour, as above). Mail that is still waiting or being sent is never deleted. If you need those older records, copy the database before upgrading (P4 has no in-app
backup): copy the Docker volume or run `pg_dump`, or on Cloudflare note the time and use D1 Time
Travel (see [backup and restore](backup-restore.md#what-the-platforms-offer)). Right after the
upgrade you can set **Email delivery log** to 0 (forever) to stop further deletions.

### Backups

New page **Settings → Backups** (admins) and a `sub2api-ticket` command line for restoring. Read the
[backup and restore runbook](backup-restore.md); the essentials:

- **Scheduled backups are on by default**, daily at 03:00 in the time zone of **Settings →
  General**, keeping 30. A scheduled backup starts only within 2 hours after that time: on the day
  of the upgrade, if those 2 hours have passed, the first one runs the next day. They are stored in the attachment storage under `backups/` (the R2 bucket,
  the S3 bucket or `/data/attachments/backups` in Docker). Change or turn this off on the Backups
  page.
- **Save your `APP_SECRET`** in a password manager now. A backup restores with its encrypted
  secrets only under the same `APP_SECRET`; on Workers the dashboard cannot show it again.
- Backups contain personal data and the encrypted secrets; only admins can see and download them.
- **Restoring is done with the command line only** (`sub2api-ticket restore`, also inside the
  Docker image); Cloudflare has `scripts/cloudflare/restore.sh`.
- **On the Cloudflare Workers Free plan backups are best effort**: steps shrink when they run out of
  CPU, and large sites should back up with `scripts/cloudflare/backup.sh` (on Paid too, from a few
  hundred thousand rows); see [Cloudflare Free plan](backup-restore.md#cloudflare-free-plan). Leave
  attachments out of scheduled backups there. `restore.sh` refuses an import estimated at more
  than 90,000 rows written unless you add `--allow-large`: on Free the import would stop part-way.

### Docker: compose files use the GHCR image

Both compose files now have `image: ghcr.io/zmq175/sub2api-ticket:${TICKET_VERSION:-latest}` next to
`build: .`.

- **Until v0.1.0 is published**, the image does not exist yet: keep using
  `docker compose up -d --build`. A plain `docker compose up -d` would try to pull it.
- **From v0.1.0 on**, set `TICKET_VERSION=0.1.0` (or later) in `.env` and upgrade with
  `docker compose pull && docker compose up -d`. See [Docker](deploy/docker.md).

### Deleted attachments and attachment links

- An attachment deleted by the retention setting for closed tickets shows **"Attachment deleted
  under the data retention policy"** instead of the image. In the API its `url` and `expiresAt`
  are `null` and `purgedAt` holds the time; API clients must accept `url: null`. An image whose
  `url` is `null` while `purgedAt` is also `null` (links cannot be signed, see below) shows
  **"Image unavailable"** instead.
- **Image URLs now stop working together with email links.** They are signed for the current link
  generation, so **Revoke all email links** invalidates image URLs handed out before it **right
  away**, not up to about 15 minutes later (the gap described in P3 → P4 is closed). Image URLs
  issued before the upgrade stop working too; open pages fetch new ones on their own, or after a
  reload.

### Revoking email links: the new generation

**Revoke all email links** no longer adds 1 to the link generation: the new generation is
`max(previous + 1, now)`, where `now` is the current time in milliseconds. It still only goes up,
and links, link sessions and image URLs of every earlier generation stop working at once. The
message after revoking no longer shows the number (a 13-digit clock value); the audit log still
records it (`links.revoke`).

### A damaged email-link setting turns email links off

If the stored email-link setting (`links`) cannot be read, the app fails closed: email links,
link sessions and image URLs are all refused (and the server logs an error at most once an hour),
until an admin clicks **Revoke all email links**, which writes a fresh value and repairs it. (P4
accepted them in that case.) Meanwhile images in tickets show **"Image unavailable"**; nothing has
been deleted.

### Restoring a backup revokes email links

A restore stores a new link generation (the same rule as **Revoke all email links**), so every
email link, link session and image URL handed out before the restore stops working, including
those of the restored instance. New mail carries new links; users open tickets in sub2api as usual.
A restore also marks any in-app backup that is queued or running as failed ("superseded by
restore"), so that it cannot finish as an archive mixing data from before and after the restore.

### Other changes

- Docker / Node: on `SIGTERM` the server exits within 10 seconds even if a connection hangs.
- New ways to deploy on Cloudflare: the Deploy button and the release bundle
  ([Cloudflare](deploy/cloudflare.md)).
- New documentation: [configuration](configuration.md), deployment guides for
  [Cloudflare](deploy/cloudflare.md), [Docker](deploy/docker.md) and [Node](deploy/node.md),
  [the sub2api menu](sub2api-menu.md) and [backup and restore](backup-restore.md), each also in
  Chinese.

---

## P4 → P5：备份、数据保留与发布

P5 新增了在所有运行环境上都一样的备份、数据保留，以及第一个带版本号的发布 **0.1.0**：GHCR 上的多架构
镜像、每个 GitHub release 附带的 Cloudflare Workers 部署包，以及 Deploy to Cloudflare 按钮。变更列表见
`CHANGELOG.md`。

数据库迁移（`0006_backup`）在 Docker / Node 启动时自动执行，Cloudflare 上在部署时执行。**没有新增环境变量**，
Workers 上**也不需要新增 Cron 触发器**：备份和数据保留都复用已有的 `*/5 * * * *`。部署前请先看这几条：

1. **第一次清理会删除旧的投递记录**（见下文）。
2. **定时备份会自动开始**，默认每天 03:00：请保存好 `APP_SECRET`（见下文）。定时备份只在设定时间之后的
   2 小时内开始，所以在 03:00 到 05:00 之间部署时，第一次备份几分钟内就会开始；当天更晚部署时，要到第二天
   早上才执行。
3. **Docker：compose 文件现在写了 GHCR 镜像名。** 在 v0.1.0 发布之前，请继续用
   `docker compose up -d --build` 构建（见下文）。

### 投递记录现在保留 90 天

新页面 **设置 → 数据保留**（仅管理员）。保留设置及其默认值如下：

| 数据 | 默认 | 可选范围 |
| --- | --- | --- |
| 邮件投递记录（已发送和已失败的邮件及对应的通知记录） | **90 天** | 0（永久）或 7–3650 天 |
| 审计日志 | **0（永久）** | 0（永久）或 30–3650 天 |
| 已关闭工单的附件 | 0（保留，关闭） | 0 或关闭后 30–3650 天 |

**审计日志永久保留**，除非你设置了天数。

过期数据**每小时**删除一小批（在每小时的第一次 5 分钟任务里）：

- Docker / Node：每张表**每小时最多 500 行**，从最旧的开始：每张表每天约 12,000 行；
- Cloudflare：每张表**每小时最多 50 行**，每张表每天约 1,200 行。D1 Free 每天只允许写入 100,000 行，而删除
  一行时 Cloudflare 还把它改动的索引条目计入写入，所以数据保留每天大约写入 4,000–15,000 行（在本地 D1 上实测
  约 3,900 行；实际数字会在部署后的 D1 上核实）；见
  [D1 Free 的写入额度](zh-CN/backup-restore.md#cloudflare-free-plan)；
- Cloudflare 上附件文件**每小时最多 10 个**（每个都是一次 R2 调用，要留在 Free 单次调用的限制内），每天约
  240 个；Docker / Node 上每小时 100 个。

所以积压很多时要几天才能删完，而不是一次删光：在有多年已关闭工单的站点上开启 **已关闭工单的附件**，或在
繁忙的站点上把投递记录的保留期设得很短，都会连续删除好几天，直到追上为止。在 Cloudflare 上，一张表每 1,200
行过期数据约需一天：20,000 条旧投递记录约需 17 天，100,000 条约需 12 周。其他功能不会因此等待。

**升级后的第一次清理会删除 90 天之前的已发送和已失败邮件记录**，在新版本运行后的第一个小时内执行（如上，
每张表每小时 500 行，Cloudflare 上 50 行）。还在排队或正在发送的邮件永远不会被删除。如果需要保留这些旧
记录，请在升级前复制数据库（P4 没有应用内备份）：复制 Docker 卷或执行 `pg_dump`；Cloudflare 上记下时间，
之后可用 D1 Time Travel（见
[备份与恢复](zh-CN/backup-restore.md#平台自带的能力)）。升级后立即把 **邮件投递记录** 设为 0（永久）可以阻止后续的删除。

### 备份

新页面 **设置 → 备份**（仅管理员），以及用于恢复的 `sub2api-ticket` 命令行。请阅读
[备份与恢复手册](zh-CN/backup-restore.md)，要点如下：

- **定时备份默认开启**，每天 03:00（按 **设置 → 常规** 里的时区），保留 30 份。定时备份只在该时间之后的
  2 小时内开始：升级当天如果已经过了这 2 小时，第一次定时备份在第二天执行。备份存放在附件存储的
  `backups/` 下（R2 bucket、S3 bucket，Docker 中为 `/data/attachments/backups`）。可以在备份页面修改或关闭。
- **现在就把 `APP_SECRET` 另存到密码管理器。** 只有用同一个 `APP_SECRET` 才能连同加密的密钥一起恢复备份；
  Workers 控制台里无法再查看它。
- 备份包含个人信息和加密后的密钥，只有管理员能查看和下载。
- **恢复只能用命令行**（`sub2api-ticket restore`，Docker 镜像里也有）；Cloudflare 上用
  `scripts/cloudflare/restore.sh`。
- **在 Cloudflare Workers Free 计划上，备份是尽力而为的**：CPU 不够时每步会变小，大站点请用
  `scripts/cloudflare/backup.sh` 备份（从几十万行起，Paid 上也一样），见
  [Cloudflare Free 计划](zh-CN/backup-restore.md#cloudflare-free-plan)。在 Free 上，定时备份不要包含附件。
  估算写入超过 90,000 行的导入，`restore.sh` 会拒绝执行，除非加 `--allow-large`：在 Free 上这样的导入会中途停止。

### Docker：compose 文件使用 GHCR 镜像

两个 compose 文件现在都在 `build: .` 旁边写了
`image: ghcr.io/zmq175/sub2api-ticket:${TICKET_VERSION:-latest}`。

- **在 v0.1.0 发布之前**，这个镜像还不存在：请继续使用 `docker compose up -d --build`。直接
  `docker compose up -d` 会尝试去拉取它。
- **从 v0.1.0 起**，在 `.env` 里设置 `TICKET_VERSION=0.1.0`（或更新的版本），升级时执行
  `docker compose pull && docker compose up -d`。见 [Docker](zh-CN/deploy/docker.md)。

### 被删除的附件与附件链接

- 按"已关闭工单的附件"保留设置删除的附件，不再显示图片，而是显示**"附件已按保留策略删除"**。在 API 中它的
  `url` 和 `expiresAt` 为 `null`，`purgedAt` 为删除时间；API 客户端必须能处理 `url: null`。`url` 为 `null`
  而 `purgedAt` 也为 `null` 的图片（无法签发链接，见下文）则显示**"图片暂时无法显示"**。
- **图片地址现在会随邮件链接一起失效。** 图片地址按当前的链接代际签名，所以 **吊销所有邮件链接** 会让之前
  发出的图片地址**立即**失效，而不是最多约 15 分钟之后（P3 → P4 中说明的缺口已经补上）。升级前签发的图片
  地址也会失效；已打开的页面会自动获取新地址，或在刷新后恢复。

### 吊销邮件链接：新的代际

**吊销所有邮件链接** 不再把链接代际加一：新代际为 `max(原值 + 1, now)`，其中 `now` 是当前时间（毫秒）。
代际仍然只增不减，之前所有代际的链接、受限会话和图片地址都立即失效。吊销后的提示不再显示这个数字（一个 13
位的时钟值）；审计日志里仍有记录（`links.revoke`）。

### 邮件链接设置损坏时，邮件链接被关闭

保存的邮件链接设置（`links`）无法读取时，应用默认拒绝：邮件链接、受限会话和图片地址一律拒绝（服务端每小时
最多记录一次错误日志），直到管理员点击 **吊销所有邮件链接**，写入新值并修复它。（P4 在这种情况下会放行。）
在此期间，工单里的图片显示**"图片暂时无法显示"**；并没有任何东西被删除。

### 恢复备份会吊销邮件链接

恢复时会写入新的链接代际（规则与 **吊销所有邮件链接** 相同），所以恢复之前发出的所有邮件链接、受限会话和
图片地址都会失效，包括被恢复的实例发出的那些。新邮件带新链接；用户照常在 sub2api 里打开工单。
恢复还会把排队中或运行中的应用内备份标记为失败（"superseded by restore"），避免它最终生成一份混合了恢复前后
数据的归档。

### 其他变化

- Docker / Node：收到 `SIGTERM` 后，即使有连接卡住，服务也会在 10 秒内退出。
- Cloudflare 新增两种部署方式：Deploy 按钮和 release 部署包（见 [Cloudflare](zh-CN/deploy/cloudflare.md)）。
- 新文档：[配置](zh-CN/configuration.md)、[Cloudflare](zh-CN/deploy/cloudflare.md)、
  [Docker](zh-CN/deploy/docker.md) 和 [Node](zh-CN/deploy/node.md) 的部署教程、
  [sub2api 菜单](zh-CN/sub2api-menu.md)、[备份与恢复](zh-CN/backup-restore.md)，均有中英文两个版本。

---

## P3 → P4 (agent workspace)

P4 turns the agent side into a workspace: SLA deadlines with business hours, automation
(round-robin or per-category assignment, auto-resolve, auto-close, SLA warning mail), tags and
bulk actions, canned replies, "someone is viewing" presence, satisfaction ratings, statistics with
CSV export, an audit log, branding (site name, logo, color, default language, time zone), editable
per-user limits with optional Cloudflare Turnstile, agent visibility, an optional sub2api user
context panel and a **Revoke all email links** button.

The database migration (`0005_workspace`) runs automatically on start (Docker / Node) or as part of
`deploy:cf` (Cloudflare). There are **no new environment variables**. Read these before you deploy:

1. **Cloudflare Workers: add the third cron trigger** `*/5 * * * *` (below).
2. **Every email link sent before the upgrade stops working** (below).
3. **Auto-resolve and auto-close are on by default** and also apply to existing tickets, counted
   from the upgrade: nothing old is resolved or closed right away (below).
4. The site name and the "open in site" address are now set under **Settings → General**.

### Cloudflare Workers: a third cron trigger

P4 runs automation every five minutes: SLA warnings, auto-resolve, auto-close and presence cleanup.
The template `packages/server/wrangler.jsonc` already has it. If you keep your own config or ever
customized `crons`, add `"*/5 * * * *"` to the two P3 triggers:

```jsonc
"triggers": { "crons": ["* * * * *", "*/15 * * * *", "*/5 * * * *"] },
```

Each trigger runs only its own jobs, so each stays inside the 50-query D1 budget of a Workers Free
invocation; 288 more runs a day still fit the Free plan. Without the trigger nothing breaks, but no
SLA warning is sent and tickets are never resolved or closed automatically. Check the triggers after
deploying (dashboard → your Worker → Settings → Triggers, or the `triggers` line of
`wrangler deploy`). Docker / Node needs nothing: the in-process scheduler runs these jobs.

### Email links sent before P4 stop working

Link codes are now signed with a key that includes the **link generation** (HKDF info
`ticket-link:<generation>`, see "Revoking email links" below), and link sessions carry the generation
they were opened in. Codes and restricted sessions from P3 have no generation, so after the upgrade:

- opening a link from a mail sent before P4 shows "Could not open the email link" ("Invalid
  link") with an **Open in site** button;
- a restricted session opened through such a link before the upgrade ends at its next request.

Users open the ticket in sub2api instead, or use the link in the next notification mail (new mails
carry new links). Unsubscribe links are not affected. Ordinary sessions (the embedded app) are not
affected either.

### Revoking email links (replaces rotating `APP_SECRET`)

**Settings → Email settings → Notification settings → Revoke all email links** (admins, with a confirmation)
raises the link generation (by 1 in P4; since P5 to `max(previous + 1, now)`, see P4 → P5). At
once:

- every link code sent so far stops working, including links in mails still waiting in the delivery
  log;
- every restricted session opened through an email link ends (`401`);
- mails sent afterwards carry new, working links.

It does **not** sign out ordinary sessions, does not touch unsubscribe links (they never expire, by
design), and does not affect stored secrets. Each use is in the audit log as `links.revoke`.

One gap (closed in P5): image URLs are signed for 10 minutes, rounded up to a 5-minute boundary. An
attachment URL that a link session loaded **before** the revoke keeps working for **up to about 15
minutes**.

In P3 the only way to revoke links was rotating `APP_SECRET`. Use the button instead. Rotate
`APP_SECRET` only if the secret itself leaked: it still signs everyone out and makes every stored
secret unreadable. In P4 those are the SMTP password, the Resend API key, the **Turnstile secret
key** and the **sub2api admin API key**; re-enter all of them after rotating. Until the Turnstile
secret is re-entered, creating a ticket fails with `503 TURNSTILE_UNAVAILABLE` while Turnstile is on;
the user context panel answers `409 USER_CONTEXT_DISABLED` until the admin key is re-entered.

### Site name and "open in site" moved to General

The site name and the "open in site" address are now edited under **Settings → General** (with the
logo, theme color, default language and time zone). The P3 values are carried over: until General
is saved for the first time, it shows (and mail uses) the values from the P3 email settings. After
that only General counts. The email settings page no longer edits them and links to General instead;
a `siteName` / `openInSiteUrl` sent to the P3 email settings API is ignored once General has been
saved. Scripts should call `PUT /api/admin/settings/general`.

**Default language**: **General → Default language** is the language of the web pages when the
address has no `lang` parameter. At the moment it does **not** change the language of mail or the
language stored for new users. Mail still uses the recipient's own language, then **Settings → Email settings
→ Default email language**. Set both if you change it.

**Time zone** (General, IANA name, default `UTC`) is used for business hours and for the daily
buckets in statistics. Set it before you configure business hours.

### SLA

SLA is **on by default**, counted in business minutes, with business hours 24×7 until you change them
under **Settings → SLA & automation**:

| Priority | First response | Resolution |
| --- | --- | --- |
| urgent | 1 h | 8 h |
| high | 4 h | 24 h |
| normal | 8 h | 48 h |
| low | 24 h | 96 h |

- **Tickets created before the upgrade have no SLA.** They show "No SLA", are never warned about
  and are not counted in the SLA percentages in statistics. Nothing is back-filled, and changing
  their priority does not add deadlines.
- While a ticket waits on the user, the resolution clock pauses (the first-response clock does not).
  The first response is the first **public** agent reply.
- Changing the targets, the business hours or turning SLA off applies to tickets created afterwards.
  Existing deadlines are recomputed only when a ticket's priority changes or it stops waiting on the
  user.
- SLA warning mail (new kind `sla_warning`) goes to the assignee, or to agents with "new ticket"
  mail on when the ticket is unassigned, once per deadline, when 60 minutes or less are left or the
  deadline has passed. Agents can turn it off under **Notification preferences**. It needs email on
  and, on Workers, the `*/5` trigger.

### Automation

- **Auto-resolve** (waiting on the user for more than 7 days, the requester gets the "resolved"
  mail) and **auto-close** (resolved for more than 7 days) are **on by default** and also apply to
  tickets from before the upgrade. For those, the clock starts at the upgrade: the migration sets
  the "status changed" time of existing "waiting on user" and "resolved" tickets to the time it ran.
  So an old ticket that still waits on its user is resolved 7 days after the upgrade (the configured
  number of days), not on the first run, and an old resolved ticket is closed 7 days after the
  upgrade. If you do not want automation for them, change or turn off (`0`) the values under
  **Settings → SLA & automation** any time within those days. When the days are up, the backlog
  is worked through at up to 50 tickets per job per run on Node, 10 on Workers, every five minutes.
- **Auto-assign** defaults to "none", so nothing changes. "Round robin" rotates over active agents
  (members with the agent role who have signed in at least once); admins are not in the rotation.
  A category's **default assignee** wins over round robin, even when auto-assign is "none".

### Email templates

- **`sla_warning`** is a new template kind (Chinese and English defaults). It uses the same ticket
  variable as every other kind: **`{{ticket.no}}`** (for example `#000123`), not `ticket.number`.
  Its own variables are `{{sla.target}}` (first response or resolution, in the mail's language) and
  `{{sla.overdue}}` for `{{#if sla.overdue}}…{{/if}}`.
- **Resolved mail and ratings**: the default `ticket_resolved` template now asks the requester to
  rate the support, through the new variable **`{{rating.link}}`** (the ticket's rating form; the
  "open in site" address when deep links are off). **If you customized the `ticket_resolved`
  template, it does not show the rating link** until you add it, for example
  `[Rate this support]({{rating.link}})`. Resetting the template to the default also brings it
  back.
- **A bare `{{link}}` in custom templates now arrives intact.** Before, a link written as a bare
  `{{link}}` (not inside `[text]({{link}})`) went through Markdown, and the `_` and `-` in the link
  code could turn into emphasis, so the mailed URL was broken. Now `{{link}}` and `{{rating.link}}`
  are put in as-is, in the text and the HTML part. You do not need to change working templates. A bare
  URL shows as plain text in the HTML part (most mail clients make it clickable). For a real link
  button write `[View ticket]({{link}})`, as the defaults do.

### Turnstile (optional)

Turnstile is off by default. When it is on, it protects **creating a ticket** only.

1. In the Cloudflare dashboard open **Turnstile → Add widget**. Add the host name of this app (the
   host of `PUBLIC_URL`, not the sub2api host), and choose the "Managed" mode.
2. Copy the **site key** and the **secret key**.
3. In the app open **Settings → Limits**, paste both keys, tick **Require Turnstile when creating a
   ticket** and save. Saving with Turnstile on but a key missing is refused (`422
   TURNSTILE_INCOMPLETE`). The secret is stored encrypted, and the page only shows whether it is set.
4. Create a test ticket as a user: the new-ticket form shows the Turnstile check.

The server checks every token with `https://challenges.cloudflare.com/turnstile/v0/siteverify`
(5-second timeout) and refuses when it cannot check: `400 TURNSTILE_FAILED` for a bad token,
`503 TURNSTILE_UNAVAILABLE` when Cloudflare cannot be reached. On Docker / Node the server needs
outbound HTTPS to `challenges.cloudflare.com`. The page's Content-Security-Policy already allows
the Turnstile script and frame. The per-user limits on the same page start at the P3 values. A
request that fails validation (`400`) no longer uses up quota.

### sub2api user context (optional): know the risk

**Settings → User context** shows agents the requester's sub2api balance, allowed groups, last use
and 7-day usage next to a ticket. It is off by default. It calls sub2api's admin API
(`GET /api/v1/admin/users/:id`, `GET /api/v1/admin/groups/all` and
`GET /api/v1/admin/usage/stats`) with a **sub2api admin API key** that you store here (encrypted
with `APP_SECRET`; it is never shown again or logged).

- **An ordinary sub2api admin API key has full sub2api administrator rights.** Anyone who gets it
  (from a leaked `APP_SECRET` and database, for example) controls your sub2api site. Agents only see
  the fields above, but the key can do everything.
- **Use a scoped key where you can.** sub2api supports scoped admin keys (prefix `adm_sc_`) with a
  per-route policy. Create one that allows only the three `GET` routes above, with the
  `users.balance.read` and `groups.read` permissions. The ticket center needs all three routes; with
  one denied, the panel shows "Cannot reach the site" (`502 SUB2API_UNAVAILABLE`). A permission the key lacks just leaves that
  field out (no balance without `users.balance.read`, no groups without `groups.read`). This was
  checked against the sub2api source (`backend/internal/server/middleware/admin_auth.go`); check how
  your sub2api version names the route permissions when you create the key.
- Agents under the restricted visibility (below) only get context for tickets they can see; link
  sessions never get it.

### Other changes to know

- **Agent visibility** (Settings → Agent visibility): default "all tickets", as before. "Assigned to
  me and unassigned" hides other tickets from agents (not admins); hidden tickets answer `404`.
- When an agent is deactivated or removed, their open tickets become unassigned (`in_progress` goes
  back to `open`). Admins cannot demote, deactivate or remove themselves.
- **Statistics** (agents and admins) and the **audit log** (admins) are new pages under Reports. CSV
  exports are UTF-8 with a BOM, so Excel opens them correctly. Statistics use natural time; the SLA
  percentages count only tickets with deadlines. The audit log is not cleaned up yet (planned for
  P5).
- The public `GET /api/categories` no longer includes `defaultAssigneeId` for requesters; the admin
  list still has it.

---

## P3 → P4：客服工作台

P4 把客服端做成了工作台：按营业时间计时的 SLA、自动化（轮流分配或按分类分配、自动解决、自动关闭、
SLA 预警邮件）、标签与批量操作、快捷回复、"有人正在查看"提示、满意度评分、带 CSV 导出的统计、审计
日志、品牌设置（站点名称、Logo、主题色、默认语言、时区）、可在后台修改的用户限额和可选的
Cloudflare Turnstile、客服可见范围、可选的 sub2api 用户上下文，以及 **吊销所有邮件链接** 按钮。

数据库迁移（`0005_workspace`）在 Docker / Node 启动时自动执行，Cloudflare 上由 `deploy:cf` 执行。
**没有新增环境变量**。部署前请先看这几条：

1. **Cloudflare Workers：加上第三个定时触发器** `*/5 * * * *`（见下文）。
2. **升级前发出的邮件链接全部失效**（见下文）。
3. **自动解决和自动关闭默认开启**，对已有工单同样生效，但从升级时开始计时：旧工单不会被立即解决或
   关闭（见下文）。
4. 站点名称和"站内打开地址"改到 **设置 → 常规** 中修改。

### Cloudflare Workers：第三个定时触发器

P4 每 5 分钟运行一次自动化任务：SLA 预警、自动解决、自动关闭、清理"正在处理"标记。模板
`packages/server/wrangler.jsonc` 里已经有了。如果你维护自己的配置，或者改过 `crons`，请在 P3 的两个
触发器之外再加上 `"*/5 * * * *"`：

```jsonc
"triggers": { "crons": ["* * * * *", "*/15 * * * *", "*/5 * * * *"] },
```

每个触发器只运行自己的任务，因此都在 Workers 免费套餐每次调用 50 次 D1 查询的额度内；每天多出的
288 次调用免费套餐也够用。缺少这个触发器不会报错，但不会发 SLA 预警，工单也永远不会被自动解决或
关闭。部署后请确认触发器（控制台 → 你的 Worker → Settings → Triggers，或看 `wrangler deploy` 输出
的 `triggers` 一行）。Docker / Node 不需要任何操作：这些任务由进程内的定时任务执行。

### P4 之前发出的邮件链接失效

链接访问码现在用包含**链接代际**的密钥签名（HKDF info 为 `ticket-link:<代际>`，见下文"吊销邮件链接"），
受限会话也记录建立时的代际。P3 的访问码和受限会话没有代际，所以升级后：

- 打开 P4 之前邮件里的链接，会显示"无法通过邮件链接打开"（"链接无效"），并提供 **在站内打开** 按钮；
- 升级前通过这类链接建立的受限会话，在下一次请求时结束。

用户可以改为在 sub2api 里打开工单，或者使用下一封通知邮件里的链接（新邮件带新链接）。退订链接不受
影响，普通会话（嵌入 sub2api 使用）也不受影响。

### 吊销邮件链接（代替更换 `APP_SECRET`）

**设置 → 邮件设置 → 通知设置 → 吊销所有邮件链接**（仅管理员，需要确认）会提高链接代际（P4 中加一；P5 起为 `max(原值 + 1, now)`，见 P4 → P5），立即生效：

- 目前发出的所有链接访问码全部失效，包括投递记录里还在排队的邮件中的链接；
- 所有通过邮件链接建立的受限会话立即结束（`401`）；
- 之后发出的邮件带新的、可用的链接。

它**不会**让普通会话退出，不影响退订链接（退订链接按设计永不过期），也不影响已保存的密钥。每次
操作都会以 `links.revoke` 记入审计日志。

有一个缺口（P5 已补上）：图片地址的签名有效期是 10 分钟，并向上取整到 5 分钟的整点。受限会话在吊销**之前**已经
拿到的附件地址，吊销后**最多约 15 分钟**内仍然可用。

P3 里作废链接的唯一办法是更换 `APP_SECRET`，现在请改用这个按钮。只有 `APP_SECRET` 本身泄露时才需要
更换它：更换仍会让所有人退出登录，并让所有已保存的密钥无法解密。P4 中这些密钥包括 SMTP 密码、
Resend API Key、**Turnstile 密钥（Secret Key）** 和 **sub2api 管理 API Key**，更换后请全部重新填写。
在重新填写 Turnstile 密钥之前，只要 Turnstile 处于开启状态，新建工单会失败并返回
`503 TURNSTILE_UNAVAILABLE`；在重新填写管理 API Key 之前，用户上下文返回 `409 USER_CONTEXT_DISABLED`。

### 站点名称和"站内打开地址"移到"常规"

站点名称和"站内打开地址"改为在 **设置 → 常规** 中修改（和 Logo、主题色、默认语言、时区在一起）。
P3 的设置会被沿用：在第一次保存"常规"之前，它显示（邮件也使用）P3 邮件设置里的值；保存之后只以
"常规"为准。邮件设置页面不再编辑这两项，改为提示去"常规"页面修改；第一次保存"常规"之后，通过 P3
邮件设置接口提交的 `siteName` / `openInSiteUrl` 会被忽略。脚本请改用
`PUT /api/admin/settings/general`。

**默认语言**：**常规 → 默认语言** 是页面地址里没有 `lang` 参数时网页使用的语言。目前它**不影响**邮件
语言，也不影响新用户保存的语言：邮件仍然先用收件人自己的语言，其次用 **设置 → 邮件设置 → 邮件默认语言**。
如需修改，请两处都改。

**时区**（常规，IANA 名称，默认 `UTC`）用于营业时间和统计的按天分桶。请在配置营业时间之前先设好。

### SLA

SLA **默认开启**，按营业分钟计时；在 **设置 → SLA 与自动化** 中修改之前，营业时间是 7×24：

| 优先级 | 首次响应 | 解决 |
| --- | --- | --- |
| 紧急 | 1 小时 | 8 小时 |
| 高 | 4 小时 | 24 小时 |
| 普通 | 8 小时 | 48 小时 |
| 低 | 24 小时 | 96 小时 |

- **升级前创建的工单没有 SLA。** 它们显示"无 SLA"，不会触发预警，也不计入统计里的 SLA 达成率。不会
  补算截止时间，修改它们的优先级也不会加上 SLA。
- 工单处于"等待用户"时，解决时限暂停计时（首次响应时限不暂停）。首次响应以客服第一条**公开**回复
  为准。
- 修改时限、营业时间或关闭 SLA，只影响之后新建的工单。已有工单的截止时间只在修改优先级或结束
  "等待用户"时重新计算。
- SLA 预警邮件（新类型 `sla_warning`）发给处理人；未分配的工单发给开启了"新工单"邮件的客服。每个
  截止时间只发一次，在剩余不超过 60 分钟或已经超时时发出。客服可以在 **通知偏好** 中关闭。它需要
  开启邮件，Workers 上还需要 `*/5` 触发器。

### 自动化

- **自动解决**（等待用户超过 7 天，提交人会收到"已解决"邮件）和**自动关闭**（已解决超过 7 天）**默认
  开启**，并且对升级前的工单同样生效，但从升级时开始计时：迁移会把已有的"等待用户"和"已解决"工单的
  "状态变更时间"设为迁移执行的时间。所以仍在等待用户的旧工单会在升级 7 天后（即设置的天数）被自动
  解决，而不是在第一轮就被解决；已解决的旧工单也在升级 7 天后才被关闭。如果不希望自动处理这些工单，
  在这几天内随时到 **设置 → SLA 与自动化** 修改天数或设为 `0`（关闭）即可。到期后，每 5 分钟一轮，
  每项任务每轮最多处理 50 张（Node）或 10 张（Workers），直到处理完。
- **自动分配**默认"不分配"，所以没有变化。"轮流分配"在在职客服之间轮转（角色为客服、且至少登录过
  一次的成员），管理员不参与轮转。分类的**默认处理人**优先于轮流分配，即使自动分配设为"不分配"也
  生效。

### 邮件模板

- **`sla_warning`** 是新的模板类型（有中英文默认模板）。它和其他类型使用同一个工单编号变量
  **`{{ticket.no}}`**（例如 `#000123`），不是 `ticket.number`。它自己的变量有 `{{sla.target}}`
  （首次响应或解决，按邮件语言显示）和 `{{sla.overdue}}`（用于 `{{#if sla.overdue}}…{{/if}}`）。
- **已解决邮件与评分**：默认的 `ticket_resolved` 模板新增一句邀请提交人评分，使用新变量
  **`{{rating.link}}`**（工单页的评分区；深链接关闭时为"站内打开地址"）。**如果你自定义过
  `ticket_resolved` 模板，在加上这个变量之前邮件里不会有评分链接**，例如加上
  `[为本次服务评分]({{rating.link}})`。把模板恢复为默认也可以。
- **自定义模板里单独写的 `{{link}}` 现在能完整送达。** 以前，没有写成 `[文字]({{link}})`、而是单独写的
  `{{link}}` 会经过 Markdown 处理，访问码里的 `_` 和 `-` 可能被当成强调符号，邮件里的地址因此被
  破坏。现在 `{{link}}` 和 `{{rating.link}}` 在纯文本和 HTML 中都原样填入。原本正常的模板不需要修改。
  单独写的地址在 HTML 中显示为普通文本（多数邮件客户端会自动识别成链接）；需要真正的链接按钮时，
  请像默认模板一样写成 `[查看工单]({{link}})`。

### Turnstile（可选）

Turnstile 默认关闭。开启后只保护**新建工单**。

1. 在 Cloudflare 控制台打开 **Turnstile → Add widget**，填入本应用的主机名（`PUBLIC_URL` 的主机名，
   不是 sub2api 的），模式选"Managed"。
2. 复制**站点密钥（Site Key）**和**密钥（Secret Key）**。
3. 在本应用中打开 **设置 → 限额**，填入两个密钥，勾选 **新建工单时要求 Turnstile 验证** 并保存。开启
   Turnstile 但缺少任何一个密钥时无法保存（`422 TURNSTILE_INCOMPLETE`）。密钥加密保存，页面只显示是否
   已设置。
4. 以普通用户身份新建一张测试工单：新建工单页面会出现 Turnstile 验证。

服务端用 `https://challenges.cloudflare.com/turnstile/v0/siteverify` 校验每个令牌（超时 5 秒），无法
校验时一律拒绝：令牌无效返回 `400 TURNSTILE_FAILED`，连不上 Cloudflare 返回
`503 TURNSTILE_UNAVAILABLE`。Docker / Node 上服务器需要能通过 HTTPS 访问 `challenges.cloudflare.com`。
页面的 Content-Security-Policy 已经允许 Turnstile 的脚本和框架。同一页面上的用户限额初始值与 P3
相同；校验失败（`400`）的请求不再消耗配额。

### sub2api 用户上下文（可选）：请了解风险

**设置 → 用户上下文** 会在工单旁向客服显示提交人在 sub2api 中的余额、授权分组、最近使用时间和近 7 天
用量。默认关闭。它使用你保存在这里的 **sub2api 管理 API Key**（用 `APP_SECRET` 加密保存，保存后不再
显示，也不会写入日志）调用 sub2api 管理接口（`GET /api/v1/admin/users/:id`、
`GET /api/v1/admin/groups/all`、`GET /api/v1/admin/usage/stats`）。

- **普通的 sub2api 管理 API Key 拥有 sub2api 管理员的全部权限。** 任何拿到它的人（例如同时拿到了泄露
  的 `APP_SECRET` 和数据库）都能控制你的 sub2api 站点。客服只能看到上面这些字段，但这个 key 什么都
  能做。
- **尽量使用受限 key。** sub2api 支持带按路由授权策略的受限管理 key（前缀 `adm_sc_`）。请创建一个只
  允许上面三个 `GET` 接口、并带有 `users.balance.read` 和 `groups.read` 权限的 key。工单中心三个接口
  都要用到，其中任何一个被拒绝，面板都会显示"无法连接到站点"（`502 SUB2API_UNAVAILABLE`）。key 缺少某个权限时，只是不显示对应
  字段（没有 `users.balance.read` 就没有余额，没有 `groups.read` 就没有分组）。以上已对照 sub2api 源码
  （`backend/internal/server/middleware/admin_auth.go`）核实；创建 key 时请以你所用的 sub2api 版本中
  路由权限的实际名称为准。
- 受"客服可见范围"限制的客服只能看到自己可见工单的用户上下文；邮件链接的受限会话永远看不到。

### 其他变化

- **客服可见范围**（设置 → 客服可见范围）：默认"全部工单"，与以前一样。选"分给自己的和未分配的"后，
  客服（管理员不受限）看不到其他工单，访问时返回 `404`。
- 客服被停用或移除时，其未关闭的工单全部改为未分配（`in_progress` 改回 `open`）。管理员不能把自己
  降级、停用或移除。
- **统计**（客服和管理员可看）和**审计日志**（仅管理员）是"报表"下的新页面。CSV 导出为带 BOM 的
  UTF-8，Excel 能直接正确打开。统计按自然时间计算；SLA 达成率只统计有截止时间的工单。审计日志暂不
  自动清理（计划在 P5 提供）。
- 公开接口 `GET /api/categories` 不再向提交人返回 `defaultAssigneeId`；管理员的分类列表仍然包含它。

---

## P2 → P3 (email notifications)

P3 sends email when a ticket changes: new ticket, user reply, agent reply, information requested,
resolved and assigned. The database migration (`0004_email`) runs automatically on start (Docker /
Node) or as part of `deploy:cf` (Cloudflare). There are no breaking API changes and **no new
required environment variables**: email is configured in the admin UI and is **off until an admin
turns it on**. While it is off nothing is queued, so turning it on later does not send a backlog of
old notifications.

### Turning email on

As an admin open **Settings → Email settings**:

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

Templates (Chinese and English) are under **Settings → Templates**; **Settings → Delivery log** shows every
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
  3. Deploy, then pick "Cloudflare Email" in **Settings → Email settings**. The from address must be on the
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
- **Turning deep links off**: **Settings → Email settings → Notification settings**, untick **Use sign-in-free
  deep links in emails**, save. From then on mails link to the "open in site" URL, and opening an
  existing link (or using a restricted session) shows "links are turned off" with an **Open in site**
  button.
- **This is a pause, not a revocation.** Turning the setting back on makes every code that has not
  expired work again (up to 14 days after it was mailed), and restricted sessions that have not
  expired work again too (up to 12 hours).
- **To revoke every link for good, rotate `APP_SECRET`** (`wrangler secret put APP_SECRET` on
  Workers; change it in `.env` and recreate the container on Docker). Since P4, use the **Revoke
  all email links** button instead (see [P3 → P4](#revoking-email-links-replaces-rotating-app_secret)).
  Rotating also:
  - signs everyone out: all sessions, ordinary and restricted, become invalid. Users of the
    embedded app just reload sub2api;
  - invalidates every mailed ticket link and unsubscribe link, including mails still waiting in the
    delivery log;
  - makes the stored SMTP password and Resend API key unreadable (they are encrypted with a key
    derived from `APP_SECRET`). Mail delivery pauses, `/healthz` shows `"email": "failing"`
    and the log says `email secret cannot be opened
    (APP_SECRET changed?)`. **Re-enter the password or API key** in **Settings → Email settings** and save
    (the page still shows "set", because the old encrypted value is still stored). Queued mail is
    then delivered. Cloudflare Email has no stored secret and is not affected.

---

## P2 → P3：邮件通知

P3 会在工单变化时发邮件：新工单、用户回复、客服回复、请求补充信息、已解决、被分配。数据库迁移
（`0004_email`）在 Docker / Node 启动时自动执行，Cloudflare 上由 `deploy:cf` 执行。没有不兼容的 API
变更，也**没有新增必填环境变量**：邮件在管理后台配置，**管理员开启之前一直是关闭的**。关闭期间不会
记录任何通知，所以日后开启时不会补发一大批旧邮件。

### 开启邮件

管理员打开 **设置 → 邮件设置**：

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

中英文模板在 **设置 → 模板** 中编辑；**设置 → 投递记录** 列出每封排队的邮件及其状态，发送失败的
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
  3. 部署后在 **设置 → 邮件设置** 中选择"Cloudflare Email"。发件人地址必须属于已接入的域名。缺少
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
- **关闭深链接**：**设置 → 邮件设置 → 通知设置**，取消勾选 **邮件中使用免登录深链接** 并保存。此后邮件里
  的链接改为"站内打开地址"；打开已发出的链接（或继续使用受限会话）会提示链接已关闭，并提供
  **在站内打开** 按钮。
- **这是暂停，不是作废。** 重新开启后，所有未过期的访问码（发出后 14 天内）重新可用，未过期的受限
  会话（12 小时内）也重新可用。
- **要永久作废所有链接，请更换 `APP_SECRET`**（Workers 上用 `wrangler secret put APP_SECRET`；
  Docker 上修改 `.env` 后重建容器）。P4 起请改用 **吊销所有邮件链接** 按钮（见
  [P3 → P4](#吊销邮件链接代替更换-app_secret)）。更换 `APP_SECRET` 同时会：
  - 让所有人退出登录：普通会话和受限会话全部失效。嵌入 sub2api 使用的用户刷新 sub2api 页面即可；
  - 让所有已发出的工单链接和退订链接失效，包括投递记录里还在排队的邮件；
  - 让已保存的 SMTP 密码和 Resend API Key 无法解密（它们用从 `APP_SECRET` 派生的密钥加密）。邮件投递
    会暂停，`/healthz` 显示 `"email": "failing"`，日志里出现
    `email secret cannot be opened (APP_SECRET changed?)`。请在 **设置 → 邮件设置** 中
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

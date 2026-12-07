# 备份与恢复

[English](../backup-restore.md) · sub2api-ticket 是非 sub2api 官方项目。

本手册说明应用自己做的备份、用命令行恢复、Cloudflare 脚本、跨平台迁移，以及各平台自带的能力。

- [备份是什么](#备份是什么)
- [现在就保存 `APP_SECRET`](#现在就保存-app_secret)
- [应用内备份](#应用内备份)
- [Cloudflare Free 计划](#cloudflare-free-plan)
- [用命令行恢复](#用命令行恢复)
- [Cloudflare：备份与恢复脚本](#cloudflare备份与恢复脚本)
- [跨平台迁移](#跨平台迁移)
- [`APP_SECRET` 与 `--drop-secrets`](#app_secret-与---drop-secrets)
- [平台自带的能力](#平台自带的能力)
- [附件存储的版本控制与复制](#附件存储的版本控制与复制)
- [恢复演练](#恢复演练)

## 备份是什么

一份备份是一个 `.tar.gz` 文件。它在所有运行环境（Workers、Docker、Node；D1、SQLite、PostgreSQL）上
格式相同，所以可以恢复到任何一种：

- `manifest.json`：应用版本、schema 版本、时间、是否包含附件；
- 每张表一组 JSON Lines 文件：用户、团队、分类、标签、快捷回复、邮件模板、通知偏好、工单、消息、附件
  记录、工单标签、通知、邮件投递记录、审计日志，以及**全部设置**；
- 可选：附件文件本身；
- `summary.json`：每张表的行数。

不包含：限流计数、"有人正在查看"标记、备份列表本身。存储 key 不是合法附件 key 的附件记录（只有手动改过
数据库才会出现）连同它的文件一起不放进备份；`summary.json` 把这类记录计入 `attachments.skipped`。

**备份里有个人信息和加密后的密钥。** 它包含全部工单、消息和用户邮箱，以及保存的 SMTP 密码、Resend
API Key、Turnstile 密钥和 sub2api 管理 API Key（用从 `APP_SECRET` 派生的密钥加密）。备份**没有**口令
加密，保护它的是：

- 备份和附件放在同一个私有 bucket（或本地目录）的 `backups/` 下；
- 只有管理员能查看、创建、删除和下载备份；
- 下载走一个 5 分钟有效的链接，它绑定这份备份和申请下载的管理员，使用时会再查一次（中途被降级的
  管理员会得到 `403`）。

下载下来的备份和数据库本身一样敏感：请放在加密的存储上，不需要的副本及时删除。

**不要重新打包备份。** 请保持下载时的原样。解压后再用 `tar` 打包（很多系统上默认是 GNU 格式）得到的
归档会被恢复命令判为损坏。想看里面有什么，用 `tar tzf 文件.tar.gz` 列出即可。

## 现在就保存 `APP_SECRET`

备份里加密的密钥只能用创建备份时的 `APP_SECRET` 解开。`APP_SECRET` 不同时，恢复会被拒绝；加
`--drop-secrets` 可以恢复除这些密钥之外的全部数据（见[下文](#app_secret-与---drop-secrets)）。

- **所有部署方式**：部署时就把 `APP_SECRET` 另存到密码管理器。
- **Cloudflare Workers / Deploy 按钮**：`APP_SECRET` 是 secret，控制台里无法再查看。没有另存就再也拿不
  回来。
- **Docker / Node**：它在 `.env` 或环境变量文件里。请把这个文件单独备份（不要和备份文件放在一起）。

## 应用内备份

管理员在 **设置 → 备份** 中管理备份。无需任何设置：定时备份默认开启。

### 定时与保留份数

- **每天自动备份**（默认开启），**时间** 默认为 `03:00`，按 **设置 → 常规** 里的时区。到点后
  5 分钟内开始定时备份，并且只在该时间之后的 **2 小时内**开始。所以在安装或升级应用（或开启定时备份）的
  当天，只有在这 2 小时之内，第一次定时备份才会马上开始；更晚的话，要到第二天才执行。跨过午夜的时段属于
  它开始的那一天（设为 `23:00` 时，到第二天凌晨 01:00 为止）。如果另一个备份一直运行到这 2 小时结束，当天的
  定时备份就跳过。
- **保留份数**（默认 30，1–365）：每完成一份备份，超出这个数量的已完成备份（定时和手动一起算，从最旧
  的开始）会被删除。**份数很小时，手动备份可能删掉今天的定时备份**：例如设为 1 时，在今天的定时备份之后
  做一次手动备份，就会删掉定时备份；随后（如果还在那 2 小时内）定时任务会再做一次今天的定时备份，而它又会
  删掉刚做的手动备份。请让这个数量明显大于你每天手动备份的次数。
- **失败的备份**在失败 7 天后删除。只要没有备份在排队、运行或删除中，每次 5 分钟任务都会检查这一项（有备份
  完成时也会检查），所以不依赖之后有备份完成。
- **定时备份包含附件**（默认关闭）。附件会让备份变得很大；在 Cloudflare Free 计划上，带附件的备份通常
  无法完成（见[下文](#cloudflare-free-plan)）。

备份每 5 分钟推进一小步（Workers 的 cron，或 Node 上的进程内定时任务），所以大的备份要跑多轮。页面会
显示当前写到的表和行数。Workers Paid 套餐请把 `WORKERS_PLAN` 设为 `paid`（见[配置](configuration.md)）：
备份创建后立即开始，通常一轮就能跑完。

### 立即备份

**立即备份** 会排队一个手动备份，可以选择包含附件。**同一时间只有一个备份任务**：已有任务在排队或运行
时，再创建会被拒绝（`409 BACKUP_RUNNING`），定时备份也会等它结束。

### 下载

**下载** 会生成一个 5 分钟有效的链接，浏览器保存为
`sub2api-ticket-backup-<YYYYMMDD-HHmmss UTC>-<id>.tar.gz`。每次下载都记入审计日志（`backup.download`）。
下载后可以用 `sub2api-ticket restore <文件> --check` 检查（见[下文](#命令与选项)）。

### 删除，以及跳过某一天

**删除** 在任何状态下都可以：运行中的备份会在下一步停下，然后删除它的文件和记录。

**要跳过今天的定时备份，请在定时时间之前关闭"每天自动备份"**，在定时时间 2 小时之后（或第二天）再打开。
在定时时间之后 2 小时内删除今天的定时备份并不能跳过这一天：下一轮会发现今天还没有备份，于是重新创建。
（在这 2 小时内重新打开，也会立即开始今天的备份。）

### 备份存在哪里，以及它防不住什么

| 运行环境 | 位置 |
| --- | --- |
| Cloudflare Workers | 附件所在的 R2 bucket，`backups/` 下 |
| Docker / Node，`STORAGE_DRIVER=local` | `STORAGE_DIR/backups/`（Docker 中在 `/data` 卷里，和数据库在一起） |
| Docker / Node，`STORAGE_DRIVER=s3` | 附件所在的 S3 bucket，`backups/` 下 |

和数据库在同一块磁盘上的备份**防不住**这块磁盘损坏；和附件在同一个 bucket 里的备份也防不住 bucket 或
账号出问题。**请定期把备份下载到别处**，或者把 `backups/` 前缀复制到第二个位置（见
[版本控制与复制](#附件存储的版本控制与复制)）。

<a id="cloudflare-free-plan"></a>
## Cloudflare Free 计划

Workers Free 计划每次 cron 调用只有 **10 ms CPU**（Paid 默认 30 秒）。应用无法知道你用的是哪个套餐，
所以备份会自己适应：

- 一步最多读 2,000 行，转成 JSON 并压缩。在 Free 上这常常超过 10 ms，Cloudflare 会中止这次调用。下一轮
  发现后**把每步的行数减半**，最低 50 行。连续 3 步正常完成后，行数再翻倍（最高 2,000），这样偶尔一次
  超时不会让后面的步骤一直很慢。
- 行数已经是 50、仍连续 3 步被中止时，备份失败，原因为 **`CPU_LIMIT`**。**7 天**内没有完成的备份失败，
  原因为 **`TIMEOUT`**。两种情况下备份页面都会链接到这里。备份运行期间，之后几天的定时备份都会等它结束。
- 同一次 5 分钟调用里的自动化任务（SLA 预警、自动解决、自动关闭）在备份**之前**运行，不受影响。
  Cloudflare 的指标里会出现 `exceededCpu` 记录。

**吞吐量，按"行/天"估算。** 每次 5 分钟调用推进一步，一天 288 次。一步最多读每步行数 `s` 行，同时最多读
所在表的 6 页：`messages` 为 6 × 200 = 1,200 行，`email_outbox`（投递记录）为 6 × 100 = 600 行，其他大多数表
为 3,000 行。所以一天最多导出 `288 × s` 行，每步行数较大时这两张表更少：

| 每步行数 | 大多数表，每天最多行数 | `messages` | `email_outbox` | 常见于 |
| --- | --- | --- | --- | --- |
| 2,000 | 576,000 | 345,600 | 172,800 | Workers Paid |
| 200 | 57,600 | 57,600 | 57,600 | Free，中等步长 |
| 50（最低） | 14,400，再扣掉被中止的几次 | 同左 | 同左 | Free，最坏情况 |

按表分别算出天数再相加（通常大部分行是消息）。几千张工单、几万条消息的站点，在 Free 上通常一到两天内写完。
查看自己的数据量（`sub2api-ticket` 是 D1 数据库名；如果你起了别的名字，请换成你的）：

```sh
wrangler d1 execute sub2api-ticket --remote --command "SELECT
  (SELECT count(*) FROM tickets) AS tickets, (SELECT count(*) FROM messages) AS messages,
  (SELECT count(*) FROM audit_logs) AS audit, (SELECT count(*) FROM email_outbox) AS outbox,
  (SELECT count(*) FROM notification_events) AS events"
```

Free 上还要注意：

- **定时备份不要包含附件。** 一步只处理一个附件，几乎一定超过 10 ms。附件请用下面的脚本备份，或者
  [复制 bucket](#附件存储的版本控制与复制)。
- D1 Free 每天限读 500 万行。每天一次全量备份会把每一行读一遍。

**D1 Free 的写入额度。** D1 Free 每天（UTC）还只允许**写入 100,000 行**。超出后，D1 拒绝一切写入，直到
UTC 0 点：当天剩下的时间里新建工单、回复、登录和备份全都会失败。插入、更新、删除的每一行都计数，**它改动的
每个索引条目也计数**：删除一行投递记录大约算写入 4 行。Workers Paid 没有每日上限（超出每月额度的部分按量
计费）。

- **数据保留**在 D1 上**每小时每张表最多删除 50 行**（Docker / Node 上为 500 行）：每张表每天最多 1,200 行。
  折合每天最多大约**写入 4,000 到 15,000 行**：在本地 D1 上实测每次约 160 行（每天 3,900 行）；如果像
  Cloudflare 文档所说每个索引条目也计数，最多约 15,000 行。实际数字会在部署后的 D1 上核实。
- **备份**写入很少：每天最多约 1,200 行（每步更新一次进度）。
- **自动化任务**在工单状态变化时写入：大量工单同时达到 SLA 预警、自动解决或自动关闭时（积压很多），一次 5 分钟
  任务最多可写入约 270 行。
- **所以 D1 上的积压删得很慢。** 所需天数 ≈ 某张表里过期的行数 ÷ 1,200，各表同时进行：超过保留期的投递记录
  有 20,000 条时约需 17 天，100,000 条时约 12 周（Workers Paid 上速度相同）。其他功能不会等它。
- **恢复会写入备份里的每一行**（加上索引条目，加上 `--force` 时被替换的现有行的删除），同样占用这份额度。
  `restore.sh` 会估算写入量，超过 90,000 行时停止，除非加 `--allow-large`（见 [restore.sh](#restoresh)）。
- 你自己执行的大批量删除或导入（`wrangler d1 execute`）也计入其中。

**什么时候改用本地脚本。** 备份以 `CPU_LIMIT` 或 `TIMEOUT` 失败，或者总行数超过最坏情况下大约两天的量
（约 25,000 行）时，请在自己的电脑上用 [`scripts/cloudflare/backup.sh`](#backupsh) 备份（它走
`wrangler d1 export`，不受 Worker 限制），按你自己的计划定时运行。应用内备份一直失败时，可以关闭
**每天自动备份**。两次备份之间，**D1 Time Travel** 可以把数据库恢复到 Free 上最近 7 天（Paid 上 30 天）内的
任意一分钟，见[平台自带的能力](#平台自带的能力)。

在 Workers Paid 上，每一步的 CPU 远低于 30 秒的默认值，不需要调高 `limits.cpu_ms`。**数据库较大时，在
Paid 上也请用 [`backup.sh`](#backupsh)**：从几十万行起，应用内备份要跑好几天（按上表，单是 500,000 条消息
就要约一天半），每天的定时备份要等它结束，7 天内没有完成的备份会以 `TIMEOUT` 失败。

## 用命令行恢复

**恢复只能用命令行**，应用里没有恢复按钮。命令是 `sub2api-ticket`（Docker 镜像里已在 `PATH` 中；源码
部署时，执行 `pnpm --filter @sub2api-ticket/server build` 之后为 `node packages/server/dist/cli.js`，按
[Node](#node) 一节以服务用户运行；Cloudflare release 部署包里为 `node cli/dist/cli.js`，见
[下文](#在-release-部署包里使用)）。

恢复会依次：

1. **在写入任何东西之前完整检查归档**：格式和版本、gzip 校验和、每个条目名和列名是否在白名单内、行数是否
   与 `summary.json` 一致，以及 `APP_SECRET` 核对。任何一项不对：退出码 3 或 4，什么都不写。
2. 把目标数据库迁移到当前 schema。目标库已有数据（任意用户或工单）时拒绝，除非加 `--force`。刚部署好的
   空实例不需要 `--force`。
3. 清空备份涉及的所有表（加 `--force` 时即删除现有数据；备份列表保留），然后写入备份。旧版本的备份会在
   途中迁移到新 schema；新版本的备份会被拒绝（请先升级应用）。
4. 归档里有附件时，把附件文件写入配置的存储。
5. 输出一行 JSON 报告。

恢复后的数据使用新的邮件链接代际（规则与 **吊销所有邮件链接** 相同）：恢复之前发出的所有邮件链接、受限会话
和图片地址都会失效，包括备份之后才发出的那些。新邮件带新链接。

父记录缺失的行（备份过程中用户还在操作）会被丢弃或把引用置空，报告里按表统计数量。

恢复会把排队中或运行中的应用内备份标记为**失败**：否则它会接着读取恢复后的数据，最终生成一份混合了恢复前后
数据的归档。备份页面上显示为 **"备份步骤失败：superseded by restore"**（英文界面："A backup step failed:
superseded by restore"）。需要的话，请在恢复之后重新备份。

### 恢复之前

- [ ] 目标运行的应用版本**与备份相同**，或者更新。
- [ ] `APP_SECRET` **就是创建备份时的那个**（或者你接受 `--drop-secrets`）。
- [ ] **应用已停止**，恢复期间没有人写入。
- [ ] 目标库不是空的：先保存它现在的数据，再用 `--force`。
- [ ] 归档能通过 `sub2api-ticket restore <文件> --check`。

### Docker

容器以 `node` 用户（uid 1000）运行，所以归档必须对它可读。

```sh
docker compose stop app
docker compose run --rm -v "$PWD/backups:/restore:ro" app \
  sub2api-ticket restore /restore/sub2api-ticket-backup-20261208-030012-0193a4c2.tar.gz \
  && docker compose start app
```

只有恢复以退出码 0 结束时才会重新启动应用。否则请查看错误信息和[退出码](#退出码)，排除原因后重新恢复，
再启动应用。

`docker compose run` 使用与应用相同的环境（`.env` 里的 `APP_SECRET`、数据库和存储设置）。使用 PostgreSQL
配置时，每条命令都加 `-f docker-compose.postgres.yml`。容器能读到的任何路径都可以，包括 `/data` 下的
文件。归档很大时，可以给临时数据库换个空间充足的位置，例如 `--tmp-dir /data/restore-tmp`。目录不存在时会
自动创建；恢复在其中的一个临时子目录里进行，结束后只删除这个子目录，`/data/restore-tmp` 本身会留下（不需要
可以自己删掉）。

### Node

```sh
sudo systemctl stop sub2api-ticket
# 命令行以服务用户运行，所以归档必须对它可读。
sudo install -o sub2api-ticket -g sub2api-ticket -m 600 \
  sub2api-ticket-backup-….tar.gz /var/lib/sub2api-ticket/restore.tar.gz
# 只有恢复以退出码 0 结束时，才会执行后面的命令。
sudo systemd-run --uid=sub2api-ticket --gid=sub2api-ticket \
  -p EnvironmentFile=/etc/sub2api-ticket/env \
  -p WorkingDirectory=/opt/sub2api-ticket/packages/server \
  --wait --pty /usr/bin/node dist/cli.js restore /var/lib/sub2api-ticket/restore.tar.gz \
  && sudo rm /var/lib/sub2api-ticket/restore.tar.gz \
  && sudo systemctl start sub2api-ticket
```

**启动服务之前先确认退出码。** 用上面的 `&&` 串起来时，恢复失败就会停在那里：归档副本保留，服务保持停止。
请查看错误信息和[退出码](#退出码)，排除原因后重新恢复。

命令行必须以服务用户、使用服务的环境运行：环境变量文件只有 root 能读，`/var/lib/sub2api-ticket` 下的数据库
和附件目录属于 `sub2api-ticket`。`systemd-run` 同时解决这两点，并返回命令行的退出码。用户、路径和工作目录
与 [Node](deploy/node.md#systemd) 里的 unit 一致；你的不同时请相应修改。需要保存 JSON 报告时，把 `--pty`
换成 `--pipe`，例如 `… --pipe … > report.json`。

### 命令与选项

```text
sub2api-ticket backup  --out <file> [--with-attachments] [--from-d1-export <dump.sql>]
sub2api-ticket restore <file> [--force] [--drop-secrets] [--skip-attachments] [--check]
                              [--to-d1-sql <out.sql>] [--tmp-dir <dir>]
sub2api-ticket --version | --help
```

| 选项 | 含义 |
| --- | --- |
| `backup --out <file>` | 把配置的数据库（Node / Docker）备份到 `<file>`。应用运行时也可以执行；为迁移做备份时请先停止应用。 |
| `--with-attachments` | 包含附件文件（需要 `STORAGE_*` 设置）。 |
| `--from-d1-export <dump.sql>` | 从 `wrangler d1 export` 导出的 SQL 文件而不是数据库生成备份（`backup.sh` 使用）。 |
| `restore <file>` | 恢复到配置的数据库和存储。 |
| `--force` | 恢复到已有数据的数据库，替换现有数据。 |
| `--drop-secrets` | 不恢复加密的密钥（见[下文](#app_secret-与---drop-secrets)）。 |
| `--skip-attachments` | 只恢复数据行，不恢复附件文件。归档里有附件文件而没有设置 `STORAGE_DRIVER` 时必须加上；否则恢复会以退出码 1 停止。 |
| `--check` | 只检查归档（包括 `APP_SECRET` 核对），不碰任何数据库。 |
| `--to-d1-sql <out.sql>` | 不写数据库，而是生成给 D1 用的 SQL 文件（`restore.sh` 使用）。这个 SQL 假定 D1 已经迁移到本版本最新的 schema；`restore.sh` 会先迁移。设置了 `STORAGE_DRIVER` 时还会上传附件。 |
| `--tmp-dir <dir>` | 临时中转数据库的位置（默认：系统临时目录）。目录不存在时会自动创建；恢复在其中的临时子目录里进行，结束后只删除这个子目录。 |

### 各命令需要的环境变量

命令行读取与服务端相同的变量（见[配置](configuration.md)），但只要求当前命令用到的那些；从不要求
`SUB2API_BASE_URL` 和 `PUBLIC_URL`。

| 命令 | 必填 | 可选 |
| --- | --- | --- |
| `backup --out` | `APP_SECRET`；`DB_DRIVER` 及 `SQLITE_PATH` 或 `DATABASE_URL` | `STORAGE_*`（`--with-attachments` 时必填） |
| `backup --from-d1-export` | `APP_SECRET` | `STORAGE_*`（`--with-attachments` 时必填；R2 走 S3 接口） |
| `restore`（写数据库） | `APP_SECRET`；`DB_DRIVER` 及 `SQLITE_PATH` 或 `DATABASE_URL` | `STORAGE_*`（归档里有附件文件时必填，除非加 `--skip-attachments`） |
| `restore --to-d1-sql` | `APP_SECRET` | `STORAGE_*`（归档里有附件文件时必填，除非加 `--skip-attachments`） |
| `restore --check` | `APP_SECRET` | – |

- `APP_SECRET` 永远必填：备份要记录一个由它派生的核对值，恢复时要拿它核对（即使加了 `--drop-secrets`，
  恢复后的应用也要用这个 `APP_SECRET` 运行）。
- 未设置 `STORAGE_DRIVER` 时，恢复包含附件文件的归档会以退出码 1 停止，什么都不写，除非加
  `--skip-attachments`（此时不恢复这些文件，报告里计为 missing）。`backup --with-attachments` 缺少它时同样
  以退出码 1 停止。服务端默认 `STORAGE_DRIVER` 为 `local`，命令行没有默认值：请在命令行使用的环境里明确设置。
- `STORAGE_*` 指 `STORAGE_DRIVER`，以及它对应的 `STORAGE_DIR` 或各个 `S3_*` 变量。

### 退出码

| 码 | 名称 | 含义 |
| --- | --- | --- |
| 0 | `OK` | 成功。 |
| 1 | `USAGE` | 参数错误、变量缺失或无效，或者意外错误。 |
| 2 | `TARGET_NOT_EMPTY` | 目标库已有用户或工单；加 `--force` 替换。 |
| 3 | `BACKUP_INCOMPATIBLE` / `BACKUP_CORRUPT` | 备份来自更新的版本、不是本应用的备份、被截断、已损坏或被重新打包。通常什么都没有写入。**例外：** 恢复附件期间文件被改动（每一遍都会重新检查归档），这时数据库可能已经恢复完成。 |
| 4 | `SECRET_MISMATCH` | `APP_SECRET` 与备份的不同，或者备份没有核对值；请使用原来的 `APP_SECRET`，或加 `--drop-secrets`。没有写入任何东西。 |
| 5 | `STORAGE_FAILED` | 附件存储出错。分两种情况，错误信息会说明是哪一种：**存储检查失败**，此时还没有写入任何数据（修正存储设置后重新执行）；或者**数据库已经恢复，之后写入附件文件失败**：修正存储后，**加 `--force`** 重新执行同一个恢复，因为目标库已经不是空的。 |

### 输出

进度写到 stderr。stdout 只有一行 JSON：

```json
{"ok":true,"backupId":"0193a4c2-…","schemaVersion":6,"targetMigration":"0006_backup.sql",
 "tables":{"tickets":{"rows":1520,"dropped":0,"nulled":0},"…":{}},
 "indexes":{"tickets":7,"…":0},"attachments":{"restored":310,"missing":0},"secrets":"kept"}
```

`schemaVersion` 是备份的 schema；`targetMigration` 是本命令行最新的迁移，也就是恢复后数据所在的 schema
（`restore.sh` 拿它与 D1 比较）。`dropped` 和 `nulled` 统计父记录缺失的行；`indexes` 是恢复要写入的每张表的
索引数（含主键），`restore.sh` 据此估算 D1 的写入行数；`secrets` 为 `kept` 或 `dropped`。

## Cloudflare：备份与恢复脚本

两个脚本都在你自己的电脑上运行，使用 `wrangler`（已用 `wrangler login` 登录，或设置了
`CLOUDFLARE_API_TOKEN`）和上面的命令行。在以下任一位置运行：

- 与线上 Worker **同一版本**的**源码根目录**，先执行 `pnpm install` 和
  `pnpm --filter @sub2api-ticket/server build`；
- 该版本**解压后的 release 部署包目录**（见[下文](#在-release-部署包里使用)）。

表里的默认路径都相对于**当前目录**，所以请在上述目录里运行脚本（例如 `scripts/cloudflare/backup.sh …`），
不要在 `scripts/cloudflare/` 里运行。

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `APP_SECRET` | –（必填） | Worker 的 `APP_SECRET`。 |
| `D1_DATABASE` | `DB` | D1 数据库（绑定名或数据库名）。 |
| `WRANGLER_CONFIG` | 部署包的 `wrangler.jsonc`，否则 `packages/server/wrangler.jsonc` | 你的部署所用的 wrangler 配置。Deploy 按钮部署（仓库根目录）时设为 `wrangler.jsonc`；在 release 部署包里默认值已经正确。 |
| `D1_TARGET` | `--remote` | `--remote`，或者 `--local`（本地 D1，用于测试和演练，见[恢复演练](#恢复演练)）。 |
| `SUB2API_TICKET_CLI` | 部署包的 `cli/dist/cli.js`，否则 `node packages/server/dist/cli.js` | 如何运行命令行。它按空格切分，所以不能是包含空格的路径。 |
| `STORAGE_DRIVER=s3` 和 `S3_*` | – | 只在处理附件时需要：通过 S3 接口访问 R2。`S3_ENDPOINT=https://<账号 ID>.r2.cloudflarestorage.com`、`S3_BUCKET=sub2api-ticket-attachments`、`S3_REGION=auto`，以及一个对该 bucket 有 Object Read & Write 权限的 R2 API 令牌的密钥。没有设置时，`restore.sh` 拒绝包含附件文件的备份，除非加 `--skip-attachments`。 |

### backup.sh

```sh
APP_SECRET=… scripts/cloudflare/backup.sh ./sub2api-ticket-backup.tar.gz [--with-attachments]
```

它执行 `wrangler d1 export`，再把 SQL 转成一份普通备份（`sub2api-ticket backup --from-d1-export`）。
**`d1 export` 运行期间，D1 会阻塞该数据库的其他请求**，请在低峰期运行。它不受 Worker 限制，因此是 Free 计划
上的备份方式。

导出结果为空时（例如你在 wrangler 的确认提示里回答了"否"），脚本以退出码 1 结束，不写备份。

### restore.sh

```sh
APP_SECRET=… scripts/cloudflare/restore.sh ./sub2api-ticket-backup-….tar.gz \
  [--force] [--drop-secrets] [--skip-attachments] [--allow-large]
```

- `--force`：替换已有用户或工单的数据库。
- `--drop-secrets`：用另一个 `APP_SECRET` 恢复（见[下文](#app_secret-与---drop-secrets)）。
- `--skip-attachments`：不恢复附件文件。备份里有附件文件而没有设置 `STORAGE_DRIVER` 时必须加上；否则第 0 步
  在碰 D1 之前以退出码 1 停止（`error: the backup holds N attachments, but STORAGE_DRIVER is not set.`）。
- `--allow-large`：即使估算的写入量超过 90,000 行也继续（见下文）。

**大型恢复与 D1 Free 的写入额度。** 脚本在第 2b 步估算导入要写入的行数：对导入要清空并写入的每张表，计算
（备份里的行数 + D1 里已有、将被删除的行数）×（1 + 该表的索引数，含主键），索引数取自 `--check` 报告的
`indexes` 字段。它会打印 `about N rows written (D1 bills each written row once per index as well)`。使用
`--remote`（默认）且超过 **90,000** 行时，以退出码 1 和 `error: this import would write about N rows. …
Nothing was changed.` 停止，除非加 `--allow-large`：在 Workers Free 上（每天写入 100,000 行，见
[上文](#cloudflare-free-plan)）导入会中途停止，数据库会停在导入了一半的状态。加了 `--allow-large`，或者
`D1_TARGET=--local` 时，只给出警告。Paid 上请加 `--allow-large`。Free 上可以在恢复期间切换到 Paid、恢复一个更小
的数据库，或者改为恢复到 [Docker](#docker) / [Node](#node)。

**源码或部署包必须与线上 Worker 是同一版本。** 第 3 步会把 D1 向前迁移到命令行的 schema，所以更新的源码会
让线上数据库的 schema 跑到 Worker 前面，更旧的则会被拒绝。

执行顺序如下；第 3 步之前不会改动 D1：

0. `restore --check`：完整检查备份并核对 `APP_SECRET`（退出码 3：损坏或版本过新；退出码 4：`APP_SECRET`
   不同）。备份里有附件文件而没有设置 `STORAGE_DRIVER`：退出码 1，除非加 `--skip-attachments`。
1. **只读：** D1 的 schema 不能比命令行新（有更新的迁移，或同一编号但名字不同）：否则退出码 1，请使用线上
   版本的命令行。没有迁移记录的 D1 视为新库。
2. **只读：** 数据库必须为空（没有用户和工单；表不存在也算空）。不为空且没加 `--force`：退出码 2。

   2b. **只读：** 估算导入要写入的行数（见上文）；使用 `--remote`、超过 90,000 行且没加 `--allow-large`：
   退出码 1。
3. `wrangler d1 migrations apply`，然后最新的迁移必须与命令行的完全一致：否则退出码 1（请先部署同一版本）。
4. 仅 `--remote`：**记录 D1 Time Travel 书签**（`wrangler d1 time-travel info`），打印出来，并保存到
   **当前目录**下的 `restore-bookmark-<UTC yyyymmdd-HHMMSS>.txt`：第一行是书签，后面两行注释（`#`）写明
   备份文件和回滚命令。`--local` 没有 Time Travel：跳过并给出提示。
5. 把备份转成 SQL（`restore --to-d1-sql`；设置了 `STORAGE_DRIVER` 时同时把附件上传到 R2），再用
   `wrangler d1 execute --file` 执行。这个 SQL 也会把排队中或运行中的应用内备份标记为失败（"superseded by
   restore"，见[上文](#用命令行恢复)）。
6. **确认导入已经生效：** 用户和工单至少与备份一样多（更多也可以：线上 Worker 在导入后可能马上有人登录），
   并且 D1 里 `links` 行的 nonce 与本次生成的 SQL 中的一致。wrangler 在"Ok to proceed?"提示被拒绝时也以 0
   退出，所以要靠这一步发现被拒绝的导入。

退出码：0 恢复成功；2 数据库不为空（第 2 步）；3、4 或 5 来自第 0 步或第 5 步的命令行，此时 D1 没有变化；
其他情况都是 1，包括导入失败或没有生效（第 5、6 步）。

**没有自动回滚。** 导入中途失败，或第 6 步发现导入没有生效时，数据库可能停在导入了一半的状态。此时脚本以
退出码 1 结束，并打印把数据库恢复到第 4 步书签的命令，其中已填入你的数据库和配置：

```sh
wrangler d1 time-travel restore DB --bookmark=<书签> --config packages/server/wrangler.jsonc
```

确认情况后由你手动执行，**脚本不会替你执行**。Time Travel 回滚只恢复 D1：**第 5 步上传到 R2 的附件文件会
留下**（无害：它们是备份里的文件，使用各自原来的 key）。如果你自己手动导入 SQL 文件，请先用
`wrangler d1 time-travel info sub2api-ticket` 记下书签。

### 在 release 部署包里使用

每个 GitHub release 附带的 Workers 部署包（见 [Cloudflare](deploy/cloudflare.md#release-部署包)）里有
`scripts/cloudflare/backup.sh`、`restore.sh`，以及它们调用的命令行，在 `cli/` 下（`cli/dist/cli.js` 及其
迁移文件），版本与部署包里的 Worker 相同。不需要仓库源码。在解压后的部署包目录里：

```sh
npm install --omit=dev --prefix cli     # 只需一次：安装命令行依赖的包（Node.js 22 或更新版本）
npm install -g wrangler                 # 如果还没有安装
APP_SECRET=… scripts/cloudflare/backup.sh ./backup.tar.gz
```

在部署包里，脚本默认使用部署包的 `wrangler.jsonc` 和 `cli/dist/cli.js`，所以不需要设置 `WRANGLER_CONFIG` 和
`SUB2API_TICKET_CLI`（设置了仍会覆盖默认值）。缺少命令行依赖的包时，脚本会停下并给出 `npm install` 命令。
`selftest-local.sh` 需要源码，不在部署包里。

## 跨平台迁移

各处的归档格式相同，所以 Cloudflare ↔ Docker、SQLite ↔ PostgreSQL 的迁移就是一边备份、另一边恢复：

1. **两边版本相同。** 必要时先升级旧的一边。
2. 新的一边使用**相同的 `APP_SECRET`**。否则密钥会被丢弃、需要重新填写（所有人也要重新登录）。
3. **部署新的一边**，配好数据库和存储，但先不对外启用。
4. **停止旧的一边的写入**（停止应用；Workers 则挑一个没人用的时间），然后做备份：
   - 在应用里 **立即备份**（需要迁移附件文件时勾选包含附件），然后 **下载**；
   - 或在 Node / Docker 上执行 `sub2api-ticket backup --out … [--with-attachments]`；
   - 或在 Cloudflare 上执行 `scripts/cloudflare/backup.sh … [--with-attachments]`。
5. **在新的一边恢复**：[Docker](#docker)、[Node](#node) 或 [`restore.sh`](#restoresh)（要把附件恢复到
   R2，请给它 R2 的 `S3_*` 变量）。
6. **归档里没有附件？** 把旧存储里 `att/` 下的对象按相同的 key 复制到新存储，例如
   `rclone copy old:bucket/att new:bucket/att`（local 驱动的旧文件在 `STORAGE_DIR/att/` 下）。
7. **切换**：把 sub2api 菜单指向新的 `PUBLIC_URL`（见 [sub2api 菜单](sub2api-menu.md)）。迁移之前发出的
   邮件里仍是旧地址。
8. **检查**：以管理员身份从 sub2api 打开应用，打开一张带图片的工单，发一封测试邮件，看一下 `/healthz`。

Docker / Node 上 SQLite ↔ PostgreSQL 也一样：新的一边设置 `DB_DRIVER=postgres` 和 `DATABASE_URL`（反之亦然）。

## `APP_SECRET` 与 `--drop-secrets`

备份记录的是由 `APP_SECRET` 派生的核对值，而不是密钥本身。恢复时拿它与当前的 `APP_SECRET` 比较：

- **相同**：全部恢复，包括加密的密钥；
- **不同，或者备份没有核对值**（`secretCheck: null`，只有不是本应用生成的归档才会这样）：以退出码 4
  拒绝。请使用原来的 `APP_SECRET`，或加 `--drop-secrets`。

加 `--drop-secrets` 时，除加密的密钥外全部恢复：SMTP 密码、Resend API Key、Turnstile 密钥和 sub2api 管理
API Key 被清空，邮件、Turnstile 和用户上下文面板被关闭，报告里写 `"secrets":"dropped"`。之后由管理员
重新填写这些密钥并重新开启功能。用旧密钥签名的会话和邮件链接不再可用：用户刷新 sub2api 即可，新邮件
会带新链接。

## 平台自带的能力

这些是应用备份的补充；它们都不包含存放在 R2 或 S3 上的附件。

- **D1 Time Travel**（Cloudflare）：数据库在最近 **Free 7 天、Paid 30 天**内任意一分钟的状态，无需设置。

  ```sh
  wrangler d1 time-travel info sub2api-ticket                       # 当前书签
  wrangler d1 time-travel restore sub2api-ticket --timestamp=2026-12-08T03:00:00Z
  ```

  它会替换整个数据库。适合"撤销最近一小时"；它不是 Cloudflare 之外的副本。
- **PostgreSQL**：按你自己的计划执行 `pg_dump`，例如使用 compose 配置时：

  ```sh
  docker compose -f docker-compose.postgres.yml exec -T db pg_dump -U tickets -Fc tickets > tickets.dump
  ```

  用 `pg_restore --clean --if-exists` 恢复。复用 sub2api 的数据库服务器时，只导出本应用的库。
- **SQLite**：应用运行时用 `VACUUM INTO` 做一致的快照：

  ```sh
  docker compose exec app node -e "require('better-sqlite3')('/data/tickets.db').exec(\"VACUUM INTO '/data/tickets-snapshot.db'\")"
  ```

  或者停止应用后复制整个 `/data` 卷（见 `docker-compose.yml` 末尾的注释），这样也包括本地附件。

## 附件存储的版本控制与复制

附件和备份都在存储 bucket 里，所以 bucket 也要保护。注意版本控制会保留被删除的对象，包括旧备份（含个人
信息）：请加一条让旧版本过期的规则。

- **AWS S3**：开启版本控制，再让旧版本过期：

  ```sh
  aws s3api put-bucket-versioning --bucket sub2api-ticket-attachments \
    --versioning-configuration Status=Enabled
  aws s3api put-bucket-lifecycle-configuration --bucket sub2api-ticket-attachments \
    --lifecycle-configuration '{"Rules":[{"ID":"expire-old-versions","Status":"Enabled",
      "Filter":{},"NoncurrentVersionExpiration":{"NoncurrentDays":30}}]}'
  ```

  需要另一个区域的副本时，添加复制规则（S3 控制台 → bucket → **Management → Replication rules**；两个
  bucket 都要开启版本控制）。
- **阿里云 OSS**：在 OSS 控制台为 bucket 开启**版本控制**，为历史版本添加生命周期规则，需要时再配置
  **跨区域复制**到第二个 bucket。
- **MinIO**：`mc version enable myminio/sub2api-ticket-attachments`；第二个站点用 `mc replicate add`。
- **Cloudflare R2** 没有对象版本控制。请用 rclone 定期把 bucket 复制到第二个 bucket（最好在另一个账号或
  另一家服务商），用 `copy` 而不是 `sync`，这样删除不会被同步过去：

  ```sh
  rclone copy r2:sub2api-ticket-attachments offsite:sub2api-ticket-attachments-copy
  ```

  R2 的**存储桶锁（bucket lock）**可以保护这份副本。不要给应用自己的 bucket 加锁：应用会删除对象（未使用
  的上传、数据保留、旧备份），加锁后这些删除都会失败。

## 恢复演练

在真正需要之前演练一次恢复，每次升级后再演练：

- [ ] 取最新一份已完成的备份（**下载**，Cloudflare 上也可以用 `backup.sh`）。
- [ ] `sub2api-ticket restore <文件> --check` 退出码为 0。
- [ ] 恢复到一个临时实例（例如用新卷的 Docker + SQLite，相同的 `APP_SECRET`）；不加 `--force` 退出码为 0。
- [ ] 报告里的行数与备份页面上该备份的行数一致；`dropped` 和 `nulled` 为 0 或能解释。
- [ ] 临时实例能启动，`/healthz` 为 `ok`，邮件设置仍显示"已设置"。
- [ ] 换一个 `APP_SECRET`：退出码 4；加 `--drop-secrets`：成功，且 `"secrets":"dropped"`。
- [ ] Cloudflare 上，用本地 D1 演练 `restore.sh`（不涉及账号），两种方式任选：
  - 在源码目录里运行 `scripts/cloudflare/selftest-local.sh`（见下文）；
  - 或者用你的备份、`D1_TARGET=--local` 和**放在单独目录里的一份 wrangler 配置副本**，并在旁边链接迁移
    目录。本地 D1 存放在配置文件旁边（`.wrangler/state`），所以直接用默认配置加 `--local`，会写进
    `wrangler dev` 使用的同一个本地 D1。

    ```sh
    mkdir drill
    # 源码目录里：
    cp packages/server/wrangler.jsonc drill/ && ln -s "$PWD/packages/server/migrations" drill/migrations
    # 或者 release 部署包里：
    cp wrangler.jsonc drill/ && ln -s "$PWD/migrations" drill/migrations

    WRANGLER_CONFIG=drill/wrangler.jsonc D1_TARGET=--local APP_SECRET=… \
      scripts/cloudflare/restore.sh <文件>
    rm -rf drill    # 本地 D1 里有恢复出来的个人信息
    ```
- [ ] 记下耗时和归档大小；删除临时数据（其中有个人信息）。

### selftest-local.sh

`scripts/cloudflare/selftest-local.sh` 在一个用完即删的本地 D1（`D1_TARGET=--local`，临时的 wrangler 状态
目录）上端到端测试 `backup.sh` 和 `restore.sh`。它从不连接 Cloudflare 账号，也不留下任何东西。在源码目录里
执行 `pnpm install` 之后运行（它会自己构建命令行；大约两三分钟）：

```sh
bash scripts/cloudflare/selftest-local.sh
```

它生成一套种子数据并备份，然后检查：用另一个 `APP_SECRET` 恢复时，在碰到 D1 之前就以退出码 4 结束；恢复到
空的 D1 成功；不加 `--force` 再恢复一次得到退出码 2，加 `--force` 则替换；被拒绝的导入和导出都能被发现（退出
码 1）；D1 的备份恢复到 SQLite 后与种子数据一致；以及 schema 不符时的拒绝（D1 比命令行新，或者比命令行旧且
有数据）不会改动 D1。CI 也会运行它。

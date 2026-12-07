# 部署到 Cloudflare Workers

[English](../../deploy/cloudflare.md) · sub2api-ticket 是非 sub2api 官方项目。

在 Cloudflare 上，本应用是一个 Worker：数据库用 D1，附件和备份放在一个私有 R2 bucket 里，前端作为静态
资源托管，三个 Cron 触发器负责邮件、清理和自动化。有三种部署方式：

- [Deploy to Cloudflare 按钮](#deploy-按钮)（不需要本地工具）；
- 从源码[用 wrangler 手动部署](#用-wrangler-手动部署)；
- [release 部署包](#release-部署包)：Worker 已预先构建，不需要 Node 构建。

然后请阅读 [Free 与 Paid 套餐](#free-与-paid-套餐)和[升级](#升级)。

> **部署时请把 `APP_SECRET` 另存到密码管理器。** 它是 Worker 的 secret，Cloudflare 控制台里无法再查看。
> 丢了它，备份里加密的密钥就无法恢复，只能加 `--drop-secrets` 恢复
> （见[备份与恢复](../backup-restore.md#app_secret-与---drop-secrets)）。可以用 `openssl rand -hex 32`
> 生成（至少 32 个字符）。

## Deploy 按钮

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmq175/sub2api-ticket)

1. 点击按钮。Cloudflare 会要求连接 GitHub 或 GitLab 账号：它会在你的账号下**创建本仓库的一份副本**，并
   创建一个负责构建和部署它的 Workers 项目（Workers Builds）。它还会创建 `wrangler.jsonc` 里写的 D1 数据库
   和 R2 bucket；可以在表单里改名。
2. 填写表单：
   - `SUB2API_BASE_URL`：你的 sub2api，例如 `https://sub2api.example.com`。
   - `PUBLIC_URL`：本应用的地址。还没有为它准备域名时，先填 Worker 的 `workers.dev` 地址
     `https://sub2api-ticket.<你的子域>.workers.dev`（Worker 名称，加上账号的 `workers.dev` 子域，可在
     **Workers & Pages** 中看到）。以后可以修改。
   - `BOOTSTRAP_ADMIN_EMAILS`：可选；请先看[谁是管理员](../configuration.md#谁是管理员)。
   - `APP_SECRET`：至少 32 个随机字符。**现在就另存一份。**
3. **检查构建设置**：**Build command** 为 `pnpm run build`，**Deploy command** 为 `pnpm run deploy`。
   Cloudflare 会从 `package.json` 自动填入；如果部署命令是别的，请改过来。特别注意**不是 `pnpm deploy`**：
   那是 pnpm 内置的另一个命令，用它部署会失败。`pnpm run deploy` 先执行 D1 迁移，再执行 `wrangler deploy`。
4. 部署。完成后打开 `https://…/healthz`，应返回 `{"ok":true,…}`。
5. **检查新仓库里 `wrangler.jsonc` 的 `vars`。** 每次部署都会按这个文件设置变量，只在控制台里改的值会在
   下次推送时被覆盖。请把 `SUB2API_BASE_URL`、`PUBLIC_URL` 和 `BOOTSTRAP_ADMIN_EMAILS` 写在这里。
6. 继续[部署之后](#部署之后)。

## 用 wrangler 手动部署

需要 Node 22 或更高版本（推荐 24）、`corepack enable`（pnpm 版本由 `package.json` 决定），以及一个
Cloudflare 账号。

```sh
git clone https://github.com/zmq175/sub2api-ticket.git
cd sub2api-ticket
git checkout v0.1.0            # 某个 release tag（v0.1.0 起）；不写则部署 main
corepack enable
pnpm install --frozen-lockfile
cd packages/server
pnpm exec wrangler login
pnpm exec wrangler d1 create sub2api-ticket
pnpm exec wrangler r2 bucket create sub2api-ticket-attachments
```

在 `packages/server` 里运行时，`d1 create` 和 `r2 bucket create` 都会问 **"Would you like Wrangler to add it
on your behalf?"**。**请回答 no**：`packages/server/wrangler.jsonc` 里已经有 `DB` 和 `ATTACHMENTS` 绑定，第 1 步
会填好 `database_id`。如果回答了 yes，wrangler 会在旁边用另一个绑定名再加一条 D1 或 R2 配置；把这条删掉，保留
`DB` 和 `ATTACHMENTS`。

1. 把 `d1 create` 输出的 `database_id` 填进 `packages/server/wrangler.jsonc`。
2. 在同一文件里设置 `vars`：`SUB2API_BASE_URL`、`PUBLIC_URL`、`BOOTSTRAP_ADMIN_EMAILS`。
3. 设置 secret（Worker 还不存在时，wrangler 会询问是否创建）：

   ```sh
   pnpm exec wrangler secret put APP_SECRET
   ```

4. 构建前端、执行迁移并部署：

   ```sh
   pnpm --filter @sub2api-ticket/server deploy:cf
   ```

仓库根目录还有一份 `wrangler.jsonc`（路径从根目录算起，没有 `database_id`），供 Deploy 按钮使用；手动部署
用的是 `packages/server/wrangler.jsonc`。

## Release 部署包

每个 GitHub release（v0.1.0 起）都附带 `sub2api-ticket-workers-vX.Y.Z.tar.gz`：其中有构建好的 Worker、
前端、D1 迁移、Cloudflare 备份与恢复脚本及其调用的 `sub2api-ticket` 命令行（`cli/`），以及一份
`wrangler.jsonc`。部署只需要 `wrangler`（`npm install -g wrangler`，然后 `wrangler login`）。

1. **创建数据库和 bucket**（部署包的配置里没有 `database_id`，wrangler 按名称 `sub2api-ticket` 查找数据库）：

   ```sh
   wrangler d1 create sub2api-ticket
   wrangler r2 bucket create sub2api-ticket-attachments
   ```

2. 下载并校验部署包，然后解压：

   ```sh
   sha256sum -c SHA256SUMS --ignore-missing
   tar xzf sub2api-ticket-workers-v0.1.0.tar.gz
   cd sub2api-ticket-workers-v0.1.0
   ```

3. 在 `wrangler.jsonc` 里设置 `vars`。如果数据库或 bucket 用了别的名字，也要改 `database_name` /
   `bucket_name`。
4. 设置 secret 并部署：

   ```sh
   wrangler secret put APP_SECRET
   wrangler d1 migrations apply DB --remote && wrangler deploy
   ```

备份与恢复脚本在 `scripts/cloudflare/` 里，默认使用部署包自带的命令行和 `wrangler.jsonc`：先在部署包目录里
执行一次 `npm install --omit=dev --prefix cli`（需要 Node.js 22 或更新版本），然后在该目录中运行脚本，不需要
仓库源码。见[备份与恢复](../backup-restore.md#在-release-部署包里使用)。

## 部署之后

1. **自定义域名**（可选）：**Workers & Pages → sub2api-ticket → Settings → Domains & Routes**。然后把
   `PUBLIC_URL` 改成它并重新部署。
2. **检查三个 Cron 触发器**（**Settings → Triggers**，或看 `wrangler deploy` 输出的 `triggers` 一行）：
   `* * * * *`（邮件）、`*/15 * * * *`（清理）、`*/5 * * * *`（自动化、数据保留、备份）。三个都要保留。
   缺了它们，邮件永远发不出去，或者 SLA 预警、自动化和备份永远不会运行。
3. **在 sub2api 里添加菜单项**：见 [sub2api 菜单](../sub2api-menu.md)。
4. **首次运行**：见[配置](../configuration.md#首次运行)。
5. 在自定义域名上用 WAF 规则**为登录交换接口加限流**：见[配置](../configuration.md#为登录交换接口加限流)。

其他需要知道的：

- **R2 bucket 保持私有**：不开公共访问，不给 bucket 绑定自定义域名。图片只通过带签名的 `/api/files` 地址
  提供，备份也在同一个 bucket 里。
- **Cloudflare Email**（可选，Workers Paid）：用 `wrangler email sending enable <域名>` 接入域名，在你部署用的
  `wrangler.jsonc` 顶层加上绑定 `"send_email": [{ "name": "EMAIL" }]` 并部署：`packages/server/wrangler.jsonc`
  里已有这一行的注释（取消注释即可）；Deploy 按钮创建的仓库根目录的 `wrangler.jsonc`（改完后推送）和 release
  部署包里的 `wrangler.jsonc` 需要自己加上。然后在 **设置 → 邮件设置** 中选择
  "Cloudflare Email"。SMTP（465 或 587 端口）和 Resend 不需要绑定。
- **日志**：配置里关闭了调用日志并隐去查询字符串，因为用户进入时地址里带着 sub2api 令牌。请保持这样。
- **内存**：Worker 只有 128 MB，每次上传都在内存中处理：**附件设置 → 单张图片上限（MB）** 请设为 10 或更小。

## Free 与 Paid 套餐

两种套餐都支持。与本应用相关的区别（Cloudflare 文档，2026 年 12 月）：

| 限制 | Free | Paid |
| --- | --- | --- |
| 每次 cron 调用的 CPU | 10 ms | 默认 30 秒（最多 5 分钟） |
| 每次 HTTP 请求的 CPU | 10 ms | 默认 30 秒（最多 5 分钟） |
| 每次调用的 D1 查询 | 50 | 1,000 |
| 内存 | 128 MB | 128 MB |
| 每个账号的 Cron 触发器 | 5 | 1,000 |
| 每天 D1 读取行数 | 500 万 | 无每日上限（超出每月额度按量计费） |
| 每天 D1 写入行数 | 100,000 | 无每日上限（超出每月额度按量计费） |
| D1 Time Travel | 7 天 | 30 天 |

- **Cron 触发器**：本应用占用 Free 账号 5 个名额中的 3 个（账号下所有 Worker 共用）。每个触发器只运行自己
  的任务，都在 50 次查询的限制内。
- **Free 上的 D1 写入**：一天写入超过 100,000 行（索引条目也计入）后，直到 UTC 0 点所有写入都会失败。因此
  数据保留在 D1 上每小时每张表最多删除 50 行，估算写入超过 90,000 行的导入，`restore.sh` 会拒绝执行，除非加
  `--allow-large`。见 [D1 Free 的写入额度](../backup-restore.md#cloudflare-free-plan)。
- **备份**：Paid 上大多数表每天最多能导出 576,000 行，但消息只有 345,600 条、投递记录只有 172,800 条；数据库
  较大时，在 Paid 上也请用 `scripts/cloudflare/backup.sh`。Free 上尽力而为：CPU 不够时每步会变小，按每步行数不同，一天
  能导出约 14,400 到几万行；不建议包含附件。Free 上的大站点请用 `scripts/cloudflare/backup.sh` 备份，
  或依靠 D1 Time Travel。详细说明和数字见[备份与恢复：Cloudflare Free 计划](../backup-restore.md#cloudflare-free-plan)。
- **Cloudflare Email** 需要 Paid；SMTP 和 Resend 两种套餐都能用。

## 升级

先阅读目标版本的 [UPGRADING](../../UPGRADING.md)。下面每种方式在部署时都会执行迁移。

- **Deploy 按钮**：把你的仓库副本更新到新的 release 并推送，Workers Builds 会自动部署。你的副本不一定与本
  仓库共享提交历史，所以请直接取 release 的文件，而不是合并：

  ```sh
  git remote add upstream https://github.com/zmq175/sub2api-ticket.git   # 只需一次
  git fetch upstream --tags
  git checkout v0.1.1 -- . ':!wrangler.jsonc'     # 目标 release；保留你的配置
  git diff HEAD v0.1.1 -- wrangler.jsonc          # 合入新设置，保留你的 vars
  git commit -am "Upgrade to v0.1.1" && git push
  ```

- **手动部署**：`git fetch --tags && git checkout vX.Y.Z`，`pnpm install --frozen-lockfile`，然后
  `pnpm --filter @sub2api-ticket/server deploy:cf`。
- **Release 部署包**：解压新的部署包，把你的 `vars`（以及改过的名称或 `database_id`）复制到它的
  `wrangler.jsonc` 里，然后执行 `wrangler d1 migrations apply DB --remote && wrangler deploy`。

维护者：发布流程和部署包的生成方式见 [CONTRIBUTING](../../../CONTRIBUTING.md#发布)。

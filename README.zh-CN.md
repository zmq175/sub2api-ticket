# sub2api-ticket

一个开源的工单中心，供 [sub2api](https://github.com/Wei-Shaw/sub2api) 站点使用。它以菜单项的形式出现在
sub2api 里，用户直接以 sub2api 账号登录；为你的团队提供客服工作台、邮件通知和 SLA 跟踪。

> **sub2api-ticket 是非 sub2api 官方项目。** 它与 sub2api 及其作者没有任何关联，也未获其认可；它不修改
> sub2api，只通过 HTTP 与之通信。

[English](README.md) · [文档](#文档) · [升级说明](docs/UPGRADING.md)

| 提交人：我的工单                                                   | 客服：工单队列                               |
| ------------------------------------------------------------------ | -------------------------------------------- |
| ![提交人的工单列表](docs/images/my-tickets.png)                    | ![客服工单队列](docs/images/agent-queue.png) |
| **客服：工单详情**                                                 | **管理员：备份**                             |
| ![带回复、内部备注和管理面板的工单](docs/images/ticket-detail.png) | ![备份页面](docs/images/backups.png)         |

<sub>截图为英文界面和演示数据。</sub>

## 功能

- **提交人**（在 sub2api 里）：创建工单（分类、优先级、图片），查看对话，重新打开已解决的工单，为服务评分
  （1–5 星加评语）。
- **客服工作台**：工单队列（未分配、我的、等待中、SLA 有风险、全部）、筛选和搜索；批量分配、改状态、打标签；
  标签；个人和共享的快捷回复；内部备注；"有人正在查看 / 回复"提示；提交人的工单数量，以及可选的 sub2api
  账户信息。
- **SLA 与自动化**：按优先级、按营业时间计算的首次响应和解决时限，SLA 预警邮件，轮流分配或按分类分配，
  自动解决和自动关闭。
- **邮件通知**（管理员开启前一直关闭）：SMTP、Resend 或 Cloudflare Email；中英文模板；带重试的投递记录；
  直接打开对应工单的签名链接；一键退订。
- **报表**：统计和审计日志，都能导出 CSV。
- **管理**：团队与角色、分类、品牌、用户限额、可选的 Cloudflare Turnstile、客服可见范围、附件和邮件设置。
- **备份与数据保留**：同一种可移植格式的定时和手动备份、带签名的管理员下载、恢复命令行，以及投递记录、
  审计日志和已关闭工单附件的保留期设置。
- **运行环境**：Cloudflare Workers（D1、R2）或 Node / Docker（SQLite 或 PostgreSQL，本地磁盘或 S3 兼容
  存储），界面中英文双语。

## 快速开始

### Docker

```sh
git clone https://github.com/zmq175/sub2api-ticket.git && cd sub2api-ticket
cat > .env <<'EOF'
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
EOF
docker compose up -d --build
```

GHCR 镜像（`ghcr.io/zmq175/sub2api-ticket`，amd64 和 arm64）从 v0.1.0 起提供；在此之前用
`docker compose up --build` 从源码构建。PostgreSQL、S3 存储和反向代理见 [Docker 教程](docs/zh-CN/deploy/docker.md)。

**请把 `APP_SECRET` 另存到密码管理器**：连同密钥一起恢复备份需要同一个值。

### Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmq175/sub2api-ticket)

这个按钮会把本仓库复制到你的 GitHub 或 GitLab 账号，创建 D1 数据库和 R2 bucket，然后部署。在表单里：

- 确认**部署命令是 `pnpm run deploy`**（不是 `pnpm deploy`：那是 pnpm 内置的另一个命令，会部署失败）；
- 填写 `SUB2API_BASE_URL`、`PUBLIC_URL`（还没有域名时先填 `workers.dev` 地址）和 `APP_SECRET`
  （**至少 32 个字符，并另存一份**：Cloudflare 无法再显示它）。

也可以用 wrangler 手动部署，或使用 release 部署包：见 [Cloudflare 教程](docs/zh-CN/deploy/cloudflare.md)。

### 然后

1. 在 sub2api 里添加菜单项：见 [sub2api 菜单](docs/zh-CN/sub2api-menu.md)。
2. 首次运行（管理员、分类、邮件）：见[配置](docs/zh-CN/configuration.md#首次运行)。

## 部署方式

| 方式                                                          | 数据库                                                      | 附件                      | 发信                                      | 定时任务    |
| ------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------- | ----------------------------------------- | ----------- |
| Cloudflare Workers（Deploy 按钮、wrangler 或 release 部署包） | D1                                                          | R2                        | SMTP（465/587）、Resend、Cloudflare Email | Cron 触发器 |
| Docker Compose · 轻量                                         | SQLite（卷）                                                | 本地卷                    | SMTP、Resend                              | 进程内      |
| Docker Compose · 标准                                         | PostgreSQL（单独的，或在 sub2api 的数据库服务器上单独建库） | S3 兼容（MinIO、R2、OSS） | SMTP、Resend                              | 进程内      |
| Node.js ≥ 22                                                  | SQLite 或 PostgreSQL                                        | 本地或 S3 兼容            | SMTP、Resend                              | 进程内      |

## 文档

| 主题               | 中文                                                 | English                                        |
| ------------------ | ---------------------------------------------------- | ---------------------------------------------- |
| 配置与首次运行     | [配置](docs/zh-CN/configuration.md)                  | [configuration](docs/configuration.md)         |
| Cloudflare Workers | [部署到 Cloudflare](docs/zh-CN/deploy/cloudflare.md) | [deploy/cloudflare](docs/deploy/cloudflare.md) |
| Docker             | [用 Docker 部署](docs/zh-CN/deploy/docker.md)        | [deploy/docker](docs/deploy/docker.md)         |
| Node.js            | [在 Node.js 上运行](docs/zh-CN/deploy/node.md)       | [deploy/node](docs/deploy/node.md)             |
| sub2api 菜单       | [sub2api 菜单](docs/zh-CN/sub2api-menu.md)           | [sub2api-menu](docs/sub2api-menu.md)           |
| 备份与恢复         | [备份与恢复](docs/zh-CN/backup-restore.md)           | [backup-restore](docs/backup-restore.md)       |
| 升级               | [UPGRADING（中文在各节英文之后）](docs/UPGRADING.md) | [UPGRADING](docs/UPGRADING.md)                 |
| 变更记录           | [CHANGELOG](CHANGELOG.md)                            | [CHANGELOG](CHANGELOG.md)                      |
| 安全               | [SECURITY](SECURITY.md#中文)                         | [SECURITY](SECURITY.md)                        |
| 参与贡献           | [CONTRIBUTING](CONTRIBUTING.md#中文)                 | [CONTRIBUTING](CONTRIBUTING.md)                |

## 已测试的 sub2api 版本

| 版本                        | 状态                               | 验证方式                                                         |
| --------------------------- | ---------------------------------- | ---------------------------------------------------------------- |
| v0.2.27                     | 兼容，已在生产环境使用             | token 交换和 profile 接口按源码核对；E2E 使用模拟的 sub2api 服务 |
| `Wei-Shaw/sub2api@aa5d53fe` | 用户上下文用到的管理接口按源码核对 | –                                                                |

在运行中的 sub2api 实例上的实机验证将在第一个正式版本（P6）补上。对接代码集中在一个模块
（`packages/server/src/integrations/sub2api.ts`）里；如果某个 sub2api 版本不兼容，请
[提交 issue](https://github.com/zmq175/sub2api-ticket/issues)。

## 许可证

[MIT](LICENSE)。sub2api 使用 LGPL-3.0 许可证；本项目不包含也不链接它的任何代码，只通过 HTTP 调用它。

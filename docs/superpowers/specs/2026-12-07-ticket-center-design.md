# sub2api-ticket 工单中心 — 设计文档

> 状态：草案，待确认 · 日期：2026-12-07
> 首个使用方：hooxi.co（sub2api v0.2.27）

## 1. 为什么做

sub2api 没有工单系统。上游 issue #1583、#5783 一直开着，维护者明确表示"自定义页面挂一个，这个需求很难统一"，即官方不会内置。站长目前只能靠群聊、私信处理用户问题，信息分散、无法追踪、用户不知道进度。

本项目做一个**独立运行、通过 sub2api「自定义菜单」iframe 嵌入**的工单中心：
- 先满足 hooxi.co 的商用客服需求；
- 同时作为**开源项目**（MIT），让任何 sub2api 站长用自己习惯的方式部署（Cloudflare / Docker / 裸 Node）。

## 2. 目标 / 非目标 / 反目标

**目标**
- 用户在 sub2api 站内免二次登录提交、跟进工单，可上传图片。
- 管理员默认拥有工单管理权限；可以建立客服团队（客服不需要 sub2api 管理员权限）。
- 邮件通知；发信方式在后台可视化配置（SMTP / Resend / Cloudflare Email），带测试发送和可编辑模板。
- 商用级：状态流转、分配、内部备注、快捷回复、SLA、自动关闭、满意度、审计日志、统计报表。
- 一套代码、多种部署：Cloudflare Workers（D1+R2）、Docker（SQLite 或 PostgreSQL，本地磁盘或 S3）、裸 Node。
- 可维护：版本化迁移、语义化版本发布、CI 覆盖所有部署组合、统一的备份/恢复/迁移格式。

**非目标（v1 不做，可以作为后续版本）**
- 实时在线聊天；邮件回复直接进工单（inbound email）；知识库（已有文档站）；AI 自动回复；一个实例服务多个 sub2api 站点；短信/Telegram/Webhook 通知；移动 App。

**反目标（做出来但触犯这些就算失败）**
- 存储、记录、转发用户的 sub2api 登录 token。
- 需要修改或 fork sub2api。
- 数据被锁死在某个平台（Cloudflare ↔ Docker 必须能互相迁移）。
- 内部备注泄露给用户；用户能看到别人的工单或附件。
- 邮件轰炸用户（同一工单短时间多次变化要合并）。

## 3. 约束与已验证事实

| 事实 | 来源 | 影响 |
|---|---|---|
| 自定义菜单 iframe 会在 URL 上附带 `user_id`、`token`（用户 JWT）、`theme`(light/dark)、`lang`、`ui_mode=embedded`、`src_host`、`src_url` | `frontend/src/utils/embedded-url.ts` | 免登录接入的基础；token 是完整用户凭证，必须当场换掉并清除 |
| iframe 页面路由为 `/custom/:id`，**父页面的查询参数不会传进 iframe**；页面有「新标签页打开」链接（同样带 token） | `CustomPageView.vue`、router | 邮件深链接不能指向 sub2api 内嵌页的某张工单 → 见 §6.3 |
| 菜单项支持可见性（所有用户 / 仅管理员） | `page_handler.go` | 只需一个面向所有用户的菜单项；客服不是 sub2api 管理员，故不能依赖"仅管理员"菜单 |
| `GET /api/v1/user/profile`（Bearer JWT）返回 `{code,message,data:{id,email,username,role,status,...}}` | `routes/user.go`、`dto/types.go`、`response.go` | 用于校验 token、取身份；`role=admin` → 工单管理员；`status` 非 active → 拒绝 |
| hooxi.co 开启了注册邮箱验证 | 公开设置接口 | 通知邮箱可信 |
| Cloudflare Workers 禁止出站 25 端口；465/587 可通过 `cloudflare:sockets` 连接 | Cloudflare 文档 | SMTP 在 Workers 上仅支持 465/587 |
| sub2api 许可证 LGPL-3.0；本项目只通过 HTTP 调用它，不链接其代码 | GitHub | 本项目可用 MIT |
| sub2apipay（413★）用同样的 iframe+token 模式接入 | 其 README | 该接入契约在社区有依赖，相对稳定 |

## 4. 方案选择（已确认）

| 方案 | 取舍 |
|---|---|
| 只做 Cloudflare | 最省事，但不用 Cloudflare 的站长无法部署 |
| 只做 Docker | 贴合 sub2api 社区习惯，但 hooxi 要占 VPS 资源并另开访问通道 |
| **✅ 一套代码多种部署** | 工作量约多 30–40%，需测多套组合；覆盖面最大，hooxi 用 Cloudflare、其他人可选 Docker/Node |

用户选择第三种，并要求"多种部署方式，做成完善的开源项目"。

## 5. 架构

```
┌──────────── sub2api（不改动）─────────────┐
│ 自定义菜单「工单中心」→ iframe             │
│   https://tickets.example.com/?token=…    │
└───────────────────┬────────────────────────┘
                    │ ① token 交换（服务端调 sub2api /user/profile）
┌───────────────────▼────────────────────────┐
│ sub2api-ticket                               │
│  web/   Vue 3 + Vite + Tailwind + vue-i18n   │
│  server/ Hono（同一份代码跑在 Workers/Node） │
│   ├─ core：业务逻辑（工单、权限、SLA、通知）│
│   └─ adapters（运行时注入）                  │
│       DB:      D1 │ SQLite │ PostgreSQL      │
│       Storage: R2 │ 本地磁盘 │ S3 兼容       │
│       Mail:    SMTP │ Resend │ CF Email     │
│       Scheduler: Cron Triggers │ 进程内定时   │
└──────────────────────────────────────────────┘
```

**技术选型（我的决定）**
- TypeScript 全栈；pnpm monorepo：`packages/server`、`packages/web`、`packages/shared`（类型与校验 schema，zod）。
- 后端 **Hono**：原生支持 Workers 和 Node，路由代码只写一份。
- 前端 **Vue 3**：和 sub2api 同技术栈，视觉风格容易贴近，社区贡献者也熟悉。
- 数据访问 **Kysely**：一套查询代码可跑 D1 / SQLite / PostgreSQL（Drizzle 需要按方言维护多份 schema，故不选）。迁移文件用两方言兼容的 SQL 子集；确实不兼容处按方言分文件。
- 前后端打成一个部署单元：Workers 用 static assets 托管前端；Node/Docker 由 Hono 直接托管 `web/dist`。

**部署矩阵（v1 全部提供并在 CI 中测试）**

| 方式 | 数据库 | 附件 | 发信 | 定时任务 |
|---|---|---|---|---|
| Cloudflare Workers（含 Deploy 按钮 + wrangler 脚本） | D1 | R2 | SMTP(465/587) / Resend / CF Email | Cron Triggers |
| Docker Compose · 轻量 | SQLite（卷） | 本地卷 | SMTP / Resend | 进程内 |
| Docker Compose · 标准 | PostgreSQL（可复用 sub2api 的 Postgres，单独建库） | S3 兼容（MinIO/R2/OSS） | SMTP / Resend | 进程内 |
| 裸 Node（≥20） | SQLite / PostgreSQL | 本地 / S3 | SMTP / Resend | 进程内 |

Docker 镜像发布到 GHCR，amd64 + arm64。

**引导配置（环境变量，仅以下几项；其余全部在后台页面配置）**
`SUB2API_BASE_URL`（固定，服务端只信任它，绝不从请求里取）、`PUBLIC_URL`、`APP_SECRET`（会话签名 + 敏感配置加密）、数据库/存储连接参数、`BOOTSTRAP_ADMIN_EMAILS`（可选）。

## 6. 身份与权限

### 6.1 登录（token 交换）
1. 前端从 URL 读取 `token`、`theme`、`lang`，**立即 `history.replaceState` 清掉 URL 参数**。
2. `POST /api/auth/exchange {token}` → 服务端用 `Authorization: Bearer` 调 `{SUB2API_BASE_URL}/api/v1/user/profile`，超时 5 秒。
3. 校验 `code==0` 且 `status==active`；按 `sub2api_user_id` upsert 本地用户（同步邮箱、用户名、sub2api 角色）。
4. 签发本系统自己的会话令牌（12 小时）。前端存 `sessionStorage`，通过 `Authorization` 头发送。**不用 Cookie**，避免跨站 iframe 在 Safari/Chrome 中第三方 Cookie 被拦截。
5. sub2api token 用完即丢，不写库、不进日志（日志中间件对 `token`/`authorization` 字段做脱敏，并有测试覆盖）。
6. 响应头：`Referrer-Policy: no-referrer`、`Content-Security-Policy` 含 `frame-ancestors {SUB2API_BASE_URL}`（只允许被自己的 sub2api 嵌入）。

会话过期 → 提示"请刷新页面"（父页面刷新会带来新 token）。

### 6.2 角色
| 角色 | 来源 | 能力 |
|---|---|---|
| 用户 | 任何 sub2api 用户 | 只看自己的工单；看不到内部备注 |
| 客服 agent | 管理员在「团队」中添加（填 sub2api 邮箱或用户 ID；对方首次进入时自动关联） | 工作台、回复、内部备注、分配、改状态/优先级/分类、快捷回复 |
| 管理员 admin | sub2api `role=admin` **自动获得**；也可手动把客服提升为工单管理员 | 以上全部 + 团队、分类、SLA/自动化、邮件设置、模板、品牌、审计日志、备份导出 |

- 每次请求都会按数据库实时检查客服身份，被移除立刻失效。sub2api 管理员身份在下一次 token 交换时同步，会话最长 12 小时。
- 可选设置「客服可见范围」：全部工单（默认）/ 仅分给自己的 + 未分配的。
- 同一个菜单项：普通用户看到"我的工单"；客服和管理员多一个「客服工作台」入口。

### 6.3 邮件深链接（因为 iframe 不转发参数）
邮件中的链接直接指向本系统：`{PUBLIC_URL}/t/{ticketNo}?k={签名访问码}`。
- 访问码使用 HMAC 签名，**只对这一张工单、这一个收件人有效**，有效期 14 天。可以查看和回复该工单；访问其他页面需要从 sub2api 进入。
- 客服收到的邮件链接同样适用，但访问码只给只读权限加回复权限，管理操作要求完整会话。
- 页面提供"在 {站名} 中打开"按钮，跳到 sub2api 自定义页。
- 风险：邮件被转发后，收件人也能访问该工单。这是 Zendesk 一类系统的常见取舍，在后台可以关闭（关闭后链接只跳 sub2api）。

## 7. 工单模型

**字段**：编号（展示为 `#000123`）、提交人、标题、分类、优先级（低/普通/高/紧急；用户可选"紧急程度"，客服可改）、状态、处理人、标签、关联信息（可选：API Key 名称、分组、模型、请求 ID、发生时间，帮助排查中转问题）、SLA 截止时间、首次响应时间、解决时间、满意度评分与评论。

**状态流转**
```
待处理 open ──客服回复──► 处理中 in_progress ──客服请求信息──► 待用户回复 waiting_user
   ▲                         │                                  │用户回复
   │                         ▼                                  ▼
   └──────用户回复────── 已解决 resolved ──N 天无回复(默认7)──► 已关闭 closed
                                                   用户可在关闭前重新打开
```
- 待用户回复超过 N 天（默认 7 天）→ 自动标为已解决，并发邮件提醒；已解决再过 N 天 → 自动关闭。两个天数都可配置。
- 已关闭的工单不能再回复，用户需要新建工单（可引用旧单）。
- 每次状态、处理人、优先级、分类变化都会在工单时间线上写一条系统消息，同时写入审计日志。

**消息**：公开回复 / 内部备注 / 系统事件。正文用 Markdown，渲染时消毒（DOMPurify），禁止原始 HTML。

## 8. 附件（图片）
- 支持 PNG / JPEG / WebP / GIF，**不支持 SVG**。默认单张 ≤10 MB、每条消息 ≤6 张，均可在后台修改。
- 上传方式：拖拽、粘贴截图、点选；前端显示进度，大图先在前端压缩（可关）。
- 服务端按文件头魔数识别格式，不信任扩展名和 Content-Type；剥离 JPEG 的 EXIF（含 GPS），保护用户隐私。
- 存储键随机生成（`att/{yyyy}/{mm}/{uuid}`），bucket 或目录私有。
- 读取走本系统接口，需要权限校验。为了让 `<img>` 不带头也能显示，发放 10 分钟有效的签名 URL；响应带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`、正确的 Content-Type。
- 配额：默认每用户每天上传 ≤100 MB。
- 先上传、后发消息：48 小时内未被引用的附件由定时任务清理。

## 9. 通知（邮件）

**后台「邮件设置」**（仿 sub2api 体验）
- 发信方式：SMTP（服务器、端口、加密方式 SSL/STARTTLS、账号、密码）/ Resend（API Key）/ Cloudflare Email（仅 Workers，用 binding）。
- 发件人名称和地址、回复地址（Reply-To）、"发送测试邮件"按钮。
- 密码和密钥用 `APP_SECRET` 派生的密钥做 AES-GCM 加密后存储；页面只显示"已设置"，留空提交表示不修改。
- 模板：中英文各一套，可编辑主题和正文（Markdown + 变量，如 `{{ticket.no}}`、`{{ticket.subject}}`、`{{reply.excerpt}}`、`{{link}}`、`{{site.name}}`），可预览，可恢复默认。

**事件 → 收件人**
| 事件 | 通知谁 |
|---|---|
| 新工单 | 处理人；未分配时发给所有开启了"新工单通知"的客服和管理员 |
| 用户回复 | 处理人（未分配时同上） |
| 客服公开回复 / 请求补充信息 | 提交人 |
| 状态变为已解决（附满意度评价链接）、自动关闭前提醒 | 提交人 |
| SLA 即将超时 / 已超时 | 处理人 + 管理员 |
| 被分配工单 | 新处理人 |

- 每位客服可以在个人设置中关闭各类通知。用户可在工单页退订非必要邮件，状态变化邮件始终发送。
- **合并**：同一工单、同一收件人在 2 分钟内的多条变化合并成一封邮件。
- **可靠性**：通知先写入 `email_outbox` 表，与业务写在同一事务里，再由定时任务投递。失败按指数退避重试，最多 6 次。后台可以查看投递记录，失败的可手动重发。
- 邮件带 `Message-ID` / `In-Reply-To` / `References` 头，同一工单在邮箱里归为一个会话。

## 10. 客服工作台
- **队列视图**：未分配 / 我的 / 待用户回复 / SLA 风险 / 全部。可按状态、优先级、分类、处理人、标签、时间筛选，可全文搜索标题、正文和提交人邮箱。
- **批量操作**：分配、改状态、加标签。
- **工单详情**：会话时间线，回复框可在"公开回复/内部备注"间切换，插入快捷回复、上传图片。右侧栏显示提交人信息（sub2api 用户 ID、邮箱、历史工单数），以及处理人、状态、优先级、分类、标签、SLA 倒计时。
- **防撞单**：有其他客服正在查看或回复同一工单时，页面上给出提示（基于轮询的轻量"正在处理"标记）。
- **快捷回复**：分为个人和团队共享两类，支持变量。
- **统计**：工单量趋势、首次响应时长、解决时长（中位数和 P90）、SLA 达成率、满意度、各客服工作量。可选 7/30/90 天，可导出 CSV。
- **可选的用户上下文**（默认关闭）：管理员填入 sub2api 管理 API Key 后，侧栏可显示该用户的余额、分组和最近用量。由于这个 key 权限很大，页面会给出醒目风险提示。如果 sub2api 支持限定权限的 key，优先使用（由开发者核实）。

## 11. 管理后台
- 常规：站点名称、Logo、主题色、默认语言；只读显示当前对接的 `SUB2API_BASE_URL`，并提供"连通性检测"按钮。
- 团队：成员增删、角色、启停用、通知偏好概览。
- 分类：名称（中/英）、描述、排序、启停用、默认处理人。
- SLA 与自动化：按优先级设置首次响应和解决时限、营业时间（可选 7×24）、自动解决/关闭天数、自动分配（不分配 / 轮流分配）。
- 邮件：见 §9。
- 限制：附件大小与数量、每用户每小时新建工单数（默认 5）、每用户同时未关闭工单数（默认 10）、每小时回复数（默认 60）；可选启用 Turnstile 人机验证（默认关闭，因为用户已经过 sub2api 登录）。
- 审计日志：记录谁在什么时候改了什么，包括设置变更和团队变更；可筛选，可导出。
- 数据：立即备份、下载备份、导入备份（迁移用）、备份保留策略。

## 12. 数据、备份与迁移
- **统一逻辑备份格式**：一个 `.tar.gz`，内含 `manifest.json`（应用版本、schema 版本、时间）、每张表一个 JSONL 文件，附件可选打包。所有部署方式都能导出和导入这种格式，Cloudflare ↔ Docker、SQLite ↔ PostgreSQL 都可以互相迁移。
- **自动备份**：每天定时（时间可配）写入存储适配器的 `backups/` 前缀，默认保留 30 份。Cloudflare 上写入 R2，Docker 写入卷或 S3。
- **平台自带能力（文档中说明）**：D1 Time Travel（可回滚到任意时间点）、PostgreSQL 建议另配 `pg_dump`、SQLite 在线快照（`VACUUM INTO`）。
- **恢复**：Node/Docker 用 CLI `sub2api-ticket restore <file>`；Cloudflare 提供脚本。CI 里有"备份 → 清库 → 恢复 → 数据一致"的往返测试。
- **附件和备份分离**：附件在 R2/S3 上建议开启存储商的版本控制或跨桶复制，文档给出操作步骤。
- **数据保留**：默认永久保存；可选"已关闭超过 N 天的工单删除附件"。sub2api 用户被删除后，工单保留，显示为"已注销用户"。

## 13. 安全清单
token 不落地（§6.1）；`frame-ancestors` 白名单；所有接口按角色和归属做授权，并有越权测试覆盖；Markdown 消毒；附件魔数校验、无 SVG、sandbox CSP；敏感配置加密；限流计数存在数据库，所有部署方式通用；审计日志；依赖由 Renovate 自动升级；`SECURITY.md` 说明漏洞报告流程。

## 14. 质量与发布
- 测试：
  - 单元测试（vitest）。
  - 适配器集成测试：SQLite、PostgreSQL（CI 服务容器）、D1（`@cloudflare/vitest-pool-workers`）、本地存储/S3（MinIO）/R2（miniflare）。
  - 端到端测试（Playwright）：用模拟的 sub2api 服务（profile 接口）和 Mailpit 收信，覆盖提交 → 通知 → 回复 → 解决 → 评价全流程。
  - 越权测试和 token 泄露测试（日志断言）。
- CI：GitHub Actions 跑 lint、类型检查和上述测试矩阵。
- 发布：语义化版本 + CHANGELOG；打 tag 后自动构建 GHCR 镜像和 Workers 部署包；README 中维护"已测试的 sub2api 版本"兼容表。
- 升级：Docker/Node 启动时自动执行迁移；Cloudflare 的部署脚本先执行 `d1 migrations apply`。迁移只增不改，破坏性变更必须提供两步迁移。
- 可观测：`/healthz`（数据库、存储、发信连通性）、结构化 JSON 日志（已脱敏）。
- sub2api 对接代码集中在 `server/src/integrations/sub2api.ts` 一个模块里，sub2api 有变化时只改这里。
- 仓库文档：README（中/英，含截图）、每种部署方式的分步教程、sub2api 菜单配置教程、备份恢复手册、`CONTRIBUTING.md`、`SECURITY.md`、MIT `LICENSE`，并注明"非 sub2api 官方项目"。

## 15. hooxi.co 落地
- 部署方式：Cloudflare Workers，自定义域名 `tickets.hooxi.co`。D1 库 `hooxi-tickets`；新建私有 R2 桶 `hooxi-tickets`，与 sub2api 的备份桶分开。
- 邮件：站长在后台填写 SMTP（可用 sub2api 正在用的同一个邮箱账号），发件地址如 `support@hooxi.co`。
- 在 sub2api 中添加菜单项「工单中心」，对所有用户可见，URL 为 `https://tickets.hooxi.co/`。
- 在文档站 docs.hooxi.co 增加"如何提交工单"页面；在 sub2api 的联系方式里写上工单入口。

## 16. 留给开发者自行决定
UI 细节（参照 sub2api 视觉风格）、具体表结构和索引、限流算法、邮件模板文案、轮流分配的具体实现、"正在处理"标记的轮询间隔、前端压缩参数、统计页图表形式。

# P4 商用工作台与后台 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把工单系统补成能商用的客服工作台和后台：SLA 与营业时间、自动分配/解决/关闭、标签与批量操作、快捷回复、防撞单、满意度、统计与 CSV、审计日志页面、可配置限额与 Turnstile、客服可见范围、品牌设置、可选的 sub2api 用户上下文；同时清掉 P1–P3 留给本期的遗留问题。

**Architecture:**
- **数据**：一条迁移 `0005_workspace.sql`。
  - `tickets` 增加 SLA、状态变更时间、满意度列。
  - 新表：`tags`、`ticket_tags`、`canned_replies`、`ticket_presence`。
  - `categories` 增加默认处理人，`team_members` 增加轮流分配游标。
  - 新配置项沿用 `settings` 表（key → JSON），每个配置一个模块，读的时候坏数据回落到默认值，写的时候在同一个 `atomic()` 里记审计。
- **SLA**：纯函数模块 `sla.ts` 做营业时间内的加减（用 `Intl.DateTimeFormat` 求时区偏移，Node 和 Workers 都能跑）。截止时间在工单写入路径（`ticketChangeQueries`）里随创建、改优先级、进出"待用户回复"一起维护。
- **自动化**：新增第三个 cron `*/5 * * * *`，跑 SLA 预警、自动解决、自动关闭、清理过期的"正在处理"标记。每个任务一次只处理有限条，保持在 D1 免费套餐每次调用 50 次查询以内。
- **工作台**：队列增加 SLA 风险视图、标签/时间/正文搜索；详情页侧栏增加提交人信息、关联信息、SLA 倒计时、标签、正在处理提示、快捷回复、可选的用户上下文；批量分配/改状态/加减标签。
- **后台**：常规（站名、Logo、主题色、默认语言、时区、sub2api 连通性检测）、限额与 Turnstile、SLA 与自动化、工作台（客服可见范围）、标签管理、审计日志（筛选、导出）、统计（7/30/90 天、导出）、用户上下文。
- **前端**：与 P3 一样，服务端一条线、前端一条线；前端在 T1 合入后于独立 worktree 并行开发，只依赖本文的"HTTP 契约"。

**Tech Stack:** 沿用 P1–P3，不新增运行时依赖。Turnstile 前端脚本从 `https://challenges.cloudflare.com/turnstile/v0/api.js` 按需加载。

**Spec:** `docs/superpowers/specs/2026-12-07-ticket-center-design.md`（§7 工单模型与自动化、§10 客服工作台、§11 管理后台、§6.2 客服可见范围、§13 安全清单）。P1–P3 的裁定与遗留见 `docs/superpowers/plans/2026-12-07-p{1,2,3}-followups.md`。

## Global Constraints

- **沿用 P1–P3 的约束**：
  - 错误格式 `{"error":{"code","message"}}`；主键 UUIDv7；时间戳是毫秒整数（PG bigint 读出后转 number）。
  - 不用交互式事务，用 `atomic()` + 守卫语句 + 落地检查。D1 单条语句绑定参数 ≤ 100，`IN` 列表按 50 切块。
  - Workers 入口不得 import Node 专用模块。迁移只增不改（新迁移 `0005`，sqlite 与 postgres 各一份，postgres 的时间与计数用 BIGINT）。
  - 受限会话（邮件链接）默认拒绝：新路由一律不加 `allowScoped`，本文明确列出的除外。
- **D1 查询预算**：Workers 免费套餐每次调用（每个请求、每次 cron）最多 50 次 D1 查询（一次 `batch` 算 1 次）。本期每个新请求路径和每个 cron 任务都要 ≤ 40 次；批量操作一次最多 20 张工单（`MAX_BULK = 20`）。新路径在 `test/worker/` 用 P3 的计数 D1 包装断言次数。
- **SLA 默认值**（业务分钟，仅在营业时间内计时）：

  | 优先级 | 首次响应 | 解决 |
  |---|---|---|
  | urgent | 60 | 480 |
  | high | 240 | 1440 |
  | normal | 480 | 2880 |
  | low | 1440 | 5760 |

  - SLA 默认启用，营业时间默认 7×24。时区取 `general.timezone`（IANA 名称，默认 `UTC`）。
  - "待用户回复"期间解决时限暂停，首次响应时限不暂停。首次响应以客服第一条公开回复为准（内部备注不算）。
  - SLA 风险窗口：距截止 ≤ 60 分钟或已超时（`SLA_RISK_WINDOW_MS = 3_600_000`）。
  - 迁移前已有的工单不回填截止时间（SLA 列为 NULL，显示"无 SLA"）。
- **自动化默认值**：待用户回复超过 7 天自动解决（发邮件提醒），已解决超过 7 天自动关闭；两个天数 0–90，0 表示关闭该项。自动分配默认"不分配"；可选"轮流分配"。分类的默认处理人优先于轮流分配。
- **限额默认值**（沿用现有常量）：每用户每小时新建工单 5、同时未关闭工单 10、每小时回复 60、每天上传附件数 = 现有 `MAX_UPLOADS_PER_DAY`。范围：新建 1–100、未关闭 1–100、回复 1–1000、上传 1–1000。校验失败（400）不再消耗配额。
- **Turnstile**：默认关闭。开启后只保护"新建工单"。服务端调用 `https://challenges.cloudflare.com/turnstile/v0/siteverify`（`application/x-www-form-urlencoded`：`secret`、`response`、`remoteip`），超时 5 秒；验证不通过 400 `TURNSTILE_FAILED`，验证服务不可达 503 `TURNSTILE_UNAVAILABLE`（失败即拒绝）。secret 用 P3 的 `sealSecret` 加密保存，接口只返回是否已设置。
- **客服可见范围**：`all`（默认）或 `assigned_and_unassigned`。后者只限制角色为 agent 的成员（管理员不受限）：队列、详情、PATCH、批量、标签、正在处理、提交人上下文都只对"分给自己的 + 未分配的"工单可见，其他工单一律 404 `TICKET_NOT_FOUND`（不暴露存在与否）。
- **满意度**：1–5 分 + 可选评论（≤ 1000 字）。只有提交人能评，只在 resolved/closed 状态下，每张工单一次，提交后不可改。
- **标签**：每张工单最多 10 个；名称去首尾空白后 1–32 个字符，按小写唯一，显示保留第一次创建时的写法；客服在工单上输入即创建，管理员可改名和删除。
- **快捷回复**：个人的由本人增删改；团队共享的只有管理员能增删改，所有客服可用。标题 ≤ 100，正文 ≤ 5000。变量在前端插入时替换：`{{user.name}}`、`{{user.email}}`、`{{ticket.number}}`、`{{ticket.subject}}`、`{{agent.name}}`。
- **正在处理（防撞单）**：前端每 15 秒上报一次，标记 45 秒过期（`PRESENCE_TTL_MS = 45_000`）。
- **品牌**：
  - Logo 只接受 PNG/JPEG/WebP（魔数校验，拒绝 SVG），≤ 100 KB，以 data URL 存在 `general` 配置里，经 `GET /api/public/logo` 提供（`Cache-Control: public, max-age=3600`，带 ETag）。
  - 主题色 `#RRGGBB`，默认 `#2563eb`。默认语言 `zh` 或 `en`（URL 里的 `lang` 参数优先）。
  - 站名从此以 `general.siteName` 为准；P3 的 `notifications.siteName` 只读兼容（见 Task 1）。
- **导出 CSV**：UTF-8 带 BOM、CRLF 行尾；单元格以 `=`、`+`、`-`、`@`、制表符或回车开头时前置 `'`（防公式注入）；单次最多 10,000 行，超出时最后一行写明"已截断"。
- **统计**：时间范围只允许 7/30/90 天；按 `general.timezone` 的自然日分桶；时长用自然时间（不是营业时间）的分钟数，给中位数和 P90；单次最多读取 20,000 张工单，超出时响应带 `truncated: true`。
- **用户上下文**：默认关闭。sub2api 管理 API Key 用 `sealSecret` 加密保存。页面上醒目提示"此 key 拥有 sub2api 管理员全部权限"。具体调用哪些 sub2api 接口由 Task 9 核实 sub2api 源码后确定，核实不了的字段不做。

## Review Focus

1. **营业时间边界**：工单在非营业时间创建、营业时间跨午夜、夏令时切换日、时区不是整小时（如 `Asia/Kolkata`）时，截止时间应落在下一段营业时间内并精确到分钟。→ Task 3 的 `sla.test.ts` 覆盖这五种。
2. **可见范围泄露**：受限客服通过搜索、批量、标签、正在处理、提交人上下文、统计里的"各客服工作量"之外的路径看到别人的工单。→ Task 4 的 `visibility.test.ts` 对每个入口断言 404 或被过滤。
3. **CSV 公式注入**：工单标题、邮箱、审计数据里以 `=`/`+`/`-`/`@` 开头的内容被 Excel 当公式执行。→ Task 8 的 `csv.test.ts`。
4. **D1 预算**：批量 20 张、带标签的队列页、统计、自动化 cron 在 D1 上超过 50 次查询而在生产直接报错。→ Task 5、Task 7、Task 8 各自的 worker 计数测试。
5. **自动解决与用户回复并发**：cron 正要把"待用户回复"自动解决时用户刚好回复。→ 自动解决语句以"状态仍是 waiting_user 且 status_changed_at 未变"为守卫，Task 7 的并发测试覆盖。

---

## 文件结构

```
packages/shared/src/
  workspace.ts                    本期全部共享 schema 与 DTO（见 HTTP 契约）
packages/server/
  migrations/{sqlite,postgres}/0005_workspace.sql
  src/domain/
    general-settings.ts           general（品牌/时区/默认语言）+ Logo
    limits.ts                     limits（限额 + Turnstile）+ verifyTurnstile
    sla.ts                        纯函数：营业时间运算、截止时间、SLA 状态
    sla-settings.ts               sla 与 automation 配置
    workspace-settings.ts         workspace（客服可见范围）
    visibility.ts                 可见范围谓词（给 Kysely 用）与单张检查
    tags.ts                       标签
    bulk.ts                       批量操作
    canned.ts                     快捷回复
    presence.ts                   正在处理
    automation.ts                 自动分配、自动解决/关闭、SLA 预警
    satisfaction.ts               满意度
    stats.ts                      统计
    csv.ts                        CSV 序列化
    audit-query.ts                审计日志查询与导出
    user-context.ts               sub2api 用户上下文与连通性检测
  src/routes/
    workspace.ts                  /agent/* 新接口（标签、批量、快捷回复、正在处理、上下文）
    admin-settings.ts             /admin/settings/{general,limits,sla,automation,workspace,user-context} 等
    reports.ts                    /admin/audit*、/stats*
packages/web/src/
  pages/  GeneralSettingsAdmin.vue LimitsAdmin.vue SlaAdmin.vue WorkspaceAdmin.vue
          TagsAdmin.vue AuditLog.vue Stats.vue UserContextAdmin.vue CannedReplies.vue
  components/ SlaBadge.vue TagEditor.vue BulkBar.vue PresenceBanner.vue
              CannedPicker.vue RequesterPanel.vue RatingWidget.vue TurnstileWidget.vue
```

## HTTP 契约（server 与 web 两条线共同遵守）

所有类型定义在 `packages/shared/src/workspace.ts`，用 zod 声明并导出类型。管理员接口都要求 `requireRole('admin')`；`/agent/*` 要求 agent 或 admin。

**配置**（GET 返回 DTO，PUT 接受完整对象，严格模式，返回保存后的 DTO，审计 `settings.update`，`data` 里记 `{ key }`，不记值）：

| 路径 | 配置键 | Schema / 要点 |
|---|---|---|
| `/api/admin/settings/general` | `general` | `GeneralSettings { siteName: string(1–60), primaryColor: /^#[0-9a-f]{6}$/i, defaultLocale: 'zh'\|'en', timezone: IANA 字符串（用 `Intl.DateTimeFormat` 能构造即合法）, openInSiteUrl: http(s) URL \| '' }`；DTO 另含 `hasLogo: boolean`、`sub2apiBaseUrl: string`（只读） |
| `PUT /api/admin/settings/general/logo` | `general` | 请求体是原始图片字节（`Content-Type: image/png\|jpeg\|webp`），≤ 100 KB；返回 DTO。`DELETE` 删除 Logo |
| `POST /api/admin/settings/general/check-sub2api` | — | 返回 `{ ok: boolean, status: number \| null, latencyMs: number, error?: string }` |
| `/api/admin/settings/limits` | `limits` | `LimitsSettings { ticketsPerHour, maxOpenTickets, repliesPerHour, uploadsPerDay, turnstile: { enabled: boolean, siteKey: string, secretKey?: string \| null } }`；PUT 中 `secretKey` 省略或 `''` 表示保留、`null` 表示清除（同 P3 `mergeSecret`）；DTO 用 `secretKeySet: boolean` 代替 `secretKey`；`enabled=true` 时 siteKey 与 secret 必须都有，否则 422 `TURNSTILE_INCOMPLETE` |
| `/api/admin/settings/sla` | `sla` | `SlaSettings { enabled: boolean, targets: Record<Priority, { firstResponseMinutes: 1–100000, resolveMinutes: 1–1000000 }>, businessHours: { mode: '24x7' } \| { mode: 'custom', week: [Day×7] } }`，`Day = { start: 'HH:MM', end: 'HH:MM' } \| null`（下标 0 = 周一，`end > start`，不跨午夜；跨午夜的营业时间拆到两天配置） |
| `/api/admin/settings/automation` | `automation` | `AutomationSettings { autoResolveDays: 0–90, autoCloseDays: 0–90, autoAssign: 'none' \| 'round_robin' }` |
| `/api/admin/settings/workspace` | `workspace` | `WorkspaceSettings { agentVisibility: 'all' \| 'assigned_and_unassigned' }` |
| `/api/admin/settings/user-context` | `user_context` | `UserContextSettings { enabled: boolean, apiKey?: string \| null }`，DTO `apiKeySet: boolean`，规则同 secretKey |
| `POST /api/admin/links/revoke` | `links` | 使所有已发出的邮件链接与受限会话立即失效（链接代际 +1），返回 `{ generation }`，审计 `links.revoke` |

**公开**：
- `GET /api/public/site` 扩展为 `{ siteName, openInSiteUrl, logoUrl: string \| null, primaryColor, defaultLocale, turnstileSiteKey: string \| null }`（`turnstileSiteKey` 仅在 Turnstile 开启时非空），`Cache-Control: public, max-age=60`。
- `GET /api/public/logo` → 图片，无 Logo 时 404。`logoUrl` 形如 `/api/public/logo?v={前 8 位 sha256}`。

**分类与团队**：
- `categories` 的 DTO 与 POST/PATCH 增加 `defaultAssigneeId: string \| null`（必须是在职客服，否则 422 `INVALID_ASSIGNEE`）。
- 团队：`GET /api/admin/team` 的每个成员增加 `notificationPrefs: { newTicket, assigned, userReply, replies, slaWarning }`（通知偏好概览，只读）。管理员不能把自己降级、停用或移除（400 `CANNOT_MODIFY_SELF`）。客服被停用或移除时，其未关闭工单全部改为未分配（`in_progress` 改回 `open`），每张写一条系统事件，整体记一条审计 `team.unassign_on_leave { count }`。

**工单（用户侧）**：
- `POST /api/tickets` 请求体增加 `turnstileToken?: string`（开启时必填）。
- `POST /api/tickets/:number/reopen`：提交人把 resolved 的工单重新打开（有处理人→`in_progress`，否则→`open`），清空 `resolvedAt`。其他状态 409 `INVALID_TRANSITION`。允许受限会话。
- `POST /api/tickets/:number/rating { rating: 1–5, comment?: string ≤ 1000 }`：提交人，resolved/closed，仅一次（重复 409 `ALREADY_RATED`），允许受限会话。
- 工单 DTO（用户与客服两侧）增加：
  - `sla: { firstResponseDueAt: number \| null, resolveDueAt: number \| null, pausedAt: number \| null, state: SlaState }`，`SlaState = 'none' \| 'ok' \| 'at_risk' \| 'breached' \| 'paused' \| 'met'`。用户侧不返回 `sla`（字段省略）。
  - `rating: { rating: number, comment: string \| null, at: number } \| null`
  - `tags: string[]`（仅客服侧）
  - `requester`（仅客服侧）：`{ id, sub2apiUserId, email, username, ticketCount, openCount }`
  - `context`：现有 `context_json` 解析后的对象（客服侧，已存在则保持）

**客服工作台**：
- `GET /api/agent/tickets`：`QueueQuery` 增加 `view: 'sla_risk'`、`tag?: string`、`createdFrom?: number`、`createdTo?: number`；`q` 额外匹配消息正文（公开与内部）。列表项增加 `sla.state`、`tags`。`counts` 增加 `sla_risk`。
- `PUT /api/agent/tickets/:number/tags { tags: string[] }` → `{ tags }`；审计 `ticket.tags`。
- `GET /api/agent/tags` → `{ items: { id, name }[] }`。
- `POST /api/agent/tickets/bulk { numbers: number[1–20], action: { assigneeId?: string \| null, status?: Status, addTags?: string[], removeTags?: string[] } }`（`action` 至少一项）→ `{ results: ({ number, ok: true } \| { number, ok: false, code: string })[] }`。每张工单独立成功或失败。
- 快捷回复：`GET /api/agent/canned` → `{ items: CannedReplyDto[] }`（自己的 + 共享的），`CannedReplyDto { id, title, body, shared, ownerId: string \| null, updatedAt }`；`POST` `{ title, body, shared }`、`PATCH /:id`、`DELETE /:id`（权限见 Global Constraints，越权 403 `FORBIDDEN`）。
- 正在处理：`POST /api/agent/tickets/:number/presence { mode: 'viewing' \| 'replying' }` → `{ others: { userId, name, mode, since }[] }`；`DELETE` 同路径清除自己的标记。
- `GET /api/agent/tickets/:number/requester-context` → `{ fields: { key: string, label: string, value: string }[], fetchedAt }`；未开启 409 `USER_CONTEXT_DISABLED`；sub2api 失败 502 `SUB2API_UNAVAILABLE`。
- 个人通知偏好（P3 `/api/me/notifications`）：客服的 DTO 增加 `replies` 与 `slaWarning`（默认 true）。

**报表**：
- `GET /api/admin/audit?action=&actorId=&targetType=&from=&to=&page=&pageSize=` → `{ items: AuditDto[], total, page, pageSize }`，`AuditDto { id, actor: { id, name } \| null, action, targetType, targetId, data, createdAt }`；`GET /api/admin/audit.csv?同上`。
- `GET /api/stats?days=7|30|90` → `StatsDto`（agent 与 admin 可看）：`{ days, truncated, daily: { date: 'YYYY-MM-DD', created, resolved }[], firstResponse: { medianMin, p90Min, count }, resolution: { medianMin, p90Min, count }, sla: { firstResponseMetPct: number \| null, resolutionMetPct: number \| null }, satisfaction: { avg: number \| null, count, distribution: [n1,n2,n3,n4,n5] }, agents: { userId, name, openAssigned, resolved, firstResponseMedianMin: number \| null }[] }`。
- `GET /api/stats.csv?days=&kind=daily\|agents`。

**新错误码**：`TURNSTILE_FAILED`、`TURNSTILE_UNAVAILABLE`、`TURNSTILE_INCOMPLETE`、`INVALID_ASSIGNEE`、`CANNOT_MODIFY_SELF`、`ALREADY_RATED`、`USER_CONTEXT_DISABLED`、`LOGO_INVALID`、`TAG_INVALID`、`TAG_EXISTS`、`TOO_MANY_TAGS`。i18n 中英都要有。

**受限会话白名单增加**：`POST /api/tickets/:number/reopen`、`POST /api/tickets/:number/rating`（工单号必须等于 scope）。

**邮件**：
- 新通知类型 `sla_warning`（发给处理人；未分配时发给开启了 `newTicket` 的客服；受个人偏好 `slaWarning` 控制），模板变量 `ticket.number`、`ticket.subject`、`sla.target`（`'first_response' \| 'resolution'`，模板里按语言显示）、`sla.overdue`（布尔，用 P3 的 `{{#if}}`）、`link`。
- `ticket_resolved` 增加变量 `rating.link`（= 工单链接 + `#rate`，链接关闭时为 `openInSiteUrl`），默认模板加一句"为本次服务评分"。

---

### Task 1: 共享契约、迁移 0005、常规/限额/工作台配置

**Files:**
- Create: `packages/shared/src/workspace.ts`、`migrations/{sqlite,postgres}/0005_workspace.sql`、`src/domain/general-settings.ts`、`src/domain/limits.ts`、`src/domain/workspace-settings.ts`、`src/routes/admin-settings.ts`
- Modify: `packages/shared/src/index.ts`、`src/domain/tickets.ts`（三个限额常量改为读配置）、`src/domain/attachments.ts`（每日上传数读配置）、`src/domain/email-settings.ts`（siteName 兼容）、`src/routes/email.ts`（`/public/site` 扩展）、`src/domain/audit.ts`（新 action）、`src/db/schema.ts`
- Test: `test/workspace-settings.test.ts`、`test/migrations.test.ts`（如已有则扩充）

**Interfaces:**
- Produces（后续任务都依赖）：
  - `workspace.ts` 里 HTTP 契约列出的全部 schema 与类型：`GeneralSettings`、`LimitsSettings`、`SlaSettings`、`AutomationSettings`、`WorkspaceSettings`、`UserContextSettings`、`SlaState`、`TicketSlaDto`、`RatingBody`、`TagsBody`、`BulkBody`、`BulkResult`、`CannedReplyDto`、`CannedBody`、`PresenceBody`、`PresenceDto`、`AuditQuery`、`AuditDto`、`StatsQuery`、`StatsDto`、`RequesterSummary`、`RequesterContextDto`，以及 `MAX_BULK = 20`、`SLA_RISK_WINDOW_MS`、`PRESENCE_TTL_MS`、`DEFAULT_SLA_TARGETS`。
  - 迁移 0005：
    - `tickets` 增加 `first_response_due_at`、`resolve_due_at`、`sla_paused_at`、`sla_paused_minutes`（默认 0）、`sla_warned_at`、`status_changed_at`、`rating`、`rating_comment`、`rated_at`；回填 `status_changed_at = COALESCE(resolved_at, closed_at, updated_at)`（resolved/closed 用对应时间）。
    - 新表 `tags(id, name, name_lower UNIQUE, created_at)`、`ticket_tags(ticket_id, tag_id, PRIMARY KEY(ticket_id, tag_id))`、`canned_replies(id, owner_id NULL, title, body, created_by, created_at, updated_at)`、`ticket_presence(ticket_id, user_id, mode, updated_at, PRIMARY KEY(ticket_id, user_id))`。
    - `categories.default_assignee_id`、`team_members.last_assigned_at`。
    - 索引：`tickets(status, resolve_due_at)`、`tickets(status, status_changed_at)`、`ticket_tags(tag_id)`、`audit_logs(created_at)`、`audit_logs(target_type, target_id)`、`canned_replies(owner_id)`。
  - `getGeneralSettings(deps): Promise<GeneralSettings & { logo: string \| null }>`、`putGeneralSettings(deps, actorId, v)`、`putLogo(deps, actorId, bytes: Uint8Array, mime)`、`deleteLogo(deps, actorId)`。
  - `getLimits(deps): Promise<LimitsSettings>`（含已解密 secret，仅服务端用）、`putLimits(deps, actorId, body)`、`toLimitsDto(v)`、`verifyTurnstile(deps, token, remoteIp): Promise<void>`（失败抛 `AppError`）。
  - `getWorkspaceSettings(deps)`、`putWorkspaceSettings(deps, actorId, v)`。

- [ ] **Step 1: 写失败测试**（所有方言）
  - `migration 0005 applies on top of 0004 and backfills status_changed_at`：建 0004 库，插 open/resolved/closed 各一张，跑 0005，断言 `status_changed_at` 分别等于 updated_at/resolved_at/closed_at，新表存在。
  - `general settings round trip; siteName falls back to email.notifications.siteName`：未写 general 时 `getGeneralSettings().siteName` 等于 P3 通知配置里的 siteName；写入后 `GET /api/admin/email/notifications` 的 `siteName` 也返回新值，PUT 通知配置时传入的 siteName 被忽略。
  - `logo rejects svg and oversize; served with etag`：SVG 字节 → 422 `LOGO_INVALID`；100 KB+1 → 422；PNG 成功后 `/api/public/logo` 返回 200、`ETag`，带 `If-None-Match` 返回 304；`/api/public/site.logoUrl` 带 `?v=`。
  - `limits are configurable and validation failures do not consume quota`：把 `ticketsPerHour` 设为 2，连发 3 个缺标题的请求（400）后再发 2 个合法请求都成功，第 3 个 429。`repliesPerHour`、`maxOpenTickets`、`uploadsPerDay` 各一条断言。
  - `limits dto hides turnstile secret; enabling without keys is 422`。
  - `public site exposes branding and turnstile site key only when enabled`，响应头 `Cache-Control: public, max-age=60`。
  - `non-admin gets 403 on every /admin/settings route`；`link session gets 403`。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现。**
  - 限额改为每次请求读 `getLimits`（一次 settings 查询），调用顺序改为先做 zod 校验、后 `checkRateLimit`。
  - `verifyTurnstile` 用 `deps.fetch`，超时 5 秒，`success !== true` → `TURNSTILE_FAILED`，网络错误/非 2xx → `TURNSTILE_UNAVAILABLE`。接入 `createTicket` 放在 Task 2，本任务只提供函数并单测它。
  - 魔数：PNG `89 50 4E 47`，JPEG `FF D8 FF`，WebP `RIFF....WEBP`，声明的 Content-Type 必须与魔数一致。
  - 时区合法性：`try { new Intl.DateTimeFormat('en-US', { timeZone }) } catch → 400`。
- [ ] **Step 4: 运行通过**：`pnpm --filter @sub2api-ticket/server test`、`test:workers`。
- [ ] **Step 5: Commit** `feat: workspace contracts, migration 0005, general/limits/workspace settings`

---

### Task 2: Turnstile 接入新建工单

**Files:**
- Modify: `src/domain/tickets.ts`（`createTicket`）、`src/routes/tickets.ts`、`packages/shared/src/schemas.ts`（`CreateTicketBody.turnstileToken`）、服务端安全响应头（CSP，按现有位置）
- Test: `test/turnstile.test.ts`

**Interfaces:**
- Consumes: Task 1 `getLimits`、`verifyTurnstile`。

- [ ] **Step 1: 写失败测试**（用 `deps.fetch` 假 siteverify）
  - `turnstile off: create works without token`。
  - `turnstile on: missing token → 400 TURNSTILE_FAILED; bad token → 400; good token → 201`；断言 siteverify 收到的表单含 `secret`、`response`、`remoteip`（= Task 6 of P3 的 `clientIp` 结果）。
  - `siteverify unreachable or 5xx → 503 TURNSTILE_UNAVAILABLE and no ticket created, no quota consumed`。
  - `CSP allows challenges.cloudflare.com for script-src and frame-src`。
- [ ] **Step 2–4: 失败 → 实现 → 通过。**
- [ ] **Step 5: Commit** `feat(server): turnstile on ticket creation`

---

### Task 3: 营业时间与 SLA

**Files:**
- Create: `src/domain/sla.ts`、`src/domain/sla-settings.ts`
- Modify: `src/domain/tickets.ts`（`createTicket`、`ticketChangeQueries`、`patchTicket`、DTO 组装）、`src/routes/admin-settings.ts`
- Test: `test/sla.test.ts`、`test/sla-tickets.test.ts`

**Interfaces:**
- Produces:
  - `type Hours = { mode: '24x7' } \| { mode: 'custom', week: (Day \| null)[], timezone: string }`
  - `addBusinessMinutes(start: number, minutes: number, hours: Hours): number`
  - `businessMinutesBetween(a: number, b: number, hours: Hours): number`（a ≥ b 时为 0）
  - `computeDue(createdAt, targetMinutes, pausedMinutes, hours): number` = `addBusinessMinutes(createdAt, targetMinutes + pausedMinutes, hours)`
  - `slaState(t: { status, firstResponseAt, firstResponseDueAt, resolvedAt, resolveDueAt, slaPausedAt }, now): SlaState`：无截止时间 → `none`；`waiting_user` 中 → `paused`；resolved/closed → 两项都按时完成为 `met`，否则 `breached`；未完成的截止时间已过 → `breached`；距最早未完成的截止时间 ≤ `SLA_RISK_WINDOW_MS` → `at_risk`；否则 `ok`。
  - `getSlaSettings(deps)`、`putSlaSettings`、`getAutomationSettings(deps)`、`putAutomationSettings`。
  - `slaQueries(...)`：给 `ticketChangeQueries` 用的列赋值，规则见 Step 3。

- [ ] **Step 1: 写失败测试**
  - `sla.test.ts`（纯函数，不碰数据库）：
    - 24×7：`addBusinessMinutes(t, 90)` = t + 90 分钟。
    - 周一至周五 09:00–18:00，`Asia/Shanghai`：周五 17:30 加 60 分钟 = 下周一 09:30（上海时间）；周六 10:00 创建加 30 分钟 = 周一 09:30。
    - `America/New_York` 在 2026-03-08（夏令时开始）与 2026-11-01（结束）前后各一例，结果按当地墙钟时间正确。
    - `Asia/Kolkata`（+05:30）09:00–18:00：边界精确到分钟。
    - `businessMinutesBetween` 与 `addBusinessMinutes` 互逆：随机 200 组（固定种子）`businessMinutesBetween(s, addBusinessMinutes(s, m)) === m`。
    - 全部 7 天为 null 的 custom 配置被 `SlaSettings` schema 拒绝（至少一天营业）。
    - `slaState` 每个分支一例。
  - `sla-tickets.test.ts`（所有方言，用 `advance`）：
    - `create sets dues from priority targets`；SLA 关闭时为 null。
    - `first public agent reply records first response; internal note does not`。
    - `waiting_user pauses resolution and resumes with credited minutes`：进入 waiting 后 advance 3 小时再用户回复，`resolve_due_at` 比原来晚 180 分钟（24×7）。
    - `priority change recomputes dues from created_at keeping paused credit`。
    - `ticket DTO: agent side has sla, user side omits it`。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现。**
  - 时区偏移：用 `Intl.DateTimeFormat(…, { timeZone, hourCycle: 'h23', year, month, day, hour, minute, second })` 的 `formatToParts` 把 UTC 时刻转成当地墙钟；当地墙钟转 UTC 时先按当前偏移猜测，再用猜测结果的偏移修正一次（处理夏令时）。按天推进：每天求出当地营业窗口的 UTC 起止，与剩余分钟相减；最多推进 3700 天，超过则抛错（配置保证至少一天营业，不会触发）。
  - 写入路径规则（全部在 `ticketChangeQueries` 同一批次）：
    - 创建：SLA 开启时 `first_response_due_at`、`resolve_due_at` 用 `computeDue(created, target, 0)`。
    - 客服第一条公开回复：`first_response_at` 已有逻辑保持。
    - 进入 `waiting_user`：`sla_paused_at = now`。
    - 离开 `waiting_user`：`sla_paused_minutes += businessMinutesBetween(sla_paused_at, now)`，`sla_paused_at = NULL`，`resolve_due_at` 重算。
    - 改优先级：两个截止时间按新目标重算（首次响应已完成的不变）；`sla_warned_at = NULL`。
    - 任何状态变化：`status_changed_at = now`。
    - 用户回复/重新打开使 resolved 回到 open/in_progress 时清空 `resolved_at`（P1 遗留）。
  - 截止时间为 NULL 的工单（迁移前的老工单、SLA 关闭时创建的）保持 NULL。
- [ ] **Step 4: 运行通过**（server、workers）。
- [ ] **Step 5: Commit** `feat(server): business hours and SLA due times`

---

### Task 4: 队列增强、可见范围、提交人信息、重新打开

**Files:**
- Create: `src/domain/visibility.ts`
- Modify: `src/domain/tickets.ts`（`listQueue`、`getTicket*`、`patchTicket`、新增 `reopenTicket`）、`src/domain/state-machine.ts`（`user_reopen`）、`src/routes/agent.ts`、`src/routes/tickets.ts`、`src/auth/middleware.ts`（白名单）、`packages/shared/src/schemas.ts`（`QueueQuery`）
- Test: `test/queue.test.ts`、`test/visibility.test.ts`、`test/reopen.test.ts`

**Interfaces:**
- Produces:
  - `visibleTo(viewer: { userId, role }, settings: WorkspaceSettings)`：返回 Kysely `where` 回调（不限制时为 `null`）；`assertVisible(deps, viewer, ticket)` 不可见时抛 404 `TICKET_NOT_FOUND`。Task 5/6/9 都用它。
  - `reopenTicket(deps, actor, number)`。

- [ ] **Step 1: 写失败测试**（所有方言）
  - `sla_risk view lists due-within-60-min and overdue, excludes paused and resolved`；`counts.sla_risk` 正确。
  - `tag filter, created range filter, body search`：正文里的词能搜到；内部备注里的词也能搜到（客服侧）；`%`、`_` 被转义。
  - `queue items carry sla.state and tags`（标签由 Task 5 写入，本任务先直接插 `ticket_tags` 行测试）。
  - `visibility.test.ts`（`agentVisibility = assigned_and_unassigned`）：agent A 看不到分给 B 的工单——队列（各视图与搜索）、`GET /agent/tickets/:n`、`PATCH` 都 404；管理员不受限；切回 `all` 后可见。
  - `agent detail includes requester summary with ticket and open counts, and parsed context`。
  - `reopen.test.ts`：resolved → 有处理人回到 `in_progress`、无处理人回到 `open`，`resolved_at` 清空，写系统事件；非提交人 403；open 状态 409；受限会话能用，别的工单号 403。
  - `user reply on resolved clears resolved_at`（P1 遗留）。
  - `staff replying on a ticket they requested is treated as a user reply`（P1 遗留）：作者是提交人时按 `user_reply` 处理状态与 `last_user_reply_at`，不记首次响应。
  - `closed ticket still accepts internal notes from staff, rejects public replies`（P1 遗留裁定：保留现状，内部备注不改状态）。
- [ ] **Step 2–4: 失败 → 实现 → 通过。** 正文搜索用 `EXISTS (SELECT 1 FROM messages WHERE ticket_id = tickets.id AND body LIKE ? ESCAPE '\')`。列表的标签用一次 `IN` 查询按页聚合。D1 上队列一页（50 条）的查询次数 ≤ 10，在 `test/worker/` 断言。
- [ ] **Step 5: Commit** `feat(server): sla risk queue, filters, agent visibility scope, reopen`

---

### Task 5: 标签与批量操作

**Files:**
- Create: `src/domain/tags.ts`、`src/domain/bulk.ts`、`src/routes/workspace.ts`
- Modify: `src/routes/admin.ts`（标签管理）、`src/domain/audit.ts`、`src/app.ts`（挂载）
- Test: `test/tags.test.ts`、`test/bulk.test.ts`、`test/worker/bulk.test.ts`

**Interfaces:**
- Produces: `setTicketTags(deps, actor, number, names: string[]): Promise<string[]>`、`listTags(deps)`、`renameTag`、`deleteTag`、`runBulk(deps, actor, body: BulkBody): Promise<BulkResult>`。

- [ ] **Step 1: 写失败测试**
  - `tags are created on first use, case-insensitively unique, display keeps first casing`：先设 `['Billing']` 再设 `['billing','API']`，结果为 `['Billing','API']`，`tags` 表 2 行。
  - `more than 10 tags → 422 TOO_MANY_TAGS; empty or 33-char name → 422 TAG_INVALID`。
  - `admin rename merges into existing name → 409 TAG_EXISTS; delete removes from tickets`。
  - `bulk assigns, changes status, adds and removes tags per ticket, reporting failures individually`：5 张里 1 张已关闭，结果中该张 `ok:false, code:'TICKET_CLOSED'`，其余成功并各自写事件与审计。
  - `bulk respects visibility`：受限客服对不可见工单得到 `ok:false, code:'TICKET_NOT_FOUND'`。
  - `bulk over 20 numbers → 400`。
  - `test/worker/bulk.test.ts`：D1 上 20 张同时改处理人和加标签，计数 D1 查询 ≤ 40（含鉴权）。
- [ ] **Step 2–4: 失败 → 实现 → 通过。** 批量每张工单走现有 `patchTicket` 的写入构造（不复制状态机逻辑）；为控制查询数，先一次读出 20 张工单与可见性，再逐张一个 `atomic` 批次（含标签改动）。
- [ ] **Step 5: Commit** `feat(server): tags and bulk actions`

---

### Task 6: 快捷回复与正在处理

**Files:**
- Create: `src/domain/canned.ts`、`src/domain/presence.ts`
- Modify: `src/routes/workspace.ts`
- Test: `test/canned.test.ts`、`test/presence.test.ts`

**Interfaces:**
- Produces: `listCanned(deps, viewer)`、`createCanned`、`updateCanned`、`deleteCanned`、`touchPresence(deps, viewer, number, mode): Promise<PresenceDto>`、`clearPresence`、`purgePresence(deps): Promise<{ deleted }>`（Task 7 的 cron 调用）。

- [ ] **Step 1: 写失败测试**
  - `agent sees own and shared replies, not other agents' personal ones`。
  - `only admins create or edit shared replies; owners edit their own` → 其他情况 403。
  - `title 101 chars or body 5001 chars → 400`。
  - `presence shows other active viewers and expires after 45s`：A、B 都上报，A 看到 B；advance 46 秒后 A 看不到 B；B 上报 `replying` 后 A 看到 `replying`。
  - `presence respects visibility` → 不可见工单 404。
  - `purgePresence deletes rows older than TTL`。
- [ ] **Step 2–4: 失败 → 实现 → 通过。**
- [ ] **Step 5: Commit** `feat(server): canned replies and presence`

---

### Task 7: 自动化（分配、自动解决/关闭、SLA 预警）与团队变动

**Files:**
- Create: `src/domain/automation.ts`
- Modify: `src/domain/tickets.ts`（创建时自动分配）、`src/domain/categories.ts`（默认处理人）、`src/domain/team.ts`（停用/移除时退回工单、不能改自己）、`src/domain/notify.ts`（`sla_warning`、P3 遗留）、`src/mail/templates.ts`（新模板）、`packages/shared/src/email.ts`（新 kind 与偏好）、`src/jobs/scheduled.ts`、`src/runtime/worker.ts`、`wrangler.jsonc`、`src/domain/prefs.ts`
- Test: `test/automation.test.ts`、`test/team.test.ts`（扩充）、`test/notify.test.ts`（扩充）、`test/worker/scheduled.test.ts`（扩充）、`test/wrangler-config.test.ts`

**Interfaces:**
- Produces:
  - `pickAssignee(deps, categoryId): Promise<string \| null>` 与创建批次里的 `team_members.last_assigned_at` 更新语句。
  - `autoResolve(deps, opts?: { limit?: number })`、`autoClose(deps, opts?)`、`slaWarnings(deps, opts?)`，返回 `{ processed: number }`；`limit` 默认 Node 50、D1 10。
  - `AUTOMATION_CRON = '*/5 * * * *'`，`Job.everyMinutes = 5` 的任务：`slaWarnings`、`autoResolve`、`autoClose`、`purgePresence`。

- [ ] **Step 1: 写失败测试**
  - 分配：
    - `category default assignee wins over round robin`；默认处理人被停用后回落到轮流分配。
    - `round robin rotates among active agents by last_assigned_at`：3 个客服，连建 4 张，处理人依次为 A、B、C、A；停用 B 后跳过 B；无客服时不分配。
    - `auto-assigned ticket notifies the assignee with kind assigned`。
  - 自动解决/关闭（advance 时间）：
    - `waiting_user for 7 days is auto-resolved with an event and a ticket_resolved notification`；`autoResolveDays = 0` 时不处理。
    - `resolved for 7 days is auto-closed without mail`。
    - `user reply racing auto-resolve wins`：用 hook 在自动解决读取之后、写入之前插入一条用户回复，结果状态为 `in_progress`/`open`，没有 resolved 事件。
  - SLA 预警：
    - `ticket entering the 60-minute window warns the assignee once`；未分配时发给开启 `newTicket` 的客服；偏好 `slaWarning=false` 的人不收；改优先级后可再次预警。
  - 团队：
    - `deactivating or removing an agent unassigns their open tickets with events and one audit entry`。
    - `admin cannot demote, deactivate or remove self → 400 CANNOT_MODIFY_SELF`。
    - `team list shows each member's notification prefs overview`（未设置时全为 true）。
  - P3 遗留（通知）：
    - `user reply with unreachable assignee falls back to newTicket staff`。
    - `info_requested only on transition into waiting_user`。
    - `staff requester can turn off replies`。
  - 调度：
    - `wrangler-config`：crons 恰为 `["* * * * *", "*/15 * * * *", "*/5 * * * *"]`，每个都能被 `jobsForCron` 识别。
    - `test/worker/scheduled.test.ts`：`*/5` 调用在 10 张待处理工单下 D1 查询 ≤ 40。
- [ ] **Step 2–4: 失败 → 实现 → 通过。**
  - 自动解决语句的守卫：`status = 'waiting_user' AND status_changed_at = :seen`，配合事件与通知的"落地才写"守卫（沿用 P3 notify 的模式）。
  - 停用/移除退回工单用集合语句：一条 `INSERT … SELECT` 写事件、一条 `UPDATE` 改处理人与状态，放同一个 `atomic`。
- [ ] **Step 5: Commit** `feat(server): auto-assign, auto-resolve/close, sla warnings, team hand-back`

---

### Task 8: 满意度、统计、审计日志与 CSV

**Files:**
- Create: `src/domain/satisfaction.ts`、`src/domain/stats.ts`、`src/domain/csv.ts`、`src/domain/audit-query.ts`、`src/routes/reports.ts`
- Modify: `src/routes/tickets.ts`（评分）、`src/auth/middleware.ts`（白名单）、`src/domain/outbox.ts` 与 `src/mail/templates.ts`（`rating.link`）
- Test: `test/satisfaction.test.ts`、`test/stats.test.ts`、`test/csv.test.ts`、`test/audit-query.test.ts`、`test/worker/stats.test.ts`

**Interfaces:**
- Produces: `rateTicket(deps, actor, number, body)`、`computeStats(deps, days): Promise<StatsDto>`、`toCsv(rows: string[][]): string`、`listAudit(deps, query)`、`auditCsv(deps, query)`。

- [ ] **Step 1: 写失败测试**
  - 满意度：`requester rates resolved ticket once`（第二次 409 `ALREADY_RATED`）；open 状态 409 `INVALID_TRANSITION`；客服评分 403；受限会话能评自己的这张；`resolved mail contains rating link ending in #rate`。
  - 统计（固定时间、`general.timezone='Asia/Shanghai'`）：造 10 张工单（不同创建日、首响时长、解决时长、评分、SLA 达成与否），断言 `daily` 按上海自然日分桶、中位数与 P90（用最近秩法：P90 = 排序后第 `ceil(0.9·n)` 个）、SLA 百分比、评分分布、各客服数据；`days` 不是 7/30/90 → 400；agent 可看，user 403。
  - `csv.test.ts`：`=1+1`、`+x`、`-x`、`@x`、`\tx`、`\rx` 前置 `'`；逗号、引号、换行被正确加引号；输出以 BOM 开头、CRLF 结尾。
  - 审计：按 action、actor、时间筛选；分页；CSV 导出与 JSON 内容一致；超过 10,000 行时最后一行为截断提示。
  - `test/worker/stats.test.ts`：D1 上统计 ≤ 10 次查询。
- [ ] **Step 2–4: 失败 → 实现 → 通过。** 统计按窗口读出所需列（不是整行）后在 JS 里计算。
- [ ] **Step 5: Commit** `feat(server): satisfaction, stats, audit log and csv export`

---

### Task 9: sub2api 用户上下文与连通性检测

**Files:**
- Create: `src/domain/user-context.ts`
- Modify: `src/integrations/sub2api.ts`、`test/fake-sub2api.ts`、`src/routes/workspace.ts`、`src/routes/admin-settings.ts`
- Test: `test/user-context.test.ts`

**Interfaces:**
- Produces: `checkSub2api(deps): Promise<{ ok, status, latencyMs, error? }>`、`fetchRequesterContext(deps, viewer, number): Promise<RequesterContextDto>`。

- [ ] **Step 1: 核实 sub2api 管理接口**：阅读 sub2api 的开源代码（README 中链接的仓库），找到"按用户 ID 查询用户详情（余额、分组）"和"该用户最近用量"的管理接口、鉴权头格式、响应结构，记录在报告里，附源码文件与行号。核实不到的字段不实现，报告写明。
- [ ] **Step 2: 写失败测试**（fake-sub2api 按核实到的接口实现）
  - `disabled → 409 USER_CONTEXT_DISABLED`；`enabled shows verified fields with labels`；`api key never appears in responses or logs`；`sub2api 5xx or timeout → 502 SUB2API_UNAVAILABLE`；`respects visibility`。
  - `check-sub2api reports reachable with status and latency; unreachable gives ok:false`：请求 `{SUB2API_BASE_URL}/` 的任意 HTTP 响应都算可达，5 秒超时，`redirect: 'manual'`。
- [ ] **Step 3–4: 实现 → 通过。**
- [ ] **Step 5: Commit** `feat(server): optional sub2api user context and connectivity check`

---

### Task 10: P3 遗留：链接吊销与收尾

**Files:**
- Modify: `src/security/ticket-link.ts`、`src/auth/session.ts`、`src/auth/middleware.ts`、`src/auth/routes.ts`、`src/routes/email.ts`、`src/mail/templates.ts`、`src/domain/outbox.ts`、`test/worker/smoke.test.ts`
- Test: `test/ticket-link.test.ts`、`test/outbox.test.ts`、`test/templates.test.ts`（扩充）

**Interfaces:**
- Consumes: 设置键 `links`（`{ generation: number }`，默认 0）。

- [ ] **Step 1: 写失败测试**
  - `revoking links invalidates issued codes and scoped sessions immediately`：吊销后旧 `k` 换会话 → `LINK_INVALID`，已有受限会话 → 401，错误码与会话过期时相同；新邮件里的链接可用；审计 `links.revoke`。
  - `auth responses carry Cache-Control: no-store`（`/auth/exchange`、`/auth/link`）。
  - `/auth/link with links disabled returns LINKS_DISABLED even for a malformed body`。
  - `bare {{link}} in a custom template survives intact in the text part`（含 `_` 与 `-` 的 k）。
  - `healthz does not report failing while a backlog drains if a send succeeded in the last 10 minutes`。
  - `resend-failed audit count equals rows actually reset`。
  - `worker smoke healthz test sets its own email config`（不依赖前一个测试）。
  - 发信错误归类（P3 遗留）：Cloudflare 未知的 `E_` 错误码 → 可重试；Resend 409 → 永久；SMTP 服务器回复原文不出现在 502 响应体里（日志里截断到 200 字符）。
  - `empty fromName sends a bare address everywhere consistently`：fromName 为空时三种发信方式都只发地址，不发 `"" <addr>`。
  - P2 遗留：S3 `boolFlag` 接受 `TRUE`/`True`；附件文件名去掉 bidi 控制字符（U+202A–U+202E、U+2066–U+2069）；HMAC 密钥按 secret 缓存，不在每次调用时重新导入；同一响应里的附件 URL 并行签名（`Promise.all`）。
- [ ] **Step 2–4: 失败 → 实现 → 通过。** 链接代际放进 HMAC 派生信息：`deriveKey(secret, 'ticket-link:' + generation)`；受限会话的 `scp` 增加 `g`，中间件比对当前代际。
- [ ] **Step 5: Commit** `fix(server): link revocation and P3 follow-ups`

---

### Task 11: 前端——后台页面

**Files:**
- Create: `pages/GeneralSettingsAdmin.vue`、`LimitsAdmin.vue`、`SlaAdmin.vue`、`WorkspaceAdmin.vue`、`TagsAdmin.vue`、`AuditLog.vue`、`Stats.vue`、`UserContextAdmin.vue`
- Modify: `router.ts`、`App.vue`（导航分组：工作台 / 设置 / 邮件 / 报表）、`api.ts`（CSV 下载：带 Bearer 取 blob 后触发下载）、`i18n/{zh-CN,en}.ts`、`site.ts`（品牌：主题色写入 CSS 变量 `--brand`，Logo，默认语言）、`pages/CategoriesAdmin.vue`（默认处理人）、`pages/TeamAdmin.vue`（不能改自己的按钮置灰；显示每人的通知偏好概览）、`pages/EmailSettingsAdmin.vue`（去掉站名，提示去"常规"修改；"吊销所有邮件链接"按钮在链接设置旁，二次确认）
- Test: `packages/web/test/admin-settings.test.ts`、`stats.test.ts`、`audit.test.ts`

**Interfaces:**
- Consumes: HTTP 契约。

- [ ] **Step 1: 写失败测试**
  - 每个设置页：加载 → 编辑 → 保存发出符合 schema 的请求；服务端 400/422 的错误码显示为对应文案；保存成功提示在再次编辑时消失（P2 遗留）。
  - `SlaAdmin`：7×24 与自定义切换；自定义时每天可勾选营业及起止时间，`end <= start` 时前端即提示；目标分钟数旁显示换算（如"8 小时"）。
  - `LimitsAdmin`：Turnstile 开启但缺 key 时保存按钮禁用并提示；secret 显示"已设置"，留空表示不改。
  - `UserContextAdmin`：开启前必须勾选"我了解此 key 拥有 sub2api 管理员全部权限"。
  - `Stats`：7/30/90 切换；`truncated` 时显示提示；导出按钮调用 `/api/stats.csv`。
  - `AuditLog`：筛选与分页参数正确；导出调用 `.csv`。
  - `site.ts`：`/api/public/site` 的主题色写入 `--brand`，Logo 出现在页头，URL 无 `lang` 时用 `defaultLocale`。
- [ ] **Step 2–4: 失败 → 实现 → 通过**（`pnpm --filter @sub2api-ticket/web test`、`build`）。
- [ ] **Step 5: Commit** `feat(web): admin settings, audit log and stats pages`

---

### Task 12: 前端——工作台与用户侧

**Files:**
- Create: `components/SlaBadge.vue`、`TagEditor.vue`、`BulkBar.vue`、`PresenceBanner.vue`、`CannedPicker.vue`、`RequesterPanel.vue`、`RatingWidget.vue`、`TurnstileWidget.vue`、`pages/CannedReplies.vue`
- Modify: `pages/AgentQueue.vue`（SLA 风险标签页、标签/时间筛选、多选与批量条）、`components/TicketTable.vue`（SLA 徽标、标签、勾选框）、`pages/TicketDetail.vue` 与 `components/StaffPanel.vue`（侧栏：提交人、关联信息、SLA 倒计时、标签、用户上下文按钮；正在处理提示）、`components/ReplyBox.vue`（插入快捷回复）、`pages/NewTicket.vue`（Turnstile；`?from=N` 时正文预填"关联工单 #N"）、用户侧详情（重新打开按钮、已关闭时"新建工单并引用"、评分组件 `#rate` 锚点）、`components/AttachmentComposer.vue`（超过每条上限时提示而不是静默丢弃，P2 遗留）、`pages/NotificationPrefs.vue`（客服的 `replies` 与 `slaWarning`）、i18n
- Test: `packages/web/test/workspace.test.ts`、`rating.test.ts`、`turnstile.test.ts`

- [ ] **Step 1: 写失败测试**
  - 队列：SLA 风险标签页请求 `view=sla_risk`；勾选 3 张后批量分配发出 `numbers` 与 `action`，部分失败时逐行显示原因；最多勾选 20 张。
  - 详情：侧栏显示提交人信息与关联信息；SLA 倒计时每分钟刷新，状态颜色与 `sla.state` 对应；标签编辑调用 `PUT …/tags`；另一位客服在场时显示提示（每 15 秒轮询，离开页面时 `DELETE`，组件卸载时停止轮询）；用户上下文未开启（409）时隐藏按钮。
  - 快捷回复：选择后在光标处插入并替换变量；个人/共享管理页按权限显示编辑按钮。
  - 用户侧：resolved 显示"重新打开"；closed 显示"新建工单并引用"跳到 `/new?from=N`；resolved/closed 且未评分时显示评分组件，提交后显示已评；受限会话下评分与重新打开可用，其他白名单外的操作仍隐藏。
  - Turnstile：`turnstileSiteKey` 为空时不加载脚本；非空时加载 `api.js` 一次并在提交时带上 token；token 过期回调后禁用提交。
  - 附件：超过 `maxPerMessage` 时显示提示。
  - P2/P3 遗留（前端）：上传组件各删除按钮的 aria-label 带文件名、进度条有 `role="progressbar"` 与 `aria-valuenow`、拖拽离开子元素时不闪烁；图片灯箱 `Teleport` 到 body 并在关闭后把焦点还给触发元素；已打开的邮件链接页面在链接被关闭或吊销后跳到会话错误页而不是行内报错；退订页提交前显示要退订的通知类别（服务端 `GET /api/unsubscribe?t=` 若不存在，用令牌里已有的信息在前端解码显示——令牌格式见 `src/security/` 的退订令牌；需要服务端配合时在 T13 联调里补）；模板编辑页的变量列表显示中文/英文说明。
- [ ] **Step 2–4: 失败 → 实现 → 通过。**
- [ ] **Step 5: Commit** `feat(web): workspace tools, rating, reopen and turnstile`

---

### Task 13: 文档与端到端测试

**Files:**
- Create: `e2e/workspace.spec.ts`
- Modify: `docs/UPGRADING.md`（P3 → P4，中英文）、`README.md`（功能列表）、`packages/server/wrangler.jsonc` 注释、`e2e/mock-sub2api.ts`（若 Task 9 需要）
- Test: `e2e/workspace.spec.ts`

- [ ] **Step 1: 写 e2e**（串行）：
  1. 管理员设置站名、主题色和时区，用户页面标题与按钮颜色随之变化。
  2. 管理员开启轮流分配；用户新建两张工单，分别分给两位客服。
  3. 客服 A 在队列按标签筛选；批量给两张工单加标签并改状态。
  4. 客服 A 打开工单，客服 B 同时打开，B 页面出现"A 正在查看"。
  5. 客服插入快捷回复并设为"待用户回复"，工单显示 SLA 暂停；用户回复后回到处理中，SLA 恢复计时。（自动解决依赖真实天数，由 Task 7 的服务端测试覆盖，e2e 不做。）
  6. 用户在工单页评分；管理员在统计页看到评分与工单量，导出 CSV 下载成功。
  7. 管理员在审计日志里筛选到上述设置变更。
- [ ] **Step 2: 修复联调中发现的契约偏差**，偏差在哪一侧就改哪一侧，单独提交。
- [ ] **Step 3: UPGRADING.md**：迁移 0005 自动执行；Workers 要加第三个 cron `*/5 * * * *`（`wrangler.jsonc` 已含，自定义过 crons 的部署要手动加）；Turnstile 开启步骤（在 Cloudflare 后台创建站点、填 site key 与 secret）；老工单没有 SLA；站名移到"常规"；用户上下文的风险提示；"吊销所有邮件链接"按钮替代更换 `APP_SECRET`。
- [ ] **Step 4: 全量验证**：根目录 `pnpm lint && pnpm typecheck && pnpm test`、`test:workers`、e2e 全部、`wrangler deploy --dry-run`。
- [ ] **Step 5: Commit** `feat: workspace docs and e2e flow`

---

## 执行顺序

- **服务端线**：T1 → T2 → T3 → T4 → T5 → T6 → T7 → T8 → T9 → T10。T3 的 SLA 列和 T4 的可见范围被后面的任务使用。
- **前端线**：T11 → T12，在独立 worktree 中、T1 合入后开始，与服务端 T2–T10 并行，只依赖"HTTP 契约"。
- **最后**：T13，在两条线合并之后。

## 不在本期范围（明确推迟）

- 节假日日历（营业时间只按星期配置）：P5 之后视需求。
- 自定义报表、图表钻取：统计只给固定指标。
- 队列"保存的视图"：不做。
- 工单合并/拆分：不做。
- 投递记录与审计日志的保留期清理：P5（与备份、保留策略一起）。
- 统一逻辑备份与恢复、发布与文档站：P5。

# P1 地基与最小闭环 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付一个能在 Node（SQLite/PostgreSQL）和 Cloudflare Workers（D1）上运行的工单系统最小闭环：sub2api 用户免登录进入，提交并跟进工单；客服在队列里接单、回复、写内部备注、改状态；管理员管理团队和分类。

**Architecture:** pnpm monorepo，分三个包：`shared`（zod schema 与枚举）、`server`（Hono 应用工厂 `createApp(deps)`，业务逻辑放在 `domain/`，数据库通过 Kysely 方言注入）、`web`（Vue 3 SPA）。运行时入口很薄：`runtime/node.ts` 和 `runtime/worker.ts` 只负责组装依赖，然后调用同一个 `createApp`。

**Tech Stack:** Node 24、pnpm 10.34.9（corepack）、TypeScript 6.0.3、Hono 4.13、Kysely 0.29 + better-sqlite3 13 / pg 8 / kysely-d1 0.4、jose 6、zod 4、Vue 3.5 + vue-router 5 + vue-i18n 11 + Tailwind 4、marked 18 + DOMPurify 3、vitest 4.1.12、@cloudflare/vitest-pool-workers 0.23、wrangler 4、Playwright 1.65、Biome 2、tsup 9。

**Spec:** `docs/superpowers/specs/2026-12-07-ticket-center-design.md`

## Global Constraints

- 许可证 MIT；README 需写明"非 sub2api 官方项目"（README 在 P5 完善，P1 只放占位版本）。
- sub2api 的 token **不得**写入数据库、日志或响应体；服务端只信任环境变量 `SUB2API_BASE_URL`，不从请求中读取。
- 会话令牌有效期 12 小时，通过 `Authorization: Bearer` 发送，不使用 Cookie。
- 角色只有 `user` / `agent` / `admin` 三种。sub2api `role=admin` 的用户自动成为 `admin`。
- 工单状态只有 `open` / `in_progress` / `waiting_user` / `resolved` / `closed` 五种；优先级只有 `low` / `normal` / `high` / `urgent` 四种。
- 限流默认值：每用户每小时最多新建 5 张工单，同时最多 10 张未关闭工单，每小时最多回复 60 条。
- 标题 1–200 个字符（按 code point 计），正文 1–20000 个字符。
- 主键统一用 UUIDv7 文本；时间戳统一存毫秒整数（PG 中为 `bigint`，读取时必须转成 `number`）。
- 工单编号是从 1 开始递增的整数，展示时补零到 6 位：`#000123`。
- 运行时不使用交互式事务，因为 D1 不支持。需要原子性时，用 `db/atomic.ts` 中的 `atomic()` 一次提交一批语句。
- 界面支持 `zh-CN` 和 `en` 两种语言，主题支持 `light` / `dark`。
- 错误响应格式统一为 `{"error":{"code":"<SNAKE_CASE>","message":"..."}}`。

## Review Focus

1. **同一用户并发换取会话**（用户同时开两个标签页）：不能出现重复的用户行，应依靠 `ON CONFLICT(sub2api_user_id)` 做 upsert。测试 `exchange is idempotent under concurrency` 放在 Task 4。
2. **sub2api 不可用**（超时、返回 Cloudflare 的 HTML 错误页、返回 5xx）：换取会话应返回 `502 SUB2API_UNAVAILABLE`，不能是 500，也不能卡死。超时 5 秒。测试放在 Task 4。
3. **按邮箱预先添加的客服，邮箱大小写与实际不一致**：首次登录时仍应能自动关联。测试 `binds pending member case-insensitively` 放在 Task 5。
4. **PostgreSQL 的 bigint 返回字符串**：API 里的 `number` 和时间戳在 SQLite 与 PostgreSQL 下都应是 JSON 数字。测试 `numeric fields are numbers on every dialect` 放在 Task 6，在双方言下运行。
5. **标题含 emoji 或超长、正文含 `<script>`**：标题按 code point 计数，emoji 不能被截断。正文原样保存，前端渲染时消毒。测试分别放在 Task 6（`subject length counts code points`）和 Task 8（`sanitizes script in markdown`）。

---

## 文件结构

```
package.json                    根脚本：lint / typecheck / test / build
pnpm-workspace.yaml
biome.json
tsconfig.base.json
.github/workflows/ci.yml
LICENSE  README.md
packages/shared/src/
  enums.ts                      Role / TicketStatus / Priority / MessageKind 常量与类型
  schemas.ts                    所有请求体 zod schema
  index.ts
packages/server/
  migrations/sqlite/0001_init.sql     SQLite 与 D1 共用（wrangler 的 migrations_dir 指向这里）
  migrations/postgres/0001_init.sql
  wrangler.jsonc
  src/
    app.ts                      createApp(deps): Hono
    deps.ts                     AppDeps 类型
    env.ts                      parseEnv()
    errors.ts                   AppError、错误处理中间件
    ids.ts                      uuidv7()、formatTicketNo()
    db/schema.ts                Kysely Database 接口
    db/dialects.ts              createSqliteDb / createPostgresDb / createD1Db
    db/migrate.ts               migrateNode(db, dialect)
    db/atomic.ts                atomic()
    integrations/sub2api.ts     fetchProfile()
    auth/session.ts             signSession / verifySession
    auth/middleware.ts          requireAuth / requireRole
    auth/routes.ts
    security/headers.ts
    logging/logger.ts           createLogger / redact
    domain/users.ts
    domain/team.ts
    domain/categories.ts
    domain/state-machine.ts
    domain/tickets.ts
    domain/rate-limit.ts
    domain/audit.ts
    routes/tickets.ts  routes/agent.ts  routes/admin.ts
    runtime/node.ts  runtime/worker.ts
  test/
    helpers.ts                  createTestContext({dialect})、fakeSub2api
    *.test.ts
    worker/*.test.ts            在 vitest-pool-workers 中运行
packages/web/
  index.html  vite.config.ts
  src/
    main.ts  App.vue  router.ts
    session.ts                  bootstrapSession()
    api.ts                      api<T>(path, init)
    i18n/{index.ts, zh-CN.ts, en.ts}
    markdown.ts                 renderMarkdown()
    views/  MyTickets.vue NewTicket.vue TicketDetail.vue AgentQueue.vue TeamAdmin.vue CategoriesAdmin.vue SessionError.vue
    components/  StatusBadge.vue PriorityBadge.vue MessageList.vue ReplyBox.vue StaffPanel.vue
  test/*.test.ts
e2e/
  mock-sub2api.ts               模拟 sub2api：/api/v1/user/profile 和 /custom/:id 的 iframe 页
  flow.spec.ts
  playwright.config.ts
Dockerfile  docker-compose.yml  docker-compose.postgres.yml  .dockerignore
```

---

### Task 1: Monorepo 脚手架与 CI

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `biome.json`, `tsconfig.base.json`, `.gitignore`, `LICENSE`, `README.md`, `.github/workflows/ci.yml`
- Create: `packages/shared/{package.json,tsconfig.json,src/enums.ts,src/schemas.ts,src/index.ts}`
- Test: `packages/shared/test/schemas.test.ts`

**Interfaces:**
- Produces（`@sub2api-ticket/shared`）：
  - `ROLES = ['user','agent','admin'] as const; type Role`
  - `TICKET_STATUSES = ['open','in_progress','waiting_user','resolved','closed'] as const; type TicketStatus`
  - `PRIORITIES = ['low','normal','high','urgent'] as const; type Priority`
  - `MESSAGE_KINDS = ['public','internal','event'] as const; type MessageKind`
  - zod schema：
    - `ExchangeBody {token: string(1..4096)}`
    - `CreateTicketBody {subject, categoryId: string, priority?: Priority='normal', body, context?: {apiKeyName?, group?, model?, requestId?, occurredAt?: number}}`
    - `ReplyBody {body, kind?: 'public'|'internal'='public', setStatus?: 'in_progress'|'waiting_user'|'resolved'}`
    - `AgentPatchBody {status?, priority?, categoryId?, assigneeId?: string|null}`（至少要有一个字段）
    - `TeamMemberBody {email?: string, sub2apiUserId?: number, role: 'agent'|'admin'}`（email 和 sub2apiUserId 至少有一个）
    - `CategoryBody {nameZh(1..50), nameEn(1..50), descriptionZh?, descriptionEn?, sort?: int=0, active?: bool=true}`
    - `QueueQuery {view: 'unassigned'|'mine'|'waiting'|'all'='all', status?, priority?, categoryId?, assigneeId?, q?: string(..100), page: int>=1=1, pageSize: 1..100=20}`
  - 导出 `subjectSchema`：`string.trim()`，按 `[...s].length` 校验 1–200；`bodySchema`：长度 1–20000。

- [ ] **Step 1:** `corepack pnpm@10.34.9 init`；根 `package.json` 设置 `"private": true`、`"packageManager": "pnpm@10.34.9"`、`"engines": {"node": ">=22"}`，脚本 `lint: biome check .`、`typecheck: pnpm -r typecheck`、`test: pnpm -r test`、`build: pnpm -r build`。workspace 为 `packages/*`。`tsconfig.base.json` 使用 `strict`、`target ES2023`、`module ESNext`、`moduleResolution Bundler`、`noUncheckedIndexedAccess`。LICENSE 为 MIT，`Copyright (c) 2026 zmq175`。README 先放一句话说明，加上"非官方"声明。
- [ ] **Step 2: 写失败的测试** `packages/shared/test/schemas.test.ts`：
  ```ts
  test('subject length counts code points', () => {
    expect(subjectSchema.safeParse('😀'.repeat(200)).success).toBe(true)
    expect(subjectSchema.safeParse('😀'.repeat(201)).success).toBe(false)
    expect(subjectSchema.safeParse('   ').success).toBe(false)
  })
  test('agent patch requires a field', () => {
    expect(AgentPatchBody.safeParse({}).success).toBe(false)
    expect(AgentPatchBody.safeParse({ assigneeId: null }).success).toBe(true)
  })
  test('team member needs email or id', () => {
    expect(TeamMemberBody.safeParse({ role: 'agent' }).success).toBe(false)
    expect(TeamMemberBody.safeParse({ role: 'agent', email: 'A@B.co' }).success).toBe(true)
  })
  ```
- [ ] **Step 3:** 运行 `corepack pnpm --filter @sub2api-ticket/shared test`，预期 FAIL（模块不存在）。
- [ ] **Step 4:** 实现 `enums.ts` 和 `schemas.ts`。
- [ ] **Step 5:** 重新运行测试，预期 3 个 PASS；再运行 `corepack pnpm lint && corepack pnpm typecheck`，预期无错误。
- [ ] **Step 6:** 编写 `ci.yml`：在 push 和 PR 时触发，job `check` 依次执行 corepack enable → `pnpm install --frozen-lockfile` → lint → typecheck → test。
- [ ] **Step 7:** 提交：`chore: scaffold monorepo and shared schemas`

---

### Task 2: 数据库层（三种方言 + 迁移 + atomic）

**Files:**
- Create: `packages/server/{package.json,tsconfig.json,vitest.config.ts}`
- Create: `packages/server/migrations/sqlite/0001_init.sql`, `packages/server/migrations/postgres/0001_init.sql`
- Create: `packages/server/src/db/{schema.ts,dialects.ts,migrate.ts,atomic.ts}`, `packages/server/src/ids.ts`
- Test: `packages/server/test/db.test.ts`, `packages/server/test/helpers.ts`（本任务只写数据库部分）

**Interfaces:**
- Produces：
  - `type Dialect = 'sqlite'|'postgres'|'d1'`
  - `type Db = Kysely<Database>`；`createSqliteDb(path: string): Db`（开启 WAL 和 `foreign_keys=ON`）、`createPostgresDb(url: string): Db`（`pg.types.setTypeParser(20, Number)`）、`createD1Db(binding: D1Database): Db`
  - `migrateNode(db: Db, dialect: 'sqlite'|'postgres', dir: string): Promise<string[]>`：返回本次执行的迁移文件名
  - `atomic(db: Db, dialect: Dialect, queries: CompiledQuery[]): Promise<void>`：D1 下用 `binding.batch`，其他方言下包在一个事务里
  - `uuidv7(): string`（`ids.ts` 自己实现，不引入依赖）；`formatTicketNo(n: number): string` → `'#000123'`
  - `Database` 表结构（列名用 snake_case，Kysely 配置 `CamelCasePlugin`，所以 TS 里是 camelCase）：
    - `users(id, sub2api_user_id INT UNIQUE NOT NULL, email, username, sub2api_role, status, created_at, updated_at)`
    - `team_members(id, user_id NULL UNIQUE REFERENCES users, sub2api_user_id NULL, email_lower NULL, role, active INT, created_by NULL, created_at)`，并对 `email_lower` 和 `sub2api_user_id` 分别建部分唯一索引
    - `categories(id, name_zh, name_en, description_zh NULL, description_en NULL, sort INT, active INT, created_at, updated_at)`
    - `tickets(id, number INT UNIQUE, requester_id REFERENCES users, subject, category_id REFERENCES categories, priority, status, assignee_id NULL REFERENCES users, context_json NULL, created_at, updated_at, last_activity_at, first_response_at NULL, resolved_at NULL, closed_at NULL, last_user_reply_at NULL, last_agent_reply_at NULL)`，索引：`(requester_id, status)`、`(status, assignee_id)`、`last_activity_at`
    - `messages(id, ticket_id REFERENCES tickets, author_id NULL REFERENCES users, kind, body, event_json NULL, created_at)`，索引：`(ticket_id, created_at)`
    - `audit_logs(id, actor_id NULL, action, target_type, target_id, data_json NULL, created_at)`
    - `counters(name PRIMARY KEY, value INT)`，初始写入 `('ticket_number', 0)`
    - `rate_limits(key PRIMARY KEY, window_start INT, count INT)`
    - `settings(key PRIMARY KEY, value_json, updated_at)`
  - 迁移记录表与 wrangler 保持一致：`d1_migrations(id INTEGER PK, name TEXT UNIQUE, applied_at TEXT)`；PostgreSQL 下用同名同结构的表。
- 测试辅助：`dialectsUnderTest(): Dialect[]` 返回 `['sqlite']`；设置了 `TEST_DATABASE_URL` 时追加 `'postgres'`。`freshDb(dialect): Promise<Db>`：SQLite 用 `:memory:`；PostgreSQL 为每个测试新建一个随机 schema 并设置 `search_path`。

- [ ] **Step 1: 写失败的测试** `db.test.ts`，用 `describe.each(dialectsUnderTest())` 跑每种方言：
  ```ts
  test('migrations apply once', async () => {
    const db = await freshDb(d)            // freshDb 内部已经迁移过一次
    expect(await migrateNode(db, d, dir)).toEqual([])
  })
  test('atomic rolls back on failure', async () => {
    const ok = db.insertInto('counters').values({ name: 'x', value: 1 }).compile()
    const dup = db.insertInto('counters').values({ name: 'x', value: 2 }).compile()
    await expect(atomic(db, d, [ok, dup])).rejects.toThrow()
    expect(await db.selectFrom('counters').where('name', '=', 'x').selectAll().execute()).toEqual([])
  })
  test('bigint columns come back as numbers', async () => {
    await db.insertInto('rate_limits').values({ key: 'k', windowStart: 1_700_000_000_000, count: 1 }).execute()
    const r = await db.selectFrom('rate_limits').selectAll().executeTakeFirstOrThrow()
    expect(typeof r.windowStart).toBe('number')
  })
  ```
  另在 `ids.test.ts` 中：`formatTicketNo(123) === '#000123'`、`formatTicketNo(1234567) === '#1234567'`；连续生成 1000 个 uuidv7，按字典序排序后应保持生成顺序。
- [ ] **Step 2:** 运行 `corepack pnpm --filter @sub2api-ticket/server test db ids`，预期 FAIL。
- [ ] **Step 3:** 编写两份 `0001_init.sql`。SQLite 中时间戳用 `INTEGER`，PostgreSQL 中用 `BIGINT`；布尔值统一用整数 0/1。
- [ ] **Step 4:** 实现 `schema.ts`、`dialects.ts`、`migrate.ts`、`atomic.ts`、`ids.ts`。`migrateNode` 读取目录中的 `*.sql` 并排序，跳过 `d1_migrations` 里已经记录的文件，然后逐个执行 SQL 并写入记录。
- [ ] **Step 5:** 运行 SQLite 测试，预期 PASS；再用 `docker run -d -e POSTGRES_PASSWORD=t -p 55432:5432 postgres:17` 启动 PostgreSQL（本机没有 Docker 时跳过，由 CI 验证），设置 `TEST_DATABASE_URL=postgres://postgres:t@localhost:55432/postgres` 后运行测试，预期 PASS。
- [ ] **Step 6:** 在 `ci.yml` 中新增 job `postgres`：`services: postgres:17`，设置 `TEST_DATABASE_URL` 后运行 server 测试。
- [ ] **Step 7:** 提交：`feat(server): database layer with sqlite/postgres/d1 dialects`

---

### Task 3: 应用工厂、配置、日志脱敏、安全头

**Files:**
- Create: `packages/server/src/{app.ts,deps.ts,env.ts,errors.ts,security/headers.ts,logging/logger.ts}`
- Test: `packages/server/test/{env.test.ts,logger.test.ts,app.test.ts}`

**Interfaces:**
- Produces：
  - `parseEnv(raw: Record<string,string|undefined>): Env`，字段：
    - `SUB2API_BASE_URL`：URL，去掉末尾的 `/`
    - `PUBLIC_URL`：URL
    - `APP_SECRET`：长度 ≥32
    - `DB_DRIVER`：`'sqlite'|'postgres'|'d1'`
    - `SQLITE_PATH`：默认 `./data/tickets.db`
    - `DATABASE_URL`：可选，`DB_DRIVER=postgres` 时必填
    - `PORT`：默认 8080
    - `BOOTSTRAP_ADMIN_EMAILS`：逗号分隔，解析后转小写数组
    - `LOG_LEVEL`：默认 `info`
    - 校验失败时抛错，错误信息列出全部出错的字段名。
  - `interface AppDeps { env: Env; db: Db; dialect: Dialect; fetch: typeof fetch; now: () => number; logger: Logger }`
  - `createApp(deps: AppDeps): Hono`：挂载 `/api/*` 路由、错误处理和安全头；提供 `GET /healthz` → `{ok: true, db: true}`。
  - `class AppError(status: number, code: string, message: string)`；未知错误统一返回 `500 INTERNAL`，并记录日志（已脱敏）。
  - `createLogger(level): Logger`（`info/warn/error(msg, data?)`，每条输出一行 JSON 到 stdout）；`redact(v: unknown): unknown`
  - `securityHeaders(sub2apiOrigin: string)`：Hono 中间件，设置以下响应头：
    - `Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors <origin>; base-uri 'none'; object-src 'none'`
    - `Referrer-Policy: no-referrer`
    - `X-Content-Type-Options: nosniff`

- [ ] **Step 1: 写失败的测试**：
  - `env.test.ts`：缺少 `APP_SECRET` 和 `PUBLIC_URL` 时抛错，错误信息同时包含这两个名字；`SUB2API_BASE_URL='https://a.co/'` 解析后为 `'https://a.co'`。
  - `logger.test.ts`：`redact({token:'x', headers:{Authorization:'Bearer y'}, url:'https://t.co/?token=abc&lang=zh', nested:{apiKey:'k', password:'p'}})` 的结果中不含 `x`、`y`、`abc`、`k`、`p`，`lang=zh` 保留。
  - `app.test.ts`：`GET /healthz` 返回 200 和 `{ok:true, db:true}`，响应头中 `content-security-policy` 包含 `frame-ancestors https://sub2api.test`，`referrer-policy` 为 `no-referrer`；`GET /api/nope` 返回 `404 {error:{code:'NOT_FOUND'}}`。
- [ ] **Step 2:** 运行测试，预期 FAIL。
- [ ] **Step 3:** 实现上述文件。`test/helpers.ts` 增加 `createTestContext({dialect})`，返回 `{app, db, deps, sub2api: fakeSub2api}`。其中 `env.SUB2API_BASE_URL='https://sub2api.test'`，`now` 可在测试中手动推进（`ctx.advance(ms)`）。
- [ ] **Step 4:** 运行测试，预期 PASS。
- [ ] **Step 5:** 提交：`feat(server): app factory, env, redacting logger, security headers`

---

### Task 4: sub2api 对接、token 交换与会话

**Files:**
- Create: `packages/server/src/integrations/sub2api.ts`, `src/auth/{session.ts,middleware.ts,routes.ts}`, `src/domain/users.ts`
- Test: `packages/server/test/auth.test.ts`

**Interfaces:**
- Consumes：Task 2 的 `Db` 与 `atomic`；Task 3 的 `AppDeps`、`AppError`
- Produces：
  - `type Sub2apiProfile = { id: number; email: string; username: string; role: string; status: string }`
  - `fetchProfile(baseUrl: string, token: string, fetchImpl: typeof fetch, timeoutMs = 5000): Promise<Sub2apiProfile>`：请求 `GET {baseUrl}/api/v1/user/profile`，带 `Authorization: Bearer <token>`。
    - 返回 401/403，或 `code !== 0` → 抛 `AppError(401,'SUB2API_TOKEN_INVALID')`
    - 超时、网络错误、5xx、返回非 JSON → 抛 `AppError(502,'SUB2API_UNAVAILABLE')`
    - 所有 sub2api 接口细节只允许出现在这个文件里。
  - `upsertUserFromProfile(db, p: Sub2apiProfile, now): Promise<UserRow>`：用 `INSERT … ON CONFLICT(sub2api_user_id) DO UPDATE` 同步 email、username、sub2api_role、status、updated_at。
  - `signSession(secret: string, userId: string, now: number): Promise<{token: string; expiresAt: number}>`：HS256，密钥由 `APP_SECRET` 经 HKDF-SHA256（info=`'session'`）派生，有效期 `12*3600*1000` 毫秒。
  - `verifySession(secret, token, now): Promise<{userId: string} | null>`
  - `requireAuth`：中间件，向上下文写入 `c.var.user: UserRow` 和 `c.var.role: Role`。会话缺失或无效 → `401 SESSION_INVALID`；`users.status !== 'active'` → `403 USER_DISABLED`。
  - `requireRole(...roles: Role[])`：角色不符 → `403 FORBIDDEN`
  - 路由：
    - `POST /api/auth/exchange`：请求体为 `ExchangeBody`，响应 `{session, expiresAt, user:{id, email, username, role}}`
    - `GET /api/me`：响应 `{user:{…,role}}`
  - 角色解析由 Task 5 的 `resolveRole(db, user)` 提供。本任务先写一个临时实现：`sub2api_role==='admin'` 时为 `admin`，否则为 `user`；Task 5 再替换成完整版本。
- `fakeSub2api`（放在 `test/helpers.ts`）：`addUser({token, id, email, role='user', status='active'})`；`mode('timeout'|'html'|'500'|'ok')`；`calls: Request[]`；`fetch: typeof fetch`（注入到 `AppDeps.fetch`，Task 9 的 Workers 测试也会用到）。

- [ ] **Step 1: 写失败的测试** `auth.test.ts`（双方言下运行）：
  - `exchange returns session and strips nothing secret`：交换成功返回 200，`user.role==='user'`；响应体的 JSON 字符串里不包含原始 token；sub2api 收到的请求头是 `Authorization: Bearer tok1`。
  - `sub2api admin becomes admin`
  - `invalid token → 401 SUB2API_TOKEN_INVALID`
  - `sub2api unavailable → 502`：`timeout`、`html`、`500` 三种情况都应返回 `SUB2API_UNAVAILABLE`。`timeout` 用例中 fake 永不返回，配合 `timeoutMs` 验证接口能在 6 秒内结束（使用 fake timers）。
  - `disabled sub2api user rejected → 403 USER_DISABLED`
  - `exchange is idempotent under concurrency`：用 `Promise.all` 同时发起 5 次交换，最终 users 表只有 1 行。
  - `session expires after 12h`：推进 `12h + 1ms` 后请求 `/api/me`，返回 401 `SESSION_INVALID`。
  - `token never logged`：捕获 logger 输出，在一次失败的交换之后，所有日志行都不包含 `tok1`。
- [ ] **Step 2:** 运行测试，预期 FAIL。
- [ ] **Step 3:** 实现上述内容。
- [ ] **Step 4:** 运行测试，预期在两种方言下全部 PASS。
- [ ] **Step 5:** 提交：`feat(server): sub2api token exchange and sessions`

---

### Task 5: 角色、团队与分类

**Files:**
- Create: `packages/server/src/domain/{team.ts,categories.ts,audit.ts}`, `src/routes/admin.ts`
- Modify: `src/domain/users.ts`，在其中加入 `resolveRole`，替换 Task 4 的临时实现
- Test: `packages/server/test/{team.test.ts,categories.test.ts}`

**Interfaces:**
- Produces：
  - `resolveRole(db, user: UserRow, bootstrapAdminEmails: string[]): Promise<Role>`，优先级如下：
    1. `sub2api_role==='admin'`，或邮箱（小写）在 `BOOTSTRAP_ADMIN_EMAILS` 中 → `admin`
    2. 有 active 的 team_member 记录 → 返回该记录的 role
    3. 其他情况 → `user`
  - `bindPendingMember(db, user)`：在 token 交换时调用。如果某条 `team_members` 的 `user_id` 为空，且 `sub2api_user_id` 相同或 `email_lower` 等于 `lower(user.email)`，就把它绑定到该用户。
  - `writeAudit(db, {actorId, action, targetType, targetId, data})`，action 的取值有：`team.add`、`team.update`、`team.remove`、`category.create`、`category.update`、`ticket.update`、`ticket.assign`。
  - 路由（都需要 `requireRole('admin')`）：
    - `GET /api/admin/team`：返回 `[{id, userId, email, username, sub2apiUserId, role, active, pending}]`
    - `POST /api/admin/team`：请求体为 `TeamMemberBody`；与已有成员重复时返回 `409 MEMBER_EXISTS`
    - `PATCH /api/admin/team/:id`：请求体 `{role?, active?}`
    - `DELETE /api/admin/team/:id`
    - `GET /api/admin/categories`：返回全部分类
    - `POST /api/admin/categories`：请求体为 `CategoryBody`
    - `PATCH /api/admin/categories/:id`：请求体为 `CategoryBody` 的部分字段（不提供删除，只能停用）
    - `GET /api/categories`（任意已登录用户）：只返回 active 的分类，按 `sort` 升序、再按 `nameZh` 排序
- [ ] **Step 1: 写失败的测试**：
  - `binds pending member case-insensitively`：管理员以 `Agent@X.com` 添加成员；用户 `agent@x.com` 换取会话后 `role==='agent'`，团队列表中该成员的 `pending` 为 false。
  - `removed agent loses access immediately`：客服持有有效会话时被删除，下一次请求 `/api/agent/tickets` 返回 403（该路由在 Task 7 实现；本任务先用 `/api/admin/team` 返回 403 来验证普通客服无权访问，同时验证 `/api/me` 返回的角色已变为 `user`）。
  - `bootstrap admin email`：在 `BOOTSTRAP_ADMIN_EMAILS` 中的普通 sub2api 用户换取会话后成为 `admin`。
  - `non-admin cannot manage team → 403`；`duplicate member → 409`。
  - 分类：创建后 `/api/categories` 能看到；停用后看不到，但 `/api/admin/categories` 仍能看到；排序正确。
  - 审计：执行 `team.add` 后写入一行审计记录，`actorId` 为管理员。
- [ ] **Step 2:** 运行测试，预期 FAIL。
- [ ] **Step 3:** 实现上述内容。
- [ ] **Step 4:** 运行测试，预期 PASS（双方言）。
- [ ] **Step 5:** 提交：`feat(server): roles, team management, categories, audit`

---

### Task 6: 工单核心（状态机、创建、回复、限流、可见性）

**Files:**
- Create: `packages/server/src/domain/{state-machine.ts,tickets.ts,rate-limit.ts}`, `src/routes/tickets.ts`
- Test: `packages/server/test/{state-machine.test.ts,tickets.test.ts,rate-limit.test.ts}`

**Interfaces:**
- Produces：
  - `type TicketEvent = {type:'user_reply'} | {type:'agent_reply'; setStatus?: 'in_progress'|'waiting_user'|'resolved'} | {type:'agent_set_status'; to: TicketStatus} | {type:'user_close'}`
  - `transition(current: TicketStatus, ev: TicketEvent, hasAssignee: boolean): TicketStatus`：遇到非法转换时抛 `AppError(409,'INVALID_TRANSITION')`。规则如下：
    - `closed` 状态下任何事件都非法。
    - `user_reply`：`waiting_user` 和 `resolved` 转为 `hasAssignee ? 'in_progress' : 'open'`，其余状态保持不变。
    - `agent_reply`：如果指定了 `setStatus` 就用它；否则 `open` 转为 `in_progress`，其余状态保持不变。
    - `agent_set_status`：可以转为任意状态，但 `to` 与当前状态相同时视为非法。
    - `user_close`：任何非 `closed` 状态都转为 `closed`。
  - `checkRateLimit(db, dialect, key: string, limit: number, windowMs: number, now): Promise<void>`：固定窗口计数。窗口过期时重置计数；超限时抛 `AppError(429,'RATE_LIMITED')`。
  - `createTicket(deps, requester: UserRow, body: CreateTicketBody): Promise<TicketDto>`：
    1. 检查限流 `create:{userId}`（每小时 5 次），以及未关闭工单数 ≤10（超出时返回 `409 TOO_MANY_OPEN`）。
    2. 校验分类存在且为 active，否则返回 `422 CATEGORY_INVALID`。
    3. `UPDATE counters SET value=value+1 WHERE name='ticket_number' RETURNING value` 取得编号。
    4. 用 `atomic` 一次插入 ticket 和第一条 public message。
  - `getTicketFor(deps, viewer: {user, role}, number: number): Promise<{ticket: TicketDto; messages: MessageDto[]}>`：普通用户只能查看自己的工单，否则返回 `404 TICKET_NOT_FOUND`（**不返回 403，避免泄露工单是否存在**）。非客服角色看不到 `internal` 消息。
  - `replyToTicket(deps, viewer, number, body: ReplyBody): Promise<{ticket, message}>`：
    - 普通用户：检查限流 `reply:{userId}`（每小时 60 次）；只能发 `public` 消息，传 `kind:'internal'` 时返回 403。
    - 客服 / 管理员：`public` 消息会触发状态机；`internal` 消息不改变状态。
    - 首次客服公开回复时写入 `first_response_at`；转为 `resolved` 时写入 `resolved_at`，转为 `closed` 时写入 `closed_at`。
    - 同步更新 `last_user_reply_at` 或 `last_agent_reply_at`，以及 `last_activity_at`。
    - 状态变化时额外插入一条 `event` 消息（`event_json: {type:'status', from, to}`），并和其他写操作一起通过同一个 `atomic` 提交。
  - `closeTicket(deps, viewer, number)`：只有提交人本人可以调用。
  - `TicketDto`：`{id, number, numberLabel, subject, categoryId, priority, status, requester:{id, email, username}, assignee:{id, username}|null, context, createdAt, updatedAt, lastActivityAt, firstResponseAt, resolvedAt, closedAt}`
  - `MessageDto`：`{id, kind, body, author:{id, username, isStaff}|null, event, createdAt}`
  - 路由（需要 `requireAuth`）：
    - `GET /api/tickets?status&page&pageSize`：只列出自己提交的工单，按 `last_activity_at` 倒序，返回 `{items, total, page, pageSize}`
    - `POST /api/tickets`
    - `GET /api/tickets/:number`
    - `POST /api/tickets/:number/messages`
    - `POST /api/tickets/:number/close`
- [ ] **Step 1: 写失败的测试**：
  - `state-machine.test.ts`：用表驱动的方式覆盖上面每一条规则，至少 14 个用例，包括 `closed` 下所有事件都应抛错。
  - `tickets.test.ts`（双方言）：
    - `create assigns sequential numbers`：连续创建三张工单，编号依次为 1、2、3，`numberLabel` 为 `'#000001'`。
    - `user cannot see others' tickets → 404`
    - `internal notes hidden from requester`：客服发一条内部备注，提交人调用 `getTicket` 拿到的消息中没有这条备注。
    - `agent reply moves open→in_progress and sets firstResponseAt`
    - `user reply on waiting_user returns to in_progress when assigned, open when not`
    - `status change writes event message`
    - `closed ticket rejects reply → 409 INVALID_TRANSITION`
    - `user cannot post internal → 403`
    - `numeric fields are numbers on every dialect`：遍历响应 JSON 中 `number` 和所有 `*At` 字段，它们都应是 `number` 类型或 `null`。
    - `markdown body stored verbatim`：正文 `'<script>x</script> **b**'` 应原样保存、原样返回。
  - `rate-limit.test.ts`：第 6 次创建返回 429；推进 1 小时后可以再次创建；已有 10 张未关闭工单时创建返回 409 `TOO_MANY_OPEN`。
- [ ] **Step 2:** 运行测试，预期 FAIL。
- [ ] **Step 3:** 实现上述内容。
- [ ] **Step 4:** 运行测试，预期 PASS（双方言）。
- [ ] **Step 5:** 提交：`feat(server): tickets, state machine, rate limits`

---

### Task 7: 客服队列与工单管理接口

**Files:**
- Create: `packages/server/src/routes/agent.ts`
- Modify: `src/domain/tickets.ts`，新增 `listQueue` 和 `patchTicket`
- Test: `packages/server/test/agent.test.ts`

**Interfaces:**
- Consumes：Task 6 的 `transition`、`TicketDto`；Task 5 的 `writeAudit`
- Produces：
  - `listQueue(deps, agent: UserRow, q: QueueQuery): Promise<{items: TicketDto[]; total; page; pageSize; counts: {unassigned, mine, waiting, all}}>`
    - 视图定义：
      - `unassigned`：`assignee_id IS NULL AND status NOT IN (resolved, closed)`
      - `mine`：`assignee_id = me AND status NOT IN (closed)`
      - `waiting`：`status = waiting_user`
      - `all`：不过滤
    - 搜索 `q` 匹配标题、提交人邮箱，或"`#` 加数字"形式的编号（对标题和邮箱做 `LIKE`，不区分大小写）。
    - 排序：按优先级 `urgent > high > normal > low`，相同时按 `last_activity_at` 升序（等得最久的排在前面）。
    - `counts` 中的四个计数不受其他筛选条件影响。
  - `patchTicket(deps, agent, number, body: AgentPatchBody): Promise<TicketDto>`：
    - 改状态时调用 `transition` 的 `agent_set_status` 事件。
    - `assigneeId` 必须是 active 的客服或管理员，否则返回 `422 ASSIGNEE_INVALID`。
    - 每个被修改的字段各生成一条 `event` 消息，并各写一条审计记录（`ticket.update`；修改处理人时用 `ticket.assign`）。
  - 路由（需要 `requireRole('agent','admin')`）：
    - `GET /api/agent/tickets`：查询参数为 `QueueQuery`
    - `GET /api/agent/tickets/:number`：复用 `getTicketFor`
    - `PATCH /api/agent/tickets/:number`
    - `GET /api/agent/assignees`：返回 active 的客服和管理员 `[{id, username, email, role}]`。sub2api 管理员只有登录过一次、本地有用户行之后才会出现在列表中。
- [ ] **Step 1: 写失败的测试**：
  - `queue views and counts`：准备 4 张工单，状态和处理人各不相同，断言每个视图包含的编号以及 `counts` 的值。
  - `queue sorts urgent first then oldest activity`
  - `search by #number and email`
  - `assign to non-agent → 422`
  - `patch writes event + audit`
  - `regular user → 403 on /api/agent/*`
  - `removed agent loses access immediately`（补全 Task 5 中的那个测试）
- [ ] **Step 2:** 运行测试，预期 FAIL。
- [ ] **Step 3:** 实现上述内容。
- [ ] **Step 4:** 运行测试，预期 PASS（双方言）。
- [ ] **Step 5:** 提交：`feat(server): agent queue, assignment, ticket patch`

---

### Task 8: Web 前端

**Files:**
- Create: `packages/web/**`（见文件结构）
- Test: `packages/web/test/{session.test.ts,markdown.test.ts,api.test.ts}`

**Interfaces:**
- Consumes：Task 4–7 的全部 HTTP 接口，以及 `@sub2api-ticket/shared` 的 schema 和枚举
- Produces：
  - `bootstrapSession(loc: Location, storage: Storage, api): Promise<{user, role} | {error: 'NO_TOKEN'|'EXCHANGE_FAILED', code?}>`：
    1. URL 中带 `token` → 调用交换接口，把 `{session, expiresAt, user}` 存入 `sessionStorage['st_session']`。**无论交换成功还是失败，都要调用 `history.replaceState` 删掉 URL 中的 `token`、`user_id`、`src_url`、`src_host`，保留 `theme` 和 `lang`。**
    2. URL 中没有 token 但 `sessionStorage` 里有未过期的会话 → 直接使用它。
    3. 都没有 → 返回 `NO_TOKEN`。
    - 同时根据 `theme` 参数切换 `document.documentElement` 的 `dark` class；`lang` 以 `zh` 开头时用 `zh-CN`，否则用 `en`。
  - `api<T>(path, init?)`：自动带上 `Authorization` 头。收到 401 `SESSION_INVALID` 时清除会话并跳转到 `SessionError` 页面（提示"会话已过期，请刷新页面"）。其他错误抛出 `ApiError{status, code, message}`。
  - `renderMarkdown(src: string): string`：先用 marked 转换（开启 GFM、关闭原始 HTML），再用 DOMPurify 消毒；所有链接加上 `target="_blank" rel="noopener noreferrer nofollow"`。
  - 路由与页面：
    - `/`：MyTickets，状态筛选标签 + 列表
    - `/new`：NewTicket，包含分类下拉、紧急程度、标题、正文（Markdown，带预览标签页），"关联信息"可折叠展开
    - `/t/:number`：TicketDetail，时间线 + 回复框 + "关闭工单"按钮
    - `/agent`：AgentQueue，四个视图标签（带计数）、筛选、搜索、分页
    - `/agent/t/:number`：TicketDetail 的客服模式，回复框可切换"公开回复/内部备注"，支持"回复并设为…"；右侧为 StaffPanel，可修改状态、优先级、分类、处理人
    - `/admin/team`：TeamAdmin
    - `/admin/categories`：CategoriesAdmin
    - 角色为客服或管理员时，顶部导航显示"我的工单 / 客服工作台 / 管理"。
  - UI 风格参考 sub2api：Tailwind，主色 teal（`#0d9488`），圆角卡片，适配暗色模式。iframe 嵌入时（`ui_mode=embedded`）不显示外层页头的站点名。
  - 所有文案都放在 `i18n/zh-CN.ts` 和 `i18n/en.ts` 中，两份文件的 key 必须完全一致。
- [ ] **Step 1: 写失败的测试**（vitest，happy-dom 环境）：
  - `session.test.ts`：
    - `exchanges token and scrubs URL`：起始 URL 为 `/?user_id=1&token=abc&theme=dark&lang=zh&ui_mode=embedded&src_host=x`，交换后 URL 为 `/?theme=dark&lang=zh&ui_mode=embedded`，`<html>` 带有 `dark` class，sessionStorage 中有会话。
    - `scrubs token even when exchange fails`
    - `reuses unexpired session without token`
    - `NO_TOKEN when nothing available`
  - `markdown.test.ts`：
    - `sanitizes script in markdown`：输出中不含 `<script`，也不含 `onerror=`。
    - `links open safely`：链接带有 `rel="noopener noreferrer nofollow"`。
  - `api.test.ts`：401 `SESSION_INVALID` 时清空 sessionStorage，并跳转到 `/session-error`。
  - 另写一个 i18n key 一致性测试：`Object.keys(flatten(zh))` 与 `Object.keys(flatten(en))` 相同。
- [ ] **Step 2:** 运行 `corepack pnpm --filter @sub2api-ticket/web test`，预期 FAIL。
- [ ] **Step 3:** 实现 `session.ts`、`api.ts`、`markdown.ts` 和 i18n，然后运行测试，预期 PASS。
- [ ] **Step 4:** 实现路由、页面和组件。运行 `corepack pnpm --filter @sub2api-ticket/web build`，预期 `dist/` 生成且没有类型错误（vue-tsc）。
- [ ] **Step 5:** 提交：`feat(web): user portal, agent workspace, admin pages`

---

### Task 9: Cloudflare Workers 运行时

**Files:**
- Create: `packages/server/src/runtime/worker.ts`, `packages/server/wrangler.jsonc`, `packages/server/vitest.workers.config.ts`
- Test: `packages/server/test/worker/smoke.test.ts`

**Interfaces:**
- Consumes：`createApp`、`createD1Db`、`parseEnv`
- Produces：
  - `worker.ts` 默认导出 `{ fetch(req, env, ctx) }`：在每个 isolate 内缓存 `createApp` 的结果；`DB_DRIVER` 固定为 `'d1'`。
  - `wrangler.jsonc` 模板：
    - `name: "sub2api-ticket"`、`main: "src/runtime/worker.ts"`、`compatibility_date: "2026-12-01"`、`compatibility_flags: ["nodejs_compat"]`
    - `assets: {directory: "../web/dist", not_found_handling: "single-page-application", run_worker_first: ["/api/*", "/healthz"]}`
    - `d1_databases: [{binding: "DB", database_name: "sub2api-ticket", database_id: "<填写>", migrations_dir: "migrations/sqlite"}]`
    - 普通变量 `vars: {SUB2API_BASE_URL, PUBLIC_URL}`；`APP_SECRET` 通过 `wrangler secret put` 设置。
  - package 脚本：
    - `deploy:cf`：`pnpm --filter web build && wrangler d1 migrations apply DB --remote && wrangler deploy`
    - `test:workers`：`vitest run -c vitest.workers.config.ts`
- [ ] **Step 1: 写失败的测试** `test/worker/smoke.test.ts`（运行在 vitest-pool-workers 中，用 `cloudflare:test` 的 `env.DB`，测试启动前用 `applyD1Migrations` 应用迁移）：
  - 用 `createApp({db: createD1Db(env.DB), dialect:'d1', fetch: fakeSub2api.fetch, …})` 创建应用；交换会话 → 创建分类 → 创建工单 → 客服回复（同时修改状态）。最终状态为 `in_progress`，消息共 3 条（第一条正文、客服回复、状态变化事件）。
  - `atomic on d1 is all-or-nothing`：与 Task 2 的回滚测试相同，在 D1 上运行。
- [ ] **Step 2:** 运行 `corepack pnpm --filter @sub2api-ticket/server test:workers`，预期 FAIL。
- [ ] **Step 3:** 实现上述内容。
- [ ] **Step 4:** 运行测试，预期 PASS；再运行 `npx wrangler deploy --dry-run --outdir /tmp/claude-1000/s/078474232099/scratchpad/wbuild`，预期打包成功。
- [ ] **Step 5:** 在 `ci.yml` 中新增 job `workers`：运行 `test:workers`，并执行 `wrangler deploy --dry-run`。
- [ ] **Step 6:** 提交：`feat(server): cloudflare workers runtime`

---

### Task 10: Node 运行时、Docker、E2E

**Files:**
- Create: `packages/server/src/runtime/node.ts`, `packages/server/tsup.config.ts`, `Dockerfile`, `.dockerignore`, `docker-compose.yml`（SQLite）, `docker-compose.postgres.yml`
- Create: `e2e/{playwright.config.ts,mock-sub2api.ts,flow.spec.ts}`
- Test: `e2e/flow.spec.ts`, `packages/server/test/node-runtime.test.ts`

**Interfaces:**
- Consumes：所有前面任务的产出
- Produces：
  - `node.ts`：
    1. `parseEnv(process.env)`
    2. 按 `DB_DRIVER` 创建数据库连接，然后执行 `migrateNode`（迁移目录相对于构建产物的位置为 `../migrations/<dialect>`）
    3. 用 `@hono/node-server` 的 `serve` 启动应用；静态文件由 `serveStatic` 托管，目录为 `WEB_DIST`（默认 `./web`），SPA 路由回退到 `index.html`
    4. 收到 SIGTERM 时优雅关闭：先停止接收新请求，再关闭数据库连接
  - `startNodeServer(env: Env, opts?: {webDist?: string}): Promise<{url: string; close(): Promise<void>}>`：同时供 E2E 和测试使用。
  - Dockerfile：三阶段构建，基础镜像 `node:24-slim`。
    1. deps 阶段：安装依赖
    2. build 阶段：构建 web 和 server
    3. runtime 阶段：只拷贝 `dist`、`migrations`、`web/dist` 和生产依赖
    - 以非 root 用户 `node` 运行，`VOLUME /data`，`EXPOSE 8080`
    - `HEALTHCHECK` 通过 `node -e` 请求 `/healthz`
  - compose 文件：
    - `docker-compose.yml`：SQLite，卷 `./data:/data`
    - `docker-compose.postgres.yml`：额外加一个 `postgres:17` 服务，`DB_DRIVER=postgres`；注释中说明如何改为复用 sub2api 的 PostgreSQL（单独建库）
  - `mock-sub2api.ts`：一个小型 Hono 服务。
    - `GET /api/v1/user/profile`：按 token 返回预设用户 `user-token` 和 `agent-token`
    - `GET /custom/:id?as=<token>`：返回一个 HTML 页面，用 iframe 嵌入 `http://localhost:<ticketPort>/?user_id=..&token=..&theme=light&lang=zh&ui_mode=embedded&src_host=..`，参数与 sub2api 的 `buildEmbeddedUrl` 一致
- [ ] **Step 1: 写失败的测试** `node-runtime.test.ts`：用临时 SQLite 文件调用 `startNodeServer`，`/healthz` 返回 200；对一个 SPA 深链接（如 `/agent/t/1`）发 `GET`，返回的是 `index.html`；第二次启动时不会重复执行迁移。
- [ ] **Step 2: 写失败的 E2E 测试** `flow.spec.ts`（Playwright，Chromium）：
  - `embedded user creates ticket and token is scrubbed`：打开 `mock /custom/1?as=user-token`，在 iframe 中断言地址栏里没有 `token=`；新建一张工单，标题含 emoji，正文含 `<script>alert(1)</script>`，页面上不会触发 dialog。
  - `agent handles ticket; internal note invisible to user`：在 `beforeAll` 中预先通过管理员 API 把 agent 加入团队。以 agent 身份打开工作台，在"未分配"视图中看到该工单，指派给自己，写一条内部备注，再发一条公开回复并设为"待用户回复"。
  - 回到用户视角：能看到公开回复，看不到内部备注，状态显示"待用户回复"；用户回复后，状态显示"处理中"。
  - `expired session shows refresh hint`：清空 sessionStorage 后导航到 `/t/1`，页面显示"请刷新"提示。
- [ ] **Step 3:** 运行 `corepack pnpm --filter @sub2api-ticket/server test node-runtime` 和 `corepack pnpm exec playwright test`，预期 FAIL。
- [ ] **Step 4:** 实现 `node.ts`、`tsup` 配置、mock 服务和 Playwright 配置。Playwright 的 `webServer` 依次启动 mock sub2api 和 `startNodeServer`（SQLite 临时文件，`BOOTSTRAP_ADMIN_EMAILS` 设为测试管理员的邮箱）。
- [ ] **Step 5:** 再次运行上述测试，预期 PASS。
- [ ] **Step 6:** 在 `ci.yml` 中新增：
  - job `e2e`：执行 `playwright install --with-deps chromium`，然后运行测试
  - job `docker`：执行 `docker build .`，然后用 `docker compose up -d` 启动，`curl` 请求 `/healthz` 返回 200 后再关闭
  - 本机没有 Docker，这一项只能在 CI 中验证，需要在交付说明里写明。
- [ ] **Step 7:** 提交：`feat: node runtime, docker, e2e flow`

---

## 完成标准（P1）
- `corepack pnpm lint && corepack pnpm typecheck && corepack pnpm test` 全部通过（本机覆盖 SQLite；如能启动 PostgreSQL，也一并验证）。
- `test:workers` 通过；`wrangler deploy --dry-run` 打包成功。
- Playwright E2E 通过。
- 推送到 GitHub 后，CI 的全部 job 都是绿色（包括 postgres、workers、e2e、docker）。

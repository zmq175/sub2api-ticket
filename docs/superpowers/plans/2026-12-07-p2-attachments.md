# P2 图片附件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户和客服在新建工单、回复、内部备注时可以附图片（拖拽、粘贴、点选，带进度和前端压缩）。服务端按魔数识别格式、剥离隐私元数据、按用户配额存入 R2 / 本地磁盘 / S3。查看要经过权限校验，通过 10 分钟签名 URL 实现，48 小时未被引用的上传会被定时清理。

**Architecture:**
- 存储：新增 `BlobStore` 存储适配器（`src/storage/`），运行时按环境注入到 `AppDeps.storage`。Workers 用 R2 binding；Node 用本地目录或 S3 兼容服务（`aws4fetch`，Workers 也能跑）。
- 图像处理：纯函数（`src/media/image.ts`），不解码像素，只解析容器结构，所以 Workers 也能运行。
- 上传：采用"先上传、后引用"。上传得到附件 id，发消息时带上 `attachmentIds`，在同一个 `atomic()` 批次里把附件挂到消息上。
- 读取：消息 DTO 中直接带签名 URL（能看到消息即有权看图），`GET /api/files/:id` 只校验签名。
- 定时任务：新增统一入口 `runScheduledJobs(deps)`。Workers 用 Cron Trigger，Node 用进程内定时器。P3/P4 的发件箱、自动关闭也挂在这里。

**Tech Stack:** 沿用 P1，新增 `aws4fetch` ^1（S3 SigV4，基于 fetch，Node 和 Workers 都能用）。

**Spec:** `docs/superpowers/specs/2026-12-07-ticket-center-design.md`（§8 为主；另涉及 §5 部署矩阵、§11 限制、§13、§14 `/healthz`）。P1 的裁定与遗留见 `docs/superpowers/plans/2026-12-07-p1-followups.md`。

## Global Constraints

- P1 的所有 Global Constraints 继续有效（见 `2026-12-07-p1-foundation.md`）：token 不落地、错误格式 `{"error":{"code","message"}}`、UUIDv7 主键、毫秒整数时间戳（PG bigint 读出转 number）、运行时不用交互式事务（用 `atomic()`）、D1 单语句绑定参数 ≤100（`IN` 列表按 50 分块）、Workers 入口不得 import Node 专用模块。
- 只接受 PNG / JPEG / WebP / GIF，**不支持 SVG**。只按文件头魔数判断，不信任扩展名和 Content-Type。
- 默认单张 ≤10 MB（10 × 1024 × 1024 字节），每条消息 ≤6 张，每用户每天上传 ≤100 MB（100 × 1024 × 1024 字节）。三项及"前端压缩"开关都存在 `settings` 表，管理员可改。
- 管理员可设范围：单张 100 KiB–25 MiB，每条 1–20 张，每天 1 MiB–10 GiB。25 MiB 是硬上限，因为整张图要在内存里处理，而 Workers 内存只有 128 MB。
- 存储键为 `att/{yyyy}/{mm}/{随机 UUID}`（UTC 年月，UUID 用 `crypto.randomUUID()`，不是附件 id）。bucket 或目录必须私有。
- 签名 URL 有效 10 分钟。为了让浏览器缓存命中，`exp` 向上取整到 5 分钟边界，所以实际有效期是 10–15 分钟。
- 文件响应头：正确的 `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=600`、`Cross-Origin-Resource-Policy: same-origin`、`Content-Disposition: inline`（有文件名时附 `filename*=UTF-8''…`）。
- 未被引用超过 48 小时的附件由定时任务删除（先删对象，再删行）。已被引用的附件不会被自动删除。
- 附件的可见性与它所属的消息相同：内部备注里的图片只有客服能看到。未引用的附件只有上传者本人可见或可删除。
- 新增错误码（前端 zh-CN / en 都要有文案）：`ATTACHMENT_TOO_LARGE`(413)、`ATTACHMENT_EMPTY`(400)、`ATTACHMENT_TYPE_UNSUPPORTED`(415)、`ATTACHMENT_CORRUPT`(422)、`UPLOAD_QUOTA_EXCEEDED`(429)、`ATTACHMENT_INVALID`(422)、`TOO_MANY_ATTACHMENTS`(422)、`ATTACHMENT_NOT_FOUND`(404)、`ATTACHMENT_IN_USE`(409)、`FILE_LINK_INVALID`(403)、`FILE_LINK_EXPIRED`(403)、`STORAGE_UNAVAILABLE`(503)。

## Review Focus

1. **伪装成图片的 SVG/HTML**，例如把 `<svg onload=…>` 改名成 `.png` 上传：应返回 415 `ATTACHMENT_TYPE_UNSUPPORTED`，不能存储。即使有别的途径被读出来，响应头也会禁止执行。测试 `rejects svg and html disguised as png` 放在 Task 3。
2. **手机拍的竖拍 JPEG**（EXIF 中有 GPS，Orientation=6）：存储结果里不能有 GPS 和其它 EXIF，但要保留 Orientation=6，避免图片横过来。结构损坏的图片（魔数正确但段长度越界）应返回 `ATTACHMENT_CORRUPT`，不能抛 500 或死循环。测试 `keeps only orientation from exif` 和 `malformed segments are reported, not thrown` 放在 Task 2。
3. **引用别人的附件 id**（猜到或拿到了另一个用户尚未使用的上传 id）：应返回 422 `ATTACHMENT_INVALID`，并且不产生消息。测试 `cannot attach another user's upload` 放在 Task 4。
4. **上传后没发出去**（用户关掉了页面）：47 小时时不删，49 小时时删除对象和行；已挂到消息上的附件永远不删；存储删除失败时保留行，下次重试。测试 `purges only unreferenced uploads older than 48h` 放在 Task 5。
5. **页面开着超过签名有效期**后再点开大图：图片加载失败时自动刷新一次工单数据，拿到新 URL；不能无限重试。测试 `refreshes once on image error` 放在 Task 7。

---

## 文件结构

```
packages/shared/src/attachments.ts         MIME 列表、AttachmentSettings schema、attachmentIds schema
packages/shared/src/schemas.ts             CreateTicketBody / ReplyBody 增加 attachmentIds
packages/server/
  migrations/{sqlite,postgres}/0003_attachments.sql
  src/storage/{types,memory,local,s3,r2,index}.ts
  src/media/image.ts                       inspectImage / stripMetadata（纯函数）
  src/security/file-url.ts                 signFileUrl / verifyFileUrl
  src/domain/settings.ts                   附件设置的读写
  src/domain/attachments.ts                上传、删除、DTO、挂载、孤儿清理
  src/routes/attachments.ts                /attachments、/files、/admin/settings/attachments
  src/jobs/scheduled.ts                    runScheduledJobs、startNodeScheduler
  src/{env,deps,app}.ts  src/runtime/{node,worker}.ts  src/domain/{tickets,rate-limit,audit}.ts  (修改)
  src/security/headers.ts                  (修改：不覆盖路由自己设置的 CSP)
  wrangler.jsonc  vitest.workers.config.ts (修改)
packages/web/src/
  attachments.ts                           uploadAttachment（XHR + 进度）、compressImage、getAttachmentConfig
  components/AttachmentComposer.vue        拖拽 / 粘贴 / 点选、缩略图、进度、移除、"原图"开关
  components/AttachmentGallery.vue         消息里的缩略图网格
  components/ImageLightbox.vue             大图查看
  pages/AttachmentSettingsAdmin.vue        管理员附件设置
  (修改) types.ts NewTicket.vue ReplyBox.vue MessageTimeline.vue TicketDetail.vue router.ts App.vue i18n/*
Dockerfile docker-compose*.yml .github/workflows/ci.yml e2e/flow.spec.ts e2e/mock-sub2api 相关  (修改)
```

## HTTP 契约（server 与 web 两条线共同遵守）

```ts
// packages/shared/src/attachments.ts
export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type AttachmentMime = (typeof ATTACHMENT_MIME_TYPES)[number]
export const MiB = 1024 * 1024
export const ATTACHMENT_MAX_BYTES_CEILING = 25 * MiB
export const ATTACHMENT_MAX_PER_MESSAGE_CEILING = 20
export const AttachmentSettings = z.object({
  maxBytes: z.number().int().min(100 * 1024).max(25 * MiB).default(10 * MiB),
  maxPerMessage: z.number().int().min(1).max(20).default(6),
  dailyBytesPerUser: z.number().int().min(1 * MiB).max(10 * 1024 * MiB).default(100 * MiB),
  clientCompression: z.boolean().default(true),
})
export type AttachmentSettings = z.infer<typeof AttachmentSettings>
export const attachmentIdsSchema = z.array(z.uuid()).max(20).default([])
export interface AttachmentConfig {   // GET /api/attachments/config 的响应
  maxBytes: number; maxPerMessage: number; clientCompression: boolean; mimeTypes: AttachmentMime[]
}
export interface AttachmentDto {
  id: string; mime: AttachmentMime; size: number
  width: number | null; height: number | null; filename: string | null
  url: string          // 相对路径：/api/files/{id}?exp={ms}&sig={base64url}
  expiresAt: number    // = exp
}
```

- `CreateTicketBody` 与 `ReplyBody` 增加 `attachmentIds: attachmentIdsSchema`。`ReplyBody.body` 在 `attachmentIds` 非空时允许为空字符串（只发图），否则仍是 1–20000。`CreateTicketBody.body` 不变（必须有描述）。
- `MessageDto` 增加 `attachments: AttachmentDto[]`，始终存在，没有附件时为 `[]`，按上传时间升序。
- `GET /api/attachments/config`（需登录）→ `{ maxBytes, maxPerMessage, clientCompression, mimeTypes: AttachmentMime[] }`
- `POST /api/attachments`（需登录）：请求体是原始文件字节；可选请求头 `X-Filename`，内容为 percent-encoded UTF-8。返回 201 `AttachmentDto`。
- `DELETE /api/attachments/:id`（需登录，仅上传者本人，仅限未引用的附件）→ 204
- `GET|HEAD /api/files/:id?exp=&sig=`（不需要登录）→ 图片字节
- `GET /api/admin/settings/attachments`、`PUT /api/admin/settings/attachments`（仅 admin，PUT 请求体是完整的 `AttachmentSettings`）→ `AttachmentSettings`
- `GET /healthz` → `{ ok, db, storage }`，任一项失败时返回 503。

---

### Task 1: 存储适配器、环境变量与健康检查

**Files:**
- Create: `packages/server/src/storage/{types,memory,local,s3,r2,index}.ts`
- Modify: `packages/server/src/{env,deps,app}.ts`, `src/runtime/{node,worker}.ts`, `packages/server/package.json`（加 `aws4fetch`）, `wrangler.jsonc`, `vitest.workers.config.ts`, `test/helpers.ts`, `.github/workflows/ci.yml`
- Test: `test/storage.test.ts`, `test/env.test.ts`, `test/app.test.ts`, `test/worker/storage.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // storage/types.ts
  export interface StoredObject { body: ReadableStream<Uint8Array>; size: number }
  export interface BlobStore {
    readonly kind: 'memory' | 'local' | 's3' | 'r2'
    put(key: string, data: Uint8Array, contentType: string): Promise<void>
    get(key: string): Promise<StoredObject | null>
    delete(key: string): Promise<void>        // 对象不存在时也视为成功
    check(): Promise<void>                    // 不可用时抛错
  }
  export function assertStorageKey(key: string): void  // 只允许 /^att\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/ 和 'healthz/probe'，否则抛错
  // memory.ts（Workers 安全）  createMemoryStore(): BlobStore
  // local.ts（Node 专用）      createLocalStore(dir: string): BlobStore
  // s3.ts（Workers 安全）      createS3Store(o: S3Options, fetchImpl?: typeof fetch): BlobStore
  //   S3Options = { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean }
  // r2.ts（Workers 安全）      createR2Store(bucket: R2Bucket): BlobStore
  ```
- `AppDeps` 增加 `storage: BlobStore`。`createTestContext()` 默认注入 `createMemoryStore()`，并允许通过参数覆盖。
- 环境变量（`parseEnv`）：
  - `STORAGE_DRIVER` 取值 `local|s3|r2`，默认 `local`。Worker 入口固定传 `r2`；Node 入口拒绝 `r2`，报错信息同 `DB_DRIVER=d1`。
  - `STORAGE_DIR` 默认 `./data/attachments`。
  - `S3_ENDPOINT`（http/https URL）、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`：`STORAGE_DRIVER=s3` 时必填，缺失时列在报错字段里（与 `DATABASE_URL` 同一模式）。
  - `S3_REGION` 默认 `auto`；`S3_FORCE_PATH_STYLE` 默认 `true`，接受 `true/false/1/0`。
- Workers：R2 binding 名为 `ATTACHMENTS`。在 wrangler.jsonc 中加入 `r2_buckets: [{ binding: 'ATTACHMENTS', bucket_name: 'sub2api-ticket-attachments' }]`，并在顶部注释的部署步骤里补一步 `wrangler r2 bucket create sub2api-ticket-attachments`（私有，不要开公共访问）。`WorkerEnv` 增加 `ATTACHMENTS: R2Bucket`。

- [ ] **Step 1: 写失败测试**
  - `test/storage.test.ts`：对 memory 和 local（临时目录）运行同一组契约测试 `describe.each`：
    - `put then get returns same bytes and size`
    - `get missing returns null`
    - `delete is idempotent`
    - `check passes on a usable store`
    - `rejects keys outside att/yyyy/mm/uuid`（`../x`、`att/2026/12/../../etc`、绝对路径都抛错）
  - local 专用：`check fails when dir is not writable`（只读目录 → reject）；`creates nested dirs on put`。
  - `s3 signs requests and uses path style`：注入假 `fetchImpl` 记录请求。断言 `put` 发出 `PUT {endpoint}/{bucket}/{key}`，带 `authorization` 头（以 `AWS4-HMAC-SHA256` 开头）、`x-amz-content-sha256` 和 `content-type`；`get` 对 404 返回 null；`delete` 对 204 和 404 都成功；`check` 发出 `HEAD {endpoint}/{bucket}`。
  - 如果设置了 `TEST_S3_ENDPOINT`，同一组契约测试也对真实 S3 跑一遍（凭据来自 `TEST_S3_*`，桶不存在时先用 PUT 创建）。
  - `env.test.ts`：`s3 driver lists missing S3 fields`，断言报错含 `S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY`；`S3_FORCE_PATH_STYLE=0 parses to false`。
  - `app.test.ts`：`healthz reports storage`，断言正常时为 `{ok:true, db:true, storage:true}`；`check` 抛错时返回 503 `{ok:false, db:true, storage:false}`。
  - `test/worker/storage.test.ts`：对 miniflare 的 R2（`env.ATTACHMENTS`）跑同一组契约测试。
- [ ] **Step 2: 运行，确认失败**：`pnpm --filter @sub2api-ticket/server test` 和 `test:workers`。
- [ ] **Step 3: 实现**
  - S3 用 `new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region })` 的 `.fetch`；path-style URL 为 `{endpoint}/{bucket}/{key}`，virtual-hosted 为 `{scheme}://{bucket}.{host}/{key}`。
  - local 写入时先写同目录下的 `*.tmp-{random}`，再 `rename`，保证原子性。
  - `check()`：local 在目录里写入再删除 `healthz/probe`；S3 发 `HEAD` bucket；R2 用 `list({ limit: 1 })`。
  - Node 入口按 `STORAGE_DRIVER` 构造存储；local 启动时先 `mkdir -p` STORAGE_DIR。
- [ ] **Step 4: CI**：在 ci.yml 新增 job `s3`：
  - 用 `docker run -d -p 9000:9000 -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin minio/minio:<固定的已发布 tag> server /data` 启动 MinIO。服务容器不能传 command，所以用 step。tag 由实现者选一个 Docker Hub 上现有的、固定的 RELEASE tag。
  - 等待 `/minio/health/live` 就绪后，设置 `TEST_S3_ENDPOINT=http://localhost:9000`、`TEST_S3_BUCKET=test`、`TEST_S3_ACCESS_KEY_ID`/`TEST_S3_SECRET_ACCESS_KEY=minioadmin`，运行 `pnpm --filter @sub2api-ticket/server exec vitest run test/storage.test.ts`。
  - 同时更新 docker job 里对 `/healthz` 输出的断言（如果有）。
- [ ] **Step 5: 运行，确认通过**（server、workers 两套，以及 `pnpm lint && pnpm typecheck`）。
- [ ] **Step 6: Commit** `feat(server): blob storage adapters (local, s3, r2) and storage health`

---

### Task 2: 图片识别与元数据剥离（纯函数）

**Files:**
- Create: `packages/server/src/media/image.ts`
- Test: `packages/server/test/image.test.ts`（测试用的最小图片在测试文件里用字节常量或 base64 构造，不依赖外部工具）

**Interfaces:**
- Produces:
  ```ts
  export interface ImageInfo { mime: AttachmentMime; width: number | null; height: number | null }
  export function inspectImage(bytes: Uint8Array): ImageInfo | null      // 不是四种格式时返回 null
  export class ImageCorruptError extends Error {}
  export function stripMetadata(bytes: Uint8Array, mime: AttachmentMime): Uint8Array  // 结构损坏时抛 ImageCorruptError
  ```
- 魔数规则：
  - PNG：`89 50 4E 47 0D 0A 1A 0A`
  - JPEG：`FF D8 FF`
  - GIF：`GIF87a` 或 `GIF89a`
  - WebP：`RIFF????WEBP`
- 宽高解析：PNG 读 IHDR；GIF 读逻辑屏幕尺寸；JPEG 读第一个 SOF0–SOF15（不含 C4/C8/CC）；WebP 读 VP8 / VP8L / VP8X。解析不到时为 null。
- 剥离规则：
  - **JPEG**：逐段遍历到 SOS 为止。删除 APP1（Exif 和 XMP）、APP13、COM 段，保留其余段（包括 APP0 JFIF、APP2 ICC、APP14 Adobe）。如果原 Exif 中 Orientation（0x0112）≠ 1，就在 APP0 之后（没有 APP0 时在 SOI 之后）写入一个最小 APP1：
    - 内容为 `Exif\0\0` + TIFF 头（沿用原字节序）+ IFD0。
    - IFD0 只有一个条目：tag 0x0112，type 3，count 1，value=orientation。
    - next IFD = 0。
    SOS 之后的数据原样保留。段长度越界、缺少 SOS、Exif 中 IFD 偏移越界，都抛 `ImageCorruptError`。
  - **PNG**：删除 `eXIf`、`tEXt`、`zTXt`、`iTXt`、`tIME` 块，其余块原样保留（各块 CRC 不受影响）。块长度越界或第一个块不是 IHDR，抛错。
  - **WebP**：删除 `EXIF` 和 `XMP ` 块，更新 RIFF 总长度；如果有 VP8X，清除它的 EXIF 位（0x08）和 XMP 位（0x04）。块长度越界抛错。
  - **GIF**：原样返回（不含 EXIF）。

- [ ] **Step 1: 写失败测试**
  - `detects each format by magic and reads dimensions`：四种格式的最小图片，mime 和宽高都正确。
  - `rejects svg, html, pdf, empty and short input`：`<svg …>`、`<!doctype html>`、`%PDF-`、0 字节、3 字节，都返回 null。
  - `strips exif gps from jpeg`：构造带 APP1 Exif 的 JPEG，Exif 中含 GPS IFD 指针 0x8825，以及字符串 `"GPSLAT-SENTINEL"`。输出不含该字符串，不含 `Exif\0\0`（Orientation=1 时），并且 SOS 之后的字节与输入相同。
  - `keeps only orientation from exif`：Orientation=6（大端和小端各测一次）。输出恰好有一个 APP1，解析结果是 orientation=6，不含 GPS 标记字符串。
  - `strips xmp app1, app13 and comments but keeps icc`。
  - `strips png text and exif chunks`：tEXt 中写 `"Author-SENTINEL"`，以及一个 eXIf 块。输出不含这两个；IHDR、IDAT、IEND 不变；每个块的 CRC 仍然有效。
  - `strips webp exif and xmp and clears vp8x flags`：RIFF 长度等于文件长度 − 8，VP8X 的 flags 中 0x08 和 0x04 位为 0。
  - `malformed segments are reported, not thrown`：JPEG 段长度超出文件、PNG 块长度超出、WebP 块长度超出，都抛 `ImageCorruptError`（不能是其它错误类型），并且在 100ms 内返回（防死循环）。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现 `inspectImage` 与 `stripMetadata`**：只用 `Uint8Array`/`DataView`，不引入依赖，模块必须 Workers 安全。
- [ ] **Step 4: 运行，确认通过。**
- [ ] **Step 5: Commit** `feat(server): image sniffing and metadata stripping`

---

### Task 3: 附件表、设置、上传 / 删除 / 读取接口

**Files:**
- Create: `migrations/sqlite/0003_attachments.sql`, `migrations/postgres/0003_attachments.sql`, `src/security/file-url.ts`, `src/domain/settings.ts`, `src/domain/attachments.ts`, `src/routes/attachments.ts`, `packages/shared/src/attachments.ts`
- Modify: `src/db/schema.ts`, `src/app.ts`, `src/domain/rate-limit.ts`, `src/domain/audit.ts`, `src/security/headers.ts`, `packages/shared/src/index.ts`
- Test: `test/attachments.test.ts`, `test/file-url.test.ts`, `test/settings.test.ts`, `test/rate-limit.test.ts`, `test/app.test.ts`

**Interfaces:**
- 表 `attachments`：
  - 列：`id TEXT PK`、`uploader_id TEXT NOT NULL REFERENCES users(id)`、`ticket_id TEXT REFERENCES tickets(id)`、`message_id TEXT REFERENCES messages(id)`、`storage_key TEXT NOT NULL UNIQUE`、`mime TEXT NOT NULL`、`size INTEGER NOT NULL`、`width INTEGER`、`height INTEGER`、`filename TEXT`、`created_at INTEGER NOT NULL`、`linked_at INTEGER`。PG 中时间戳为 BIGINT，`size` 也用 BIGINT。
  - 索引：`(message_id)`、`(uploader_id, created_at)`、`(created_at) WHERE message_id IS NULL`（部分索引，两种方言都支持）。
- `checkRateLimit(db, dialect, key, limit, windowMs, now, amount = 1)`：增加 `amount` 参数。新窗口的计数从 `amount` 开始，同窗口内累加 `amount`。
- `settings.ts`：
  - `getAttachmentSettings(db): Promise<AttachmentSettings>`：读取 key `attachments`。行不存在或 JSON 无效时返回默认值，不抛错；部分字段缺失时用默认值补齐。
  - `putAttachmentSettings(deps, actor: UserRow, v: AttachmentSettings): Promise<AttachmentSettings>`：upsert，并在同一个 atomic 批次里写审计 `settings.update`（`targetType: 'settings'`，`targetId: 'attachments'`，`data: v`）。
- `file-url.ts`：
  - `signFileUrl(secret, id, now): Promise<{ url: string; expiresAt: number }>`：`exp = ceil((now + 600_000) / 300_000) * 300_000`。签名为 `HMAC-SHA256(key, "${id}.${exp}")` 的 base64url。key 用 HKDF(APP_SECRET, info=`'file-url'`)，与 session 用同样的派生方式和缓存方式。
  - `verifyFileUrl(secret, id, exp: string, sig: string, now): Promise<'ok' | 'expired' | 'invalid'>`：先验签名（用 `crypto.subtle.verify`，常数时间），再看是否过期。`exp` 不是纯数字时返回 `'invalid'`。
- `attachments.ts`：
  - `uploadAttachment(deps, uploader: UserRow, bytes: Uint8Array, filename: string | null): Promise<AttachmentDto>`，按以下顺序：
    1. 空文件 → `ATTACHMENT_EMPTY`。
    2. 超过 settings.maxBytes → `ATTACHMENT_TOO_LARGE`。
    3. `inspectImage` 返回 null → `ATTACHMENT_TYPE_UNSUPPORTED`。
    4. `stripMetadata` 抛 `ImageCorruptError` → `ATTACHMENT_CORRUPT`。
    5. 配额：先查 `upload-count:{userId}`（每天 300 个），再查 `upload-bytes:{userId}`（每天 `dailyBytesPerUser` 字节，amount = 剥离后的字节数）。窗口都是 24 小时。超出时分别返回 429 `RATE_LIMITED` 和 `UPLOAD_QUOTA_EXCEEDED`。
    6. `storage.put`；失败时返回 503 `STORAGE_UNAVAILABLE`，并记录日志。
    7. 插入行；插入失败时尽力删除已写入的对象，然后重新抛出。
  - `filename` 清洗规则：percent-decode（失败时为 null）；去掉路径部分（取最后一个 `/` 或 `\` 之后的内容）；去掉控制字符；trim；截断到 200 个 code point；结果为空时为 null。
  - `deleteAttachment(deps, user, id)`：不存在或不是本人上传 → 404 `ATTACHMENT_NOT_FOUND`；已引用 → 409 `ATTACHMENT_IN_USE`。删除时先删行，再尽力删对象（对象删除失败只记日志，孤儿对象可接受）。
  - `toAttachmentDto(deps, row): Promise<AttachmentDto>`
  - `serveFile(deps, id, exp, sig, method: 'GET' | 'HEAD'): Promise<Response>`
- 路由 `routes/attachments.ts`：
  - `POST /attachments` 不受 `/api/*` 的 128 KiB JSON 限制，单独设 `bodyLimit` 为 25 MiB，超出时 onError 返回 413 `ATTACHMENT_TOO_LARGE`。在 `app.ts` 中让全局限制跳过 `POST /api/attachments` 这一条路由，其它路由的 128 KiB 限制不变。
  - `GET /files/:id`：签名无效 → 403 `FILE_LINK_INVALID`；过期 → 403 `FILE_LINK_EXPIRED`；行不存在或对象不存在 → 404 `ATTACHMENT_NOT_FOUND`。成功时返回对象流，带上 Global Constraints 里的全部响应头（`Content-Length` = size）。
- `securityHeaders`：只在响应还没有 `Content-Security-Policy` 时才设置 CSP；`Referrer-Policy` 和 `nosniff` 仍然无条件设置。

- [ ] **Step 1: 写失败测试**（DB 相关的测试用 `dialectsUnderTest()` 跑所有方言）
  - `upload stores stripped bytes under att/yyyy/mm/uuid`：上传带 GPS 的 JPEG，返回 201。memory store 里只有一个对象，键匹配 `^att/\d{4}/\d{2}/[0-9a-f-]{36}$`，内容不含 GPS 标记字符串。DTO 的 mime、width、height、size（剥离后的字节数）都正确。
  - `rejects svg and html disguised as png`：`X-Filename: a.png`，`Content-Type: image/png`，请求体是 `<svg onload=alert(1)>`，返回 415，store 为空，表中无行。
  - `enforces configured max size`：先 PUT 设置 maxBytes=100 KiB，再上传 100 KiB + 1 字节，返回 413 `ATTACHMENT_TOO_LARGE`。
  - `json body limit still applies elsewhere`：`POST /api/tickets` 发 200 KiB 的请求体，返回 413 `PAYLOAD_TOO_LARGE`。
  - `daily byte quota`：设置 dailyBytesPerUser=1 MiB，连续上传，累计超过时返回 429 `UPLOAD_QUOTA_EXCEEDED`；另一个用户不受影响。
  - `corrupt image is 422`
  - `sanitizes filename`：`X-Filename` 为 `..%2F..%2Fetc%2Fpasswd` → `passwd`；为 `%E5%9B%BE.png` → `图.png`；为 `%ZZ` → null。
  - `file url serves bytes with locked-down headers`：DTO 中的 url 能取回字节。断言 `content-type`、`x-content-type-options: nosniff`、`content-security-policy` 恰好为 `default-src 'none'; sandbox`、`cache-control: private, max-age=600`、`cross-origin-resource-policy: same-origin`；HEAD 返回空 body 和同样的头。
  - `tampered or expired file url is 403`：改一位签名 → `FILE_LINK_INVALID`；把 now 推后 16 分钟 → `FILE_LINK_EXPIRED`；用 A 附件的签名请求 B 附件 → `FILE_LINK_INVALID`。
  - `delete own unlinked attachment`：删除后返回 204，行和对象都没了；别人删除 → 404；附件已引用时 → 409（引用的构造在 Task 4 之后补充，本任务直接 UPDATE message_id 来模拟）。
  - `file-url.test.ts`：`exp rounds up to 5-minute boundary`（now=0 → exp=600000；now=1 → exp=900000）；`verify is stable across keys`（不同 APP_SECRET 签出的 URL 互相验证失败）。
  - `settings.test.ts`：`defaults when unset or invalid json`；`put validates bounds and writes audit`（maxBytes=26 MiB → 400；合法值 → 200 且写入一条 `settings.update` 审计）；`non-admin cannot read or write settings`（返回 403）。
  - `rate-limit.test.ts`：`amount accumulates within window`。
  - `app.test.ts`：`route-set csp is not overwritten`。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现**（迁移、schema 类型、shared 导出、domain、路由、headers 修改）。
- [ ] **Step 4: 运行，确认通过**（`pnpm test`、`test:workers`、`lint`、`typecheck`）。
- [ ] **Step 5: Commit** `feat(server): attachment upload, signed file urls and settings`

---

### Task 4: 附件挂到工单和消息上

**Files:**
- Modify: `packages/shared/src/schemas.ts`, `src/domain/tickets.ts`, `src/domain/attachments.ts`
- Test: `test/attachments-link.test.ts`, `packages/shared/test/*`

**Interfaces:**
- Consumes: Task 3 的 `attachments` 表、`toAttachmentDto`、`getAttachmentSettings`。
- Produces:
  - `validateAttachmentIds(deps, uploaderId, ids: string[]): Promise<void>`：
    - id 去重后，数量超过 settings.maxPerMessage → 422 `TOO_MANY_ATTACHMENTS`；
    - 有任何一个 id 不存在、不是该用户上传、或已被引用 → 422 `ATTACHMENT_INVALID`（不区分具体原因，避免探测别人的 id）。
  - `linkAttachmentsQuery(db, { ids, uploaderId, ticketId, messageId, now }): CompiledQuery`：

    ```sql
    UPDATE attachments SET message_id=?, ticket_id=?, linked_at=?
    WHERE id IN (…) AND uploader_id=? AND message_id IS NULL
      AND EXISTS (SELECT 1 FROM messages WHERE id = ?)
    ```

    放在 `atomic()` 批次中，并且排在消息插入之后。这样即使 guarded 消息插入因并发没有落地，附件也不会被挂上。
  - `attachmentsByMessage(deps, messageIds: string[]): Promise<Map<string, AttachmentDto[]>>`：`IN` 列表按 50 分块；每条消息内按 `created_at, id` 升序；每个附件签发新的 URL。
  - `toMessageDtos` 输出 `attachments`（没有附件时为 `[]`）。`getTicketFor`、`replyToTicket`、`createTicket` 都会经过它。可见性跟随消息：用户看不到内部备注，自然也拿不到其中的附件。
  - `createTicket` 和 `replyToTicket` 中的检查顺序：权限、限流、关闭状态等现有检查 → `validateAttachmentIds` → 写入批次（包含 link 语句）。

- [ ] **Step 1: 写失败测试**（所有方言）
  - `create ticket with attachments shows them on first message`：两张图，`GET /tickets/:n` 返回的首条消息中 `attachments` 有 2 个、顺序与上传顺序一致、url 可访问。
  - `reply with only images is allowed`：`body: ''` 加一个附件，返回 201；`body: ''` 不带附件，返回 400 `VALIDATION_FAILED`。
  - `cannot attach another user's upload`：用户 B 引用 A 的附件，返回 422 `ATTACHMENT_INVALID`，工单的消息数不变，附件仍未引用。
  - `cannot reuse an attachment`：同一个 id 第二次使用，返回 422 `ATTACHMENT_INVALID`。
  - `too many attachments`：maxPerMessage=2 时带 3 个，返回 422 `TOO_MANY_ATTACHMENTS`，不产生消息。
  - `internal note images are hidden from the requester`：客服在内部备注里附图。用户查看的 JSON 中没有这个附件 id，也没有它的 url；客服可以看到。
  - `no link when guarded message insert loses the race`：用 P1 的 `afterRead` 钩子在读之后让工单变化，reply 返回 409 `TICKET_CHANGED`，附件 `message_id` 仍为 null。
  - `attachments survive closed ticket view`：工单关闭后仍能看到附件和 url。
  - `messages without attachments have empty array`。
  - shared：`ReplyBody allows empty body only with attachments`；`attachmentIds rejects non-uuid and more than 20`。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 运行，确认通过**（所有套件）。
- [ ] **Step 5: Commit** `feat(server): attach images to tickets, replies and internal notes`

---

### Task 5: 定时任务与孤儿附件清理

**Files:**
- Create: `packages/server/src/jobs/scheduled.ts`
- Modify: `src/domain/attachments.ts`, `src/runtime/node.ts`, `src/runtime/worker.ts`, `wrangler.jsonc`
- Test: `test/jobs.test.ts`, `test/node-runtime.test.ts`, `test/worker/scheduled.test.ts`, `test/wrangler-config.test.ts`

**Interfaces:**
- `purgeOrphanAttachments(deps, opts?: { olderThanMs?: number; batch?: number }): Promise<{ deleted: number; failed: number }>`
  - 默认 `olderThanMs` 为 48 × 3600 × 1000，`batch` 为 200。
  - 选取 `message_id IS NULL AND created_at < now - olderThanMs`，按 created_at 升序，最多 batch 条。
  - 逐个处理：先 `storage.delete`，成功后再删行，删行条件带 `message_id IS NULL`，防止和刚发生的引用竞争。
  - 某一个失败时 `failed++`，然后继续处理下一个。
- `runScheduledJobs(deps): Promise<void>`：依次运行每个任务（目前只有 purge）。每个任务单独 try/catch 并记录日志（`job`、`deleted`、`failed`、耗时），一个任务失败不影响其它任务。P3/P4 在这里追加任务。
- `startNodeScheduler(deps, intervalMs = 15 * 60_000): { stop(): void }`
  - 启动 60 秒后首次运行，之后每 `intervalMs` 运行一次，定时器都 `unref()`。
  - 用一个"正在运行"标志防止重叠执行。
  - `startNodeServer` 启动它，`close()` 时调用 `stop()`。
- Worker：默认导出增加 `scheduled(controller, env, ctx)`，执行 `ctx.waitUntil(runScheduledJobs(deps))`。`getApp` 改为返回 `{ app, deps }`，以便复用同一份 deps。wrangler.jsonc 增加 `"triggers": { "crons": ["*/15 * * * *"] }`。

- [ ] **Step 1: 写失败测试**
  - `purges only unreferenced uploads older than 48h`：在所有方言上准备三个附件：47 小时前未引用、49 小时前未引用、49 小时前已引用。运行后只删除第二个（行和对象都删除）。
  - `keeps row when storage delete fails`：store 的 delete 抛错时，行保留，`failed` 为 1；下次运行 store 恢复正常后删除成功。
  - `one failing job does not stop others`：用一个会抛错的假任务验证：日志中有 error，`runScheduledJobs` 正常 resolve。
  - `node scheduler runs and stops`：用 vitest fake timers 推进 60 秒后执行一次；`stop()` 之后不再执行；上一次还没结束时不会重入。
  - `test/worker/scheduled.test.ts`：在 D1 + R2 上准备一个 49 小时前的孤儿附件，调用 worker 的 `scheduled`（`createScheduledController` 加 `waitOnExecutionContext`），断言 R2 对象和行都已删除。
  - `wrangler-config.test.ts`：`declares cron trigger and R2 binding`。
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 运行，确认通过**（server、workers）。
- [ ] **Step 5: Commit** `feat(server): scheduled jobs and orphan attachment cleanup`

---

### Task 6: 前端上传组件（拖拽 / 粘贴 / 点选 / 进度 / 压缩）

> 和 Task 1–5 并行开发（与 P1 的 R2/R6 做法相同），只依赖上面的"HTTP 契约"，单测里 mock XHR 和 fetch。

**Files:**
- Create: `packages/web/src/attachments.ts`, `src/components/AttachmentComposer.vue`
- Modify: `src/types.ts`, `src/pages/NewTicket.vue`, `src/components/ReplyBox.vue`, `src/i18n/{zh-CN,en}.ts`
- Test: `packages/web/test/attachments.test.ts`, `test/attachment-composer.test.ts`

**Interfaces:**
- `getAttachmentConfig(): Promise<AttachmentConfig>`：每个页面会话缓存一次，失败时不缓存。
- `uploadAttachment(file: Blob, filename: string, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<AttachmentDto>`
  - 用 XHR `POST /api/attachments`，带 `Authorization: Bearer`，`X-Filename` 为 `encodeURIComponent(filename)`，超时 120 秒。
  - 进度来自 `xhr.upload.onprogress`。
  - 错误映射为 `ApiError`：服务端错误体用其 code，超时为 `NETWORK_TIMEOUT`，断网为 `NETWORK_ERROR`，中止为 `ABORTED`。401 `SESSION_INVALID` 时调用和 `api()` 相同的会话失效处理。
- `compressImage(file: File, o = { maxEdge: 2560, quality: 0.85, thresholdBytes: 1 * MiB }): Promise<Blob>`
  - GIF、不超过阈值且长边不超过 maxEdge 的图片、或解码失败时，原样返回。
  - 否则用 `createImageBitmap`（会应用 EXIF 方向）绘制到 canvas。JPEG 输出 JPEG，PNG 和 WebP 输出 WebP。
  - 结果不比原图小时返回原图。
- `<AttachmentComposer v-model="ids" :config="config" @busy="(b: boolean) => …" />`
  - 支持点选（`<input type=file accept=…mimeTypes multiple>`）、拖拽到组件区域、在关联的 textarea 或组件上粘贴（`clipboardData.files`）。
  - 每项显示本地 blob 缩略图、进度条、错误文案（i18n 错误码）、移除按钮。移除已上传完成的项时调用 `DELETE /api/attachments/:id`，失败也照常从列表移除。
  - 达到 `maxPerMessage` 后禁用添加，并提示"最多 N 张"。超过 `maxBytes` 的文件在前端先压缩，压缩后仍超出则直接提示，不上传。
  - 有"原图"复选框，默认值为 `!config.clientCompression`，勾选后跳过压缩。
  - 上传中 `busy=true`，父组件据此禁用提交按钮。提交成功后父组件清空列表（不调用 DELETE）。
  - 组件卸载时 revoke 所有 blob URL。

- [ ] **Step 1: 写失败测试**
  - `upload reports progress and returns dto`：mock XHR，触发 0.5 和 1.0 两次进度，resolve 出 DTO。断言请求头有 Bearer 和 `X-Filename: %E5%9B%BE.png`。
  - `maps server error codes`：413 加错误体时，拒绝为 `ApiError('ATTACHMENT_TOO_LARGE')`。
  - `401 triggers session invalid handler`
  - `compress skips gif and small images; returns original when output is larger`（mock `createImageBitmap` 和 `canvas.toBlob`）。
  - composer：
    - `paste adds files`：派发带 files 的 ClipboardEvent，触发一次上传。
    - `respects maxPerMessage`
    - `remove calls delete for uploaded item`
    - `emits busy while uploading`
    - `original toggle bypasses compression`
  - `i18n has every attachment error code in both locales`（扩展现有 i18n 测试）。
- [ ] **Step 2: 运行，确认失败**：`pnpm --filter @sub2api-ticket/web test`。
- [ ] **Step 3: 实现**，并接入 NewTicket.vue 和 ReplyBox.vue：提交时带上 `attachmentIds`；ReplyBox 在有附件时允许正文为空。
- [ ] **Step 4: 运行，确认通过**（web test 与 `pnpm --filter @sub2api-ticket/web build`）。
- [ ] **Step 5: Commit** `feat(web): attachment composer with paste, drag, progress and compression`

---

### Task 7: 前端附件展示、大图查看与管理员设置页

**Files:**
- Create: `src/components/AttachmentGallery.vue`, `src/components/ImageLightbox.vue`, `src/pages/AttachmentSettingsAdmin.vue`
- Modify: `src/components/MessageTimeline.vue`, `src/pages/TicketDetail.vue`, `src/router.ts`, `src/App.vue`（admin 导航）, `src/i18n/*`
- Test: `test/attachment-gallery.test.ts`, `test/attachment-settings.test.ts`

**Interfaces:**
- `<AttachmentGallery :attachments="m.attachments" @expired="onExpired" />`
  - 缩略图网格：`<img :src="a.url" :width :height loading="lazy" decoding="async" alt=filename或"图片 n">`，用 CSS 限制最大尺寸（`object-fit: cover`）。点击打开 Lightbox。
  - 任意 img 触发 `error` 时 emit `expired`，同一个 gallery 只 emit 一次。
- TicketDetail 收到 `expired` 后重新加载工单（复用现有 load），一个页面会话内最多自动刷新 1 次。
- `<ImageLightbox :items :index v-model:open />`：全屏遮罩；Esc 关闭；←/→ 切换；显示文件名、尺寸和"在新标签页打开"链接（`target=_blank rel="noopener noreferrer"`）；打开时焦点在关闭按钮上，关闭后焦点回到触发它的缩略图。
- 管理员页 `/admin/settings/attachments`（路由守卫要求 admin）：
  - 表单项：单张上限（MB，可填小数）、每条张数、每日配额（MB）、前端压缩开关；提交时换算成字节，调用 `PUT`。
  - 前端按契约里的范围校验；服务端返回错误时显示 i18n 文案；保存成功后提示。
  - admin 导航加一项"附件设置"。

- [ ] **Step 1: 写失败测试**
  - `renders thumbnails with dimensions and lazy loading`
  - `refreshes once on image error`：两张图都触发 error，`expired` 只 emit 一次。在 TicketDetail 层面断言：第一次 expired 时调用一次 load，再次 expired 时不再调用。
  - `lightbox keyboard navigation and focus return`
  - `settings page converts MB to bytes and shows server error`
  - `settings route requires admin`
- [ ] **Step 2: 运行，确认失败。**
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 运行，确认通过**（web test 与 build）。
- [ ] **Step 5: Commit** `feat(web): attachment gallery, lightbox and admin attachment settings`

---

### Task 8: 部署配置与端到端测试

**Files:**
- Modify: `Dockerfile`, `docker-compose.yml`, `docker-compose.postgres.yml`, `.github/workflows/ci.yml`, `e2e/flow.spec.ts`（或新建 `e2e/attachments.spec.ts`）, `e2e/playwright.config.ts`（如需）, `packages/server/wrangler.jsonc` 注释
- Test: Playwright

**Interfaces / 配置值：**
- Dockerfile runtime：`ENV STORAGE_DRIVER=local STORAGE_DIR=/data/attachments`，附件与数据库共用 `/data` 卷，所以 P1 的命名卷备份说明自动覆盖附件。
- compose 两个文件都把 S3 配置以注释形式列出（`STORAGE_DRIVER=s3` 及 `S3_*`），并注明可以对接 MinIO、R2、阿里云 OSS 等 S3 兼容服务，桶必须私有。
- docker CI job：在两套 compose 启动后的断言中加上 `/healthz` 返回 `"storage":true`。

- [ ] **Step 1: 写 E2E**（Playwright，Chromium，生产 bundle，SQLite + local 存储，`STORAGE_DIR` 用临时目录）
  - `user attaches an image when creating a ticket`：在新建工单页用 `setInputFiles` 选一张 PNG（测试里用 Buffer 构造），提交。在详情页断言图片可见，并且 `naturalWidth > 0`。
  - `pasted screenshot is uploaded in a reply`：在回复框派发 paste 事件（DataTransfer 中放一个 PNG File），发送后时间线出现第二张图。
  - `internal note image is invisible to the requester`：客服发内部备注并附图。用户视角刷新后，页面里没有这个 img，页面 HTML 里也没有它的附件 id。
  - `file url is locked down`：从页面取一张图的 src，用 `request.get` 访问，断言 CSP 中含 `sandbox`、有 `nosniff`；把 sig 改掉后返回 403。
  - `oversized and svg uploads show errors`：把设置改为 maxBytes=100 KiB（用管理员 API），然后选一张 150 KiB 的 PNG 并勾选"原图"，显示"超过大小"提示；选一个 `.png` 扩展名、内容为 SVG 的文件，显示"格式不支持"提示。
- [ ] **Step 2: 运行，确认失败**：`pnpm --filter ./e2e e2e`。
- [ ] **Step 3: 补齐配置和缺失的接线**，直到通过。E2E 暴露的前后端契约不一致，在"偏离契约的一侧"修正，并单独提交 `fix: align web with attachment contracts`。
- [ ] **Step 4: 全量验证**：`pnpm lint && pnpm typecheck && pnpm test`、`test:workers`、`pnpm --filter ./e2e e2e`、`wrangler deploy --dry-run --outdir <scratch>`。
- [ ] **Step 5: Commit** `feat: attachment storage config for docker and workers; e2e attachment flow`

---

## 执行顺序

- **服务端线**：T1 → T2 → T3 → T4 → T5。T2 是纯函数，也可以放在 T1 之前。
- **前端线**：T6 → T7，在独立 worktree 中与服务端线并行，只依赖本文"HTTP 契约"一节。
- **最后**：T8，在两条线合并之后进行。

## 不在本期范围（明确推迟）

- 附件纳入备份包，以及"已关闭超过 N 天的工单删除附件"：P5（§12）。
- 管理员"限制"总设置页：P4。本期只做附件设置这一节，P4 会把它并入统一的设置页。
- 邮件中附带或显示图片：P3（邮件只链接到工单）。

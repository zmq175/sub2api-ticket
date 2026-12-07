# Contributing

[English](#english) · [中文](#中文)

## English

Thanks for helping. sub2api-ticket is not an official sub2api project; changes to sub2api itself
belong in [its repository](https://github.com/Wei-Shaw/sub2api). Security problems: follow
[SECURITY.md](SECURITY.md), not the issue tracker.

### Setup

- **Node 24** (the app supports Node ≥ 22; CI and the Docker image use 24).
- **pnpm 10.34.9** through corepack: `corepack enable`, then `pnpm install`. The version comes from
  `packageManager` in `package.json`.

The workspace has `packages/shared` (types and zod schemas), `packages/server` (Hono, runs on Workers
and Node), `packages/web` (Vue 3) and `e2e` (Playwright).

| Command                                             | What it does                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`                                         | Biome (format and lint)                                                                                                           |
| `pnpm typecheck`                                    | TypeScript in every package                                                                                                       |
| `pnpm test`                                         | unit and integration tests (SQLite; PostgreSQL too when `TEST_DATABASE_URL` is set)                                               |
| `pnpm --filter @sub2api-ticket/server test:workers` | tests inside workerd (D1, R2, cron)                                                                                               |
| `pnpm test:e2e`                                     | end-to-end tests with a mock sub2api and a mail sink (first `pnpm --filter @sub2api-ticket/e2e exec playwright install chromium`) |
| `node scripts/check-docs.mjs`                       | links, anchors and English / Chinese page pairs in the docs                                                                       |
| `pnpm --filter @sub2api-ticket/web dev`             | the web app with hot reload                                                                                                       |

Run `pnpm lint && pnpm typecheck && pnpm test` before you open a pull request. **PostgreSQL and
Docker are covered by CI** (a PostgreSQL service, the multi-arch image build, a compose smoke test
and the backup round trip); you do not need them locally. To run the PostgreSQL tests yourself, set
`TEST_DATABASE_URL=postgres://…` to an empty database.

### Conventions

- **Conventional Commits**: `feat(server): …`, `fix(web): …`, `docs: …`, `test: …`, `ci: …`.
- **Migrations are append-only.** Never edit a released migration; add the next number, one file
  per dialect (`packages/server/migrations/sqlite/` and `…/postgres/`, the same name). D1 uses the
  SQLite file. When you add a table or columns, update `BACKUP_TABLES`
  (`packages/server/src/backup/tables.ts`) and its tests, so backups and restores include them.
- **No interactive transactions**: write through `atomic()` (`src/db/atomic.ts`) with guard
  statements; D1 has only `batch`.
- **D1 query budget**: a Workers Free invocation may run 50 D1 queries. Every new request path or
  cron job stays at **40 or fewer** (one `batch` counts as one), measured by the worker tests;
  update the expected counts there when you change a path.
- **Workers-safe imports**: code reachable from `src/runtime/worker.ts` must not import Node-only
  modules (`node:fs`, `better-sqlite3`, `src/cli/*`, `src/backup/restore*.ts`).
- **sub2api integration lives in one place**: `packages/server/src/integrations/sub2api.ts`. Do not
  call sub2api from anywhere else.
- **CHANGELOG**: add a line under `## [Unreleased]` in `CHANGELOG.md` for every user-visible change.
- **Docs in both languages**: `docs/<page>.md` and `docs/zh-CN/<page>.md` (`docs/UPGRADING.md`
  keeps English then Chinese in one file); `node scripts/check-docs.mjs` checks the pairs.
- **Compatibility table**: when you verify a sub2api version (and with every release), update
  "Tested sub2api versions" in both READMEs.

### Releasing

For maintainers. Versions follow semantic versioning; tags are `vX.Y.Z` or `vX.Y.Z-rc.N`.

1. Set the same version in every `package.json` (root, `packages/*`, `e2e`) and in `APP_VERSION`
   (`packages/server/src/version.ts`); `version.test.ts` checks that they agree.
2. In `CHANGELOG.md`, rename the version's heading from `## [X.Y.Z] - Unreleased` (or move the
   `Unreleased` entries) to `## [X.Y.Z] - YYYY-MM-DD` with the release date, and leave an empty
   `## [Unreleased]` above it. Update the compatibility table in both READMEs.
3. Merge to `main` and push it. **Before tagging, confirm a green CI run on `main` for the exact
   commit you are going to tag** (all jobs, including the `workers` bundle dry run). If Actions
   created no run for that commit, find out why first: a tag push would then create no release
   either.

   ```sh
   git switch main && git pull
   gh run list --workflow ci.yml --branch main --commit "$(git rev-parse HEAD)"   # must show success
   ```

4. Tag that commit and push the tag:

   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

`.github/workflows/release.yml` then runs, only for that tag:

- **verify**: the tag equals `APP_VERSION`, the CHANGELOG heading has a date (it stops on
  "Unreleased"), and lint, typecheck and tests pass;
- **workers-bundle**: builds the web app and `sub2api-ticket-workers-vX.Y.Z.tar.gz`
  (`scripts/build-workers-bundle.sh`: the Worker, the web app, the migrations, the Cloudflare
  scripts and the command line they run, in `cli/`);
- **image**: builds `linux/amd64` and `linux/arm64` and pushes `ghcr.io/zmq175/sub2api-ticket` with
  the tags `X.Y.Z`, `X.Y` and `latest` (from 1.0 also `X`; a pre-release only gets `X.Y.Z-rc.N`),
  with provenance and an SBOM;
- **release**: writes `SHA256SUMS` and creates the GitHub release with the notes of that CHANGELOG
  section, the bundle and the checksums (marked pre-release for `-rc.N`).

One-time settings the repository owner does on GitHub (not done by any workflow):

- enable **private vulnerability reporting** (Settings → Security → Private vulnerability
  reporting), which [SECURITY.md](SECURITY.md) points to;
- install the **Renovate** GitHub app for this repository (it reads `renovate.json`);
- after the first release, make the **GHCR package public** (the package page → Package settings →
  Change visibility), so `docker compose pull` works without logging in.

## 中文

感谢参与。sub2api-ticket 是非 sub2api 官方项目；对 sub2api 本身的修改请提交到
[它的仓库](https://github.com/Wei-Shaw/sub2api)。安全问题请按 [SECURITY.md](SECURITY.md#中文) 报告，不要
用 issue。

### 环境

- **Node 24**（应用支持 Node ≥ 22；CI 和 Docker 镜像用 24）。
- 通过 corepack 使用 **pnpm 10.34.9**：`corepack enable`，然后 `pnpm install`。版本来自 `package.json` 的
  `packageManager`。

工作区包括 `packages/shared`（类型和 zod schema）、`packages/server`（Hono，跑在 Workers 和 Node 上）、
`packages/web`（Vue 3）和 `e2e`（Playwright）。

| 命令                                                | 作用                                                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `pnpm lint`                                         | Biome（格式与 lint）                                                                                                     |
| `pnpm typecheck`                                    | 所有包的 TypeScript 检查                                                                                                 |
| `pnpm test`                                         | 单元和集成测试（SQLite；设置 `TEST_DATABASE_URL` 时也跑 PostgreSQL）                                                     |
| `pnpm --filter @sub2api-ticket/server test:workers` | 在 workerd 里跑的测试（D1、R2、cron）                                                                                    |
| `pnpm test:e2e`                                     | 端到端测试，使用模拟的 sub2api 和收信服务（先执行 `pnpm --filter @sub2api-ticket/e2e exec playwright install chromium`） |
| `node scripts/check-docs.mjs`                       | 检查文档里的链接、锚点和中英文页面对应                                                                                   |
| `pnpm --filter @sub2api-ticket/web dev`             | 带热更新的前端                                                                                                           |

提交 pull request 之前请运行 `pnpm lint && pnpm typecheck && pnpm test`。**PostgreSQL 和 Docker 由 CI 覆盖**
（PostgreSQL 服务、多架构镜像构建、compose 冒烟测试和备份往返测试），本地不需要。想在本地跑 PostgreSQL
测试，把 `TEST_DATABASE_URL=postgres://…` 指向一个空库即可。

### 约定

- **Conventional Commits**：`feat(server): …`、`fix(web): …`、`docs: …`、`test: …`、`ci: …`。
- **迁移只增不改。** 已发布的迁移不能修改；新增下一个编号，两种方言各一份（`packages/server/migrations/sqlite/`
  和 `…/postgres/`，同名）。D1 使用 SQLite 那份。新增表或列时，同步更新 `BACKUP_TABLES`
  （`packages/server/src/backup/tables.ts`）及其测试，让备份和恢复包含它们。
- **不用交互式事务**：写入通过 `atomic()`（`src/db/atomic.ts`）加守卫语句完成；D1 只有 `batch`。
- **D1 查询预算**：Workers Free 每次调用最多 50 次 D1 查询。每个新的请求路径或 cron 任务**不超过 40 次**
  （一次 `batch` 算 1 次），由 worker 测试实测；改动路径时同步更新测试里的预期次数。
- **Workers-safe 的 import**：`src/runtime/worker.ts` 能引用到的代码不得 import Node 专用模块（`node:fs`、
  `better-sqlite3`、`src/cli/*`、`src/backup/restore*.ts`）。
- **对接 sub2api 的代码只放在一处**：`packages/server/src/integrations/sub2api.ts`，其他地方不要直接调用
  sub2api。
- **CHANGELOG**：每个用户可见的变化，都在 `CHANGELOG.md` 的 `## [Unreleased]` 下加一行。
- **文档中英文都要写**：`docs/<页面>.md` 和 `docs/zh-CN/<页面>.md`（`docs/UPGRADING.md` 在同一文件里先英文
  后中文）；`node scripts/check-docs.mjs` 会检查两边是否对应。
- **兼容表**：验证了某个 sub2api 版本时（以及每次发布时），更新两份 README 里的"已测试的 sub2api 版本"。

### 发布

供维护者参考。版本号遵循语义化版本；tag 为 `vX.Y.Z` 或 `vX.Y.Z-rc.N`。

1. 把所有 `package.json`（根目录、`packages/*`、`e2e`）和 `APP_VERSION`（`packages/server/src/version.ts`）
   改成同一个版本；`version.test.ts` 会检查它们一致。
2. 在 `CHANGELOG.md` 里把该版本的标题从 `## [X.Y.Z] - Unreleased`（或把 `Unreleased` 下的条目移过去）改成
   带发布日期的 `## [X.Y.Z] - YYYY-MM-DD`，并在上面保留一个空的 `## [Unreleased]`。同时更新两份 README 的
   兼容表。
3. 合并到 `main` 并推送。**打 tag 之前，确认 `main` 上要打 tag 的那个提交有一次全绿的 CI 运行**（所有 job，
   包括 `workers` 的部署包试运行）。如果 Actions 没有为这个提交创建运行，先查明原因：那样推送 tag 也不会创建
   release。

   ```sh
   git switch main && git pull
   gh run list --workflow ci.yml --branch main --commit "$(git rev-parse HEAD)"   # must show success
   ```

4. 给这个提交打 tag 并推送：

   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

之后 `.github/workflows/release.yml` 只针对这个 tag 运行：

- **verify**：tag 与 `APP_VERSION` 一致，CHANGELOG 标题带日期（还是"Unreleased"时会停止），lint、类型检查和
  测试通过；
- **workers-bundle**：构建前端和 `sub2api-ticket-workers-vX.Y.Z.tar.gz`（`scripts/build-workers-bundle.sh`：
  Worker、前端、迁移、Cloudflare 脚本以及脚本调用的命令行，放在 `cli/` 下）；
- **image**：构建 `linux/amd64` 和 `linux/arm64`，推送 `ghcr.io/zmq175/sub2api-ticket`，标签为 `X.Y.Z`、`X.Y`
  和 `latest`（1.0 起还有 `X`；预发布版只有 `X.Y.Z-rc.N`），附带 provenance 和 SBOM；
- **release**：生成 `SHA256SUMS`，创建 GitHub release，正文取自 CHANGELOG 的这一节，附上部署包和校验和
  （`-rc.N` 标为预发布）。

需要仓库所有者在 GitHub 上手动完成的一次性设置（任何工作流都不会代做）：

- 开启**私有漏洞报告**（Settings → Security → Private vulnerability reporting），[SECURITY.md](SECURITY.md#中文)
  指向它；
- 为本仓库安装 **Renovate** GitHub App（它读取 `renovate.json`）；
- 第一次发布后，把 **GHCR 包设为公开**（包页面 → Package settings → Change visibility），这样
  `docker compose pull` 不需要登录。

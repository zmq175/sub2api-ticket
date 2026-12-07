# Deploy on Cloudflare Workers

[中文](../zh-CN/deploy/cloudflare.md) · sub2api-ticket is not an official sub2api project.

On Cloudflare the app is one Worker: D1 holds the database, a private R2 bucket the attachments
and backups, the web app is served as static assets, and three cron triggers run mail, cleanup and
automation. There are three ways to deploy it:

- [the Deploy to Cloudflare button](#deploy-button) (no local tools);
- [manually with wrangler](#manual-deployment-with-wrangler) from a checkout;
- [the release bundle](#release-bundle): a prebuilt Worker, no Node build needed.

Then read [Free and Paid plans](#free-and-paid-plans) and [upgrading](#upgrading).

> **Save `APP_SECRET` in a password manager when you deploy.** It is a Worker secret: the
> Cloudflare dashboard cannot show it again. Without it, the encrypted secrets in your backups
> cannot be restored, and a restore only works with `--drop-secrets`
> ([backup and restore](../backup-restore.md#app_secret-and---drop-secrets)). Generate one with
> `openssl rand -hex 32` (at least 32 characters).

## Deploy button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmq175/sub2api-ticket)

1. Open the button. Cloudflare asks for a GitHub or GitLab account: it creates **a copy of this
   repository in your account** and a Workers project that builds and deploys it (Workers Builds).
   It also creates the D1 database and the R2 bucket named in `wrangler.jsonc`; you can rename them
   in the form.
2. Fill in the form:
   - `SUB2API_BASE_URL`: your sub2api, for example `https://sub2api.example.com`.
   - `PUBLIC_URL`: the address of this app. If you do not have a domain for it yet, use the
     Worker's `workers.dev` address, `https://sub2api-ticket.<your-subdomain>.workers.dev` (the
     Worker name, then your account's `workers.dev` subdomain, shown under **Workers & Pages**).
     You can change it later.
   - `BOOTSTRAP_ADMIN_EMAILS`: optional; read [who is an admin](../configuration.md#who-is-an-admin).
   - `APP_SECRET`: at least 32 random characters. **Save a copy now.**
3. **Check the build settings**: **Build command** `pnpm run build` and **Deploy command**
   `pnpm run deploy`. Cloudflare fills them from `package.json`; if the deploy command reads
   anything else, change it. In particular **not `pnpm deploy`**: that is a different, built-in
   pnpm command, and the deployment fails with it. `pnpm run deploy` applies the D1 migrations and
   then runs `wrangler deploy`.
4. Deploy. When it finishes, open `https://…/healthz`: it answers `{"ok":true,…}`.
5. **Check `vars` in `wrangler.jsonc` of your new repository.** Every deploy sets the variables
   from that file, so values changed only in the dashboard are replaced at the next push. Keep
   `SUB2API_BASE_URL`, `PUBLIC_URL` and `BOOTSTRAP_ADMIN_EMAILS` there.
6. Continue with [after deploying](#after-deploying).

## Manual deployment with wrangler

You need Node 22 or later (24 recommended), `corepack enable` (pnpm comes from `package.json`) and a
Cloudflare account.

```sh
git clone https://github.com/zmq175/sub2api-ticket.git
cd sub2api-ticket
git checkout v0.1.0            # a release tag (from v0.1.0); omit to deploy main
corepack enable
pnpm install --frozen-lockfile
cd packages/server
pnpm exec wrangler login
pnpm exec wrangler d1 create sub2api-ticket
pnpm exec wrangler r2 bucket create sub2api-ticket-attachments
```

Run inside `packages/server`, `d1 create` and `r2 bucket create` each ask **"Would you like Wrangler
to add it on your behalf?"**. **Answer no**: `packages/server/wrangler.jsonc` already has the `DB`
and `ATTACHMENTS` bindings, and step 1 fills in the `database_id`. If you answered yes, wrangler
added a second D1 or R2 entry under another binding name next to them; delete that entry again and
keep `DB` and `ATTACHMENTS`.

1. Paste the `database_id` printed by `d1 create` into `packages/server/wrangler.jsonc`.
2. Set `vars` there: `SUB2API_BASE_URL`, `PUBLIC_URL`, `BOOTSTRAP_ADMIN_EMAILS`.
3. Set the secret (wrangler offers to create the Worker if it does not exist yet):

   ```sh
   pnpm exec wrangler secret put APP_SECRET
   ```

4. Build the web app, apply the migrations and deploy:

   ```sh
   pnpm --filter @sub2api-ticket/server deploy:cf
   ```

The repository root has a second `wrangler.jsonc` (paths from the root, no `database_id`) used by
the Deploy button; `packages/server/wrangler.jsonc` is the one for manual deployments.

## Release bundle

Each GitHub release (from v0.1.0) has `sub2api-ticket-workers-vX.Y.Z.tar.gz`: the Worker already
built, the web app, the D1 migrations, the Cloudflare backup and restore scripts with the
`sub2api-ticket` command line they run (`cli/`), and a `wrangler.jsonc`. To deploy you only need
`wrangler` (`npm install -g wrangler`, then `wrangler login`).

1. **Create the database and the bucket** (the bundle's config has no `database_id`; wrangler finds
   the database by its name, `sub2api-ticket`):

   ```sh
   wrangler d1 create sub2api-ticket
   wrangler r2 bucket create sub2api-ticket-attachments
   ```

2. Download and check the bundle, then unpack it:

   ```sh
   sha256sum -c SHA256SUMS --ignore-missing
   tar xzf sub2api-ticket-workers-v0.1.0.tar.gz
   cd sub2api-ticket-workers-v0.1.0
   ```

3. Set `vars` in `wrangler.jsonc`. If you use other names for the database or bucket, change
   `database_name` / `bucket_name` there too.
4. Set the secret and deploy:

   ```sh
   wrangler secret put APP_SECRET
   wrangler d1 migrations apply DB --remote && wrangler deploy
   ```

The backup and restore scripts are in `scripts/cloudflare/` and use the bundled command line and
`wrangler.jsonc` by default: run `npm install --omit=dev --prefix cli` once in the bundle directory
(Node.js 22 or later), then run the scripts there; no repository checkout is needed. See
[backup and restore](../backup-restore.md#in-the-release-bundle).

## After deploying

1. **Custom domain** (optional): **Workers & Pages → sub2api-ticket → Settings → Domains &
   Routes**. Then set `PUBLIC_URL` to it and deploy again.
2. **Check the three cron triggers** (**Settings → Triggers**, or the `triggers` line of
   `wrangler deploy`): `* * * * *` (mail), `*/15 * * * *` (cleanup), `*/5 * * * *` (automation,
   retention, backups). Keep all three. Without them mail is never sent, or SLA warnings,
   automation and backups never run.
3. **Add the menu item in sub2api**: [sub2api menu](../sub2api-menu.md).
4. **First run**: [configuration](../configuration.md#first-run).
5. **Rate-limit the sign-in exchange** with a WAF rule on your custom domain:
   [configuration](../configuration.md#rate-limit-the-sign-in-exchange).

What else to know:

- **Keep the R2 bucket private**: no public access, no custom domain on the bucket. Images are only
  served through signed `/api/files` URLs, and backups live in the same bucket.
- **Cloudflare Email** (optional, Workers Paid): onboard your domain with
  `wrangler email sending enable <domain>`, add the binding `"send_email": [{ "name": "EMAIL" }]`
  at the top level of the `wrangler.jsonc` you deploy with, and deploy: in
  `packages/server/wrangler.jsonc` the line is already there as a comment (uncomment it); in the
  root `wrangler.jsonc` of your Deploy-button repository (then push) and in the release bundle's
  `wrangler.jsonc`, add it. Then choose "Cloudflare Email" under **Settings → Email settings**. SMTP (port
  465 or 587) and Resend need no binding.
- **Logs**: the config turns off invocation logs and redacts query strings, because users arrive
  with their sub2api token in the address. Keep it that way.
- **Memory**: a Worker has 128 MB and each upload is processed in memory: keep
  **Attachments → Max size per image (MB)** at 10 or less.

## Free and Paid plans

Both plans work. The differences that matter here (Cloudflare documentation, December 2026):

| Limit | Free | Paid |
| --- | --- | --- |
| CPU per cron invocation | 10 ms | 30 s by default (up to 5 min) |
| CPU per HTTP request | 10 ms | 30 s by default (up to 5 min) |
| D1 queries per invocation | 50 | 1,000 |
| Memory | 128 MB | 128 MB |
| Cron triggers per account | 5 | 1,000 |
| D1 rows read per day | 5 million | no daily limit (billed beyond the monthly allowance) |
| D1 rows written per day | 100,000 | no daily limit (billed beyond the monthly allowance) |
| D1 Time Travel | 7 days | 30 days |

- **Cron triggers**: this app uses 3 of the 5 a Free account has (for all its Workers together).
  Each trigger runs only its own jobs and stays under the 50-query limit.
- **D1 writes on Free**: past 100,000 rows written in a day (index entries count too), every write
  fails until 00:00 UTC. Retention therefore deletes at most 50 rows per table per hour on D1, and
  `restore.sh` refuses an import estimated above 90,000 rows written unless you add
  `--allow-large`. See [D1 Free write budget](../backup-restore.md#cloudflare-free-plan).
- **Backups**: on Paid a backup exports at most 576,000 rows a day of most tables, but only 345,600
  messages and 172,800 delivery-log rows; for large databases use
  `scripts/cloudflare/backup.sh` on Paid too. On Free they are best effort:
  steps get smaller when they run out of CPU, and depending on the batch size a day exports from
  about 14,400 to a few tens of thousands of rows; attachments are not recommended. Larger sites
  on Free back up with `scripts/cloudflare/backup.sh` or rely on D1 Time Travel. Details and
  numbers: [backup and restore: Cloudflare Free plan](../backup-restore.md#cloudflare-free-plan).
- **Cloudflare Email** needs Paid; SMTP and Resend work on both.

## Upgrading

Read [UPGRADING](../UPGRADING.md) for the version you move to first. Migrations run as part of every
deploy below.

- **Deploy button**: bring your copy of the repository up to the new release and push; Workers
  Builds deploys it. Your copy need not share history with this repository, so take the release's
  files rather than merging:

  ```sh
  git remote add upstream https://github.com/zmq175/sub2api-ticket.git   # once
  git fetch upstream --tags
  git checkout v0.1.1 -- . ':!wrangler.jsonc'     # the release you want; keeps your config
  git diff HEAD v0.1.1 -- wrangler.jsonc          # take over new settings, keep your vars
  git commit -am "Upgrade to v0.1.1" && git push
  ```
- **Manual**: `git fetch --tags && git checkout vX.Y.Z`, `pnpm install --frozen-lockfile`, then
  `pnpm --filter @sub2api-ticket/server deploy:cf`.
- **Release bundle**: unpack the new bundle, copy your `vars` (and names or `database_id`, if you
  changed them) into its `wrangler.jsonc`, then
  `wrangler d1 migrations apply DB --remote && wrangler deploy`.

Maintainers: how releases and the bundle are made is in
[CONTRIBUTING](../../CONTRIBUTING.md#releasing).

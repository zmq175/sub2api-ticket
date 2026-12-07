# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Release tags are `vX.Y.Z`
(pre-releases `vX.Y.Z-rc.N`); before tagging, the version's heading below must carry the release
date (`## [X.Y.Z] - YYYY-MM-DD`), otherwise the release workflow stops.

## [Unreleased]

## [0.1.0] - Unreleased

First release.

### Added

- **Ticket center for sub2api**: embeds into sub2api via iframe and signs users in by exchanging
  their sub2api token for a session; roles (user, agent, admin), team management and categories;
  ticket creation, replies, internal notes and a ticket state machine; Chinese and English UI.
  The interface now looks like a page of sub2api: its teal default color (`#14b8a6`, was
  `#2563eb`; a theme color set in General settings still wins), its buttons, cards, tables and
  dark palette. Inside sub2api the page uses the full width and keeps clear of sub2api's "open in
  new tab" button. Users see no navigation, only their tickets, with tickets waiting for their
  reply marked "Your reply needed"; staff get one row of tabs (My tickets, Queue, Canned replies,
  Statistics, Settings), and admin settings are a grouped side list (a select on narrow screens).
  Opened outside sub2api (from an email link), a slim bar shows the logo and site name.
- **Runtimes**: Cloudflare Workers (D1, R2) or Node / Docker (SQLite or PostgreSQL, local disk or
  S3-compatible storage), with migrations for all three databases; `WORKERS_PLAN=paid` lets
  Workers Paid run a backup through in one invocation, starting as soon as an admin creates it.
- **Image attachments**: upload by picker, drag and drop or paste, with client-side compression;
  file-type sniffing, EXIF / metadata stripping, quotas, signed file URLs and orphan cleanup.
- **Email notifications** (off by default): SMTP, Resend or Cloudflare Email configured in the app,
  secrets encrypted at rest; editable Chinese and English templates; an outbox with coalescing,
  retries and a delivery log; signed links that open the one ticket, one-click unsubscribe and a
  "revoke all email links" button.
- **Agent workspace**: queue views, filters and search; bulk assign, status and tag changes; tags;
  personal and shared canned replies; "someone is viewing / replying" banner; optional sub2api
  account details of the requester.
- **SLA and automation**: business hours, first-response and resolution targets per priority, SLA
  warning mail, round-robin or per-category assignment, auto-resolve and auto-close.
- **Reports and admin**: statistics and audit log with CSV export, satisfaction ratings, branding,
  per-user limits, optional Cloudflare Turnstile and agent visibility settings.
- **Backup and restore**: one portable archive format for every runtime; scheduled and manual
  backups with retention and signed admin downloads; a `sub2api-ticket restore` command line that
  validates the whole archive before writing and can produce a D1 SQL file; data retention
  settings for delivery records, audit logs and attachments of closed tickets.
- **Releases**: multi-arch (`linux/amd64`, `linux/arm64`) images on GHCR
  (`ghcr.io/zmq175/sub2api-ticket`) and a standalone Cloudflare Workers bundle attached to each
  GitHub release, with the backup / restore scripts and the command line they run.

[Unreleased]: https://github.com/zmq175/sub2api-ticket/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/zmq175/sub2api-ticket/releases/tag/v0.1.0

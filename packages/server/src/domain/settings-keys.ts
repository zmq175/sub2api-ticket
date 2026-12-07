// Keys of the `settings` table that more than one module reads. Each key is written by one
// owner module only (named below); others read it for a combined, single-query read.

/** P3 sending configuration (owner: email-settings.ts). */
export const EMAIL_KEY = 'email'
/** P3 notification settings (owner: email-settings.ts). */
export const NOTIFICATIONS_KEY = 'email.notifications'
/** Branding, locale, timezone and logo (owner: general-settings.ts). */
export const GENERAL_KEY = 'general'
/** Quotas and Turnstile (owner: limits.ts). */
export const LIMITS_KEY = 'limits'
/** Email link generation `{ generation }` (owner: links.ts). */
export const LINKS_KEY = 'links'
/** P5 scheduled backups (owner: backup-settings.ts). */
export const BACKUP_KEY = 'backup'
/** P5 data retention (owner: retention.ts). */
export const RETENTION_KEY = 'retention'

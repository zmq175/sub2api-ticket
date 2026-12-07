import type { BackupDto, DownloadLinkDto } from '@sub2api-ticket/shared'
import { onBeforeUnmount, onMounted } from 'vue'
import { api } from './api'

/** The list is refreshed this often while a backup is queued or running (and the tab is visible). */
export const BACKUP_POLL_MS = 5_000

const DOCS = 'https://github.com/zmq175/sub2api-ticket/blob/main/docs'

/** The backup manual on GitHub, in the interface language; `anchor` without the '#'. */
export function backupDocUrl(locale: string, anchor?: string): string {
  const dir = locale.toLowerCase().startsWith('zh') ? `${DOCS}/zh-CN` : DOCS
  return `${dir}/backup-restore.md${anchor ? `#${anchor}` : ''}`
}

/** What to do on the Cloudflare Free plan when a backup cannot finish inside a Worker. */
export const freePlanDocUrl = (locale: string) => backupDocUrl(locale, 'cloudflare-free-plan')

/** Queued or running: a new backup cannot be started (the server answers 409 BACKUP_RUNNING). */
export const isBackupRunning = (b: BackupDto) => b.status === 'queued' || b.status === 'running'

/** Still being worked on by the cron (including removal): the list must keep refreshing. */
export const isBackupActive = (b: BackupDto) => isBackupRunning(b) || b.status === 'deleting'

/** Failures caused by Worker limits rather than by a bug: the page points to the Free-plan guide. */
export const isLimitFailure = (b: BackupDto) =>
  b.status === 'failed' && (b.error?.code === 'CPU_LIMIT' || b.error?.code === 'TIMEOUT')

/** Rows written into the archive (every table of the summary). */
export const summaryRows = (b: BackupDto) =>
  b.summary ? Object.values(b.summary.tables).reduce((a, n) => a + n, 0) : null

/** "512 B", "1.5 KB", "20.3 MB", "1.2 GB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

/**
 * Starts a download: the signed link is fetched first and the browser navigates to it, so the
 * archive (possibly large) streams to disk instead of being buffered as a blob.
 */
export async function downloadBackup(id: string): Promise<void> {
  const link = await api<DownloadLinkDto>(`/api/admin/backups/${id}/download-link`, {
    method: 'POST',
  })
  window.location.assign(link.url)
}

/**
 * Calls `refresh` every BACKUP_POLL_MS while `active()` holds and the tab is visible. A hidden tab
 * stops polling and refreshes once as soon as it is visible again; unmounting stops it for good.
 * Call the returned `sync` after every change of `active()` (e.g. after each load).
 */
export function useActivePolling(refresh: () => unknown, active: () => boolean) {
  let timer: ReturnType<typeof setInterval> | undefined
  let mounted = false
  const hidden = () => document.visibilityState === 'hidden'

  function stop() {
    clearInterval(timer)
    timer = undefined
  }

  function sync() {
    if (mounted && active() && !hidden()) {
      if (timer === undefined) timer = setInterval(refresh, BACKUP_POLL_MS)
    } else stop()
  }

  function onVisibilityChange() {
    if (hidden()) stop()
    else if (active()) {
      refresh()
      sync()
    }
  }

  onMounted(() => {
    mounted = true
    document.addEventListener('visibilitychange', onVisibilityChange)
    sync()
  })
  onBeforeUnmount(() => {
    mounted = false
    stop()
    document.removeEventListener('visibilitychange', onVisibilityChange)
  })
  return { sync }
}

// Workers-safe. How many rows a D1 step may take: halved when the platform kills a step, grown
// back after clean steps, and given up on after BACKUP_KILLS_AT_MIN kills in a row at the minimum.

/** Rows per step on D1 when a job starts, and the ceiling it grows back to. */
export const BACKUP_SLICE_ROWS_START = 2000
/** Smallest slice: killed steps halve the slice down to this. */
export const BACKUP_SLICE_ROWS_MIN = 50
/** Consecutive kills at the smallest slice → CPU_LIMIT. */
export const BACKUP_KILLS_AT_MIN = 3
/** Consecutive clean steps after which the slice doubles (up to BACKUP_SLICE_ROWS_START). */
export const BACKUP_CLEAN_STEPS_TO_GROW = 3

export interface SliceState {
  /** `backups.slice_rows`. */
  slice: number
  /** `backups.kills`: consecutive kills at the smallest slice (a clean step resets it). */
  kills: number
  /** `backups.clean_steps`: consecutive clean steps since the slice last changed. */
  clean: number
}

/** After a killed step: halve above the minimum, count at it; `fail` on the third in a row. */
export function afterKill(s: SliceState): SliceState & { fail: boolean } {
  const atMin = s.slice <= BACKUP_SLICE_ROWS_MIN
  const kills = atMin ? s.kills + 1 : s.kills
  return {
    slice: atMin ? s.slice : Math.max(BACKUP_SLICE_ROWS_MIN, Math.floor(s.slice / 2)),
    kills,
    clean: 0,
    fail: kills >= BACKUP_KILLS_AT_MIN,
  }
}

/** After a step that finished: kills start again; every third clean step doubles the slice. */
export function afterCleanStep(s: SliceState): SliceState {
  const clean = s.clean + 1
  if (clean < BACKUP_CLEAN_STEPS_TO_GROW) return { slice: s.slice, kills: 0, clean }
  return { slice: Math.min(BACKUP_SLICE_ROWS_START, s.slice * 2), kills: 0, clean: 0 }
}

import type {
  AgentPatchBody as AgentPatchBodySchema,
  BulkBody,
  BulkItemResult,
  BulkResult,
} from '@sub2api-ticket/shared'
import { MAX_TAGS_PER_TICKET } from '@sub2api-ticket/shared'
import type { CompiledQuery } from 'kysely'
import type { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { guardedAuditQuery } from './audit'
import { eventInsertQueries, planNotificationsMany } from './notify'
import {
  normalizeTagNames,
  type TagName,
  tagsByLower,
  tagsOfTickets,
  tagWriteQueries,
  ticketOpenGuard,
  tooManyTags,
} from './tags'
import {
  isTicketNumber,
  type PatchPlan,
  patchLookups,
  planPatch,
  type TicketRow,
  type Viewer,
} from './tickets'
import { isVisible } from './visibility'
import { getWorkspaceSettings } from './workspace-settings'

type AgentPatchBody = z.infer<typeof AgentPatchBodySchema>

interface Work {
  row: TicketRow
  plan: PatchPlan | null
  add: TagName[]
  remove: { name: string; lower: string }[]
}

/**
 * Applies one action to up to MAX_BULK tickets; each ticket succeeds or fails on its own
 * (TICKET_NOT_FOUND when missing or hidden, TICKET_CLOSED, INVALID_TRANSITION, TOO_MANY_TAGS,
 * TICKET_CHANGED when a concurrent write won). Request-level problems (TAG_INVALID, TOO_MANY_TAGS
 * for the add list itself, ASSIGNEE_INVALID) fail the whole request.
 *
 * Query budget: the tickets, the workspace settings, the patch lookups, the tags and the
 * notification recipients are each read once for all tickets; then one `atomic` batch per ticket
 * (its patch via `planPatch`, its tag changes and its notifications) and one landing check.
 * A status the ticket already has is skipped rather than treated as an invalid transition.
 */
export async function runBulk(deps: AppDeps, viewer: Viewer, body: BulkBody): Promise<BulkResult> {
  const { db } = deps
  const { action } = body
  const add = normalizeTagNames(action.addTags ?? [])
  const remove = new Set(normalizeTagNames(action.removeTags ?? []).map((t) => t.lower))
  if (add.length > MAX_TAGS_PER_TICKET) throw tooManyTags()
  const patch: AgentPatchBody = {}
  if (action.assigneeId !== undefined) patch.assigneeId = action.assigneeId
  if (action.status !== undefined) patch.status = action.status
  const patching = Object.keys(patch).length > 0
  const tagging = add.length > 0 || remove.size > 0

  const numbers = [...new Set(body.numbers)]
  const valid = numbers.filter(isTicketNumber)
  const rows =
    valid.length === 0
      ? []
      : await db.selectFrom('tickets').selectAll().where('number', 'in', valid).execute()
  const byNumber = new Map(rows.map((r) => [Number(r.number), r]))
  const settings = viewer.role === 'agent' ? await getWorkspaceSettings(deps) : null
  const scope = { userId: viewer.user.id, role: viewer.role }
  // Same rule as findVisible: your own tickets, else the visibility scope.
  const visible = (r: TicketRow) =>
    r.requesterId === viewer.user.id || settings === null || isVisible(scope, settings, r)

  const results = new Map<number, BulkItemResult>()
  const fail = (number: number, code: string) => results.set(number, { number, ok: false, code })
  const targets: TicketRow[] = []
  for (const number of numbers) {
    const row = byNumber.get(number)
    if (!row || !visible(row)) fail(number, 'TICKET_NOT_FOUND')
    else if (row.status === 'closed') fail(number, 'TICKET_CLOSED')
    else targets.push(row)
  }

  const [lookups, current, stored] = await Promise.all([
    patching && targets.length > 0 ? patchLookups(deps, targets, patch) : null,
    tagging && targets.length > 0
      ? tagsOfTickets(
          db,
          targets.map((r) => r.id),
        )
      : null,
    add.length > 0 && targets.length > 0
      ? tagsByLower(
          db,
          add.map((t) => t.lower),
        )
      : null,
  ])

  const now = deps.now()
  const work: Work[] = []
  for (const row of targets) {
    const number = Number(row.number)
    try {
      let plan: PatchPlan | null = null
      if (lookups) {
        const own = { ...patch }
        if (own.status === row.status) delete own.status
        plan = await planPatch(db, row, viewer.user, own, lookups, now)
      }
      const tags = current?.get(row.id) ?? []
      const has = new Set(tags.map((t) => t.lower))
      const toAdd = add.filter((t) => !has.has(t.lower))
      const toRemove = tags.filter((t) => remove.has(t.lower))
      if (tags.length - toRemove.length + toAdd.length > MAX_TAGS_PER_TICKET) throw tooManyTags()
      if (!plan && toAdd.length === 0 && toRemove.length === 0) {
        results.set(number, { number, ok: true })
      } else {
        work.push({ row, plan, add: toAdd, remove: toRemove })
      }
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      fail(number, err.code)
    }
  }

  const notify = await planNotificationsMany(
    deps,
    work.flatMap((w) => (w.plan ? [w.plan.notify] : [])),
  )
  const events = new Map(
    work.flatMap((w) => (w.plan ? [w.row.id] : [])).map((id, i) => [id, notify[i] ?? []]),
  )

  // Which audit row proves each ticket's batch landed.
  const markers = new Map<string, number>()
  for (const w of work) {
    const number = Number(w.row.number)
    const guard = w.plan?.guard ?? ticketOpenGuard(w.row.id)
    const queries: CompiledQuery[] = [...(w.plan?.queries ?? [])]
    let marker = w.plan?.auditIds[0]
    if (w.add.length > 0 || w.remove.length > 0) {
      const tagAuditId = uuidv7()
      marker ??= tagAuditId
      queries.push(
        ...tagWriteQueries(
          db,
          w.row.id,
          { add: w.add, remove: w.remove.map((t) => t.lower) },
          guard,
          now,
        ),
        guardedAuditQuery(
          db,
          {
            actorId: viewer.user.id,
            action: 'ticket.tags',
            targetType: 'ticket',
            targetId: w.row.id,
            data: {
              added: w.add.map((t) => stored?.get(t.lower)?.name ?? t.name),
              removed: w.remove.map((t) => t.name),
            },
          },
          now,
          guard,
          tagAuditId,
        ),
      )
    }
    queries.push(...eventInsertQueries(db, events.get(w.row.id) ?? [], { where: guard }))
    try {
      await atomic(db, deps.dialect, queries)
      if (marker) markers.set(marker, number)
    } catch (err) {
      deps.logger.error('bulk action failed for a ticket', { err, number })
      fail(number, 'INTERNAL')
    }
  }

  const landed =
    markers.size === 0
      ? new Set<string>()
      : new Set(
          (
            await db
              .selectFrom('auditLogs')
              .select('id')
              .where('id', 'in', [...markers.keys()])
              .execute()
          ).map((r) => r.id),
        )
  for (const [marker, number] of markers) {
    if (landed.has(marker)) results.set(number, { number, ok: true })
    else fail(number, 'TICKET_CHANGED')
  }
  return { results: numbers.map((n) => results.get(n) as BulkItemResult) }
}

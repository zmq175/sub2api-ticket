import { MAX_TAG_LENGTH, MAX_TAGS_PER_TICKET, type TagDto } from '@sub2api-ticket/shared'
import { type CompiledQuery, type RawBuilder, sql } from 'kysely'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { auditQuery, guardedAuditQuery } from './audit'
import { isUniqueViolation } from './team'
import { assertNotClosed, findVisible, ticketClosed, type Viewer } from './tickets'

/**
 * Ticket tags: staff-only labels. Names are trimmed, 1–32 code points, unique case-insensitively
 * (`name_lower`); the display name is the spelling first used. Agents create tags by using them;
 * admins rename and delete. Tags on closed tickets are locked (409 TICKET_CLOSED). Tag writes
 * never touch the ticket row, so requesters cannot see that anything happened.
 */

export interface TagName {
  /** Trimmed display spelling as given. */
  name: string
  lower: string
}

interface TicketTag {
  id: string
  name: string
  lower: string
}

const tagInvalid = () =>
  new AppError(422, 'TAG_INVALID', `Tag names must be 1–${MAX_TAG_LENGTH} characters`)
export const tooManyTags = () =>
  new AppError(422, 'TOO_MANY_TAGS', `A ticket can have at most ${MAX_TAGS_PER_TICKET} tags`)
const tagNotFound = () => new AppError(404, 'TAG_NOT_FOUND', 'Tag not found')
const tagExists = () => new AppError(409, 'TAG_EXISTS', 'A tag with that name already exists')

function checkName(raw: string): TagName {
  const name = raw.trim()
  const length = [...name].length
  if (length < 1 || length > MAX_TAG_LENGTH) throw tagInvalid()
  return { name, lower: name.toLowerCase() }
}

/** Trims and checks every name (422 TAG_INVALID); case-insensitive duplicates keep the first. */
export function normalizeTagNames(names: string[]): TagName[] {
  const out = new Map<string, TagName>()
  for (const raw of names) {
    const t = checkName(raw)
    if (!out.has(t.lower)) out.set(t.lower, t)
  }
  return [...out.values()]
}

/** Stored tags by lowercase name, one (chunked) query. */
export async function tagsByLower(db: Db, lowers: string[]): Promise<Map<string, TicketTag>> {
  const out = new Map<string, TicketTag>()
  for (const part of chunks([...new Set(lowers)])) {
    const rows = await db
      .selectFrom('tags')
      .select(['id', 'name', 'nameLower'])
      .where('nameLower', 'in', part)
      .execute()
    for (const r of rows) out.set(r.nameLower, { id: r.id, name: r.name, lower: r.nameLower })
  }
  return out
}

/** Current tags per ticket id, one (chunked) query. */
export async function tagsOfTickets(
  db: Db,
  ticketIds: string[],
): Promise<Map<string, TicketTag[]>> {
  const out = new Map<string, TicketTag[]>()
  for (const part of chunks([...new Set(ticketIds)])) {
    const rows = await db
      .selectFrom('ticketTags')
      .innerJoin('tags', 'tags.id', 'ticketTags.tagId')
      .select(['ticketTags.ticketId as ticketId', 'tags.id', 'tags.name', 'tags.nameLower'])
      .where('ticketTags.ticketId', 'in', part)
      .orderBy('tags.nameLower')
      .execute()
    for (const r of rows) {
      const t = { id: r.id, name: r.name, lower: r.nameLower }
      const list = out.get(r.ticketId)
      if (list) list.push(t)
      else out.set(r.ticketId, [t])
    }
  }
  return out
}

/** True while the ticket exists and is not closed: the guard for tag-only writes. */
export function ticketOpenGuard(ticketId: string): RawBuilder<unknown> {
  return sql`exists (select 1 from tickets where id = cast(${ticketId} as text) and status != 'closed')`
}

/**
 * Guarded statements changing one ticket's tags, each taking effect only if `guard` holds:
 * - `remove`: lowercase names to detach, or `{ keepOnly }` to detach everything else (a full set);
 * - `add`: names to attach, creating missing tags first (an existing tag keeps its spelling).
 * Attaching re-checks the per-ticket limit in SQL, so concurrent writers cannot exceed it.
 */
export function tagWriteQueries(
  db: Db,
  ticketId: string,
  change: { add: TagName[]; remove: string[] | { keepOnly: string[] } },
  guard: RawBuilder<unknown>,
  now: number,
): CompiledQuery[] {
  const queries: CompiledQuery[] = []
  const ticket = sql`cast(${ticketId} as text)`
  const names = (lowers: string[]) => sql.join(lowers.map((l) => sql`cast(${l} as text)`))
  if (Array.isArray(change.remove)) {
    if (change.remove.length > 0) {
      queries.push(
        sql`delete from ticket_tags where ticket_id = ${ticket}
          and tag_id in (select id from tags where name_lower in (${names(change.remove)}))
          and ${guard}`.compile(db),
      )
    }
  } else {
    const keep = change.remove.keepOnly
    const rest =
      keep.length > 0
        ? sql`and tag_id not in (select id from tags where name_lower in (${names(keep)}))`
        : sql``
    queries.push(
      sql`delete from ticket_tags where ticket_id = ${ticket} ${rest} and ${guard}`.compile(db),
    )
  }
  for (const t of change.add) {
    queries.push(
      sql`insert into tags (id, name, name_lower, created_at)
        select cast(${uuidv7()} as text), cast(${t.name} as text), cast(${t.lower} as text),
          cast(${now} as bigint)
        where ${guard}
        on conflict (name_lower) do nothing`.compile(db),
      sql`insert into ticket_tags (ticket_id, tag_id)
        select ${ticket}, id from tags
        where name_lower = cast(${t.lower} as text) and ${guard}
          and (select count(*) from ticket_tags where ticket_id = ${ticket}) < ${MAX_TAGS_PER_TICKET}
        on conflict (ticket_id, tag_id) do nothing`.compile(db),
    )
  }
  return queries
}

/** Display names for an audit record: the stored spelling when the tag already exists. */
const displayNames = (names: TagName[], stored: Map<string, TicketTag>) =>
  names.map((n) => stored.get(n.lower)?.name ?? n.name)

/**
 * Replaces a ticket's tags (PUT …/tags). Returns the resulting names in request order, each in its
 * stored spelling. Audit `ticket.tags { added, removed }` when anything changed.
 */
export async function setTicketTags(
  deps: AppDeps,
  actor: Viewer,
  number: number,
  names: string[],
): Promise<string[]> {
  const { db } = deps
  const wanted = normalizeTagNames(names)
  if (wanted.length > MAX_TAGS_PER_TICKET) throw tooManyTags()
  const row = await findVisible(deps, actor, number)
  assertNotClosed(row)
  const [current, stored] = await Promise.all([
    tagsOfTickets(db, [row.id]).then((m) => m.get(row.id) ?? []),
    tagsByLower(
      db,
      wanted.map((n) => n.lower),
    ),
  ])
  const wantedLower = new Set(wanted.map((n) => n.lower))
  const currentLower = new Set(current.map((t) => t.lower))
  const added = wanted.filter((n) => !currentLower.has(n.lower))
  const removed = current.filter((t) => !wantedLower.has(t.lower))
  if (added.length === 0 && removed.length === 0) return displayNames(wanted, stored)

  const now = deps.now()
  const guard = ticketOpenGuard(row.id)
  const auditId = uuidv7()
  await atomic(db, deps.dialect, [
    ...tagWriteQueries(
      db,
      row.id,
      { add: added, remove: { keepOnly: [...wantedLower] } },
      guard,
      now,
    ),
    guardedAuditQuery(
      db,
      {
        actorId: actor.user.id,
        action: 'ticket.tags',
        targetType: 'ticket',
        targetId: row.id,
        data: { added: displayNames(added, stored), removed: removed.map((t) => t.name) },
      },
      now,
      guard,
      auditId,
    ),
  ])
  const landed = await db
    .selectFrom('auditLogs')
    .select('id')
    .where('id', '=', auditId)
    .executeTakeFirst()
  // The guard only fails when the ticket was closed after we read it.
  if (!landed) throw ticketClosed()
  const after = new Map(
    ((await tagsOfTickets(db, [row.id])).get(row.id) ?? []).map((t) => [t.lower, t]),
  )
  return wanted.flatMap((n) => {
    const t = after.get(n.lower)
    return t ? [t.name] : []
  })
}

export async function listTags(deps: Pick<AppDeps, 'db'>): Promise<{ items: TagDto[] }> {
  const items = await deps.db
    .selectFrom('tags')
    .select(['id', 'name'])
    .orderBy('nameLower')
    .orderBy('id')
    .execute()
  return { items }
}

async function findTag(db: Db, id: string) {
  const tag = await db.selectFrom('tags').selectAll().where('id', '=', id).executeTakeFirst()
  if (!tag) throw tagNotFound()
  return tag
}

/**
 * Admin rename. A new spelling of the same name is allowed; another tag's name is 409 TAG_EXISTS
 * (tags are not merged). Audit `tag.rename { from, to }`, guarded on the tag now carrying the new
 * name: a tag deleted after the read is 404 TAG_NOT_FOUND with no audit.
 */
export async function renameTag(
  deps: AppDeps,
  actorId: string,
  id: string,
  rawName: string,
  hooks: { afterRead?: () => Promise<unknown> } = {},
): Promise<TagDto> {
  const { db } = deps
  const next = checkName(rawName)
  const tag = await findTag(db, id)
  await hooks.afterRead?.()
  if (tag.name === next.name) return { id, name: tag.name }
  if (next.lower !== tag.nameLower) {
    const clash = await db
      .selectFrom('tags')
      .select('id')
      .where('nameLower', '=', next.lower)
      .executeTakeFirst()
    if (clash) throw tagExists()
  }
  const now = deps.now()
  let renamed: number | undefined
  try {
    ;[renamed] = await atomic(db, deps.dialect, [
      db
        .updateTable('tags')
        .set({ name: next.name, nameLower: next.lower })
        .where('id', '=', id)
        .compile(),
      guardedAuditQuery(
        db,
        {
          actorId,
          action: 'tag.rename',
          targetType: 'tag',
          targetId: id,
          data: { from: tag.name, to: next.name },
        },
        now,
        sql`exists (select 1 from tags where id = cast(${id} as text)
          and name = cast(${next.name} as text))`,
      ),
    ])
  } catch (err) {
    if (isUniqueViolation(err)) throw tagExists()
    throw err
  }
  // Deleted between the read and the write: nothing was renamed (and the audit guard failed).
  if (renamed === 0) throw tagNotFound()
  return { id, name: next.name }
}

/** Admin delete: detaches the tag from every ticket (closed ones too). Audit `tag.delete`. */
export async function deleteTag(deps: AppDeps, actorId: string, id: string): Promise<void> {
  const { db } = deps
  const tag = await findTag(db, id)
  const { n } = await db
    .selectFrom('ticketTags')
    .select(sql<number>`count(*)`.as('n'))
    .where('tagId', '=', id)
    .executeTakeFirstOrThrow()
  await atomic(db, deps.dialect, [
    db.deleteFrom('ticketTags').where('tagId', '=', id).compile(),
    db.deleteFrom('tags').where('id', '=', id).compile(),
    auditQuery(
      db,
      {
        actorId,
        action: 'tag.delete',
        targetType: 'tag',
        targetId: id,
        data: { name: tag.name, tickets: Number(n) },
      },
      deps.now(),
    ),
  ])
}

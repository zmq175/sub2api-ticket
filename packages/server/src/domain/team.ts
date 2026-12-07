import type { Role, StaffPrefsDto, TicketEventPayload } from '@sub2api-ticket/shared'
import { type CompiledQuery, type RawBuilder, sql } from 'kysely'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { auditQuery } from './audit'
import { defaultPrefs, prefsByUser, staffPrefs } from './prefs'
import { getUserById, roleFrom } from './users'

export interface TeamMemberView {
  id: string
  userId: string | null
  email: string | null
  username: string | null
  sub2apiUserId: number | null
  role: string
  active: boolean
  pending: boolean
}

export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  const code = String(e?.code ?? '')
  const msg = String(e?.message ?? '')
  return code === '23505' || code.startsWith('SQLITE_CONSTRAINT') || /UNIQUE constraint/i.test(msg)
}

function baseSelect(db: Db) {
  return db
    .selectFrom('teamMembers as t')
    .leftJoin('users as u', 'u.id', 't.userId')
    .select([
      't.id as id',
      't.userId as userId',
      't.emailLower as emailLower',
      't.sub2apiUserId as memberSub2apiUserId',
      't.role as role',
      't.active as active',
      'u.email as userEmail',
      'u.username as username',
      'u.sub2apiUserId as userSub2apiUserId',
    ])
}

function toView(r: {
  id: string
  userId: string | null
  emailLower: string | null
  memberSub2apiUserId: number | null
  role: string
  active: number
  userEmail: string | null
  username: string | null
  userSub2apiUserId: number | null
}): TeamMemberView {
  return {
    id: r.id,
    userId: r.userId,
    email: r.userEmail ?? r.emailLower,
    username: r.username,
    sub2apiUserId: r.userSub2apiUserId ?? r.memberSub2apiUserId,
    role: r.role,
    active: r.active === 1,
    pending: r.userId === null,
  }
}

/** Team list with each member's notification switches (read-only overview; defaults if unset). */
export async function listTeam(
  db: Db,
): Promise<(TeamMemberView & { notificationPrefs: StaffPrefsDto })[]> {
  const rows = await baseSelect(db).orderBy('t.createdAt').orderBy('t.id').execute()
  const ids = rows.flatMap((r) => (r.userId ? [r.userId] : []))
  const prefs = await prefsByUser(db, ids)
  return rows.map((r) => ({
    ...toView(r),
    notificationPrefs: staffPrefs((r.userId && prefs.get(r.userId)) || defaultPrefs()),
  }))
}

export async function getTeamMember(db: Db, id: string): Promise<TeamMemberView | undefined> {
  const r = await baseSelect(db).where('t.id', '=', id).executeTakeFirst()
  return r ? toView(r) : undefined
}

const exists = () => new AppError(409, 'MEMBER_EXISTS', 'Team member already exists')

export async function addMember(
  deps: AppDeps,
  actorId: string,
  input: { email?: string; sub2apiUserId?: number; role: 'agent' | 'admin' },
): Promise<TeamMemberView> {
  const { db } = deps
  const emailLower = input.email === undefined ? null : input.email.trim().toLowerCase()
  if (emailLower === '') {
    throw new AppError(400, 'VALIDATION_FAILED', 'email must not be blank')
  }
  const sub2apiUserId = input.sub2apiUserId ?? null

  const dupe = await db
    .selectFrom('teamMembers')
    .select('id')
    .where((eb) =>
      eb.or([
        ...(emailLower ? [eb('emailLower', '=', emailLower)] : []),
        ...(sub2apiUserId !== null ? [eb('sub2apiUserId', '=', sub2apiUserId)] : []),
      ]),
    )
    .executeTakeFirst()
  if (dupe) throw exists()

  // If the person has already logged in, bind right away so the role applies immediately.
  const byId =
    sub2apiUserId === null
      ? undefined
      : await db
          .selectFrom('users')
          .select(['id'])
          .where('sub2apiUserId', '=', sub2apiUserId)
          .executeTakeFirst()
  const byEmail = emailLower
    ? await db
        .selectFrom('users')
        .select(['id'])
        .where((eb) => eb(eb.fn('lower', ['email']), '=', emailLower))
        .executeTakeFirst()
    : undefined
  if (byId && byEmail && byId.id !== byEmail.id) {
    throw new AppError(
      422,
      'MEMBER_IDENTITY_MISMATCH',
      'email and sub2apiUserId belong to different users',
    )
  }
  // The sub2api id is authoritative; email only identifies a row that names no id.
  const known = byId ?? (sub2apiUserId === null ? byEmail : undefined)
  if (known) {
    const bound = await db
      .selectFrom('teamMembers')
      .select('id')
      .where('userId', '=', known.id)
      .executeTakeFirst()
    if (bound) throw exists()
  }

  const id = uuidv7()
  const now = deps.now()
  const insert = db
    .insertInto('teamMembers')
    .values({
      id,
      userId: known?.id ?? null,
      sub2apiUserId,
      emailLower,
      role: input.role,
      active: 1,
      createdBy: actorId,
      createdAt: now,
    })
    .compile()
  const audit = auditQuery(
    db,
    {
      actorId,
      action: 'team.add',
      targetType: 'team_member',
      targetId: id,
      data: { email: emailLower, sub2apiUserId, role: input.role },
    },
    now,
  )
  try {
    await atomic(db, deps.dialect, [insert, audit])
  } catch (err) {
    if (isUniqueViolation(err)) throw exists()
    throw err
  }
  return (await getTeamMember(db, id)) as TeamMemberView
}

const cannotModifySelf = () =>
  new AppError(400, 'CANNOT_MODIFY_SELF', 'You cannot demote, deactivate or remove yourself')

/**
 * Set statements handing a departing member's open (not closed) tickets back to the queue, for
 * the same batch as the deactivation or removal: one `team.unassign_on_leave { count }` audit row
 * (only when there is something to hand back), one assignee event per ticket (author: the admin)
 * plus a status event for each `in_progress` one, then the tickets lose their assignee and
 * `in_progress` goes back to `open`. Nothing when the
 * person stays staff anyway (sub2api or bootstrap admin) or never logged in.
 */
async function unassignOnLeaveQueries(
  deps: AppDeps,
  actorId: string,
  member: TeamMemberView,
  now: number,
): Promise<CompiledQuery[]> {
  if (!member.userId) return []
  const user = await getUserById(deps.db, member.userId)
  if (!user || roleFrom(user, null, deps.env.BOOTSTRAP_ADMIN_EMAILS) === 'admin') return []
  const uid = user.id
  const owned = sql`assignee_id = ${uid} and status != 'closed'`
  const event: TicketEventPayload = {
    type: 'assignee',
    from: { id: uid, username: user.username },
    to: null,
  }
  const status: TicketEventPayload = { type: 'status', from: 'in_progress', to: 'open' }
  // Event ids keep the UUIDv7 shape: a time-ordered prefix from a fresh uuidv7() per statement
  // (so the two statements' ids never collide) plus the random tail (last 12 hex digits) of the
  // ticket id. Invariant: ticket ids are 36-character UUIDv7 strings (ids.ts `uuidv7`), so the
  // tail is 48 random bits and unique per ticket within a statement.
  const assigneePrefix = uuidv7().slice(0, 24)
  const statusPrefix = uuidv7().slice(0, 24)
  const eventInsert = (prefix: string, payload: TicketEventPayload, where: RawBuilder<unknown>) =>
    sql`insert into messages (id, ticket_id, author_id, kind, body, event_json, created_at)
      select cast(${prefix} as text) || substr(id, 25, 12), id, cast(${actorId} as text),
        cast(${'event'} as text), cast(${''} as text), cast(${JSON.stringify(payload)} as text),
        cast(${now} as bigint)
      from tickets where ${where}`.compile(deps.db)
  return [
    sql`insert into audit_logs (id, actor_id, action, target_type, target_id, data_json, created_at)
      select cast(${uuidv7()} as text), cast(${actorId} as text),
        cast(${'team.unassign_on_leave'} as text), cast(${'team_member'} as text),
        cast(${member.id} as text), '{"count":' || cast(count(*) as text) || '}',
        cast(${now} as bigint)
      from tickets where ${owned} having count(*) > 0`.compile(deps.db),
    eventInsert(assigneePrefix, event, owned),
    // Spec §7: every status change gets a system message too (in_progress goes back to open).
    eventInsert(statusPrefix, status, sql`${owned} and status = 'in_progress'`),
    deps.db
      .updateTable('tickets')
      .set({
        assigneeId: null,
        status: sql<string>`case when status = 'in_progress' then 'open' else status end`,
        statusChangedAt: sql<number>`case when status = 'in_progress'
          then cast(${now} as bigint) else status_changed_at end`,
        updatedAt: now,
        lastActivityAt: now,
      })
      .where('assigneeId', '=', uid)
      .where('status', '!=', 'closed')
      .compile(),
  ]
}

export async function updateMember(
  deps: AppDeps,
  actorId: string,
  id: string,
  patch: { role?: Role; active?: boolean },
): Promise<TeamMemberView> {
  const { db } = deps
  const m = await getTeamMember(db, id)
  if (!m) throw new AppError(404, 'NOT_FOUND', 'Team member not found')
  const demotes = patch.role !== undefined && patch.role !== m.role && patch.role !== 'admin'
  if (m.userId === actorId && (patch.active === false || demotes)) throw cannotModifySelf()
  const set: { role?: string; active?: number } = {}
  if (patch.role !== undefined) set.role = patch.role
  if (patch.active !== undefined) set.active = patch.active ? 1 : 0
  const now = deps.now()
  const queries = [
    ...(patch.active === false ? await unassignOnLeaveQueries(deps, actorId, m, now) : []),
    ...(Object.keys(set).length > 0
      ? [db.updateTable('teamMembers').set(set).where('id', '=', id).compile()]
      : []),
    auditQuery(
      db,
      { actorId, action: 'team.update', targetType: 'team_member', targetId: id, data: patch },
      now,
    ),
  ]
  await atomic(db, deps.dialect, queries)
  return (await getTeamMember(db, id)) as TeamMemberView
}

export async function removeMember(deps: AppDeps, actorId: string, id: string): Promise<void> {
  const { db } = deps
  const m = await getTeamMember(db, id)
  if (!m) throw new AppError(404, 'NOT_FOUND', 'Team member not found')
  if (m.userId === actorId) throw cannotModifySelf()
  const now = deps.now()
  await atomic(db, deps.dialect, [
    ...(await unassignOnLeaveQueries(deps, actorId, m, now)),
    db.deleteFrom('teamMembers').where('id', '=', id).compile(),
    auditQuery(
      db,
      {
        actorId,
        action: 'team.remove',
        targetType: 'team_member',
        targetId: id,
        data: { email: m.email, sub2apiUserId: m.sub2apiUserId, role: m.role },
      },
      now,
    ),
  ])
}

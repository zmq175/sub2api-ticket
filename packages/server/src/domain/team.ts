import type { Role } from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { auditQuery } from './audit'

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

export async function listTeam(db: Db): Promise<TeamMemberView[]> {
  const rows = await baseSelect(db).orderBy('t.createdAt').orderBy('t.id').execute()
  return rows.map(toView)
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

export async function updateMember(
  deps: AppDeps,
  actorId: string,
  id: string,
  patch: { role?: Role; active?: boolean },
): Promise<TeamMemberView> {
  const { db } = deps
  if (!(await getTeamMember(db, id))) throw new AppError(404, 'NOT_FOUND', 'Team member not found')
  const set: { role?: string; active?: number } = {}
  if (patch.role !== undefined) set.role = patch.role
  if (patch.active !== undefined) set.active = patch.active ? 1 : 0
  const queries = [
    ...(Object.keys(set).length > 0
      ? [db.updateTable('teamMembers').set(set).where('id', '=', id).compile()]
      : []),
    auditQuery(
      db,
      { actorId, action: 'team.update', targetType: 'team_member', targetId: id, data: patch },
      deps.now(),
    ),
  ]
  await atomic(db, deps.dialect, queries)
  return (await getTeamMember(db, id)) as TeamMemberView
}

export async function removeMember(deps: AppDeps, actorId: string, id: string): Promise<void> {
  const { db } = deps
  const m = await getTeamMember(db, id)
  if (!m) throw new AppError(404, 'NOT_FOUND', 'Team member not found')
  await atomic(db, deps.dialect, [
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
      deps.now(),
    ),
  ])
}

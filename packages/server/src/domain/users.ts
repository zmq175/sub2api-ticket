import type { Locale, Role } from '@sub2api-ticket/shared'
import type { Selectable } from 'kysely'
import type { Db, UsersTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { uuidv7 } from '../ids'
import type { Sub2apiProfile } from '../integrations/sub2api'

export type UserRow = Selectable<UsersTable>

export async function upsertUserFromProfile(
  db: Db,
  p: Sub2apiProfile,
  now: number,
  /** `given`: the client's language, stored when present. `fallback`: for brand-new users only. */
  locale: { given: Locale | null; fallback: Locale } = { given: null, fallback: 'zh' },
): Promise<UserRow> {
  return await db
    .insertInto('users')
    .values({
      id: uuidv7(),
      sub2apiUserId: p.id,
      email: p.email,
      username: p.username,
      sub2apiRole: p.role,
      status: p.status,
      locale: locale.given ?? locale.fallback,
      createdAt: now,
      updatedAt: now,
    })
    .onConflict((oc) =>
      oc.column('sub2apiUserId').doUpdateSet({
        email: p.email,
        username: p.username,
        sub2apiRole: p.role,
        status: p.status,
        ...(locale.given ? { locale: locale.given } : {}),
        updatedAt: now,
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow()
}

/** `zh*` -> zh, anything else -> en; absent -> null (leave the stored value alone). */
export function localeFromLang(lang: string | undefined): Locale | null {
  if (!lang) return null
  return lang.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export async function getUserById(db: Db, id: string): Promise<UserRow | undefined> {
  return await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst()
}

/**
 * Priority: sub2api admin / bootstrap email -> admin; active team member -> its role; else user.
 * `memberRole` is the role of the user's *active* team membership (null when none). Pure, so
 * `resolveRole` and `listAssignees` decide the same way.
 */
export function roleFrom(
  user: Pick<UserRow, 'sub2apiRole' | 'email'>,
  memberRole: string | null | undefined,
  bootstrapAdminEmails: string[],
): Role {
  if (user.sub2apiRole === 'admin') return 'admin'
  if (bootstrapAdminEmails.includes(user.email.trim().toLowerCase())) return 'admin'
  return memberRole === 'agent' || memberRole === 'admin' ? memberRole : 'user'
}

/**
 * Priority: sub2api admin / bootstrap email -> admin; active team member -> its role; else user.
 * `bootstrapAdminEmails` must already be lowercase (parseEnv normalizes it).
 */
export async function resolveRole(
  db: Db,
  user: UserRow,
  bootstrapAdminEmails: string[],
): Promise<Role> {
  if (roleFrom(user, null, bootstrapAdminEmails) === 'admin') return 'admin'
  const m = await db
    .selectFrom('teamMembers')
    .select('role')
    .where('userId', '=', user.id)
    .where('active', '=', 1)
    .executeTakeFirst()
  return roleFrom(user, m?.role, bootstrapAdminEmails)
}

/** Binds a pre-added (user_id IS NULL) team member to this user by sub2api id or case-insensitive email. */
export async function bindPendingMember(db: Db, user: UserRow): Promise<void> {
  const already = await db
    .selectFrom('teamMembers')
    .select('id')
    .where('userId', '=', user.id)
    .executeTakeFirst()
  if (already) return
  const emailLower = user.email.trim().toLowerCase()
  const pending = await db
    .selectFrom('teamMembers')
    .select('id')
    .where('userId', 'is', null)
    .where((eb) =>
      eb.or([
        eb('sub2apiUserId', '=', user.sub2apiUserId),
        // Email only identifies rows that do not name a sub2api id (the id is authoritative).
        eb.and([eb('sub2apiUserId', 'is', null), eb('emailLower', '=', emailLower)]),
      ]),
    )
    .orderBy('createdAt')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst()
  if (!pending) return
  await db
    .updateTable('teamMembers')
    .set({ userId: user.id })
    .where('id', '=', pending.id)
    .where('userId', 'is', null)
    .execute()
}

export interface AssigneeDto {
  id: string
  username: string
  email: string
  role: 'agent' | 'admin'
}

/**
 * Active users who may own tickets: sub2api admins and bootstrap-email admins with a local user row,
 * plus active team members. One query (users left-joined to their active membership, which is
 * unique per user); roles come from `roleFrom`, the same rule as request authorization.
 */
export async function listAssignees(deps: AppDeps): Promise<AssigneeDto[]> {
  const { db } = deps
  const bootstrap = deps.env.BOOTSTRAP_ADMIN_EMAILS
  const rows = await db
    .selectFrom('users as u')
    .leftJoin('teamMembers as tm', (join) =>
      join.onRef('tm.userId', '=', 'u.id').on('tm.active', '=', 1),
    )
    .select(['u.id', 'u.username', 'u.email', 'u.sub2apiRole', 'tm.role as memberRole'])
    .where('u.status', '=', 'active')
    .where((eb) =>
      eb.or([
        eb('u.sub2apiRole', '=', 'admin'),
        ...(bootstrap.length > 0 ? [eb(eb.fn('lower', ['u.email']), 'in', bootstrap)] : []),
        eb('tm.id', 'is not', null),
      ]),
    )
    .orderBy('u.username')
    .orderBy('u.id')
    .execute()
  const out: AssigneeDto[] = []
  for (const u of rows) {
    const role = roleFrom(u, u.memberRole, bootstrap)
    if (role === 'agent' || role === 'admin') {
      out.push({ id: u.id, username: u.username, email: u.email, role })
    }
  }
  return out
}

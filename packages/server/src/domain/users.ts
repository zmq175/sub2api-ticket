import type { Role } from '@sub2api-ticket/shared'
import type { Selectable } from 'kysely'
import type { Db, UsersTable } from '../db/schema'
import { uuidv7 } from '../ids'
import type { Sub2apiProfile } from '../integrations/sub2api'

export type UserRow = Selectable<UsersTable>

export async function upsertUserFromProfile(
  db: Db,
  p: Sub2apiProfile,
  now: number,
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
      createdAt: now,
      updatedAt: now,
    })
    .onConflict((oc) =>
      oc.column('sub2apiUserId').doUpdateSet({
        email: p.email,
        username: p.username,
        sub2apiRole: p.role,
        status: p.status,
        updatedAt: now,
      }),
    )
    .returningAll()
    .executeTakeFirstOrThrow()
}

export async function getUserById(db: Db, id: string): Promise<UserRow | undefined> {
  return await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst()
}

/** Temporary (Task 4): Task 5 replaces the body with team-member resolution; keep the signature. */
export async function resolveRole(
  _db: Db,
  user: UserRow,
  _bootstrapAdminEmails: string[],
): Promise<Role> {
  return user.sub2apiRole === 'admin' ? 'admin' : 'user'
}

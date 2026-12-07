// Node-only test fixture: an archive made while the data changes between backup steps (Review
// Focus 2). Task 2 asserts its content; the restore tests restore it and check the repairs.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupFileName, backupTick, createBackupJob, segmentKey } from '../../src/backup/job'
import { BACKUP_TABLES } from '../../src/backup/tables'
import type { WriterState } from '../../src/backup/writer'
import type { TestContext } from '../helpers'
import { seedOneRowPerTable } from './backup-seed'

const index = (name: string) => BACKUP_TABLES.findIndex((t) => t.name === name)

export const MUTATION_IDS = {
  agent: 'mut-agent',
  teamMember: 'mut-tm',
  tag: 'mut-tag',
  ticket: 'mut-t',
  message: 'mut-m',
  /** Existing ticket (seeded) that gets assigned to the new agent and tagged with the new tag. */
  seededTicket: 'seed-t',
} as const

/**
 * Seeds `ctx`'s database (one row per table), then runs a backup one table per step while
 * `betweenSteps` changes the data, each change once:
 * 1. users written, team_members not yet: a new agent with a team_members row, and the seeded
 *    ticket assigned to them (restore: team_members.nulled = 1, tickets.nulled = 1);
 * 2. tags written, ticket_tags not yet: a new tag on the seeded ticket (ticket_tags.dropped = 1);
 * 3. tickets written: a new ticket and message after `asOf` (absent from the archive).
 * Returns the segments joined into one `.tar.gz` file in a new temporary directory.
 */
export async function buildMutationArchive(ctx: TestContext): Promise<{
  file: string
  expected: { teamMembersNulled: 1; ticketsNulled: 1; ticketTagsDropped: 1 }
}> {
  const { db } = ctx
  await seedOneRowPerTable(db, ctx.deps.now())
  const job = await createBackupJob(ctx.deps, {
    trigger: 'manual',
    includeAttachments: false,
    createdBy: 'seed-u',
  })
  const done = new Set<number>()
  const once = async (n: number, f: () => Promise<void>) => {
    if (done.has(n)) return
    done.add(n)
    await f()
  }
  const betweenSteps = async (s: WriterState) => {
    if (s.phase !== 'tables' && s.phase !== 'attachments' && s.phase !== 'summary') return
    const next = s.phase === 'tables' ? s.table : BACKUP_TABLES.length
    const now = ctx.deps.now()
    if (next > index('users') && next <= index('team_members')) {
      await once(1, async () => {
        await db
          .insertInto('users')
          .values({
            id: MUTATION_IDS.agent,
            sub2apiUserId: 9001,
            email: 'mut-agent@x.com',
            username: 'mut-agent',
            sub2apiRole: 'user',
            status: 'active',
            locale: null,
            createdAt: now,
            updatedAt: now,
          })
          .execute()
        await db
          .insertInto('teamMembers')
          .values({
            id: MUTATION_IDS.teamMember,
            userId: MUTATION_IDS.agent,
            sub2apiUserId: 9001,
            emailLower: 'mut-agent@x.com',
            role: 'agent',
            createdBy: null,
            createdAt: now,
            lastAssignedAt: null,
          })
          .execute()
        await db
          .updateTable('tickets')
          .set({ assigneeId: MUTATION_IDS.agent })
          .where('id', '=', MUTATION_IDS.seededTicket)
          .execute()
      })
    }
    if (next > index('tags') && next <= index('ticket_tags')) {
      await once(2, async () => {
        await db
          .insertInto('tags')
          .values({ id: MUTATION_IDS.tag, name: 'Late', nameLower: 'late', createdAt: now })
          .execute()
        await db
          .insertInto('ticketTags')
          .values({ ticketId: MUTATION_IDS.seededTicket, tagId: MUTATION_IDS.tag })
          .execute()
      })
    }
    if (next > index('tickets')) {
      await once(3, async () => {
        ctx.advance(1000)
        const at = ctx.deps.now()
        const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()
        await db
          .insertInto('tickets')
          .values({
            id: MUTATION_IDS.ticket,
            number: 2,
            requesterId: 'seed-u',
            subject: 'late',
            categoryId: category.id,
            priority: 'normal',
            status: 'open',
            assigneeId: null,
            contextJson: null,
            createdAt: at,
            updatedAt: at,
            lastActivityAt: at,
            firstResponseAt: null,
            resolvedAt: null,
            closedAt: null,
            lastUserReplyAt: null,
            lastAgentReplyAt: null,
          })
          .execute()
        await db
          .insertInto('messages')
          .values({
            id: MUTATION_IDS.message,
            ticketId: MUTATION_IDS.ticket,
            authorId: 'seed-u',
            kind: 'reply',
            body: 'late',
            eventJson: null,
            createdAt: at,
          })
          .execute()
      })
    }
  }
  // One page per step: every (small) table is a step of its own.
  for (let i = 0; i < 100; i++) {
    const r = await backupTick(ctx.deps, { betweenSteps, budget: { pages: 1 } })
    if (r.done > 0) break
  }
  const row = await db
    .selectFrom('backups')
    .selectAll()
    .where('id', '=', job.id)
    .executeTakeFirstOrThrow()
  if (row.status !== 'done' || done.size !== 3) {
    throw new Error(`mutation backup did not finish as planned (${row.status}, ${done.size})`)
  }
  const parts: Uint8Array[] = []
  for (let i = 0; i < row.segments; i++) {
    const obj = await ctx.deps.storage.get(segmentKey(row.id, i))
    if (!obj) throw new Error(`segment ${i} missing`)
    parts.push(new Uint8Array(await new Response(obj.body).arrayBuffer()))
  }
  const file = join(mkdtempSync(join(tmpdir(), 'backup-mutations-')), backupFileName(row))
  writeFileSync(file, Buffer.concat(parts))
  return { file, expected: { teamMembersNulled: 1, ticketsNulled: 1, ticketTagsDropped: 1 } }
}

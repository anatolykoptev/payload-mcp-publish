import type { CollectionBeforeChangeHook, CollectionSlug, GlobalBeforeChangeHook, Payload, PayloadRequest } from 'payload'
import { APIError } from 'payload'
import { globalRetired, standingOf } from './ownerUnpublished.js'

/** The task Payload registers for a document or global with `versions.drafts.schedulePublish`. */
export const SCHEDULE_TASK = 'schedulePublish'

/** A document, or a global (which has no id), as the schedule jobs name it. */
export type ScheduleTarget = { global: string } | { id: number | string; slug: string }

/**
 * The job rows that would still publish this target: not done and not failed. A job that is claimed or running still counts: it reads the latest draft when it
 * runs, so the lock must hold until it completes. `input.doc.value` is
 * a string in the row whatever the id type, so the id is compared as one.
 */
export const pendingScheduleWhere = (target: ScheduleTarget) => ({
  and: [
    { taskSlug: { equals: SCHEDULE_TASK } },
    { completedAt: { exists: false } },
    { hasError: { not_equals: true } },
    ...('global' in target
      ? [{ 'input.global': { equals: target.global } }]
      : [{ 'input.doc.value': { equals: String(target.id) } }, { 'input.doc.relationTo': { equals: target.slug } }]),
  ],
})

export type PendingSchedule = { id: number | string; publishAt: string | undefined }

/** The publish queued for this target, if any. */
export const findPendingSchedule = async (
  payload: Payload,
  target: ScheduleTarget,
  req?: PayloadRequest,
): Promise<PendingSchedule | undefined> => {
  const { docs } = await payload.db.find({
    collection: 'payload-jobs' as CollectionSlug,
    limit: 1,
    pagination: false,
    where: pendingScheduleWhere(target) as never,
    ...(req ? { req } : {}),
  })
  const job = docs[0] as { id: number | string; waitUntil?: unknown } | undefined
  return job ? { id: job.id, publishAt: job.waitUntil ? String(job.waitUntil) : undefined } : undefined
}

const lockedMessage = (pending: PendingSchedule) =>
  `A publish is scheduled${pending.publishAt ? ` for ${pending.publishAt}` : ''}. The owner approved the draft as it stands, ` +
  'and the job publishes the latest draft when it fires, so it cannot be changed over MCP now. Cancel the schedule in the admin, then edit.'

/**
 * The job's own write must not put back a page the owner took down after the agent scheduled it. A job queued by
 * `scheduleDraft` carries `input.mcp`; while it runs (claimed), a publish of its target that finds the target
 * owner-unpublished is refused, so the job fails instead of republishing. A schedule the owner made in the admin
 * carries no flag: the owner may schedule a relaunch of a page they took down.
 */
const assertNotRetired = async (
  req: PayloadRequest,
  target: ScheduleTarget,
  data: Record<string, unknown> | undefined,
  original: Record<string, unknown> | undefined,
): Promise<void> => {
  if ((req.payloadAPI as string) === 'MCP' || data?._status !== 'published' || original?._status === 'published') return
  const { docs } = await req.payload.db.find({
    collection: 'payload-jobs' as CollectionSlug,
    limit: 1,
    pagination: false,
    req,
    where: {
      and: [pendingScheduleWhere(target), { processing: { equals: true } }, { 'input.mcp': { equals: true } }],
    } as never,
  })
  if (docs.length === 0) return
  const retired =
    'global' in target
      ? await globalRetired(req.payload, target.global)
      : (await standingOf(req.payload, target.slug as CollectionSlug, target.id, req)) === 'retired'
  if (retired) {
    throw new APIError(
      'The owner took this down after it was scheduled; it is not republished by the schedule. Republish it in the admin.',
      409,
      undefined,
      true,
    )
  }
}

const assertUnlocked = async (req: PayloadRequest, target: ScheduleTarget): Promise<void> => {
  if ((req.payloadAPI as string) !== 'MCP') return
  const pending = await findPendingSchedule(req.payload, target, req)
  if (pending) throw new APIError(lockedMessage(pending), 409, undefined, true)
}

const LOCK_MARK = Symbol.for('payload-mcp-publish.scheduleLock')

/** Is the lock for this target in its `beforeChange` hooks? A schedule without it would promise a lock that is not there. */
export const hasScheduleLock = (hooks: readonly unknown[] | undefined, global?: string): boolean =>
  (hooks ?? []).some((h) => (h as Record<symbol, unknown> | undefined)?.[LOCK_MARK] === (global ?? true))

/**
 * `beforeChange` for every collection that can be scheduled: an MCP write to a document with a publish queued is
 * refused. Without it an agent could change the draft after the owner approved the schedule, and the job would
 * publish the new text unreviewed. The admin, scripts and the Local API are not affected.
 */
export const scheduleLock: CollectionBeforeChangeHook = Object.assign(
  async ({ collection, data, operation, originalDoc, req }: Parameters<CollectionBeforeChangeHook>[0]) => {
    if (operation === 'update' && originalDoc?.id !== undefined && originalDoc?.id !== null) {
      const target = { id: originalDoc.id as number | string, slug: collection.slug }
      await assertUnlocked(req, target)
      await assertNotRetired(req, target, data, originalDoc)
    }
    return data
  },
  { [LOCK_MARK]: true },
)

/** The same lock for a global. */
export const scheduleLockGlobal = (slug: string): GlobalBeforeChangeHook =>
  Object.assign(
    async ({ data, originalDoc, req }: Parameters<GlobalBeforeChangeHook>[0]) => {
      await assertUnlocked(req, { global: slug })
      await assertNotRetired(req, { global: slug }, data, originalDoc)
      return data
    },
    { [LOCK_MARK]: slug },
  )

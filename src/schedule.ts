import type { CollectionBeforeChangeHook, CollectionSlug, GlobalBeforeChangeHook, Payload, PayloadRequest } from 'payload'
import { APIError } from 'payload'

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

const assertUnlocked = async (req: PayloadRequest, target: ScheduleTarget): Promise<void> => {
  if ((req.payloadAPI as string) !== 'MCP') return
  const pending = await findPendingSchedule(req.payload, target, req)
  if (pending) throw new APIError(lockedMessage(pending), 409, undefined, true)
}

/**
 * `beforeChange` for every collection that can be scheduled: an MCP write to a document with a publish queued is
 * refused. Without it an agent could change the draft after the owner approved the schedule, and the job would
 * publish the new text unreviewed. The admin, scripts and the Local API are not affected.
 */
export const scheduleLock: CollectionBeforeChangeHook = async ({ collection, data, operation, originalDoc, req }) => {
  if (operation === 'update' && originalDoc?.id !== undefined && originalDoc?.id !== null) {
    await assertUnlocked(req, { id: originalDoc.id as number | string, slug: collection.slug })
  }
  return data
}

/** The same lock for a global. */
export const scheduleLockGlobal =
  (slug: string): GlobalBeforeChangeHook =>
  async ({ data, req }) => {
    await assertUnlocked(req, { global: slug })
    return data
  }

import type { CollectionBeforeChangeHook, CollectionSlug, Field, Payload, PayloadRequest } from 'payload'
import { normalizeTakedown, noTakedown, TAKEDOWN, takedownFor } from './takedown.js'

/** The column the guard reads. One name, used by the field, the hook, the guard and the backfill. */
export const EVER_PUBLISHED = 'mcpEverPublished'

/**
 * The sticky "this document has been published" flag, as a field for every lane collection's `fields`. Hidden in the
 * admin, no field-level `access` (an access function would make Payload drop the value for some writers, and the hook's
 * write is what carries the takedown), not localized. It is a function so each collection gets its own object.
 */
export const everPublishedField = (): Field => ({
  name: EVER_PUBLISHED,
  type: 'checkbox',
  admin: { hidden: true },
  defaultValue: false,
})

type Row = { _status?: unknown; [EVER_PUBLISHED]?: unknown; [TAKEDOWN]?: unknown }

const GUARD_SELECT = { _status: true, [EVER_PUBLISHED]: true } as const
const WRITE_SELECT = { ...GUARD_SELECT, [TAKEDOWN]: true } as const

/**
 * The raw main row: no read hooks, no access, no trash filter, same transaction (`req`). The default read is the
 * guard's status and flag only; a reader that needs the attribution columns passes its own select.
 */
export const readMainRow = async (
  payload: Payload,
  collection: CollectionSlug,
  id: number | string,
  req?: Partial<PayloadRequest>,
  select: Record<string, true> = GUARD_SELECT,
): Promise<Row | null> =>
  (await payload.db.findOne({
    collection,
    select: select as never,
    where: { id: { equals: id } },
    ...(req ? { req } : {}),
  })) as unknown as Row | null

/**
 * `beforeChange` for every collection the lane lists: records, in the same row write, that a document has been published.
 *
 * The owner-unpublished guard has to tell "the owner took this down" from "never published". The version history is no
 * safe record of that: since Payload 3.80 the admin's single-document Unpublish rewrites the latest version row in place,
 * so a document published once and then unpublished can have no published row left. This hook keeps a sticky flag on the
 * document's main row instead, in the same write that changes its status, so nothing steers Payload's own write.
 *
 * - create: the flag is `false`, whatever was sent.
 * - update: the flag becomes `true` when the main row is published or already flagged, whatever was sent. The main row
 *   is read raw (`db.findOne`), before this write: `originalDoc` is the latest version, not the main row, and `data._status`
 *   can still change after this hook. So the unpublish's own write carries `true`, and a publish sets it on the next write,
 *   which is when it is first needed: the guard only matters for a document whose main row is not published.
 *
 * A draft save over a published document does not write the main row (Payload skips `db.updateOne` for a draft,
 * `collections/operations/utilities/update.js` `if (!isSavingDraft)`), so it can neither set nor clear the flag; the value
 * it puts in the draft's version row is not read by the guard. `restoreVersion` runs collection `beforeChange`
 * hooks (`restoreVersion.js` L196-209, operation 'update') and its data reaches `db.updateOne` (L242), so the restore's own
 * write carries the flag like any other main-row write; a restore as a draft does not write the main row.
 *
 * The hook must be the last collection `beforeChange` hook: a later hook that rebuilds `data` would drop the flag
 * (`wiringProblem` refuses another order).
 *
 * The takedown stamp is written only by the write that leaves a published row not published; any other write carries the
 * previous stamp forward whole.
 *
 * Documents taken down before the flag existed carry no flag: `backfillEverPublished` sets it once from the main rows and
 * the version history.
 */
export const recordEverPublished: CollectionBeforeChangeHook = async ({ collection, data, operation, originalDoc, req }) => {
  if (operation === 'create') return { ...data, [EVER_PUBLISHED]: false, [TAKEDOWN]: noTakedown() }
  if (operation !== 'update' || originalDoc?.id === undefined || originalDoc?.id === null) return data
  const row = await readMainRow(req.payload, collection.slug as CollectionSlug, originalDoc.id as number | string, req, WRITE_SELECT)
  const publishedBefore = row?._status === 'published'
  // The status this write leaves: Payload sets `data._status` (a draft save, the admin Unpublish's all-locales path)
  // before the collection hooks run, and an absent (undefined) `_status` keeps the stored one; an explicit null is written as null. Residual: with localized `_status`
  // (`resolveLocalizedStatus`, after this hook) the final status can differ; the lane's collections do not localize it.
  const sent = (data as { _status?: unknown })._status
  const nextStatus = sent === undefined ? row?._status : sent
  const takesDown = publishedBefore && nextStatus !== 'published'
  return {
    ...data,
    [EVER_PUBLISHED]: row?.[EVER_PUBLISHED] === true || publishedBefore,
    // The stamp belongs to the write that takes a published row down. Every other write carries the previous stamp
    // forward whole, so a publish or a live edit over a published row neither stamps nor erases it, and a client
    // cannot write or erase it.
    [TAKEDOWN]: takesDown ? takedownFor(req) : normalizeTakedown(row?.[TAKEDOWN]),
  }
}

const CHUNK = 500

/**
 * Sets the flag on every document whose main row is published or that has a published version row. Idempotent. Call it
 * once from the migration that adds the column (`payload.db` calls only: no hooks, no versions written, `updatedAt` kept).
 */
export const backfillEverPublished = async (
  payload: Payload,
  collection: CollectionSlug,
  { req }: { req?: Partial<PayloadRequest> } = {},
): Promise<void> => {
  // `updatedAt: null` keeps each row's modification date: the drizzle adapter stamps an omitted `updatedAt` with now
  // (transform/write/traverseFields.js), which would move every page's sitemap lastmod to the migration's date.
  const base = {
    collection,
    data: { [EVER_PUBLISHED]: true, updatedAt: null },
    returning: false,
    ...(req ? { req } : {}),
  }
  await payload.db.updateMany({ ...base, where: { _status: { equals: 'published' } } })
  const { docs } = await payload.db.findVersions({
    collection,
    limit: 0,
    pagination: false,
    select: { parent: true } as never,
    where: { 'version._status': { equals: 'published' } },
    ...(req ? { req } : {}),
  })
  const parents = [...new Set(docs.map((v) => (v as unknown as { parent: number | string }).parent))]
  for (let i = 0; i < parents.length; i += CHUNK) {
    await payload.db.updateMany({ ...base, where: { id: { in: parents.slice(i, i + CHUNK) } } })
  }
}

import { setTimeout as sleep } from 'node:timers/promises'
import type { CollectionBeforeOperationHook, CollectionSlug } from 'payload'
import { saveVersion } from 'payload'
import { hasLocalizeStatusEnabled } from 'payload/shared'

const asked = (flag: unknown): boolean => (typeof flag === 'string' ? flag === 'true' : Boolean(flag))

type LatestRow = { version?: Record<string, unknown> & { _status?: string; updatedAt?: string } }

/**
 * `beforeOperation` for every collection the lane lists: an unpublish must not overwrite the published version row.
 *
 * The owner-unpublished guard (`standingOf`) reads "the owner took this down" from a published row in the version
 * history. The admin's single-document Unpublish button sends `unpublishAllLocales=true` with `{ _status: 'draft' }`,
 * and with that flag Payload (3.93, `saveVersion({ unpublish: true })`) rewrites the latest version row in place instead
 * of adding one. When the latest row is the published one (published once, no later draft), the document loses its only
 * published row and the guard reads it as never published.
 *
 * Payload's other unpublish paths (bulk unpublish, scheduled unpublish) send no flag and insert a new draft version.
 * This hook leaves the arguments alone, flag included, so Payload keeps its own unpublish handling and its
 * submitted-fields validation (a legacy document that no longer passes a newer validator can still be taken down). Instead,
 * when the update is a single-document `_status: 'draft'` with the flag and the latest raw version row is published, it
 * first inserts a draft copy of that row through Payload's `saveVersion` (no validation, no collection hooks, same
 * request and transaction). The copy is then the newest row, so Payload's in-place overwrite lands on the copy and the
 * published row stays. If the latest row is already a draft, Payload overwrites that draft and the published row survives.
 * A bulk update (no id) is left alone: the admin's bulk unpublish sends no flag.
 *
 * Notes:
 * - The copy gets `updatedAt` from `saveVersion` (now). The hook waits until that is later than the published row's
 *   `updatedAt`, so the copy sorts first and the overwrite cannot land on the published row.
 * - A collection with `versions.drafts.localizeStatus` is left alone: there the flag carries per-locale semantics. The
 *   lane refuses localized collections on a localized site anyway.
 * - The history must be unlimited (`versions.maxPerDoc: 0`): a capped history prunes after the insert and could drop an old
 *   published row. `wiringProblem` refuses a capped lane collection.
 *
 * Without this hook the guard fails open silently, so `wiringProblem` refuses a lane collection that lacks it.
 */
/** Hook argument for one collection; the hook is generic so a typed `CollectionConfig<'posts'>` accepts it. */
type HookArgs<TSlug extends CollectionSlug> = Parameters<CollectionBeforeOperationHook<TSlug>>[0]

export const keepPublishedVersion = async <TSlug extends CollectionSlug>({
  args,
  collection,
  operation,
  req,
}: HookArgs<TSlug>): Promise<HookArgs<TSlug>['args']> => {
  if (operation !== 'update') return args
  const { data, id, unpublishAllLocales } = args as { data?: { _status?: unknown }; id?: number | string; unpublishAllLocales?: unknown }
  if (!asked(unpublishAllLocales) || data?._status !== 'draft' || hasLocalizeStatusEnabled(collection)) return args
  if (id === undefined || id === null) return args
  // The same raw lookup Payload's `updateLatestVersion` makes (3.93, versions/updateLatestVersion.js), so the decision
  // reads the very row the unpublish would overwrite: no read hooks, no access, no trash filter.
  const { docs } = await req.payload.db.findVersions({
    collection: collection.slug as CollectionSlug,
    limit: 1,
    pagination: false,
    req,
    sort: '-updatedAt',
    where: { parent: { equals: id } },
  })
  const latest = (docs[0] as unknown as LatestRow | undefined)?.version
  if (latest?._status !== 'published') return args
  // `saveVersion` stamps the copy with `now`; make sure that is strictly later than the row it copies.
  const wait = Date.parse(String(latest.updatedAt)) - Date.now() + 1
  if (wait > 0) await sleep(wait)
  await saveVersion({
    collection,
    docWithLocales: { ...latest, _status: 'draft' } as never,
    draft: true,
    id,
    operation: 'update',
    payload: req.payload,
    req,
    returning: false,
  })
  return args
}

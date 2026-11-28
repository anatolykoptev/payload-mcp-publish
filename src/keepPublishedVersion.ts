import type { CollectionBeforeOperationHook, CollectionSlug } from 'payload'
import { hasLocalizeStatusEnabled } from 'payload/shared'

const asked = (flag: unknown): boolean => (typeof flag === 'string' ? flag === 'true' : Boolean(flag))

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
 * This hook makes the admin button take the same path, but only when the overwrite would hit a published row: the update
 * submits `_status: 'draft'` with the flag, and the latest version (the row Payload would rewrite: newest `updatedAt`) is
 * published. It then clears `unpublishAllLocales`, so the main row becomes a draft, a new draft version is inserted, and
 * the published row stays. Payload reads the flag again after `beforeOperation`, so the cleared value is the one it acts on.
 * Anything else passes through untouched: with a newer draft as the latest row, Payload overwrites that draft and the
 * published row survives, and the unpublish keeps Payload's submitted-fields validation, so an invalid pending draft
 * cannot block the owner's takedown. A flagged bulk update has no single document to look up, so it is cleared too.
 *
 * Trade-offs:
 * - When the flag is cleared, Payload also stops validating only the submitted fields: that unpublish validates the whole
 *   merged document, as a bulk unpublish does.
 * - A collection with `versions.drafts.localizeStatus` is left alone: there the flag carries per-locale semantics. The
 *   lane refuses localized collections on a localized site anyway.
 * - The history must be unlimited (`versions.maxPerDoc: 0`): the new draft row triggers pruning, which would drop an old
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
  if (id !== undefined && id !== null) {
    // The same raw lookup Payload's `updateLatestVersion` makes (3.93, versions/updateLatestVersion.js), so the decision
    // reads the very row the unpublish would overwrite: no read hooks, no access, no trash filter. Read-only.
    const { docs } = await req.payload.db.findVersions({
      collection: collection.slug as CollectionSlug,
      limit: 1,
      pagination: false,
      req,
      sort: '-updatedAt',
      where: { parent: { equals: id } },
    })
    if ((docs[0] as unknown as { version?: { _status?: string } } | undefined)?.version?._status !== 'published') return args
  }
  return { ...args, unpublishAllLocales: false }
}

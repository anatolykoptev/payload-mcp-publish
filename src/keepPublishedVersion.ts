import type { CollectionBeforeOperationHook } from 'payload'

const localizesStatus = (versions: unknown): boolean => {
  const drafts = (versions as { drafts?: unknown } | undefined)?.drafts
  return typeof drafts === 'object' && drafts !== null && Boolean((drafts as { localizeStatus?: unknown }).localizeStatus)
}

const asked = (flag: unknown): boolean => (typeof flag === 'string' ? flag === 'true' : Boolean(flag))

/**
 * `beforeOperation` for every collection the lane lists: an unpublish must not overwrite the published version row.
 *
 * The owner-unpublished guard (`standingOf`) reads "the owner took this down" from a published row in the version
 * history. The admin's single-document Unpublish button sends `unpublishAllLocales=true`, and with that flag Payload
 * (3.93, `saveVersion({ unpublish: true })`) rewrites the latest version row in place instead of adding one. A document
 * published once with no later draft loses its only published row, and the guard reads it as never published.
 *
 * Payload's other unpublish paths (bulk unpublish, scheduled unpublish) send no flag and insert a new draft version.
 * This hook makes the admin button take the same path: it clears `unpublishAllLocales` on an update, so the main row
 * becomes a draft, a new draft version is inserted, and the published row stays. Payload reads the flag again after
 * `beforeOperation`, so the cleared value is the one it acts on.
 *
 * Trade-offs:
 * - With the flag cleared, Payload also stops validating only the submitted fields: the unpublish validates the whole
 *   merged document, as a bulk unpublish does. A document that no longer validates cannot be unpublished from the admin
 *   until it is fixed.
 * - A collection with `versions.drafts.localizeStatus` is left alone: there the flag carries per-locale semantics. The
 *   lane refuses localized collections on a localized site anyway.
 *
 * Without this hook the guard fails open silently, so `wiringProblem` refuses a lane collection that lacks it.
 */
export const keepPublishedVersion: CollectionBeforeOperationHook = ({ args, collection, operation }) => {
  if (operation !== 'update') return args
  const flag = (args as { unpublishAllLocales?: unknown }).unpublishAllLocales
  if (!asked(flag) || localizesStatus(collection.versions)) return args
  return { ...args, unpublishAllLocales: false }
}

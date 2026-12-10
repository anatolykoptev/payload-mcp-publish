import type { CollectionSlug, GlobalSlug, Payload, PayloadRequest } from 'payload'
import { EVER_PUBLISHED, readMainRow } from './everPublished.js'
import { hasTakedown, normalizeTakedown, TAKEDOWN, type TakedownStamp } from './takedown.js'

/**
 * Has the owner taken a document down? A document whose main row is not published is
 * - `retired` when its main row carries the sticky `mcpEverPublished` flag (`recordEverPublished`, written in the same
 *   row write as the takedown), or, for a document whose flag was never backfilled, when a published version is in its
 *   history;
 * - `never` otherwise.
 *
 * The flag is the record. The version history is only the fallback for documents that predate it
 * (`backfillEverPublished` sets the flag for those once), and Payload can rewrite the published version row in place on
 * an admin unpublish, so consumers keep every version (`versions.maxPerDoc: 0`, refused otherwise) and run the backfill.
 * The lane also refuses every MCP update of a `retired` document, so an agent cannot push the evidence out by saving drafts.
 */
export type Standing = 'live' | 'never' | 'retired'

type Version = { published: boolean }

const judge = (versions: Version[]): Exclude<Standing, 'live'> => (versions.some((v) => v.published) ? 'retired' : 'never')

const SELECT = { parent: true, version: { _status: true } } as const

const toVersion = (v: unknown): Version & { parent: number | string } => {
  const row = v as { parent: number | string; version?: { _status?: string } }
  return { parent: row.parent, published: row.version?._status === 'published' }
}

/** The standing of one document. `live` when its main row is published (or it does not exist). */
export const standingOf = async (
  payload: Payload,
  collection: CollectionSlug,
  id: number | string,
  req?: PayloadRequest,
): Promise<Standing> => {
  const row = await readMainRow(payload, collection, id, req)
  if (!row || row._status === 'published') return 'live'
  if (row[EVER_PUBLISHED] === true) return 'retired'
  const { docs } = await payload.db.findVersions({
    collection,
    limit: 0,
    pagination: false,
    select: SELECT as never,
    where: { parent: { equals: id } },
    ...(req ? { req } : {}),
  })
  return judge(docs.map(toVersion))
}

/**
 * A global the owner took down: its main row is not published but a published version is in its history (a global has
 * no flag, so the history is the only record; the lane refuses a global with a capped history). Call it only for a
 * global whose main row is not published.
 */
export const globalRetired = async (payload: Payload, slug: string): Promise<boolean> => {
  const history = await payload.findGlobalVersions({
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    slug: slug as GlobalSlug,
    where: { 'version._status': { equals: 'published' } },
  })
  return history.docs.length > 0
}

/**
 * The last takedown stamp of a document whose main row is not published, or `null` when there is none.
 * The stamp carried on a live row means nothing while that row is published, so this reads it only for a down row.
 */
export const takedownOf = async (
  payload: Payload,
  collection: CollectionSlug,
  id: number | string,
  req?: PayloadRequest,
): Promise<TakedownStamp | null> => {
  const row = await readMainRow(payload, collection, id, req, { _status: true, [TAKEDOWN]: true })
  if (!row || row._status === 'published') return null
  const stamp = normalizeTakedown(row[TAKEDOWN])
  return hasTakedown(stamp) ? stamp : null
}

/**
 * Ids of the documents of a collection that the owner took down (`retired`, see `Standing`).
 * One raw query for the not-published rows (flag included) and one for the versions of those without the flag.
 */
export const ownerUnpublishedIds = async (payload: Payload, collection: CollectionSlug): Promise<(number | string)[]> => {
  // Same test as `standingOf`: a main row that is not published (a null status included), read raw.
  const { docs: notLive } = await payload.db.find({
    collection,
    limit: 0,
    pagination: false,
    select: { _status: true, [EVER_PUBLISHED]: true } as never,
    where: { _status: { not_equals: 'published' } },
  })
  if (!notLive.length) return []
  const flagged = (d: unknown) => (d as Record<string, unknown>)[EVER_PUBLISHED] === true
  const ids = notLive.filter(flagged).map((d) => d.id as number | string)
  const unflagged = notLive.filter((d) => !flagged(d)).map((d) => d.id)
  if (!unflagged.length) return ids
  // History fallback for documents whose flag was never backfilled: only the published versions, a `parent` each.
  const { docs } = await payload.db.findVersions({
    collection,
    limit: 0,
    pagination: false,
    select: { parent: true } as never,
    where: { and: [{ parent: { in: unflagged } }, { 'version._status': { equals: 'published' } }] },
  })
  return [...new Set([...ids, ...docs.map((v) => (v as unknown as { parent: number | string }).parent)])]
}

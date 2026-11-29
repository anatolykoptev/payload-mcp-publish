import type { CollectionSlug, Payload, PayloadRequest } from 'payload'

/** The column group that records the last takedown. One name, used by the field, the hook, the readers and the wiring check. */
export const TAKEDOWN = 'mcpTakedown'

/** The column the guard reads. One name, used by the field, the hook, the guard and the backfill. */
export const EVER_PUBLISHED = 'mcpEverPublished'

export type Row = { _status?: unknown; [EVER_PUBLISHED]?: unknown; [TAKEDOWN]?: unknown }

export const GUARD_SELECT = { _status: true, [EVER_PUBLISHED]: true } as const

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

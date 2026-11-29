import type { Field, FieldAccess, PayloadRequest } from 'payload'

/** The column group that records the last takedown. One name, used by the field, the hook, the readers and the wiring check. */
export const TAKEDOWN = 'mcpTakedown'

/** Who took a document down, and when. `null` in every child means no stamp. */
export type TakedownStamp = {
  at: null | string
  by: null | string
  userCollection: null | string
  userId: null | string
  via: null | string
}

const emptyStamp = (): TakedownStamp => ({ at: null, by: null, userCollection: null, userId: null, via: null })

const text = (value: unknown): null | string => (typeof value === 'string' && value ? value : null)

const idText = (value: unknown): null | string => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return text(value)
}

const dateText = (value: unknown): null | string => {
  if (value instanceof Date) return value.toISOString()
  return text(value)
}

/** The whole group with explicit nulls, whatever shape a client or an old row supplied. */
export const normalizeTakedown = (value: unknown): TakedownStamp => {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    at: dateText(row.at),
    by: text(row.by),
    userCollection: text(row.userCollection),
    userId: idText(row.userId),
    via: text(row.via),
  }
}

/** A stamp is present when a takedown write put its time in it. */
export const hasTakedown = (stamp: TakedownStamp): boolean => stamp.at !== null

/** The stamp for the write now being made, from the request that makes it. */
export const takedownFor = (req: PayloadRequest): TakedownStamp => {
  const user = req.user as { _strategy?: unknown; collection?: unknown; email?: unknown; id?: unknown; name?: unknown } | null | undefined
  const context = req.context as { publishPin?: unknown } | undefined
  const via =
    context?.publishPin !== undefined
      ? 'agent-publish'
      : user?._strategy === 'mcp-api-key'
        ? 'agent'
        : req.payloadAPI === 'REST' || req.payloadAPI === 'GraphQL'
          ? 'api'
          : user
            ? 'local'
            : 'system'
  return {
    at: new Date().toISOString(),
    by: text(user?.email) || text(user?.name),
    userCollection: text(user?.collection),
    userId: idText(user?.id),
    via,
  }
}

/** Create's stamp: no takedown yet, whatever was sent. */
export const noTakedown = emptyStamp

/**
 * The stamp's one read policy: users of the admin auth collection, never an MCP key. plugin-mcp's endpoint sets
 * `req.payloadAPI = 'MCP'` before it resolves the key's user and passes that same `req` to every tool's `payload.find`,
 * so the request marker is the reliable test; a site's `overrideAuth` may rename the user's `_strategy` (payload-totp
 * compat sets `'api-key'`), so any API-key strategy is refused too. Exported as one named function so the wiring check
 * can verify that a collection uses this exact policy, not merely some read callback.
 */
export const canReadTakedown: FieldAccess = ({ req }) => {
  if (!req.user || req.user.collection !== req.payload.config.admin.user) return false
  // `'MCP'` joins `payloadAPI`'s type only through plugin-mcp's module augmentation, which this package's build does not
  // import; compare as a string so the build type-checks without it.
  if ((req.payloadAPI as string) === 'MCP') return false
  const strategy = (req.user as { _strategy?: unknown })._strategy
  return strategy !== 'mcp-api-key' && strategy !== 'api-key'
}

/**
 * The hidden `mcpTakedown` group for every lane collection. Its children are written only by `recordEverPublished`.
 * Published documents are publicly readable, so the group's read access is limited to users of the admin auth collection
 * and excludes MCP reads and API-key users; there is deliberately no field-level create or update access to narrow the hook's write.
 * It is a function so each collection gets its own object.
 */
export const takedownField = (): Field => ({
  name: TAKEDOWN,
  type: 'group',
  access: { read: canReadTakedown },
  admin: { hidden: true },
  fields: [
    { name: 'by', type: 'text' },
    { name: 'userCollection', type: 'text' },
    { name: 'userId', type: 'text' },
    { name: 'via', type: 'text' },
    { name: 'at', type: 'date' },
  ],
})

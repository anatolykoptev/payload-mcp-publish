import type { CollectionSlug, Field, FieldAccess, FieldHook, PayloadRequest } from 'payload'
import { readMainRow, TAKEDOWN } from './mainRow.js'

export { TAKEDOWN }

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
 * The admin display reads the stamp from the main row, never from the row Payload handed over. The admin edit view of a
 * drafts collection is fed by the latest version row, and a draft save over a live document puts a fresh stamp into that
 * row (the collection `beforeChange` hook gets no draft flag, and the main-row write is skipped for a draft), so the
 * version row's stamp can be false. The main row's stamp is the one `takedownOf` reads.
 *
 * The read policy is checked here, before the query: Payload runs a field's `afterRead` hooks before its `access.read`,
 * so without this gate every anonymous and MCP read would pay a main-row query for a value that access then deletes.
 * A list read (`findMany`) is left alone for the same reason: the admin edit view is a single-document read.
 *
 * A single read that carries no document id gets an empty stamp, and so does a single version read
 * (`findVersionByID`, the admin's version view): Payload hands the field hooks only `result.version`, which has no id,
 * and a version snapshot's own stamp can be the false draft-save stamp of #28, so the version view shows none (the
 * hook deliberately does not resolve `parent`). A `findVersions` list is a `findMany` read and returns each version
 * row's stored snapshot stamp unchanged: for an admin that can be the false one, which this display does not fix.
 */
const readFromMainRow: FieldHook = async ({ collection, data, findMany, req, value }) => {
  if (findMany || !collection) return value
  if (!(await canReadTakedown({ id: data?.id, data, doc: data, req } as never))) return value
  const id = data?.id as number | string | undefined
  if (id === undefined || id === null) return normalizeTakedown(null)
  const row = await readMainRow(req.payload, collection.slug as CollectionSlug, id, req, { [TAKEDOWN]: true })
  return normalizeTakedown(row?.[TAKEDOWN])
}

/**
 * The `mcpTakedown` group for every lane collection, shown read-only in the admin sidebar as "Last takedown" once a stamp
 * exists (`via` codes: `agent-publish`, `agent`, `api`, `local`, `system`). Its children are written only by
 * `recordEverPublished`. Published documents are publicly readable, so the group's read access is limited to users of the
 * admin auth collection and excludes MCP reads and API-key users; there is deliberately no field-level create or update
 * access to narrow the hook's write. The admin form submits the read-only group back on save; the write hook ignores it.
 * It is a function so each collection gets its own object.
 */
export const takedownField = (): Field => ({
  name: TAKEDOWN,
  type: 'group',
  access: { read: canReadTakedown },
  admin: {
    condition: (data) => Boolean((data as Record<string, { at?: unknown } | undefined> | undefined)?.[TAKEDOWN]?.at),
    description: 'Via: agent-publish (the publish tool), agent (an MCP key), api (REST or GraphQL), local (server code), system.',
    position: 'sidebar',
    readOnly: true,
  },
  hooks: { afterRead: [readFromMainRow] },
  label: 'Last takedown',
  fields: [
    { name: 'by', type: 'text', label: 'By', admin: { readOnly: true } },
    { name: 'userCollection', type: 'text', admin: { hidden: true } },
    { name: 'userId', type: 'text', admin: { hidden: true } },
    { name: 'via', type: 'text', label: 'Via', admin: { readOnly: true } },
    {
      name: 'at',
      type: 'date',
      label: 'At',
      admin: { date: { displayFormat: 'MMM d, yyyy HH:mm', pickerAppearance: 'dayAndTime' }, readOnly: true },
    },
  ],
})

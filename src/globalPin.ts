import type { GlobalBeforeChangeHook } from 'payload'
import { APIError } from 'payload'

/**
 * `beforeChange` for every global the lane lists: the global's `publishPin`.
 *
 * 1. `publishDraft` passes the `updatedAt` of the draft the owner approved as `context.publishPin`; a save that lands
 *    between the tool's check and the write is refused and nothing goes live. Without a pin it does nothing.
 * 2. An MCP request never publishes: a write whose data says `_status: 'published'` is refused. `publishDraft` is the
 *    only way, and it runs without the MCP request.
 *
 * A global has no `mcpEverPublished` flag, so there is no owner-unpublished guard for it (see `publishDraft`).
 */
export const publishPinGlobal: GlobalBeforeChangeHook = ({ context, data, originalDoc, req }) => {
  const pin = (context as { publishPin?: number }).publishPin
  if (pin !== undefined) {
    if (!originalDoc || Date.parse(String(originalDoc.updatedAt)) !== pin) {
      throw new APIError('The draft changed while it was being published; nothing was published. Review it again.', 409, undefined, true)
    }
    return data
  }
  if ((req.payloadAPI as string) !== 'MCP') return data
  if ((data as { _status?: unknown } | undefined)?._status === 'published') {
    throw new APIError('An MCP write cannot publish. Save a draft, then use `publishDraft`.', 400, undefined, true)
  }
  return data
}

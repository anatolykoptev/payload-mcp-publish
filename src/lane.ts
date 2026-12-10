import type { CollectionConfig, Field, PayloadRequest } from 'payload'
import type { z } from 'zod'
import { everPublishedField, recordEverPublished } from './everPublished.js'
import { publishPinGlobal } from './globalPin.js'
import { publishPin } from './pin.js'
import { scheduleLock, scheduleLockGlobal } from './schedule.js'
import { takedownField } from './takedown.js'
import {
  makePublishDraft,
  makeScheduleDraft,
  type PublishToolOptions,
  publishDraftDescription,
  publishDraftParameters,
  scheduleDraftDescription,
  scheduleDraftParameters,
} from './tool.js'

const RESERVED = new Set(['collection', 'digest', 'dryRun', 'global', 'id', 'publishAt'])

export type PublishLaneOptions = PublishToolOptions

/** A custom tool in the shape `@payloadcms/plugin-mcp` 3 takes under `mcp.tools`. */
export type PublishDraftTool = {
  description: string
  handler: (args: Record<string, unknown>, req: PayloadRequest) => Promise<{ content: { text: string; type: 'text' }[] }>
  name: 'publishDraft'
  parameters: z.ZodRawShape
}

/** The `scheduleDraft` tool, same shape. */
export type ScheduleDraftTool = Omit<PublishDraftTool, 'name'> & { name: 'scheduleDraft' }

export type PublishLane = {
  /** Add this to `mcp.tools`. */
  tool: PublishDraftTool
  /** Add this to `mcp.tools` to let a key schedule a reviewed draft (`scheduleDraft`); needs `versions.drafts.schedulePublish` and a `scheduleLock` on the target. */
  scheduleTool: ScheduleDraftTool
  /** Add this to `hooks.beforeChange` of every listed global. */
  publishPinGlobal: typeof publishPinGlobal
  /** Add this to `hooks.beforeChange` of every collection that can be scheduled: refuses MCP writes while a publish is queued. */
  scheduleLock: typeof scheduleLock
  /** The same lock for a global: `scheduleLockGlobal('slug')` in its `hooks.beforeChange`. */
  scheduleLockGlobal: typeof scheduleLockGlobal
  /** Add this to `hooks.beforeChange` of every listed collection. */
  publishPin: typeof publishPin
  /** Add this to `hooks.beforeChange` of every listed collection: records in the takedown's own row write that a document was published. */
  recordEverPublished: typeof recordEverPublished
  /** Call it in the `fields` of every listed collection: the hidden `mcpEverPublished` checkbox the hook writes. */
  everPublishedField: typeof everPublishedField
  /** Call it in the `fields` of every listed collection: the hidden, admin-only `mcpTakedown` group the hook writes. */
  takedownField: typeof takedownField
  /**
   * `overrideAuth` for `mcpPlugin`: stashes the key's resolved permissions on `req.context.mcpAccess`,
   * where the tool reads the key's own update boxes. Pass your own `overrideAuth` as `inner` to keep it.
   */
  overrideAuth: <R extends object>(
    inner?: (req: PayloadRequest, getDefault: (overrideApiKey?: null | string) => Promise<R>) => R | Promise<R>,
  ) => (req: PayloadRequest, getDefault: (overrideApiKey?: null | string) => Promise<R>) => Promise<R>
  /**
   * For `overrideApiKeyCollection`: the checkboxes of these custom tools start unticked (the plugin
   * registers them ticked). `publishDraft` is always included; pass the names of your other tools
   * that must be granted per key (`ogCard`, `uploadMedia`, ...).
   */
  offByDefault: (collection: CollectionConfig, more?: Iterable<string>) => CollectionConfig
}

/** The custom tool checkboxes a key must be granted: the plugin registers them default-on. */
export const offByDefault = (collection: CollectionConfig, names: ReadonlySet<string>): CollectionConfig => {
  const visit = (fields: Field[]): Field[] =>
    fields.map((field) => {
      if ('name' in field && field.name === 'payload-mcp-tool' && 'fields' in field) {
        return {
          ...field,
          fields: visit(field.fields).map((inner) =>
            'name' in inner && names.has(inner.name as string) && inner.type === 'checkbox' ? { ...inner, defaultValue: false } : inner,
          ),
        } as Field
      }
      return 'fields' in field && field.fields ? ({ ...field, fields: visit(field.fields) } as Field) : field
    })
  return { ...collection, fields: visit(collection.fields) }
}

/**
 * The publish lane for `@payloadcms/plugin-mcp` 3: an agent writes drafts over MCP, and one reviewed
 * draft at a time goes live through `publishDraft` after the owner has seen its diff. See README.md.
 */
export function mcpPublishLane(options: PublishLaneOptions): PublishLane {
  if (!options.collections.length) throw new Error('mcpPublishLane: `collections` must list at least one collection.')
  const collections = [...new Set(options.collections)]
  const globals = [...new Set(options.globals ?? [])]
  const taken = Object.keys(options.gate?.parameters ?? {}).filter((k) => RESERVED.has(k))
  if (taken.length) throw new Error(`mcpPublishLane: gate parameters may not reuse the tool's own names (${taken.join(', ')}).`)
  const o = { ...options, collections, globals }
  return {
    everPublishedField,
    offByDefault: (collection, more = []) => offByDefault(collection, new Set(['publishDraft', 'scheduleDraft', ...more])),
    overrideAuth: (inner) => async (req, getDefault) => {
      // What the plugin uses is what this returns, so that is what the tool must read: a site's own override may narrow it.
      const resolved = await (inner ? inner(req, getDefault) : getDefault())
      req.context = req.context ?? {}
      req.context.mcpAccess = resolved
      return resolved
    },
    publishPin,
    publishPinGlobal,
    recordEverPublished,
    scheduleLock,
    scheduleLockGlobal,
    scheduleTool: {
      description: scheduleDraftDescription,
      handler: makeScheduleDraft(o),
      name: 'scheduleDraft',
      parameters: scheduleDraftParameters(o),
    },
    takedownField,
    tool: {
      description: publishDraftDescription,
      handler: makePublishDraft(o),
      name: 'publishDraft',
      parameters: publishDraftParameters(o),
    },
  }
}

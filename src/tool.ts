import type { CollectionSlug, GlobalSlug, PayloadRequest } from 'payload'
import { APIError, NotFound } from 'payload'
import { z } from 'zod'
import { camel } from './camel.js'
import { contentDigest, diffSummary, isEmptyValue, mismatches } from './diff.js'
import { globalRetired, standingOf, takedownOf } from './ownerUnpublished.js'
import { findPendingSchedule, hasScheduleLock, SCHEDULE_TASK, type ScheduleTarget } from './schedule.js'
import { globalWiringProblem, wiringProblem } from './wiring.js'

type Doc = Record<string, unknown>

/** What a publish gate sees. */
export type GateContext = {
  /** The collection slug, or the global's slug when `isGlobal`. */
  collection: string
  /** The latest draft, exactly as it will go live. */
  draft: Doc
  /** The tool's arguments, including those the gate declared in `parameters`. */
  args: Record<string, unknown>
  /** True when the document is a global. `draft.id` is absent for a global. */
  isGlobal: boolean
  /** The live version, when there is one. */
  live: Doc | undefined
  req: PayloadRequest
}

/** What a gate answers: a refusal message, fields to add to the publishing write, or `undefined` to pass. */
export type GateVerdict = string | { data?: Record<string, unknown> } | undefined

/**
 * A site's own rule on top of the lane (a "verification basis" the owner must state, a required field,
 * a freshness check). `check` runs on the dry run and again on the publish (and on `scheduleDraft`, which publishes
 * later). Return a string to refuse with that message, `{ data }` to merge fields into the publishing write, or nothing to pass.
 */
export type PublishGate = {
  check: (ctx: GateContext) => GateVerdict | Promise<GateVerdict>
  /** Extra tool arguments the gate reads from `ctx.args`, as zod values. */
  parameters?: z.ZodRawShape
}

export type PublishToolOptions = {
  collections: readonly string[]
  /** Globals that may be published and scheduled too. Each needs `lane.publishPinGlobal` and `versions.max: 0`. */
  globals?: readonly string[]
  gate?: PublishGate
  /** The public URL of a published document, for the tool's answer (for a global, the first argument is its slug). Without it the answer carries no link. */
  urlFor?: (collection: string, doc: Doc) => string | undefined
}

const refuse = (message: string): never => {
  throw new APIError(message, 400, undefined, true)
}

type Text = { content: { text: string; type: 'text' }[] }
const textOf = (lines: string[]): Text => ({ content: [{ text: lines.join('\n'), type: 'text' as const }] })

/** The longest a schedule may run ahead, and the least: a job queued for "now" is just a publish. */
const MAX_AHEAD_MS = 366 * 24 * 3600_000
const MIN_AHEAD_MS = 60_000

type Prepared = {
  /** The collection's or global's slug. */
  slug: string
  target: ScheduleTarget
  name: string
  latest: Doc
  live: Doc | undefined
  gateData: Doc
  /** The digest of what the owner is shown; `bind` adds what only this call carries (the schedule time). */
  digestOf: (bind?: Doc) => string
  /** Writes `data` as the latest draft of the target, as the key's user (the gate's additions, before a schedule). Returns the saved draft's `updatedAt` (ms). */
  saveDraft: (data: Doc) => Promise<number>
  /** Publishes the latest draft now, pinned to the draft that was reviewed. */
  publishNow: (data: Doc) => Promise<Doc>
}

/**
 * Everything `publishDraft` and `scheduleDraft` check before they do anything, the same checks in one place so a
 * schedule can never be weaker than a publish: who, which target, the key's own `update` box, a pending draft, the
 * owner-unpublished guard, the site's gate and what it may add.
 */
const prepare = async (o: PublishToolOptions, args: Record<string, unknown>, req: PayloadRequest): Promise<Prepared> => {
  const { payload, user } = req
  if (!user) return refuse('Not authenticated.')

  const collection = typeof args.collection === 'string' ? args.collection : undefined
  const global = typeof args.global === 'string' ? args.global : undefined
  if (Boolean(collection) === Boolean(global)) return refuse('Name exactly one of `collection` or `global`.')
  const slug = (collection ?? global) as string
  const isGlobal = global !== undefined

  if (isGlobal ? !o.globals?.includes(slug) : !o.collections.includes(slug)) {
    const allowed = isGlobal ? (o.globals ?? []) : o.collections
    return refuse(`\`${slug}\` cannot be published from here. Allowed: ${allowed.join(', ') || 'none'}.`)
  }
  const unwired = isGlobal ? globalWiringProblem(payload, slug) : wiringProblem(payload, slug)
  if (unwired) return refuse(unwired)
  // The key must be allowed to edit this collection or global, not only to publish.
  const access = (req.context as { mcpAccess?: Record<string, { update?: boolean } | undefined> } | undefined)?.mcpAccess
  if (access?.[camel(slug)]?.update !== true) {
    return refuse(`This key cannot update ${slug}, so it cannot publish ${slug}.`)
  }

  const dryRun = args.dryRun === true
  if (!dryRun && !(typeof args.digest === 'string' && args.digest)) {
    return refuse('Run it with `dryRun: true` first, show the owner what it returns, then pass its `digest`.')
  }
  const id = args.id as number | string | undefined
  if (!isGlobal && (id === undefined || id === '')) return refuse('`id` is required for a collection.')
  // As the key's user, with the collection's own access rules, like the plugin's own tools. Only a
  // missing document is "not found"; any other failure (access, database) is reported as it is.
  const as = { depth: 0, overrideAccess: false, user } as const
  const read = async (draft: boolean): Promise<Doc | null> => {
    try {
      return (isGlobal
        ? await payload.findGlobal({ slug: slug as GlobalSlug, draft, ...as })
        : await payload.findByID({ collection: slug as CollectionSlug, draft, id: id as number | string, ...as })) as unknown as Doc
    } catch (error) {
      if (error instanceof NotFound) return null
      throw error
    }
  }
  const latest = await read(true)
  if (!latest) return refuse(`${slug} #${String(id)} not found.`)
  // An unsaved global reads back as an empty document, not as NotFound: there is no draft to review.
  if (isGlobal && latest.updatedAt === undefined) return refuse(`global ${slug} has no saved draft yet.`)
  // The one pin every write of this call carries: the `updatedAt` of the draft that was read and digested.
  const pinned = { publishPin: Date.parse(String(latest.updatedAt)) }
  const name = isGlobal ? `global ${slug}` : `${slug}/${String(latest.slug ?? id)}`

  if (latest._status === 'published') return refuse(`${name} has no pending draft: the live version is the latest.`)

  // Only a draft on top of a live version, or a document never published, may go live. A live row that is a
  // draft with a published version in its history is one the owner took down (for a collection, the sticky flag
  // says so too; a global has no flag, so a published version in its history is the only record).
  const liveRow = await read(false)
  const live = liveRow?._status === 'published' ? liveRow : undefined
  if (!live) {
    if (isGlobal) {
      if (await globalRetired(payload, slug)) return refuse(`${name} was unpublished by the owner; republish it in the admin.`)
    } else {
      const standing = await standingOf(payload, slug as CollectionSlug, id as number | string)
      if (standing === 'retired') {
        const stamp = await takedownOf(payload, slug as CollectionSlug, id as number | string)
        const day = stamp?.at?.match(/^(\d{4}-\d{2}-\d{2})T/)?.[1]
        const when = day ? ` on ${day}` : ''
        return refuse(`${name} was unpublished by the owner${when}; republish in the admin.`)
      }
    }
  }

  const verdict = await o.gate?.check({ args, collection: slug, draft: latest, isGlobal, live, req })
  if (typeof verdict === 'string') return refuse(verdict)
  const gateData = verdict && typeof verdict === 'object' ? (verdict.data ?? {}) : {}
  // What the gate adds is part of what the owner approves: it may fill an empty field, never overwrite reviewed content.
  for (const key of Object.keys(gateData)) {
    if (key === '_status' || key in { createdAt: 1, id: 1, updatedAt: 1 } || !isEmptyValue(latest[key])) {
      return refuse(`The publish gate may not set \`${key}\`: the draft already carries it, or it is a system field.`)
    }
  }

  const bindId = isGlobal ? slug : (id as number | string)
  const bindCollection = isGlobal ? `global:${slug}` : slug
  // The id as the database stores it, not as the caller spelled it ("01" reads the same document as 1): the
  // schedule lock compares against this.
  const target: ScheduleTarget = isGlobal ? { global: slug } : { id: (latest.id ?? id) as number | string, slug }
  return {
    digestOf: (bind) =>
      contentDigest(latest, live, {
        collection: bindCollection,
        gate: bind ? { ...gateData, __schedule: bind } : gateData,
        id: bindId,
      }),
    gateData,
    latest,
    live,
    name,
    publishNow: async (data) =>
      // Local API without `req`: the MCP request would make a site's draft-only hook save this as a draft
      // again. Payload merges this onto the latest draft, so what goes live is exactly what was reviewed,
      // and the pin re-checks inside the update that the draft it builds on is the one digested.
      (isGlobal
        ? await payload.updateGlobal({
            context: pinned,
            data: data as never,
            draft: false,
            slug: slug as GlobalSlug,
            ...as,
          })
        : await payload.update({
            collection: slug as CollectionSlug,
            context: pinned,
            data: data as never,
            draft: false,
            id: id as number | string,
            ...as,
          })) as unknown as Doc,
    saveDraft: async (data) => {
      // Pinned like `publishNow`: the save is refused (409) when the draft it would build on is not the one that was read,
      // so an autosave landing in between is never merged in and bound as approved.
      const context = pinned
      const saved = (isGlobal
        ? await payload.updateGlobal({ context, data: data as never, draft: true, slug: slug as GlobalSlug, ...as })
        : await payload.update({
            collection: slug as CollectionSlug,
            context,
            data: data as never,
            draft: true,
            id: id as number | string,
            ...as,
          })) as unknown as Doc
      return Date.parse(String(saved.updatedAt))
    },
    slug,
    target,
  }
}

/**
 * The publish call of the lane. Two steps, so the owner's approval sees the content:
 * 1. `dryRun: true` changes nothing and returns every field that would change against the live
 *    version, in full, and a `digest` of the whole draft;
 * 2. the publish call passes that `digest`. The server recomputes it from the latest draft and refuses
 *    on any difference, and the update itself re-checks the draft it builds on (`publishPin`, inside the
 *    transaction), so a save between the check and the write loses.
 */
export const makePublishDraft = (o: PublishToolOptions) => async (args: Record<string, unknown>, req: PayloadRequest) => {
  const dryRun = args.dryRun === true
  const digest = typeof args.digest === 'string' ? args.digest : ''
  const p = await prepare(o, args, req)
  const current = p.digestOf()
  if (dryRun) {
    return textOf([
      `DRY RUN, nothing published: ${p.name}${p.target && 'id' in p.target ? ` (#${String(p.target.id)})` : ''}.`,
      `Digest: ${current}`,
      ...(p.target && 'global' in p.target && !p.live
        ? ['This global is NOT live now (never published): publishing it makes its page public.']
        : []),
      p.live
        ? 'Changes against the live version (every changed field, in full):'
        : 'Never published (or its published history was pruned): the whole document is shown:',
      ...diffSummary(p.live, p.latest),
      ...(Object.keys(p.gateData).length ? ['The publish will also set (in full):', ...diffSummary(undefined, p.gateData)] : []),
      'Show the owner this, then call again with `digest`.',
    ])
  }
  if (digest !== current) {
    return refuse(`${p.name} changed since the dry run (or the digest is wrong). Run \`dryRun\` again and show the owner.`)
  }

  const lines = diffSummary(p.live, p.latest)
  const after = await p.publishNow({ ...p.gateData, _status: 'published' })

  const drift = mismatches(p.latest, after, new Set(Object.keys(p.gateData)))
  const url = o.urlFor?.(p.slug, after)
  return textOf([
    `Published ${p.name}${'id' in p.target ? ` (#${String(p.target.id)})` : ''}.`,
    ...(url ? [`Live: ${url}`] : []),
    'Changed from the live version:',
    ...lines,
    ...(drift.length ? [`WARNING: live differs from the reviewed draft in: ${drift.join(', ')}`] : []),
  ])
}

/**
 * The schedule call of the lane: the same two steps and the same checks as `publishDraft`, but the publish happens later,
 * by Payload's `schedulePublish` job. The digest binds the schedule time too, so the owner approves "this draft, at this
 * moment". The site must lock MCP writes to a scheduled document (`lane.scheduleLock` / `scheduleLockGlobal`): the job
 * publishes the latest draft when it fires.
 */
export const makeScheduleDraft = (o: PublishToolOptions) => async (args: Record<string, unknown>, req: PayloadRequest) => {
  const dryRun = args.dryRun === true
  const digest = typeof args.digest === 'string' ? args.digest : ''
  if (!req.user) return refuse('Not authenticated.')

  // An offset is required: without one Date.parse reads the server's timezone, not the owner's.
  const publishAt =
    typeof args.publishAt === 'string' && /(Z|[+-]\d{2}:?\d{2})$/i.test(args.publishAt.trim()) ? Date.parse(args.publishAt) : Number.NaN
  if (Number.isNaN(publishAt)) return refuse('`publishAt` must be an ISO 8601 date-time with an offset, e.g. 2026-12-11T09:00:00-08:00.')
  const ahead = publishAt - Date.now()
  if (ahead < MIN_AHEAD_MS) return refuse('`publishAt` must be at least a minute in the future; to publish now use `publishDraft`.')
  if (ahead > MAX_AHEAD_MS) return refuse('`publishAt` is more than a year ahead.')
  const when = new Date(publishAt).toISOString()

  const { payload, user } = req
  const p = await prepare(o, args, req)

  const config =
    'global' in p.target ? payload.config.globals?.find((g) => g.slug === p.slug) : payload.collections[p.slug as CollectionSlug]?.config
  const drafts = config?.versions && typeof config.versions === 'object' ? config.versions.drafts : undefined
  if (
    !(drafts && typeof drafts === 'object' && drafts.schedulePublish) ||
    !payload.config.jobs?.tasks?.some((t) => t.slug === SCHEDULE_TASK)
  ) {
    return refuse(
      `${p.name} cannot be scheduled: its \`versions.drafts.schedulePublish\` is off. Publish it now or schedule it in the admin.`,
    )
  }
  // The promise "locked against MCP edits" is only true when the target carries the lock.
  const hooks = (config?.hooks as { beforeChange?: readonly unknown[] } | undefined)?.beforeChange
  if (!hasScheduleLock(hooks, 'global' in p.target ? p.slug : undefined)) {
    return refuse(
      `${p.name} cannot be scheduled: its beforeChange hooks do not include \`${'global' in p.target ? `lane.scheduleLockGlobal('${p.slug}')` : 'lane.scheduleLock'}\`, so an agent could change the draft after the owner approved it.`,
    )
  }
  // The job publishes later on this user's behalf: refuse now if the collection's own update access says no, rather
  // than lock the draft for a job that fails at fire time. A returned `where` is applied to this document.
  const updateAccess = (config?.access as { update?: (args: unknown) => unknown } | undefined)?.update
  if (updateAccess) {
    const allowed = await updateAccess({ ...('id' in p.target ? { id: p.target.id } : {}), req })
    let denied = allowed === false
    if (allowed && typeof allowed === 'object' && 'id' in p.target) {
      const { totalDocs } = await payload.count({
        collection: p.slug as CollectionSlug,
        overrideAccess: true,
        where: { and: [{ id: { equals: p.target.id } }, allowed as never] },
      })
      denied = totalDocs === 0
    }
    if (denied) return refuse(`This key's user may not update ${p.name}, so it cannot schedule its publish.`)
  }
  const pending = await findPendingSchedule(payload, p.target, req)
  if (pending) {
    return refuse(
      `${p.name} already has a publish scheduled${pending.publishAt ? ` for ${pending.publishAt}` : ''}. Cancel it in the admin first.`,
    )
  }

  const current = p.digestOf({ action: 'schedule', publishAt: when })
  if (dryRun) {
    return textOf([
      `DRY RUN, nothing scheduled: ${p.name}${'id' in p.target ? ` (#${String(p.target.id)})` : ''} would go live at ${when} (UTC).`,
      `Digest: ${current}`,
      p.live
        ? 'Changes against the live version (every changed field, in full):'
        : 'Never published (or its published history was pruned): the whole document is shown:',
      ...diffSummary(p.live, p.latest),
      ...(Object.keys(p.gateData).length ? ['The schedule will also set (in full):', ...diffSummary(undefined, p.gateData)] : []),
      'The draft is locked against MCP edits while the schedule is pending; cancel it in the admin to change it.',
      'Show the owner this and the time, then call again with `digest`.',
    ])
  }
  if (digest !== current) {
    return refuse(`${p.name} changed since the dry run, or the time or the digest is wrong. Run \`dryRun\` again and show the owner.`)
  }

  const userCollection = (user as { collection?: string }).collection
  if (!userCollection) return refuse("The key's user has no auth collection, so the job cannot name who scheduled it.")
  // What the gate adds (the owner-stated basis) is saved to the draft first: the job publishes the draft as it stands, and the
  // site's queue-time check reads the basis from it.
  // The pin names the version the owner approved: the one the digest hashed, or, when the gate's additions were saved on top
  // of it, that saved draft (the digest covers them), since saving gives the draft a new `updatedAt`.
  const pin = Object.keys(p.gateData).length ? await p.saveDraft(p.gateData) : Date.parse(String(p.latest.updatedAt))
  await payload.jobs.queue({
    input: {
      ...('global' in p.target ? { global: p.slug } : { doc: { relationTo: p.slug, value: String(p.target.id) } }),
      pin, // a site's schedule guard refuses the job when this is not the latest version's `updatedAt`; it strips it before storing
      mcp: true, // lets the job's own write refuse to put back a page the owner takes down meanwhile (`assertNotRetired`)
      type: 'publish',
      user: { relationTo: userCollection, value: user.id },
    } as never,
    task: SCHEDULE_TASK as never,
    waitUntil: new Date(publishAt),
  })
  return textOf([
    `Scheduled ${p.name}${'id' in p.target ? ` (#${String(p.target.id)})` : ''} to publish at ${when} (UTC).`,
    'Changes against the live version:',
    ...diffSummary(p.live, p.latest),
    "The draft is locked against MCP edits until then. To cancel or move it, use the document's Schedule drawer in the admin.",
  ])
}

export const publishDraftDescription =
  'Publish ONE reviewed draft: the latest draft of one document or global, exactly as it stands. Two steps. ' +
  '1) Call with `dryRun: true`: nothing changes; it returns every field that would change, in full, and a `digest`. SHOW THAT DIFF TO THE OWNER and wait for their yes. ' +
  '2) Call again without `dryRun`, passing that `digest` and exactly the same other arguments (any gate arguments such as `verification` go on BOTH calls: the digest covers them); the owner approves this call. It is refused when the draft or those arguments changed since the dry run, ' +
  'when there is no pending draft, when the owner unpublished the document, and when the key cannot update that collection. ' +
  "The digest is not the owner's consent: it only proves the draft is the one that was shown. Returns what changed and, when the site gives one, the live URL."

export const scheduleDraftDescription =
  'Schedule ONE reviewed draft to go live later: the latest draft of one document or global, exactly as it stands at `publishAt`. Same two steps and same checks as `publishDraft`. ' +
  '1) Call with `dryRun: true` and `publishAt`: nothing changes; it returns every field that would change, in full, and a `digest` that covers the time. SHOW THE DIFF AND THE TIME TO THE OWNER and wait for their yes. ' +
  '2) Call again without `dryRun`, with that `digest` and exactly the same other arguments (`publishAt`, any gate arguments); the owner approves this call. ' +
  'While the schedule is pending the document cannot be edited over MCP (cancel it in the admin first). Refused when the draft changed, a schedule is already pending, or the site gate says no.'

export const publishDraftParameters = (o: PublishToolOptions): z.ZodRawShape => {
  const [first, ...rest] = o.collections
  const [firstGlobal, ...restGlobals] = o.globals ?? []
  return {
    collection: z
      .enum([first as string, ...rest])
      .optional()
      .describe('The collection of the document. Give this or `global`.'),
    digest: z.string().optional().describe('From the dry run the owner saw. Required unless `dryRun`.'),
    dryRun: z.boolean().optional().describe('True: change nothing, return the diff and the digest.'),
    ...(firstGlobal
      ? {
          global: z
            .enum([firstGlobal, ...restGlobals])
            .optional()
            .describe('The slug of a global. Give this or `collection`.'),
        }
      : {}),
    id: z
      .union([z.number().int(), z.string().min(1)])
      .optional()
      .describe('The document id. Required with `collection`.'),
    ...o.gate?.parameters,
  }
}

export const scheduleDraftParameters = (o: PublishToolOptions): z.ZodRawShape => ({
  ...publishDraftParameters(o),
  publishAt: z
    .string()
    .describe('When it goes live: ISO 8601 with an offset, e.g. 2026-12-11T09:00:00-08:00. At least a minute ahead, at most a year.'),
})

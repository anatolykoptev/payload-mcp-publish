import type { CollectionSlug, Field, Payload } from 'payload'
import { EVER_PUBLISHED, recordEverPublished } from './everPublished.js'
import { publishPinGlobal } from './globalPin.js'
import { publishPin } from './pin.js'
import { canReadTakedown, TAKEDOWN } from './takedown.js'

const localized = (fields: Field[] | undefined): boolean =>
  (fields ?? []).some((f) => {
    const any = f as unknown as {
      blocks?: { fields: Field[] }[]
      fields?: Field[]
      localized?: boolean
      tabs?: { fields: Field[]; localized?: boolean }[]
    }
    return (
      any.localized === true ||
      localized(any.fields) ||
      (any.blocks ?? []).some((b) => localized(b.fields)) ||
      (any.tabs ?? []).some((t) => t.localized === true || localized(t.fields))
    )
  })

/**
 * Why the lane cannot safely publish this collection, or `undefined`. Checked on every call, because a lane that is
 * only half wired fails open: without the hook nothing pins the reviewed draft, without drafts there is no draft, and
 * with localized fields the diff and the digest would cover one locale of several.
 */
export const wiringProblem = (payload: Payload, collection: string): string | undefined => {
  const config = payload.collections[collection as CollectionSlug]?.config
  if (!config) return `\`${collection}\` is not a collection of this site.`
  if (!config.versions?.drafts) return `${collection} has no drafts (\`versions.drafts\`), so there is nothing to publish.`
  const before = (config.hooks?.beforeChange ?? []) as unknown[]
  if (!before.includes(publishPin)) {
    return `${collection} is not wired: add \`lane.publishPin\` to its \`hooks.beforeChange\`. Nothing would pin the reviewed draft.`
  }
  if (!before.includes(recordEverPublished)) {
    return `${collection} is not wired: add \`lane.recordEverPublished\` to its \`hooks.beforeChange\`. Without it nothing records that the owner took a document down.`
  }
  if (before[before.length - 1] !== recordEverPublished) {
    return `${collection} is not wired: \`lane.recordEverPublished\` must be the last of its \`hooks.beforeChange\`. A later hook that rebuilds \`data\` would drop the flag.`
  }
  const flag = (config.fields as unknown as { access?: Record<string, unknown>; name?: string; type?: string }[]).find(
    (f) => f.name === EVER_PUBLISHED,
  )
  if (flag?.type !== 'checkbox') {
    return `${collection} is not wired: add \`lane.everPublishedField()\` to its \`fields\` (a checkbox named \`${EVER_PUBLISHED}\`) and run \`backfillEverPublished\` in the migration that adds the column.`
  }
  if (flag.access && Object.keys(flag.access).length) {
    return `${collection}: the \`${EVER_PUBLISHED}\` field has field-level access; remove it, or Payload drops the flag for some writers and the takedown goes unrecorded.`
  }
  const stamp = (config.fields as unknown as { access?: Record<string, unknown>; name?: string; type?: string }[]).find(
    (f) => f.name === TAKEDOWN,
  )
  if (stamp?.type !== 'group') {
    return `${collection} is not wired: add \`lane.takedownField()\` to its \`fields\` (a group named \`${TAKEDOWN}\`) and add its columns in the migration. Without it a takedown carries no attribution.`
  }
  if (stamp.access?.create !== undefined || stamp.access?.update !== undefined) {
    return `${collection}: the \`${TAKEDOWN}\` field has create or update access; remove it. The hook writes the whole stamp for every writer.`
  }
  if (stamp.access?.read !== canReadTakedown) {
    return `${collection} is not wired: use \`lane.takedownField()\`; its exact read access keeps the stamp out of public and MCP reads.`
  }
  const max = (config.versions as { maxPerDoc?: number } | false | undefined) || undefined
  if (max?.maxPerDoc !== 0) {
    return `${collection} keeps a capped version history (\`versions.maxPerDoc\` is ${String(max?.maxPerDoc)}): set \`maxPerDoc: 0\`. The history fallback for documents without the flag needs every version: pruning can drop the only published row.`
  }
  if (payload.config.localization && localized(config.fields)) {
    return `${collection} has localized fields; the lane reviews one locale and would publish all of them. Publish it in the admin.`
  }
  return undefined
}

/**
 * Why the lane cannot safely publish this global, or `undefined`. A global has no id and no takedown flag, so the checks
 * are the shorter set: drafts, the pin, an unlimited history (`versions.max: 0`) and no localized fields.
 */
export const globalWiringProblem = (payload: Payload, slug: string): string | undefined => {
  const config = payload.config.globals?.find((g) => g.slug === slug)
  if (!config) return `\`${slug}\` is not a global of this site.`
  if (!config.versions?.drafts) return `${slug} has no drafts (\`versions.drafts\`), so there is nothing to publish.`
  const before = (config.hooks?.beforeChange ?? []) as unknown[]
  if (!before.includes(publishPinGlobal)) {
    return `${slug} is not wired: add \`lane.publishPinGlobal\` to its \`hooks.beforeChange\`. Nothing would pin the reviewed draft.`
  }
  const max = (config.versions as { max?: number }).max
  if (max !== 0) return `${slug} keeps a capped version history (\`versions.max\` is ${String(max)}): set \`max: 0\`.`
  if (payload.config.localization && localized(config.fields)) {
    return `${slug} has localized fields; the lane reviews one locale and would publish all of them. Publish it in the admin.`
  }
  return undefined
}

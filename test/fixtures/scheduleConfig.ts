import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { mcpPlugin } from '@payloadcms/plugin-mcp'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { buildConfig, type CollectionConfig, type GlobalConfig } from 'payload'
import { z } from 'zod'
import { mcpPublishLane } from '../../src/index.js'
import { draftOnly } from './draftOnly.js'

const dir = path.resolve(process.cwd(), 'test/.tmp')
mkdirSync(dir, { recursive: true })

/** A lane with one collection and one global, both schedulable, plus a collection that is not. */
export const lane = mcpPublishLane({
  collections: ['posts', 'fixed', 'denied', 'unlocked', 'scoped'],
  globals: ['hub', 'capped', 'fresh'],
  urlFor: (slug, doc) => `https://example.test/${slug}/${String(doc.slug ?? '')}`,
  // A site gate that fills an empty field on the draft (the owner-stated basis), so a schedule saves the draft before it queues.
  gate: {
    parameters: { answer: z.string().optional(), blurb: z.string().optional(), touch: z.boolean().optional() },
    check: async ({
      args,
      collection,
      draft,
      req,
    }: {
      args: Record<string, unknown>
      collection: string
      draft: Record<string, unknown>
      req: any
    }) => {
      // Test lever: a draft saved on the target after the tool read it (an admin autosave).
      if (args.touch) await req.payload.update({ collection, data: { title: 'Moved after the read' }, draft: true, id: draft.id })
      if (typeof args.answer === 'string') return { data: { answer: args.answer } }
      return typeof args.blurb === 'string' ? { data: { blurb: args.blurb } } : undefined
    },
  },
})

const readLatest = ({ req: { user } }: { req: { user?: unknown } }) => (user ? true : { _status: { equals: 'published' } })

const posts: CollectionConfig = {
  slug: 'posts',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPin, lane.scheduleLock, lane.recordEverPublished], beforeOperation: [draftOnly] },
  versions: { drafts: { schedulePublish: true }, maxPerDoc: 0 },
  fields: [
    lane.everPublishedField(),
    lane.takedownField(),
    { name: 'title', type: 'text', required: true },
    { name: 'slug', type: 'text' },
    { name: 'blurb', type: 'textarea' },
  ],
}

// In the lane, wired, but `schedulePublish` is off: it can be published from here, not scheduled.
const fixed: CollectionConfig = {
  slug: 'fixed',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPin, lane.recordEverPublished], beforeOperation: [draftOnly] },
  versions: { drafts: true, maxPerDoc: 0 },
  fields: [
    lane.everPublishedField(),
    lane.takedownField(),
    { name: 'title', type: 'text', required: true },
    { name: 'slug', type: 'text' },
  ],
}

// Schedulable, but the collection's own update access says no to everyone: a schedule would only lock the draft.
const denied: CollectionConfig = {
  slug: 'denied',
  access: { read: readLatest, update: () => false },
  hooks: { beforeChange: [lane.publishPin, lane.scheduleLock, lane.recordEverPublished], beforeOperation: [draftOnly] },
  versions: { drafts: { schedulePublish: true }, maxPerDoc: 0 },
  fields: [
    lane.everPublishedField(),
    lane.takedownField(),
    { name: 'title', type: 'text', required: true },
    { name: 'slug', type: 'text' },
  ],
}

// Schedulable and wired for publish, but without the schedule lock: a schedule would promise a lock that is not there.
const unlocked: CollectionConfig = {
  slug: 'unlocked',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPin, lane.recordEverPublished], beforeOperation: [draftOnly] },
  versions: { drafts: { schedulePublish: true }, maxPerDoc: 0 },
  fields: [
    lane.everPublishedField(),
    lane.takedownField(),
    { name: 'title', type: 'text', required: true },
    { name: 'slug', type: 'text' },
  ],
}

// Update access is a row-scoped predicate that matches nothing: it is a `where`, not `false`.
const scoped: CollectionConfig = {
  slug: 'scoped',
  access: { read: readLatest, update: () => ({ title: { equals: '__never__' } }) },
  hooks: { beforeChange: [lane.publishPin, lane.scheduleLock, lane.recordEverPublished], beforeOperation: [draftOnly] },
  versions: { drafts: { schedulePublish: true }, maxPerDoc: 0 },
  fields: [
    lane.everPublishedField(),
    lane.takedownField(),
    { name: 'title', type: 'text', required: true },
    { name: 'slug', type: 'text' },
  ],
}

const hub: GlobalConfig = {
  slug: 'hub',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPinGlobal, lane.scheduleLockGlobal('hub')] },
  versions: { drafts: { schedulePublish: true }, max: 0 },
  fields: [
    { name: 'title', type: 'text', required: true },
    { name: 'answer', type: 'textarea' },
  ],
}

// Wired like `hub`, never written: an unsaved global reads back as an empty document.
const fresh: GlobalConfig = {
  slug: 'fresh',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPinGlobal, lane.scheduleLockGlobal('fresh')] },
  versions: { drafts: { schedulePublish: true }, max: 0 },
  fields: [{ name: 'title', type: 'text' }],
}

// In the lane's global list but keeps only 5 versions: the history is the owner-unpublished record, so it is refused.
const capped: GlobalConfig = {
  slug: 'capped',
  access: { read: readLatest },
  hooks: { beforeChange: [lane.publishPinGlobal] },
  versions: { drafts: true, max: 5 },
  fields: [{ name: 'title', type: 'text' }],
}

export default (name: string) =>
  buildConfig({
    secret: 'test-secret',
    serverURL: 'http://localhost:3000',
    collections: [{ slug: 'users', auth: true, fields: [] }, posts, fixed, denied, unlocked, scoped],
    globals: [hub, capped, fresh],
    db: sqliteAdapter({ client: { url: `file:${path.join(dir, `${name}.db`)}` } }),
    editor: lexicalEditor(),
    jobs: { autoRun: [], tasks: [] },
    plugins: [
      mcpPlugin({
        collections: {
          posts: { enabled: { create: true, find: true, update: true } },
          fixed: { enabled: { create: true, find: true, update: true } },
          denied: { enabled: { create: true, find: true, update: true } },
          unlocked: { enabled: { create: true, find: true, update: true } },
          scoped: { enabled: { create: true, find: true, update: true } },
        },
        globals: {
          hub: { enabled: { find: true, update: true } },
          capped: { enabled: { find: true, update: true } },
          fresh: { enabled: { find: true, update: true } },
        },
        overrideAuth: lane.overrideAuth(),
        overrideApiKeyCollection: (collection) => lane.offByDefault(collection),
        mcp: { tools: [lane.tool, lane.scheduleTool] },
      }),
    ],
  })

import type { CollectionConfig, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  canReadTakedown,
  contentDigest,
  diffSummary,
  everPublishedField,
  lexicalText,
  mcpPublishLane,
  ownerUnpublishedIds,
  recordEverPublished,
  standingOf,
  takedownField,
  takedownOf,
} from '../src/index.js'
import { offByDefault } from '../src/lane.js'

/**
 * Mutations: src/lane.ts `offByDefault` setting `defaultValue: false` on every checkbox, or not recursing into
 * `payload-mcp-tool`: "unticks only the named tool checkboxes". `overrideAuth` not calling `inner` or not stashing:
 * the two `overrideAuth` cases. `mcpPublishLane` without the empty-list check: "refuses an empty lane".
 */
const keys = (): CollectionConfig => ({
  slug: 'payload-mcp-api-keys',
  fields: [
    { name: 'label', type: 'text' },
    {
      type: 'collapsible',
      label: 'Tools',
      fields: [
        {
          name: 'payload-mcp-tool',
          type: 'group',
          fields: [
            { name: 'publishDraft', type: 'checkbox', defaultValue: true },
            { name: 'ogCard', type: 'checkbox', defaultValue: true },
            { name: 'other', type: 'checkbox', defaultValue: true },
          ],
        },
      ],
    },
    { name: 'flag', type: 'checkbox', defaultValue: true },
  ],
})

const defaults = (c: CollectionConfig) => {
  const out: Record<string, unknown> = {}
  const visit = (fields: CollectionConfig['fields']) => {
    for (const f of fields) {
      if ('name' in f && f.type === 'checkbox') out[f.name] = f.defaultValue
      if ('fields' in f && f.fields) visit(f.fields)
    }
  }
  visit(c.fields)
  return out
}

describe('mcpPublishLane', () => {
  it('unticks only the named tool checkboxes, inside the tool group', () => {
    const lane = mcpPublishLane({ collections: ['posts'] })
    expect(defaults(lane.offByDefault(keys()))).toEqual({ flag: true, ogCard: true, other: true, publishDraft: false })
    expect(defaults(lane.offByDefault(keys(), ['ogCard']))).toEqual({ flag: true, ogCard: false, other: true, publishDraft: false })
    expect(defaults(offByDefault(keys(), new Set(['publishDraft', 'other'])))).toMatchObject({ other: false, ogCard: true })
  })

  it('refuses an empty lane', () => {
    expect(() => mcpPublishLane({ collections: [] })).toThrow(/at least one collection/)
  })

  it('overrideAuth stashes the resolved access on the request and returns it', async () => {
    const lane = mcpPublishLane({ collections: ['posts'] })
    const req = { context: {} } as unknown as PayloadRequest
    const resolved = { posts: { update: true } }
    const out = await lane.overrideAuth()(req, async () => resolved)
    expect(out).toBe(resolved)
    expect((req.context as { mcpAccess?: unknown }).mcpAccess).toBe(resolved)
  })

  it("overrideAuth stashes what the site's override returned, not what the plugin resolved", async () => {
    const lane = mcpPublishLane({ collections: ['posts'] })
    const req = {} as unknown as PayloadRequest
    const wide = { pages: { update: true }, posts: { update: true } }
    const narrow = { posts: { update: true } }
    const forwarded: unknown[] = []
    const out = await lane.overrideAuth<typeof wide>(async (_r, get) => {
      await get('override-key')
      return narrow as never
    })(req, async (key) => {
      forwarded.push(key)
      return wide
    })
    expect(out).toBe(narrow)
    expect(forwarded).toEqual(['override-key'])
    expect((req.context as { mcpAccess?: unknown }).mcpAccess).toBe(narrow)
  })

  it("refuses gate parameters that shadow the tool's own", () => {
    for (const name of ['collection', 'id', 'digest', 'dryRun']) {
      expect(() =>
        mcpPublishLane({ collections: ['posts'], gate: { check: () => undefined, parameters: { [name]: z.string() } } }),
      ).toThrow(/may not reuse/)
    }
  })

  it("overrideAuth runs the site's own override on top, and the stash still happens", async () => {
    const lane = mcpPublishLane({ collections: ['posts'] })
    const req = {} as unknown as PayloadRequest
    const resolved = { user: {} as { _strategy?: string } }
    const out = await lane.overrideAuth<typeof resolved>(async (_r, get) => {
      const r = await get()
      r.user._strategy = 'api-key'
      return r
    })(req, async () => resolved)
    expect(out.user._strategy).toBe('api-key')
    expect((req.context as { mcpAccess?: unknown }).mcpAccess).toBe(resolved)
  })
})

describe('rich text rendering', () => {
  const root = (...children: unknown[]) => ({ root: { children, type: 'root' } })
  const upload = (value: number) => ({ fields: { alt: 'A chart' }, relationTo: 'media', type: 'upload', value, version: 3 })

  it('carries what upload, relationship and block nodes hold, and a heading level', () => {
    const text = lexicalText(
      root(
        { children: [{ text: 'Title', type: 'text' }], tag: 'h2', type: 'heading' },
        upload(7),
        { relationTo: 'posts', type: 'relationship', value: { id: 9 }, version: 1 },
        { fields: { blockType: 'cta', label: 'Buy now' }, type: 'inlineBlock', version: 1 },
      ),
    )
    expect(text).toContain('## Title')
    expect(text).toContain('"value":7')
    expect(text).toContain('"alt":"A chart"')
    expect(text).toContain('"value":{"id":9}')
    expect(text).toContain('"label":"Buy now"')
  })

  it('shows a swapped upload as a change, never as identical text', () => {
    const before = { body: root(upload(1)) }
    const after = { body: root(upload(2)) }
    const lines = diffSummary(before, after).join('\n')
    expect(lines).toContain('\\"value\\":1')
    expect(lines).toContain('\\"value\\":2')
    expect(lines).not.toContain('identical')
  })

  it('shows where an internal link points, so a repointed one is a change', () => {
    const link = (id: number) => ({
      children: [{ text: 'read more', type: 'text' }],
      fields: { doc: { relationTo: 'posts', value: id }, linkType: 'internal', newTab: false },
      type: 'link',
    })
    const text = lexicalText({ root: { children: [{ children: [link(3)], type: 'paragraph' }], type: 'root' } })
    expect(text).toContain('read more')
    expect(text).toContain('"value":3')
    const lines = diffSummary(
      { body: { root: { children: [link(3)], type: 'root' } } },
      { body: { root: { children: [link(4)], type: 'root' } } },
    ).join('\n')
    expect(lines).toContain('\\"value\\":4')
    expect(lines).not.toContain('identical')
  })
})

describe('empty and unset lists', () => {
  const doc = (offers: unknown, more: object = {}) => ({ members: [{ guideOffers: offers, place: 7, ...more }] })

  it('shows an unset list that became empty, the other way round, and a list that lost its rows', () => {
    expect(diffSummary(doc(null), doc([]))).toEqual(['  members[0].guideOffers: (absent) -> []'])
    expect(diffSummary({ members: [{ place: 7 }] }, doc([]))).toEqual(['  members[0].guideOffers: (absent) -> []'])
    expect(diffSummary(doc([]), doc(null))).toEqual(['  members[0].guideOffers: [] -> (absent)'])
    const rows = doc([{ id: 'a' }])
    expect(diffSummary(rows, doc([]))).toEqual([
      '  members[0].guideOffers[0].id: "a" -> (removed)',
      '  members[0].guideOffers: (rows) -> []',
    ])
    expect(diffSummary(rows, doc(null))).toEqual(['  members[0].guideOffers[0].id: "a" -> (removed)'])
  })

  it('stays silent where nothing changed, in a new row, in a skipped field and without a live version', () => {
    expect(diffSummary(doc([]), doc([]))).toEqual(['  (no field differs)'])
    expect(diffSummary(doc(null), { members: [{ place: 7 }] })).toEqual(['  (no field differs)'])
    const added = { members: [...doc(null).members, { guideOffers: [], place: 8 }] }
    expect(diffSummary(doc(null), added)).toEqual(['  members[1].place: (absent) -> 8'])
    expect(diffSummary(doc(null), doc([]), new Set(['members']))).toEqual(['  (no field differs)'])
    expect(diffSummary(undefined, doc([]))).toEqual(['  members[0].place: 7'])
  })
})

describe('server-owned keys', () => {
  it('leaves the ever-published flag out of the diff and the digest', () => {
    const live = { mcpEverPublished: false, title: 'Same' }
    const draft = { mcpEverPublished: true, title: 'Same' }
    expect(diffSummary(live, draft).join('\n')).not.toContain('mcpEverPublished')
    const stamped = { ...draft, mcpTakedown: { at: '2026-01-01T00:00:00.000Z', by: 'admin@example.test' } }
    expect(diffSummary(live, stamped).join('\n')).not.toContain('mcpTakedown')
    const bind = { collection: 'posts', gate: {}, id: 1 }
    expect(contentDigest(draft, live, bind)).toBe(contentDigest({ ...draft, mcpEverPublished: false }, live, bind))
    expect(contentDigest(stamped, live, bind)).toBe(contentDigest(draft, live, bind))
  })
})

describe('owner-unpublished reads', () => {
  it('standingOf selects only the main row status and the ever-published flag', async () => {
    const lookups: Record<string, unknown>[] = []
    const payload = {
      db: {
        findOne: async (q: Record<string, unknown>) => {
          lookups.push(q)
          return { _status: 'draft', mcpEverPublished: true }
        },
        findVersions: async () => ({ docs: [] }),
      },
    }
    await expect(standingOf(payload as never, 'posts' as never, 5)).resolves.toBe('retired')
    expect(lookups[0]?.select).toEqual({ _status: true, mcpEverPublished: true })
  })

  it('ownerUnpublishedIds selects only the main row status and the ever-published flag', async () => {
    const lookups: Record<string, unknown>[] = []
    const payload = {
      db: {
        find: async (q: Record<string, unknown>) => {
          lookups.push(q)
          return { docs: [] }
        },
      },
    }
    await expect(ownerUnpublishedIds(payload as never, 'posts' as never)).resolves.toEqual([])
    expect(lookups[0]?.select).toEqual({ _status: true, mcpEverPublished: true })
  })

  it('takedownOf does its own select of the main row status and stamp', async () => {
    const lookups: Record<string, unknown>[] = []
    const payload = {
      db: {
        findOne: async (q: Record<string, unknown>) => {
          lookups.push(q)
          return {
            _status: 'draft',
            mcpTakedown: { at: '2026-01-02T03:04:05.000Z', by: 'admin@example.test' },
          }
        },
      },
    }
    await expect(takedownOf(payload as never, 'posts' as never, 5)).resolves.toMatchObject({ by: 'admin@example.test' })
    expect(lookups[0]?.select).toEqual({ _status: true, mcpTakedown: true })
  })
})

describe('recordEverPublished', () => {
  /** `row` is what the raw main-row read returns; `lookups` records the adapter's findOne calls. */
  const run = async (
    operation: string,
    data: Record<string, unknown>,
    row: Record<string, unknown> | null = null,
    originalDoc: unknown = { id: 5 },
  ) => {
    const lookups: Record<string, unknown>[] = []
    const req = {
      payload: {
        db: {
          findOne: async (q: Record<string, unknown>) => {
            lookups.push(q)
            return row
          },
        },
      },
    }
    const out = await (recordEverPublished as unknown as (a: unknown) => Promise<Record<string, unknown>>)({
      collection: { slug: 'posts' },
      data,
      operation,
      originalDoc,
      req,
    })
    return { lookups, out }
  }

  it('writes the flag from the raw main row before the write, whatever was sent', async () => {
    expect((await run('update', { mcpEverPublished: false }, { _status: 'published' })).out.mcpEverPublished).toBe(true)
    expect((await run('update', {}, { _status: 'draft', mcpEverPublished: true })).out.mcpEverPublished).toBe(true)
    expect((await run('update', { mcpEverPublished: true }, { _status: 'draft', mcpEverPublished: false })).out.mcpEverPublished).toBe(
      false,
    )
    expect((await run('update', { mcpEverPublished: true }, { _status: 'draft' })).out.mcpEverPublished).toBe(false)
    expect((await run('update', { mcpEverPublished: true }, null)).out.mcpEverPublished).toBe(false)
  })

  it('ignores data._status and originalDoc._status: only the main row counts', async () => {
    const { out } = await run('update', { _status: 'published' }, { _status: 'draft' }, { _status: 'published', id: 5 })
    expect(out.mcpEverPublished).toBe(false)
  })

  it('reads the main row raw by id, selecting status, flag and the stamp it carries forward', async () => {
    const { lookups } = await run('update', {}, { _status: 'published' })
    expect(lookups).toHaveLength(1)
    expect(lookups[0]).toMatchObject({
      collection: 'posts',
      select: { _status: true, mcpEverPublished: true, mcpTakedown: true },
      where: { id: { equals: 5 } },
    })
  })

  it('writes false on create, whatever was sent, without a lookup', async () => {
    const { lookups, out } = await run('create', { mcpEverPublished: true, title: 't' }, { _status: 'published' }, undefined)
    expect(out).toEqual({
      mcpEverPublished: false,
      mcpTakedown: { at: null, by: null, userCollection: null, userId: null, via: null },
      title: 't',
    })
    expect(lookups).toHaveLength(0)
  })

  it('leaves data alone for an update without a document id', async () => {
    const data = { title: 't' }
    expect((await run('update', data, { _status: 'published' }, {})).out).toBe(data)
  })

  it('the field is a hidden checkbox with no field-level access, a fresh object each call', () => {
    const f = everPublishedField() as unknown as Record<string, unknown>
    expect(f).toMatchObject({ admin: { hidden: true }, defaultValue: false, name: 'mcpEverPublished', type: 'checkbox' })
    expect(f.access).toBeUndefined()
    expect(everPublishedField()).not.toBe(everPublishedField())
  })
})

describe('mcpTakedown', () => {
  it('carries the raw row stamp on a row already down, and overwrites what a client sent', async () => {
    const prior = { at: '2026-01-02T03:04:05.000Z', by: 'admin@example.test', userCollection: 'users', userId: '7', via: 'api' }
    const lookups: Record<string, unknown>[] = []
    const req = {
      payload: {
        db: {
          findOne: async (q: Record<string, unknown>) => {
            lookups.push(q)
            return { _status: 'draft', mcpTakedown: prior }
          },
        },
      },
    }
    const out = await (recordEverPublished as unknown as (a: unknown) => Promise<Record<string, unknown>>)({
      collection: { slug: 'posts' },
      data: { mcpTakedown: { at: '1999-01-01', by: 'forged' }, title: 't' },
      operation: 'update',
      originalDoc: { id: 5 },
      req,
    })
    expect(out.mcpTakedown).toEqual(prior)
    expect(lookups).toHaveLength(1)
  })

  it('stamps a write that takes a published raw row down, with explicit nulls when there is no user', async () => {
    const req = { payload: { db: { findOne: async () => ({ _status: 'published' }) } }, context: {}, payloadAPI: 'local' }
    const out = await (recordEverPublished as unknown as (a: unknown) => Promise<Record<string, unknown>>)({
      collection: { slug: 'posts' },
      data: { _status: 'draft', mcpTakedown: { at: '1999-01-01', by: 'forged' } },
      operation: 'update',
      originalDoc: { id: 5 },
      req,
    })
    const stamp = out.mcpTakedown as Record<string, unknown>
    expect(stamp.via).toBe('system')
    expect(stamp.by).toBeNull()
    expect(stamp.userCollection).toBeNull()
    expect(stamp.userId).toBeNull()
    expect(Date.parse(String(stamp.at))).not.toBeNaN()
  })

  it('the field is a read-only admin sidebar group with no create or update access, a fresh object each call', () => {
    const field = takedownField() as unknown as {
      access?: Record<string, unknown>
      admin?: { condition?: unknown; position?: string; readOnly?: boolean }
      fields?: { admin?: { hidden?: boolean }; name: string; type: string }[]
      hooks?: { afterRead?: unknown[] }
      label?: string
      name?: string
      type?: string
    }
    expect(field).toMatchObject({
      admin: { position: 'sidebar', readOnly: true },
      label: 'Last takedown',
      name: 'mcpTakedown',
      type: 'group',
    })
    expect(field.hooks?.afterRead).toHaveLength(1)
    expect(field.fields?.filter((f) => f.admin?.hidden).map((f) => f.name)).toEqual(['userCollection', 'userId'])
    const cond = field.admin?.condition as (d: unknown) => boolean
    expect(cond({ mcpTakedown: { at: '2026-01-01T00:00:00.000Z' } })).toBe(true)
    expect(cond({ mcpTakedown: { at: null } })).toBe(false)
    expect(cond(undefined)).toBe(false)
    expect(field.fields?.map((f) => f.name)).toEqual(['by', 'userCollection', 'userId', 'via', 'at'])
    expect(field.access?.create).toBeUndefined()
    expect(field.access?.update).toBeUndefined()
    expect(field.access?.read).toBe(canReadTakedown)
    expect(takedownField()).not.toBe(takedownField())
    const read = canReadTakedown as (args: { req: unknown }) => boolean
    const req = (user: unknown) => ({ payload: { config: { admin: { user: 'users' } } }, user })
    expect(read({ req: req({ _strategy: 'local-jwt', collection: 'users', id: 1 }) })).toBe(true)
    expect(read({ req: req({ _strategy: 'mcp-api-key', collection: 'users', id: 1 }) })).toBe(false)
    expect(read({ req: req({ _strategy: 'local-jwt', collection: 'customers', id: 1 }) })).toBe(false)
    expect(read({ req: req(null) })).toBe(false)
  })
})

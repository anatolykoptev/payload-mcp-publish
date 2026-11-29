import type { CollectionConfig, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { contentDigest, diffSummary, everPublishedField, lexicalText, mcpPublishLane, recordEverPublished } from '../src/index.js'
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

describe('server-owned keys', () => {
  it('leaves the ever-published flag out of the diff and the digest', () => {
    const live = { mcpEverPublished: false, title: 'Same' }
    const draft = { mcpEverPublished: true, title: 'Same' }
    expect(diffSummary(live, draft).join('\n')).not.toContain('mcpEverPublished')
    const bind = { collection: 'posts', gate: {}, id: 1 }
    expect(contentDigest(draft, live, bind)).toBe(contentDigest({ ...draft, mcpEverPublished: false }, live, bind))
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

  it('reads the main row raw by id, selecting status and flag only', async () => {
    const { lookups } = await run('update', {}, { _status: 'published' })
    expect(lookups).toHaveLength(1)
    expect(lookups[0]).toMatchObject({
      collection: 'posts',
      select: { _status: true, mcpEverPublished: true },
      where: { id: { equals: 5 } },
    })
  })

  it('writes false on create, whatever was sent, without a lookup', async () => {
    const { lookups, out } = await run('create', { mcpEverPublished: true, title: 't' }, { _status: 'published' }, undefined)
    expect(out).toEqual({ mcpEverPublished: false, title: 't' })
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

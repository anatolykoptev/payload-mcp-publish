// @vitest-environment node
import crypto from 'node:crypto'
import { rmSync } from 'node:fs'
import { REST_GET, REST_PATCH, REST_POST } from '@payloadcms/next/routes'
import { getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { backfillEverPublished, everPublishedField, recordEverPublished } from '../src/everPublished.js'
import { ownerUnpublishedIds, standingOf, takedownOf } from '../src/ownerUnpublished.js'
import { publishPin } from '../src/pin.js'
import { takedownField } from '../src/takedown.js'
import { makePublishDraft } from '../src/tool.js'
import makeConfig, { renamedStrategy, tightened } from './fixtures/config.js'

/**
 * The publish lane, driven through Payload's real REST handler with real API keys (`POST /api/mcp`),
 * because every failure here is silent in production: a publish nobody reviewed looks like a working
 * integration.
 *
 * Mutations (each reverted), as FILE:LINE edits, and the tests that go RED:
 * - src/tool.ts the `o.collections.includes` check: "refuses a collection outside the lane" (the direct-handler case;
 *   the zod enum in `publishDraftParameters` is the MCP-level wall).
 * - src/tool.ts the `mcpAccess` update-box check removed: "a key with the publish box but no update box is refused".
 * - src/lane.ts `overrideAuth` without `req.context.mcpAccess = resolved`: the same test, and every publish case
 *   (the stash is what proves the key's own boxes).
 * - src/tool.ts the `_status === 'published'` check: "refuses when there is no pending draft".
 * - src/tool.ts the `digest !== current` comparison: "refuses a digest that is not the draft the owner saw".
 * - src/diff.ts `contentDigest` ignoring `live`: "the digest binds the live version it was shown against".
 * - src/tool.ts `...as` -> `req` in the update (the site's draft-only hook re-drafts it): every publish case.
 * - src/pin.ts the `pin` comparison: "the update itself refuses a draft that moved after the check".
 * - src/pin.ts the MCP-update guard: "an MCP update of a document the owner took down is refused".
 * - src/tool.ts the `standing === .retired.` refusal: "is not republished from here".
 * - src/lane.ts `'publishDraft'` out of the off-by-default names: "a key without the box ticked has no publishDraft".
 * - src/tool.ts the catch made a catch-all (`return null` for every error): "only a missing document is not found".
 * - src/diff.ts `diffSummary` cutting text at 400 characters, or counting array rows: the "full text" cases.
 * - src/diff.ts the "identical" branch: "a change only in formatting or links is still shown"; `PLAIN` listing `block`/`upload`:
 *   "shows what a block node carries".
 * - src/wiring.ts the `publishPin` check, the `drafts` check, the localization check: "refuses a listed collection that is not wired",
 *   the two fake-payload cases.
 * - src/pin.ts the `_status === 'published'` refusal: "an MCP write cannot publish, with or without a draft-only hook".
 * - src/tool.ts `context: { publishPin }` removed from the update: "a save between the tool's read and its write loses".
 * - src/tool.ts gate data left out of the digest, or the collision check: "the digest binds what the gate adds", "a gate cannot overwrite
 *   what the owner reviewed".
 * - src/lane.ts `overrideAuth` stashing `getDefault()`'s value instead of what `inner` returned: (unit) "stashes what the site's override
 *   returned".
 * - src/tool.ts the gate's `check` not called (or its `data` not merged): the gate cases.
 * - src/everPublished.ts `recordEverPublished` returning `data` unchanged (re-run: 10 RED): integration "an unpublish from the admin
 *   button leaves no published version row...", "a document that fails a validator added after it went live...", "a live document with a
 *   newer pending draft...", "a real bulk REST unpublish retires the document...", "restoring a draft version over a published
 *   document retires it", "the flag cannot be set from outside..."; unit "writes the flag from the raw main row...", "ignores
 *   data._status and originalDoc._status...", "reads the main row raw by id...", "writes false on create...".
 * - src/ownerUnpublished.ts `standingOf` ignoring the flag (history only): the cases whose published row is gone — "an unpublish
 *   from the admin button...", "a document that fails a validator added after it went live..." and the flagged bulk unpublish;
 *   the others still pass through the history fallback.
 * - src/wiring.ts the `recordEverPublished`, field and field-access checks: "refuses a listed collection that is not wired (no
 *   recordEverPublished / no field / field access)".
 * - src/everPublished.ts the takedown stamping branch removed: "stamps who took it down and when, and the publish refusal carries
 *   only the date", the bulk, republish, read-access and writer-cannot-read cases.
 * - src/takedown.ts the read access made permissive: "keeps the stamp out of anonymous and MCP reads..."; the group access check:
 *   "refuses a listed collection that is not wired: no recordEverPublished...".
 * - src/tool.ts the refusal including `stamp.by`, or the diff/update/find output passing the stamp through: "no MCP output path
 *   carries the stamp or a user identity".
 * - src/diff.ts `mcpTakedown` out of `SYSTEM_KEYS`: unit "leaves the ever-published flag out of the diff and the digest" and
 *   integration "no MCP output path carries the stamp or a user identity".
 * - src/wiring.ts the `maxPerDoc` check: "refuses a listed collection with a capped version history".
 * - src/access.ts `hideOwnerUnpublishedFromMcp` returning `allowed`: "an MCP find does not list a document the owner took down".
 */
const ORIGIN = 'http://localhost:3000'
const stamp = Date.now().toString(36)
let n = 0
const uniq = (name: string) => {
  n += 1
  return `${name}-${stamp}-${n}`
}

type Rpc = { error?: { message: string }; result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] } }
const parseRpc = async (res: Response): Promise<Rpc> => {
  const text = await res.text()
  if (!text) return {}
  const data = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .find((l) => l.startsWith('data:'))
        ?.slice(5)
  return data ? (JSON.parse(data) as Rpc) : {}
}

const text = (t: string, format = 0) => ({ detail: 0, format, mode: 'normal', style: '', text: t, type: 'text', version: 1 })
const para = (...children: unknown[]) => ({
  children,
  direction: 'ltr',
  format: '',
  indent: 0,
  textFormat: 0,
  type: 'paragraph',
  version: 1,
})
const richText = (...blocks: unknown[]) =>
  ({ root: { children: blocks, direction: 'ltr', format: '', indent: 0, type: 'root', version: 1 } }) as never

const dbName = `lane-${stamp}`

describe('the publish lane over MCP', () => {
  let payload: Payload
  let config: Awaited<ReturnType<typeof makeConfig>>
  let userId: number | string
  let adminId: number | string
  let secondAdminId: number | string
  const adminEmail = `${uniq('admin')}@example.test`
  const secondAdminEmail = `${uniq('admin-two')}@example.test`
  const secrets = {
    all: crypto.randomBytes(16).toString('hex'),
    noPublish: crypto.randomBytes(16).toString('hex'),
    publishOnly: crypto.randomBytes(16).toString('hex'),
  }

  const rpc = async (apiKey: string | null, method: string, params?: unknown) => {
    const res = await REST_POST(config)(
      new Request(`${ORIGIN}/api/mcp`, {
        body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        method: 'POST',
      }),
      { params: Promise.resolve({ slug: ['mcp'] }) },
    )
    return { body: await parseRpc(res.clone()), res }
  }
  const call = (apiKey: string, name: string, args: Record<string, unknown>) => rpc(apiKey, 'tools/call', { arguments: args, name })
  const textOf = (body: Rpc) => body.result?.content?.[0]?.text ?? ''
  const failed = (body: Rpc) => Boolean(body.error ?? body.result?.isError)
  const publish = (args: Record<string, unknown>, apiKey = secrets.all) => call(apiKey, 'publishDraft', args)
  const status = async (collection: 'posts' | 'case-studies' | 'notes' | 'raw' | 'unwired', id: number | string, draft: boolean) =>
    (await payload.findByID({ collection, depth: 0, draft, id })) as unknown as Record<string, unknown>
  /** What the owner is shown: the dry run's text, and its digest. */
  const dryRun = async (collection: string, id: number | string, apiKey = secrets.all) => {
    const { body } = await publish({ collection, dryRun: true, id }, apiKey)
    return { body, digest: /Digest: ([0-9a-f]{64})/.exec(textOf(body))?.[1] ?? '' }
  }
  const livePost = async (extra: Record<string, unknown> = {}) =>
    payload.create({
      collection: 'posts',
      data: { _status: 'published', slug: uniq('post'), title: 'Live title', ...extra } as never,
      draft: false,
    })
  const liveStudy = async (extra: Record<string, unknown> = {}) =>
    payload.create({
      collection: 'case-studies',
      data: {
        _status: 'published',
        slug: uniq('study'),
        title: 'Live study',
        verification: { basis: 'own-experience' },
        ...extra,
      } as never,
      draft: false,
    })
  /** A live post with a newer draft written over MCP. */
  const pendingPost = async () => {
    const live = await livePost()
    await call(secrets.all, 'updatePosts', { id: live.id, title: 'Reviewed title', blurb: 'Reviewed blurb.' })
    return { id: live.id as number }
  }

  beforeAll(async () => {
    config = await makeConfig(dbName)
    payload = await getPayload({ config })
    const user = await payload.create({
      collection: 'users',
      data: { email: `${uniq('mcp')}@example.test`, password: 'correct-horse-battery-staple' },
    })
    userId = user.id
    adminId = (await payload.create({ collection: 'users', data: { email: adminEmail, password: 'correct-horse-battery-staple' } })).id
    secondAdminId = (
      await payload.create({ collection: 'users', data: { email: secondAdminEmail, password: 'correct-horse-battery-staple' } })
    ).id
    const key = (apiKey: string, label: string, permissions: Record<string, unknown>) =>
      payload.create({
        collection: 'payload-mcp-api-keys',
        data: { apiKey, enableAPIKey: true, label, user: userId, ...permissions } as never,
      })
    await key(secrets.all, 'all', {
      caseStudies: { create: true, find: true, update: true },
      notes: { find: true, update: true },
      posts: { create: true, find: true, update: true },
      raw: { create: true, find: true, update: true },
      unwired: { find: true, update: true },
      'payload-mcp-tool': { publishDraft: true },
    })
    // Can write posts but was never given the publish box: a tool a key must be granted.
    await key(secrets.noPublish, 'no publish', { posts: { create: true, find: true, update: true } })
    // The publish box without any update box: the tool must not widen the key.
    await key(secrets.publishOnly, 'publish only', { posts: { find: true }, 'payload-mcp-tool': { publishDraft: true } })
  })

  afterAll(async () => {
    await payload?.destroy?.()
    for (const f of ['', '-shm', '-wal']) rmSync(`test/.tmp/${dbName}.db${f}`, { force: true })
  })

  describe('dry run and publish', () => {
    it('a dry run changes nothing and shows the owner the text, with a digest', async () => {
      const { id } = await pendingPost()
      const { body, digest } = await dryRun('posts', id)
      expect(failed(body), textOf(body)).toBe(false)
      expect(digest).toHaveLength(64)
      expect(textOf(body)).toContain('"Reviewed blurb."')
      expect(textOf(body)).toContain('"Live title" -> "Reviewed title"')
      expect((await status('posts', id, false)).title).toBe('Live title')
    })

    it('shows a JSON list that became empty, and no line for the empty lists of ordinary fields', async () => {
      const live = await livePost({ sections: [{ heading: 'One' }] })
      const read = (await status('posts', live.id, true)) as { sections: { id: string }[] }
      const lists = { authors: [], kinds: [], layout: [], sizes: [], steps: [], tags: [] }
      await payload.update({
        collection: 'posts',
        data: { ...lists, blurb: 'New blurb', sections: [{ heading: 'One', id: read.sections[0]?.id, picked: [] }] } as never,
        draft: true,
        id: live.id,
      })
      const lines = textOf((await dryRun('posts', live.id)).body)
        .split('\n')
        .filter((line) => line.startsWith('  '))
      expect(lines).toEqual(['  blurb: (absent) -> "New blurb"', '  sections[0].picked: (absent) -> []'])
    })

    it('publishes exactly the draft the owner saw, field for field, and returns the live URL', async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      const draft = await status('posts', id, true)
      const { body } = await publish({ collection: 'posts', digest, id })
      expect(failed(body), textOf(body)).toBe(false)
      expect(textOf(body)).toContain(`https://example.test/posts/${String(draft.slug)}`)
      const live = await status('posts', id, false)
      expect(live._status).toBe('published')
      for (const key of Object.keys(draft)) {
        if (['_status', 'createdAt', 'id', 'updatedAt', 'mcpEverPublished', 'mcpTakedown'].includes(key)) continue
        expect(JSON.stringify(live[key] ?? null), key).toBe(JSON.stringify(draft[key] ?? null))
      }
      expect(live.title).toBe('Reviewed title')
    })

    it('publishes a hyphenated collection end to end: a new draft over MCP, dry run, publish, live to the public', async () => {
      const slug = uniq('study-e2e')
      const created = await call(secrets.all, 'createCaseStudies', {
        slug,
        summary: 'Fresh.',
        title: 'Fresh study',
        verification: { basis: 'own-experience' },
      })
      expect(failed(created.body), textOf(created.body)).toBe(false)
      const id = (await payload.find({ collection: 'case-studies', draft: true, where: { slug: { equals: slug } } })).docs[0]?.id as number
      expect((await status('case-studies', id, true))._status).toBe('draft')
      const { body: dry, digest } = await dryRun('case-studies', id)
      expect(textOf(dry)).toContain('Never published (or its published history was pruned)')
      const { body } = await publish({ collection: 'case-studies', digest, id })
      expect(failed(body), textOf(body)).toBe(false)
      const anon = await payload.find({ collection: 'case-studies', overrideAccess: false, where: { id: { equals: id } } })
      expect(anon.totalDocs).toBe(1)
    })

    it('refuses a digest that is not the draft the owner saw, and publishes nothing', async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      await call(secrets.all, 'updatePosts', { id, title: 'Edited after review' })
      const { body } = await publish({ collection: 'posts', digest, id })
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/changed since the dry run/)
      expect(failed((await publish({ collection: 'posts', digest: 'f'.repeat(64), id })).body)).toBe(true)
      expect(failed((await publish({ collection: 'posts', id })).body)).toBe(true)
      expect((await status('posts', id, false)).title).toBe('Live title')
    })

    it('the digest binds the live version it was shown against', async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      // The live copy moves meanwhile (an admin publish); the draft the agent reviewed ends up identical again.
      await payload.update({ collection: 'posts', data: { _status: 'published', blurb: 'Admin changed the live copy' }, draft: false, id })
      await payload.update({ collection: 'posts', data: { title: 'Reviewed title', blurb: 'Reviewed blurb.' }, draft: true, id })
      const { body } = await publish({ collection: 'posts', digest, id })
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/changed since the dry run/)
    })

    it('the update itself refuses a draft that moved after the check (publishPin, in the transaction)', async () => {
      const { id } = await pendingPost()
      const reviewed = Date.parse(String((await status('posts', id, true)).updatedAt))
      await call(secrets.all, 'updatePosts', { id, title: 'Saved between check and write' })
      await expect(
        payload.update({ collection: 'posts', context: { publishPin: reviewed }, data: { _status: 'published' }, draft: false, id }),
      ).rejects.toThrow(/changed while it was being published/)
      expect((await status('posts', id, false)).title).toBe('Live title')
    })

    it('refuses when there is no pending draft', async () => {
      const live = await livePost()
      const { body } = await publish({ collection: 'posts', dryRun: true, id: live.id })
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/no pending draft/)
    })

    it('only a missing document is "not found"; any other failure is reported as it is', async () => {
      const handler = makePublishDraft({ collections: ['posts'] })
      const req = (error: Error) =>
        ({
          context: { mcpAccess: { posts: { update: true } } },
          payload: {
            collections: {
              posts: {
                config: {
                  fields: [everPublishedField(), takedownField()],
                  hooks: { beforeChange: [publishPin, recordEverPublished] },
                  versions: { drafts: true, maxPerDoc: 0 },
                },
              },
            },
            config: {},
            findByID: async () => Promise.reject(error),
          },
          user: { id: 1 },
        }) as unknown as PayloadRequest
      await expect(handler({ collection: 'posts', dryRun: true, id: 1 }, req(new Error('db down')))).rejects.toThrow('db down')
      const { NotFound } = await import('payload')
      await expect(handler({ collection: 'posts', dryRun: true, id: 1 }, req(new NotFound()))).rejects.toThrow(/not found/)
    })
  })

  describe('what a key may do', () => {
    it('refuses an unauthenticated request with 401', async () => {
      expect((await rpc(null, 'tools/list')).res.status).toBe(401)
    })

    it('refuses a collection outside the lane, and publishes no draft of it', async () => {
      const note = await payload.create({ collection: 'notes', data: { title: 'A note' }, draft: true })
      // The MCP schema refuses it first (a zod enum); the handler's own list is the second wall.
      expect(failed((await publish({ collection: 'notes', digest: 'a'.repeat(64), id: note.id })).body)).toBe(true)
      const direct = makePublishDraft({ collections: ['posts'] })
      const req = { context: { mcpAccess: { notes: { update: true } } }, payload, user: { id: userId } } as unknown as PayloadRequest
      await expect(direct({ collection: 'notes', digest: 'a'.repeat(64), id: note.id }, req)).rejects.toThrow(
        /cannot be published from here/,
      )
      expect((await status('notes', note.id, true))._status).toBe('draft')
    })

    it('a key without the box ticked has no publishDraft', async () => {
      const names = ((await rpc(secrets.noPublish, 'tools/list')).body.result?.tools ?? []).map((t) => t.name)
      expect(names).not.toContain('publishDraft')
      expect(names).toContain('updatePosts')
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      const { body } = await publish({ collection: 'posts', digest, id }, secrets.noPublish)
      expect(failed(body)).toBe(true)
      expect((await status('posts', id, false)).title).toBe('Live title')
    })

    it('a key with the publish box but no update box for the collection is refused', async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      const { body } = await publish({ collection: 'posts', digest, id }, secrets.publishOnly)
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/cannot update posts/)
      expect(failed((await publish({ collection: 'posts', dryRun: true, id }, secrets.publishOnly)).body)).toBe(true)
      expect((await status('posts', id, false)).title).toBe('Live title')
    })

    it('reads the key box of a hyphenated collection (caseStudies)', async () => {
      const live = await liveStudy()
      await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Retitled study' })
      const { body, digest } = await dryRun('case-studies', live.id)
      expect(failed(body), textOf(body)).toBe(false)
      expect(failed((await publish({ collection: 'case-studies', digest, id: live.id })).body)).toBe(false)
      expect((await status('case-studies', live.id, false)).title).toBe('Retitled study')
    })
  })

  describe('what the owner took down', () => {
    const retired = async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { _status: 'draft' }, draft: false, id: live.id })
      return live.id as number
    }

    /** The admin's Unpublish button: `PATCH /api/<collection>/<id>?depth=0&fallback-locale=null&unpublishAllLocales=true`, body `{"_status":"draft"}`. */
    const adminUnpublish = async (collection: string, id: number | string, email = adminEmail) => {
      const { token } = await payload.login({
        collection: 'users',
        data: { email, password: 'correct-horse-battery-staple' },
      })
      return REST_PATCH(config)(
        new Request(`${ORIGIN}/api/${collection}/${id}?depth=0&fallback-locale=null&unpublishAllLocales=true`, {
          body: JSON.stringify({ _status: 'draft' }),
          headers: { authorization: `JWT ${token}`, 'content-type': 'application/json' },
          method: 'PATCH',
        }),
        { params: Promise.resolve({ slug: [collection, String(id)] }) },
      )
    }
    const publishedRows = async (id: number | string) =>
      (
        await payload.findVersions({
          collection: 'case-studies',
          where: { and: [{ parent: { equals: id } }, { 'version._status': { equals: 'published' } }] },
        })
      ).totalDocs

    /** The raw main row's flag, as the guard reads it. */
    const flagOf = async (id: number | string) =>
      (
        (await payload.db.findOne({ collection: 'case-studies', where: { id: { equals: id } } })) as unknown as {
          mcpEverPublished?: boolean
        } | null
      )?.mcpEverPublished
    const adminToken = async (email = adminEmail) =>
      (await payload.login({ collection: 'users', data: { email, password: 'correct-horse-battery-staple' } })).token
    type RawStamp = { at?: null | string; by?: null | string; userCollection?: null | string; userId?: null | string; via?: null | string }
    /** The raw main row's stamp, as an admin read it. */
    const rawStampOf = async (id: number | string): Promise<RawStamp | null> =>
      (
        (await payload.db.findOne({ collection: 'case-studies', where: { id: { equals: id } } })) as unknown as {
          mcpTakedown?: RawStamp
        } | null
      )?.mcpTakedown ?? null
    const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    /** No MCP answer may carry the stamp, the actor name or email, or the actor's user id. */
    const expectNoStampIdentity = (out: string, stamp: RawStamp | null) => {
      if (stamp?.by) expect(out).not.toContain(stamp.by)
      if (stamp?.userId) {
        expect(out).not.toMatch(new RegExp(`userId["']?\\s*[:=]\\s*["']?${escapeRegExp(stamp.userId)}\\b`))
      }
      expect(out).not.toContain('mcpTakedown')
    }
    const restGet = async (id: number | string, token?: string) =>
      REST_GET(config)(
        new Request(`${ORIGIN}/api/case-studies/${id}?depth=0`, {
          headers: token ? { authorization: `JWT ${token}` } : {},
          method: 'GET',
        }),
        { params: Promise.resolve({ slug: ['case-studies', String(id)] }) },
      )
    const bulkUnpublish = async (id: number | string, flag: boolean) =>
      REST_PATCH(config)(
        new Request(`${ORIGIN}/api/case-studies?where[id][in][0]=${id}${flag ? '&unpublishAllLocales=true' : ''}`, {
          body: JSON.stringify({ _status: 'draft' }),
          headers: { authorization: `JWT ${await adminToken()}`, 'content-type': 'application/json' },
          method: 'PATCH',
        }),
        { params: Promise.resolve({ slug: ['case-studies'] }) },
      )
    /** What the guard does to a retired document: publishDraft refuses, an MCP update is refused, an MCP find hides it. */
    const expectGuarded = async (id: number | string) => {
      expect(await standingOf(payload, 'case-studies', id)).toBe('retired')
      const dry = await dryRun('case-studies', id)
      expect(failed(dry.body)).toBe(true)
      expect(textOf(dry.body)).toMatch(/unpublished by the owner/)
      const edit = await call(secrets.all, 'updateCaseStudies', { id, title: 'An agent edits it' })
      expect(textOf(edit.body) + (edit.body.error?.message ?? '')).toMatch(/unpublished by the owner/)
      const control = await liveStudy()
      const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
      expect(failed(found.body), textOf(found.body)).toBe(false)
      const list = textOf(found.body)
      expect(list).toMatch(new RegExp(`"id":${control.id},`))
      expect(list).not.toMatch(new RegExp(`"id":${id},`))
    }

    it('an unpublish from the admin button leaves no published version row, and the document is still retired', async () => {
      const live = await liveStudy()
      expect(await publishedRows(live.id)).toBe(1)
      const res = await adminUnpublish('case-studies', live.id)
      expect(res.status, await res.clone().text()).toBe(200)
      expect((await status('case-studies', live.id, false))._status).toBe('draft')
      // Payload rewrote the only published row in place: the history carries no evidence, the flag does.
      expect(await publishedRows(live.id)).toBe(0)
      expect(await flagOf(live.id)).toBe(true)
      await expectGuarded(live.id)
    })

    it('stamps who took it down and when, and the publish refusal carries only the date', async () => {
      const live = await liveStudy()
      const before = Date.now()
      const res = await adminUnpublish('case-studies', live.id)
      const after = Date.now()
      expect(res.status, await res.clone().text()).toBe(200)
      const stamp = await rawStampOf(live.id)
      expect(stamp).toMatchObject({ by: adminEmail, userCollection: 'users', userId: String(adminId), via: 'api' })
      const at = Date.parse(String(stamp?.at))
      expect(at).toBeGreaterThanOrEqual(before)
      expect(at).toBeLessThanOrEqual(after)
      expect(await takedownOf(payload, 'case-studies', live.id)).toMatchObject({ at: stamp?.at, by: adminEmail })
      const dry = await dryRun('case-studies', live.id)
      expect(failed(dry.body)).toBe(true)
      const refusal = textOf(dry.body)
      expect(refusal).toContain(`unpublished by the owner on ${String(stamp?.at).slice(0, 10)}; republish in the admin.`)
      expectNoStampIdentity(refusal, stamp)
    })

    it('the refusal of a retired document with no stamp keeps the old text', async () => {
      const id = await retired()
      await payload.db.updateOne({
        collection: 'case-studies',
        data: { mcpTakedown: { at: null, by: null, userCollection: null, userId: null, via: null } },
        id,
      })
      expect(await takedownOf(payload, 'case-studies', id)).toBeNull()
      const { body } = await dryRun('case-studies', id)
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toContain('was unpublished by the owner; republish in the admin.')
      expect(textOf(body)).not.toContain('unpublished by the owner on ')
    })

    it('a bulk REST unpublish stamps every document it takes down', async () => {
      const docs = [await liveStudy(), await liveStudy()]
      const query = docs.map((d, i) => `where[id][in][${i}]=${d.id}`).join('&')
      const res = await REST_PATCH(config)(
        new Request(`${ORIGIN}/api/case-studies?${query}`, {
          body: JSON.stringify({ _status: 'draft' }),
          headers: { authorization: `JWT ${await adminToken()}`, 'content-type': 'application/json' },
          method: 'PATCH',
        }),
        { params: Promise.resolve({ slug: ['case-studies'] }) },
      )
      expect(res.status, await res.clone().text()).toBe(200)
      for (const doc of docs) {
        expect((await status('case-studies', doc.id, false))._status).toBe('draft')
        expect(await rawStampOf(doc.id)).toMatchObject({ by: adminEmail, userCollection: 'users', userId: String(adminId), via: 'api' })
      }
    })

    it('a draft save over a live document leaves the main-row stamp unchanged', async () => {
      const live = await liveStudy()
      const before = await rawStampOf(live.id)
      await payload.update({ collection: 'case-studies', data: { title: 'Draft only' }, draft: true, id: live.id })
      expect(await rawStampOf(live.id)).toEqual(before)
    })

    it('a republish keeps the last stamp until a second takedown overwrites it with the second user', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id, adminEmail)).status).toBe(200)
      const first = await rawStampOf(live.id)
      expect(first?.by).toBe(adminEmail)
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      expect((await status('case-studies', live.id, false))._status).toBe('published')
      expect(await rawStampOf(live.id)).toEqual(first)
      expect((await adminUnpublish('case-studies', live.id, secondAdminEmail)).status).toBe(200)
      const second = await rawStampOf(live.id)
      expect(second).toMatchObject({ by: secondAdminEmail, userCollection: 'users', userId: String(secondAdminId), via: 'api' })
      expect(Date.parse(String(second?.at))).toBeGreaterThanOrEqual(Date.parse(String(first?.at)))
    })

    const NO_STAMP = { at: null, by: null, userCollection: null, userId: null, via: null }

    it('a publish over a live document stamps no takedown: a live edit, and publishDraft over a pending draft', async () => {
      const live = await liveStudy()
      expect(await rawStampOf(live.id)).toEqual(NO_STAMP)
      await payload.update({ collection: 'case-studies', data: { title: 'Live edit' }, draft: false, id: live.id })
      expect((await status('case-studies', live.id, false))._status).toBe('published')
      expect(await rawStampOf(live.id)).toEqual(NO_STAMP)
      const edit = await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Reviewed title' })
      expect(failed(edit.body), textOf(edit.body)).toBe(false)
      const { body, digest } = await dryRun('case-studies', live.id)
      expect(failed(body), textOf(body)).toBe(false)
      const done = await publish({ collection: 'case-studies', digest, id: live.id })
      expect(failed(done.body), textOf(done.body)).toBe(false)
      expect((await status('case-studies', live.id, false))._status).toBe('published')
      expect(await rawStampOf(live.id)).toEqual(NO_STAMP)
    })

    it('a live edit after a republish keeps the stamp of the real takedown, by and at unchanged', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      const stamp = await rawStampOf(live.id)
      expect(stamp).toMatchObject({ by: adminEmail, userCollection: 'users', userId: String(adminId), via: 'api' })
      expect(stamp?.at).toBeTruthy()
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      expect(await rawStampOf(live.id)).toEqual(stamp)
      await payload.update({ collection: 'case-studies', data: { title: 'Live edit' }, draft: false, id: live.id })
      expect((await status('case-studies', live.id, false))._status).toBe('published')
      expect(await rawStampOf(live.id)).toEqual(stamp)
    })

    it('a client cannot set the stamp on create or update, through the Local API or the MCP update tool', async () => {
      const forged = { at: '1999-01-01T00:00:00.000Z', by: 'forged@example.test', userCollection: 'users', userId: '999', via: 'api' }
      const created = await payload.create({
        collection: 'case-studies',
        data: { mcpTakedown: forged, slug: uniq('forged'), title: 'Forged' } as never,
        draft: true,
      })
      const nulls = { at: null, by: null, userCollection: null, userId: null, via: null }
      expect(await rawStampOf(created.id)).toEqual(nulls)
      await payload.update({
        collection: 'case-studies',
        data: { _status: 'draft', mcpTakedown: forged, title: 'Forged update' } as never,
        draft: false,
        id: created.id,
      })
      expect(await rawStampOf(created.id)).toEqual(nulls)
      const out = await call(secrets.all, 'updateCaseStudies', { id: created.id, mcpTakedown: forged, title: 'MCP forged update' })
      expect(failed(out.body), textOf(out.body)).toBe(false)
      expect(await rawStampOf(created.id)).toEqual(nulls)
    })

    it('hides the stamp from an MCP read even when the site renames the key user strategy to api-key', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      const stamp = await rawStampOf(live.id)
      expect(stamp?.by).toBe(adminEmail)
      renamedStrategy.on = true
      try {
        const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
        expect(failed(found.body), textOf(found.body)).toBe(false)
        expect(textOf(found.body)).toContain(`"id":${live.id},`)
        expect(textOf(found.body)).not.toContain('mcpTakedown')
        expect(textOf(found.body)).not.toContain(adminEmail)
      } finally {
        renamedStrategy.on = false
      }
      const admin = await restGet(live.id, await adminToken())
      expect(((await admin.json()) as { mcpTakedown?: Record<string, unknown> }).mcpTakedown).toMatchObject({ by: adminEmail })
    })

    it('hides the stamp from an MCP read by the request marker alone, with a neutral strategy label', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      const stamp = await rawStampOf(live.id)
      expect(stamp?.by).toBe(adminEmail)
      renamedStrategy.label = 'local-jwt'
      renamedStrategy.on = true
      try {
        const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
        expect(failed(found.body), textOf(found.body)).toBe(false)
        expect(textOf(found.body)).toContain(`"id":${live.id},`)
        expect(textOf(found.body)).not.toContain('mcpTakedown')
        expect(textOf(found.body)).not.toContain(adminEmail)
      } finally {
        renamedStrategy.on = false
        renamedStrategy.label = 'api-key'
      }
      const admin = await restGet(live.id, await adminToken())
      expect(((await admin.json()) as { mcpTakedown?: Record<string, unknown> }).mcpTakedown).toMatchObject({ by: adminEmail })
    })

    it('a non-draft PATCH with a null status over a live row takes it down and stamps it', async () => {
      const live = await liveStudy()
      const res = await REST_PATCH(config)(
        new Request(`${ORIGIN}/api/case-studies/${live.id}?depth=0`, {
          body: JSON.stringify({ _status: null }),
          headers: { authorization: `JWT ${await adminToken()}`, 'content-type': 'application/json' },
          method: 'PATCH',
        }),
        { params: Promise.resolve({ slug: ['case-studies', String(live.id)] }) },
      )
      const text = await res.clone().text()
      expect(res.status, text).toBe(200)
      expect((await status('case-studies', live.id, false))._status).not.toBe('published')
      expect(await rawStampOf(live.id)).toMatchObject({ by: adminEmail, via: 'api' })
    })

    it('keeps the stamp out of anonymous and MCP reads, shows it to an admin, and writes it for a writer who cannot read it', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      const anon = await restGet(live.id)
      expect(anon.status, await anon.clone().text()).toBe(200)
      expect(((await anon.json()) as Record<string, unknown>).mcpTakedown).toBeUndefined()
      const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
      expect(failed(found.body), textOf(found.body)).toBe(false)
      expect(textOf(found.body)).toContain(`"id":${live.id},`)
      expect(textOf(found.body)).not.toContain('mcpTakedown')
      const admin = await restGet(live.id, await adminToken())
      expect(admin.status, await admin.clone().text()).toBe(200)
      const adminDoc = (await admin.json()) as { mcpTakedown?: Record<string, unknown> }
      expect(adminDoc.mcpTakedown).toMatchObject({ by: adminEmail, via: 'api' })

      const target = await liveStudy()
      const writer = { _strategy: 'mcp-api-key', collection: 'users', email: 'writer@example.test', id: userId }
      const written = (await payload.update({
        collection: 'case-studies',
        data: { _status: 'draft' },
        draft: false,
        id: target.id,
        overrideAccess: false,
        user: writer as never,
      })) as unknown as Record<string, unknown>
      expect(written.mcpTakedown).toBeUndefined()
      expect(await rawStampOf(target.id)).toMatchObject({ by: 'writer@example.test', userId: String(userId), via: 'agent' })
    })

    /** What the admin edit view reads: the latest draft, admin user, access enforced. */
    const adminDraftRead = async (id: number | string) =>
      (await payload.findByID({
        collection: 'case-studies',
        depth: 0,
        draft: true,
        id,
        overrideAccess: false,
        user: { collection: 'users', email: adminEmail, id: adminId } as never,
      })) as unknown as { mcpTakedown?: RawStamp }

    it('the admin draft read shows no stamp on a live document after a draft save (the version row holds a false one)', async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: 'Draft only' }, draft: true, id: live.id })
      const versions = await payload.findVersions({ collection: 'case-studies', where: { parent: { equals: live.id } } })
      const latest = versions.docs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] as unknown as {
        version: { mcpTakedown?: RawStamp }
      }
      // The trap: the draft's own version row can carry a stamp of the draft save, not of a takedown.
      expect(await rawStampOf(live.id)).toEqual(NO_STAMP)
      const doc = await adminDraftRead(live.id)
      expect(doc.mcpTakedown, JSON.stringify(latest.version.mcpTakedown)).toEqual(NO_STAMP)
    })

    it('the admin draft read shows the main-row stamp of the real takedown after a republish and a draft save', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      const stamp = await rawStampOf(live.id)
      expect(stamp).toMatchObject({ by: adminEmail, via: 'api' })
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      await payload.update({ collection: 'case-studies', data: { title: 'Draft after republish' }, draft: true, id: live.id })
      const doc = await adminDraftRead(live.id)
      expect(doc.mcpTakedown).toEqual(stamp)
    })

    /** Counts raw main-row selects of the stamp while `fn` runs. */
    const countStampLookups = async (fn: () => Promise<unknown>) => {
      const original = payload.db.findOne
      let n = 0
      payload.db.findOne = ((args: { select?: Record<string, unknown> }) => {
        if (args.select && 'mcpTakedown' in args.select) n++
        return original.call(payload.db, args as never)
      }) as never
      try {
        await fn()
      } finally {
        payload.db.findOne = original
      }
      return n
    }

    it('the admin single-version read shows no stamp, though the stored snapshot carries the false draft-save one', async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: 'Draft only' }, draft: true, id: live.id })
      const user = { collection: 'users', email: adminEmail, id: adminId } as never
      const versions = await payload.findVersions({ collection: 'case-studies', where: { parent: { equals: live.id } } })
      const snapshots = versions.docs.filter((v) => (v.version as { mcpTakedown?: RawStamp }).mcpTakedown?.at)
      // #28: the draft save wrote a stamp into its version row; the main row has none.
      expect(snapshots.length).toBeGreaterThan(0)
      expect(await rawStampOf(live.id)).toEqual(NO_STAMP)
      for (const v of snapshots) {
        const one = await payload.findVersionByID({ collection: 'case-studies', depth: 0, id: v.id, overrideAccess: false, user })
        expect((one.version as { mcpTakedown?: RawStamp }).mcpTakedown).toEqual(NO_STAMP)
      }
    })

    it('a version-list read returns the stored snapshot and makes no stamp lookup', async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: 'Draft only' }, draft: true, id: live.id })
      const user = { collection: 'users', email: adminEmail, id: adminId } as never
      let docs: { version: { mcpTakedown?: RawStamp } }[] = []
      const lookups = await countStampLookups(async () => {
        docs = (
          await payload.findVersions({ collection: 'case-studies', overrideAccess: false, user, where: { parent: { equals: live.id } } })
        ).docs as never
      })
      expect(docs.some((v) => v.version.mcpTakedown?.at)).toBe(true)
      expect(lookups).toBe(0)
    })

    it('an anonymous or MCP read pays no main-row query for the stamp', async () => {
      const live = await liveStudy()
      const original = payload.db.findOne
      const wheres: unknown[] = []
      payload.db.findOne = ((args: { collection: string; select?: Record<string, unknown> }) => {
        if (args.select && 'mcpTakedown' in args.select) wheres.push(args.collection)
        return original.call(payload.db, args as never)
      }) as never
      try {
        expect((await restGet(live.id)).status).toBe(200)
        const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
        expect(failed(found.body), textOf(found.body)).toBe(false)
        expect(wheres).toEqual([])
        await restGet(live.id, await adminToken())
        expect(wheres).toEqual(['case-studies'])
      } finally {
        payload.db.findOne = original
      }
    })

    it('no MCP output path carries the stamp or a user identity', async () => {
      const live = await liveStudy()
      expect((await adminUnpublish('case-studies', live.id)).status).toBe(200)
      const stamp = await rawStampOf(live.id)
      expect(stamp?.by).toBe(adminEmail)

      const retiredPublish = await dryRun('case-studies', live.id)
      expect(failed(retiredPublish.body)).toBe(true)
      expectNoStampIdentity(textOf(retiredPublish.body), stamp)
      const retiredEdit = await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'An agent edits it' })
      expectNoStampIdentity(textOf(retiredEdit.body) + (retiredEdit.body.error?.message ?? ''), stamp)

      // Once the owner republishes it, the row still carries the stamp. Every later MCP answer must keep it out.
      await payload.update({ collection: 'case-studies', data: { _status: 'published' }, draft: false, id: live.id })
      expect(await rawStampOf(live.id)).toMatchObject({ by: adminEmail, userId: String(adminId) })
      const edited = await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Draft with a server stamp' })
      expect(failed(edited.body), textOf(edited.body)).toBe(false)
      expectNoStampIdentity(textOf(edited.body) + (edited.body.error?.message ?? ''), stamp)
      const dry = await dryRun('case-studies', live.id)
      expect(failed(dry.body), textOf(dry.body)).toBe(false)
      expectNoStampIdentity(textOf(dry.body), stamp)
      const found = await call(secrets.all, 'findCaseStudies', { limit: 100 })
      expect(failed(found.body), textOf(found.body)).toBe(false)
      expect(textOf(found.body)).toContain(`"id":${live.id},`)
      expectNoStampIdentity(textOf(found.body), stamp)
      const published = await publish({ collection: 'case-studies', digest: dry.digest, id: live.id })
      expect(failed(published.body), textOf(published.body)).toBe(false)
      expectNoStampIdentity(textOf(published.body), stamp)
    })

    it('a document that fails a validator added after it went live can still be taken down from the admin', async () => {
      const live = await liveStudy()
      tightened.on = true
      try {
        const res = await adminUnpublish('case-studies', live.id)
        expect(res.status, await res.clone().text()).toBe(200)
      } finally {
        tightened.on = false
      }
      expect((await status('case-studies', live.id, false))._status).toBe('draft')
      await expectGuarded(live.id)
    })

    it('a live document with a newer pending draft, even an invalid one, is retired by the admin unpublish', async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: '' }, draft: true, id: live.id })
      const res = await adminUnpublish('case-studies', live.id)
      expect(res.status, await res.clone().text()).toBe(200)
      expect((await status('case-studies', live.id, false))._status).toBe('draft')
      expect(await flagOf(live.id)).toBe(true)
      await expectGuarded(live.id)
      const valid = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: 'Pending' }, draft: true, id: valid.id })
      expect((await adminUnpublish('case-studies', valid.id)).status).toBe(200)
      expect(await flagOf(valid.id)).toBe(true)
      await expectGuarded(valid.id)
    })

    it('a real bulk REST unpublish retires the document, with and without unpublishAllLocales', async () => {
      for (const flag of [false, true]) {
        const live = await liveStudy()
        const res = await bulkUnpublish(live.id, flag)
        expect(res.status, await res.clone().text()).toBe(200)
        expect((await status('case-studies', live.id, false))._status).toBe('draft')
        expect(await flagOf(live.id)).toBe(true)
        await expectGuarded(live.id)
      }
    })

    it('restoring a draft version over a published document retires it', async () => {
      const live = await liveStudy()
      await payload.update({ collection: 'case-studies', data: { title: 'A draft' }, draft: true, id: live.id })
      const draftVersion = (
        await payload.findVersions({
          collection: 'case-studies',
          limit: 1,
          sort: '-updatedAt',
          where: { and: [{ parent: { equals: live.id } }, { 'version._status': { equals: 'draft' } }] },
        })
      ).docs[0]
      const res = await REST_POST(config)(
        new Request(`${ORIGIN}/api/case-studies/versions/${draftVersion?.id}`, {
          headers: { authorization: `JWT ${await adminToken()}`, 'content-type': 'application/json' },
          method: 'POST',
        }),
        { params: Promise.resolve({ slug: ['case-studies', 'versions', String(draftVersion?.id)] }) },
      )
      expect(res.status, await res.clone().text()).toBe(200)
      expect((await status('case-studies', live.id, false))._status).toBe('draft')
      expect(await flagOf(live.id)).toBe(true)
      await expectGuarded(live.id)
    })

    it('a draft save over a published document stays live, a never-published draft stays never', async () => {
      const live = await liveStudy()
      await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Draft on live' })
      expect(await standingOf(payload, 'case-studies', live.id)).toBe('live')
      expect((await status('case-studies', live.id, false))._status).toBe('published')
      const never = await payload.create({
        collection: 'case-studies',
        data: { slug: uniq('never'), title: 'Never' } as never,
        draft: true,
      })
      expect(await standingOf(payload, 'case-studies', never.id)).toBe('never')
      expect((await adminUnpublish('case-studies', never.id)).status).toBe(200)
      expect(await standingOf(payload, 'case-studies', never.id)).toBe('never')
    })

    it('the flag cannot be set from outside: a send of true on a never-published document or false on a retired one is overwritten', async () => {
      const never = await payload.create({
        collection: 'case-studies',
        data: { mcpEverPublished: true, slug: uniq('never'), title: 'Never' } as never,
        draft: true,
      })
      expect(await flagOf(never.id)).toBe(false)
      await call(secrets.all, 'updateCaseStudies', { id: never.id, mcpEverPublished: true, title: 'MCP sends true' })
      await payload.update({
        collection: 'case-studies',
        data: { mcpEverPublished: true, title: 'Sends true' } as never,
        draft: true,
        id: never.id,
      })
      expect(await flagOf(never.id)).toBe(false)
      expect(await standingOf(payload, 'case-studies', never.id)).toBe('never')
      // A non-draft write of the main row (still a draft status) is where an unguarded value would be persisted.
      await payload.update({
        collection: 'case-studies',
        data: { _status: 'draft', mcpEverPublished: true, title: 'Non-draft write sends true' } as never,
        draft: false,
        id: never.id,
        overrideAccess: true,
      })
      expect(await flagOf(never.id)).toBe(false)
      expect(await standingOf(payload, 'case-studies', never.id)).toBe('never')
      const id = await retired()
      await payload.update({
        collection: 'case-studies',
        data: { _status: 'draft', mcpEverPublished: false, title: 'Sends false' } as never,
        draft: false,
        id,
      })
      expect(await flagOf(id)).toBe(true)
      await call(secrets.all, 'updateCaseStudies', { id, mcpEverPublished: false, title: 'MCP sends false' })
      expect(await flagOf(id)).toBe(true)
    })

    it('backfillEverPublished flags published rows and documents with a published version, keeps updatedAt, and is idempotent', async () => {
      const setFlag = (id: number | string, value: boolean) =>
        payload.db.updateOne({ collection: 'case-studies', data: { mcpEverPublished: value }, id })
      // Pre-flag states: a published main row, a draft main row with a published version row, and a never-published draft.
      const published = await liveStudy()
      await setFlag(published.id, false)
      const taken = await retired()
      await setFlag(taken, false)
      const never = await payload.create({
        collection: 'case-studies',
        data: { slug: uniq('never'), title: 'Never' } as never,
        draft: true,
      })
      const updatedAt = async (id: number | string) =>
        ((await payload.db.findOne({ collection: 'case-studies', where: { id: { equals: id } } })) as { updatedAt?: string })?.updatedAt
      const stamps = { published: await updatedAt(published.id), taken: await updatedAt(taken) }
      // Until the backfill the guard falls back to the history, and the list finds the same document.
      expect(await standingOf(payload, 'case-studies', taken)).toBe('retired')
      expect(await ownerUnpublishedIds(payload, 'case-studies')).toContain(taken)
      for (let run = 0; run < 2; run += 1) {
        await backfillEverPublished(payload, 'case-studies')
        expect(await flagOf(published.id)).toBe(true)
        expect(await flagOf(taken)).toBe(true)
        expect(await flagOf(never.id)).toBe(false)
        // The backfill changes no modification date (a site's sitemap lastmod reads it).
        expect(await updatedAt(published.id)).toBe(stamps.published)
        expect(await updatedAt(taken)).toBe(stamps.taken)
      }
      expect(await standingOf(payload, 'case-studies', never.id)).toBe('never')
    })

    it('is not republished from here, even with a fresh draft on top', async () => {
      const id = await retired()
      expect((await status('case-studies', id, false))._status).toBe('draft')
      // A draft on top, written as the owner would in the admin (an MCP update is refused, see below).
      await payload.update({ collection: 'case-studies', data: { title: 'Retired, edited' }, draft: true, id })
      const { body } = await dryRun('case-studies', id)
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/unpublished by the owner on \d{4}-\d{2}-\d{2}; republish in the admin/)
      expect(failed((await publish({ collection: 'case-studies', digest: 'a'.repeat(64), id })).body)).toBe(true)
      expect((await status('case-studies', id, false))._status).toBe('draft')
    })

    it('an MCP update of a document the owner took down is refused, and adds no version', async () => {
      const id = await retired()
      const before = (await payload.findVersions({ collection: 'case-studies', where: { parent: { equals: id } } })).totalDocs
      const { body } = await call(secrets.all, 'updateCaseStudies', { id, title: 'An agent edits a retired study' })
      // The plugin's update tool reports a hook's refusal as text, so the proof is the text and the untouched history.
      expect(textOf(body) + (body.error?.message ?? '')).toMatch(/unpublished by the owner/)
      expect((await payload.findVersions({ collection: 'case-studies', where: { parent: { equals: id } } })).totalDocs).toBe(before)
    })

    it('a document that was never published, and a live one with a draft on top, are still editable over MCP', async () => {
      const created = await payload.create({
        collection: 'case-studies',
        data: { slug: uniq('never'), title: 'Never published' } as never,
        draft: true,
      })
      await call(secrets.all, 'updateCaseStudies', { id: created.id, title: 'Edited' })
      expect((await status('case-studies', created.id, true)).title).toBe('Edited')
      const live = await liveStudy()
      await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'First draft on live' })
      await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Second draft on live' })
      expect((await status('case-studies', live.id, true)).title).toBe('Second draft on live')
    })

    it('an MCP find does not list a document the owner took down, and lists the rest', async () => {
      const id = await retired()
      const mine = await liveStudy()
      const list = textOf((await call(secrets.all, 'findCaseStudies', { limit: 100 })).body)
      expect(list).not.toMatch(new RegExp(`"id":${id},`))
      expect(list).toMatch(new RegExp(`"id":${mine.id},`))
    })
  })

  describe('the dry run shows what the digest binds', () => {
    it('shows the whole text of a changed field, not its first 400 characters', async () => {
      const long = `${'Lead-in sentence. '.repeat(40)}The claim buried deep: it ships in two days.`
      const live = await livePost()
      await call(secrets.all, 'updatePosts', { id: live.id, blurb: long })
      const { body } = await dryRun('posts', live.id)
      expect(textOf(body)).toContain('The claim buried deep: it ships in two days.')
    })

    it('spells out array rows, each leaf with its path', async () => {
      const live = await livePost({ sections: [{ heading: 'One', text: 'Unchanged row.' }] })
      await call(secrets.all, 'updatePosts', {
        id: live.id,
        sections: [
          { heading: 'One', text: 'Unchanged row.' },
          { heading: 'Two', text: 'A new row with a claim: free for life.' },
        ],
      })
      const { body } = await dryRun('posts', live.id)
      const t = textOf(body)
      expect(t).toContain('sections[1].heading: (absent) -> "Two"')
      expect(t).toContain('sections[1].text: (absent) -> "A new row with a claim: free for life."')
      expect(t).not.toMatch(/\d+ item\(s\)/)
    })

    it('shows rich text in full, and a change only in formatting or links is still shown', async () => {
      const live = await livePost({ body: richText(para(text('Plain words.'))) })
      await payload.update({ collection: 'posts', data: { body: richText(para(text('Plain words.', 1))) }, draft: true, id: live.id })
      const { body } = await dryRun('posts', live.id)
      expect(textOf(body)).toMatch(
        /body: formatting or structure changed \(the text, links and embedded content are identical\): "Plain words\."/,
      )
      await payload.update({
        collection: 'posts',
        data: { body: richText(para(text('Plain words, now longer.'))) },
        draft: true,
        id: live.id,
      })
      expect(textOf((await dryRun('posts', live.id)).body)).toContain('"Plain words." -> "Plain words, now longer."')
    })
  })

  describe('rich text that carries more than text', () => {
    const block = (label: string) => ({ fields: { blockType: 'cta', id: 'b1', label }, format: '', type: 'block', version: 2 })

    it('shows what a block node carries, and never calls a changed one identical', async () => {
      const live = await livePost({ body: richText(para(text('Intro.')), block('Old label')) })
      await payload.update({
        collection: 'posts',
        data: { body: richText(para(text('Intro.')), block('Buy now, free for life')) },
        draft: true,
        id: live.id,
      })
      const t = textOf((await dryRun('posts', live.id)).body)
      expect(t).toContain('Buy now, free for life')
      expect(t).toContain('Old label')
      expect(t).not.toMatch(/are identical/)
    })
  })

  describe('wiring and writes over MCP', () => {
    it('refuses a listed collection that is not wired (no publishPin)', async () => {
      const note = await payload.create({ collection: 'unwired', data: { title: 'Unwired' }, draft: true })
      const { body } = await publish({ collection: 'unwired', dryRun: true, id: note.id })
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/not wired/)
    })

    it('refuses a listed collection that is not wired: no recordEverPublished, no field, a field with access, not last', async () => {
      const fake = (config: unknown) =>
        ({
          context: { mcpAccess: { posts: { update: true } } },
          payload: { collections: { posts: { config } }, config: {} },
          user: { id: 1 },
        }) as unknown as PayloadRequest
      const ok = {
        fields: [everPublishedField(), takedownField()],
        hooks: { beforeChange: [publishPin, recordEverPublished] },
        versions: { drafts: true, maxPerDoc: 0 },
      }
      const handler = makePublishDraft({ collections: ['posts'] })
      const dry = (c: unknown) => handler({ collection: 'posts', dryRun: true, id: 1 }, fake(c))
      await expect(dry({ ...ok, hooks: { beforeChange: [publishPin] } })).rejects.toThrow(/recordEverPublished/)
      await expect(dry({ ...ok, hooks: { beforeChange: [recordEverPublished, publishPin] } })).rejects.toThrow(/must be the last/)
      await expect(dry({ ...ok, fields: [] })).rejects.toThrow(/everPublishedField/)
      await expect(dry({ ...ok, fields: [{ ...everPublishedField(), type: 'text' }] })).rejects.toThrow(/everPublishedField/)
      await expect(dry({ ...ok, fields: [{ ...everPublishedField(), access: { update: () => false } }] })).rejects.toThrow(
        /field-level access/,
      )
      await expect(dry({ ...ok, fields: [everPublishedField()] })).rejects.toThrow(/takedownField/)
      await expect(dry({ ...ok, fields: [everPublishedField(), { ...takedownField(), type: 'text' }] })).rejects.toThrow(/takedownField/)
      await expect(
        dry({
          ...ok,
          fields: [
            everPublishedField(),
            { ...takedownField(), access: { ...(takedownField() as { access?: Record<string, unknown> }).access, update: () => false } },
          ],
        }),
      ).rejects.toThrow(/create or update access/)
      await expect(dry({ ...ok, fields: [everPublishedField(), { ...takedownField(), access: {} }] })).rejects.toThrow(/read access/)
      await expect(dry({ ...ok, fields: [everPublishedField(), { ...takedownField(), access: { read: () => true } }] })).rejects.toThrow(
        /read access/,
      )
    })

    it('refuses a listed collection with a capped version history (maxPerDoc)', async () => {
      const config = (maxPerDoc: number) => ({
        fields: [everPublishedField(), takedownField()],
        hooks: { beforeChange: [publishPin, recordEverPublished] },
        versions: { drafts: true, maxPerDoc },
      })
      const fake = (c: unknown) =>
        ({
          context: { mcpAccess: { posts: { update: true } } },
          payload: { collections: { posts: { config: c } }, config: {} },
          user: { id: 1 },
        }) as unknown as PayloadRequest
      const handler = makePublishDraft({ collections: ['posts'] })
      await expect(handler({ collection: 'posts', dryRun: true, id: 1 }, fake(config(100)))).rejects.toThrow(/maxPerDoc: 0/)
    })

    it('refuses a collection without drafts, and a localized one on a localized site', async () => {
      const fake = (config: unknown, root: unknown = {}) =>
        ({
          context: { mcpAccess: { posts: { update: true } } },
          payload: { collections: { posts: { config } }, config: root },
          user: { id: 1 },
        }) as unknown as PayloadRequest
      const handler = makePublishDraft({ collections: ['posts'] })
      const base = {
        fields: [everPublishedField(), takedownField()],
        hooks: { beforeChange: [publishPin, recordEverPublished] },
        versions: { drafts: true, maxPerDoc: 0 },
      }
      await expect(handler({ collection: 'posts', dryRun: true, id: 1 }, fake({ ...base, versions: false }))).rejects.toThrow(/no drafts/)
      const nested = {
        ...base,
        fields: [everPublishedField(), takedownField(), { type: 'array', fields: [{ type: 'text', name: 't', localized: true }] }],
      }
      await expect(
        handler({ collection: 'posts', dryRun: true, id: 1 }, fake(nested, { localization: { locales: ['en', 'de'] } })),
      ).rejects.toThrow(/localized fields/)
    })

    it('an MCP write cannot publish, with or without a draft-only hook', async () => {
      const created = await call(secrets.all, 'createRaw', { title: 'Raw' })
      expect(failed(created.body), textOf(created.body)).toBe(false)
      const id = (await payload.find({ collection: 'raw', draft: true, where: { title: { equals: 'Raw' } } })).docs[0]?.id as number
      const out = await call(secrets.all, 'updateRaw', { _status: 'published', draft: false, id, title: 'Raw published' })
      expect(textOf(out.body)).toMatch(/cannot publish/)
      expect((await status('raw', id, true))._status).toBe('draft')
      const live = await payload.create({ collection: 'raw', data: { title: 'Raw live', _status: 'published' } as never, draft: false })
      await call(secrets.all, 'updateRaw', { _status: 'published', draft: false, id: live.id, title: 'Raw live, edited' })
      expect((await status('raw', live.id, false)).title).toBe('Raw live')
    })

    it("a save between the tool's read and its write loses (the tool pins the draft it reviewed)", async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      // The gate saves a draft after the tool has read and before it writes.
      const { body } = await publish({ collection: 'posts', digest, id, touch: true })
      expect(failed(body)).toBe(true)
      expect(textOf(body)).toMatch(/changed while it was being published/)
      expect((await status('posts', id, false)).title).toBe('Live title')
      expect((await status('posts', id, false))._status).toBe('published')
    })
  })

  describe('a site gate on top of the lane', () => {
    it('the digest binds what the gate adds, and a gate cannot overwrite what the owner reviewed', async () => {
      const created = await payload.create({
        collection: 'case-studies',
        data: { slug: uniq('bound'), title: 'Bound' } as never,
        draft: true,
      })
      const seen = await publish({ collection: 'case-studies', dryRun: true, id: created.id, verification: { basis: 'own-experience' } })
      const digest = /Digest: ([0-9a-f]{64})/.exec(textOf(seen.body))?.[1] ?? ''
      const other = await publish({ collection: 'case-studies', digest, id: created.id, verification: { basis: 'linked-job' } })
      expect(failed(other.body)).toBe(true)
      expect(textOf(other.body)).toMatch(/changed since the dry run/)
      expect(failed((await publish({ collection: 'case-studies', digest, id: created.id })).body)).toBe(true)
      expect((await status('case-studies', created.id, true))._status).toBe('draft')
      for (const clobber of ['title', '_status']) {
        const out = await publish({ clobber, collection: 'case-studies', dryRun: true, id: created.id })
        expect(failed(out.body)).toBe(true)
        expect(textOf(out.body)).toMatch(/may not set/)
      }
    })

    it('a digest is bound to its document: the same content in another document does not carry over', async () => {
      const make = () => payload.create({ collection: 'case-studies', data: { slug: 'same-slug', title: 'Same' } as never, draft: true })
      const [a, b] = [await make(), await make()]
      const verification = { basis: 'own-experience' }
      const seen = await publish({ collection: 'case-studies', dryRun: true, id: a.id, verification })
      const digest = /Digest: ([0-9a-f]{64})/.exec(textOf(seen.body))?.[1] ?? ''
      const { body } = await publish({ collection: 'case-studies', digest, id: b.id, verification })
      expect(textOf(body)).toMatch(/changed since the dry run/)
      expect((await status('case-studies', b.id, true))._status).toBe('draft')
    })

    const bareStudy = async () => {
      const created = await payload.create({
        collection: 'case-studies',
        data: { slug: uniq('bare'), title: 'No basis yet' } as never,
        draft: true,
      })
      return { id: created.id, ...(await dryRun('case-studies', created.id)) }
    }

    it("the collection's own publish gate still decides: a draft with no basis is refused and stays a draft", async () => {
      const { digest, id } = await bareStudy()
      const { body } = await publish({ collection: 'case-studies', digest, id })
      expect(failed(body)).toBe(true)
      expect((await status('case-studies', id, true))._status).toBe('draft')
    })

    it('sets what the gate returns, only when given', async () => {
      const { id } = await bareStudy()
      const verification = { basis: 'documented-source', sourceNote: 'Service bulletin 12' }
      // The dry run takes the same gate arguments: what the gate adds is part of what the digest binds.
      const seen = await publish({ collection: 'case-studies', dryRun: true, id, verification })
      const digest = /Digest: ([0-9a-f]{64})/.exec(textOf(seen.body))?.[1] ?? ''
      const { body } = await publish({ collection: 'case-studies', digest, id, verification })
      expect(failed(body), textOf(body)).toBe(false)
      const live = (await status('case-studies', id, false)) as { _status: string; verification: Record<string, unknown> }
      expect(live._status).toBe('published')
      expect(live.verification.basis).toBe('documented-source')
      expect(live.verification.sourceNote).toBe('Service bulletin 12')
    })

    it('the dry run names what the publish will also set', async () => {
      const { id } = await bareStudy()
      const { body } = await publish({ collection: 'case-studies', dryRun: true, id, verification: { basis: 'own-experience' } })
      expect(textOf(body)).toContain('The publish will also set (in full):')
      expect(textOf(body)).toContain('verification.basis: "own-experience"')
    })

    it('refuses a documented source with no note, and does not overwrite a basis the draft carries', async () => {
      const { digest, id } = await bareStudy()
      expect(failed((await publish({ collection: 'case-studies', digest, id, verification: { basis: 'documented-source' } })).body)).toBe(
        true,
      )
      const live = await liveStudy()
      await call(secrets.all, 'updateCaseStudies', { id: live.id, title: 'Retitled' })
      const dry = await dryRun('case-studies', live.id)
      const forged = await publish({
        collection: 'case-studies',
        digest: dry.digest,
        id: live.id,
        verification: { basis: 'documented-source', sourceNote: 'Forged' },
      })
      expect(failed(forged.body)).toBe(true)
      expect((await status('case-studies', live.id, false)).title).toBe('Live study')
      expect(failed((await publish({ collection: 'case-studies', digest: dry.digest, id: live.id })).body)).toBe(false)
      const after = (await status('case-studies', live.id, false)) as { verification: { basis: string } }
      expect(after.verification.basis).toBe('own-experience')
    })

    it('is refused for a collection with no gate', async () => {
      const { id } = await pendingPost()
      const { digest } = await dryRun('posts', id)
      const { body } = await publish({ collection: 'posts', digest, id, verification: { basis: 'own-experience' } })
      expect(failed(body)).toBe(true)
      expect((await status('posts', id, false)).title).toBe('Live title')
    })
  })
})

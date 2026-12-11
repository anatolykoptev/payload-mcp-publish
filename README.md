# payload-mcp-publish

A reviewed publish lane for [`@payloadcms/plugin-mcp`](https://payloadcms.com/docs/plugins/mcp) 3 on Payload CMS. An agent writes
drafts over MCP; one draft at a time goes live through a `publishDraft` tool, after the owner has seen exactly what would change.
No code change, no deploy.

**Status:** pre-1.0. **Compatibility:** Payload `^3.93.0`, `zod ^3.25.50`, Node `^22.23.5 || ^24.22.3 || >=26.13.1`. ESM only.

## What it guards

- **Two steps.** `publishDraft { collection, id, dryRun: true }` changes nothing. It returns every field that differs from the
  live version, **both values in full** (long text is never cut, array rows are spelled out as `sections[1].heading`, rich text
  is shown as its text and a formatting- or link-only change is flagged), and a `digest`. The publish call passes that digest.
- **The digest binds the draft, the live version it was shown against, the collection and id, and what the site's gate will
  add to the write** (so the dry run takes the same gate arguments as the publish). The server recomputes it and refuses on any
  difference. The update itself re-checks, inside its transaction (`publishPin`), that the draft it builds on is the one
  digested, so a save between the check and the write loses.
- **The key's own scope.** The tool is unticked on every key (the plugin registers custom tools ticked), and a key also needs
  its own `update` box for the collection: the tool never widens a key.
- **A collection allowlist.** Only the collections you list can publish from here.
- **What the owner took down stays down.** A never-published and an unpublished document both have a draft main row, so the lane
  keeps a sticky per-document flag, `mcpEverPublished`, written in the same row write as the takedown (`lane.recordEverPublished`).
  A document whose main row is not published and whose flag is set is `retired`: `publishDraft` refuses it, **every MCP
  update of it is refused**, and `hideOwnerUnpublishedFromMcp` hides it from MCP reads. The owner republishes or edits it in the
  admin. The version history is not the record: Payload rewrites the latest version row in place on the admin's Unpublish, so a
  document published once can end up with no published row. The history is only the fallback for documents whose flag was never
  backfilled, which is why the lane also requires `versions.maxPerDoc: 0`. The same row write also carries a sticky
  `mcpTakedown` stamp — who last took the document down (`by`, `userCollection`, `userId`, `via`) and when (`at`) — as evidence
  for admins. The guard still reads only `mcpEverPublished`, and no MCP answer carries the stamp's actor or user id.
- **An MCP write never publishes.** `publishPin` refuses any MCP create or update whose data says `_status: 'published'`,
  whatever the site's draft-only hook does, so the stock update tool is not a second publish path.
- **A half-wired lane refuses.** Each call checks that the collection has drafts and carries `lane.publishPin`, `lane.recordEverPublished`, the `mcpEverPublished` field (with no field-level access) and the admin-only `mcpTakedown` group, an unlimited history (`versions.maxPerDoc: 0`), and refuses
  a collection with localized fields on a localized site (the diff and digest would cover one locale of several).
- **Only "not found" is "not found".** Access errors, TOTP refusals and database failures are reported as they are.
- **An optional site gate** (a verification basis the owner must state, a required source, a freshness rule) runs on the dry
  run and again on the publish.

## Use

```sh
pnpm add payload-mcp-publish
```

```ts
// src/plugins/mcp.ts
import { mcpPlugin } from '@payloadcms/plugin-mcp'
import { mcpPublishLane } from 'payload-mcp-publish'

export const lane = mcpPublishLane({
  collections: ['posts', 'pages', 'case-studies'],
  // The public URL of a published document, for the tool's answer. Optional.
  urlFor: (collection, doc) => `https://example.com/${collection === 'posts' ? 'blog' : collection}/${doc.slug}`,
})

export const mcp = mcpPlugin({
  collections: {
    posts: { enabled: { create: true, find: true, update: true } },
    // ...
  },
  // Stashes the key's resolved permissions so the tool can read the key's own `update` boxes.
  // Keep an override you already have: lane.overrideAuth(async (req, getDefault) => { ... })
  overrideAuth: lane.overrideAuth(),
  // publishDraft (and any custom tool of yours that a key must be granted) starts unticked.
  overrideApiKeyCollection: (collection) => lane.offByDefault({ ...collection /* your own access wrap */ }, ['ogCard']),
  mcp: { tools: [lane.tool] },
})
```

On every collection you listed, add the field and the hook:

```ts
fields: [
  lane.everPublishedField(), // hidden checkbox `mcpEverPublished`; no field-level access
  lane.takedownField(), // group `mcpTakedown`, shown read-only in the admin sidebar; readable only by admin users, never by MCP keys
  /* your fields */
],
hooks: { beforeChange: [lane.publishPin, lane.recordEverPublished] }, // recordEverPublished LAST: a later hook rebuilding `data` would drop the flag and the stamp
versions: { drafts: true, maxPerDoc: 0 }, // unlimited history: the fallback for unflagged documents needs every version
```

`recordEverPublished` sets the flag on every write of the main row: `true` once the row has been published, whatever a client
sends. It reads the main row before the write, so the unpublish's own write already carries `true`. Draft saves do not write
the main row, so they neither set nor clear it. Adding the field adds a column: generate a migration (`payload migrate:create`)
and backfill the flag once, for documents published before the flag existed: append the loop below to the same `up`, AFTER
the generated SQL that adds the column, and list exactly the lane collections:

```ts
import { backfillEverPublished } from 'payload-mcp-publish'

export async function up({ payload, req }: MigrateUpArgs) {
  for (const collection of ['posts', 'products']) await backfillEverPublished(payload, collection, { req })
}
```

A raw `payload.db.updateOne` that unpublishes bypasses the hook; that is out of scope. `backfillEverPublished` is idempotent: it flags every document whose main row is published or that has a published version row.

`recordEverPublished` also writes the whole `mcpTakedown` group in that same main-row write. When the pre-write main row was published and the write leaves it not published (an unpublish) it stamps the actor from the request (`by` is the user's email, else name; `via` is `agent-publish`, `agent`, `api`, `local` or `system`) and the time; on every other write (a publish or a live edit over a published row, a write over a row already down) it carries the prior stamp forward with explicit nulls, so a client cannot write or erase it. A draft save does not write the main row, so any stamp in its version row is ignored. The stamp is readable through Payload only for users of the admin auth collection and never for an MCP read (`req.payloadAPI === 'MCP'`, which plugin-mcp sets on the request every tool's `find` receives) or an API-key user, even when your `overrideAuth` renames the user's `_strategy` to `api-key`, because published documents are public. The retired-document refusal of `publishDraft` carries only the takedown date (`unpublished by the owner on YYYY-MM-DD; republish in the admin`), never the actor or a user id; without a stamp it keeps the undated refusal. The full stamp is server-side evidence through `takedownOf(payload, collection, id)`. The admin edit view shows it in the sidebar as "Last takedown" (by, via, at) once a stamp exists, and only to those who may read it. The display reads the stamp from the main row (a field-level `afterRead`, gated by the same read policy before any query, and skipped for list reads), not from the draft version row the admin edit view is fed by: a draft save over a live document writes a fresh stamp into that version row, which would otherwise read as a takedown of a live page. The admin's single-version view shows no stamp (a version snapshot's own stamp can be the false draft-save one, and Payload gives the hook no document id there); a version-history list read (`findVersions`) returns each version row's own stored snapshot stamp, which can be that false one.

Accepted limits: history starts when this version is deployed — there is no backfill of past takedowns; there is one stamp per document, the last takedown, not an event list; under concurrent edits of the same document attribution is best effort.

**Upgrading to 0.5.0.** Add `lane.takedownField()` to `fields` of every lane collection and generate a migration. The migration adds the group's columns to each collection's main table and `_v` versions table; do not backfill them. Apply the migration before the new app serves (the consumers' deploys run migrations before the app): the writer reads those columns when it carries a stamp forward. A lane collection without the field is refused by `publishDraft`.

**Upgrading from 0.1.0 to 0.4.0.** Nothing from the 0.1.0 wiring is removed. Add `lane.everPublishedField()` to `fields`, add
`lane.recordEverPublished` to `hooks.beforeChange`, set `maxPerDoc: 0`, and run `backfillEverPublished` from a migration. The
0.2.0 Claude Code hook is optional client setup. If you wired `lane.keepPublishedVersion` (0.3.x), remove it: it is gone. A
document the owner took down before the flag existed, with its published version row already overwritten, is unrecoverable:
neither the flag nor the backfill can tell it from a never-published one. Reconcile the known takedowns for each lane collection
before relying on the guard for them: delete them, have the owner republish and unpublish them again in the admin, or keep agents off
them.

The lane does not make writes drafts. Keep (or add) a draft-only `beforeOperation` hook for MCP requests, as your site
already has: it must let the lane's own publish through. That is automatic, because the lane's update runs without the MCP
`req`. A site that also lets the stock `update` tool publish with `{ _status: 'published' }` must remove that passthrough:
`publishPin` now refuses it. A draft-only hook must not rewrite reads that pass `overrideAccess: true` (the lane's own
checks read the live row that way, and so do IndexNow-style system reads).

Adding the tool adds a permission column to the API-key table: the same migration covers it.

### A site gate

```ts
mcpPublishLane({
  collections: ['posts'],
  gate: {
    parameters: {
      verification: z.object({ basis: z.enum(['own-experience', 'documented-source']), sourceNote: z.string().optional() }).optional(),
    },
    check: ({ args, draft }) => {
      const v = args.verification as { basis: string; sourceNote?: string } | undefined
      if (!v) return // nothing to add; the collection's own publish validation still decides
      if ((draft.verification as { basis?: string } | undefined)?.basis)
        return 'The draft already carries a basis; only the owner changes it.'
      return { data: { verification: v } } // merged into the publishing write
    },
  },
})
```

`check` returns a string to refuse, `{ data }` to merge fields into the publish, or nothing. Its `parameters` become tool
arguments (they may not be named `collection`, `global`, `id`, `digest`, `dryRun` or `publishAt`). The data is printed in full in the dry run, may
only fill fields the draft leaves empty, and can never set `_status` or a system field. For a global, `ctx.isGlobal` is true and
`ctx.collection` holds its slug.

### Globals

`mcpPublishLane({ collections, globals: ['site-hub'] })` lets `publishDraft` take `{ global: 'site-hub', dryRun: true }` in place of
`collection` and `id`. Each global needs drafts, `lane.publishPinGlobal` in `hooks.beforeChange` and an unlimited history
(`versions: { drafts: true, max: 0 }`). A global has no `mcpEverPublished` flag, so the owner-unpublished guard reads the version
history: a global whose main row is not published but which has a published version is refused ("republish it in the admin").
Payload can rewrite that version row on an admin Unpublish, so for a global the guard is best effort; the owner's approval of the
call is the gate.

### Scheduling

Add `lane.scheduleTool` to `mcp.tools` and `scheduleDraft` publishes a reviewed draft later, through Payload's own
`schedulePublish` job (`versions.drafts.schedulePublish: true` on the target; the jobs runner must be on, e.g. `jobs.autoRun`).
Same two steps and the same checks as `publishDraft`; the digest also binds `publishAt`, so the owner approves "this draft, at
this time". `scheduleDraft { collection, id, publishAt, dryRun: true }`, then again with `digest`. A gate's `data` (the owner's
stated basis) is saved to the draft before the job is queued, so a site that checks the draft when a job is queued sees it.

The queued job's input carries `pin`: the `updatedAt` of the draft the owner approved, in milliseconds since the epoch (the same
value `publishDraft` pins its write to; when a gate saved its data first, that saved draft's). Keep it with the job: a site's
schedule guard can compare it with the target's current draft (`findByID({ draft: true })`, or `findGlobal({ draft: true })` for a
global) and refuse a job whose draft moved after the approval, and at fire time the site compares it again and passes it as
`context.publishPin` on the fire-time update, so a draft that moved after the approval is refused. A site that drops `pin` from
the stored job loses this check, and an edit made after queueing would go live through the stock job. The gate's save is pinned the same way: if the draft
moved after `scheduleDraft` read it, the call is refused (409) and no job is queued.

The job publishes the latest draft when it fires, so a change after the owner approved would go live unreviewed. Put
`lane.scheduleLock` (or `lane.scheduleLockGlobal('slug')`) in `hooks.beforeChange` of every schedulable target: an MCP write to a
document with a pending job is refused until the owner cancels the schedule in the admin. A second schedule for the same target is
refused. `publishAt` needs an offset (`2026-12-11T09:00:00-08:00`), the key's user must pass the collection's own `update` access
(the job publishes on their behalf), and a global with no saved draft cannot be scheduled. If the owner takes the page down
after the agent scheduled it, the job's write is refused (409) instead of putting it back up; a schedule the owner made in the
admin may relaunch a page the owner took down. Payload's own schedule job runs the update under the scheduling user's access and flushes caches in the update's own
request scope; a site with a TOTP gate or a Next cache should check both (the job has no session).

The owner's approval of a schedule is as much an approval as a publish: add `mcp__<server>__scheduleDraft` to the same `ask` rule
that covers `publishDraft` (the session grant below covers `publishDraft` only). A target without `lane.scheduleLock` /
`lane.scheduleLockGlobal` in its `beforeChange` hooks is refused by `scheduleDraft`, since it could not keep its promise of a lock.

### Hide retired documents from MCP reads

```ts
import { hideOwnerUnpublishedFromMcp } from 'payload-mcp-publish'
access: {
  read: hideOwnerUnpublishedFromMcp('services', yourReadAccess)
}
```

## Owner approval in Claude Code

The digest proves the draft is the one that was shown. It is not consent. Claude Code can ask the owner before a
`publishDraft` call; there are two ways to set that up. Pick one (the server name is the one you gave the MCP server).

**Per call: an `ask` rule.** Every `publishDraft` call prompts the owner. In `~/.claude/settings.json`:

```json
"permissions": { "ask": ["mcp__<server>__publishDraft"] }
```

Without either, a key with the box ticked publishes unasked as soon as an agent has run a dry run. Keep one of the two.

**Once per session: the owner's Yes grants.** The owner answers the permission dialog of one `publishDraft` call with Yes; the
rest of that session's calls run without a prompt. The package ships the Claude Code side:

```sh
npx payload-mcp-publish claude-hook install                       # revoke phrases: publish-stop, stop publishing
npx payload-mcp-publish claude-hook install --revoke "pull the plug" --dry-run   # your own revoke phrase; --dry-run prints the diff only
npx payload-mcp-publish claude-hook uninstall
```

- **How it works.** A `PreToolUse` hook on `mcp__<server>__publishDraft` answers `allow` while the session has a fresh grant
  (24 hours by default). Otherwise it records the call's `tool_use_id` as pending and answers `ask`, so the owner gets the
  dialog; the reason tells them that a Yes approves `publishDraft` for the rest of the session and which phrase revokes it. A
  `PostToolUse` hook runs after the call: if its `tool_use_id` is the pending one the hook itself asked about, the owner said Yes,
  and the session is granted (an empty file named after the `session_id`). A `UserPromptSubmit` hook only **revokes**: a prompt
  containing a revoke phrase (case-insensitive substring, any language) deletes the grant. Nothing a prompt says can grant.
- **Why a typed phrase cannot grant.** `UserPromptSubmit` does not fire only for what the owner types: it also fires for
  scheduled tasks, `/loop`, a background subagent's report and messages from other sessions (see the hooks reference). A phrase
  quoted in any of those would have granted. A revoke phrase is safe in that direction: a spurious revoke only asks again.
- **Modes where nobody answers.** A call in `bypassPermissions` or `dontAsk` mode never grants (no human saw a dialog). In
  `auto` mode the hook's `ask` still reaches the human; this is an assumption about Claude Code's behaviour, so check it on your
  version before relying on it. A missing or malformed `session_id` or `tool_use_id` never allows and never grants.
- **What install changes** in `~/.claude/settings.json` (a timestamped backup first, written through a temp file and a rename, and
  refused if the file changed meanwhile; running it again changes nothing; every other key and hook stays): it registers the
  three hooks, adds `deny` rules `Edit(<grant dir>/**)` and `Edit(<hooks dir>/payload-mcp-publish-grant*)` (so the agent cannot
  edit the grants, the installed hook or its config), and removes the `permissions.ask` entries for `publishDraft`. It prints each
  change and the removed rules. `uninstall` reverses it: it removes what install added and **restores** the removed `ask` rules.
  Only `Edit` rules are added: the permissions reference matches file rules against the Edit tool family, so a `Write(path)` rule
  is inert. `--settings <path>` targets another file (the hook is copied to a `hooks/` folder next to it). The hook, its config
  (`payload-mcp-publish-grant.config.json`: `revokePhrases`, `maxAgeSeconds`, `grantDir`) and the state live in `~/.claude/hooks`
  and `~/.claude/state/publish-grants`.
- **Why the `ask` rules must go.** Claude Code evaluates `deny`, then `ask`, then `allow`, and a hook's `allow` never overrides an
  `ask` rule. While an `ask` rule for `publishDraft` exists, the prompt always appears and a grant cannot take effect. An `ask`
  rule that covers a whole server (`mcp__<server>`), or one in a project's `.claude/settings.json` or `settings.local.json`, has the same effect:
  install warns about it and leaves it alone.
- **Failure behaviour.** `PreToolUse` fails closed: its command ends in `|| exit 2`, and it sets `"onFailure": "block"` (Claude
  Code 2.1.295 or later, "Block the action when a hook fails" in the hooks reference), so a crash, an unreadable event, a missing
  `node` or a timeout blocks the call. On an older Claude Code the field is not honoured and only `|| exit 2` remains: a crash or
  unreadable event still blocks, a timeout does not. `UserPromptSubmit` and `PostToolUse` fail open (`|| exit 0`): a crash never
  blocks the owner's prompt, it only means no grant (or no revoke).

Security notes:

- The grant is the owner's Yes in the dialog for **one** call. It then covers `publishDraft` on **every** MCP server, and every
  subagent of that session, until it is revoked or `maxAgeSeconds` (24 hours) passes.
- Whatever answers the first prompt is the approver. If you configured another one (a `PermissionRequest` hook, the Agent SDK's
  `canUseTool`, `--permission-prompt-tool`), its Yes grants the session just as the owner's does. Install warns when a
  `PermissionRequest` group's matcher would match `publishDraft`.
- The dry run, the digest and showing the owner the diff still apply: the grant removes the prompt, not the review. Tell the agent
  to show the owner the dry-run diff before it publishes; the dialog of the first call is where the owner sees what the grant covers.
- The `deny` rules cover Claude's file-edit tools (`Edit` also covers `Write` and shell redirects such as `>` and `tee` that Claude
  Code recognises). They do not cover `touch`, `cp`, `node -e` or any other command run through `Bash`: unrestricted `Bash` can
  forge a grant file. That is no escalation beyond what unrestricted `Bash` already allows (it can run the CLI or edit the
  settings); sandbox `Bash` if you need the boundary.
- Publish-capable API keys stay the real boundary: the tool is unticked on every key and a key needs its own `update` box.

## Not covered

- The dry run shows the ids of uploads and relationships, not what they point at: a swapped image shows as a changed id.
  The owner opens it in the admin if the picture matters.
- Writes are not made drafts here (your draft-only hook does that), and the admin's document lock is not touched.
- A save that commits after the update has read its base and before it commits is the one window read-committed Postgres
  leaves; approving one document at a time makes it theoretical.
- Payload 4's plugin API is different; this package takes `mcp.tools` of plugin 3.

## Development

```sh
pnpm install
pnpm vitest run test/<file>   # scoped tests
make preflight                # lint, typecheck, test, build
```

The integration suite runs Payload on SQLite through the real `POST /api/mcp` route. `typescript` stays on 6.x: plugin-mcp
transpiles its tool schemas with it, and 7.x silently empties every create/update tool's fields.

Apache-2.0.

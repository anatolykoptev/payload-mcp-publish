# Changelog

## [0.8.1](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.8.0...v0.8.1) (2026-12-27)


### Bug Fixes

* **diff:** show a list that became empty or was unset in the dry run ([#41](https://github.com/anatolykoptev/payload-mcp-publish/issues/41)) ([7d83fbb](https://github.com/anatolykoptev/payload-mcp-publish/commit/7d83fbbbb58f215c8d8103e26ee6decd0c223886))

## [0.8.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.7.0...v0.8.0) (2026-12-11)


### Features

* **schedule:** pin the approved draft version in the queued job ([#38](https://github.com/anatolykoptev/payload-mcp-publish/issues/38)) ([6500001](https://github.com/anatolykoptev/payload-mcp-publish/commit/6500001e97ad1897e7e90ac8d9060a5352c95504))

## [0.7.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.6.0...v0.7.0) (2026-12-10)


### Features

* publish and schedule globals; scheduleDraft tool and the MCP schedule lock ([#32](https://github.com/anatolykoptev/payload-mcp-publish/issues/32)) ([ef6296f](https://github.com/anatolykoptev/payload-mcp-publish/commit/ef6296f2dae23d509ff93b0e45b693ee362e860d))

## [0.6.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.5.1...v0.6.0) (2026-11-29)


### Features

* show the last takedown in the admin sidebar, read from the main row ([#29](https://github.com/anatolykoptev/payload-mcp-publish/issues/29)) ([bec9419](https://github.com/anatolykoptev/payload-mcp-publish/commit/bec94194d14a8c3b1a301866f8d54cfb5c4f2947))

## [0.5.1](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.5.0...v0.5.1) (2026-11-29)


### Bug Fixes

* stamp a takedown only on the write that takes a published row down ([#26](https://github.com/anatolykoptev/payload-mcp-publish/issues/26)) ([1027943](https://github.com/anatolykoptev/payload-mcp-publish/commit/10279430261fc6560acbf26e70b5b8b2376d8575))

## [0.5.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.4.2...v0.5.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* every lane collection must add lane.takedownField() to its fields. The migration for that field adds the mcpTakedown group columns to each collection's main table and _v versions table; do not backfill the stamp. publishDraft refuses a lane collection without the field.

### Features

* stamp who took a document down, and when, on its main row ([#23](https://github.com/anatolykoptev/payload-mcp-publish/issues/23)) ([c629b95](https://github.com/anatolykoptev/payload-mcp-publish/commit/c629b95d9ca1f75bdaa3d2e11208e2e7c5811ad0))

## [0.4.2](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.4.1...v0.4.2) (2026-11-29)


### Bug Fixes

* **diff:** keep the ever-published flag out of the diff and the digest ([#21](https://github.com/anatolykoptev/payload-mcp-publish/issues/21)) ([0d30e93](https://github.com/anatolykoptev/payload-mcp-publish/commit/0d30e93871e2fdc05db69ca8d3b3f6074b37e56b))

## [0.4.1](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.4.0...v0.4.1) (2026-11-28)


### Bug Fixes

* **backfill:** keep each row's updatedAt ([#19](https://github.com/anatolykoptev/payload-mcp-publish/issues/19)) ([7303816](https://github.com/anatolykoptev/payload-mcp-publish/commit/7303816db815b6e1a135ba19d126cde903702766))

## [0.4.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.3.1...v0.4.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* add `lane.everPublishedField()` to `fields` and `lane.recordEverPublished` to `hooks.beforeChange` of every collection listed in `mcpPublishLane`, generate a migration for the new column and call `backfillEverPublished(payload, collection, { req })` in it; remove `lane.keepPublishedVersion` (and the `keepPublishedVersion` export), which no longer exists. A collection without the field or hook is refused by publishDraft.

### Features

* replace keepPublishedVersion with a sticky ever-published flag ([#16](https://github.com/anatolykoptev/payload-mcp-publish/issues/16)) ([ca2077a](https://github.com/anatolykoptev/payload-mcp-publish/commit/ca2077a12dbb6ef6b52e1b7380ecceaa7276a6e7))

## [0.3.1](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.3.0...v0.3.1) (2026-11-28)


### Bug Fixes

* **keep-published:** type the hook generically so typed collection configs accept it ([#13](https://github.com/anatolykoptev/payload-mcp-publish/issues/13)) ([7b6059c](https://github.com/anatolykoptev/payload-mcp-publish/commit/7b6059c14992768ecad18486f9f0475ee7431547))

## [0.3.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.2.0...v0.3.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* add `lane.keepPublishedVersion` to `hooks.beforeOperation` of every collection listed in `mcpPublishLane`; a collection without it is refused by publishDraft.

### Features

* keep the published version when the owner unpublishes ([#11](https://github.com/anatolykoptev/payload-mcp-publish/issues/11)) ([33911a9](https://github.com/anatolykoptev/payload-mcp-publish/commit/33911a9d7bd7a1c26323c8190a6db3651e553736))

## [0.2.0](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.1.3...v0.2.0) (2026-11-26)


### Features

* **claude:** once-per-session owner approval for publishDraft ([#7](https://github.com/anatolykoptev/payload-mcp-publish/issues/7)) ([fee08c2](https://github.com/anatolykoptev/payload-mcp-publish/commit/fee08c24f9de0dca36f335a4da24ee06e4d70715))

## [0.1.3](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.1.2...v0.1.3) (2026-11-26)


### Bug Fixes

* **release:** open release PRs with the release-bot App token so they get CI ([#6](https://github.com/anatolykoptev/payload-mcp-publish/issues/6)) ([9f29ff5](https://github.com/anatolykoptev/payload-mcp-publish/commit/9f29ff505c0a74c20732de04932b994d803f407b))
* **tool:** tell the caller gate arguments go on the dry run and the publish ([#4](https://github.com/anatolykoptev/payload-mcp-publish/issues/4)) ([ec3e587](https://github.com/anatolykoptev/payload-mcp-publish/commit/ec3e58780ac640d76165b4f701debdc5342421c9))

## [0.1.2](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.1.1...v0.1.2) (2026-11-26)


### Bug Fixes

* **release:** keep release-please's manifest out of the formatter ([7b2db69](https://github.com/anatolykoptev/payload-mcp-publish/commit/7b2db69d591e24190e96ecfe6dadc1ae00904fb3))

## [0.1.1](https://github.com/anatolykoptev/payload-mcp-publish/compare/v0.1.0...v0.1.1) (2026-11-26)


### Miscellaneous Chores

* release 0.1.1 ([c7afba8](https://github.com/anatolykoptev/payload-mcp-publish/commit/c7afba81343b219dca9d757b28cee28e3a40b3bf))

## 0.1.0 (2026-11-26)

First release: `mcpPublishLane` for Payload 3 with `@payloadcms/plugin-mcp` 3. `publishDraft` dry run with a full field diff and a content digest, publish only with the matching digest, the key's own update permission, an in-transaction pin against a save between review and publish, refusal of documents the owner unpublished (while their published version is still in the history), refusal of any other MCP publish path, optional publish gate.

# ADR-0019: Move the packages to the npm `@phenylene` scope, and rename `@phenyl/client` to `@phenylene/sync-client`

- Status: Accepted
- Date: 2026-12-21
- Related: ADR-0017 (Changesets and the `fixed` group), ADR-0018 (output as both ES modules and CommonJS)

## Context

- Until now the packages have been published as `@phenyl/<name>` (the npm org `phenyl`). That org belongs to the upstream maintainers,
  and this repository (a fork) has no permission to publish to it. The next release (5.0.0) will be published with the procedure of ADR-0017, but it cannot be published to `@phenyl/*`.
- The `@phenylene` scope has no packages, org or user on npm (as of 2026-12).
- 21 packages are to be published (the 17 existing ones, and `client` / `sync-core` / `react` / `devtools`, published for the first time in 5.0.0).
  In addition, there are 2 test-only `private` packages (`react-react18-tests` / `ts-consumer-tests`).
- `@phenyl/client` (the sync engine that does not use Redux) has never been published. Next to `http-client` / `websocket-client`,
  it reads like a transport package.
- `@phenyl/api-explorer` depends on the published 4.2.0 of `@phenyl/api-explorer-client`, which was frozen and removed from the workspace (ADR-0005).
- Some runtime identifiers contain the same string as a package name: `Symbol.for("@phenyl/utils/markedServerErrorJSON/error")` in `@phenyl/utils`.
  The other identifiers (`_PhenylMeta`, action types `phenyl/...`, error `type`s, `Symbol.for("phenyl.reduxConnection")`, etc.) do not contain the scope.
  The 4 `Symbol.for` keys (1 in utils, and `phenyl.reduxConnection` / `phenyl.reduxConnectRegistry` / `phenyl.reduxConnectAmbiguous` in redux) were
  added in this round of unpublished work, and do not exist in the published 4.x.

## Decision

- Move all packages to be published to the `@phenylene` scope. The suffix of each name is kept as is (`@phenyl/<name>` → `@phenylene/<name>`).
  The little-used `websocket-client` / `websocket-server` / `lambda-adapter` / `api-explorer` are also moved (to keep the `fixed` group in one scope).
  The `private` test packages are also moved into the same namespace (`@phenylene/react-react18-tests` / `@phenylene/ts-consumer-tests`).
- The unpublished `@phenyl/client` becomes `@phenylene/sync-client`. The directory stays `modules/client` (to preserve history and the paths in the docs).
  The subpath is `@phenylene/sync-client/in-memory`, and the root shims for resolution that does not read `exports` also stay `in-memory.js` / `in-memory.d.ts`.
- The version continues from 4.x as 5.0.0 (the `fixed` group, ADR-0017). On npm these are new packages, but the version shows that they are a migration
  from `@phenyl/*` 4.x. `.changeset/config.json` has `fixed: [["@phenylene/*"]]`.
- Runtime identifiers do not change. The storage format, the wire, action types and error `type`s are the same as in 4.x, so they can be combined as is
  with 4.x servers, clients and data. The `Symbol.for` keys have no counterpart in 4.x and are not subject to compatibility, but their strings are kept as they are
  (including `Symbol.for("@phenyl/utils/markedServerErrorJSON/error")`, so that the CommonJS and ES modules copies of 5.x agree on the same key.
  The reason is written in the code).
- `@phenyl/api-explorer-client` is not renamed (it is frozen, and is not published from this repository). `@phenylene/api-explorer` keeps depending on the published
  `@phenyl/api-explorer-client` 4.2.0. The `@phenyl` scope cannot be managed by us, so it is pinned to `4.2.0` rather than a range (`^4.2.0`). This dependency is the only `@phenyl/` left in the published manifests.
- `repository` (with `directory`) / `homepage` / `bugs` in `package.json` point to the fork (`github.com/tainakanchu/phenyl`).
  `author` / `contributors` are not changed.
- Publishing requires the npm org `phenylene`. A maintainer creates it before the first publication, and creates a team for releases (`docs/release.md`).

## Consequences

- Users need to replace the package names in their dependencies and imports (mapping table in `docs/migration.md`, "Package renames (npm scope)").
  Mixing `@phenyl/*` and `@phenylene/*` loads the same classes and React context twice, as separate packages.
- The `@phenyl/*` packages on npm are not updated from this repository. We cannot show users a deprecation message either
  (only the upstream maintainers can).
- All 21 will be published on npm for the first time. ADR-0017's cautions for "packages published for the first time" (`publishConfig.access: public`,
  granting the team permissions after publishing) apply to every package.
- The text of ADR-0001 to 0018 keeps the names of the time (`@phenyl/*`, `@phenyl/client`).

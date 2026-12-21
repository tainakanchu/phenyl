# ADR-0017: Move versioning and publishing from lerna-lite to Changesets, and give all packages a fixed version

- Status: Accepted
- Date: 2026-12-19
- Related: ADR-0005 (separating toolchain modernization; item 5, "Changesets"), ADR-0006 (pnpm workspace)

> Note (2026-12-21): from 5.0.0 the packages are published under the `@phenylene` scope (ADR-0019). The `@phenyl/*` names in the text are the names at the time; the current `fixed` group is `["@phenylene/*"]`, and `@phenyl/client` is `@phenylene/sync-client`. Publishing rights are held by the npm org `phenylene` (`docs/release.md`).

## Context

- Versioning and publishing were done with lerna-lite (`lerna publish`). `lerna.json` is in fixed mode (`"version": "4.2.0"`), and
  on publish only the packages that changed are raised to the shared version. As a result, the current package versions are split between
  4.2.0 (18 packages) and 4.1.0 (`interfaces` / `utils` / `rest-api`).
- The next release is a major (`migration.md`: ES2022 output and native classes, `engines.node >=20`, 201 for insertOne / insertMulti (D35),
  driver 7 for `@phenyl/mongodb`, etc.). The changes are collected in `migration.md`, but there are no per-package release notes (CHANGELOGs).
- `@phenyl/client` / `@phenyl/sync-core` / `@phenyl/react` / `@phenyl/devtools` are unpublished (they do not exist on npm). Their `package.json`
  versions are aligned to 4.2.0 within the repository, and they are not `private` but have `publishConfig.access: public`. `@phenyl/redux` is published (4.2.0).
  `@phenyl/redux` depends on `@phenyl/client`, and `@phenyl/react` / `@phenyl/devtools` use the same sync engine via `@phenyl/client`.
- All internal dependencies are `workspace:^`. They must be replaced with real version ranges on publish (`pnpm publish` replaces them).
- There are no `peerDependencies` between internal packages (only on external packages such as `react`).
- lerna-lite brought in vulnerable `tar` / `glob` / `minimatch` via `@npmcli/arborist` / `pacote` / `node-gyp`,
  which were held down with `overrides` in `pnpm-workspace.yaml`. Also, the root `publish` script was `lerna publish`, so
  the setup recursed when lerna ran the root `publish` lifecycle.

## Decision

### Use Changesets

Use `@changesets/cli` 3.x. A PR that makes a change adds `.changeset/*.md` (target packages, kind of bump, user-facing description);
at release time `changeset version` updates the `package.json` versions and each package's `CHANGELOG.md`, and `changeset publish`
publishes the unpublished versions. Release notes are reviewed in the same PR as the change, and per-package CHANGELOGs are kept.

### Put all packages in one `fixed` group

`fixed: [["@phenyl/*"]]` in `.changeset/config.json`. If any one package in the group is bumped, all packages in the group are published with the same
version (packages without changes are raised too).

- **Existing packages**: keep "one version for all packages", the same as lerna's fixed mode. The existing assumption that users just need to align `@phenyl/*`
  on the same version does not change. Unlike lerna, packages without changes are raised too, so the 4.1.0 / 4.2.0 split is resolved in the next release.
- **New packages** (`client` / `sync-core` / `react` / `devtools`) also go into the same group. `@phenyl/redux` and `@phenyl/react`
  share the same `@phenyl/client` engine, and `migration.md` also assumes they are "published in the same release". With a separate version line,
  users would need to look up in a table which `@phenyl/client` can be combined with which `@phenyl/redux`. The first publication will be
  **5.0.0** (a major from 4.2.0), the same as the existing packages. Starting from 0.x or 1.0.0 is not adopted because of the combination problem above.
- **Why not independent versions**: dependencies between packages are dense (almost all packages depend on `interfaces` / `utils`), and
  a single fix often spans several packages. With independent versions, cascading bumps via `updateInternalDependencies` would scatter
  per-package versions, making it harder, not easier, to check combinations.
- **Why not `linked`**: `linked` raises only the packages that changed (close to lerna's fixed mode), but packages that were not raised
  stay at old versions, so it does not guarantee "aligned on the same version".

The cost of a fixed group: even a patch to one package publishes all packages (more versions on npm, and users get update notifications for all packages).
Also, a major on any one of them makes all packages major. At the current release frequency, this was judged not to be a problem.

### Other settings

| Setting | Value | Reason |
|---|---|---|
| `baseBranch` | `phenylene-master` | The development branch. The base against which `changeset status` / `changeset add` detect changes |
| `changedFilePatterns` | `src/**`, `*.js`, `*.d.ts` | Limit "packages that changed" to changes in the package's published sources (`src/` and the shims directly under it). Changes only to tests, READMEs or `package.json` do not require a changeset (e.g. Renovate devDependencies updates. For dependency changes that affect users, write a changeset by hand) |
| `access` | `public` | Scoped packages default to restricted. Also consistent with `publishConfig.access: public` in each `package.json` |
| `updateInternalDependencies` | `patch` | Update the dependent's range even when the dependency is raised by a patch (the default. Within a fixed group, everything always has the same version) |
| `privatePackages` | `{ version: false, tag: false }` | `@phenyl/react-react18-tests` (`private`, test-only) matches `@phenyl/*`, but gets no version and no tag |
| `changelog` | `@changesets/cli/changelog` | The built-in generator. No GitHub API or token needed |
| `commit` | `false` | The result of `changeset version` is committed after a human checks it |

`modules/api-explorer-client` is excluded from the workspace in `pnpm-workspace.yaml`, so it is not covered by Changesets either
(it stays at the published 4.2.0; `@phenyl/api-explorer` keeps depending on it).

### Replacing `workspace:^`

`changeset publish` detects the package manager, and with pnpm runs `pnpm publish` in each package. `pnpm publish` (and `pnpm pack`)
replace `workspace:^` with `^x.y.z` of the version being published. `changeset version` leaves `workspace:^` as is.

### Scripts

- `pnpm changeset`: adds a changeset.
- `pnpm version-packages`: `changeset version` followed by `pnpm install --lockfile-only` (to align the versions in the lockfile).
- `pnpm release`: `scripts/check-release.mjs` (checks that there are no unconsumed changesets and that all packages have the same version, because publishing cannot be undone) → `pnpm clean` → `pnpm turbo run build --force` → `changeset publish`. `tsc` does not remove the output of deleted sources, so
  before publishing, always delete `lib/` and then build (without using turbo's cache).
- Remove lerna-lite (`@lerna-lite/{cli,publish,run}`) and `lerna.json`. `lerna run watch --parallel` is replaced with `pnpm -r --parallel run watch`, and
  the root `publish` script with `release` (no script named `publish` at the root).
- Remove the `overrides` in `pnpm-workspace.yaml` that existed only for lerna-lite.

### Publish manually

Automatic publishing by GitHub Actions (changesets/action's release PR and publish) is not introduced. CI only runs `changeset status --since=origin/<base>` on pull requests,
failing PRs that change published sources without a changeset. Publishing is done by a maintainer with permissions on the npm org,
who runs `pnpm release` locally (the procedure is in `docs/release.md`). npm provenance can only be attached when publishing from a CI with OIDC, such as GitHub Actions,
so manual publishing does not get it. This will be considered when moving to publishing from CI.

## Consequences

- PRs that make changes include a changeset describing the user-facing change (not needed for changes that do not affect packages, or use `changeset add --empty`).
  CHANGELOGs are generated from them.
- In the next release, all 21 packages become 5.0.0, and the 4 new packages are published for the first time.
- Even a single change raises the version of all packages. If a package is to be made independent in the future, write a new ADR that removes it from `fixed`.
- lerna-lite and its transitive dependencies (and the overrides holding them down) go away.

# Release procedure

Versioning and publishing are done with [Changesets](https://changesets.dev) (ADR-0017). All public (non-private) `@phenylene/*` packages are
in one `fixed` group and are always published with the same version. Publishing is manual (there is no automatic publishing from GitHub Actions).

## PRs that make changes: write a changeset

A PR that makes a user-visible change (public API, behavior, types, distributed artifacts, runtime requirements) adds a changeset.

```bash
pnpm changeset
```

Select the target packages and the kind of bump (major / minor / patch), and write a description for users. This creates `.changeset/<name>.md`; include it in the PR.
Write the description in English (it goes into each package's `CHANGELOG.md` as is). For a breaking change, write what changes and what users need to do,
and put the details in `docs/migration.md` and refer to it.

- List the packages that actually change. Because of the `fixed` group, if any one of them is major, all packages become major.
- Not needed for changes to tests, documentation or CI only.
- Changes to dependencies (`dependencies` / `peerDependencies`) also affect users. CI does not check changes to `package.json`, so write a changeset yourself if needed.

CI (the `changeset` job, pull requests only) fails if a PR that changes the published sources of a package (`changedFilePatterns` in `.changeset/config.json`:
each package's `src/**` and the `*.js` / `*.d.ts` directly under it) has no changeset. For a change that does not need a release,
add an empty changeset with `pnpm changeset add --empty`. You can check locally as follows (add `--since` if you do not have `phenylene-master` locally).

```bash
pnpm changeset status --since=origin/phenylene-master --verbose
```

## Publishing permissions (including one-time checks)

- **Before the first publish, a maintainer creates the npm org `phenylene`** (the `@phenylene` scope is determined by the org's name. As of 2026-12,
  npm has neither an org nor a user named `phenylene`). The person who creates it becomes the org's owner. Invite the people who publish to the org, create a team for releases
  (`<release-team>` below; the org decides the name) and add them to it. The org of the `@phenyl` scope belongs to the upstream maintainers,
  and this repository does not publish to it (ADR-0019).
- You must be a member of the npm org `phenylene` and be in the `<release-team>` team. Enable 2FA on your npm account
  (an OTP is requested when publishing).
  ```bash
  npm whoami
  npm team ls phenylene:<release-team>
  ```
- For **packages not yet on npm** (in 5.0.0, all of `@phenylene/*`; packages renamed from the 4.x `@phenyl/*` are also published as new packages),
  the person publishing needs permission to create packages in the `@phenylene` scope (org member or higher). After the first publish, grant the team write access
  (per package).
  ```bash
  npm access grant read-write phenylene:<release-team> @phenylene/sync-client
  npm access list collaborators @phenylene/sync-client
  ```
- The first publish of a scoped package is restricted (paid private) by default. Packages are published as public via `publishConfig.access: "public"` in each `package.json` and
  `access: "public"` in `.changeset/config.json`. When adding a new package, always write `publishConfig.access`.
  Add `"private": true` to packages that are not published, such as test-only ones (Changesets does not version them).

## Procedure

### 1. The version bump PR

```bash
git switch phenylene-master && git pull
pnpm install --frozen-lockfile
pnpm changeset status --verbose        # check the versions to be published
git switch -c release/<version>
pnpm version-packages                  # changeset version + pnpm install --lockfile-only
```

`changeset version` consumes `.changeset/*.md` and updates `version` in each `package.json` and `CHANGELOG.md`
(`workspace:^` dependencies are left as they are). Review the diff (that all packages have the same version, and the CHANGELOG contents), commit it,
and merge the PR into `phenylene-master`.

### 2. Publishing

Do this on `phenylene-master` after the merge.

```bash
git switch phenylene-master && git pull
pnpm install --frozen-lockfile
pnpm changeset publish-plan            # packages and versions to be published (only those not on npm). Changes nothing
pnpm release                           # check:release → pnpm clean → turbo build --force → changeset publish
```

- **Publishing to npm cannot be undone** (even after unpublishing, the same version can never be used again). `pnpm release` first uses `scripts/check-release.mjs`
  (can also be run with `pnpm check:release`) to verify that no unconsumed changesets (`.changeset/*.md`; not checked while in prerelease mode, `.changeset/pre.json`)
  remain and that all non-`private` packages have the same version, and if these are not met it stops without doing anything.
  This is because running it before merging the result of `pnpm version-packages` would publish the unpublished packages (before 5.0.0, all of `@phenylene/*`) with their current 4.x versions.
  Do not bypass this check by running `changeset publish` directly.
- `pnpm release` deletes `lib/` and then builds without the turbo cache (because `tsc` does not delete the output of deleted sources).
- `changeset publish` runs `pnpm publish` in each package and replaces `workspace:^` with `^<version being published>`. It skips versions
  already on npm, so if it fails partway, just run the same command again.
- The OTP is asked for interactively. To pass it in advance, use `pnpm release --otp <code>` (it is passed to the final `changeset publish`).
- A git tag (`@phenylene/<name>@<version>`) is created locally for each package that was published successfully. Push them with `git push --follow-tags`, and
  create a GitHub Release if needed.

### Pre-publish check (dry run)

To check the contents of the tarballs without sending anything to npm:

```bash
pnpm clean && pnpm turbo run build --force
pnpm changeset pack --out-dir /tmp/phenyl-pack   # pack the packages to be published into tarballs with pnpm pack
tar -xOf /tmp/phenyl-pack/packages/phenylene-redux-<version>.tgz package/package.json   # check that workspace:^ has been replaced
pnpm publish -r --dry-run --no-git-checks          # pnpm's list of files to be published
```

### Prerelease (optional)

To let people try new packages first, you can publish to a dist-tag such as `next` in prerelease mode.

```bash
pnpm changeset pre enter next
pnpm version-packages                  # 5.0.0-next.0, etc.
pnpm release                           # publish with dist-tag next
pnpm changeset pre exit                # exit before the stable release
```

## Provenance (optional)

npm provenance (a signed attestation of which source and build a package was published from) can only be attached when publishing from CI with OIDC, such as GitHub Actions.
It is not attached when publishing from a local machine (the current procedure), so `publishConfig.provenance` is not set (setting it makes publishing from a local machine fail).
To publish from CI, give the workflow `permissions: id-token: write` and run `changeset publish` with `NPM_CONFIG_PROVENANCE=true`
(or npm trusted publishing). An automatic publishing workflow was deferred in ADR-0017, so introducing one is to be decided in a new ADR.

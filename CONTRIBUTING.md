# Contributing
Why don't you make Phenyl better with your issue reports and pull requests? We're open to any contributions.

## Reporting Issues
- bugs
- requests for improvement
- questions

Currently, you can post any types of issues.
Please check [Issue tracker](https://github.com/tainakanchu/phenyl/issues) first to make sure your issue hasn't already been reported.

# Development
## Preparing environment for development
1. Fork, then clone the repository
2. Install the dependencies
3. Prepare monorepo settings

### Clone the repository
```bash
git clone https://github.com/your-username/phenyl.git
```

### Setting up Node.js version management with asdf
We highly recommend you to use [asdf](https://asdf-vm.com/) to manage node versions.
To install asdf, please refer to the [asdf installation guide](https://asdf-vm.com/guide/getting-started.html).

After installing asdf, please install the following plugins.
```bash
asdf plugin-add nodejs
asdf plugin-add pnpm
asdf install
```

Development uses the Node.js version in `.node-version` / `.tool-versions` (Node.js 26). Node.js 25+ no longer ships corepack, so if you don't use asdf, install pnpm (the version pinned by `packageManager` in `package.json`) with `npm install -g pnpm@12.29.0`.

The published packages themselves support Node.js 20 and later (`engines.node` is `>=20`).

> [!NOTE]
> If you cannot install asdf to your environment, please ensure you use the same versions specified in `.tool-versions`.

### Using Nix (alternative to asdf)
If you use [Nix](https://nixos.org/) with flakes enabled, `flake.nix` provides a development shell with Node.js 26, pnpm and MongoDB (`mongod` and `mongosh`, needed by the `@phenylene/mongodb` tests):

```bash
nix develop            # or `direnv allow` once, with nix-direnv (see .envrc)
pnpm install && pnpm build
pnpm test              # includes @phenylene/mongodb
```

MongoDB Community Server is SSPL-licensed, so it is unfree in nixpkgs; the flake allows only that package. It is not in the public binary cache, so the first `nix develop` downloads the official binaries from fastdl.mongodb.org.

`nix develop` comes with the newest MongoDB in nixpkgs (8.3). To run the `@phenylene/mongodb` tests against the release series MongoDB Atlas runs, use the dev shell of that series (pinned official binaries, see `mongodbSeries` in `flake.nix` and [ADR-0013](docs/adr/0013-staged-mongodb-driver-upgrade.md)):

```bash
nix develop .#mongodb-6_0 --command pnpm turbo run test --filter=@phenylene/mongodb   # MongoDB 6.0.x (Linux only)
nix develop .#mongodb-7_0 --command pnpm turbo run test --filter=@phenylene/mongodb   # MongoDB 7.0.x
nix develop .#mongodb-8_0 --command pnpm turbo run test --filter=@phenylene/mongodb   # MongoDB 8.0.x
nix develop .#mongodb-8_3 --command pnpm turbo run test --filter=@phenylene/mongodb   # same as `nix develop`
```

Each shell sets `PHENYL_EXPECTED_MONGODB_VERSION`, and the tests fail if the `mongod` they talk to is another version (e.g. one already listening on port 27017). To move a series to a newer patch release, take the version and the sha256 of each `fastdl.mongodb.org` tarball from <https://downloads.mongodb.org/full.json> and convert it with `nix hash convert --hash-algo sha256 --to sri <hex>`.
Supported systems: x86_64-linux, aarch64-linux, aarch64-darwin (nixpkgs 26.11 dropped x86_64-darwin).

### Install the dependencies
```bash
cd phenyl
pnpm install
pnpm build
```

`pnpm install` resolves all the external/internal dependencies of every module (internal ones are linked with the `workspace:` protocol).
It no longer builds the modules; run `pnpm build` once afterwards, because modules import each other's compiled `lib/`.

`modules/api-explorer-client` is frozen and excluded from the workspace; `@phenylene/api-explorer` uses the published `@phenyl/api-explorer-client`, pinned to 4.2.0 (we do not control the `@phenyl` scope).

## Testing

After preparing monorepo settings, run the test to make sure your environment is normally built.

```bash
pnpm test
```
`@phenylene/mongodb` starts a local `mongod` (single-node replica set on port 27017) for its tests and stops it afterwards (`modules/mongodb/test/scripts/run-tests.sh`). To use an already running MongoDB instead, set `MONGODB_URL`, e.g. `MONGODB_URL=mongodb://localhost:27017 pnpm test`; the script then starts no `mongod`.

CI runs these tests the same way as the Nix dev shell: the `test (@phenylene/mongodb, MongoDB <series>, Nix)` jobs (a matrix over MongoDB 6.0, 7.0, 8.0 and 8.3) install Nix, enter the dev shell of their series (Node.js, pnpm and mongodb-ce pinned by `flake.nix` / `flake.lock`) and run

```bash
nix develop .#mongodb-7_0 --command pnpm turbo run test --filter=@phenylene/mongodb
```

with `MONGODB_URL` unset, so the test script starts `mongod` from the flake. The Nix store is cached between runs, one cache per series (mongodb-ce is unfree and not in the public binary cache). The other packages are tested by the regular Node.js matrix jobs.

When your test failed, in most cases it's because you don't have `mongod` command.
Use the Nix development shell above, or install it like the following way and retry the test.

```bash
# This example is for Mac users
brew tap mongodb/brew
brew install mongodb-community
```

## Lint and format
Linting uses [oxlint](https://oxc.rs/docs/guide/usage/linter) (rules in `.oxlintrc.json`; packages that do not pass the full rule set yet use `.oxlintrc.ts-comments.json`, which only enforces the rule below). `pnpm lint` only reports; it never rewrites files.

`// @ts-ignore` is not allowed, and `// @ts-nocheck` needs a description (`typescript/ban-ts-comment`; the only one is a frozen legacy copy used by a differential test). Fix the type instead; where a suppression is really needed (for example a test that passes invalid input on purpose), use `// @ts-expect-error` followed by the reason.

```bash
pnpm lint       # check
pnpm lint:fix   # apply oxlint's automatic fixes
```

Formatting uses Prettier 3 (options in `.prettierrc.js`). It covers the TypeScript and JavaScript sources (`**/*.{ts,tsx,mts,cts,js,mjs,cjs}`) except the files in `.gitignore` (such as `lib/`) and `.prettierignore` (the frozen `modules/api-explorer-client` and the frozen legacy copy in `modules/redux/test/differential/legacy`). Markdown, JSON and YAML files are not formatted. CI runs `pnpm format:check` in the `lint` job.

```bash
pnpm format:check   # check
pnpm format         # rewrite
```

Commits that only reformat the tree are listed in `.git-blame-ignore-revs`. GitHub's blame view skips them; for `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once. Keep such commits free of other changes, and add their full hash to the file in a follow-up commit.

## Compilation

```
pnpm build
```

This command generates, from `src/**/*.ts` (`scripts/build-package.mjs`, ADR-0018):

- `lib/**/*.js` and `lib/**/*.d.ts`: CommonJS, loaded by `require` (`main`, `types`).
- `lib/esm/**`: ES modules, loaded by `import` (`module`), with a `{"type":"module"}` `package.json`. For `@phenylene/sync-client`, `@phenylene/react` and `@phenylene/redux`, which hold module-level state, `lib/esm` only has entry points that re-export the CommonJS build, so that both formats share one instance (`SINGLE_INSTANCE` in `scripts/packages.mjs`; add a package there if it starts holding module-level state).

Relative imports in `src` name the emitted file (`./engine.js`, `./dir/index.js`), as ES modules require. A new entry point needs an `exports` entry of the same shape as the existing ones (`import` and `require` conditions, each with `types` and `default`).

The checks of the published output (run in CI's `type-check` job):

```
pnpm check:dts      # the published declarations compile without skipLibCheck
pnpm check:exports  # every entry point loads with require() and import(), with the same exports
pnpm check:pack     # packed tarballs: no sources or tests, every declared path, @arethetypeswrong/cli
```

`@phenylene/ts-consumer-tests` (run by `pnpm test`) compiles a TypeScript consumer under the node10, node16 and bundler module resolutions.

## Changesets

Versioning and publishing use [Changesets](https://changesets.dev). A pull request that changes something users can see (public API, behavior, types, the published files, runtime requirements) must include a changeset:

```bash
pnpm changeset
```

Pick the packages and the bump type (major / minor / patch) and describe the change for users, in English; it becomes their `CHANGELOG.md` entry. Commit the generated `.changeset/*.md` file with your change. For breaking changes, say what changed and what users have to do, and put the details in `docs/migration.md`. Changes to tests, docs or CI only need no changeset. CI (the `changeset` job, on pull requests) fails when a pull request changes a package's published sources (`changedFilePatterns` in `.changeset/config.json`: `src/**` and the `*.js` / `*.d.ts` files at the package root) without a changeset; add an empty one with `pnpm changeset add --empty` if the change needs no release. Dependency changes in `package.json` are not checked, so add a changeset yourself when they affect users. Check locally with `pnpm changeset status --since=origin/phenylene-master`.

All published `@phenylene/*` packages form one `fixed` group and are always released with the same version (see [ADR-0017](docs/adr/0017-changesets-fixed-versioning.md)), so a major changeset for one package makes the next release a major for all of them.

## Release

**Must be a member of the release team (`<release-team>` below; the maintainer names it) of the `phenylene` npm organization.** This fork publishes its packages under the `@phenylene` scope (nothing has been published there yet); the `@phenyl` scope belongs to the upstream maintainers ([ADR-0019](docs/adr/0019-phenylene-npm-scope.md)). Before the first publish, the maintainer must create the `phenylene` npm organization (it does not exist yet) and the release team. Publishing is done by hand; there is no automated release workflow. The full procedure (in Japanese) is in [docs/release.md](docs/release.md).

1. Version the packages in a pull request:
   ```bash
   git switch phenylene-master && git pull && pnpm install --frozen-lockfile
   pnpm changeset status --verbose   # the versions that will be released
   git switch -c release/<version>
   pnpm version-packages             # changeset version + pnpm install --lockfile-only
   ```
   Review the bumped versions and `CHANGELOG.md` files, commit, and merge the pull request into `phenylene-master`.
2. Publish from the merged `phenylene-master`:
   ```bash
   npm whoami                        # an account in the npm organization, with 2FA
   pnpm changeset publish-plan       # what will be published (read-only)
   pnpm release                      # check:release, pnpm clean, turbo build --force, changeset publish
   git push --follow-tags            # the @phenylene/<name>@<version> tags created by changeset publish
   ```
   **Publishing cannot be undone** (an unpublished version number can never be reused). `pnpm release` therefore starts with `scripts/check-release.mjs` (also `pnpm check:release`), which stops before building or publishing anything if changesets are still pending in `.changeset/` (skipped in pre mode, `.changeset/pre.json`) or if the non-private packages do not all have the same version. Running it before the version pull request is merged would otherwise publish the never-released packages (before 5.0.0, every `@phenylene/*` package) at their current 4.x versions. Do not run `changeset publish` directly to get around the check.
   `pnpm release` removes `lib/` and rebuilds without the turbo cache, because `tsc` does not delete the output of deleted sources. `changeset publish` runs `pnpm publish` in each package, which replaces `workspace:^` with the released version range, and skips versions that are already on npm, so it can be re-run after a partial failure. Pass an OTP with `pnpm release --otp <code>`.

To inspect the tarballs without publishing, run `pnpm clean && pnpm turbo run build --force` and then `pnpm changeset pack --out-dir <dir>` or `pnpm publish -r --dry-run --no-git-checks`.

### Publishing a package for the first time

Packages that are not on npm yet (with 5.0.0: every `@phenylene/*` package, including those renamed from `@phenyl/*` 4.x) are published by the same `pnpm release`, but:

- the publisher needs permission to create packages in the `@phenylene` scope (a member of the `phenylene` npm organization);
- the package must have `"publishConfig": { "access": "public" }` (scoped packages are private by default); a workspace package that must not be published needs `"private": true`;
- after the first publish, give the release team write access: `npm access grant read-write phenylene:<release-team> @phenylene/<name>`.

npm provenance can only be generated when publishing from a CI with OIDC (such as GitHub Actions), not from a local machine, so it is not enabled. See docs/release.md if publishing moves to CI.

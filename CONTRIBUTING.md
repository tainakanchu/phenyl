# Contributing
Why don't you make Phenyl better with your issue reports and pull requests? We're open to any contributions.

## Reporting Issues
- bugs
- requests for improvement
- questions

Currently, you can post any types of issues.
Please check [Issue tracker](https://github.com/phenyl-js/phenyl/issues) first to make sure your issue hasn't already been reported.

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
If you use [Nix](https://nixos.org/) with flakes enabled, `flake.nix` provides a development shell with Node.js 26, pnpm and MongoDB (`mongod` and `mongosh`, needed by the `@phenyl/mongodb` tests):

```bash
nix develop            # or `direnv allow` once, with nix-direnv (see .envrc)
pnpm install && pnpm build
pnpm test              # includes @phenyl/mongodb
```

MongoDB Community Server is SSPL-licensed, so it is unfree in nixpkgs; the flake allows only that package. It is not in the public binary cache, so the first `nix develop` downloads the official binaries from fastdl.mongodb.org.

`nix develop` comes with the newest MongoDB in nixpkgs (8.3). To run the `@phenyl/mongodb` tests against the release series MongoDB Atlas runs, use the dev shell of that series (pinned official binaries, see `mongodbSeries` in `flake.nix` and [ADR-0013](docs/adr/0013-staged-mongodb-driver-upgrade.md)):

```bash
nix develop .#mongodb-6_0 --command pnpm turbo run test --filter=@phenyl/mongodb   # MongoDB 6.0.x (Linux only)
nix develop .#mongodb-7_0 --command pnpm turbo run test --filter=@phenyl/mongodb   # MongoDB 7.0.x
nix develop .#mongodb-8_0 --command pnpm turbo run test --filter=@phenyl/mongodb   # MongoDB 8.0.x
nix develop .#mongodb-8_3 --command pnpm turbo run test --filter=@phenyl/mongodb   # same as `nix develop`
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

`modules/api-explorer-client` is frozen and excluded from the workspace; `@phenyl/api-explorer` uses the published `@phenyl/api-explorer-client@4.2.0`.

## Testing

After preparing monorepo settings, run the test to make sure your environment is normally built.

```bash
pnpm test
```
`@phenyl/mongodb` starts a local `mongod` (single-node replica set on port 27017) for its tests and stops it afterwards (`modules/mongodb/test/scripts/run-tests.sh`). To use an already running MongoDB instead, set `MONGODB_URL`, e.g. `MONGODB_URL=mongodb://localhost:27017 pnpm test`; the script then starts no `mongod`.

CI runs these tests the same way as the Nix dev shell: the `test (@phenyl/mongodb, MongoDB <series>, Nix)` jobs (a matrix over MongoDB 6.0, 7.0, 8.0 and 8.3) install Nix, enter the dev shell of their series (Node.js, pnpm and mongodb-ce pinned by `flake.nix` / `flake.lock`) and run

```bash
nix develop .#mongodb-7_0 --command pnpm turbo run test --filter=@phenyl/mongodb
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

Formatting uses Prettier 3 (options in `.prettierrc.js`). It covers the TypeScript and JavaScript sources (`**/*.{ts,tsx,mts,cts,js,mjs,cjs}`) except the files in `.gitignore` (such as `lib/`) and `.prettierignore` (the frozen `modules/api-explorer-client`). Markdown, JSON and YAML files are not formatted. CI runs `pnpm format:check` in the `lint` job.

```bash
pnpm format:check   # check
pnpm format         # rewrite
```

Commits that only reformat the tree are listed in `.git-blame-ignore-revs`. GitHub's blame view skips them; for `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once. Keep such commits free of other changes, and add their full hash to the file in a follow-up commit.

## Compilation

```
pnpm build
```

This command generates `lib/**/*.js` and `lib/**/*.d.ts` from `src/**/*.ts`.

## Release

**Must be a member of the npm organization's `phenyl-release-members` team.**

```
npm whoami # Print your npm account that has already joined organization
git checkout master
pnpm clean # tsc does not remove the outputs of deleted sources from lib/
pnpm build
pnpm run publish
```

Packages first published with a release (e.g. `@phenyl/client` and `@phenyl/sync-core`, which `@phenyl/redux` depends on) must be published in the same run (see `docs/migration.md`).
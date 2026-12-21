# ADR-0018: Output published packages as both ES modules and CommonJS

- Status: Accepted
- Date: 2026-12-19
- Related: ADR-0005 (separating toolchain modernization), ADR-0006 (ES2022 / CommonJS output; "ESM support in a separate PR"), ADR-0007 (operation IDs), ADR-0010 (React Hooks), ADR-0011 (Redux), ADR-0016 (DevTools), ADR-0017 (fixed versioning, 5.0.0)

> Note (2026-12-21): the `@phenyl/*` names in the text are the names at the time. From 5.0.0 they are `@phenylene/*`, and `@phenyl/client` is `@phenylene/sync-client` (ADR-0019).

## Context

- All 21 published packages (the Changesets `fixed` group) were output by `tsc -p tsconfig.build.json` to `lib/` as **CommonJS (ES2022) only**.
  No package has `"type": "module"`.
- State of the manifests:
  - Only `client` (`.`, `./in-memory`) and `devtools` (`.`, `./react`, `./web`) have `exports`.
    These two put shims at the root (`in-memory.js` / `.d.ts`, `react.js` / `.d.ts`, `web.js` / `.d.ts`) for resolvers that do not read `exports`
    (TypeScript `moduleResolution: node10`, Metro with package exports disabled).
  - The other 19 packages have only `main` / `types`, and deep imports such as `@phenyl/redux/lib/middleware` all resolve.
    `migration.md` also contains text assuming that users use such deep imports.
  - `module` points to a CommonJS file (`lib/index.js`) (16 packages).
  - In `websocket-client`, `types: "lib/esm/index.d.ts"` does not exist (D15). The `browser` map points to `./src/websocket.js`, which is not included in the distribution.
  - The `files` of `http-client` lists a non-existent `global-fetch.js`.
- 396 relative imports in the sources had no extension. Output as ES modules as they are, they cannot be resolved by Node.js.
- There were places where a default import of a CommonJS-only dependency gives a different value in Node.js ES modules than in the CommonJS output.
  `power-crypt` is CommonJS with `exports.default` + `__esModule`, so a default import from ESM gives the `module.exports` object rather than the function,
  and the default `encrypt` of `StandardUserDefinition` stops being a function. `api-explorer` used `require.resolve.paths`, which does not exist in ESM.
  For `ws` / `fast-deep-equal` / `cross-fetch` / `raw-body` / `ejs`, `module.exports` itself is the value used, so it is the same either way.
- `engines.node` is `>=20` (`>=20.19.0` only for `@phenyl/mongodb`). A setup that outputs only ESM and relies on `require(esm)` would break
  CommonJS users on Node.js 20.0–20.18, where `require(esm)` is not available without a flag.
- **Dual package hazard**: if both the CommonJS and ESM versions of the same package are loaded in one process, there are two modules.
  Module-level state is split in two, and classes become distinct so `instanceof` fails. The result of auditing the module-level state of the published packages:

  | Package | Module-level state | Effect if split |
  |---|---|---|
  | client | The counter for the Math.random fallback of `defaultCreateOperationId` (`fallbackCounter`). Exported error classes (`PersistedCommitsDroppedError`, `UnreadablePersistedStateError`). `Symbol()` constants (`TIMED_OUT`, etc.) | Fallback ids assume "unique within the process" (ADR-0007). Two counters break this guarantee (**data integrity**). `instanceof` checks for restore failures miss depending on which copy threw |
  | react | `PhenylContext` (`createContext`) | Using one copy's hooks under the other copy's `PhenylProvider` fails to find the client |
  | redux | The token sequence of the connection probe (`tokenCount`). The `actions` / `reducer` singletons. The registry and the brand are already on `globalThis` and `Symbol.for` | Two token sequences (combined with random numbers, so no collisions). Two `actions` / `reducer` |
  | devtools | None (listeners are per-recorder closures) | None (the engine is `@phenyl/client`'s) |
  | central-state / state / memory-db / mongodb / rest-api / standards and others | Classes (`PhenylSessionClient`, etc.). No state | `instanceof` checks by users against the classes may miss. The library itself does not use `instanceof` across packages |
  | utils | Only `Symbol.for` keys | None |
  | sync-core | Only immutable constants (pure functions) | None |

  The confirmed-id registry held by the client's engine (`confirmedOf`) and devtools listeners are per-instance state of the engine / recorder,
  not module-level. If they were split, it would be because `@phenyl/client` itself, which contains the engine, existed twice.
- Once during this change, in a Vitest 5 (Vite 8) run, `instanceof` of `PhenylSessionClient` failed in the `memory-db` tests,
  and `@phenyl/state` etc. were observed being loaded as the CommonJS version. However, the cause could not be identified, and it has not reproduced since
  (repeated runs via turbo, with changed environment variables, and on Node.js 22 consistently resolved to `lib/esm`). There is no firm evidence that
  tool resolution creates two copies.

## Decision

### 1. Run `tsc` twice (do not use tsdown / tsup)

`scripts/build-package.mjs` (each package's `build` script) compiles twice with `tsconfig.build.json`.

- **CommonJS**: output to `lib/` as before (`module: node16`; the package has no `"type"`). `main` / `types` also stay as before.
- **ESM**: output to `lib/esm/` with `--module esnext --moduleResolution bundler --outDir lib/esm`, and write
  `{"type":"module"}` to `lib/esm/package.json`. `.d.ts` files are also output to `lib/esm/` (ESM users read declarations interpreted as ESM).

CommonJS is not moved to `lib/cjs/` so as not to change any of the resolution targets: `main` / `types`, the root shims, deep imports of `lib/*`, and those of resolvers
that do not read `exports`.

Reasons for not adopting tsdown / tsup (bundling with rolldown / esbuild, and generating `.d.ts` with a separate plugin):

- More dependencies (a whole set of build tools to keep up with, under ADR-0006's `minimumReleaseAge` constraint).
- `.d.ts` would no longer be tsc's output. There would be no guarantee that what is distributed is the same as the declarations checked by `check:dts`.
- Bundling changes the module structure, so deep imports of `lib/*` cannot be kept.

Relative imports get a `.js` extension in the sources (a separate commit; the `require`s in the CommonJS output also get `.js`, but the resolution targets do not change).
`rewriteRelativeImportExtensions` only rewrites imports with a `.ts` extension, and has no effect on imports without an extension.
Outputting ESM with `module: nodenext` would require making the source packages `"type": "module"`.
Type checking of the ESM output uses `bundler` resolution, so a missing extension is not caught by the compiler. So `check:exports`
detects extensionless relative imports in `lib/esm`, and `check:dts` checks the ESM `.d.ts` with node16 (TS2835).

Default imports of CommonJS-only dependencies are absorbed in the sources so that both outputs give the same value (`power-crypt` in `standards`).
`require.resolve.paths` in `api-explorer` is moved into a `.cts` module. A `.cts` file is output as CommonJS (`.cjs`) even in the ESM build.

### 2. Dual package hazard: the 3 stateful packages re-export CommonJS from ESM

For `client` / `react` / `redux` (`SINGLE_INSTANCE` in `scripts/packages.mjs`), the ESM entry (`lib/esm/<entry>.js`) is
generated without compiling. The entry only re-exports the CommonJS version with explicit names (`export { a, b } from "../index.js"`).
The names are obtained at build time by `require`-ing the CommonJS version. The declaration is `export * from "../index.js"`.
Whether loaded with `import` or `require`, it is the same CommonJS module, so there is one copy of state and classes.
None of the 3 packages has a default export, so no difference in default handling arises on the ESM side (the build fails if there is a default export).

- `check:exports` confirms that exports loaded with `import` and with `require` are the same objects.
- Dependents (`react` → `client`, `redux` → `client`, `devtools` → `client`) use the same `@phenyl/client` whichever format they are loaded in.
  The devtools recorder connects directly to the engine, so if there is one engine, the devtools listeners are not split either.
- Cost: these 3 packages are CommonJS inside even when loaded as ESM, and bundler tree-shaking does not apply.

The 3 `SINGLE_INSTANCE` packages always load the CommonJS versions of their dependencies (`utils` / `sync-core` / `http-rules` / `interfaces`) too.
On the other hand, `import`-ing packages that actually ship ESM (`http-client` / `websocket-client` / `devtools`, etc.) loads the ESM versions of those dependencies.
So in an ESM app that combines `client` or `redux` with ESM-shipping packages (even if the user does not mix `require` and `import`),
`utils` / `sync-core` / `http-rules` / `interfaces` are loaded twice, as CommonJS and as ESM. The only cost is bundle size:
these have no module-level state, and values passed between packages
are in forms that work across copies (error checks use the `type` / `at` strings, `writeResult` is a plain object in `detail`,
the original Error of `markedServerErrorJSON` uses a `Symbol.for` key). `check:exports` also confirms that values created by the ESM version of `@phenyl/utils`
are handled correctly by `@phenyl/client` (which uses the CommonJS version of `@phenyl/utils`).

The other 18 packages actually compile and ship ESM, and accept the hazard. They have no module-level state, and
the library itself does not use `instanceof` across packages, so behaviour does not change even if they are loaded twice.
Users who check `instanceof` against these classes (`PhenylSessionClient`, `StandardUserDefinition`, etc.)
should not mix `require` and `import` (described in `migration.md`). If module-level state is added in the future, add the package to `SINGLE_INSTANCE`.

### 3. Shape of `exports`

```jsonc
"main": "lib/index.js",          // node10 and resolvers that do not read exports (as before)
"module": "lib/esm/index.js",    // previously pointed to a CommonJS file
"types": "lib/index.d.ts",
"exports": {
  ".": {
    "import": { "types": "./lib/esm/index.d.ts", "default": "./lib/esm/index.js" },
    "require": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    // Last candidate for resolvers that use neither condition: the CommonJS version
    "default": { "types": "./lib/index.d.ts", "default": "./lib/index.js" }
  },
  // Only for the 19 packages that had no exports: keep the existing deep imports as CommonJS
  "./lib/*.js": { "types": "./lib/*.d.ts", "default": "./lib/*.js" },
  "./lib/*": { "types": "./lib/*.d.ts", "default": "./lib/*.js" },
  "./package.json": "./package.json"
}
```

- `types` is nested per format under each condition (`import` → declarations in `lib/esm`, `require` → declarations in `lib/`).
- `./in-memory` of `client` and `./react` / `./web` of `devtools` get the same shape. The root shims are kept, still pointing to the CommonJS version.
- Deep imports of `lib/*` are not public API, but adding `exports` would make them unusable, so they are kept (CommonJS only).
  `client` / `devtools` never had them, so they are not added. Because it is a pattern, `lib/esm/*` also resolves through the same route (to the ESM files).
  `@phenyl/x/lib` as a directory (implicit resolution to `lib/index.js`) can no longer be resolved through the `exports` pattern.
- `"sideEffects": false` is set on all packages (no module has side effects on import).
- `websocket-client`: set `types` to `lib/index.d.ts` (D15), and point the `browser` map at the files of both outputs
  (`./lib/websocket.js`, `./lib/esm/websocket.js` → `*.browser.js`).
- Remove `global-fetch.js` from the `files` of `http-client`.

### 4. Verification (the CI `type-check` job, next to `check:dts`)

- `pnpm check:exports` (`scripts/check-exports.mjs`): `require()`s and `import()`s every entry of every package in Node.js and checks
  the resolution targets (`lib/` and `lib/esm/`), consistency with `main` / `module`, matching export names, identity for `SINGLE_INSTANCE`,
  and the root shims and deep imports of `lib/*`. It also checks for extensionless relative imports in `lib/esm`,
  behaviour that depends on CommonJS interop (the default `encrypt` of `standards`, the lookup of `@phenyl/api-explorer-client` via the `.cts` of `api-explorer`),
  and the passing of values across copies described above.
- `pnpm check:pack` (`scripts/check-pack.mjs`): checks that the tarball made by `pnpm pack` contains no `src/` / `test/` / config files,
  and that it contains every path named by the manifest (`main` / `module` / `types` / `browser` / `exports` / `files`), and
  checks type resolution for node10 / node16 (CommonJS and ESM) / bundler with `@arethetypeswrong/cli` (0.18.6; the latest satisfying `minimumReleaseAge`).
- `@phenyl/ts-consumer-tests` (private): compiles TypeScript consumers that use the entries of client / redux / react / devtools / sync-core
  with node10 (TypeScript 6.0.3; TypeScript 7 removed node10), node16 CommonJS and ESM, nodenext ESM, and bundler, and
  runs the node16 / nodenext output in Node.js. Run by turbo's `test`.
- `check:dts` follows the nested conditions of `exports` and also checks the ESM declarations. The known exception for D15 was removed.

### 5. Run the tests against the ES modules version

Vitest resolves `@phenyl/*` with the `import` condition of `exports`, and has Node.js load `lib/esm` as is.
The tests use the ESM versions of the dependency packages (for the 3 `SINGLE_INSTANCE` packages, the CommonJS version behind their ESM entry).
The CommonJS entries are verified by `check:exports` / `check:pack` / `ts-consumer-tests`.

## Consequences

- Breaking changes for users (5.0.0; described in the changeset and `migration.md`):
  - The 19 packages that had no `exports` get `exports`, and paths other than `lib/` (such as `@phenyl/x/src/...`, which were never distributed) can no longer be resolved.
    Deep imports of `lib/*` remain (the CommonJS version even when loaded from ESM). However, `require("@phenyl/x/lib")` as a directory cannot be resolved.
    `pkgDir` of `@phenyl/api-explorer/lib/utils` was moved to `lib/package-dir.cjs`, but is also re-exported from `lib/utils`.
  - Default-importing a package with a default export (`http-client` / `http-server` / `rest-api` / `websocket-client` / `api-explorer`) from Node.js ESM
    gives the class itself rather than the former `module.exports` object. Code that took it out with `.default` needs fixing.
  - The `module` field and the bundlers' `import` condition point to the ESM version. For 18 packages, bundlers read ESM code instead of CommonJS.
- Distribution size and build time roughly double (the 3 `SINGLE_INSTANCE` packages only add entries).
- ESM declarations and CommonJS declarations are separate files, so if a single TypeScript program reads the same package with both `import` and `require`,
  class types may be treated as distinct (this does not happen for the 3 `SINGLE_INSTANCE` packages, which have a single declaration).
- The `watch` script (`tsc --watch`) updates only CommonJS.
- When adding new packages or entries, use the same `exports` shape, and add stateful ones to `SINGLE_INSTANCE`.
  `check:exports` / `check:pack` detect deviations from the shape.

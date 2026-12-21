# Changesets

Each Markdown file in this directory (other than this README) is a changeset: the packages a change releases, the bump type and a user-facing description that goes into their `CHANGELOG.md`. Add one with `pnpm changeset` in the pull request that makes the change.

All published `@phenylene/*` packages are versioned together (`fixed` in `config.json`, see `docs/adr/0017-changesets-fixed-versioning.md`). The release procedure is in `CONTRIBUTING.md` and `docs/release.md`.

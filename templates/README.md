# Templates

Copy-in files for an Obsidian plugin repo. Unlike the workflows in
`.github/workflows/`, these are **not** reusable via `workflow_call` - you copy
them into your repo and adjust. They are versioned here so the three plugin repos
share one canonical source instead of drifting.

## `version-bump.mjs`

Syncs `manifest.json` and `versions.json` with the released version. Place it at
the repo root.

- Reads the target version from `process.argv[2]` or `npm_package_version`.
- Writes `manifest.version = <target>` and records
  `versions[<target>] = manifest.minAppVersion`, so Obsidian can select the
  newest plugin build compatible with a given app version.
- Tab-indented output matches Obsidian's own manifest formatting, keeping diffs
  clean.

The shared pipeline updates these files itself. Use this script only for manual bumps.

## `dependabot.yml`

Grouped weekly updates for GitHub Actions and npm dependencies. Place at
`.github/dependabot.yml`. Commit prefixes (`ci` for Actions, `build` for package
deps) match the Conventional Commit types the release toolkit expects. A 7-day
`cooldown` keeps brand-new releases out of version-update PRs; security updates
are not delayed. Add extra
`package-ecosystem` entries (e.g. a `docs/` subproject) as your repo needs.

## `caller-workflows/`

Minimal stubs that consume the reusable workflows in this repo. Copy each into
your repo's `.github/workflows/` and keep the full commit SHA pin. They
encode the triggers that CANNOT live in the reusable workflow.

CI and quality:

- `ci.yml` - `push` + `pull_request` with **no** path filters, plus
  `workflow_dispatch`. Its `e2e` job runs the desktop E2E suite through
  `obsidian-e2e.yml`; delete it if the plugin has no E2E suite.
- `obsidian-review.yml` - `pull_request` with no path filters, plus
  `workflow_dispatch`. Runs the Obsidian directory review checks once per PR
  update.
- `codeql.yml` - carries the weekly `schedule:` cron (a called workflow's own
  `schedule` never fires).
- `dependency-review.yml` - `pull_request`, no path filters.
- `pr-title.yml` - `pull_request_target` (required for fork-PR title access).

The [release pipeline](../README.md#release-pipeline) examples follow PodNotes.
Its CI workflow is named `Test`. Set `workflow_run.workflows` to `["CI"]` if you
use the CI stub above. PodNotes ships `styles.css` and runs `npm run docs:build` for
documentation. Adjust the asset list and commands for your plugin.

- `release-prepare.yml` - `workflow_run` (CI completed) that opens/refreshes the
  standing release PR, plus a `workflow_dispatch` escape hatch for manual and
  dry-run planning.
- `release-trigger.yml` - `pull_request_target: [closed]` that runs the merged-PR
  forensics and dispatches the release, plus a `workflow_dispatch` recovery
  trigger for re-validating an already-merged release PR.
- `release.yml` - `workflow_dispatch`, dispatched by the trigger stub, that builds,
  attests, and publishes.

See the repo root `README.md` for the full input reference for each reusable
workflow.

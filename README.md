# obsidian-plugin-workflows

Reusable GitHub Actions workflows plus a small release toolkit for the Obsidian
plugin repos [`quickadd`](https://github.com/chhoumann/quickadd),
[`metaedit`](https://github.com/chhoumann/metaedit), and
[`podnotes`](https://github.com/chhoumann/podnotes).

## What and why

The three repos carried near-identical CI, CodeQL, dependency-review, and
PR-title workflows plus the same release-support scripts. Kept as copies they
drifted: one repo got a hardening fix, another a Node bump, a third an updated
action SHA, and no single source of truth existed. This repo is that source of
truth. Each plugin repo consumes the workflows via `workflow_call` and pins a
version, so a fix lands once here and every consumer picks it up.

This repo carries two things: the **reusable CI/quality workflows** (`ci.yml`,
`obsidian-e2e.yml`, `obsidian-review.yml`, `codeql.yml`, `dependency-review.yml`, `pr-title.yml`) and the **shared forensic
release pipeline** (`release-prepare.yml`, `release-validate.yml`, `release.yml`
plus the `scripts/` release toolkit). All four plugin repos standardize on the
same PR-to-release model; a consumer keeps only thin caller stubs and pins a ref.
See [Release pipeline](#release-pipeline) and the design doc
[`release-pipeline-plan.md`](./release-pipeline-plan.md).

A few genuinely copy-in bits (the `version-bump.mjs` used by manual bumps, the
dependabot config) still live in [`templates/`](./templates).

## Consumption model

A consumer references a workflow by path and pins a ref:

```yaml
jobs:
  ci:
    uses: chhoumann/obsidian-plugin-workflows/.github/workflows/ci.yml@e39c3281b3a6bbc37ce7430ea3a37c712c8eb2c0 # v6.0.0
    with:
      package-manager: pnpm
```

Pin a full commit SHA with the release tag as a comment, never a bare tag. A tag
can be moved by anyone who can push here, and every consumer would run the new
code on its next run; a SHA changes only when the consumer merges a bump.
Dependabot's `github-actions` ecosystem proposes those bumps from the version
comment (see [Versioning](#versioning-of-this-repo)).

The consumer supplies the **triggers** (`on:` block); the reusable workflow
supplies the jobs. Some triggers *must* live in the caller - see each workflow's
notes below.

Ready-to-copy caller stubs are in
[`templates/caller-workflows/`](./templates/caller-workflows).

## Reusable workflows

### `ci.yml`

Two jobs - **Test** and **Build + Lint** - each with harden-runner (egress
audit), SHA-pinned actions, `persist-credentials: false` checkout, a
package-manager setup with dependency caching, and a frozen-lockfile install
(`pnpm install --frozen-lockfile` or `npm ci`).

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `package-manager` | string | `pnpm` | `pnpm` or `npm`. Drives setup, cache, and install. |
| `node-version` | string | `"24"` | Passed to `actions/setup-node`. |
| `test-command` | string | `<package-manager> run test` | Command for the Test job. |
| `build-command` | string | `<package-manager> run build` | Build step of the Build + Lint job. |
| `lint-command` | string | `""` (skipped) | Optional lint step after build. |
| `check-commands` | string | `""` (skipped) | Optional extra checks, one command per line (Svelte check, format check, type check). |

Default commands run package scripts directly. Supply only trusted shell code
for overrides in CI and release builds. Each additional check or verification
line runs in its own Bash process with `-eo pipefail`. Shell state such as
working directories and variables does not carry over between lines.

**Release history check.** Before installing, Build + Lint compares
`versions.json` and `manifest.json` with the newest stable release tag behind the
commit, the same rule the release workflow applies to its base. A PR that edits
or deletes a released `versions.json` entry fails here instead of failing the
next release. Raising or lowering `minAppVersion` without touching
`versions.json` passes; the release PR records the new value. The release PR
itself may add exactly the entry for its
`manifest.json` version. Repos without `versions.json` or without a release tag
skip the check. The job checks out full history so it can find the tag.

**No path filters on the caller.** Test and Build + Lint are meant to be required
status checks. A required check gated behind a path filter never runs on a
docs-only PR and stays pending forever, deadlocking merge. The caller stub
triggers on every `push`/`pull_request` with no `paths`/`paths-ignore`.

Example caller: [`templates/caller-workflows/ci.yml`](./templates/caller-workflows/ci.yml).

### `obsidian-e2e.yml`

Desktop E2E against pinned Obsidian builds, one job per version, named
`E2E (Obsidian <version>)`. Each job installs dependencies (frozen lockfile),
restores `obsidian-<version>.tar.gz` from cache or downloads it from
`obsidianmd/obsidian-releases`, and verifies the pinned SHA-256 before every
extraction. It installs Xvfb and xauth only when missing, then runs `e2e-command`.

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `obsidian-versions` | string | required | JSON list of `{"version", "sha256"}` objects. |
| `e2e-command` | string | required | Bash script that builds and runs the suite. |
| `package-manager` | string | `pnpm` | `pnpm` or `npm`. Drives setup, cache, and install. |
| `node-version` | string | `"24"` | Passed to `actions/setup-node`. |
| `artifact-paths` | string | `""` (skipped) | Paths uploaded when the suite fails, one per line. |

`e2e-command` runs as a single Bash script with `-eo pipefail`, so variables it
exports carry to later lines. It sees `OBSIDIAN_VERSION`, `OBSIDIAN_APP` (the
app executable) and `OBSIDIAN_CLI` (the `obsidian-cli` client next to it).
Obsidian is not started for you: the command starts it, for example with the
[`obsidian-e2e`](https://github.com/chhoumann/obsidian-e2e) runner, which uses
the Xvfb install on a headless runner. The runner tears down anything still
running when the job ends.

Pin the plugin's `minAppVersion` and the current stable release. Take each
`sha256` from a tarball you downloaded and checked yourself.

**Call it from the CI workflow,** as a second job next to `ci.yml`.
`release-prepare` runs when the `CI` workflow succeeds, so an E2E job in a
separate workflow could fail without holding back the release.

Example caller: the `e2e` job in
[`templates/caller-workflows/ci.yml`](./templates/caller-workflows/ci.yml).

### `obsidian-review.yml`

A PR check that runs the Obsidian community directory review on a plugin
repository. It needs no ESLint config in the plugin and works next to Oxlint and
[`obsidian-policy`](https://github.com/chhoumann/obsidian-policy), whose
syntax-only rules cannot see types, manifests or CSS. One job, named `Review`:

| Check | Errors (fail the job) | Warnings (annotations only) |
| --- | --- | --- |
| Type-aware ESLint with [`eslint-plugin-obsidianmd`](https://github.com/obsidianmd/eslint-plugin) 0.6.0 | The directory's blocking rules, for example `no-unsanitized/property` (`innerHTML`), `no-eval`, `no-unsupported-api`, `no-static-styles-assignment` and undescribed `eslint-disable` comments | The rest of the plugin's recommended config, and source files that could not be analyzed |
| `manifest.json`, `versions.json` and root license | For example a blank `description`, invalid semver, "Obsidian" or "plugin" in the name, a non-HTTPS URL, no root `LICENSE` | For example description style, unknown or missing recommended fields, a banned word in the ID |
| Stylelint | External `url()` | `:has()`, features Obsidian's Electron lacks at `minAppVersion`, `!important`, named colors, unknown selectors and units |

**The whole repository is reviewed,** as the directory does, not just the
plugin's sources: an `innerHTML` assignment in `website/` gets a plugin
rejected. Only the directory's own ignore list
([`sources.mjs`](./review-toolkit/sources.mjs)) is skipped, which includes tests,
`docs/`, `scripts/`, `dist/`, `*.mjs` and `vite*`. There is no input to narrow
the scope.

The rules, severities, ignore list and Stylelint profile are those of the directory's
[`obsidianmd/obsidian-workflows`](https://github.com/obsidianmd/obsidian-workflows)
action, with the newer rule versions that catch unquoted `setCssStyles` keys and
event overloads such as `property-menu`. A banned word in the plugin ID is a
warning because listed plugins keep their IDs. README checks are not included.

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `package-manager` | string | `pnpm` | `pnpm` or `npm`, for the plugin's frozen-lockfile install. |
| `node-version` | string | `"24"` | Passed to `actions/setup-node`. |
| `working-directory` | string | `.` | Plugin root, with `manifest.json`, `tsconfig.json` and the lockfile. |

Outputs `errors` and `warnings` give the counts. Every finding prints as
`file:line  severity  rule  message` and as a GitHub annotation.

The plugin's dependencies are installed only for their type declarations,
including the `obsidian` package that `no-unsupported-api` reads API history
from; the job fails if it is missing. A source file that belongs to no
`tsconfig.json` cannot be analyzed, here or by the directory, and gets a warning.
The review toolkit (`review-toolkit/`) comes from the reusable workflow's own commit and
installs from its own lockfile in `$RUNNER_TEMP`, ignoring the caller's pnpm
config. It loads no ESLint or Stylelint config from the plugin and writes
nothing into the plugin's checkout or `node_modules`. One pnpm store cache
covers both installs.

**Run it on pull requests only.** Findings depend on the code, so one run per PR
update covers what lands; a push run on the default branch would repeat it. The
caller stub has no path filters, so `Review` can be a required status check
without blocking docs-only PRs.

Run it locally from a checkout of this repo after installing the plugin's
dependencies:

```sh
pnpm --dir review-toolkit install --frozen-lockfile --ignore-scripts --prod
node review-toolkit/review.mjs --root ../my-plugin
```

Example caller: [`templates/caller-workflows/obsidian-review.yml`](./templates/caller-workflows/obsidian-review.yml).

### `codeql.yml`

CodeQL analysis with the `security-extended` query suite across a language
matrix.

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `languages` | string | `'["javascript-typescript","actions"]'` | JSON array of CodeQL languages for the matrix. |

**The weekly cron must live in the caller.** `on.schedule` is ignored inside a
called workflow; the scheduled scan only fires from the caller's own
`schedule:` trigger. The caller stub declares the cron (`0 6 * * 1`) alongside
`push`/`pull_request`, and must grant `security-events: write`.

Example caller: [`templates/caller-workflows/codeql.yml`](./templates/caller-workflows/codeql.yml).

### `dependency-review.yml`

Reviews dependency changes on every PR and blocks newly-introduced advisories.
Stricter than the action default (which only fails on runtime/high).

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `fail-on-severity` | string | `moderate` | Minimum advisory severity that fails the check. |
| `fail-on-scopes` | string | `runtime, development` | Dependency scopes enforced. |

The caller triggers on `pull_request` with no path filters (so lockfile bumps are
always scanned) and must grant `pull-requests: write`.

Example caller: [`templates/caller-workflows/dependency-review.yml`](./templates/caller-workflows/dependency-review.yml).

### `pr-title.yml`

Validates the PR title as a Conventional Commit header
(`<type>[(scope)][!]: <subject>`), reading the live title with a read-only
token. The title becomes the squash-merge commit, which drives the release
version, so the check runs the release planner's own parser and rules
(`scripts/release-plan.mjs check-title`, from the toolkit at the pinned
commit). The gate accepts exactly the headers the planner reads, and the log
says which bump the title alone would cut under the default release policy.

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `types` | string | `""` (any type) | Newline- or comma-separated allowed commit types. |

**The caller must trigger on `pull_request_target`,** not `pull_request`: it runs
the base branch's workflow definition, so a PR cannot edit away its own title
check. This is safe here because the workflow never checks out or runs PR head code and only
reads the PR.

Example caller: [`templates/caller-workflows/pr-title.yml`](./templates/caller-workflows/pr-title.yml).

## Release pipeline

The forensic PR-to-release pipeline all four plugin repos share. Full design in
[`release-pipeline-plan.md`](./release-pipeline-plan.md); this is the operator's
guide.

**The model.** After every green push to the default branch, a per-repo GitHub
App bot opens (or refreshes) exactly one standing release PR containing only the
synchronized version files and generated notes - skipped when no conventional
commits warrant a release. **Merging that PR is the sole release act.** The merge
fires a forensic validator that binds the merged commit to the exact planned
diff, then a publisher rebuilds, re-verifies, attests, and publishes the release.

```
push to default branch -> CI green
   -> release-prepare  (App bot opens ONE draft release PR, then refreshes it in place)
   -> maintainer reviews green checks, marks ready, squash-merges
   -> release-validate (full merged-PR forensics + recovery branch + dispatch)
   -> release          (resolve + build + tag + attest + publish + notify)
```

### Reusable workflows and their triggers

`workflow_run` and `pull_request_target` cannot live in a called workflow, so
each consumer keeps three thin caller stubs (in
[`templates/caller-workflows/`](./templates/caller-workflows)) that carry only the
trigger + `uses:`; all logic lives in the reusables here.

| Reusable | Called from stub triggered by | Consumer stub |
| --- | --- | --- |
| `release-prepare.yml` | `workflow_run` (CI completed) + `workflow_dispatch` escape hatch | `release-prepare.yml` |
| `release-validate.yml` | `pull_request_target: [closed]` + `workflow_dispatch` recovery | `release-trigger.yml` |
| `release.yml` | `workflow_dispatch` (dispatched by validate) | `release.yml` |

A caller stub sets the token ceiling with a top-level or per-job `permissions:`
that grants the union its reusable needs; the reusable scopes each job down from
there. Copy the stubs and keep the commit SHA pin; the toolkit scripts are checked out from
the reusable workflow's own commit (`job.workflow_repository` /
`job.workflow_sha`), so the `uses:` ref is the single version pin. Every job
moves the toolkit to `$RUNNER_TEMP/release-toolkit`, outside the caller's
checkout, and the `github-script` steps only import and call its modules.

### Inputs

Shared across all three reusables:

| Input | Default | Purpose |
| --- | --- | --- |
| `plugin-name` | (required) | Marker prefix: `<plugin>-release-commit` / `<plugin>-release-pr`. |
| `package-name` | `plugin-name` | Expected `package.json` `name`. |
| `manifest-id` | `plugin-name` | Expected `manifest.json` `id`. |
| `default-branch` | `master` | Branch release PRs target. |
| `package-manager` | `npm` | `npm` or `pnpm`; drives the release-file set (npm syncs `package-lock.json`, pnpm has no lockfile in the set). |
| `release-bot-app-slug` | (required) | App slug; the expected bot login is `<slug>[bot]`. |

`release-prepare.yml` adds: `target-sha` (empty = default-branch head),
`node-version`, `release-policy` (below), `client-id` (a repo **variable** value),
the `release-app-private-key` **secret**, and `dry-run`. `release-validate.yml`
adds: `pr-number`, `release-merger-login` (empty = repo owner), and
`release-workflow` (the consumer workflow to dispatch). `release.yml` adds:
`release-pr`, `node-version`, `release-policy`, `release-assets` (JSON list),
`build-command`, `verify-commands` (multiline), `setup-python` /
`python-version` / `docs-requirements`, `notify-name`, and the optional
`slack-webhook` / `discord-webhook` secrets.

**`release-policy`** accepts a JSON array of v5 rules. An empty input defaults
to `[{"scope":"deps","type":"build","release":"patch"}]`. Use `[]` to drop that
rule. Unmatched commits still follow the built-in rules, including `feat` for
minor, `fix` and `perf` for patch, and a breaking change for major. Commits are
parsed with the Conventional Commits preset, so a `!` before the colon
(`feat!:`, `fix(api)!:`) or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer
marks a breaking change. The `breaking` and `revert` matchers accept only
`true`; every other matcher is a non-empty string.

String matchers use micromatch globs. A matching `release: false` suppresses
the built-in bump for that commit. It clears an earlier patch or minor match
and a later matching rule can override it. A major match ends evaluation for
that commit. The largest bump across commits wins. Rules determine the bump
independently of the Markdown sections.

Pin the same policy in both `release-prepare.yml` and `release.yml`. Release
recomputes the plan and stops if the expected version differs. Notes use the
committer date of the checked-out HEAD, so preparation and merge may show
different dates. Replaying the same release commit preserves its date.

### Security model - what each forensic check defends against

Everything after "maintainer clicks merge" is treated as adversarial until proven
otherwise. The layered checks:

- **Standing PR provenance** - PR author is the App bot, base is the default
  branch, head repo is this repo, branch is `release/<semver>`. The title is free
  text. Blocks a human- or fork-authored PR impersonating a release.
- **Exact version-file diff** - the PR changes exactly the release-file set;
  `release-contract.mjs validate-files` re-derives that only version fields moved.
  Blocks smuggling source or lockfile changes into a "version bump".
- **Commit-message contract + parent** - the head commit message is the exact
  marker and its single parent is the recorded base. Blocks a rewritten or
  reparented release commit.
- **Squash-parent + tree-sha** - the squash merge commit has one parent (the base)
  and its tree equals the validated head tree. Blocks a merge that altered content.
  The squash message is free text and never affects the release's version or notes.
- **Prior-tag ancestry and history** - the previous version tag exists, has valid
  synchronized metadata, is an ancestor of the base, and its recorded
  `versions.json` history is identical to the base. Blocks version-history
  forgery, silent history rewrites, and out-of-order releases.
- **Durable recovery branch** `release-run/<version>` - pins the exact release SHA
  so a failed or re-run release recovers to the same commit; deleted only after a
  verified publish.
- **Sealed toolkit** - the build job installs the toolkit outside the release
  tree, makes it read-only, and records its digest before the caller's install,
  build, and verify commands run. The digest is checked again before the
  toolkit validates or hashes anything afterwards. This stops repo tooling from
  rewriting the toolkit. Code with root on the runner could still subvert the
  whole job.
- **Attestation + post-publish verification** - `actions/attest` signs the
  assets. Publish verifies the source ref and digest, signer workflow path and
  reusable workflow SHA, then downloads and re-hashes every remote asset.

The version-file semantics themselves (synchronized versions, the `minAppVersion`
recorded per release, append-only history) live only in
`scripts/release-contract.mjs`: validate downloads the version files at the
base, release, and previous-tag commits and runs the pinned contract script
(`validate-release`), the same model prepare and the release stage use, so the
workflows cannot drift from the contract.

Read-only API calls in the release modules retry a transient 5xx, or a rate
limit that carries `Retry-After`, until they succeed, so an API outage cannot
strand a release the maintainer already merged. Pauses double from one second
and are never shorter than `Retry-After`. Waits for a new tag or release to
become visible back off the same way. Each pause is logged; cancel the job to
stop waiting. Only reads are retried, never ref, dispatch, or release writes.

The App token is used **only** in prepare, to author the release commit and PR as
the bot the maintainer controls. Tags and the GitHub release are created by the
default `GITHUB_TOKEN` (branch protection guards branches, not tags), so the
release object's author stays `github-actions[bot]`.

### Per-repo GitHub App setup

Each repo needs its own release-bot App so PR authorship binds to an identity you
control and can be made a branch-protection bypass actor. Per repo:

1. Create a GitHub App (Settings -> Developer settings -> GitHub Apps -> New).
   Name it e.g. `<plugin> Release Bot`; note the resulting **slug** (lowercased,
   spaces to hyphens, e.g. `podnotes-release-bot`) - it must equal
   `release-bot-app-slug`.
2. Repository permissions: **Contents: Read and write** and **Pull requests: Read
   and write**. No account permissions, no webhook.
3. Generate a private key (downloads a `.pem`).
4. Install the App on the plugin repo only (Install App -> select the repo).
5. In the repo: add a variable `RELEASE_APP_CLIENT_ID` (Settings -> Secrets and
   variables -> Actions -> Variables) with the App's **Client ID** (shown on the
   App's General page, e.g. `Iv23li...`), and a secret `RELEASE_APP_PRIVATE_KEY`
   with the full `.pem` contents.
6. If the default branch is protected, add the App as an allowed bypass/merge actor
   as your ruleset requires (the maintainer still merges the PR; the App only
   authors it).

### Dry-run smoke test

Before a repo's first real release, dispatch the **Prepare release** workflow
manually (Actions -> Prepare release -> Run workflow) with **dryRun** checked. The
stub forwards it as the reusable workflow's `dry-run` input. The plan job computes
the version and notes and uploads them as an artifact, and a check job mints a
read-only App token and confirms its slug matches `release-bot-app-slug`. The
open-PR job is skipped, so nothing is pushed. Confirm the planned version and notes
look right. Dispatch with `dryRun` again any time to preview the next release.

### Recovery

Every stage is replayable from durable identities; nothing depends on transient
workflow state.

- **A release run failed after the PR merged** (or a validation bug was fixed in
  a newer toolkit pin): re-dispatch the **Trigger release** workflow from the
  default branch (Actions -> Trigger release -> Run workflow) with the merged
  release PR number. Validate re-derives everything from the PR, accepts the
  dispatch only from the current default-branch head, and fails closed on a bad
  number. The whole recovered pipeline - validate and the release stage it
  dispatches on the default branch - runs the stubs and pins **currently on the
  default branch**, so bump those first if the fix lives here; the release
  stage's trusted-branch-recovery check re-derives and re-verifies the exact
  release commit from the PR.
- **Webhook redelivery** is the alternative when you want the run to carry the
  exact merge-time event identity: redeliver the original `pull_request_target`
  closed-event delivery for the release PR. The payload carries the merge-time
  SHA, and validate then dispatches the release stage on the exact
  `release-run/<version>` source, as on a fresh merge.
- **The release stage alone failed:** the `release-run/<version>` recovery
  branch pins the exact release SHA until a verified publish; dispatch the
  consumer's **Release** workflow on it (or on the current default branch, to
  pick up newer pins) with the same PR number - or simply re-dispatch **Trigger
  release** as above. Re-running an already-published version is safe: the
  publisher verifies the existing release byte-for-byte and finishes without
  mutating it.
- **A release cut under an older `release-policy`** (e.g. before chore commits
  stopped releasing) fails the release stage's plan recompute with "Release
  plan version is none" - fail-closed, since the current policy would never
  have produced that version. To rebuild such a release, temporarily set the
  `release-policy` in the release stub to the rules that were in force when it
  was cut.

### Migration checklist (release pipeline)

1. Ensure the current released version is tagged and has a published GitHub release
   (the planner requires a tagged baseline).
2. Create and install the release-bot App; set `RELEASE_APP_CLIENT_ID` +
   `RELEASE_APP_PRIVATE_KEY` (above).
3. Copy the three caller stubs from
   [`templates/caller-workflows/`](./templates/caller-workflows)
   (`release-prepare.yml`, `release-trigger.yml`, `release.yml`) into
   `.github/workflows/`. Set `plugin-name` (lowercase, `[a-z0-9-]+`),
   `package-manager`, `release-policy`, `default-branch`, `node-version`,
   `release-bot-app-slug`, `release-assets` (remove `styles.css` for plugins
   without it), and `verify-commands` to match the repo's scripts. Match
   `workflow_run.workflows` to the caller's CI workflow name (`Test` for
   PodNotes, `CI` for the shared CI stub).
   - **One pin:** the `uses: ...@<sha>` ref selects this repo's version for the
     workflow AND its toolkit scripts (checked out from the reusable workflow's
     own commit), so Dependabot SHA bumps are always self-consistent.
   - **If the default branch is not `master`,** the literal appears in **five
     places** across the three stubs: the `default-branch:` input in all three,
     plus the `if:` gate in `release-prepare.yml` (`head_branch == 'master'`) and
     in `release-trigger.yml` (`base.ref == 'master'`). Change all five.
4. Retire the repo's old release workflow(s), and make sure no branch is
   literally named `release` or `release-run` (old semantic-release setups often
   have a stray `release` branch): git cannot hold both `refs/heads/release` and
   `refs/heads/release/<version>`, so a stray branch blocks the pipeline's
   branch creation. Prepare and validate preflight this and fail with an
   actionable message, but deleting the stray up front saves a failed run.
5. Smoke-test by dispatching **Prepare release** with `dryRun` checked, then push a conventional commit to the default
   branch and merge the release PR the bot opens.

## Pinned action versions

The [workflow files](./.github/workflows) contain the exact action SHAs and
version comments. [Dependabot](./.github/dependabot.yml) updates the pins.

Add this repo's `github-actions` ecosystem to each consumer's Dependabot so the
SHA pins on this repo's workflows get bumped like any other action.

## Templates

Copy-in files (not reusable workflows) in [`templates/`](./templates), with a
per-file guide in [`templates/README.md`](./templates/README.md):

- `version-bump.mjs` - syncs `manifest.json` + `versions.json` for a manual
  `npm version` / `pnpm version` bump (the shared pipeline does this itself).
- `dependabot.yml` - grouped weekly npm + github-actions updates with a 7-day
  cooldown.
- `caller-workflows/` - minimal stubs consuming the reusable workflows, including
  the three release-pipeline stubs (`release-prepare.yml`, `release-trigger.yml`,
  `release.yml`).

## Versioning of this repo

Consumers pin a commit SHA with a version comment, so every release needs an
immutable semver tag for that comment and for Dependabot to compare against.

- Tag each release `v6.0.0`, `v6.1.0`, ... The "Immutable release tags" ruleset
  blocks moving or deleting any `v*.*.*` tag.
- Keep the major tag (`v6`) pointed at the latest compatible release for anyone
  still on tag pins: `git tag -f v6 v6.0.0 && git push -f origin v6`.
- Cut `v7` only for a breaking change to a workflow's input surface or behavior.
  Leave `v6` in place so unmigrated consumers keep working, then migrate them.

## Migration checklist (CI and quality workflows)

1. Replace `.github/workflows/ci.yml` with the
   [`ci.yml` caller stub](./templates/caller-workflows/ci.yml); set
   `package-manager`, `node-version`, and any command overrides to match the
   repo's scripts. Keep triggers path-filter-free.
2. If the plugin has a desktop E2E suite, replace its hand-written E2E job with
   the `e2e` job from the same stub and move the suite's commands into
   `e2e-command`.
3. Add the [`obsidian-review.yml` caller stub](./templates/caller-workflows/obsidian-review.yml).
4. Replace `codeql.yml`, `dependency-review.yml`, and `pr-title.yml` with their
   caller stubs. Keep the CodeQL `schedule:` cron and the PR-title
   `pull_request_target` trigger.
5. Align `.github/dependabot.yml` with `templates/dependabot.yml`, and add a
   `github-actions` entry so the SHA pins get updated.
6. Open a PR. Verify all checks run and that required-check names still match
   your branch protection (the job names are `Test`, `Build + Lint`,
   `E2E (Obsidian <version>)`, `Review`, `Analyze (...)`, `Dependency Review`,
   `Validate PR title`).

# Feature: Refresh GitHub Actions runtimes and publish browser.cpp 0.7.1

## Feature Description

Resolve issue #140 by moving the repository workflows off deprecated Node 20
JavaScript action releases and publishing the existing 0.7.0 codebase as
version 0.7.1. Preserve the current CI/release gates and use the repository's
manifest-driven release flow.

Repository findings:

- Issue #140 reports Node 20 runtime warnings and that 0.7.0 is not published.
- The workflow files are `.github/workflows/ci.yml`,
  `.github/workflows/release-on-version-change.yml`, and
  `.github/workflows/release.yml`.
- Those workflows use `actions/checkout@v4`, `actions/setup-node@v4`, and
  `actions/upload-artifact@v4`. Their pinned action metadata uses Node 20.
  The Node 24-compatible major releases checked for this plan are v7 for all
  three. `browser-actions/setup-chrome@v2` and
  `browser-actions/setup-edge@v1` currently declare `runs.using: node24`.
- `.nvmrc` is `22`; it selects the project's Node runtime and is distinct from
  the JavaScript runtime used internally by GitHub Actions actions. Keep it at
  22 unless compatibility testing establishes a separate project need.
- `manifest.json` is the canonical extension version. `npm run version:sync`
  synchronizes `package.json` and both root version fields in
  `package-lock.json`; `npm run version:check` and
  `npm run release:check-version` verify synchronization.
- At inspection, GitHub's latest browser.cpp release was v0.6.0; neither a
  v0.7.0 nor v0.7.1 release/tag existed. Generated `dist/manifest.json` was
  0.7.0 and `dist-firefox/manifest.json` was 0.6.0; generated output is not a
  version source to edit manually.
- README.md still describes the 0.7.0 toolchain transition as in progress.
  `docs/release-playbook.md` also contains historical 0.7.0 provenance and a
  current Firefox support statement that should be reviewed carefully rather
  than mechanically replaced.

## User Story

As a browser.cpp maintainer,
I want CI and release workflows to use supported GitHub Actions runtimes and
publish v0.7.1,
so that Actions no longer warn about deprecated Node 20 runtimes and users can
install the project release from GitHub.

## Problem Statement

The three active workflows pin GitHub-maintained actions to releases whose
metadata runs on Node 20. Meanwhile, the project source is versioned 0.7.0 but
GitHub has no corresponding release, and the requested release target is 0.7.1.

## Solution Statement

Upgrade the affected first-party action references to Node 24-compatible
releases in all three workflows, preserving the existing workflow logic and
permissions. Keep the browser setup action references after verifying their
current tags remain Node 24-compatible. Set `manifest.json` to 0.7.1, run the
existing version synchronization script, refresh stale current-status
documentation, and validate through local checks and the existing PR/release
workflows. After merge, dispatch the manual release workflow; it derives tag
`v0.7.1` from the manifest and creates the GitHub release and tag if absent.

## Relevant Files

- `.github/workflows/ci.yml` — pull-request CI; currently pins checkout/setup-node
  to v4 and runs lint, build, version checks, E2E tests, and Chrome/Edge smoke.
- `.github/workflows/release-on-version-change.yml` — same-repository version
  bump PR candidate build; also pins checkout/setup-node to v4 and
  upload-artifact to v4.
- `.github/workflows/release.yml` — manual release workflow; builds and checks
  artifacts, then uses `gh release create` / `gh release upload`.
- `manifest.json` — canonical extension version, to become 0.7.1.
- `package.json`, `package-lock.json` — synchronized application/package
  version fields.
- `.nvmrc` — project runtime version 22; retain unless independent evidence
  requires changing it.
- `README.md` — release overview contains stale 0.7.0 “in progress” wording.
- `docs/release-playbook.md` — retain historical 0.7.0 provenance; update
  current release/support wording as appropriate.
- `scripts/e2e-release-packaging.test.mjs` — existing workflow and release
  regression tests; update its expected upload-artifact reference and add a
  focused assertion for the workflow action references/runtime migration.
- `scripts/sync-version-from-manifest.js`,
  `scripts/check-release-version-sync.js`,
  `scripts/detect-manifest-version-change.js` — existing synchronization,
  consistency, and candidate-trigger behavior to reuse, not rewrite.

### New Files

- None for implementation; use the existing workflow and test files.

## Implementation Plan

### Phase 1: Foundation

- Recheck all `uses:` entries in the three workflow files and verify each
  action's `action.yml` at the exact referenced tag. Upgrade first-party
  checkout/setup-node/upload-artifact references from v4 to the Node
  24-compatible v7 major releases. Retain setup-chrome v2 and setup-edge v1
  only while their referenced tags declare Node 24.
- Do not add `ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION` or a Node 20 opt-out.
  Do not change `.nvmrc` as a proxy for action runtime; it governs project Node.
- Update `manifest.json` to 0.7.1 and run `npm run version:sync` so
  `package.json` and both package-lock root version values stay aligned.

### Phase 2: Core Implementation

- Review every tracked 0.7.0 mention with `git grep -n -F '0.7.0'`. Refresh
  statements that describe the current release or work-in-progress state.
  Preserve historical provenance notes. Update the current Firefox support
  statement only to clarify that Firefox remains unsupported in 0.7.1.
- Extend `scripts/e2e-release-packaging.test.mjs` to catch stale workflow
  action references across all three workflows while preserving its existing
  checks for triggers, permissions, smoke tests, artifact packaging, and
  publication behavior.
- Do not hand-edit generated `dist/` or `dist-firefox/` artifacts. Rebuild the
  Chromium output and let `release:check-version` validate it.

### Phase 3: Integration

- Create a focused branch from current `main` (for example,
  `chore/issue-140-actions-and-0.7.1`) and open a PR linked with `Closes #140`.
- Require normal CI and, because this PR changes `manifest.json`, the
  same-repository release-candidate workflow. Review its packaged artifact;
  follow the existing release playbook's manual browser review if required
  for this release.
- After approval and merge, confirm `v0.7.1` is still absent, then manually
  dispatch **Release artifacts** on the merged `main` commit with `force=false`.
  The workflow uses the manifest version, packages the release, and creates
  GitHub Release `v0.7.1` against the workflow SHA (creating the tag if needed).
  Do not manually create a competing tag or use `force=true` for the initial
  publication.
- Verify the successful workflow run, tag target, release notes, and expected
  downloadable release assets. If the workflow fails, fix/re-run through the
  normal workflow; reserve `force=true` for an intentional rebuild of an
  already-existing release.

## Step by Step Tasks

### 1. Audit runtime and version inputs

- Review every action reference in the three workflow files, and inspect
  `action.yml` at each exact tag to confirm runtime support. Current findings:
  first-party v4 tags use Node 20; v7 tags use Node 24; browser action tags
  currently use Node 24.
- Check `git grep -n -E '0\\.7\\.[0-9]+'` across tracked files and inspect the
  canonical and generated manifest values. Confirm v0.7.0/v0.7.1 release and
  tag availability again immediately before release.
- **Acceptance:** The migration scope is limited to actual Node 20 action
  references; application Node 22 and historical version notes are not
  accidentally changed.

### 2. Update workflow action references

- Change checkout/setup-node references in all their occurrences in
  `ci.yml`, `release-on-version-change.yml`, and `release.yml` to verified
  Node 24-compatible releases (v7 as verified for this plan).
- Change the release-candidate upload-artifact reference to its verified
  Node 24-compatible release (v7).
- Keep Chrome/Edge setup references only after confirming their exact tags'
  runtime metadata; do not add a temporary runtime override.
- **Acceptance:** No workflow still references an affected Node 20 action
  release; triggers, job permissions, Node 22 setup, and artifact behavior
  remain unchanged.

### 3. Bump and synchronize the release version

- Change only the canonical `manifest.json` version to `0.7.1`.
- Run `npm run version:sync` to update `package.json`, `package-lock.json`
  top-level version, and `package-lock.json` `packages[""].version`.
- Refresh stale README current-status text and clarify current release support
  in the playbook without rewriting its 0.7.0 historical provenance.
- **Acceptance:** All canonical version checks report 0.7.1; generated outputs
  are rebuilt, not manually edited.

### 4. Add workflow regression coverage

- Update the existing upload-artifact workflow assertion in
  `scripts/e2e-release-packaging.test.mjs`.
- Add focused assertions covering updated action references in all three
  workflows and absence of the old Node 20 first-party majors; retain tests
  covering release dispatch/publication and CI triggers.
- **Acceptance:** The release packaging E2E test fails if one workflow is left
  on the old action major or if the publishing/candidate behavior regresses.

### 5. Open and review the PR

- Start from updated `main`, make the focused branch, run the validation
  commands below, and open a PR that links issue #140.
- Wait for `CI` and `Release candidate on version bump` checks to pass. Confirm
  the candidate artifact is labeled for v0.7.1 and review its contents.
- Obtain required approval and merge only after checks pass.
- **Acceptance:** The merged PR contains workflow/version/docs/test changes
  only, and all required checks are green.

### 6. Run validation and publish/verify the release

- Execute the Validation Commands below before merge and verify the equivalent
  CI checks on the PR.
- After merge, verify no `v0.7.1` release/tag was created by another actor,
  dispatch the manual **Release artifacts** workflow on `main` with
  `force=false`, then verify its successful run, generated `v0.7.1` tag,
  release page, and assets. This is the only publishing step; do not publish
  from this planning task.
- **Acceptance:** GitHub Release `v0.7.1` exists, points at the reviewed merged
  commit, contains the expected artifacts, and no Node 20 action runtime
  warning remains in the relevant successful workflow runs.

## Testing Strategy

### Unit Tests

- Run `npm run test:e2e`; it includes `scripts/e2e-release-packaging.test.mjs`
  and the changed workflow assertions.
- Run `npm run version:check` and `npm run release:check-version` to verify
  canonical and built version synchronization.

### Edge Cases

- A missed checkout/setup-node/upload-artifact reference in any one of the
  three workflows.
- Accidental change of `.nvmrc` or confusion between project Node 22 and action
  runtime Node 24.
- `package-lock.json` top-level version matches but `packages[""].version`
  does not.
- Historical 0.7.0 provenance is erased or stale current-status prose remains.
- A release/tag appears before dispatch, the generated tag points to a
  different commit, or `force=true` overwrites assets unintentionally.
- Generated manifests are stale in a local build; rebuild before packaging
  instead of committing generated output.

## Acceptance Criteria

- All action references in the active workflows use Node 24-compatible
  releases, confirmed against action metadata at the referenced tags; no
  temporary Node 20 allowance is configured.
- Project Node remains 22 unless separately justified.
- `manifest.json`, `package.json`, and both package-lock root version fields
  equal 0.7.1; the generated Chromium manifest is consistent after build.
- Current README/release guidance is accurate while historical 0.7.0 facts
  remain intact.
- Lint, build, version checks, E2E/compiler tests, browser smoke tests, and PR
  workflows pass.
- After approval/merge, the existing release workflow publishes the expected
  `v0.7.1` release and tag with verified assets.

## Validation Commands

Run from the PR branch with the repository's Node 22 environment. The Clang
fetch is required for compiler and packaging checks:

```bash
npm ci
npm run fetch-clang
npm run version:sync
npm run version:check
npm run lint
npm run build
npm run release:check-version
npm run test:e2e
npm run test:e2e:compiler
npm run test:browser:chrome:extension
npm run test:browser:edge:extension
npm run test:browser:chrome:offline
npm run test:browser:edge:offline
npm run package:release
git diff --check
```

The pull-request CI and release-candidate workflows are the authoritative
workflow execution checks: confirm both pass, and confirm CI logs no longer
warn that an action uses Node 20. After merge and manual release dispatch,
verify `v0.7.1` using the GitHub release page and tag ref, check that the tag
resolves to the merged commit, and download/list the published release assets.
Use `npm run test:browser:brave` with
`BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS=1` and
`npm run test:browser:chromium` only when those local browsers are available;
the existing CI gates automate Chrome and Edge.

## Notes

- GitHub announced Node 20's removal from Actions runners on September 23,
  2026. See the
  [GitHub Changelog](https://blog.github.com/changelog/2026-09-23-node-20-is-no-longer-available-in-github-actions/).
- The release workflow is manual-only and requires `contents: write` for its
  publishing job. It creates a missing release/tag from the manifest version;
  the release job's `force` option replaces assets and should not be enabled
  for the first publication.
- No new application dependencies are required.

# Release Playbook

## Status and source of truth

`manifest.json` is the canonical version; `package.json` and both lockfile
version fields must match. The separately approved toolchain-only prerelease is
not an application release. Manual browser verification is part of PR review;
the release workflows run automated checks and do not enforce manual evidence.
The pinned Clang and LLD binaries are available from the
[toolchain-only mirror](https://github.com/kbuffardi/browser.cpp/releases/tag/toolchain-wasm-clang-v0.1.0);
their matching hashes establish byte identity, not independently verified
build provenance. For 0.7.0 the maintainer accepted the upstream release
digests and published source/build information, with that trust limitation.
The [upstream compiler release](https://github.com/cppstudio-io/wasm-clang-runtime/releases/tag/v0.1.0)
and [build notes](https://github.com/cppstudio-io/wasm-clang-runtime/blob/v0.1.0/docs/build-notes.md)
document the source and build process; the binaries have not been independently
rebuilt or attested. WASI SDK archives remain pinned upstream.
The standard WASI command startup emits `C++ program terminated` for uncaught
throws and `noexcept` termination; custom/no-entry builds do not use that
wrapper. Standard startup installs the default handler before global
constructors, preserving handlers installed by constructors or `main`.
Headless Chrome 137.0.7151.119 and Edge 159.0.4402.72 passed real-extension
toolbar stream and exception smoke tests and terminal `-flto` exception tests
using an in-memory workspace fixture. These checks do not establish offline,
real-folder, or full-suite acceptance.

Node 22.24 passed host/compiler/exception/debug regression cases and the
48-case exception matrix against the reproducible sysroot. Chrome 136 failed
to compile the exception fixture,
while Chrome 137 passed plain and LTO prototype checks. A packaged Chrome 137
extension smoke also passed behind a deny proxy; this is not OS-disconnected
native-folder validation.
`.nvmrc` remains on Node 22.

## Automated gates

The general CI workflow runs on pull requests and by manual dispatch. The
same-repository version-bump PR workflow and the manually dispatched release
workflow also run:

1. Install dependencies, fetch pinned artifacts, check version sync, lint and build.
2. Run `npm run test:e2e`.
3. Run `npm run test:e2e:compiler`, including real toolchain exception tests in
   `scripts/e2e-exceptions.test.mjs` and compiler host tests in
   `scripts/e2e-compiler-host.test.mjs`, plus the 48-cell standard,
   optimization, LTO, debug and translation-unit matrix in
   `scripts/e2e-exceptions-matrix.test.mjs`.
4. Install Chrome for Testing and Microsoft Edge, then run each extension smoke
   test. The gate rejects Chrome's hosted fallback and requires a real
   extension ID. A missing browser or failed check is a failure, not a skip.
5. Package and extract the Chromium-family ZIP, then run both extension smokes
   with the deny proxy and HTTP/HTTPS canaries enabled.

The candidate and release workflows also package one Chromium-family ZIP with
the third-party notices.

The browser smoke checks real-extension loading, toolbar exceptions,
terminal LTO and termination diagnostics with an in-memory workspace.
The packaged Chrome and Edge smoke tests also deny network requests through
a proxy and check HTTP and HTTPS canaries. These automated tests do **not**
establish OS-level network disconnection or native-folder acceptance.
Manual offline and native-folder testing can be performed during PR review.
A passing Node test is not a browser pass. The version-bump PR workflow uploads
a release candidate after its automated checks pass; forked PRs do not run it.

For a local check on a clean checkout:

```bash
npm ci
npm run fetch-clang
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
```

For Chrome, check the smoke output includes a real `Extension ID:` rather than
`<hosted-fallback>`. `release:clean` deletes generated directories; do not run
it on a workspace containing files you need. The packaged smoke commands use
the existing `dist/` and do not clean it: stale files can change the ZIP hash.
Use a clean checkout or a freshly cleaned release build for artifact evidence.

## Manual browser review

During PR review, test the **packaged ZIP**, not merely the development build,
in Brave and standalone Chromium. Record the commit SHA, ZIP SHA256, browser
versions, operating system, test date, results, and links or paths to logs or
screenshots. Test with networking blocked after installation:

- For Brave, explicitly enable **File System Access API** at
  `brave://flags/#file-system-access-api`, relaunch, and record the opt-in.
  The flag is browser-wide, exposes the API to other eligible sites, and does
  not itself grant file access. Default Brave does not meet full parity.
- Load the unpacked contents of the ZIP and open the real extension page.
- Compile and run cross-file and standard-library exceptions, with and without
  `-flto`; check stdout, diagnostics, and exit status, including uncaught errors.
- Exercise stdin/EOF, workspace file reads and writes, session restore, and
  Memory Debug Mode, including a caught-exception leak check.
- Complete the workspace checklist in the README and record any limitations.

Use the approved C++14/17/20, optimization, LTO, Memory Debug, and
single/multi-file matrix as appropriate to the review. Record failures and any
limitations. Measure artifact size and timings without treating unagreed
thresholds as gates.

The release workflow is **manual only**, not triggered by pushes. Its
`force=true` option replaces existing release assets after the automated checks.

## Browser and deployment scope

Chrome, Edge, Brave and Chromium are release targets.
Brave support requires the documented File System Access API opt-in. The
packaged Chrome 137 proxy smoke supports the declared minimum but does not
replace manual acceptance.

Firefox remains unsupported for 0.7.1. No Firefox package, AMO submission, or signed
XPI is part of the release. Firefox source is retained for migration and a
future removal follow-up. Store submission and post-publication installation
checks remain human-owned.

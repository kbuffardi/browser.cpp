# browser.cpp

An in-browser **C++20 IDE** delivered as a Chrome / Chromium extension.

| Feature | Detail |
|---------|--------|
| Editor | Monaco Editor (the engine behind VS Code) |
| Compiler | WASM-native Clang (runs entirely in the browser, offline) |
| Terminal | xterm.js with a bash-like shell and live line input on Chromium; Firefox support is deprecated |
| File access | File System Access API on Chromium; Firefox fallback flows are deprecated |
| File I/O | `fstream` / `ifstream` / `ofstream` – read and write workspace files at runtime |
| Standards | C++14 · C++17 · **C++20** (selectable in the toolbar) |
| Memory debugging | Opt-in UBSan diagnostics and hardened libc++ bounds checks |

---

## Quick start

### 1 – Install Node dependencies

```bash
npm install
```

### 2 – Fetch the pinned WASM toolchain

The 0.7.0 toolchain transition is in progress. Fetch the pinned compiler,
linker and sysroot, which are not stored in this repository:

```bash
npm run fetch-clang
```

The fetcher verifies pinned hashes; see `scripts/fetch-clang-wasm.js` for sources.
This does not by itself establish release readiness or offline correctness.

### 3 – Build the extension

```bash
npm run lint           # lint the repository
npm run build          # production build → dist/
# or
npm run dev            # development build with watch mode
```

### 4 – Load in Chrome / Edge / Brave / Chromium

1. Open **chrome://extensions**, **edge://extensions**, **brave://extensions**,
   or **chromium://extensions**
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked** and select the `dist/` folder
4. Click the browser.cpp icon in the toolbar (or press the extension button)
   to open the IDE in a new tab

---

## Architecture

```
browser.cpp/
├── manifest.json                  Chrome extension manifest (MV3)
├── package.json                   NPM scripts & dependencies
├── webpack.config.js              Build configuration
│
├── src/
│   ├── background/
│   │   ├── background-main.js     Shared background logic
│   │   ├── firefox-background.js  Firefox background script entry
│   │   └── service-worker.js      Chromium MV3 service worker entry
│   ├── ui/
│   │   ├── index.html             IDE shell
│   │   ├── styles.css             VS Code–inspired dark theme
│   │   ├── app.js                 Entry point – boots all subsystems
│   │   ├── editor.js              Monaco editor setup & diagnostic API
│   │   ├── terminal.js            xterm.js terminal + shell emulator
│   │   ├── filesystem.js          File System Access API wrapper
│   │   ├── settings.mjs           Extension-wide settings + Settings drawer
│   │   └── toolbar.js             Toolbar buttons & keyboard shortcuts
│   └── workers/
│       ├── compiler.worker.js     WASM Clang loader, compile, WASI run
│       └── memory-debug.mjs       UBSan flags, imports, and diagnostics
│
├── scripts/
│   ├── generate-icons.js          Generates PNG extension icons (prebuild)
│   └── fetch-clang-wasm.js        Fetches pinned compiler, linker and sysroot
│
├── dist/                          ← Chromium-family unpacked extension output
│   ├── manifest.json
│   ├── index.html
│   ├── bundle.js
│   ├── service-worker.js
│   ├── firefox-background.js
│   ├── compiler.worker.js
│   ├── editor.worker.js            (emitted by monaco-editor-webpack-plugin)
│   ├── ts.worker.js                (emitted by monaco-editor-webpack-plugin)
│   ├── icons/
│   └── clang/
│       ├── clang.wasm
│       ├── lld.wasm
│       └── sysroot.tar
```

### Compile & run pipeline

The compiler worker and WASI-hosted toolchain integration are being updated for
0.7.0. The output program runs via the WASI shim, with output sent to the
terminal. The real worker, offline path, and exception matrix must pass the
release gates before this transition is considered complete.

---

## fstream / File I/O

When a folder is opened with **Ctrl+O** (or **Open folder**), the compiled program
can read and write files in that folder using standard C++ file streams:

```cpp
#include <fstream>
#include <string>

int main() {
    // Read a file
    std::ifstream in("input.txt");
    std::string line;
    while (std::getline(in, line)) { /* … */ }

    // Write a file
    std::ofstream out("output.txt");
    out << "Hello from browser.cpp!\n";
}
```

**How it works:** Before each run the extension reads all workspace files into
an in-memory virtual filesystem (VFS) that is exposed to the WASM program via
the WASI `snapshot_preview1` file-system API.  After the program exits, any
files the program created or modified are written back to the real folder on
disk.  Opening a folder requests **read/write** permission so that outputs can
be persisted.

**When no folder is open,** `fstream` opens will fail as expected
(`failbit` is set), and no files are written back.

---

## C++ and runtime support

browser.cpp supports C++14, C++17, and C++20 compilation plus common in-memory
libc++/STL use (containers, strings, algorithms, smart pointers, and streams).
`stdout`/`stderr`, random bytes, wall-clock time, supported live line-buffered
stdin, and workspace-backed `fstream`/`ifstream`/`ofstream` are available. See
[fstream / File I/O](#fstream--file-io) for the workspace write-back model.

This is not an exhaustive STL compatibility matrix: availability ultimately
depends on the bundled WASI libc/libc++ sysroot and browser.cpp's narrow runtime
shim. OS-dependent features are intentionally limited:

- No networking or sockets; no subprocesses, shell execution, `system`, `fork`,
  or `exec`.
- No real environment variables and fixed program arguments (`./a.out` only).
- No reliable `std::thread` or thread-backed concurrency support; this is not a
  raw POSIX terminal.
- No full host-filesystem semantics beyond the opened workspace: do not rely on
  directory iteration, symlinks, permissions, or other platform-specific file
  operations. Locale databases and other platform-specific facilities are also
  not guaranteed.

### Memory Debug Mode

Open **Settings** from the top-right toolbar to enable **Memory Debug Mode**.
The setting is extension-wide, saves automatically, defaults to off, and applies
to toolbar, keyboard-shortcut, and terminal `g++`/`clang++` compiles.

When enabled, browser.cpp adds fatal UndefinedBehaviorSanitizer checks and
libc++ debug hardening. Supported failures print a source-aware diagnostic to
the terminal, preserve output written before the failure, and terminate the
program with a nonzero exit status. For example, statically knowable array
bounds violations are reported by UBSan, while hardened libc++ checks detect
invalid `std::vector::operator[]` access.

Memory Debug Mode intentionally does not claim full AddressSanitizer coverage.
The current `wasm32-wasi` target does not support ASan, so arbitrary heap
overruns, use-after-free, and every invalid pointer access are not guaranteed to
be detected. Instrumented builds may also be larger and run more slowly. See
[Clang's official UBSan documentation](https://clang.llvm.org/docs/UndefinedBehaviorSanitizer.html)
for the sanitizer's checks and reporting behavior.

---



| Action | Shortcut |
|--------|----------|
| Compile & Run | **F5** |
| Compile only | **Ctrl+Shift+B** |
| Run (last build) | **Ctrl+Shift+R** |
| Save | **Ctrl+S** |
| Open folder | **Ctrl+O** |
| New | **Ctrl+N** |
| Clear terminal | **Ctrl+K** |

---

## Terminal commands

| Command | Description |
|---------|-------------|
| `g++ [files…] [flags] [-std=c++NN] [-o out]` | Compile explicit source files (e.g. `g++ main.cpp other.cpp`). With no files given, compiles the current editor buffer. `.c`/`.cc` inputs are rejected in this MVP. |
| `./a.out` / `./<name>` | Run the last compiled binary (use `./<name>` after `-o <name>`) |
| `clear` | Clear the terminal |
| `echo <text>` | Print text |
| `ls [-R] [dir]` | List files/folders from the opened workspace folder |
| `cd [dir]` | Change the current workspace directory |
| `mkdir [-p] <dir>` | Create workspace directories (`-p` creates missing parents) |
| `touch <file>` | Create an empty file in the opened workspace (existing files are not overwritten) |
| `rm [-r] <path>...` | Delete one or more workspace files; use `-r` for directories. Paths may use `..` only when they remain inside the opened workspace. |
| `cat <file>` | Print file contents |
| `pwd` | Print working directory |
| `help` | Show command list |

Folders opened in browser.cpp may still be git repositories, but the simulated
terminal does **not** support `git` commands; for example, `git status` returns
`bash: git: command not found`. Treat `.git` files and folders as ordinary
workspace content, and use a real local terminal for version control operations.

### Project builds

The toolbar **Compile** / **Compile & Run** buttons build the *whole opened
workspace*: every recursive `.cpp` and `.cxx` file is compiled and linked
together (`.c`/`.cc` are ignored for this MVP). When no folder is open, they fall
back to compiling the single editor buffer.

Builds reflect the live, in-memory project: unsaved edits in open tabs are
overlaid on top of the on-disk files before compiling, so local includes such as
`#include "other.cpp"` or `#include "app.hpp"` resolve against the opened folder
even when the referenced file has unsaved changes. Compiler/linker diagnostics
for all files print in the terminal, while inline editor markers stay scoped to
the active file. **Compile & Run** runs the actual built artifact (honouring a
`-o` name), not a hardcoded `a.out`.


---

## Browser compatibility and releases

The 0.7.0 release targets desktop Chrome, Edge, Brave, and Chromium. The
manifest requires Chromium 137 or later: exception fixtures fail in Chrome 136
and pass in Chrome 137. A packaged extension smoke also passed in Chrome 137;
the manual release acceptance remains outstanding.

Firefox is unsupported for 0.7.0. Existing Firefox source remains for migration
and future removal work; no Firefox release artifact or signing is planned.

Full parity requires:

- Manifest V3 extension APIs (`chrome.runtime`, `chrome.tabs`, `chrome.storage`)
- File System Access APIs (`showOpenFilePicker`, `showDirectoryPicker`,
  `showSaveFilePicker`)
- Web Workers and WebAssembly
- `SharedArrayBuffer` and `Atomics.waitAsync` for Chromium live interactive stdin
- Support for the selected WebAssembly exception encoding
- Managed browser policies that allow local file read/write prompts

Brave disables the File System Access API by default. To use native file and
folder access, open `brave://flags/#file-system-access-api`, set **File System
Access API** to **Enabled**, and relaunch Brave. This browser-wide setting makes
the API available to other eligible sites too; it does not itself grant them
access to files. To undo it, return the flag to **Default** and relaunch.
Default Brave without this opt-in does not meet the full-parity requirements.

### Release-blocking checks

Run the fast checks before browser-specific smoke tests:

```bash
npm run fetch-clang
npm run lint
npm run build
npm run test:e2e
npm run test:e2e:compiler
npm run version:check
npm run release:check-version
```

`test:preflight-clang` requires these files to exist under `dist/clang/`:
`clang.wasm`, `lld.wasm`, and `sysroot.tar`. Run
`npm run fetch-clang` before browser smoke tests or release packaging.

Run smoke tests for each Chromium-family target:

```bash
npm run test:browser:chrome
npm run test:browser:edge
BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS=1 npm run test:browser:brave
npm run test:browser:chromium
```

Chrome and Edge extension smoke tests are automated in the release workflows;
Brave and Chromium require documented manual pre-tag evidence. The smoke runner
can fall back to a hosted page in Chrome; a hosted fallback is **not** an
extension pass. Release gates require a real extension ID.

For release candidates triggered by a `manifest.json` version bump, GitHub Actions
uploads the shared Chromium-family release artifact for same-repo pull requests only. The
release workflow uses `manifest.json` as the version source of truth and expects
`package.json` to stay in sync with that value. See `docs/release-playbook.md`
for the full release flow and the remaining human-owned publish steps.

The smoke runner auto-discovers common browser install paths. Override discovery
with `CHROME_PATH`, `EDGE_PATH`, `BRAVE_PATH`, `CHROMIUM_PATH`, or a generic
`BROWSER_PATH`.
The Brave smoke uses a disposable profile, so it requires the explicit
`BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS=1` opt-in even if the user's Brave
profile has the flag enabled. It does not change the user's browser settings.
Set the same variable when running the aggregate `npm run test:browser`; it
only affects the Brave launch.

If auto-discovery misses a browser, set the path explicitly before running a
single target:

```bash
CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run test:browser:chrome
EDGE_PATH="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" npm run test:browser:edge
BRAVE_PATH="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS=1 npm run test:browser:brave
CHROMIUM_PATH="/Applications/Chromium.app/Contents/MacOS/Chromium" npm run test:browser:chromium
```

Common binary locations:

- macOS:
  - Chrome: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
  - Edge: `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`
  - Brave: `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`
  - Chromium: `/Applications/Chromium.app/Contents/MacOS/Chromium`
- Linux:
  - Chrome: `/usr/bin/google-chrome` or `/usr/bin/google-chrome-stable`
  - Edge: `/usr/bin/microsoft-edge` or `/usr/bin/microsoft-edge-stable`
  - Brave: `/usr/bin/brave-browser` or `/usr/bin/brave`
  - Chromium: `/usr/bin/chromium` or `/usr/bin/chromium-browser`
- Windows:
  - Chrome: `%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe`
  - Edge: `%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe`
  - Brave: `%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`
  - Chromium: `%LOCALAPPDATA%\\Chromium\\Application\\chrome.exe`

For CI, set the same variables on the job before invoking the smoke script, for
example:

```bash
export CHROME_PATH=/path/to/google-chrome
export EDGE_PATH=/path/to/msedge
export BRAVE_PATH=/path/to/brave-browser
export CHROMIUM_PATH=/path/to/chromium
npm run test:browser
```

Automated smoke tests validate extension load, required browser APIs, compiler
asset loading, Monaco rendering, default C++ compile-and-run, and console-error
absence. Native `showDirectoryPicker()` path selection is not exposed through a
stable Chromium DevTools automation API, so each release also needs this manual
check in every target browser:

1. Open a local folder.
2. Create a new source file.
3. Save and Save As.
4. Compile a multi-file project.
5. Run a program that reads stdin.
6. Write an output file with `std::ofstream`.
7. Close and reopen the browser, then restore the previous workspace.

### Release packages

Create the shared Chromium-family release ZIP from the built `dist/` contents:

```bash
npm run package:release
```

This writes:

- `release/browser-cpp-chromium-family-v<version>.zip` for Chrome, Edge, Brave, and Chromium
- `release/SHA256SUMS-v<version>.txt`
- `release/release-manifest-v<version>.json`

The release manifest tracks the browser package matrix:

- Chrome, Edge, Brave, and Chromium map to the same Chromium-family ZIP
- Firefox remains in release metadata as a deprecated, non-publishable target

Chrome, Edge, Brave, and Chromium share the same MV3 payload. The standard
build does not generate a Firefox distribution.

Store submission notes should state:

- Minimum browser version: establish and document an evidenced minimum before release
- Local file prompts are required for folder read/write
- Compiler assets are packaged with the extension
- Programs execute inside the extension's WASI/WebAssembly sandbox
- No remote code execution is used

### Release workflow

Use `.github/workflows/release.yml` to publish one GitHub Release per
`manifest.json` version. The manually dispatched workflow:

1. Reads `manifest.json.version`
2. Skips work if GitHub Release `v<version>` already exists
3. Verifies manifest-driven version sync
4. Cleans `dist/` and `release/`
5. Fetches the Clang toolchain
6. Runs lint, build, release validation, compiler tests, and Chrome/Edge extension smoke tests
7. Produces one Chromium-family ZIP plus checksums and release metadata
8. Verifies the tested ZIP hash, attaches supplied Brave/Chromium evidence,
   and creates or updates GitHub Release `v<version>`

Use `workflow_dispatch` with `force=true` to rebuild and re-upload assets for an
existing release. The workflow does **not** publish directly to browser stores.
Store publication and Chromium distribution remain human-owned steps.
Firefox deployment is deprecated and is not part of this workflow.

### Human-owned deployment instructions

These steps happen after the automated release workflow or local release commands
have produced a validated `release/` directory and, for GitHub-distributed
assets, published GitHub Release `v<version>`.

#### Chrome Web Store

1. Verify you still have access to the existing Chrome Web Store item for
   browser.cpp.
2. Upload `release/browser-cpp-chromium-family-v<version>.zip`.
3. Update listing copy, screenshots, privacy details, and reviewer notes if the
   release changes user-visible behavior, permissions, or file-access guidance.
4. Confirm the listing still describes the extension as a local-only WASI/WebAssembly
   compiler with user-approved file access prompts.
5. Submit the draft, monitor review, and address any reviewer questions.
6. After publication, install/update from the public listing and verify the
   release in Chrome.

#### Microsoft Edge Add-ons

1. Verify the Microsoft Partner Center account is active, or create it before
   the first Edge release.
2. Create the Edge Add-ons listing if one does not exist yet.
3. Upload `release/browser-cpp-chromium-family-v<version>.zip`.
4. Complete the store listing fields, availability/market settings, privacy
   links, and any certification notes requested by Partner Center.
5. Submit for certification and respond to reviewer feedback.
6. After publication, install/update from the Edge Add-ons listing and verify
   the release in Edge.

#### Brave

1. Run `npm run test:browser:brave`.
2. Load the validated release in Brave and complete the manual QA checklist
   below.
3. Install the published Chrome Web Store listing in Brave and verify the
   end-user install/update flow.
4. If Brave-specific notes are needed for users or reviewers, add them to the
   project documentation before announcing the release.

Brave does not use a separate store submission flow here; it rides on Chrome Web
Store compatibility plus Brave-specific validation.

#### Chromium

1. Verify that GitHub Release `v<version>` includes:
   - `release/browser-cpp-chromium-family-v<version>.zip`
   - `release/SHA256SUMS-v<version>.txt`
   - `release/release-manifest-v<version>.json`
2. Publish manual installation instructions for Chromium users, including that
   the extension is loaded outside a browser store.
3. Verify the packaged artifact can be loaded in Chromium and passes the manual
   QA checklist below.

There is no official Chromium extension store in this workflow; Chromium is a
manual/GitHub-distributed channel.

#### Firefox (deprecated)

Firefox deployment is suspended. Do not publish to AMO, configure AMO signing
secrets for normal releases, or distribute a Firefox XPI. If migration or
removal work requires a compatibility check, use a separately prepared local
Firefox build; it is not a release gate.

### Manual release QA checklist

Perform these checks in Chrome, Edge, Brave, and Chromium before publishing:

1. Open a local folder.
2. Create a new source file.
3. Save and Save As.
4. Compile a multi-file project.
5. Run a program that reads stdin.
6. Write an output file with `std::ofstream`.
7. Close and reopen the browser, then restore the previous workspace.
8. With networking blocked, compile and run cross-file and standard-library
   exception cases with and without `-flto`, and verify stdout, diagnostics,
   exit status, stdin and workspace write-back.

---

## Known limitations

- **Binary size**: The Clang WASM binary is large; first load may take a few
  seconds.  Subsequent loads use the browser cache.
- **No network access**: Programs run in a sandboxed WASI environment with no
  socket support.
- **Standard library**: Only the subset of libc/libc++ compiled into the WASM
  sysroot is available.
- **Memory Debug Mode scope**: UBSan and hardened libc++ catch supported
  undefined behavior and standard-library precondition violations, but do not
  provide ASan-style heap, use-after-free, or comprehensive pointer checking.
- **C++ exceptions**: 0.7.0 exception support is under integration and is not
  release-validated. Do not rely on it until the release matrix passes.
- **Execution time**: Long-running programs may trigger the browser's "unresponsive
  script" dialog.  The compiler runs in a dedicated Web Worker to avoid blocking
  the UI.
- **Browser scope**: Chrome, Edge, Brave, and Chromium are targets subject to
  release validation; Firefox and Safari are outside the 0.7.0 release target.
- **Managed browsers**: Enterprise policies that block File System Access prompts
  prevent full local workspace read/write support.

---

## License

MIT

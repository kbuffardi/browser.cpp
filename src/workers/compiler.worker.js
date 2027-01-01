/**
 * src/workers/compiler.worker.js
 *
 * Web Worker that hosts the WASI Clang + LLD WASM binaries.
 * It exposes a simple message-passing API
 * consumed by toolbar.js:
 *
 *  Inbound messages (from main thread):
 *    { type: 'compile', sourcePaths: string[], files: Array<{path,content}>,
 *                       std: string, flags: string[], primarySourcePath, outputName }
 *    { type: 'run', stdinMode: 'interactive', sharedBuffer: SharedArrayBuffer,
 *                   vfsFiles, binaryBytes?: Uint8Array }
 *    { type: 'run', stdinMode: 'interactive-message', stdinSessionId: string,
 *                   vfsFiles, binaryBytes?: Uint8Array }
 *    { type: 'stdin-data', stdinSessionId: string, bytes: Uint8Array }
 *    { type: 'stdin-eof', stdinSessionId: string }
 *    { type: 'run', stdinMode: 'none', vfsFiles, binaryBytes?: Uint8Array }
 *    { type: 'status'  }
 *
 *  Outbound messages (to main thread):
 *    { type: 'compiler-loading',  progress: 0-100 }
 *    { type: 'compiler-ready'   }
 *    { type: 'compiler-error',   message: string }
 *    { type: 'compile-start'    }
 *    { type: 'compile-result',   success: bool, diagnostics: string,
 *                                outputPath: string|null, outputBytes: Uint8Array|null,
 *                                diagnosticsByPath: object }
 *    { type: 'run-start'        }
 *    { type: 'stdout',           data: string }
 *    { type: 'stderr',           data: string }
 *    { type: 'run-result',       exitCode: number,
 *                                vfsChanges: Array<{path,bytes}>,
 *                                vfsDeletes: string[] }
 *    { type: 'status-reply',     state: string }
 *
 * Compilation pipeline (multi-translation-unit project build):
 *   1. Fresh Clang instance  – run `clang++ -###` to get the full compile plan
 *                              (one `-cc1` step per source + one `wasm-ld` step)
 *   2. Fresh Clang instance per source – run `clang++ -cc1 …` → one object each
 *   3. Fresh LLD  instance   – run `wasm-ld …` to link all objects into a binary
 *
 * The compiler host creates a fresh WASI instance for each tool invocation.
 */

'use strict';

import { compileWithWasi } from './compiler-host.mjs';
import { parseDiagnostics } from '../ui/diagnostics.mjs';
import { createWasiRuntime } from './wasi-shim.mjs';
import {
  createMemoryDebugImports,
  isMemoryDebugRuntimeError,
  memoryDebugFlags,
  unsupportedMemoryDebugImports,
} from './memory-debug.mjs';
import { validateRunRequest, validateStdinMessage } from './run-request.mjs';
import {
  createStdinSessionRouter,
  createWasiImports,
  invokeWasiStart,
  supportsJspi,
} from './jspi-stdin.mjs';

// ── State ────────────────────────────────────────────────────────────────────

/** @type {'unloaded'|'loading'|'ready'|'error'} */
let compilerState = 'unloaded';

let clangModule = null;
let lldModule = null;

/**
 * Contents of sysroot.tar (C/C++ stdlib headers + libraries), cached once.
 * @type {ArrayBuffer|null}
 */
let sysrootBuffer = null;

/**
 * Raw bytes of the last successfully compiled WASM binary.
 * @type {Uint8Array|null}
 */
let compiledBinary = null;

const stdinSessions = createStdinSessionRouter((diagnostic) => {
  send({ type: 'stderr', data: `${diagnostic}\n` });
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function send(msg) {
  self.postMessage(msg);
}

/**
 * Resolve a URL relative to this worker script's location.
 * Works whether the script is served from an extension URL or localhost.
 */
function workerRelativeUrl(file) {
  const base = self.location.href.replace(/\/[^/]+$/, '/');
  return base + file;
}

// ── Compiler loader ──────────────────────────────────────────────────────────

async function loadCompiler() {
  if (compilerState === 'ready') return true;
  if (compilerState === 'loading') return false;

  compilerState = 'loading';
  send({ type: 'compiler-loading', progress: 0 });
  try {
    const exceptionHandlingProbe = Uint8Array.from([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
      10, 8, 1, 6, 0, 31, 64, 0, 11, 11,
    ]);
    if (!WebAssembly.validate(exceptionHandlingProbe)) {
      compilerState = 'error';
      send({
        type: 'compiler-error',
        message: 'Unsupported WebAssembly exception handling in this browser. Upgrade Chromium or use a compatible browser.',
      });
      return false;
    }
    const fetchBytes = async (name) => {
      const response = await fetch(workerRelativeUrl(`clang/${name}`));
      if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
      return response.arrayBuffer();
    };
    const [clangBytes, lldBytes, archive] = await Promise.all([
      fetchBytes('clang.wasm'), fetchBytes('lld.wasm'), fetchBytes('sysroot.tar'),
    ]);
    send({ type: 'compiler-loading', progress: 50 });
    [clangModule, lldModule] = await Promise.all([
      WebAssembly.compile(clangBytes), WebAssembly.compile(lldBytes),
    ]);
    sysrootBuffer = archive;
  } catch (err) {
    compilerState = 'error';
    send({
      type: 'compiler-error',
      message: `Failed to load compiler: ${err.message}\nRun: npm run fetch-clang, then rebuild the extension.`,
    });
    return false;
  }
  compilerState = 'ready';
  send({ type: 'compiler-loading', progress: 100 });
  send({ type: 'compiler-ready', capabilities: { jspi: supportsJspi() } });
  return true;
}

function normalizeCompilePath(path) {
  const value = String(path || 'input.cpp').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return value || 'input.cpp';
}

// ── Compile ──────────────────────────────────────────────────────────────────

/**
 * Compile a workspace project (one or more translation units) to a WASM binary:
 *   1. Fresh Clang instance  →  `-###` to get the full multi-TU build plan
 *   2. Fresh Clang instance *per source*  →  `-cc1 …` producing one object each
 *   3. Fresh LLD instance    →  `wasm-ld …` linking all objects into one binary
 *
 * @param {{
 *   sourcePaths: string[],
 *   files: Array<{path:string, content:string|Uint8Array}>,
 *   std?: string, flags?: string[],
 *   primarySourcePath?: string, outputName?: string|null,
 *   memoryDebugMode?: boolean,
 * }} request
 * @returns {Promise<{success:boolean, diagnostics:string, outputPath:(string|null),
 *                    diagnosticsByPath:object}>}
 */
async function compile(request) {
  const fail = (diagnostics) => ({ success: false, diagnostics, outputPath: null, diagnosticsByPath: {} });

  if (!await ensureReady()) return fail('Compiler not ready.');

  compiledBinary = null;

  const std       = request.std || 'c++20';
  const flags     = request.flags || [];
  const files     = request.files || [];
  const outputName = request.outputName || null;
  const sources = [...new Set((request.sourcePaths || []).map(normalizeCompilePath))];

  if (sources.length === 0) return fail('No source files to compile.');

  const memoryDebugMode = request.memoryDebugMode === true;
  const userFlags = [
    `-std=${std}`,
    '-Wall',
    '-Wextra',
    ...flags,
    ...memoryDebugFlags(memoryDebugMode),
  ];

  let result;
  try {
    result = await compileWithWasi({
      clang: clangModule,
      lld: lldModule,
      archive: sysrootBuffer,
      sources,
      files: files.filter((file) => file?.path && file.content != null).map((file) => ({
        ...file, path: normalizeCompilePath(file.path),
      })),
      flags: userFlags,
      outputName,
    });
  } catch (err) {
    return fail(`Compiler error: ${err.message}`);
  }

  const diagnostics = result.diagnostics.trim();
  const diagnosticsByPath = groupDiagnostics(diagnostics);
  if (!result.success) {
    return { success: false, diagnostics, outputPath: null, diagnosticsByPath };
  }
  compiledBinary = result.outputBytes;

  if (memoryDebugMode) {
    try {
      const module = await WebAssembly.compile(compiledBinary);
      const unsupported = unsupportedMemoryDebugImports(module);
      if (unsupported.length > 0) {
        compiledBinary = null;
        const names = unsupported.map(({ module: namespace, name }) => `${namespace}.${name}`);
        return fail(`Linker error: undefined symbol${names.length === 1 ? '' : 's'}: ${names.join(', ')}`);
      }
    } catch (err) {
      compiledBinary = null;
      return fail(`Memory Debug Mode validation failed: ${err.message}`);
    }
  }

  const outputPath = normalizeCompilePath(outputName || result.outputPath);
  return {
    success: true,
    diagnostics,
    outputPath,
    outputBytes: compiledBinary,
    diagnosticsByPath,
  };
}

/** Group parsed diagnostics by normalised source path for the UI. */
function groupDiagnostics(text) {
  const byPath = {};
  for (const d of parseDiagnostics(text)) {
    (byPath[d.path] ||= []).push(d);
  }
  return byPath;
}

// ── Run ──────────────────────────────────────────────────────────────────────

/**
 * Instantiate and execute the compiled WASM binary with a minimal WASI shim.
 *
 * @param {{
 *   stdin: ({mode:'interactive',sharedBuffer:SharedArrayBuffer}|
 *           {mode:'interactive-message',sessionId:string}|
 *           {mode:'none'}),
 *   vfsFiles:Array<{path:string,bytes:Uint8Array}>,
 *   binaryBytes:Uint8Array|null
 * }} request validated run request
 */
async function run({ stdin, vfsFiles = [], binaryBytes = null }) {
  if (binaryBytes) {
    compiledBinary = binaryBytes instanceof Uint8Array
      ? new Uint8Array(binaryBytes)
      : new Uint8Array(binaryBytes);
  }

  if (!compiledBinary) {
    send({ type: 'stderr', data: 'No compiled binary. Please compile first.\n' });
    send({ type: 'run-result', exitCode: 1, vfsChanges: [], vfsDeletes: [] });
    return;
  }

  let memoryDebugReportSeen = false;
  const wasiRuntime = createWasiRuntime({
    stdin,
    onStdout: (text) => send({ type: 'stdout', data: text }),
    onStderr: (text) => {
      if (/assertion .* failed:/.test(text)) memoryDebugReportSeen = true;
      send({ type: 'stderr', data: text });
    },
  });
  wasiRuntime.initRunVfs(vfsFiles);
  const useJspi = stdin.mode === 'interactive-message';
  if (useJspi) {
    stdinSessions.activate(stdin.sessionId, wasiRuntime);
  }
  let exitCode = 0;

  try {
    const wasiImports = useJspi
      ? createWasiImports(wasiRuntime.wasi)
      : wasiRuntime.wasi;
    const module = await WebAssembly.compile(compiledBinary);
    const unsupported = unsupportedMemoryDebugImports(module);
    if (unsupported.length > 0) {
      throw new Error(`Unsupported WebAssembly import: ${unsupported[0].module}.${unsupported[0].name}`);
    }
    let instance = null;
    const memoryDebugImports = createMemoryDebugImports({
      module,
      getMemory: () => instance?.exports.memory,
      onStderr: (text) => {
        memoryDebugReportSeen = true;
        send({ type: 'stderr', data: text });
      },
    });
    instance = await WebAssembly.instantiate(module, {
      wasi_snapshot_preview1: wasiImports,
      ...memoryDebugImports,
    });

    // Give the WASI shim access to the module's memory
    wasiRuntime.setMemory(instance.exports.memory);

    // WASI entry point
    if (useJspi) await invokeWasiStart(instance);
    else instance.exports._start();
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError && wasiRuntime.getExitCode() !== null) {
      exitCode = wasiRuntime.getExitCode();
    } else if (isMemoryDebugRuntimeError(e)) {
      exitCode = e.exitCode;
    } else if (typeof WebAssembly.Exception === 'function' && e instanceof WebAssembly.Exception) {
      send({ type: 'stderr', data: 'Uncaught WebAssembly exception; the thrown value and its type are unavailable.\n' });
      exitCode = 1;
    } else if (e instanceof WebAssembly.RuntimeError) {
      if (!memoryDebugReportSeen) {
        send({ type: 'stderr', data: `Runtime error: ${e.message}\n` });
      }
      exitCode = 134; // SIGABRT equivalent
    } else {
      send({ type: 'stderr', data: `Unexpected error: ${String(e)}\n` });
      exitCode = 1;
    }
  } finally {
    stdinSessions.clear(wasiRuntime);
  }

  // Flush any still-open writable file descriptors so their content is saved
  // even if the program exited without explicitly calling fclose / fstream dtor.
  wasiRuntime.flushRunFds();
  const vfsChanges = wasiRuntime.getDirtyVfsFiles();
  const vfsDeletes = wasiRuntime.getDeletedVfsFiles();

  send({ type: 'run-result', exitCode, vfsChanges, vfsDeletes });
}

// ── ensure ready helper ───────────────────────────────────────────────────────

async function ensureReady() {
  if (compilerState === 'ready') return true;
  if (compilerState === 'unloaded') return loadCompiler();
  return false;
}

// ── Message handler ──────────────────────────────────────────────────────────

self.onmessage = async ({ data }) => {
  switch (data.type) {
    case 'load':
      await loadCompiler();
      break;

    case 'compile':
      send({ type: 'compile-start' });
      try {
        const result = await compile({
          sourcePaths:       data.sourcePaths || [],
          files:             data.files || [],
          std:               data.std || 'c++20',
          flags:             data.flags || [],
          memoryDebugMode:   data.memoryDebugMode === true,
          primarySourcePath: data.primarySourcePath || null,
          outputName:        data.outputName || null,
        });
        send({ type: 'compile-result', primarySourcePath: data.primarySourcePath || null, ...result });
      } catch (err) {
        send({ type: 'compile-result', success: false, diagnostics: String(err), outputPath: null, diagnosticsByPath: {} });
      }
      break;

    case 'run': {
      const validation = validateRunRequest(data);
      if (!validation.ok) {
        send({ type: 'stderr', data: `${validation.error}\n` });
        send({ type: 'run-result', exitCode: 1, vfsChanges: [], vfsDeletes: [] });
        break;
      }
      if (
        validation.value.stdin.mode === 'interactive-message' &&
        !supportsJspi()
      ) {
        send({ type: 'stderr', data: 'Live Firefox stdin requires JSPI support.\n' });
        send({ type: 'run-result', exitCode: 1, vfsChanges: [], vfsDeletes: [] });
        break;
      }
      send({
        type: 'run-start',
        stdinMode: validation.value.stdin.mode,
        stdinSessionId: validation.value.stdin.sessionId,
      });
      await run(validation.value);
      break;
    }

    case 'stdin-data':
    case 'stdin-eof': {
      const validation = validateStdinMessage(data);
      if (!validation.ok) {
        send({ type: 'stderr', data: `${validation.error}\n` });
        break;
      }
      stdinSessions.route(validation.value);
      break;
    }

    case 'status':
      send({ type: 'status-reply', state: compilerState });
      break;

    default:
      console.warn('[compiler.worker] Unknown message type:', data.type);
  }
};

// Kick off loading immediately so the compiler is warm by the time the user clicks Run
loadCompiler();

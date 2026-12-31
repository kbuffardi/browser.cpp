import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { compileWithWasi } from '../src/workers/compiler-host.mjs';
import { createWasiRuntime } from '../src/workers/wasi-shim.mjs';

const artifactDir = process.env.COMPILER_ARTIFACT_DIR || path.resolve('dist/clang');
const artifacts = Promise.all([
  fs.readFile(path.join(artifactDir, 'clang.wasm')).then((bytes) => WebAssembly.compile(bytes)),
  fs.readFile(path.join(artifactDir, 'lld.wasm')).then((bytes) => WebAssembly.compile(bytes)),
  fs.readFile(path.join(artifactDir, 'sysroot.tar')),
]);

async function run(binary) {
  let stdout = '';
  const runtime = createWasiRuntime({ stdin: { mode: 'none' }, onStdout: (text) => { stdout += text; } });
  runtime.initRunVfs();
  const { instance } = await WebAssembly.instantiate(binary, { wasi_snapshot_preview1: runtime.wasi });
  runtime.setMemory(instance.exports.memory);
  try { instance.exports._start(); } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError) || runtime.getExitCode() !== 0) throw error;
  }
  return stdout;
}

for (const flags of [[], ['-flto']]) {
  test(`real compiler handles cross-file and standard-library exceptions ${flags.join(' ')}`, async () => {
    const [clang, lld, archive] = await artifacts;
    const result = await compileWithWasi({
      clang, lld, archive, sources: ['main.cpp', 'src/other.cpp'],
      flags: [...flags, '-std=c++20', '-DTEST_THROW_VALUE=42'],
      outputName: 'build/exceptions.wasm',
      files: [
        { path: 'main.cpp', content: '#include <iostream>\n#include <vector>\nvoid fail(); int main(){try {fail();} catch(int x){std::cout << x << "\\n";} try {std::vector<int>().at(0);} catch(const std::out_of_range&) {std::cout << "range\\n";}}' },
        { path: 'src/other.cpp', content: 'void fail(){throw TEST_THROW_VALUE;}' },
      ],
    });
    assert.equal(result.success, true, result.diagnostics);
    assert.equal(result.outputPath, 'build/exceptions.wasm');
    assert.equal(await run(result.outputBytes), '42\nrange\n');
  });
}

test('real compiler accepts a normalized output path', async () => {
  const [clang, lld, archive] = await artifacts;
  const result = await compileWithWasi({
    clang, lld, archive,
    sources: ['main.cpp'],
    files: [{ path: 'main.cpp', content: 'int main() { return 0; }' }],
    outputName: 'build/../program.wasm',
  });
  assert.equal(result.success, true, result.diagnostics);
  assert.ok(result.outputBytes.length > 0);
});

test('worker compiles overlays, reports diagnostics, and preserves run protocol', async () => {
  const previousSelf = globalThis.self;
  const previousFetch = globalThis.fetch;
  const messages = [];
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  globalThis.self = {
    location: { href: 'https://worker.invalid/compiler.worker.js' },
    postMessage(message) {
      messages.push(message);
      if (message.type === 'compiler-ready') resolveReady();
      if (message.type === 'compiler-error') rejectReady(new Error(message.message));
    },
  };
  globalThis.fetch = async (url) => {
    const bytes = await fs.readFile(path.join(artifactDir, path.basename(new URL(url).pathname)));
    return { ok: true, arrayBuffer: async () => bytes };
  };
  try {
    await import(pathToFileURL(path.resolve('src/workers/compiler.worker.js')).href);
    await ready;
    const dispatch = async (data) => {
      const start = messages.length;
      await globalThis.self.onmessage({ data });
      return messages.slice(start);
    };
    const compiled = await dispatch({
      type: 'compile', sourcePaths: ['./main.cpp', '/src/value.cpp', 'main.cpp'],
      primarySourcePath: 'main.cpp', outputName: 'build/program.wasm',
      flags: ['-DUSER_VALUE=41'],
      files: [
        { path: 'main.cpp', content: '#include <cstdio>\n#include "value.h"\n#warning worker-warning\nint main(){try {throw get();} catch(int n){FILE* in=fopen("seed.txt","r"); int seed=fgetc(in); fclose(in); FILE* f=fopen("out.txt","w"); fprintf(f,"%c%d",seed,n); fclose(f); printf("%d\\n",n); return 7;}}' },
        { path: 'value.h', content: 'int get();' },
        { path: 'src/value.cpp', content: 'int get(){return USER_VALUE+1;}' },
      ],
    });
    assert.equal(compiled[0].type, 'compile-start');
    const result = compiled.find((message) => message.type === 'compile-result');
    assert.equal(result.success, true, result.diagnostics);
    assert.equal(result.primarySourcePath, 'main.cpp');
    assert.equal(result.outputPath, 'build/program.wasm');
    assert.match(result.diagnostics, /worker-warning/);
    assert.ok(result.diagnosticsByPath['main.cpp']?.some((d) => d.severity === 'warning'));
    const execution = await dispatch({
      type: 'run', stdinMode: 'none',
      vfsFiles: [{ path: 'seed.txt', bytes: new TextEncoder().encode('X') }],
    });
    assert.equal(execution[0].type, 'run-start');
    assert.equal(execution.filter((message) => message.type === 'stdout').map((m) => m.data).join(''), '42\n');
    const runResult = execution.find((message) => message.type === 'run-result');
    assert.equal(runResult.exitCode, 7);
    assert.equal(new TextDecoder().decode(runResult.vfsChanges.find((f) => f.path === 'out.txt').bytes), 'X42');

    const failed = await dispatch({
      type: 'compile', sourcePaths: ['broken.cpp'], primarySourcePath: 'broken.cpp',
      files: [{ path: 'broken.cpp', content: 'int main() { return missing; }' }],
    });
    const failure = failed.find((message) => message.type === 'compile-result');
    assert.equal(failure.success, false);
    assert.ok(failure.diagnosticsByPath['broken.cpp']?.some((d) => d.severity === 'error'));
    const noBinary = await dispatch({ type: 'run', stdinMode: 'none', vfsFiles: [] });
    assert.match(noBinary.find((message) => message.type === 'stderr').data, /No compiled binary/);

    const missing = await dispatch({
      type: 'compile', sourcePaths: ['main.cpp'], memoryDebugMode: true,
      files: [{ path: 'main.cpp', content: 'int missing(); int main(){return missing();}' }],
    });
    const missingResult = missing.find((message) => message.type === 'compile-result');
    assert.equal(missingResult.success, false);
    assert.match(missingResult.diagnostics, /undefined symbol.*missing/);

    const debug = await dispatch({
      type: 'compile', sourcePaths: ['main.cpp'], memoryDebugMode: true,
      files: [{ path: 'main.cpp', content: 'int main(){int a[1]={1}; volatile int i=1; return a[i];}' }],
    });
    assert.equal(debug.find((message) => message.type === 'compile-result').success, true);
    const debugRun = await dispatch({ type: 'run', stdinMode: 'none', vfsFiles: [] });
    assert.match(debugRun.find((message) => message.type === 'stderr').data, /runtime error: out-of-bounds/);
    assert.equal(debugRun.find((message) => message.type === 'run-result').exitCode, 134);

    for (const source of [
      'int main(){throw 42;}',
      'void fail() noexcept {throw 42;} int main(){fail();}',
    ]) {
      const build = await dispatch({
        type: 'compile', sourcePaths: ['main.cpp'], files: [{ path: 'main.cpp', content: source }],
      });
      assert.equal(build.find((message) => message.type === 'compile-result').success, true);
      const run = await dispatch({ type: 'run', stdinMode: 'none', vfsFiles: [] });
      const stderr = run.filter((message) => message.type === 'stderr').map((message) => message.data).join('');
      assert.notEqual(run.find((message) => message.type === 'run-result').exitCode, 0);
      assert.match(stderr, /terminat|uncaught|runtime error/i);
      assert.doesNotMatch(stderr, /\[object WebAssembly\.Exception\]/);
    }

    for (const source of [
      '#include <cstdlib>\nint main(){try {std::_Exit(42);} catch(...) {return 10;}}',
      '#include <exception>\n#include <cstdlib>\nvoid handler(){std::_Exit(42);} void fail() noexcept {throw 1;} int main(){std::set_terminate(handler); fail();}',
    ]) {
      const build = await dispatch({
        type: 'compile', sourcePaths: ['main.cpp'], files: [{ path: 'main.cpp', content: source }],
      });
      assert.equal(build.find((message) => message.type === 'compile-result').success, true);
      const run = await dispatch({ type: 'run', stdinMode: 'none', vfsFiles: [] });
      assert.equal(run.find((message) => message.type === 'run-result').exitCode, 42);
    }

    // A module whose exported _start throws a WebAssembly tag with no payload.
    const throwingBinary = Uint8Array.from([
      0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,3,1,0,1,
      13,3,1,0,0,7,19,2,6,95,115,116,97,114,116,0,0,6,109,101,109,111,114,121,2,0,
      10,6,1,4,0,8,0,11,
    ]);
    const thrown = await dispatch({ type: 'run', stdinMode: 'none', vfsFiles: [], binaryBytes: throwingBinary });
    assert.match(thrown.find((message) => message.type === 'stderr').data, /uncaught WebAssembly exception/i);
    assert.notEqual(thrown.find((message) => message.type === 'run-result').exitCode, 0);
  } finally {
    globalThis.self = previousSelf;
    globalThis.fetch = previousFetch;
  }
});

test('worker reports unsupported WebAssembly exception handling before loading', async () => {
  const previousSelf = globalThis.self;
  const previousFetch = globalThis.fetch;
  const previousValidate = WebAssembly.validate;
  const messages = [];
  let fetched = false;
  globalThis.self = {
    location: { href: 'https://worker.invalid/compiler.worker.js' },
    postMessage: (message) => messages.push(message),
  };
  globalThis.fetch = () => { fetched = true; throw new Error('unexpected fetch'); };
  WebAssembly.validate = () => false;
  try {
    await import(`${pathToFileURL(path.resolve('src/workers/compiler.worker.js')).href}?unsupported`);
    const error = messages.find((message) => message.type === 'compiler-error');
    assert.match(error?.message || '', /unsupported WebAssembly exception handling/i);
    assert.match(error.message, /upgrade Chromium/i);
    assert.doesNotMatch(error.message, /fetch-clang/i);
    assert.equal(messages.some((message) => message.type === 'compiler-ready'), false);
    assert.equal(fetched, false);
    await globalThis.self.onmessage({ data: { type: 'status' } });
    assert.equal(messages.at(-1).state, 'error');
  } finally {
    WebAssembly.validate = previousValidate;
    globalThis.self = previousSelf;
    globalThis.fetch = previousFetch;
  }
});

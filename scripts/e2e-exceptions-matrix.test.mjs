import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { compileWithWasi } from '../src/workers/compiler-host.mjs';
import { createMemoryDebugImports, memoryDebugFlags, unsupportedMemoryDebugImports } from '../src/workers/memory-debug.mjs';
import { createWasiRuntime } from '../src/workers/wasi-shim.mjs';

const dir = process.env.COMPILER_ARTIFACT_DIR || path.resolve('dist/clang');
const tools = Promise.all([
  fs.readFile(path.join(dir, 'clang.wasm')).then((bytes) => WebAssembly.compile(bytes)),
  fs.readFile(path.join(dir, 'lld.wasm')).then((bytes) => WebAssembly.compile(bytes)),
  fs.readFile(path.join(dir, 'sysroot.tar')),
]);

const thrower = `
#include <iostream>
struct Cleanup { ~Cleanup() { std::cout << "destroyed\\n"; } };
void fail() { Cleanup cleanup; throw 42; }
`;
const main = `
#include <iostream>
#include <vector>
void fail();
struct Base { virtual ~Base() = default; };
struct Derived : Base {};
int main() {
  try { fail(); } catch (int value) { std::cout << "caught " << value << "\\n"; }
  try { std::vector<int>().at(0); }
  catch (const std::out_of_range&) { std::cout << "range\\n"; }
  try {
    try { throw Derived{}; }
    catch (const Base&) { std::cout << "base\\n"; throw; }
  } catch (const Derived&) { std::cout << "rethrow\\n"; }
  try { throw 7; } catch (...) { std::cout << "catch-all\\n"; }
}
`;

async function run(binary, debug) {
  let stdout = '';
  let stderr = '';
  let instance;
  const runtime = createWasiRuntime({
    stdin: { mode: 'none' },
    onStdout: (text) => { stdout += text; },
    onStderr: (text) => { stderr += text; },
  });
  runtime.initRunVfs();
  const module = await WebAssembly.compile(binary);
  if (debug) assert.deepEqual(unsupportedMemoryDebugImports(module), []);
  const imports = debug ? createMemoryDebugImports({
    module, getMemory: () => instance?.exports.memory, onStderr: (text) => { stderr += text; },
  }) : {};
  instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: runtime.wasi, ...imports });
  runtime.setMemory(instance.exports.memory);
  let exitCode = 0;
  try { instance.exports._start(); } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError) || runtime.getExitCode() === null) throw error;
    exitCode = runtime.getExitCode();
  }
  return { stdout, stderr, exitCode };
}

for (const standard of ['c++14', 'c++17', 'c++20']) {
  for (const optimization of ['-O0', '-O2']) {
    for (const lto of [false, true]) {
      for (const debug of [false, true]) {
        for (const multiFile of [false, true]) {
          const label = [standard, optimization, lto ? 'LTO' : 'plain', debug ? 'debug' : 'normal', multiFile ? 'multi-file' : 'single-file'].join(' ');
          test(`exceptions matrix: ${label}`, async () => {
            const [clang, lld, archive] = await tools;
            const files = multiFile
              ? [{ path: 'main.cpp', content: main }, { path: 'thrower.cpp', content: thrower }]
              : [{ path: 'main.cpp', content: thrower + main }];
            const result = await compileWithWasi({
              clang, lld, archive, sources: files.map((file) => file.path), files,
              flags: [`-std=${standard}`, optimization, ...(lto ? ['-flto'] : []), ...memoryDebugFlags(debug)],
            });
            assert.equal(result.success, true, result.diagnostics);
            assert.deepEqual(await run(result.outputBytes, debug), {
              stdout: 'destroyed\ncaught 42\nrange\nbase\nrethrow\ncatch-all\n', stderr: '', exitCode: 0,
            });
          });
        }
      }
    }
  }
}

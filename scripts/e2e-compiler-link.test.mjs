import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileWithWasi } from '../src/workers/compiler-host.mjs';
import { createWasiRuntime } from '../src/workers/wasi-shim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clangDir = process.env.COMPILER_ARTIFACT_DIR || path.join(repoRoot, 'dist', 'clang');
const tools = Promise.all([
  WebAssembly.compile(fs.readFileSync(path.join(clangDir, 'clang.wasm'))),
  WebAssembly.compile(fs.readFileSync(path.join(clangDir, 'lld.wasm'))),
]);
const archive = fs.readFileSync(path.join(clangDir, 'sysroot.tar'));

async function compileAndLink(source) {
  const [clang, lld] = await tools;
  return compileWithWasi({
    clang, lld, archive,
    sources: ['main.cpp'],
    files: [{ path: 'main.cpp', content: source }],
    flags: ['-std=c++20', '-Wall', '-Wextra', '-fno-exceptions'],
  });
}

async function run(binary) {
  let stdout = '';
  const runtime = createWasiRuntime({
    stdin: { mode: 'none' },
    onStdout: (text) => { stdout += text; },
  });
  runtime.initRunVfs();
  const { instance } = await WebAssembly.instantiate(binary, {
    wasi_snapshot_preview1: runtime.wasi,
  });
  runtime.setMemory(instance.exports.memory);
  try {
    instance.exports._start();
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError) || runtime.getExitCode() === null) throw error;
    assert.equal(runtime.getExitCode(), 0);
  }
  return stdout;
}

test('e2e: stream insertion of defined int and string return values links without C++ exception symbols', async () => {
  const result = await compileAndLink(`#include <iostream>
#include <string>

int val() { return 5; }
std::string label() { return "stream"; }

int main() {
  std::cout << val() << ' ' << label() << std::endl;
}
`);

  assert.equal(result.success, true, result.diagnostics);
  assert.doesNotMatch(result.diagnostics, /undefined symbol: __cxa_/);
  assert.match(await run(result.outputBytes), /5 stream/);
});

test('e2e: an undefined streamed function reports the user symbol at link time', async () => {
  const result = await compileAndLink(`#include <iostream>

int missing();

int main() {
  std::cout << missing() << std::endl;
}
`);

  assert.equal(result.success, false);
  assert.match(result.diagnostics, /undefined symbol: .*missing/);
  assert.doesNotMatch(result.diagnostics, /undefined symbol: __cxa_/);
});

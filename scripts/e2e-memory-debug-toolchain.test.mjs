import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createMemoryDebugImports,
  isMemoryDebugRuntimeError,
  memoryDebugFlags,
  unsupportedMemoryDebugImports,
} from '../src/workers/memory-debug.mjs';
import { compileWithWasi } from '../src/workers/compiler-host.mjs';
import { createWasiRuntime } from '../src/workers/wasi-shim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clangDir = process.env.COMPILER_ARTIFACT_DIR || path.join(repoRoot, 'dist', 'clang');
const tools = Promise.all([
  WebAssembly.compile(fs.readFileSync(path.join(clangDir, 'clang.wasm'))),
  WebAssembly.compile(fs.readFileSync(path.join(clangDir, 'lld.wasm'))),
]);
const archive = fs.readFileSync(path.join(clangDir, 'sysroot.tar'));

async function compileAndLink(source, flags) {
  const [clang, lld] = await tools;
  return compileWithWasi({
    clang, lld, archive,
    sources: ['main.cpp'],
    files: [{ path: 'main.cpp', content: source }],
    flags: ['-std=c++20', '-fno-exceptions', ...flags],
  });
}

async function runMemoryDebugBinary(binary) {
  let stdout = '';
  let stderr = '';
  let instance = null;
  let exitCode = 0;
  const runtime = createWasiRuntime({
    stdin: { mode: 'none' },
    onStdout: (text) => { stdout += text; },
    onStderr: (text) => { stderr += text; },
  });
  runtime.initRunVfs();
  const module = await WebAssembly.compile(binary);
  const memoryDebugImports = createMemoryDebugImports({
    module,
    getMemory: () => instance?.exports.memory,
    onStderr: (text) => { stderr += text; },
  });
  instance = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: runtime.wasi,
    ...memoryDebugImports,
  });
  runtime.setMemory(instance.exports.memory);

  try {
    instance.exports._start();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError && runtime.getExitCode() !== null) exitCode = runtime.getExitCode();
    else if (isMemoryDebugRuntimeError(error)) exitCode = error.exitCode;
    else if (error instanceof WebAssembly.RuntimeError) exitCode = 134;
    else throw error;
  }
  return { stdout, stderr, exitCode };
}

test('memory debug profile enables fatal UBSan checks and libc++ debug hardening', () => {
  const flags = memoryDebugFlags(true);

  assert.ok(flags.includes('-fsanitize=undefined'));
  assert.ok(flags.includes('-fno-sanitize-recover=all'));
  assert.ok(flags.includes('-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_DEBUG'));
  assert.ok(flags.includes('-Wl,--allow-undefined'));
  assert.deepEqual(memoryDebugFlags(false), []);
});

test('UBSan reports a source-aware array bounds failure and exits nonzero', async () => {
  const result = await compileAndLink(`#include <iostream>

int main() {
  std::cout << "before\\n";
  int values[2] = {1, 2};
  volatile int index = 2;
  std::cout << values[index] << '\\n';
}
`, memoryDebugFlags(true));

  assert.equal(result.success, true, result.diagnostics);
  const execution = await runMemoryDebugBinary(result.outputBytes);
  assert.match(execution.stdout, /before/);
  assert.match(execution.stderr, /main\.cpp:7:\d+: runtime error: out-of-bounds/);
  assert.notEqual(execution.exitCode, 0);
});

test('libc++ hardening reports vector subscript failures before trapping', async () => {
  const result = await compileAndLink(`#include <iostream>
#include <vector>

int main() {
  std::cout << "before\\n";
  std::vector<int> values = {1, 2};
  std::cout << values[2] << '\\n';
}
`, memoryDebugFlags(true));

  assert.equal(result.success, true, result.diagnostics);
  const execution = await runMemoryDebugBinary(result.outputBytes);
  assert.match(execution.stdout, /before/);
  assert.match(execution.stderr, /vector\[\] index out of bounds/);
  assert.notEqual(execution.exitCode, 0);
});

test('Memory Debug Mode keeps ordinary unresolved user symbols as build failures', async () => {
  const result = await compileAndLink(`extern "C" void __ubsan_handle_not_real();
int missing();

int main() {
  __ubsan_handle_not_real();
  return missing();
}
`, memoryDebugFlags(true));

  assert.equal(result.success, true, result.diagnostics);
  const module = await WebAssembly.compile(result.outputBytes);
  const unsupported = unsupportedMemoryDebugImports(module);
  assert.equal(unsupported.length, 2);
  assert.ok(unsupported.some(({ name }) => /missing/.test(name)));
  assert.ok(unsupported.some(({ name }) => name === '__ubsan_handle_not_real'));
});

test('Memory Debug Mode leaves a valid program runnable', async () => {
  const result = await compileAndLink(`#include <iostream>

int main() {
  std::cout << "safe\\n";
}
`, memoryDebugFlags(true));

  assert.equal(result.success, true, result.diagnostics);
  const module = await WebAssembly.compile(result.outputBytes);
  assert.deepEqual(unsupportedMemoryDebugImports(module), []);
  const execution = await runMemoryDebugBinary(result.outputBytes);
  assert.match(execution.stdout, /safe/);
  assert.equal(execution.stderr, '');
  assert.equal(execution.exitCode, 0);
});

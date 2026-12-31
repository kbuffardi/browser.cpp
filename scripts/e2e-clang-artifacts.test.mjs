import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { writeTar, sha256File, validateArtifacts } = require('./clang-artifact-utils');
const { INPUTS, buildSysroot, writeSelectedSysroot, assertSafeToReplace } = require('./fetch-clang-wasm');
const scratch = path.resolve(process.env.CLANG_ARTIFACT_TEST_DIR || 'scripts', `.artifact-test-${process.pid}`);

test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test('compiler and linker inputs use the repository toolchain mirror', () => {
  for (const name of ['clang22-noeh', 'lld22-noeh']) {
    const input = INPUTS.find((item) => item.name === name);
    assert.ok(input);
    assert.equal(input.url, `https://github.com/kbuffardi/browser.cpp/releases/download/toolchain-wasm-clang-v0.1.0/${name}`);
  }
  for (const input of INPUTS.filter((item) => item.name.startsWith('wasi-'))) {
    assert.match(input.url, /^https:\/\/github\.com\/WebAssembly\/wasi-sdk\/releases\//);
  }
});

test('normalized archives preserve long USTAR paths and are reproducible', () => {
  const root = path.join(scratch, 'tree');
  const longName = `${'a'.repeat(90)}/${'b'.repeat(90)}/header.h`;
  fs.mkdirSync(path.join(root, path.dirname(longName)), { recursive: true });
  fs.writeFileSync(path.join(root, longName), 'header contents');
  const first = path.join(scratch, 'first.tar');
  const second = path.join(scratch, 'second.tar');
  writeTar([{ dir: root, prefix: 'sysroot' }], first);
  fs.utimesSync(path.join(root, longName), new Date(0), new Date(0));
  writeTar([{ dir: root, prefix: 'sysroot' }], second);
  assert.equal(sha256File(first), sha256File(second));
  const listing = spawnSync('tar', ['-tf', first], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.ok(listing.stdout.split('\n').includes(`sysroot/${longName}`));
  const header = fs.readFileSync(first).subarray(0, 512);
  assert.equal(header[156], '0'.charCodeAt(0));
  assert.equal(header.subarray(257, 263).toString('ascii'), 'ustar\0');
  assert.notEqual(header[345], 0);
  const contents = spawnSync('tar', ['-xOf', first, `sysroot/${longName}`], { encoding: 'utf8' });
  assert.equal(contents.status, 0, contents.stderr);
  assert.equal(contents.stdout, 'header contents');
});

test('archive construction rejects links instead of silently omitting files', () => {
  const root = path.join(scratch, 'links');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'target'), 'x');
  fs.symlinkSync('target', path.join(root, 'link'));
  assert.throws(() => writeTar([{ dir: root, prefix: 'sysroot' }], path.join(scratch, 'link.tar')), /link|symbolic/i);
});

test('preflight rejects missing, stale and mixed artifacts even with valid WASM magic', () => {
  const root = path.join(scratch, 'verify');
  fs.mkdirSync(root, { recursive: true });
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  fs.writeFileSync(path.join(root, 'clang.wasm'), wasm);
  fs.writeFileSync(path.join(root, 'lld.wasm'), wasm);
  const entries = [
    { name: 'clang.wasm', sha256: sha256File(path.join(root, 'clang.wasm')) },
    { name: 'lld.wasm', sha256: sha256File(path.join(root, 'lld.wasm')) },
    { name: 'sysroot.tar', sha256: '0'.repeat(64) },
  ];
  assert.match(validateArtifacts(root, entries).join('\n'), /sysroot.tar.*missing/);
  fs.writeFileSync(path.join(root, 'sysroot.tar'), 'stale sysroot');
  fs.appendFileSync(path.join(root, 'lld.wasm'), 'mixed version');
  const errors = validateArtifacts(root, entries).join('\n');
  assert.match(errors, /sysroot.tar.*SHA-256/);
  assert.match(errors, /lld.wasm.*SHA-256/);
});

test('preflight rejects leftover Emscripten factories even with an otherwise coherent set', () => {
  const root = path.join(scratch, 'legacy');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'clang.wasm'), 'new compiler');
  fs.writeFileSync(path.join(root, 'clang.js'), 'old factory');
  const entries = [{ name: 'clang.wasm', sha256: sha256File(path.join(root, 'clang.wasm')) }];
  assert.deepEqual(validateArtifacts(root, entries, []), []);
  assert.match(validateArtifacts(root, entries, ['clang.js']).join('\n'), /clang.js.*stale/);
  fs.unlinkSync(path.join(root, 'clang.js'));
  fs.symlinkSync('missing-target', path.join(root, 'clang.js'));
  assert.match(validateArtifacts(root, entries, ['clang.js']).join('\n'), /clang.js.*stale/);
  fs.unlinkSync(path.join(root, 'clang.js'));
  fs.writeFileSync(path.join(root, 'unknown.wasm'), 'other toolchain');
  assert.match(validateArtifacts(root, entries, ['clang.js'], true).join('\n'), /unknown.wasm.*unexpected/);
});

test('sysroot builder rejects unverified input before extracting it', () => {
  const root = path.join(scratch, 'untrusted');
  fs.mkdirSync(root, { recursive: true });
  const archive = path.join(root, 'archive.tar.gz');
  fs.writeFileSync(archive, 'not an SDK archive');
  assert.throws(() => buildSysroot(archive, archive, root, path.join(root, 'sysroot.tar')), /SHA-256/);
  assert.equal(fs.existsSync(path.join(root, 'extracted')), false);
});

test('archive construction rejects unsafe and duplicate paths', () => {
  const root = path.join(scratch, 'paths');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'file'), 'x');
  const output = path.join(scratch, 'paths.tar');
  assert.throws(() => writeTar([{ dir: root, prefix: '../outside' }], output), /unsafe/i);
  assert.throws(() => writeTar([{ dir: root, prefix: 'root' }, { dir: root, prefix: 'root' }], output), /duplicate/i);
});

test('replacement refuses to delete unrelated files in the artifact directory', () => {
  const root = path.join(scratch, 'existing');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'clang.wasm'), 'old');
  assert.doesNotThrow(() => assertSafeToReplace(root));
  fs.writeFileSync(path.join(root, 'important.txt'), 'keep');
  assert.throws(() => assertSafeToReplace(root), /important.txt/);
  assert.equal(fs.readFileSync(path.join(root, 'important.txt'), 'utf8'), 'keep');
});

test('selected sysroot retains WASI preview 1 headers and non-LTO resources only', () => {
  const root = path.join(scratch, 'selection');
  const keep = [
    'wasi-sysroot-33.0+m/include/wasm32-wasip1/stdio.h',
    'wasi-sysroot-33.0+m/include/wasm32-wasip1/eh/c++/v1/vector',
    'wasi-sysroot-33.0+m/include/wasm32-wasip1/noeh/c++/v1/vector',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/crt1-command.o',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/libc.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/eh/libc++.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/eh/libunwind.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/noeh/libc++.a',
    'wasi-sysroot-33.0+m/share/libc++/v1/std.cppm',
    'wasi-sdk-33.0-arm64-macos/lib/clang/22/include/stddef.h',
    'wasi-sdk-33.0-arm64-macos/lib/clang/22/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a',
  ];
  const omit = [
    'wasi-sysroot-33.0+m/include/wasm32-wasip2/stdio.h',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/llvm-lto/22/libc.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/eh/llvm-lto/22/libunwind.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip1/noeh/llvm-lto/22/libc++.a',
    'wasi-sysroot-33.0+m/lib/wasm32-wasip2/libc.a',
    'wasi-sdk-33.0-arm64-macos/lib/clang/22/lib/wasm32-unknown-wasip2/libclang_rt.builtins.a',
    'wasi-sdk-33.0-arm64-macos/lib/clang/22/lib/wasm32-unknown-wasip1/llvm-lto/libclang_rt.builtins.a',
  ];
  for (const name of [...keep, ...omit]) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
  }
  const output = path.join(scratch, 'selected.tar');
  writeSelectedSysroot(root, output);
  const listing = spawnSync('tar', ['-tf', output], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(new Set(listing.stdout.trim().split('\n')), new Set(keep));
});

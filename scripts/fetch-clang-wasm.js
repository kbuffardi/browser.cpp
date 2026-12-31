'use strict';

/*
 * Issue #76 toolchain inputs. The noeh suffix refers to the WASI-hosted
 * compiler, not to the generated program. SDK 33 supplies both EH and non-EH
 * variants; the adapter must explicitly select the non-LTO EH libraries.
 * The generated tar keeps all Preview 1 headers, non-LTO Preview 1 libraries,
 * shared libc++ module sources, and Clang headers and Preview 1 builtins.
 * Other WASI targets and all llvm-lto runtime libraries are excluded.
 *
 * No mirror has yet been published in kbuffardi/browser.cpp. Until then these
 * immutable upstream release assets are fetched over HTTPS and SHA-256 checked.
 * Hashes establish byte identity, not independent upstream authentication.
 * cppstudio-io/wasm-clang-runtime and wasi-sdk declare Apache-2.0; SDK contents
 * include other LLVM/WASI components whose notices still require release review.
 * The macOS SDK is used only as a cross-platform source of Clang resource files;
 * no host executable is used. System tar is required for input extraction.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { pipeline } = require('stream/promises');
const { execFileSync } = require('child_process');
const { sha256File, validateArtifacts, writeTar } = require('./clang-artifact-utils');

const BASE_URL = 'https://github.com/cppstudio-io/wasm-clang-runtime/releases/download/v0.1.0';
const SDK_URL = 'https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-33';
const INPUTS = [
  { name: 'clang22-noeh', url: `${BASE_URL}/clang22-noeh`, sha256: 'e01346e33b31a3b3359a317450502bd4feb78cd6ca7fed08aca8601f9ff8834d' },
  { name: 'lld22-noeh', url: `${BASE_URL}/lld22-noeh`, sha256: '63c397c582e193aacd96fbdeb04b1bd32f47ae505f6dc4a569ed08a80ddfeff7' },
  { name: 'wasi-sysroot-33.0+m.tar.gz', url: `${SDK_URL}/wasi-sysroot-33.0%2Bm.tar.gz`, sha256: '063bc1b56582b9923e08ac9b89e58789618d851763f01530b3ff20b9e5df0ca3' },
  { name: 'wasi-sdk-33.0-arm64-macos.tar.gz', url: `${SDK_URL}/wasi-sdk-33.0-arm64-macos.tar.gz`, sha256: '85c997a2665ead91673b5bb88b7d0df3fc8900df3bfa244f720d478187bbdc78' },
];
const FILES = [
  { name: 'clang.wasm', sha256: INPUTS[0].sha256 },
  { name: 'lld.wasm', sha256: INPUTS[1].sha256 },
  { name: 'sysroot.tar', sha256: '8d879e1d455aeefcab3ffa59a7f16da4401c2515949324618f4bcd94b9e3edc5' },
];
const FORBIDDEN = ['clang.js', 'lld.js'];
const OUT_DIR = path.resolve(__dirname, '..', 'dist', 'clang');
const SYSROOT = 'wasi-sysroot-33.0+m';
const RESOURCE = 'wasi-sdk-33.0-arm64-macos/lib/clang/22';

function writeSelectedSysroot(extracted, destination) {
  const excludeLto = (member) => member.split('/').includes('llvm-lto');
  const paths = [
    `${SYSROOT}/include/wasm32-wasip1`,
    `${SYSROOT}/lib/wasm32-wasip1`,
    `${SYSROOT}/share/libc++`,
    `${RESOURCE}/include`,
    `${RESOURCE}/lib/wasm32-unknown-wasip1`,
  ];
  writeTar(paths.map((prefix) => ({ dir: path.join(extracted, prefix), prefix, exclude: excludeLto })), destination);
}

function download(url, destination, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (new URL(url).protocol !== 'https:' || redirects > 8) {
      reject(new Error('Invalid HTTPS download or too many redirects'));
      return;
    }
    const request = https.get(url, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        response.resume();
        if (!location) return reject(new Error('Download redirect has no location'));
        try {
          return resolve(download(new URL(location, url).href, destination, redirects + 1));
        } catch (error) {
          return reject(error);
        }
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Download returned HTTP ${response.statusCode}: ${url.split('?')[0]}`));
      }
      pipeline(response, fs.createWriteStream(destination, { flags: 'wx' })).then(resolve, reject);
    });
    request.setTimeout(120000, () => request.destroy(new Error('Download timed out')));
    request.on('error', reject);
  });
}

function buildSysroot(sysrootArchive, sdkArchive, work, destination) {
  for (const [file, input] of [[sysrootArchive, INPUTS[2]], [sdkArchive, INPUTS[3]]]) {
    if (sha256File(file) !== input.sha256) throw new Error(`SHA-256 mismatch: ${input.name}`);
  }
  const extracted = path.join(work, 'extracted');
  fs.mkdirSync(extracted);
  // Extraction is performed only after the complete upstream archives match
  // their pinned digests. Both archives contain regular files/directories only
  // in the selected trees; writeTar rejects links or special files.
  execFileSync('tar', ['-xzf', sysrootArchive, '-C', extracted]);
  execFileSync('tar', ['-xzf', sdkArchive, '-C', extracted, RESOURCE]);
  writeSelectedSysroot(extracted, destination);
}

function assertSafeToReplace(outDir) {
  let stat;
  try {
    stat = fs.lstatSync(outDir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isDirectory()) throw new Error(`Not an artifact directory: ${outDir}`);
  const known = new Set([...FILES.map((file) => file.name), ...FORBIDDEN]);
  for (const name of fs.readdirSync(outDir)) {
    if (!known.has(name) || !fs.lstatSync(path.join(outDir, name)).isFile()) {
      throw new Error(`Refusing to replace unrelated or non-regular artifact: ${name}`);
    }
  }
}

async function main({ outDir = OUT_DIR } = {}) {
  const errors = validateArtifacts(outDir, FILES, FORBIDDEN, true);
  if (!errors.length) {
    console.log(`Pinned Clang artifacts already present in ${outDir}.`);
    return;
  }
  assertSafeToReplace(outDir);
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  const work = path.join(path.dirname(outDir), `.clang-fetch-${process.pid}`);
  const backup = path.join(path.dirname(outDir), `.clang-previous-${process.pid}`);
  fs.mkdirSync(work);
  let movedOld = false;
  try {
    const filesDir = path.join(work, 'payload');
    fs.mkdirSync(filesDir);
    for (const input of INPUTS) {
      const target = path.join(work, input.name);
      console.log(`Downloading ${input.url}`);
      await download(input.url, target);
      if (sha256File(target) !== input.sha256) throw new Error(`SHA-256 mismatch: ${input.name}`);
    }
    fs.renameSync(path.join(work, INPUTS[0].name), path.join(filesDir, 'clang.wasm'));
    fs.renameSync(path.join(work, INPUTS[1].name), path.join(filesDir, 'lld.wasm'));
    buildSysroot(path.join(work, INPUTS[2].name), path.join(work, INPUTS[3].name), work, path.join(filesDir, 'sysroot.tar'));
    const failures = validateArtifacts(filesDir, FILES, FORBIDDEN, true);
    if (failures.length) throw new Error(failures.join('; '));
    if (fs.existsSync(backup)) throw new Error(`Backup path already exists: ${backup}`);
    assertSafeToReplace(outDir);
    if (fs.existsSync(outDir)) {
      fs.renameSync(outDir, backup);
      movedOld = true;
    }
    try {
      fs.renameSync(filesDir, outDir);
    } catch (error) {
      if (movedOld) {
        fs.renameSync(backup, outDir);
        movedOld = false;
      }
      throw error;
    }
    if (movedOld) fs.rmSync(backup, { recursive: true, force: true });
    console.log(`Installed verified Clang artifacts in ${outDir}.`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Clang artifact acquisition failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  BASE_URL, INPUTS, FILES, FORBIDDEN, OUT_DIR, SYSROOT, RESOURCE,
  assertSafeToReplace, buildSysroot, writeSelectedSysroot, main,
};

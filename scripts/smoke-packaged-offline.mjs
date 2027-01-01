import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createReleaseArtifacts } = require('./package-extension-release.js');
const { validateArtifacts } = require('./clang-artifact-utils.js');
const { FILES, FORBIDDEN, OUT_DIR } = require('./fetch-clang-wasm.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] || 'chrome';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with status ${result.status}`);
}

function main() {
  if (!['chrome', 'edge', 'brave', 'chromium'].includes(target)) {
    throw new Error(`Unsupported browser target: ${target}`);
  }
  const failures = validateArtifacts(OUT_DIR, FILES, FORBIDDEN, true);
  if (failures.length) throw new Error(`Invalid Clang artifacts: ${failures.join('; ')}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cpp-offline-package-'));
  try {
    const releaseDir = path.join(tempRoot, 'release');
    const extracted = path.join(tempRoot, 'extension');
    const release = createReleaseArtifacts({ repoRoot: root, releaseDir });
    const artifact = release.artifacts.find((item) => item.artifactKey === 'chromium-family');
    if (!artifact) throw new Error('Chromium-family release ZIP was not created.');
    console.log(`Packaged ZIP SHA256: ${artifact.sha256}`);
    run('unzip', ['-q', artifact.filePath, '-d', extracted]);
    run(process.execPath, [path.join(root, 'scripts', 'smoke-browser.mjs'), target], {
      cwd: root,
      env: {
        ...process.env,
        BROWSER_SMOKE_DIST_DIR: extracted,
        BROWSER_SMOKE_ONLY: 'extension',
        BROWSER_SMOKE_OFFLINE: '1',
      },
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`Packaged offline smoke failed: ${error.message}`);
  process.exitCode = 1;
}

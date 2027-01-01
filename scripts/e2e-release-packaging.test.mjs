import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { browserFeatureArgs } from './browser-smoke-options.mjs';

const require = createRequire(import.meta.url);

const { readProjectVersion } = require('./project-version.js');
const { synchronizeVersionFromManifest } = require('./sync-version-from-manifest.js');
const { validateReleaseVersionSync } = require('./check-release-version-sync.js');
const { cleanReleaseWorkspace } = require('./clean-release-workspace.js');
const {
  getReleaseArtifactTargets,
  getPublishableReleaseTargets,
  getReleaseTarget,
  getReleaseTargets,
} = require('./release-targets.js');
const {
  TARGETS,
  createReleaseArtifacts,
} = require('./package-extension-release.js');
const {
  detectManifestVersionChange,
} = require('./detect-manifest-version-change.js');
const { validateAmoCredentials } = require('./firefox-webext.js');
const { buildTargetManifests } = require('./build-target-manifest.js');
const { INPUTS } = require('./fetch-clang-wasm.js');

test('e2e: Brave smoke picker opt-in is explicit and limited to Brave', () => {
  assert.deepEqual(browserFeatureArgs('brave', {}), []);
  assert.deepEqual(browserFeatureArgs('brave', { BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS: '0' }), []);
  assert.deepEqual(
    browserFeatureArgs('brave', { BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS: '1' }),
    ['--enable-features=FileSystemAccessAPI']
  );
  assert.deepEqual(
    browserFeatureArgs('chrome', { BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS: '1' }),
    []
  );
  assert.deepEqual(browserFeatureArgs('edge', { BROWSER_SMOKE_BRAVE_FILE_SYSTEM_ACCESS: '1' }), []);
});

const releaseWorkflowPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.github',
  'workflows',
  'release.yml'
);
const ciWorkflowPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.github',
  'workflows',
  'ci.yml'
);
const releaseCandidateWorkflowPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '.github',
  'workflows',
  'release-on-version-change.yml'
);

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeRepoFixture() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cpp-release-'));
  writeJson(path.join(repoRoot, 'package.json'), {
    name: 'browser.cpp',
    version: '1.2.3',
  });
  writeJson(path.join(repoRoot, 'package-lock.json'), {
    name: 'browser.cpp',
    version: '1.2.3',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'browser.cpp',
        version: '1.2.3',
      },
    },
  });
  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '1.2.3',
  });
  writeJson(path.join(repoRoot, 'dist', 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '1.2.3',
  });
  writeJson(path.join(repoRoot, 'dist-firefox', 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '1.2.3',
    background: {
      scripts: ['firefox-background.js'],
    },
  });
  fs.writeFileSync(path.join(repoRoot, 'dist', 'bundle.js'), 'console.log("bundle");\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'dist-firefox', 'bundle.js'), 'console.log("bundle");\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'dist', 'styles.css'), 'body{color:#fff;}\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'dist-firefox', 'styles.css'), 'body{color:#fff;}\n', 'utf8');
  fs.mkdirSync(path.join(repoRoot, 'dist', 'icons'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'dist-firefox', 'icons'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'dist', 'icons', 'icon16.png'), 'icon', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'dist-firefox', 'icons', 'icon16.png'), 'icon', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES'), 'Third-party license notices\n', 'utf8');
  fs.mkdirSync(path.join(repoRoot, 'node_modules', 'monaco-editor'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'node_modules', 'monaco-editor', 'ThirdPartyNotices.txt'), 'Monaco notices\n', 'utf8');
  return repoRoot;
}

function initGitRepo(repoRoot) {
  const { execFileSync } = require('node:child_process');
  execFileSync('git', ['init'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'codex@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Codex'], { cwd: repoRoot });
}

test('e2e: Firefox signing credentials reject missing values', () => {
  assert.throws(
    () => validateAmoCredentials({}),
    /AMO_JWT_ISSUER is required/
  );
});

test('e2e: Firefox signing credentials identify a missing secret', () => {
  assert.throws(
    () => validateAmoCredentials({
      AMO_JWT_ISSUER: 'issuer',
      AMO_JWT_SECRET: '   ',
    }),
    /AMO_JWT_SECRET is required/
  );
});

test('e2e: Firefox signing credentials accept a complete pair', () => {
  assert.doesNotThrow(() => validateAmoCredentials({
    AMO_JWT_ISSUER: 'issuer',
    AMO_JWT_SECRET: 'secret',
  }));
});

test('e2e: release workflow uploads files from nested release directories', () => {
  const workflow = fs.readFileSync(releaseWorkflowPath, 'utf8');

  assert.match(workflow, /find release -type f -print0/);
  assert.doesNotMatch(workflow, /gh release (?:upload|create)[\s\S]*release\/\*/);
});

test('e2e: deprecated Firefox is excluded from automated release workflows', () => {
  const releaseWorkflow = fs.readFileSync(releaseWorkflowPath, 'utf8');
  const releaseCandidateWorkflow = fs.readFileSync(releaseCandidateWorkflowPath, 'utf8');
  const ciWorkflow = fs.readFileSync(ciWorkflowPath, 'utf8');

  assert.doesNotMatch(releaseWorkflow, /AMO_JWT_|sign:firefox|test:browser:firefox/);
  assert.doesNotMatch(releaseCandidateWorkflow, /test:browser:firefox/);
  assert.match(ciWorkflow, /on:\n {2}workflow_dispatch:/);
  assert.match(ciWorkflow, / {2}pull_request:/);
  assert.doesNotMatch(ciWorkflow, /test:browser:firefox/);
});

test('e2e: release workflows package after automated checks without manual evidence gates', () => {
  const releaseWorkflow = fs.readFileSync(releaseWorkflowPath, 'utf8');
  const candidateWorkflow = fs.readFileSync(releaseCandidateWorkflowPath, 'utf8');
  for (const workflow of [releaseWorkflow, candidateWorkflow]) {
    assert.doesNotMatch(workflow, /Block release(?: candidate)? pending exception readiness/);
    assert.match(workflow, /run: npm run test:browser:chrome:offline/);
    assert.match(workflow, /run: npm run test:browser:edge:offline/);
    assert.match(workflow, /run: npm run package:release/);
  }
  assert.doesNotMatch(releaseWorkflow, /tested_commit|tested_artifact_sha256|brave_evidence|chromium_evidence/);
  assert.match(releaseWorkflow, /gh release (?:upload|create)/);
  assert.match(candidateWorkflow, /uses: actions\/upload-artifact@v7/);
});

test('e2e: workflows use Node 24-compatible GitHub actions', () => {
  const workflowPaths = [ciWorkflowPath, releaseCandidateWorkflowPath, releaseWorkflowPath];

  for (const workflowPath of workflowPaths) {
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    assert.match(workflow, /uses: actions\/checkout@v7/, `${workflowPath} must use checkout v7`);
    assert.match(workflow, /uses: actions\/setup-node@v7/, `${workflowPath} must use setup-node v7`);
    assert.doesNotMatch(
      workflow,
      /uses: actions\/(?:checkout|setup-node|upload-artifact)@v4\b/,
      `${workflowPath} must not use Node 20 action releases`
    );
  }

  const candidateWorkflow = fs.readFileSync(releaseCandidateWorkflowPath, 'utf8');
  assert.match(candidateWorkflow, /uses: actions\/upload-artifact@v7/);
});

test('e2e: Ubuntu browser smoke gates retain sandboxing and require real extensions', () => {
  const sandboxScriptPath = path.join(path.dirname(ciWorkflowPath), '..', '..', 'scripts', 'configure-ci-browser-sandbox.sh');
  const sandboxScript = fs.readFileSync(sandboxScriptPath, 'utf8');
  assert.match(sandboxScript, /RUNNER_ENVIRONMENT.*github-hosted/);
  assert.match(sandboxScript, /\/opt\/hostedtoolcache\/setup-chrome\/chrome\/stable\/x64\/chrome/);
  assert.match(sandboxScript, /\/opt\/hostedtoolcache\/msedge\/stable\/x64\/msedge/);
  assert.match(sandboxScript, /userns,/);
  assert.match(sandboxScript, /apparmor_parser/);
  const { spawnSync } = require('node:child_process');
  const localRun = spawnSync('bash', [sandboxScriptPath], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '', RUNNER_ENVIRONMENT: '', RUNNER_OS: '' },
  });
  assert.notEqual(localRun.status, 0);
  assert.match(localRun.stderr, /restricted to GitHub-hosted Linux runners/);
  for (const workflowPath of [ciWorkflowPath, releaseCandidateWorkflowPath, releaseWorkflowPath]) {
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    assert.match(workflow, /run: bash scripts\/configure-ci-browser-sandbox\.sh/);
    for (const browser of ['Chrome', 'Edge']) {
      const step = workflow.match(new RegExp(`- name: Test ${browser} extension\\n([\\s\\S]*?)(?=\\n      - name:|$)`));
      assert.ok(step, `${workflowPath} lacks the ${browser} smoke gate`);
      assert.doesNotMatch(step[1], /CHROME_DEVEL_SANDBOX/);
      assert.match(step[1], /Extension ID: \[a-p\]\{32\}/);
      assert.doesNotMatch(step[1], /--no-sandbox/);

      const packaged = workflow.match(new RegExp(
        `- name: Test packaged ${browser} extension behind deny proxy\\n([\\s\\S]*?)(?=\\n      - name:|$)`
      ));
      assert.ok(packaged, `${workflowPath} lacks the packaged ${browser} gate`);
      assert.match(packaged[1], new RegExp(`npm run test:browser:${browser.toLowerCase()}:offline`));
      assert.doesNotMatch(packaged[1], /continue-on-error|--no-sandbox/);
    }
  }
});

test('e2e: release version sync fails on source manifest mismatch', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '9.9.9',
  });

  assert.throws(
    () => validateReleaseVersionSync({ repoRoot }),
    /manifest\.json version \(9\.9\.9\) does not match package\.json version \(1\.2\.3\)/
  );
});

test('e2e: release version sync fails on package-lock mismatch', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'package-lock.json'), {
    name: 'browser.cpp',
    version: '3.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'browser.cpp',
        version: '3.0.0',
      },
    },
  });

  assert.throws(
    () => validateReleaseVersionSync({ repoRoot }),
    /manifest\.json version \(1\.2\.3\) does not match package-lock\.json version \(3\.0\.0\)/
  );
});

test('e2e: sync-version-from-manifest updates package and lock versions', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '4.5.6',
  });

  const result = synchronizeVersionFromManifest({ repoRoot });
  assert.equal(result.version, '4.5.6');
  assert.ok(result.changes.length >= 2);

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));

  assert.equal(pkg.version, '4.5.6');
  assert.equal(lock.version, '4.5.6');
  assert.equal(lock.packages[''].version, '4.5.6');
  assert.equal(readProjectVersion({ repoRoot }), '4.5.6');
});

test('e2e: sync-version-from-manifest check mode reports drift without writing', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '7.8.9',
  });

  const result = synchronizeVersionFromManifest({ repoRoot, check: true });
  assert.ok(result.changes.length >= 2);

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.2.3');
});

test('e2e: clean release workspace removes stale dist and release outputs', () => {
  const repoRoot = makeRepoFixture();
  fs.writeFileSync(path.join(repoRoot, 'dist', 'stale.txt'), 'stale\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'dist-firefox', 'stale.txt'), 'stale\n', 'utf8');
  fs.mkdirSync(path.join(repoRoot, 'release'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'release', 'old.zip'), 'old\n', 'utf8');

  cleanReleaseWorkspace({ repoRoot });

  assert.equal(fs.existsSync(path.join(repoRoot, 'dist')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'dist-firefox')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'release')), false);
});

test('e2e: release packaging removes stale Firefox ZIP artifacts', () => {
  const repoRoot = makeRepoFixture();
  fs.mkdirSync(path.join(repoRoot, 'release'), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, 'release', 'browser-cpp-firefox-v0.3.0.zip'),
    'stale Firefox artifact\n',
    'utf8'
  );

  createReleaseArtifacts({ repoRoot });

  assert.equal(
    fs.existsSync(path.join(repoRoot, 'release', 'browser-cpp-firefox-v0.3.0.zip')),
    false
  );
});

test('e2e: standard target build does not produce a Firefox directory', () => {
  const repoRoot = makeRepoFixture();
  fs.rmSync(path.join(repoRoot, 'dist-firefox'), { recursive: true });

  buildTargetManifests({ repoRoot });

  assert.equal(fs.existsSync(path.join(repoRoot, 'dist', 'manifest.json')), true);
  assert.equal(fs.existsSync(path.join(repoRoot, 'dist-firefox')), false);
});

test('e2e: stale Firefox build does not prevent Chromium packaging', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'dist-firefox', 'manifest.json'), { version: '0.1.0' });

  assert.doesNotThrow(() => createReleaseArtifacts({ repoRoot }));
});

test('e2e: packaging refuses to leave a stale Firefox XPI for release upload', () => {
  const repoRoot = makeRepoFixture();
  const staleXpi = path.join(repoRoot, 'release', 'firefox-unlisted', 'old.xpi');
  fs.mkdirSync(path.dirname(staleXpi), { recursive: true });
  fs.writeFileSync(staleXpi, 'stale signed artifact');

  assert.throws(() => createReleaseArtifacts({ repoRoot }), /Firefox.*\.xpi/i);
  assert.equal(fs.existsSync(staleXpi), true);
});

test('e2e: packaging refuses a nested Firefox ZIP for release upload', () => {
  const repoRoot = makeRepoFixture();
  const staleZip = path.join(repoRoot, 'release', 'firefox-listed', 'old.zip');
  fs.mkdirSync(path.dirname(staleZip), { recursive: true });
  fs.writeFileSync(staleZip, 'stale Firefox package');

  assert.throws(() => createReleaseArtifacts({ repoRoot }), /Firefox.*\.zip/i);
  assert.equal(fs.existsSync(staleZip), true);
});

test('e2e: Chromium release payload excludes Firefox background bundle', () => {
  const repoRoot = makeRepoFixture();
  fs.writeFileSync(path.join(repoRoot, 'dist', 'firefox-background.js'), 'firefox');

  const result = createReleaseArtifacts({ repoRoot });

  assert.equal(result.payloads[0].files.some((file) => file.relPath === 'firefox-background.js'), false);
});

test('e2e: release payload excludes Finder metadata', () => {
  const repoRoot = makeRepoFixture();
  fs.writeFileSync(path.join(repoRoot, 'dist', '.DS_Store'), 'metadata');
  fs.writeFileSync(path.join(repoRoot, 'dist', 'icons', '.DS_Store'), 'metadata');

  const result = createReleaseArtifacts({ repoRoot });

  assert.equal(result.payloads[0].files.some((file) => path.posix.basename(file.relPath) === '.DS_Store'), false);
});

test('e2e: release includes the third-party notices and requires them', () => {
  const repoRoot = makeRepoFixture();
  const result = createReleaseArtifacts({ repoRoot });
  assert.ok(result.payloads[0].files.some((file) => file.relPath === 'THIRD_PARTY_NOTICES'));

  fs.unlinkSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES'));
  assert.throws(() => createReleaseArtifacts({ repoRoot }), /THIRD_PARTY_NOTICES/);
});

test('e2e: third-party notices include the bundled UI dependency licenses', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES'), 'utf8');
  for (const name of ['monaco-editor', '@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-web-links']) {
    const license = fs.readFileSync(path.join(repoRoot, 'node_modules', name, 'LICENSE'), 'utf8').trim();
    assert.ok(notices.includes(license), `${name} license is missing from THIRD_PARTY_NOTICES`);
  }
});

test('e2e: third-party notices identify Monaco embedded DOMPurify', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const embedded = fs.readFileSync(path.join(repoRoot, 'node_modules', 'monaco-editor',
    'esm', 'vs', 'base', 'browser', 'dompurify', 'dompurify.js'), 'utf8');
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES'), 'utf8');
  assert.match(embedded, /DOMPurify 3\.0\.5/);
  assert.match(notices, /DOMPurify 3\.0\.5[\s\S]*Copyright 2023 Dr\.-Ing\. Mario Heiderich, Cure53/);
  assert.match(notices, /DOMPurify is available under Apache-2\.0 or MPL-2\.0/);
});

test('e2e: third-party notices attribute Monaco bundled icon font', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const notices = fs.readFileSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES'), 'utf8');
  assert.match(notices, /Codicons icon font, Copyright Microsoft Corporation and contributors/);
  assert.match(notices, /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//);
});

test('e2e: release includes and requires Monaco third-party notices', () => {
  const repoRoot = makeRepoFixture();
  const result = createReleaseArtifacts({ repoRoot });
  const notice = result.payloads[0].files.find((file) => file.relPath === 'MONACO_THIRD_PARTY_NOTICES');
  assert.ok(notice);
  assert.equal(fs.readFileSync(notice.fullPath, 'utf8'), 'Monaco notices\n');

  fs.unlinkSync(path.join(repoRoot, 'node_modules', 'monaco-editor', 'ThirdPartyNotices.txt'));
  assert.throws(() => createReleaseArtifacts({ repoRoot }), /Monaco third-party notices/);
});

test('e2e: release packaging creates one Chromium-family artifact and target mappings', () => {
  const repoRoot = makeRepoFixture();
  const result = createReleaseArtifacts({ repoRoot });

  const artifactTargets = getReleaseArtifactTargets();
  assert.equal(result.artifacts.length, artifactTargets.length);
  assert.equal(result.artifacts.length, 1);

  const manifest = JSON.parse(fs.readFileSync(result.releaseManifestPath, 'utf8'));
  assert.equal(manifest.version, '1.2.3');
  for (const name of ['clang22-noeh', 'lld22-noeh']) {
    assert.equal(INPUTS.find((input) => input.name === name).url, `${manifest.toolchain.baseUrl}/${name}`);
  }
  assert.deepEqual(
    manifest.artifacts.map((artifact) => artifact.target),
    artifactTargets.map((target) => target.key)
  );
  assert.deepEqual(
    manifest.targets.map((target) => target.target),
    getReleaseTargets().map((target) => target.key)
  );

  const checksumLines = fs
    .readFileSync(result.checksumPath, 'utf8')
    .trim()
    .split('\n');
  assert.equal(checksumLines.length, artifactTargets.length);
  assert.deepEqual(checksumLines, [
    `${manifest.artifacts[0].sha256}  browser-cpp-chromium-family-v1.2.3.zip`,
  ]);

  const firefoxTarget = manifest.targets.find((target) => target.target === 'firefox');
  assert.equal(firefoxTarget.publishable, false);
  assert.equal(firefoxTarget.deprecated, true);
  assert.equal(firefoxTarget.packageStrategy, 'distinct');
  assert.equal(firefoxTarget.fileName, null);
  assert.equal(
    firefoxTarget.blockReason,
    'Firefox support and deployment are deprecated; no release artifact is generated.'
  );
  assert.equal(firefoxTarget.signing.listed, 'deprecated');
  assert.equal(firefoxTarget.signing.unlisted, 'deprecated');

  const chromiumTargets = ['chrome', 'edge', 'brave', 'chromium'];
  for (const targetKey of chromiumTargets) {
    const target = manifest.targets.find((item) => item.target === targetKey);
    assert.equal(target.artifactKey, 'chromium-family');
    assert.equal(target.fileName, 'browser-cpp-chromium-family-v1.2.3.zip');
  }

  assert.equal(
    manifest.artifacts.some((artifact) => artifact.target === 'firefox'),
    false
  );

  const [artifact] = result.artifacts;
  assert.equal(fs.existsSync(artifact.filePath), true);
  assert.equal(artifact.fileName, 'browser-cpp-chromium-family-v1.2.3.zip');
  assert.equal(artifact.artifactKey, 'chromium-family');
  assert.equal(artifact.compatibleTargets.join(','), chromiumTargets.join(','));

  for (const targetKey of chromiumTargets) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, 'release', `browser-cpp-${targetKey}-v1.2.3.zip`)),
      false
    );
  }
});

test('e2e: release packaging refuses mismatched built manifest versions', () => {
  const repoRoot = makeRepoFixture();
  writeJson(path.join(repoRoot, 'dist', 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '2.0.0',
  });

  assert.throws(
    () => createReleaseArtifacts({ repoRoot }),
    /dist\/manifest\.json version \(2\.0\.0\) does not match manifest\.json version \(1\.2\.3\)/
  );
});

test('e2e: release-target metadata maps Chromium targets to one artifact and preserves Firefox', () => {
  assert.deepEqual(
    TARGETS.map((target) => target.key),
    ['chrome', 'edge', 'firefox', 'brave', 'chromium']
  );

  const firefox = getReleaseTarget('firefox');
  assert.equal(firefox.packageStrategy, 'distinct');
  assert.equal(firefox.publishable, false);
  assert.equal(firefox.payloadGroup, 'firefox-webext');

  const publishableTargets = getPublishableReleaseTargets();
  assert.deepEqual(
    publishableTargets.map((target) => target.key),
    ['chrome', 'edge', 'brave', 'chromium']
  );

  assert.deepEqual(
    getReleaseArtifactTargets().map((target) => target.key),
    ['chromium']
  );
  for (const target of publishableTargets) {
    assert.equal(target.artifactKey, 'chromium-family');
  }
});

test('e2e: manifest version change detection reports same-repo version bumps', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cpp-version-diff-'));
  initGitRepo(repoRoot);
  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '0.1.0',
  });
  writeJson(path.join(repoRoot, 'package.json'), {
    name: 'browser.cpp',
    version: '0.1.0',
  });
  const { execFileSync } = require('node:child_process');
  execFileSync('git', ['add', 'manifest.json', 'package.json'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: repoRoot });

  writeJson(path.join(repoRoot, 'manifest.json'), {
    manifest_version: 3,
    name: 'browser.cpp',
    version: '0.2.1',
  });
  execFileSync('git', ['add', 'manifest.json'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'bump manifest'], { cwd: repoRoot });

  const baseRef = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const result = detectManifestVersionChange({ repoRoot, baseRef, headRef: 'HEAD' });

  assert.equal(result.changed, true);
  assert.equal(result.baseVersion, '0.1.0');
  assert.equal(result.headVersion, '0.2.1');
});

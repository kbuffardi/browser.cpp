import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';

import {
  collectBrowserCapabilities,
  createBrowserCompatibilityReport,
  formatBrowserCompatibilityMessage,
  getChromiumMajor,
} from '../src/ui/browser-capabilities.mjs';
import { findMatchingExtensionId } from './browser-extension-discovery.mjs';
import { CANARY_URL, HTTPS_CANARY_AUTHORITY, startOfflineProxy } from './browser-offline-proxy.mjs';

test('offline browser proxy refuses HTTP and HTTPS tunnels and observes the canary', async () => {
  const proxy = await startOfflineProxy();
  try {
    await new Promise((resolve, reject) => {
      const { hostname, port } = new URL(proxy.url);
      const socket = net.createConnection({ host: hostname, port });
      socket.on('error', reject);
      socket.on('connect', () => {
        socket.write('CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid\r\n\r\n');
        socket.resetAndDestroy();
        resolve();
      });
    });
    const response = await new Promise((resolve, reject) => {
      const request = http.request(proxy.url, { path: CANARY_URL }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(response, 503);
    assert.equal(proxy.sawCanary(), true);

    const tunnel = await new Promise((resolve, reject) => {
      const request = http.request(proxy.url, { method: 'CONNECT', path: HTTPS_CANARY_AUTHORITY });
      request.on('connect', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(tunnel, 503);
    assert.equal(proxy.sawHttpsCanary(), true);
  } finally {
    await proxy.close();
  }
});

test('browser smoke ignores unrelated extension workers while waiting for browser.cpp', async () => {
  const builtIn = { type: 'service_worker', targetId: 'builtin', url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/service-worker.js' };
  const project = { type: 'service_worker', targetId: 'project', url: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/service-worker.js' };
  const manifestName = async (target) => target.targetId === 'project' ? 'browser.cpp' : 'Built-in extension';

  assert.equal(await findMatchingExtensionId([builtIn], manifestName), null);
  assert.equal(await findMatchingExtensionId([builtIn, project], manifestName), 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
});

test('browser smoke reports browser stderr when launch fails', () => {
  const distDir = mkdtempSync(path.join(os.tmpdir(), 'browser-cpp-smoke-test-'));
  try {
    writeFileSync(path.join(distDir, 'manifest.json'), '{}');
    const result = spawnSync(process.execPath, ['scripts/smoke-browser.mjs', 'chrome'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        CHROME_PATH: process.execPath,
        BROWSER_SMOKE_DIST_DIR: distDir,
        BROWSER_SMOKE_HEADLESS: '1',
        BROWSER_SMOKE_ONLY: 'extension',
        BROWSER_SMOKE_DEBUG: '0',
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /bad option.*--headless/i);
  } finally {
    rmSync(distDir, { recursive: true, force: true });
  }
});

function chromiumLikeRoot(overrides = {}) {
  return {
    navigator: {
      userAgent:
        'Mozilla/5.0 AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36',
    },
    chrome: {
      runtime: { getURL() {} },
      tabs: {},
      storage: { local: {} },
    },
    showOpenFilePicker() {},
    showDirectoryPicker() {},
    showSaveFilePicker() {},
    Worker() {},
    WebAssembly: { instantiate() {} },
    SharedArrayBuffer() {},
    Atomics: { waitAsync() {} },
    crossOriginIsolated: true,
    ...overrides,
  };
}

test('e2e: extracts Chromium major versions from Chrome and Edge user agents', () => {
  assert.equal(getChromiumMajor('Chrome/126.0.0.0 Safari/537.36'), 126);
  assert.equal(getChromiumMajor('Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'), 126);
  assert.equal(getChromiumMajor('Firefox/127.0'), null);
});

test('e2e: reports full Chromium-family capability support', () => {
  const report = createBrowserCompatibilityReport(chromiumLikeRoot());

  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.limitations, []);
  assert.equal(report.capabilities.directoryPicker, true);
  assert.equal(report.capabilities.sharedArrayBuffer, true);
  assert.equal(report.capabilities.interactiveStdin, true);
  assert.equal(report.capabilities.stdinMode, 'interactive');
});

test('e2e: reports missing full-parity browser APIs', () => {
  const root = chromiumLikeRoot({
    showDirectoryPicker: undefined,
    SharedArrayBuffer: undefined,
    crossOriginIsolated: false,
  });

  const report = createBrowserCompatibilityReport(root);
  const message = formatBrowserCompatibilityMessage(report);

  assert.equal(report.ok, false);
  assert.deepEqual(report.missing.map((item) => item.key).sort(), [
    'directoryPicker',
    'sharedArrayBuffer',
  ]);
  assert.ok(message.includes('Directory picker'));
  assert.ok(message.includes('SharedArrayBuffer'));
  assert.ok(message.includes('cross-origin isolated'));
});

test('e2e: warns when Chromium is below the minimum full-parity version', () => {
  const report = createBrowserCompatibilityReport(chromiumLikeRoot({
    navigator: {
      userAgent:
        'Mozilla/5.0 AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36',
    },
  }));

  assert.equal(report.ok, true);
  assert.deepEqual(report.warnings.map((item) => item.key), ['minimumChromiumVersion']);
});

test('e2e: Chromium capability minimum matches the extension manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const capabilities = collectBrowserCapabilities(chromiumLikeRoot());
  assert.equal(capabilities.minimumChromiumMajor, 137);
  assert.equal(String(capabilities.minimumChromiumMajor), manifest.minimum_chrome_version);
});

test('e2e: supports browser namespace in addition to chrome namespace', () => {
  const root = chromiumLikeRoot({
    chrome: undefined,
    browser: {
      runtime: { getURL() {} },
      tabs: {},
      storage: { local: {} },
    },
  });

  assert.equal(collectBrowserCapabilities(root).extensionRuntime, true);
  assert.equal(collectBrowserCapabilities(root).extensionStorage, true);
});

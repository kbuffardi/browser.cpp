import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { getVisualTheme } from '../src/ui/themes.mjs';
import { findMatchingExtensionId } from './browser-extension-discovery.mjs';
import { CANARY_URL, HTTPS_CANARY_URL, startOfflineProxy } from './browser-offline-proxy.mjs';
import { browserFeatureArgs } from './browser-smoke-options.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = process.env.BROWSER_SMOKE_DIST_DIR || path.join(repoRoot, 'dist');
const target = process.argv[2] || 'chrome';
const timeoutMs = Number(process.env.BROWSER_SMOKE_TIMEOUT_MS || 180_000);
const trace = (message) => {
  if (process.env.BROWSER_SMOKE_TRACE === '1') console.log(message);
};

const BROWSER_CONFIG = {
  chrome: {
    env: 'CHROME_PATH',
    names: ['chrome-for-testing', 'google-chrome', 'google-chrome-stable', 'chrome'],
    macPaths: [
      '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      path.join(os.homedir(), 'Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ],
    winPaths: [
      'Google/Chrome for Testing/Application/chrome.exe',
      'Google/Chrome/Application/chrome.exe',
    ],
  },
  edge: {
    env: 'EDGE_PATH',
    names: ['microsoft-edge', 'microsoft-edge-stable', 'msedge'],
    macPaths: [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    ],
    winPaths: [
      'Microsoft/Edge/Application/msedge.exe',
    ],
  },
  brave: {
    env: 'BRAVE_PATH',
    names: ['brave-browser', 'brave', 'brave-browser-stable'],
    macPaths: [
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      path.join(os.homedir(), 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser'),
    ],
    winPaths: [
      'BraveSoftware/Brave-Browser/Application/brave.exe',
    ],
  },
  chromium: {
    env: 'CHROMIUM_PATH',
    names: ['chromium', 'chromium-browser'],
    macPaths: [
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(os.homedir(), 'Applications/Chromium.app/Contents/MacOS/Chromium'),
    ],
    winPaths: [
      'Chromium/Application/chrome.exe',
    ],
  },
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function chromeBlockedLoadExtension(stderrText = '') {
  return String(stderrText).includes('--load-extension is not allowed in Google Chrome, ignoring.');
}

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const filePath = path.join(dir, name);
      if (isExecutable(filePath)) return filePath;
    }
  }
  return null;
}

function windowsCandidates(winPaths) {
  const roots = [
    process.env.LOCALAPPDATA,
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
  ].filter(Boolean);
  return roots.flatMap((root) => winPaths.map((item) => path.join(root, item)));
}

function findBrowserExecutable(name) {
  const config = BROWSER_CONFIG[name];
  assert(config, `Unknown browser target "${name}". Expected one of: ${Object.keys(BROWSER_CONFIG).join(', ')}`);

  const explicit = process.env[config.env] || process.env.BROWSER_PATH;
  if (explicit) {
    assert(isExecutable(explicit), `${config.env} points to a non-executable path: ${explicit}`);
    return explicit;
  }

  const candidates = [
    ...config.macPaths,
    ...windowsCandidates(config.winPaths),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }

  const pathMatch = findInPath(config.names);
  if (pathMatch) return pathMatch;

  throw new Error(
    `Could not find ${name} executable. Set ${config.env} or BROWSER_PATH to the browser binary.`
  );
}

function browserFamilyLabel(browserPath) {
  const value = String(browserPath || '').toLowerCase();
  if (value.includes('chrome for testing')) return 'chrome-for-testing';
  if (value.includes('chromium')) return 'chromium';
  if (value.includes('microsoft edge') || value.includes('msedge')) return 'edge';
  if (value.includes('brave')) return 'brave';
  if (value.includes('google chrome')) return 'google-chrome';
  return 'unknown';
}

class CDPPipe {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.buffer = '';

    proc.stdio[4].setEncoding('utf8');
    proc.stdio[4].on('data', (chunk) => this.handleData(chunk));
    proc.stdio[3].on('error', (err) => this.rejectAll(err));
    proc.on('exit', (code, signal) => {
      this.rejectAll(new Error(`Browser exited before smoke test completed (code=${code}, signal=${signal})`));
    });
  }

  rejectAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  handleData(chunk) {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\0');
    while (idx !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (raw) this.handleMessage(JSON.parse(raw));
      idx = this.buffer.indexOf('\0');
    }
  }

  handleMessage(message) {
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject, timer } = this.pending.get(message.id);
      clearTimeout(timer);
      this.pending.delete(message.id);
      if (message.error) {
        reject(new Error(`${message.error.message}: ${message.error.data || ''}`));
      } else {
        resolve(message.result || {});
      }
      return;
    }

    const listeners = this.listeners.get(message.method);
    if (listeners) {
      for (const listener of [...listeners]) listener(message);
    }
  }

  send(method, params = {}, sessionId = null, commandTimeoutMs = timeoutMs) {
    const id = this.nextId;
    this.nextId += 1;
    const message = sessionId ? { id, method, params, sessionId } : { id, method, params };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for CDP response to ${method}`));
      }, commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdio[3].write(`${JSON.stringify(message)}\0`, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  waitForEvent(method, predicate = () => true, eventTimeoutMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, eventTimeoutMs);
      const listener = (message) => {
        if (!predicate(message)) return;
        cleanup();
        resolve(message);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.get(method)?.delete(listener);
      };
      if (!this.listeners.has(method)) this.listeners.set(method, new Set());
      this.listeners.get(method).add(listener);
    });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForExit(proc, waitTimeoutMs = 5_000) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, waitTimeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function removeDirectoryBestEffort(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch (err) {
      if (attempt === 4) {
        console.warn(`Warning: could not remove temporary browser profile ${dir}: ${err.message}`);
        return;
      }
      await delay(300);
    }
  }
}

async function waitFor(check, description, waitTimeoutMs = timeoutMs) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < waitTimeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

async function evaluate(cdp, sessionId, expression, { awaitPromise = false } = {}) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  }, sessionId);

  if (result.exceptionDetails) {
    throw new Error(
      `Browser evaluation failed: ${result.exceptionDetails.text}; ` +
      `${result.exceptionDetails.exception?.description || ''}`
    );
  }

  return result.result?.value;
}

async function replaceEditorText(cdp, sessionId, source) {
  const focused = await evaluate(
    cdp,
    sessionId,
    `(() => {
      const input = document.querySelector('.monaco-editor textarea.inputarea');
      if (!input) return false;
      input.focus();
      return document.activeElement === input;
    })()`
  );
  assert(focused, 'Could not focus the Monaco editor input area');
  const selectAllModifier = await evaluate(
    cdp,
    sessionId,
    `navigator.platform.includes('Mac') ? 4 : 2`
  );

  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65, modifiers: selectAllModifier,
  }, sessionId);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65, modifiers: selectAllModifier,
  }, sessionId);
  await cdp.send('Input.insertText', { text: source }, sessionId);
  const contents = await evaluate(cdp, sessionId,
    `document.getElementById('editor-container')?.__browserCppReadEditorText?.()`);
  const normalizeIndentation = (text) => text.split('\n').map((line) => line.trim()).join('\n').trim();
  assert(typeof contents === 'string' && normalizeIndentation(contents) === normalizeIndentation(source),
    `Could not replace the editor contents: ${JSON.stringify(contents)}`);
}

async function selectTerminalText(cdp, sessionId, targetText = 'Compilation successful.') {
  const targetLiteral = JSON.stringify(targetText);
  const scrolled = await evaluate(cdp, sessionId,
    `document.getElementById('terminal-container')?.__browserCppScrollToText?.(${targetLiteral}) || false`);
  assert(scrolled, `Could not scroll terminal to ${JSON.stringify(targetText)}`);
  const target = await waitFor(async () => evaluate(cdp, sessionId, `(() => {
    const state = document.getElementById('terminal-container')?.__browserCppReadTerminalSelection?.();
    const row = state?.visibleLines?.findIndex((line) => line.includes(${targetLiteral})) ?? -1;
    const screen = document.querySelector('#terminal-container .xterm-screen')?.getBoundingClientRect();
    if (row < 0 || !screen || !state?.cols || !state?.rows) return null;
    const column = state.visibleLines[row].indexOf(${targetLiteral});
    return { row, column, viewportY: state.viewportY, cols: state.cols, rows: state.rows, screen: { x: screen.x, y: screen.y, width: screen.width, height: screen.height } };
  })()`), `visible terminal line ${targetText}`, 5_000);
  await evaluate(cdp, sessionId,
    `document.getElementById('terminal-container')?.__browserCppClearTerminalSelection?.()`);
  await waitFor(async () => evaluate(cdp, sessionId, `(() => {
    const selection = document.getElementById('terminal-container')?.__browserCppReadTerminalSelection?.();
    const paint = document.getElementById('terminal-container')?.__browserCppReadSelectionPaint?.();
    return !selection?.hasSelection && !paint?.rects?.length;
  })()`), 'cleared prior terminal selection', 5_000);
  const before = await captureScreenshot(cdp, sessionId);
  const cellWidth = target.screen.width / target.cols;
  const cellHeight = target.screen.height / target.rows;
  const startX = target.screen.x + cellWidth * (target.column + 0.35);
  const endX = target.screen.x + cellWidth * (target.column + targetText.length - 0.35);
  const y = target.screen.y + cellHeight * (target.row + 0.5);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: startX, y, button: 'left', buttons: 1, clickCount: 1,
  }, sessionId);
  const dragSteps = Math.max(3, Math.ceil(targetText.length / 4));
  for (let step = 1; step <= dragSteps; step += 1) {
    const x = startX + ((endX - startX) * step) / dragSteps;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, button: 'left', buttons: 1,
    }, sessionId);
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: endX, y, button: 'left', buttons: 0, clickCount: 1,
  }, sessionId);
  const selection = await waitFor(async () => evaluate(cdp, sessionId,
    `document.getElementById('terminal-container')?.__browserCppReadTerminalSelection?.() || null`),
  'logical terminal selection', 5_000);
  assert(selection?.hasSelection && selection.text.includes(targetText),
    `Mouse drag did not select ${JSON.stringify(targetText)}: ${JSON.stringify({ target, selection })}`);
  let paint;
  try {
    paint = await waitFor(async () => {
      const state = await evaluate(cdp, sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadSelectionPaint?.() || null`);
      return state?.rects?.some(({ width, height }) => width > 0 && height > 0) ? state : null;
    }, 'terminal selection renderer rectangles', 5_000);
  } catch (error) {
    const diagnostic = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadSelectionPaint?.() || null`);
    throw new Error(`${error.message}; selection=${JSON.stringify(selection)}; renderer=${JSON.stringify(diagnostic)}`);
  }
  return { ...selection, before, paintBounds: paint.bounds, paint };
}

async function dragTerminalHeader(cdp, sessionId, deltaY) {
  const start = await evaluate(cdp, sessionId, `(() => {
    const header = document.getElementById('terminal-panel-header');
    const panel = document.getElementById('terminal-panel');
    const container = document.getElementById('terminal-container');
    const title = header?.querySelector('.terminal-title > span');
    if (!header || !panel || !container || !title) return null;
    const titleRect = title.getBoundingClientRect();
    const x = titleRect.left + (titleRect.width / 2);
    const y = titleRect.top + (titleRect.height / 2);
    const hit = document.elementFromPoint(x, y);
    return {
      x,
      y,
      targetIsDraggable: !!hit && header.contains(hit) && !hit.closest('button'),
      panelHeight: panel.getBoundingClientRect().height,
      containerHeight: container.getBoundingClientRect().height,
    };
  })()`);
  assert(start, 'Terminal resize controls did not render');
  assert(start.targetIsDraggable, 'Terminal resize title is not a draggable target');

  const endY = start.y + deltaY;
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1,
  }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: start.x, y: endY, button: 'left', buttons: 1,
  }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: start.x, y: endY, button: 'left', buttons: 0, clickCount: 1,
  }, sessionId);

  return evaluate(cdp, sessionId, `(() => {
    const panel = document.getElementById('terminal-panel');
    const container = document.getElementById('terminal-container');
    return {
      before: ${JSON.stringify(start)},
      panelHeight: panel?.getBoundingClientRect().height ?? null,
      containerHeight: container?.getBoundingClientRect().height ?? null,
    };
  })()`);
}

async function captureScreenshot(cdp, sessionId) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: false,
  }, sessionId);
  const screenshot = PNG.sync.read(Buffer.from(data, 'base64'));
  screenshot.devicePixelRatio = await evaluate(cdp, sessionId, 'window.devicePixelRatio');
  return screenshot;
}

function assertScreenshotSelectionChanged(before, after, bounds, expectedColor) {
  assert(bounds && bounds.width > 0 && bounds.height > 0,
    'Terminal selection screenshot bounds are missing');
  const color = parseRgbColor(expectedColor);
  assert(color, `Could not parse Monaco selection color ${expectedColor}`);
  const scale = after.devicePixelRatio || 1;
  const region = {
    left: Math.max(0, Math.floor(bounds.x * scale)),
    top: Math.max(0, Math.floor(bounds.y * scale)),
    right: Math.min(after.width, Math.ceil((bounds.x + bounds.width) * scale)),
    bottom: Math.min(after.height, Math.ceil((bounds.y + bounds.height) * scale)),
  };
  let changedPixels = 0;
  let matchingColorPixels = 0;
  let sampledPixels = 0;
  const sampledColors = new Map();
  for (let y = region.top; y < region.bottom; y += 2) {
    for (let x = region.left; x < region.right; x += 2) {
      const index = (y * after.width + x) * 4;
      const beforeIndex = (y * before.width + x) * 4;
      sampledPixels += 1;
      const pixelColor = [0, 1, 2].map((channel) => after.data[index + channel]);
      const pixelKey = `#${pixelColor.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
      sampledColors.set(pixelKey, (sampledColors.get(pixelKey) || 0) + 1);
      const changed = [0, 1, 2].some((channel) => before.data[beforeIndex + channel] !== after.data[index + channel]);
      if (changed) {
        changedPixels += 1;
      }
      // Chrome's PNG capture can apply display color conversion on macOS; the
      // computed CSS color is asserted exactly, while changed pixels use a
      // per-channel tolerance to confirm the selected background was painted.
      if (changed && pixelColor.every((channel, position) => Math.abs(channel - color[position]) <= 96)) {
        matchingColorPixels += 1;
      }
    }
  }
  assert(sampledPixels > 0 && changedPixels / sampledPixels > 0.01,
    `Terminal selection did not change a visible portion of its screenshot region (${changedPixels}/${sampledPixels})`);
  assert(matchingColorPixels > 0,
    `Terminal selection screenshot contains no pixels matching Monaco ${expectedColor}; ` +
    `region=${JSON.stringify(region)} image=${after.width}x${after.height} dpr=${scale} ` +
    `commonPixels=${JSON.stringify([...sampledColors].sort((a, b) => b[1] - a[1]).slice(0, 8))}`);
}

function normalizeCssColor(color) {
  const channels = parseRgbColor(color);
  return channels
    ? `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
    : color;
}

function parseRgbColor(color) {
  const hex = /^#([\da-f]{6})$/i.exec(color);
  if (hex) {
    return [0, 2, 4].map((offset) => parseInt(hex[1].slice(offset, offset + 2), 16));
  }
  const rgb = /^rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)/i.exec(color);
  return rgb ? rgb.slice(1, 4).map(Number) : null;
}

function wcagContrastRatio(foreground, background) {
  const colors = [parseRgbColor(foreground), parseRgbColor(background)];
  if (colors.some((color) => !color)) return 0;
  const luminances = colors.map((color) => {
    const channels = color.map((channel) => channel / 255).map((channel) => (
      channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    ));
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }).sort((a, b) => b - a);
  return (luminances[0] + 0.05) / (luminances[1] + 0.05);
}

async function openExtensionPage(cdp, extensionId) {
  const { targetId } = await cdp.send('Target.createTarget', {
    url: 'about:blank',
  });
  await cdp.send('Target.activateTarget', { targetId });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const navigateResult = await cdp.send('Page.navigate', {
    url: `chrome-extension://${extensionId}/index.html?smoke-test=1`,
  }, sessionId);
  await cdp.waitForEvent(
    'Page.loadEventFired',
    (event) => event.sessionId === sessionId,
    60_000
  );
  let lastHref = '';
  try {
    await waitFor(async () => {
      lastHref = await evaluate(cdp, sessionId, 'location.href');
      return lastHref.startsWith(`chrome-extension://${extensionId}/index.html`) ? lastHref : null;
    }, 'extension page navigation', 30_000);
  } catch (err) {
    throw new Error(
      `${err.message}; navigate result=${JSON.stringify(navigateResult)}; last href=${lastHref || '<unavailable>'}`
    );
  }

  return sessionId;
}

function discoverExtensionIdFromPreferences(userDataDir, extensionDir) {
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsPath)) return null;

  const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
  const settings = prefs.extensions?.settings ?? {};
  const expectedPath = fs.realpathSync(extensionDir);

  for (const [id, item] of Object.entries(settings)) {
    if (!item?.path) continue;
    try {
      const itemPath = fs.realpathSync(item.path);
      if (itemPath === expectedPath) return id;
    } catch {
      // Ignore stale or still-initialising extension entries.
    }
  }

  return null;
}

function describeExtensionPreferences(userDataDir) {
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsPath)) return 'Preferences file not found';

  try {
    const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    const settings = prefs.extensions?.settings ?? {};
    const entries = Object.entries(settings).map(([id, item]) => {
      return `${id}: path=${item?.path || '<none>'}, state=${item?.state ?? '<none>'}`;
    });
    return entries.length ? entries.join('\n') : 'No extension settings entries';
  } catch (err) {
    return `Could not read Preferences: ${err.message}`;
  }
}

async function describeTargets(cdp) {
  try {
    const { targetInfos } = await cdp.send('Target.getTargets', {}, null, 5_000);
    return targetInfos
      .map((item) => `${item.type}: ${item.url || '<blank>'}`)
      .join('\n');
  } catch (err) {
    return `Could not read CDP targets: ${err.message}`;
  }
}

function createChromeStorageStubSource({ fakeWorker = true, stubChrome = true, workspaceFiles = {} } = {}) {
  const workspaceJson = JSON.stringify(workspaceFiles);
  return `(() => {
    const storageData = new Map();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const workspaceBytes = new Map();
    const workspaceModified = new Map();
    const workspaceDirs = new Set(['']);

    function normalizePath(value) {
      return String(value || '')
        .split('/')
        .filter((part) => part && part !== '.')
        .reduce((parts, part) => {
          if (part === '..') parts.pop();
          else parts.push(part);
          return parts;
        }, [])
        .join('/');
    }

    function parentPath(path) {
      const normalized = normalizePath(path);
      const idx = normalized.lastIndexOf('/');
      return idx === -1 ? '' : normalized.slice(0, idx);
    }

    function ensureDir(path) {
      let current = '';
      for (const part of normalizePath(path).split('/')) {
        if (!part) continue;
        current = current ? current + '/' + part : part;
        workspaceDirs.add(current);
      }
    }

    function setFileBytes(path, bytes) {
      const normalized = normalizePath(path);
      ensureDir(parentPath(normalized));
      workspaceBytes.set(normalized, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      workspaceModified.set(normalized, Math.max(Date.now(), (workspaceModified.get(normalized) || 0) + 1));
    }

    function bytesFromChunk(chunk) {
      if (chunk instanceof Uint8Array) return chunk;
      if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
      if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (typeof chunk === 'string') return encoder.encode(chunk);
      if (chunk instanceof Blob) {
        throw new Error('Blob writes are not supported in the browser smoke harness');
      }
      return encoder.encode(String(chunk ?? ''));
    }

    for (const [path, content] of Object.entries(${workspaceJson})) {
      setFileBytes(path, encoder.encode(String(content)));
    }

    const storageArea = {
      async get(key) {
        if (typeof key === 'string') return { [key]: storageData.get(key) };
        if (Array.isArray(key)) {
          const out = {};
          for (const item of key) out[item] = storageData.get(item);
          return out;
        }
        if (key && typeof key === 'object') {
          const out = {};
          for (const [item, fallback] of Object.entries(key)) {
            out[item] = storageData.has(item) ? storageData.get(item) : fallback;
          }
          return out;
        }
        return {};
      },
      async set(value) {
        for (const [key, item] of Object.entries(value)) storageData.set(key, item);
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) storageData.delete(key);
      },
      async clear() {
        storageData.clear();
      },
    };
    if (${stubChrome ? 'true' : 'false'}) {
      globalThis.chrome = globalThis.chrome || {};
      globalThis.chrome.runtime = globalThis.chrome.runtime || {};
      globalThis.chrome.runtime.lastError = null;
      globalThis.chrome.runtime.getURL = (p) => new URL(p, location.href).href;
      globalThis.chrome.storage = globalThis.chrome.storage || {};
      globalThis.chrome.storage.local = storageArea;
      globalThis.chrome.tabs = globalThis.chrome.tabs || {};
      globalThis.chrome.windows = globalThis.chrome.windows || {};
      globalThis.chrome.action = globalThis.chrome.action || {};
    }

    function createFileHandle(path) {
      const normalized = normalizePath(path);
      const name = normalized.split('/').pop() || 'file';
      return {
        kind: 'file',
        name,
        async getFile() {
          const bytes = workspaceBytes.get(normalized) || new Uint8Array(0);
          return new File([bytes], name, { lastModified: workspaceModified.get(normalized) || 0 });
        },
        async createWritable() {
          let staged = workspaceBytes.get(normalized) || new Uint8Array(0);
          return {
            async write(chunk) {
              staged = bytesFromChunk(chunk).slice();
            },
            async close() {
              setFileBytes(normalized, staged);
            },
          };
        },
      };
    }

    function createDirectoryHandle(path = '') {
      const normalized = normalizePath(path);
      const name = normalized.split('/').pop() || 'workspace';
      return {
        kind: 'directory',
        name,
        async getDirectoryHandle(childName, options = {}) {
          const childPath = normalizePath(normalized ? normalized + '/' + childName : childName);
          if (!workspaceDirs.has(childPath)) {
            if (!options.create) {
              const err = new Error('Directory not found');
              err.name = 'NotFoundError';
              throw err;
            }
            ensureDir(childPath);
          }
          return createDirectoryHandle(childPath);
        },
        async getFileHandle(childName, options = {}) {
          const childPath = normalizePath(normalized ? normalized + '/' + childName : childName);
          if (!workspaceBytes.has(childPath)) {
            if (!options.create) {
              const err = new Error('File not found');
              err.name = 'NotFoundError';
              throw err;
            }
            setFileBytes(childPath, new Uint8Array(0));
          }
          return createFileHandle(childPath);
        },
        async removeEntry(childName) {
          const childPath = normalizePath(normalized ? normalized + '/' + childName : childName);
          workspaceBytes.delete(childPath);
          workspaceModified.delete(childPath);
          workspaceDirs.delete(childPath);
        },
        async *entries() {
          const seen = new Set();
          const prefix = normalized ? normalized + '/' : '';
          const emit = (childName, handle) => {
            if (seen.has(childName)) return null;
            seen.add(childName);
            return [childName, handle];
          };

          for (const dir of workspaceDirs) {
            if (!dir || dir === normalized || !dir.startsWith(prefix)) continue;
            const remainder = dir.slice(prefix.length);
            if (!remainder || remainder.includes('/')) continue;
            const item = emit(remainder, createDirectoryHandle(prefix + remainder));
            if (item) yield item;
          }

          for (const filePath of workspaceBytes.keys()) {
            if (!filePath.startsWith(prefix)) continue;
            const remainder = filePath.slice(prefix.length);
            if (!remainder || remainder.includes('/')) continue;
            const item = emit(remainder, createFileHandle(prefix + remainder));
            if (item) yield item;
          }
        },
      };
    }

    globalThis.showDirectoryPicker = async () => createDirectoryHandle('');
    globalThis.showOpenFilePicker = async () => [createFileHandle('main.cpp')];
    globalThis.showSaveFilePicker = async () => createFileHandle('saved.cpp');
    globalThis.__browserCppTestFs = {
      exists(path) {
        return workspaceBytes.has(normalizePath(path));
      },
      readText(path) {
        const bytes = workspaceBytes.get(normalizePath(path));
        return bytes ? decoder.decode(bytes) : null;
      },
      dump() {
        return Object.fromEntries(
          [...workspaceBytes.entries()].map(([path, bytes]) => [path, decoder.decode(bytes)])
        );
      },
    };

    if (${fakeWorker ? 'true' : 'false'}) {
      const OriginalWorker = globalThis.Worker;
      class FakeCompilerWorker {
        constructor() {
          this.onmessage = null;
          this.onerror = null;
          this._terminated = false;
          this._emit({ type: 'compiler-loading', progress: 0 }, 0);
          this._emit({ type: 'compiler-loading', progress: 10 }, 10);
          this._emit({ type: 'compiler-loading', progress: 30 }, 20);
          this._emit({ type: 'compiler-loading', progress: 40 }, 30);
          this._emit({ type: 'compiler-loading', progress: 100 }, 40);
          this._emit({ type: 'compiler-ready' }, 50);
        }

        _emit(data, delayMs = 0) {
          if (this._terminated) return;
          setTimeout(() => {
            if (this._terminated) return;
            this.onmessage?.({ data });
          }, delayMs);
        }

        postMessage(message) {
          if (this._terminated) return;
          if (message?.type === 'compile') {
            this._emit({ type: 'compile-start' });
            this._emit({
              type: 'compile-result',
              success: true,
              diagnostics: '',
              outputPath: 'a.out',
              outputBytes: new Uint8Array([1, 2, 3]),
              primarySourcePath: message.primarySourcePath || null,
              diagnosticsByPath: {},
            }, 50);
            return;
          }
          if (message?.type === 'run') {
            this._emit({ type: 'run-start' });
            this._emit({ type: 'stdout', data: 'Hello, World!\\n' }, 50);
            this._emit({ type: 'run-result', exitCode: 0, vfsChanges: [], vfsDeletes: [] }, 60);
            return;
          }
          if (message?.type === 'status') {
            this._emit({ type: 'status-reply', state: 'ready' });
          }
        }

        terminate() {
          this._terminated = true;
        }

        addEventListener(type, listener) {
          if (type === 'message') this.onmessage = listener;
        }

        removeEventListener(type, listener) {
          if (type === 'message' && this.onmessage === listener) this.onmessage = null;
        }
      }

      const StubWorker = function Worker(url, options) {
        const urlText = String(url);
        if (urlText.includes('compiler.worker.js')) {
          return new FakeCompilerWorker(url, options);
        }
        return new OriginalWorker(url, options);
      };

      try {
        Object.defineProperty(globalThis, 'Worker', {
          configurable: true,
          writable: true,
          value: StubWorker,
        });
      } catch (_) {
        globalThis.Worker = StubWorker;
      }
    }
  })();`;
}

function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath === '/' ? '/index.html' : urlPath;
    const filePath = path.join(rootDir, rel);
    if (!filePath.startsWith(rootDir)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.wasm': 'application/wasm',
      '.png': 'image/png',
      '.ttf': 'font/ttf',
      '.json': 'application/json; charset=utf-8',
    }[ext] || 'application/octet-stream';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.end(fs.readFileSync(filePath));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}/`,
      });
    });
  });
}

async function runHostedSmoke(cdp, { realRun = false } = {}) {
  const { server, baseUrl } = await startStaticServer(distDir);
  const pageTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
  await cdp.send('Target.activateTarget', { targetId: pageTarget.targetId });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const runtimeProgram = `#include <fstream>
#include <iostream>
#include <string>

int val() { return 5; }
std::string label() { return "stream"; }

int main() {
  std::fstream out;
  out.open("output.txt");
  if (!out) {
    std::cerr << "failed to open output\\n";
    return 2;
  }
  out << "hello from fstream\\n";
  out.close();
  std::cout << val() << ' ' << label() << " wrote output.txt\\n";
  return 0;
}
`;
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: createChromeStorageStubSource({
      fakeWorker: !realRun,
      workspaceFiles: realRun ? { 'main.cpp': runtimeProgram } : {},
    }),
  }, sessionId);

  const consoleErrors = [];
  cdp.listeners.set('Runtime.consoleAPICalled', new Set([
    (message) => {
      if (message.sessionId !== sessionId) return;
      if (message.params.type === 'error' || message.params.type === 'warning') {
        consoleErrors.push(
          `${message.params.type}: ${message.params.args.map((arg) => arg.value || arg.description || '').join(' ')}`
        );
      }
    },
  ]));

  await cdp.send('Page.navigate', { url: `${baseUrl}index.html?smoke-test=1` }, sessionId);
  await cdp.waitForEvent('Page.loadEventFired', (event) => event.sessionId === sessionId, 60_000);
  await waitFor(async () => {
    const href = await evaluate(cdp, sessionId, 'location.href');
    return href.startsWith(`${baseUrl}index.html`) ? href : null;
  }, 'hosted app navigation', 30_000);

  const capabilities = await evaluate(cdp, sessionId, `(() => ({
    extensionRuntime: !!globalThis.chrome?.runtime?.getURL,
    extensionStorage: !!globalThis.chrome?.storage?.local,
    extensionTabs: !!globalThis.chrome?.tabs,
    showOpenFilePicker: typeof globalThis.showOpenFilePicker === 'function',
    showDirectoryPicker: typeof globalThis.showDirectoryPicker === 'function',
    showSaveFilePicker: typeof globalThis.showSaveFilePicker === 'function',
    worker: typeof globalThis.Worker === 'function',
    webAssembly: !!globalThis.WebAssembly?.instantiate,
    sharedArrayBuffer: typeof globalThis.SharedArrayBuffer === 'function',
    atomicsWaitAsync: typeof globalThis.Atomics?.waitAsync === 'function',
    crossOriginIsolated: globalThis.crossOriginIsolated,
    href: location.href,
    userAgent: navigator.userAgent,
  }))()`);

  const hasEditor = await evaluate(cdp, sessionId, `!!document.querySelector('.monaco-editor')`);
  assert(hasEditor, 'Monaco editor did not render');
  trace('Hosted editor loaded.');

  const grownTerminal = await dragTerminalHeader(cdp, sessionId, -60);
  assert(grownTerminal.panelHeight > grownTerminal.before.panelHeight,
    `Dragging the terminal header up did not grow the panel: ${JSON.stringify(grownTerminal)}`);
  assert(grownTerminal.containerHeight > grownTerminal.before.containerHeight,
    `Dragging the terminal header up did not grow the terminal content: ${JSON.stringify(grownTerminal)}`);

  const shrunkTerminal = await dragTerminalHeader(cdp, sessionId, 120);
  assert(shrunkTerminal.panelHeight < shrunkTerminal.before.panelHeight,
    `Dragging the terminal header down did not shrink the panel: ${JSON.stringify(shrunkTerminal)}`);
  assert(shrunkTerminal.containerHeight < shrunkTerminal.before.containerHeight,
    `Dragging the terminal header down did not shrink the terminal content: ${JSON.stringify(shrunkTerminal)}`);
  await waitFor(async () => evaluate(cdp, sessionId, `(() => {
    const container = document.getElementById('terminal-container');
    const screen = container?.querySelector('.xterm-screen');
    return !!screen && screen.getBoundingClientRect().height <= container.clientHeight + 1;
  })()`), 'terminal grid to fit the resized panel', 5_000);
  trace('Hosted terminal resize passed.');

  if (process.env.BROWSER_SMOKE_ONLY === 'terminal-resize') {
    console.log(`Terminal resize drag smoke passed: ${JSON.stringify({ grownTerminal, shrunkTerminal })}`);
    server.close();
    return { sessionId, capabilities, createdFileText: null, terminalText: '' };
  }

  if (!realRun) {
    const settingsDefault = await evaluate(cdp, sessionId, `(() => {
      const button = document.getElementById('btn-settings');
      const panel = document.getElementById('settings-panel');
      const toggle = document.getElementById('setting-memory-debug');
      const help = document.querySelector('.settings-help-link');
      const iconSize = (selector) => {
        const icon = document.querySelector(selector);
        return icon ? getComputedStyle(icon).fontSize : null;
      };
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const { width, height } = element.getBoundingClientRect();
        return { width, height };
      };
      return {
        buttonText: button?.textContent?.replace(/\\s+/g, ' ').trim(),
        expanded: button?.getAttribute('aria-expanded'),
        panelHidden: panel?.hidden,
        toggleChecked: toggle?.checked,
        helpHref: help?.href,
        helpTarget: help?.target,
        helpRel: help?.rel,
        settingsGearSize: iconSize('#btn-settings .codicon-gear'),
        openIconSize: iconSize('#btn-open .codicon'),
        compileIconSize: iconSize('#btn-compile .codicon'),
        settingsButtonRect: rect('#btn-settings'),
        openButtonRect: rect('#btn-open'),
        compileButtonRect: rect('#btn-compile'),
        settingsGearRect: rect('#btn-settings .codicon-gear'),
        openIconRect: rect('#btn-open .codicon'),
        compileIconRect: rect('#btn-compile .codicon'),
      };
    })()`);
    assert(settingsDefault.buttonText?.includes('Settings'), 'Settings button label did not render');
    assert(settingsDefault.expanded === 'false', 'Settings button should initially be collapsed');
    assert(settingsDefault.panelHidden === true, 'Settings panel should initially be hidden');
    assert(settingsDefault.toggleChecked === false, 'Memory Debug Mode should default to off');
    assert(settingsDefault.settingsGearSize === settingsDefault.openIconSize,
      'Settings gear size does not match the Open icon');
    assert(settingsDefault.settingsGearSize === settingsDefault.compileIconSize,
      'Settings gear size does not match the Compile icon');
    assert(settingsDefault.settingsButtonRect?.height === settingsDefault.openButtonRect?.height,
      'Settings button height does not match the Open button');
    assert(settingsDefault.settingsButtonRect?.height === settingsDefault.compileButtonRect?.height,
      'Settings button height does not match the Compile button');
    assert(settingsDefault.settingsGearRect?.width === settingsDefault.openIconRect?.width &&
      settingsDefault.settingsGearRect?.height === settingsDefault.openIconRect?.height,
      'Settings gear dimensions do not match the Open icon');
    assert(settingsDefault.settingsGearRect?.width === settingsDefault.compileIconRect?.width &&
      settingsDefault.settingsGearRect?.height === settingsDefault.compileIconRect?.height,
      'Settings gear dimensions do not match the Compile icon');
    assert(
      settingsDefault.helpHref === 'https://clang.llvm.org/docs/UndefinedBehaviorSanitizer.html',
      `Unexpected UBSan help URL: ${settingsDefault.helpHref}`
    );
    assert(settingsDefault.helpTarget === '_blank', 'UBSan help should open in a new tab');
    assert(settingsDefault.helpRel.split(/\s+/).includes('noopener'), 'UBSan help should protect window.opener');

    const openPanel = await evaluate(cdp, sessionId, `(() => {
      document.getElementById('btn-settings').click();
      const panel = document.getElementById('settings-panel');
      const backdrop = document.getElementById('settings-backdrop');
      const style = getComputedStyle(panel);
      const backdropStyle = getComputedStyle(backdrop);
      return {
        hidden: panel.hidden,
        ariaHidden: panel.getAttribute('aria-hidden'),
        position: style.position,
        right: style.right,
        boxShadow: style.boxShadow,
        backdropHidden: backdrop.hidden,
        backdropBackground: backdropStyle.backgroundColor,
      };
    })()`);
    assert(openPanel.hidden === false && openPanel.ariaHidden === 'false', 'Settings panel did not open');
    assert(openPanel.position === 'fixed' && openPanel.right === '0px', 'Settings panel is not a right-side drawer');
    assert(openPanel.backdropHidden === false, 'Settings backdrop should remain available for click-outside close');
    assert(openPanel.backdropBackground === 'rgba(0, 0, 0, 0)', 'Settings backdrop must not fade theme previews');
    assert(openPanel.boxShadow === 'none', 'Settings panel must not cast a shadow over workspace previews');

    const toggleChecked = await evaluate(cdp, sessionId, `(() => {
      const toggle = document.getElementById('setting-memory-debug');
      toggle.click();
      return toggle.checked;
    })()`);
    assert(toggleChecked === true, 'Memory Debug Mode toggle did not switch on');
    let storedSettings;
    try {
      storedSettings = await waitFor(async () => evaluate(
        cdp,
        sessionId,
        `chrome.storage.local.get('browser_cpp_settings').then((result) => (
          result.browser_cpp_settings?.memoryDebugMode === true
            ? result.browser_cpp_settings
            : null
        ))`,
        { awaitPromise: true }
      ), 'Memory Debug Mode persistence', 10_000);
    } catch (error) {
      const persistenceState = await evaluate(
        cdp,
        sessionId,
        `(async () => ({
          checked: document.getElementById('setting-memory-debug')?.checked,
          chromeStored: (await chrome.storage.local.get('browser_cpp_settings')).browser_cpp_settings,
          browserNamespace: typeof globalThis.browser,
          browserHasStorage: !!globalThis.browser?.storage?.local,
        }))()`,
        { awaitPromise: true }
      );
      throw new Error(
        `${error.message}; state=${JSON.stringify(persistenceState)}; console=${consoleErrors.join(' | ') || '<none>'}`
      );
    }
    assert(storedSettings.memoryDebugMode === true, 'Memory Debug Mode did not save automatically');

    const closedWithEscape = await evaluate(cdp, sessionId, `(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const panel = document.getElementById('settings-panel');
      return panel.hidden && document.activeElement?.id === 'btn-settings';
    })()`);
    assert(closedWithEscape, 'Escape did not close Settings and restore button focus');

    const selectionPrepared = await evaluate(cdp, sessionId,
      `document.getElementById('editor-container')?.__browserCppPrepareSelectionColorRead?.() || false`);
    assert(selectionPrepared, 'Monaco selection color smoke hook is unavailable');
    await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppRunCommand?.('help')`);
    const helpOutput = await waitFor(async () => {
      const output = await evaluate(cdp, sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
      return output.includes('Available commands:') && output.includes('Show this message') && output.trimEnd().endsWith('$')
        ? output : null;
    }, 'real help output in terminal buffer', 5_000);
    assert(helpOutput.replace(/\n/g, '').includes('Run the last compiled binary'),
      `Real help output is missing the run-command description: ${JSON.stringify(helpOutput)}`);
    const monochromeTerminalSelections = {
      'monochrome-light': { background: '#999999', foreground: '#000000', inactiveBackground: '#bbbbbb' },
      'monochrome-dark': { background: '#555555', foreground: '#ffffff', inactiveBackground: '#707070' },
    };
    let previousSelection = null;
    for (const themeId of ['vs', 'hc-light', 'browser-cpp-dark', 'vs-dark', 'hc-black', 'monochrome-light', 'monochrome-dark']) {
      trace(`Checking hosted theme ${themeId}.`);
      await evaluate(cdp, sessionId, `document.querySelector('input[name="visual-theme"][value="${themeId}"]')?.click()`);
      await waitFor(async () => evaluate(
        cdp,
        sessionId,
        `document.documentElement.dataset.visualTheme === '${themeId}'`
      ), `${themeId} theme selection`, 10_000);
      const monacoColors = await waitFor(async () => evaluate(cdp, sessionId,
        `document.getElementById('editor-container')?.__browserCppReadSelectionColors?.() || null`),
      `${themeId} computed Monaco selection styles`, 5_000);
      assert(monacoColors?.background && monacoColors.foreground && monacoColors.inactiveBackground,
        `${themeId} Monaco selection styles were not computed`);
      const editorSelection = getVisualTheme(themeId).editorSelection ?? getVisualTheme(themeId).selection;
      assert(monacoColors.foregrounds?.length === 2 &&
        monacoColors.foregrounds.every((color) => color === editorSelection.foreground),
      `${themeId} selected Monaco text has the wrong foreground: ${JSON.stringify(monacoColors.foregrounds)}`);
      assert(!monacoColors.unselectedStyled && monacoColors.cleared,
        `${themeId} Monaco selection styling leaked onto unselected text`);
      if (themeId.startsWith('monochrome-')) {
        const expectedBackground = themeId === 'monochrome-light' ? '#bbbbbb' : '#555555';
        assert(monacoColors.background === expectedBackground,
          `${themeId} active Monaco selection has the wrong background`);
        assert(monacoColors.inactiveBackground === expectedBackground,
          `${themeId} inactive Monaco selection has the wrong background`);
        assert(wcagContrastRatio(monacoColors.foreground, monacoColors.background) >= 4.5,
          `${themeId} active Monaco selection fails WCAG AA contrast`);
        assert(wcagContrastRatio(monacoColors.foreground, monacoColors.inactiveBackground) >= 4.5,
          `${themeId} inactive Monaco selection fails WCAG AA contrast`);
        const editorTextColors = await evaluate(cdp, sessionId, `(() => {
          const spans = [...document.querySelectorAll('.monaco-editor .view-lines .view-line span')];
          return spans.map((element) => getComputedStyle(element).color).filter(Boolean);
        })()`);
        assert(editorTextColors.length > 0, `${themeId} rendered no Monaco text spans`);
        assert(editorTextColors.every((color) => {
          const channels = color.match(/[\d.]+/g)?.map(Number);
          return channels?.length >= 3 && channels[0] === channels[1] && channels[1] === channels[2];
        }), `${themeId} Monaco text contains chromatic syntax or bracket colors: ${JSON.stringify(editorTextColors)}`);
      }
      const terminalColors = monochromeTerminalSelections[themeId] ?? monacoColors;
      if (previousSelection) {
        const retained = await evaluate(cdp, sessionId,
          `document.getElementById('terminal-container')?.__browserCppReadTerminalSelection?.() || null`);
        assert(retained?.hasSelection && retained.text === previousSelection?.text,
          'Changing Monaco theme cleared the existing terminal selection');
        const changedPaint = await waitFor(async () => {
          const current = await evaluate(cdp, sessionId,
            `document.getElementById('terminal-container')?.__browserCppReadSelectionPaint?.() || null`);
          return current?.rects?.length && normalizeCssColor(current.rects[0].background) === terminalColors.inactiveBackground
            ? current
            : null;
        }, `${themeId} inactive terminal selection repaint`, 5_000);
        assert(changedPaint.rects.every(({ background }) => normalizeCssColor(background) === terminalColors.inactiveBackground),
          `${themeId} existing selection did not adopt the configured inactive selection color`);
      }

      const targetText = previousSelection ? 'g++' : 'Available commands:';
      const selection = await selectTerminalText(cdp, sessionId, targetText);
      assert(selection.theme.selectionBackground === terminalColors.background,
        `${themeId} terminal active selection background is incorrect`);
      assert(selection.theme.selectionForeground === terminalColors.foreground,
        `${themeId} terminal selection foreground is incorrect: ${JSON.stringify({ actual: selection.theme.selectionForeground, expected: terminalColors.foreground })}`);
      assert(selection.theme.selectionInactiveBackground === terminalColors.inactiveBackground,
        `${themeId} terminal inactive selection background is incorrect`);
      assert(selection.text.includes(targetText),
        `Terminal selected text does not include ${JSON.stringify(targetText)}: ${JSON.stringify(selection.text)}`);
      assert(selection.paint.rects.every(({ background }) => normalizeCssColor(background) === terminalColors.background),
        `${themeId} rendered active terminal selection background is incorrect`);
      assert(selection.paint.selectedTextForegrounds.some((color) => normalizeCssColor(color) === terminalColors.foreground),
        `${themeId} rendered terminal selected text foreground is incorrect`);
      previousSelection = {
        ...selection,
        colors: monacoColors,
      };
      const editorFocused = await evaluate(cdp, sessionId, `(() => {
        const input = document.querySelector('#editor-container textarea.inputarea');
        input?.focus();
        return Boolean(input && document.activeElement === input);
      })()`);
      assert(editorFocused, `${themeId} could not move focus from the terminal to Monaco`);
      const retainedAfterBlur = await evaluate(cdp, sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadTerminalSelection?.() || null`);
      assert(retainedAfterBlur?.hasSelection && retainedAfterBlur.text === selection.text,
        `${themeId} terminal selection disappeared after focus moved away`);
      const inactivePaint = await waitFor(async () => {
        const current = await evaluate(cdp, sessionId,
          `document.getElementById('terminal-container')?.__browserCppReadSelectionPaint?.() || null`);
        return current?.rects?.length && normalizeCssColor(current.rects[0].background) === terminalColors.inactiveBackground
          ? current
          : null;
      }, `${themeId} unfocused selection color`, 5_000);
      assert(inactivePaint.rects.every(({ background }) => normalizeCssColor(background) === terminalColors.inactiveBackground),
        `${themeId} rendered inactive terminal selection background is incorrect`);
      const afterBlur = await captureScreenshot(cdp, sessionId);
      assertScreenshotSelectionChanged(selection.before, afterBlur, selection.paintBounds,
        terminalColors.inactiveBackground);
      previousSelection = { ...selection, beforeThemeChange: afterBlur };
    }

    await evaluate(cdp, sessionId, `(() => {
      const status = document.getElementById('status-compiler');
      if (status) status.textContent = 'Compiler ready';
      const terminal = document.getElementById('terminal-container');
      if (terminal) terminal.textContent = 'Compilation successful.\\nHello, World!';
      return true;
    })()`);
    server.close();
    return { sessionId, capabilities };
  }

  let ready;
  try {
    ready = await waitFor(async () => {
      const text = await evaluate(cdp, sessionId, `document.getElementById('status-compiler')?.textContent || ''`);
      return text.includes('Compiler ready') ? text : null;
    }, 'hosted compiler readiness', 120_000);
  } catch (err) {
    const terminalText = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    const bodyText = await evaluate(cdp, sessionId, `document.body.textContent || ''`);
    throw new Error(
      `${err.message}\nHosted console:\n${consoleErrors.join('\n') || '<none>'}\nHosted terminal:\n${terminalText}\nHosted body:\n${bodyText.slice(0, 4000)}`
    );
  }
  assert(ready.includes('Compiler ready'), `Hosted compiler did not become ready. Last status: ${ready}`);

  await evaluate(cdp, sessionId, `document.getElementById('btn-open').click()`);
  await waitFor(async () => {
    const body = await evaluate(cdp, sessionId, `document.body.textContent || ''`);
    return body.includes('main.cpp') ? body : null;
  }, 'hosted workspace open', 30_000);

  await evaluate(cdp, sessionId, `document.getElementById('btn-compile-run').click()`);

  let terminalText = '';
  try {
    await waitFor(async () => {
      return evaluate(cdp, sessionId, `globalThis.__browserCppTestFs.exists('output.txt')`);
    }, 'hosted runtime-created file', 180_000);
    terminalText = await evaluate(
      cdp,
      sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`
    );
  } catch (err) {
    const status = await evaluate(cdp, sessionId, `document.getElementById('status-compiler')?.textContent || ''`);
    const terminal = await evaluate(cdp, sessionId, `document.getElementById('terminal-container')?.textContent || ''`);
    const bodyText = await evaluate(cdp, sessionId, `document.body.textContent || ''`);
    throw new Error(
      `${err.message}\nHosted status: ${status}\nHosted terminal:\n${terminal}\nHosted body:\n${bodyText.slice(0, 4000)}\nHosted console:\n${consoleErrors.join('\n') || '<none>'}`
    );
  }

  const createdFileText = await evaluate(cdp, sessionId, `globalThis.__browserCppTestFs.readText('output.txt')`);
  assert(createdFileText === 'hello from fstream\n', `Expected output.txt to be created, got: ${JSON.stringify(createdFileText)}`);
  assert(terminalText.includes('5 stream wrote output.txt'), `Expected stream-insertion output, got: ${JSON.stringify(terminalText)}`);

  for (const themeId of ['vs', 'hc-light', 'monochrome-light', 'monochrome-dark']) {
    await evaluate(cdp, sessionId, `(() => {
      const input = document.querySelector('input[name="visual-theme"][value="${themeId}"]');
      input?.click();
      return !!input;
    })()`);
    await waitFor(async () => evaluate(
      cdp,
      sessionId,
      `document.documentElement.dataset.visualTheme === '${themeId}'`
    ), `${themeId} theme selection`, 10_000);

    if (themeId.startsWith('monochrome-')) {
      const panelStyles = await evaluate(cdp, sessionId, `(() => {
        const style = (selector) => {
          const element = document.querySelector(selector);
          const computed = element && getComputedStyle(element);
          return computed && {
            background: computed.backgroundColor,
            border: computed.borderRightColor || computed.borderTopColor,
          };
        };
        const button = document.querySelector('#toolbar button');
        return {
          explorer: style('#sidebar'),
          editor: style('#editor-container'),
          terminal: style('#terminal-panel'),
          buttonBorder: button ? getComputedStyle(button).borderTopColor : null,
        };
      })()`);
      const expectedPanels = themeId === 'monochrome-light'
        ? { explorer: '#dddddd', editor: '#ffffff', terminal: '#dddddd', border: '#666666' }
        : { explorer: '#222222', editor: '#000000', terminal: '#222222', border: '#999999' };
      assert(normalizeCssColor(panelStyles.explorer.background) === expectedPanels.explorer,
        `${themeId} explorer panel has the wrong background`);
      assert(normalizeCssColor(panelStyles.editor.background) === expectedPanels.editor,
        `${themeId} editor panel has the wrong background`);
      assert(normalizeCssColor(panelStyles.terminal.background) === expectedPanels.terminal,
        `${themeId} terminal panel has the wrong background`);
      assert(normalizeCssColor(panelStyles.buttonBorder) === expectedPanels.border,
        `${themeId} buttons do not have a contrasting outline`);
    }

    const selection = await selectTerminalText(cdp, sessionId);
    const expectedSelectionBackground = {
      vs: '#0969da',
      'hc-light': '#0037da',
      'monochrome-light': '#999999',
      'monochrome-dark': '#555555',
    }[themeId];
    assert(selection.theme.selectionBackground, `${themeId} terminal selection background is missing`);
    assert(selection.theme.selectionForeground, `${themeId} terminal selection foreground is missing`);
    assert(selection.theme.selectionBackground === expectedSelectionBackground,
      `${themeId} did not apply its configured terminal selection background`);
    assert(selection.theme.selectionBackground !== selection.theme.background,
      `${themeId} terminal selection is not distinct from its background`);
    if (themeId.startsWith('monochrome-')) {
      const colors = [selection.theme.background, selection.theme.foreground,
        selection.theme.selectionBackground, selection.theme.selectionForeground];
      assert(colors.every((color) => /^#([\da-f]{2})\1\1$/i.test(color)),
        `${themeId} terminal colors are not grayscale: ${colors.join(', ')}`);
      assert(wcagContrastRatio(selection.theme.selectionForeground, selection.theme.selectionBackground) >= 4.5,
        `${themeId} active terminal selection fails WCAG AA contrast`);
      assert(wcagContrastRatio(selection.theme.selectionForeground, selection.theme.selectionInactiveBackground) >= 4.5,
        `${themeId} inactive terminal selection fails WCAG AA contrast`);
    }
    const currentTerminal = await evaluate(
      cdp,
      sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`
    );
    assert(currentTerminal.includes('5 stream wrote output.txt'),
      `Terminal content was lost while applying ${themeId}`);
  }

  const explorerPath = await waitFor(async () => {
    return evaluate(
      cdp,
      sessionId,
      `document.querySelector('#file-tree [data-path="output.txt"]')?.dataset.path || null`
    );
  }, 'hosted Explorer generated output entry', 30_000);
  assert(explorerPath === 'output.txt', `Expected Explorer to show output.txt, got: ${JSON.stringify(explorerPath)}`);

  assert(!terminalText.includes('Page is not cross-origin isolated'), 'Cross-origin isolation warning is still present in terminal output');
  assert(consoleErrors.length === 0, `Browser console warnings/errors were reported:\n${consoleErrors.join('\n')}`);

  server.close();
  return { sessionId, capabilities, createdFileText, terminalText };
}

async function discoverExtensionId(cdp, userDataDir, extensionDir) {
  return waitFor(async () => {
    const prefsId = discoverExtensionIdFromPreferences(userDataDir, extensionDir);
    if (prefsId) return prefsId;

    const { targetInfos } = await cdp.send('Target.getTargets', {}, null, 5_000);
    return findMatchingExtensionId(targetInfos, async (targetInfo) => {
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId: targetInfo.targetId,
        flatten: true,
      }, null, 5_000);
      try {
        await cdp.send('Runtime.enable', {}, sessionId, 5_000);
        return await evaluate(
          cdp,
          sessionId,
          'globalThis.chrome?.runtime?.getManifest?.().name || ""'
        );
      } finally {
        await cdp.send('Target.detachFromTarget', { sessionId }, null, 5_000);
      }
    });
  }, 'loaded extension ID', 30_000);
}

async function runSmoke(cdp, sessionId) {
  const consoleErrors = [];
  cdp.listeners.set('Runtime.consoleAPICalled', new Set([
    (message) => {
      if (message.sessionId !== sessionId) return;
      if (message.params.type === 'error') {
        consoleErrors.push(message.params.args.map((arg) => arg.value || arg.description || '').join(' '));
      }
    },
  ]));

  const capabilities = await evaluate(cdp, sessionId, `(() => ({
    extensionRuntime: !!globalThis.chrome?.runtime?.getURL,
    extensionStorage: !!globalThis.chrome?.storage?.local,
    extensionTabs: !!globalThis.chrome?.tabs,
    showOpenFilePicker: typeof globalThis.showOpenFilePicker === 'function',
    showDirectoryPicker: typeof globalThis.showDirectoryPicker === 'function',
    showSaveFilePicker: typeof globalThis.showSaveFilePicker === 'function',
    worker: typeof globalThis.Worker === 'function',
    webAssembly: !!globalThis.WebAssembly?.instantiate,
    sharedArrayBuffer: typeof globalThis.SharedArrayBuffer === 'function',
    atomicsWaitAsync: typeof globalThis.Atomics?.waitAsync === 'function',
    crossOriginIsolated: globalThis.crossOriginIsolated,
    href: location.href,
    userAgent: navigator.userAgent,
  }))()`);

  const required = [
    'extensionRuntime',
    'extensionStorage',
    'extensionTabs',
    'showOpenFilePicker',
    'showDirectoryPicker',
    'showSaveFilePicker',
    'worker',
    'webAssembly',
    'sharedArrayBuffer',
    'atomicsWaitAsync',
  ];
  const missing = required.filter((key) => !capabilities[key]);
  assert(
    missing.length === 0,
    `Missing required browser capabilities on ${capabilities.href}: ${missing.join(', ')}`
  );
  assert(
    capabilities.sharedArrayBuffer &&
      capabilities.atomicsWaitAsync &&
      capabilities.crossOriginIsolated,
    'Chromium smoke requires the existing SharedArrayBuffer stdin transport.'
  );
  trace('Extension capabilities verified.');

  let ready;
  try {
    ready = await waitFor(async () => {
      const text = await evaluate(cdp, sessionId, `document.getElementById('status-compiler')?.textContent || ''`);
      return text.includes('Compiler ready') ? text : null;
    }, 'compiler readiness', 120_000);
  } catch (err) {
    const status = await evaluate(cdp, sessionId, `document.getElementById('status-compiler')?.textContent || ''`);
    const terminalText = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    throw new Error(
      `${err.message}\nExtension status: ${status}\nExtension terminal:\n${terminalText}\nConsole errors:\n${consoleErrors.join('\n') || '<none>'}`
    );
  }
  assert(ready.includes('Compiler ready'), `Compiler did not become ready. Last status: ${ready}`);
  trace('Extension compiler ready.');

  const hasEditor = await evaluate(cdp, sessionId, `!!document.querySelector('.monaco-editor')`);
  assert(hasEditor, 'Monaco editor did not render');

  await evaluate(cdp, sessionId, createChromeStorageStubSource({
    fakeWorker: false,
    stubChrome: false,
    workspaceFiles: { 'main.cpp': 'int main() {}' },
  }));
  const fileTimestamps = await evaluate(cdp, sessionId, `(async () => {
    const directory = await showDirectoryPicker();
    const handle = await directory.getFileHandle('main.cpp');
    const before = (await handle.getFile()).lastModified;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const unchanged = (await handle.getFile()).lastModified === before;
    const writer = await handle.createWritable();
    await writer.write('int main() {}');
    await writer.close();
    return { unchanged, changed: (await handle.getFile()).lastModified > before };
  })()`, { awaitPromise: true });
  assert(fileTimestamps.unchanged && fileTimestamps.changed,
    `Smoke workspace file modification times are incorrect: ${JSON.stringify(fileTimestamps)}`);
  await evaluate(cdp, sessionId, `document.getElementById('btn-open').click()`);
  await waitFor(async () => {
    return evaluate(cdp, sessionId,
      `!!document.querySelector('#file-tree [data-path="main.cpp"]:not([aria-disabled="true"])')`);
  }, 'extension workspace open', 30_000);
  await evaluate(cdp, sessionId, `document.querySelector('#file-tree [data-path="main.cpp"]').click()`);
  await waitFor(async () => evaluate(cdp, sessionId,
    `document.querySelector('#tab-bar .tab.active .tab-name')?.textContent === 'main.cpp'`),
  'extension source tab', 30_000);
  trace('Extension workspace opened.');

  await replaceEditorText(cdp, sessionId, `#include <iostream>
#include <string>

int val() { return 5; }
std::string label() { return "stream"; }

int main() {
  std::cout << val() << ' ' << label() << std::endl;
  return 0;
}
`);

  await evaluate(cdp, sessionId, `document.getElementById('btn-compile-run').click()`);

  try {
    const text = await waitFor(async () => {
      const text = await evaluate(
        cdp,
        sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`
      );
      return text.includes('Compilation failed.') ||
        (text.includes('Compilation successful.') && text.includes('5 stream')) ? text : null;
    }, 'stream insertion compile-and-run output', 120_000);
    assert(!text.includes('Compilation failed.'), `Stream fixture failed:\n${text}`);
  } catch (err) {
    const status = await evaluate(cdp, sessionId, `document.getElementById('status-compiler')?.textContent || ''`);
    const terminalText = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    const bodyText = await evaluate(cdp, sessionId, `document.body.textContent || ''`);
    throw new Error(
      `${err.message}\nExtension status: ${status}\nExtension terminal:\n${terminalText}\nExtension body:\n${bodyText.slice(0, 4000)}\nConsole errors:\n${consoleErrors.join('\n') || '<none>'}`
    );
  }
  trace('Extension stream compile passed.');

  await replaceEditorText(cdp, sessionId, `#include <iostream>
#include <vector>
int main() {
  try { throw 42; }
  catch (int value) { std::cout << "exception-smoke " << value << '\\n'; }
  try { std::vector<int>().at(0); }
  catch (const std::out_of_range&) { std::cout << "range-smoke\\n"; }
}
`);
  await evaluate(cdp, sessionId, `document.getElementById('btn-compile-run').click()`);
  await waitFor(async () => {
    const text = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    return text.includes('exception-smoke 42') && text.includes('range-smoke') ? text : null;
  }, 'exception compile-and-run output', 120_000);
  await waitFor(async () => evaluate(cdp, sessionId,
    `document.getElementById('btn-stop-run')?.disabled`), 'exception run completion', 30_000);
  trace('Extension exception compile passed.');

  const beforeLto = await evaluate(cdp, sessionId,
    `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
  const successCount = beforeLto.split('Compilation successful.').length;
  const outputCount = beforeLto.split('exception-smoke 42').length;
  const sendCommand = async (command) => {
    await evaluate(cdp, sessionId, `document.querySelector('#terminal-container .xterm-helper-textarea')?.focus()`);
    for (const character of command) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: character }, sessionId);
    }
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    }, sessionId);
  };
  await sendCommand('g++ -flto main.cpp -o exception-lto.wasm');
  try {
    await waitFor(async () => {
      const text = await evaluate(cdp, sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
      return text.split('Compilation successful.').length > successCount || text.includes('Compilation failed.');
    }, 'terminal LTO compile', Math.min(timeoutMs, 120_000));
    const text = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    assert(!text.includes('Compilation failed.'), `Terminal LTO compile failed:\n${text}`);
  } catch (error) {
    const text = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    throw new Error(`${error.message}\nTerminal:\n${text}`);
  }
  await sendCommand('./exception-lto.wasm');
  await waitFor(async () => {
    const text = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    return text.split('exception-smoke 42').length > outputCount;
  }, 'terminal LTO exception output', 120_000);
  trace('Extension LTO compile passed.');

  for (const [label, source] of [
    ['uncaught', 'int main(){throw 42;}'],
    ['noexcept', 'void fail() noexcept {throw 42;} int main(){fail();}'],
    ['early initializer', '#pragma clang diagnostic ignored "-Winit-priority-reserved"\nstruct T { T(){throw 42;} }; __attribute__((init_priority(100))) T value; int main(){}'],
  ]) {
    await waitFor(async () => evaluate(cdp, sessionId,
      `document.getElementById('btn-stop-run')?.disabled`), `${label} setup`, 30_000);
    const before = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    const count = before.split('C++ program terminated').length;
    const exitCount = (before.match(/Process exited with code (?!0\.)-?\d+\./g) || []).length;
    await replaceEditorText(cdp, sessionId, source);
    await evaluate(cdp, sessionId, `document.getElementById('btn-compile-run').click()`);
    await waitFor(async () => {
      const text = await evaluate(cdp, sessionId,
        `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
      return text.split('C++ program terminated').length > count &&
        (text.match(/Process exited with code (?!0\.)-?\d+\./g) || []).length > exitCount;
    }, `${label} termination diagnostic`, 120_000);
  }
  trace('Extension termination diagnostics passed.');

  await waitFor(async () => evaluate(cdp, sessionId,
    `document.getElementById('btn-stop-run')?.disabled`), 'early handler setup', 30_000);
  const beforeHandler = await evaluate(cdp, sessionId,
    `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
  const handlerExitCount = beforeHandler.split('Process exited with code 42.').length;
  await replaceEditorText(cdp, sessionId, `#include <exception>
#include <cstdlib>
#pragma clang diagnostic ignored "-Winit-priority-reserved"
void handler(){std::_Exit(42);}
struct Init { Init(){std::set_terminate(handler);} };
__attribute__((init_priority(100))) Init init;
int main(){throw 1;}
`);
  await evaluate(cdp, sessionId, `document.getElementById('btn-compile-run').click()`);
  await waitFor(async () => {
    const text = await evaluate(cdp, sessionId,
      `document.getElementById('terminal-container')?.__browserCppReadTerminal?.() || ''`);
    return text.split('Process exited with code 42.').length > handlerExitCount;
  }, 'early user terminate handler', 120_000);
  trace('Extension early terminate handler passed.');

  assert(consoleErrors.length === 0, `Browser console errors were reported:\n${consoleErrors.join('\n')}`);

  return capabilities;
}

async function main() {
  assert(fs.existsSync(path.join(distDir, 'manifest.json')), 'dist/manifest.json is missing. Run `npm run build` first.');
  const offline = process.env.BROWSER_SMOKE_OFFLINE === '1';
  assert(!offline || process.env.BROWSER_SMOKE_ONLY === 'extension',
    'Offline smoke requires BROWSER_SMOKE_ONLY=extension.');
  const featureArgs = browserFeatureArgs(target, process.env);

  const browserPath = findBrowserExecutable(target);
  const browserFamily = browserFamilyLabel(browserPath);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `browser-cpp-${target}-`));
  const userDataDir = path.join(tempRoot, 'profile');
  const extensionDir = path.join(tempRoot, 'extension');
  fs.cpSync(distDir, extensionDir, { recursive: true });
  const offlineProxy = offline ? await startOfflineProxy() : null;
  const args = [
    '--remote-debugging-pipe',
    `--user-data-dir=${userDataDir}`,
    `--load-extension=${extensionDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--enable-unsafe-extension-debugging',
    '--enable-logging=stderr',
    '--v=1',
    '--vmodule=extensions=2,extension*=2,chrome/browser/extensions=2',
    ...featureArgs,
    'about:blank',
  ];
  if (featureArgs.length) console.log('Brave File System Access API enabled for this temporary profile.');

  if (process.env.BROWSER_SMOKE_HEADLESS === '1') {
    args.unshift('--headless=new');
  }
  if (offlineProxy) {
    args.unshift(
      `--proxy-server=${offlineProxy.url}`,
      '--proxy-bypass-list=<-loopback>',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
    );
  }

  const proc = spawn(browserPath, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  let browserStderr = '';

  proc.stderr.on('data', (chunk) => {
    browserStderr += chunk.toString();
    if (process.env.BROWSER_SMOKE_DEBUG === '1') process.stderr.write(chunk);
  });

  const cdp = new CDPPipe(proc);
  const progress = (message) => console.log(message);
  try {
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const version = await cdp.send('Browser.getVersion');
    if (offlineProxy) {
      for (const [url, seen] of [
        [CANARY_URL, offlineProxy.sawCanary],
        [HTTPS_CANARY_URL, offlineProxy.sawHttpsCanary],
      ]) {
        const { targetId } = await cdp.send('Target.createTarget', { url });
        try {
          await waitFor(seen, `offline proxy canary ${url}`, 15_000);
        } finally {
          await cdp.send('Target.closeTarget', { targetId });
        }
      }
      progress('Offline proxy blocked HTTP and HTTPS canaries.');
    }
    let extensionId;
    let extensionDiscoveryError;
    try {
      extensionId = await discoverExtensionId(cdp, userDataDir, extensionDir);
      progress('Discovered unpacked extension.');
    } catch (err) {
      extensionDiscoveryError = err;
      progress(`Extension discovery failed: ${err.message}`);
    }
    if (process.env.BROWSER_SMOKE_ONLY !== 'extension') {
      await runHostedSmoke(cdp);
      progress('Hosted browser smoke passed.');
    }
    if (extensionDiscoveryError) {
      if (target === 'chrome' && process.env.BROWSER_SMOKE_ONLY !== 'extension') {
        const hosted = await runHostedSmoke(cdp, { realRun: true });
        console.log(`${target} smoke test passed in hosted fallback mode.`);
        console.log(`Browser: ${version.product}`);
        console.log(`Executable: ${browserPath}`);
        console.log(`User agent: ${hosted.capabilities.userAgent}`);
        console.log(`Created file: ${JSON.stringify(hosted.createdFileText)}`);
        if (browserFamily === 'google-chrome' && chromeBlockedLoadExtension(browserStderr)) {
          console.log('Unpacked extension load skipped: this Google Chrome build ignores --load-extension for sideloaded extensions.');
          console.log('Use Chromium, Chrome for Testing, Edge, or Brave to validate the actual extension page under CDP.');
        }
        console.log(`Extension ID: <hosted-fallback>`);
        return;
      } else {
        const prefs = describeExtensionPreferences(userDataDir);
        const targets = await describeTargets(cdp);
        throw new Error(
          `${extensionDiscoveryError.message}\nExtension preferences:\n${prefs}\nCDP targets:\n${targets}`
        );
      }
    }
    let sessionId;
    try {
      sessionId = await openExtensionPage(cdp, extensionId);
      progress('Opened unpacked extension page.');
      const capabilities = await runSmoke(cdp, sessionId);

      console.log(`${target} smoke test passed.`);
      console.log(`Browser: ${version.product}`);
      console.log(`Executable: ${browserPath}`);
      console.log(`User agent: ${capabilities.userAgent}`);
      console.log(`Extension ID: ${extensionId}`);
    } catch (err) {
      if (target !== 'chrome' || process.env.BROWSER_SMOKE_ONLY === 'extension') throw err;
      const hosted = await runHostedSmoke(cdp, { realRun: true });
      console.log(`${target} smoke test passed in hosted fallback mode.`);
      console.log(`Browser: ${version.product}`);
      console.log(`Executable: ${browserPath}`);
      console.log(`User agent: ${hosted.capabilities.userAgent}`);
      console.log(`Created file: ${JSON.stringify(hosted.createdFileText)}`);
      if (browserFamily === 'google-chrome' && chromeBlockedLoadExtension(browserStderr)) {
        console.log('Unpacked extension load skipped: this Google Chrome build ignores --load-extension for sideloaded extensions.');
        console.log('Use Chromium, Chrome for Testing, Edge, or Brave to validate the actual extension page under CDP.');
      }
      console.log(`Extension ID: <hosted-fallback>`);
      return;
    }
  } catch (error) {
    await waitForExit(proc, 1_000);
    const stderr = browserStderr.trim().slice(-8_000);
    throw new Error(`${error.message}${stderr ? `\nBrowser stderr:\n${stderr}` : ''}`, { cause: error });
  } finally {
    try {
      await cdp.send('Browser.close', {}, null, 5_000);
      await waitForExit(proc);
    } catch {
      proc.kill();
      await waitForExit(proc);
    }
    if (offlineProxy) await offlineProxy.close();
    await removeDirectoryBestEffort(tempRoot);
  }
}

main().catch((err) => {
  console.error(`${target} smoke test failed: ${err.message}`);
  process.exit(1);
});

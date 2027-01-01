/**
 * src/ui/app.js  –  Main entry point for the browser.cpp IDE
 *
 * Boot order:
 *  1. Import styles (injected by webpack / MiniCssExtractPlugin)
 *  2. Create Monaco editor
 *  3. Create xterm.js terminal
 *  4. Spawn compiler Web Worker
 *  5. Wire up toolbar / keyboard shortcuts
 *  6. Restore the last session from chrome.storage.local (if available)
 */

'use strict';

import '@xterm/xterm/css/xterm.css';
import './styles.css';

import * as editorAPI   from './editor.js';
import * as terminalAPI from './terminal.js';
import * as fsAPI       from './filesystem.js';
import {
  initToolbar,
  markDirty,
  getOpenTabPaths,
  getActiveTabPath,
  getOpenTabsSnapshot,
  getWorkspaceSnapshot,
  restoreWorkspace,
  resetToNewProject,
  assembleCompilePayload,
  applyWorkspaceSnapshot,
  reconcileTerminalRm,
} from './toolbar.js';
import { createSessionPersistence, createPersistenceGate } from './session-persistence.mjs';
import { registerPageUnload } from './page-lifecycle.mjs';
import { getExtensionVersionLabel } from '../extension-api.mjs';
import { selectRunBinaryBytes } from './build-request.mjs';
import { createExtensionSettings, initSettingsPanel } from './settings.mjs';
import { getVisualTheme } from './themes.mjs';
import { initSpacingControl, SPACING_OPTIONS, spacingForPath } from './editor-spacing.mjs';

// ── Boot ──────────────────────────────────────────────────────────────────────

window.addEventListener('DOMContentLoaded', async () => {
  const versionStatus = document.getElementById('status-version');
  if (versionStatus) versionStatus.textContent = getExtensionVersionLabel();

  const extensionSettings = createExtensionSettings();
  await extensionSettings.load();
  const applyVisualTheme = ({ visualTheme }) => {
    const theme = getVisualTheme(visualTheme);
    document.documentElement.dataset.visualTheme = theme.id;
    editorAPI.setTheme(theme.monacoTheme);
    terminalAPI.setTheme(theme.id);
  };
  const initialTheme = getVisualTheme(extensionSettings.get().visualTheme);
  document.documentElement.dataset.visualTheme = initialTheme.id;
  initSettingsPanel({ document, settings: extensionSettings });

  // 1. Monaco editor
  const editorContainer = document.getElementById('editor-container');
  editorAPI.createEditor(editorContainer, { theme: initialTheme.monacoTheme });

  // 2. Compiler web worker
  //    The worker starts loading the Clang WASM binary immediately.
  let worker = createCompilerWorker();
  let toolbarController = null;

  // 3. Terminal
  //    Pass callbacks so the terminal's `g++` command dispatches to the worker.
  const terminalContainer = document.getElementById('terminal-container');
  terminalAPI.createTerminal(terminalContainer, {
    visualTheme: initialTheme.id,
    onCompile: async (request) => {
      // Terminal builds: explicit `g++ a.cpp b.cpp` sources (or null for the
      // single editor buffer). Reuse the toolbar's overlay assembly so terminal
      // and toolbar builds share one project-state model.
      const payload = await assembleCompilePayload({
        sourcePaths: request.sourcePaths,
        std: request.std,
        flags: request.flags,
        outputName: request.outputName,
      });
      worker.postMessage({ type: 'compile', ...payload });
    },
    onRun: async (runRequest) => {
      const vfsFiles = await fsAPI.readAllWorkspaceFiles();
      const cachedBinaryBytes = toolbarController?.getLastRunBinaryBytes?.() || null;
      const binaryBytes = selectRunBinaryBytes(runRequest, vfsFiles, cachedBinaryBytes);
      if (runRequest.artifactPath) {
        if (!binaryBytes) {
          throw new Error(`Could not read binary: ${runRequest.artifactPath}`);
        }
      }
      worker.postMessage({ type: 'run', ...runRequest, vfsFiles, binaryBytes });
    },
    onStdinData: (message) => worker.postMessage(message),
    onStdinEOF: (message) => worker.postMessage(message),
    onStopRun: () => {
      terminalAPI.prepareCompilerRestart();
      worker.terminate();
      worker = createCompilerWorker();
      toolbarController?.setWorker(worker);
    },
    onRunStateChange: (isRunning) => {
      setStopButtonRunning(isRunning);
    },
    onRunPreparationStateChange: (isPreparing) => {
      toolbarController?.setRunPreparing(isPreparing);
    },
    onMkdir: async ({ path, parents }) => {
      const result = await fsAPI.createWorkspaceDirectory(path, { parents });
      if (result?.ok) {
        applyWorkspaceSnapshot(result.snapshot, [result.path]);
        await persistenceGate.persistState();
      }
      return result;
    },
    onTouch: async ({ path }) => {
      const result = await fsAPI.touchWorkspaceFile(path);
      if (result?.ok) {
        applyWorkspaceSnapshot(result.snapshot, [result.path]);
        await persistenceGate.persistState();
      }
      return result;
    },
    onRemove: async ({ paths, recursive }) => {
      const results = [];
      let snapshot = null;
      for (const path of paths) {
        const result = await fsAPI.deleteWorkspaceEntry(path, { recursive });
        results.push(result);
        if (result?.ok) snapshot = result.snapshot;
      }
      if (snapshot) {
        reconcileTerminalRm(
          snapshot,
          results.filter((result) => result?.ok).map((result) => result.path)
        );
        await persistenceGate.persistState();
      }
      return { results };
    },
    getSource: () => editorAPI.getValue(),
    readWorkspaceFile: (path) => fsAPI.readWorkspaceFile(path),
  });

  // 4. Toolbar (wires buttons + worker messages + keyboard shortcuts)
  const {
    restoreSession,
    persistSessionState,
    persistWorkspaceSession,
  } = createSessionPersistence({
    fsAPI,
    editorAPI,
    markDirty,
    getOpenTabPaths,
    getActiveTabPath,
    getOpenTabsSnapshot,
    getWorkspaceSnapshot,
    restoreWorkspace,
    confirmReload: promptReloadPreviousProject,
    startNewProject: resetToNewProject,
    setExplorerLoading: (loading) => toolbarController?.setExplorerLoading(loading),
    setExplorerScanProgress: (update) => toolbarController?.setExplorerScanProgress(update),
  });
  const persistenceGate = createPersistenceGate({
    persistSessionState,
    persistWorkspaceSession,
  });
  toolbarController = initToolbar(worker, editorAPI, terminalAPI, fsAPI, {
    persistState: () => persistenceGate.persistState(),
    persistWorkspace: () => persistenceGate.persistWorkspace(),
    scheduleState: () => persistenceGate.scheduleState(),
    getCompileOptions: () => ({ memoryDebugMode: extensionSettings.get().memoryDebugMode }),
    onActiveTabChange: (path) => {
      editorAPI.setIndentation(SPACING_OPTIONS[spacingForPath(path, extensionSettings.get())]);
      spacingControl?.refresh();
    },
  });
  const spacingControl = initSpacingControl({
    document,
    settings: extensionSettings,
    editorAPI,
    getActivePath: getActiveTabPath,
  });
  editorAPI.setIndentation(SPACING_OPTIONS[spacingForPath(null, extensionSettings.get())]);
  extensionSettings.subscribe(applyVisualTheme);
  resetToNewProject();

  // 5. Track unsaved changes
  editorAPI.onDidChangeContent(() => {
    markDirty(true);
    persistenceGate.scheduleState();
  });

  // 6. Cursor position → status bar
  editorAPI.onDidChangeCursorPosition((e) => {
    const pos = e.position;
    const el  = document.getElementById('status-cursor');
    if (el) el.textContent = `Ln ${pos.lineNumber}, Col ${pos.column}`;
  });

  // 7. Restore last session from chrome.storage if available
  await restoreSession();
  await persistenceGate.enable();

  // 8. Resize terminal when the window or terminal panel is resized
  const resizeObserver = new ResizeObserver(() => terminalAPI.fitTerminal());
  const terminalPanel  = document.getElementById('terminal-container');
  if (terminalPanel) resizeObserver.observe(terminalPanel);
  initPanelResizers();

  // 9. Session state is persisted proactively. Do not start asynchronous
  // storage work while the page is unloading.
  registerPageUnload(window, worker);

  editorAPI.focus();
});

function createCompilerWorker() {
  return new Worker(
    new URL('../workers/compiler.worker.js', import.meta.url),
    { type: 'classic' }
  );
}

function setStopButtonRunning(isRunning) {
  const button = document.getElementById('btn-stop-run');
  if (button) button.disabled = !isRunning;
}

function initPanelResizers() {
  initTerminalResizer();
  initSidebarResizer();
}

/**
 * Ask the user whether to reload the previous session's project or start fresh.
 *
 * Rendered as an in-page dialog so the user's button click counts as a user
 * gesture – this lets the subsequent FileSystem `requestPermission()` call show
 * the browser's read/write permission prompt for the saved folder.
 *
 * @returns {Promise<boolean>} true to reload the previous project, false to
 *   start a new project (default state).
 */
function promptReloadPreviousProject() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'session-reload-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'session-reload-dialog';

    const heading = document.createElement('h2');
    heading.textContent = 'Reload previous project?';

    const message = document.createElement('p');
    message.textContent =
      'A previous session was found. Reload it to reopen the folder and files ' +
      '(you may be asked to re-grant read/write access), or start a new project.';

    const actions = document.createElement('div');
    actions.className = 'session-reload-actions';

    const newButton = document.createElement('button');
    newButton.type = 'button';
    newButton.textContent = 'Start new project';

    const reloadButton = document.createElement('button');
    reloadButton.type = 'button';
    reloadButton.className = 'session-reload-primary';
    reloadButton.textContent = 'Reload previous project';

    let settled = false;
    const finish = (reload) => {
      if (settled) return;
      settled = true;
      overlay.remove();
      resolve(reload);
    };

    newButton.addEventListener('click', () => finish(false));
    reloadButton.addEventListener('click', () => finish(true));

    actions.appendChild(newButton);
    actions.appendChild(reloadButton);
    dialog.appendChild(heading);
    dialog.appendChild(message);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    reloadButton.focus();
  });
}

function initTerminalResizer() {
  const panel = document.getElementById('terminal-panel');
  const header = document.getElementById('terminal-panel-header');
  const workspace = document.getElementById('workspace');
  const tabBar = document.getElementById('tab-bar');
  const toggleButton = document.getElementById('btn-toggle-terminal');
  if (!panel || !header || !workspace || !tabBar || !toggleButton) return;

  const minTerminalHeight = 80;
  const minEditorHeight = 80;

  header.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;

    const startY = event.clientY;
    const startHeight = panel.getBoundingClientRect().height;
    const workspaceHeight = workspace.getBoundingClientRect().height;
    const maxHeight = Math.max(
      minTerminalHeight,
      workspaceHeight - tabBar.offsetHeight - minEditorHeight
    );

    panel.classList.remove('collapsed');
    toggleButton.textContent = '▾';

    const onMouseMove = (moveEvent) => {
      const nextHeight = clamp(startHeight - (moveEvent.clientY - startY), minTerminalHeight, maxHeight);
      panel.style.height = `${nextHeight}px`;
      terminalAPI.fitTerminal();
    };

    const onMouseUp = () => {
      document.body.classList.remove('is-resizing');
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    document.body.classList.add('is-resizing');
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp, { once: true });
    event.preventDefault();
  });
}

function initSidebarResizer() {
  const sidebar = document.getElementById('sidebar');
  const main = document.getElementById('main');
  if (!sidebar || !main) return;

  const edgeThreshold = 6;
  const minSidebarWidth = 120;
  const minWorkspaceWidth = 240;

  sidebar.addEventListener('mousemove', (event) => {
    sidebar.style.cursor = isNearRightEdge(event, sidebar, edgeThreshold) ? 'ew-resize' : '';
  });

  sidebar.addEventListener('mouseleave', () => {
    sidebar.style.cursor = '';
  });

  sidebar.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || !isNearRightEdge(event, sidebar, edgeThreshold)) return;

    const startX = event.clientX;
    const startWidth = sidebar.getBoundingClientRect().width;
    const maxWidth = Math.max(minSidebarWidth, main.getBoundingClientRect().width - minWorkspaceWidth);

    const onMouseMove = (moveEvent) => {
      const nextWidth = clamp(startWidth + (moveEvent.clientX - startX), minSidebarWidth, maxWidth);
      sidebar.style.width = `${nextWidth}px`;
    };

    const onMouseUp = () => {
      document.body.classList.remove('is-resizing-horizontal');
      sidebar.style.cursor = '';
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    document.body.classList.add('is-resizing-horizontal');
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp, { once: true });
    event.preventDefault();
  });
}

function isNearRightEdge(event, element, threshold) {
  const rect = element.getBoundingClientRect();
  return rect.right - event.clientX <= threshold;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

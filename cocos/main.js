/**
 * Cocos Creator 2.4.x Main-Process Extension Entry for `pts-spine-preview` (`cc24x` branch).
 *
 * Features (exclusive to Creator 2.4.x extension):
 *  - Hosts the Spine Previewer inside a dockable Cocos Creator panel via in-process Electron IPC
 *    (zero HTTP server required for previewing, live watching, or disk save!).
 *  - Cross-extension `pts-cc-mcp` Hub Integration:
 *      * If `pts-cc-mcp` IS installed: registers `spine_preview` + `spine_preview_code_mode`
 *        directly into `pts-cc-mcp`'s shared multi-project 2x Hub (default: standalone HTTP OFF
 *        to save RAM/CPU/ports), while providing a dev toggle to activate Standalone MCP separately.
 *      * If `pts-cc-mcp` is NOT installed: auto-activates Standalone HTTP MCP server directly
 *        with `projectId` scoped endpoints + `~/.spine-preview/instances.json` multi-project registry.
 *  - Cocos Creator 2.4.x AssetDB auto-refresh on save, optional Asset/Node selection sync,
 *    and hot-reload grace lifecycle (Node 12.18+ compatible).
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { createMcpModule, randomUuidV4, sanitizeProjectSlug } = require('../mcp-module');
const scanner = require('./workspace-scanner');

const PKG_NAME = 'pts-spine-preview';
const PTS_CC_MCP_PKG = 'pts-cc-mcp';
const STATE_KEY = '__PTS_SPINE_PREVIEW_CC24X_STATE__';
const UNLOAD_GRACE_MS = 2500;
const DEFAULT_STANDALONE_PORT = 4177;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.atlas': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.skel': 'application/octet-stream',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

function getProjectRootPath() {
  if (typeof Editor !== 'undefined') {
    if (Editor.Project && Editor.Project.path) return String(Editor.Project.path);
    if (Editor.projectPath) return String(Editor.projectPath);
    if (Editor.projectInfo && Editor.projectInfo.path) return String(Editor.projectInfo.path);
  }
  return path.resolve(__dirname, '..', '..', '..');
}

function detectProjectMeta(projectRoot) {
  const folderName = path.basename(projectRoot) || 'cocos-project';
  let projectName = folderName;
  let projectUuid = '';
  let engineVersion = '2.4.x';

  if (typeof Editor !== 'undefined') {
    if (Editor.Project && Editor.Project.name) projectName = String(Editor.Project.name);
    if (Editor.Project && Editor.Project.uuid) projectUuid = String(Editor.Project.uuid);
    if (Editor.versions) {
      const v = Editor.versions.CocosCreator || Editor.versions.editor || Editor.versions.cocos;
      if (v) engineVersion = String(v);
    }
  }

  try {
    const pjPath = path.join(projectRoot, 'project.json');
    if (fs.existsSync(pjPath)) {
      const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
      if (pj.name) projectName = String(pj.name);
      if (!projectUuid && pj.id) projectUuid = String(pj.id);
      if (engineVersion === '2.4.x' && pj.version) engineVersion = String(pj.version);
    }
  } catch (_) {}

  return { folderName, projectName, projectUuid, engineVersion };
}

function getSettingsPath(projectRoot) {
  return path.join(projectRoot, 'settings', 'pts-spine-preview.json');
}

function readSettings(projectRoot) {
  const defaults = {
    standaloneMode: 'auto', // 'auto' | 'on' | 'off'
    standalonePort: DEFAULT_STANDALONE_PORT,
    projectId: '',
    followEditorSelection: false
  };
  try {
    const fp = getSettingsPath(projectRoot);
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const mode = (parsed.standaloneMode === 'on' || parsed.standaloneMode === 'off' || parsed.standaloneMode === 'auto')
          ? parsed.standaloneMode
          : 'auto';
        const rawPort = Number(parsed.standalonePort);
        const port = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
          ? Math.floor(rawPort)
          : DEFAULT_STANDALONE_PORT;
        return {
          standaloneMode: mode,
          standalonePort: port,
          projectId: typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '',
          followEditorSelection: !!parsed.followEditorSelection
        };
      }
    }
  } catch (_) {}
  return defaults;
}

function saveSettings(projectRoot, settings) {
  try {
    const fp = getSettingsPath(projectRoot);
    const dir = path.dirname(fp);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) {
    logWarn('Failed saving settings:', err && err.message ? err.message : err);
  }
}

function logInfo() {
  const args = Array.prototype.slice.call(arguments);
  const msg = '[pts-spine-preview] ' + args.join(' ');
  if (typeof Editor !== 'undefined' && typeof Editor.log === 'function') Editor.log(msg);
  else console.log(msg);
}

function logWarn() {
  const args = Array.prototype.slice.call(arguments);
  const msg = '[pts-spine-preview] ' + args.join(' ');
  if (typeof Editor !== 'undefined' && typeof Editor.warn === 'function') Editor.warn(msg);
  else console.warn(msg);
}

function replyOk(event, data) {
  if (event && typeof event.reply === 'function') event.reply(null, data);
}

function replyErr(event, err) {
  const error = err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
  if (event && typeof event.reply === 'function') event.reply(error);
}

function isPtsCcMcpPresent(projectRoot) {
  try {
    if (typeof Editor !== 'undefined' && Editor.Package && typeof Editor.Package.packagePath === 'function') {
      if (Editor.Package.packagePath(PTS_CC_MCP_PKG)) return true;
    }
  } catch (_) {}
  try {
    if (fs.existsSync(path.join(projectRoot, 'packages', PTS_CC_MCP_PKG, 'package.json'))) return true;
  } catch (_) {}
  return false;
}

function buildHubToolDefinitions() {
  return [
    {
      name: 'spine_preview',
      description: [
        'In-editor Spine 2D Previewer, Dope Sheet, Dual Compare & Live Inspector inside Cocos Creator 2.4.x (`pts-spine-preview`).',
        'Actions: open_panel, get_host_status, list_workspace_spines, get_session_state, inspect_skeleton, inspect_animation, get_user_changes, apply_user_changes, control_viewer, quick_edit, capture_viewport.',
        'Call with action="open_panel" (optional loadSpine) to open the in-editor panel, or action="list_workspace_spines" / "inspect_skeleton" with path for disk-only inspection.'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'open_panel',
              'get_host_status',
              'list_workspace_spines',
              'get_session_state',
              'inspect_skeleton',
              'inspect_animation',
              'get_user_changes',
              'apply_user_changes',
              'control_viewer',
              'quick_edit',
              'capture_viewport'
            ],
            description: 'Spine Preview operation to execute.'
          },
          filter: { type: 'string', description: 'Optional substring filter for list_workspace_spines / inspect_*.' },
          clientId: { type: 'string', description: 'Optional target panel/window clientId or "#N" index.' },
          path: { type: 'string', description: 'Workspace relative Spine path or bundle name.' },
          source: { type: 'string', enum: ['disk', 'browser'], description: 'For inspect_skeleton/inspect_animation when path is set: "disk" (default) or "browser".' },
          animation: { type: 'string', description: 'Animation name.' },
          sections: {
            type: 'array',
            items: { type: 'string', enum: ['summary', 'bones', 'slots', 'skins', 'animations', 'events', 'constraints', 'drawOrder', 'livePose'] },
            description: 'Sections for inspect_skeleton.'
          },
          limit: { type: 'number', description: 'Max items per section.' },
          includeLivePose: { type: 'boolean' },
          includeKeys: { type: 'boolean' },
          allWindows: { type: 'boolean', description: 'For get_user_changes: inspect all connected panels/windows.' },
          includePatchedJson: { type: 'boolean' },
          includeAnimationJson: { type: 'boolean' },
          patchMode: { type: 'string', enum: ['overrides', 'bakePose'] },
          applyHiddenSlots: { type: 'boolean' },
          applyAnimEdits: { type: 'boolean' },
          syncOverridesToAnimations: { type: 'boolean' },
          targetPath: { type: 'string', description: 'Output workspace relative path for apply_user_changes.' },
          backup: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          loadSpine: { type: 'string', description: 'Workspace Spine path or name to load (open_panel / control_viewer).' },
          autoOpenPanel: { type: 'boolean', description: 'Auto-open the in-editor panel if closed before executing viewer actions (default true for control_viewer/open_panel).' },
          time: { type: 'number' },
          frame: { type: 'number' },
          playing: { type: 'boolean' },
          loop: { type: 'boolean' },
          timeScale: { type: 'number' },
          skins: { type: 'array', items: { type: 'string' } },
          selectNode: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['bone', 'slot', 'constraint'] },
              name: { type: 'string' }
            }
          },
          viewMode: { type: 'string', enum: ['animation', 'dual', 'atlas', 'bake'] },
          dualOptions: { type: 'object' },
          transformTool: { type: 'string', enum: ['select', 'translate', 'rotate', 'scale', 'shear', 'mesh'] },
          openDopeSheet: { type: 'boolean' },
          camera: { type: 'object' },
          debug: { type: 'object' },
          reload: { type: 'boolean' },
          resetAll: { type: 'boolean' },
          bones: { type: 'array', items: { type: 'object' } },
          slots: { type: 'array', items: { type: 'object' } },
          drawOrder: { type: 'object' },
          keyframes: { type: 'array', items: { type: 'object' } },
          target: { type: 'string', enum: ['auto', 'tool', 'disk', 'dual'] },
          savePath: { type: 'string' },
          useFocused: { type: 'boolean' }
        },
        required: ['action']
      }
    },
    {
      name: 'spine_preview_code_mode',
      description: [
        'Run an async JavaScript snippet inside Cocos Creator\'s `pts-spine-preview` sandbox with the injected `spine` API',
        '(`spine.identity`, `spine.projectId`, `spine.hostMode`, `spine.getIdentity()`, `spine.listInstances()`, `spine.listSpines()`,',
        '`spine.listWindows()`, `spine.getState()`, `spine.inspectSkeleton()`, `spine.inspectAnimation()`, `spine.getUserChanges()`,',
        '`spine.applyUserChanges()`, `spine.control()`, `spine.quickEdit()`, `spine.captureViewport()`, `spine.readJson()`, `spine.writeJson()`, `spine.readText()`).'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Async JavaScript body (can use `await` and `return value`).' },
          timeoutMs: { type: 'number', description: 'Execution timeout in ms (default 15000, max 30000).' }
        },
        required: ['code']
      }
    }
  ];
}

// =========================================================================
// Extension Runtime Controller (Singleton surviving Creator 2.4 hot-reload)
// =========================================================================

class SpinePreviewExtensionController {
  constructor() {
    this.projectRoot = getProjectRootPath();
    this.toolDir = path.resolve(__dirname, '..');
    this.projectMeta = detectProjectMeta(this.projectRoot);
    this.settings = readSettings(this.projectRoot);

    this.ptsCcMcpInstalled = false;
    this.ptsCcMcpConnected = false;
    this.ptsCcMcpStatus = null;
    this.ptsCcMcpRegisteredTools = [];
    this.ptsCcMcpError = null;

    this.standaloneServer = null;
    this.standaloneActivePort = null;
    this.standaloneError = null;

    this.panelClients = new Map(); // clientId -> { clientId, webContents, pendingReplies: Map }
    this.panelWaiters = [];
    this.pendingOpenItem = null;
    this.panelKeyboardFocused = false;
    this.keyboardGuardAttached = false;
    this.retryTimers = [];
    this.fallbackTimer = null;
    this.unloadTimer = null;
    this.disposed = false;

    const initialProjectId = sanitizeProjectSlug(
      this.settings.projectId || this.projectMeta.folderName,
      this.projectRoot
    );

    this.mcpModule = createMcpModule({
      workspaceRoot: this.projectRoot,
      scanWorkspaceSpines: () => scanner.scanWorkspaceSpines(this.projectRoot),
      getPort: () => this.standaloneActivePort || this.settings.standalonePort || DEFAULT_STANDALONE_PORT,
      isHttpActive: () => !!this.standaloneServer,
      projectId: initialProjectId,
      projectName: this.projectMeta.projectName,
      projectUuid: this.projectMeta.projectUuid,
      engineVersion: this.projectMeta.engineVersion,
      hostMode: 'cocos24x-initializing',
      packageName: PKG_NAME,
      onDiskWritten: (absPath) => this.refreshCocosAsset(absPath)
    });
  }

  computeHostMode() {
    const hub = !!this.ptsCcMcpConnected;
    const standalone = !!this.standaloneServer;
    if (hub && standalone) return 'cocos24x-pts-hub+standalone';
    if (hub) return 'cocos24x-pts-hub';
    if (standalone) return 'cocos24x-standalone';
    return 'cocos24x-offline';
  }

  syncIdentity() {
    const hubPid = this.ptsCcMcpStatus && this.ptsCcMcpStatus.projectId ? String(this.ptsCcMcpStatus.projectId) : '';
    const effectiveProjectId = sanitizeProjectSlug(
      this.settings.projectId || hubPid || this.projectMeta.folderName,
      this.projectRoot
    );
    return this.mcpModule.updateIdentity({
      projectId: effectiveProjectId,
      projectName: this.projectMeta.projectName,
      projectUuid: this.projectMeta.projectUuid,
      engineVersion: this.projectMeta.engineVersion,
      hostMode: this.computeHostMode()
    });
  }

  refreshCocosAsset(absPath) {
    try {
      if (typeof Editor === 'undefined' || !Editor.assetdb) return;
      const url = typeof Editor.assetdb.fspathToUrl === 'function'
        ? Editor.assetdb.fspathToUrl(absPath)
        : null;
      if (url && typeof Editor.assetdb.refresh === 'function') {
        Editor.assetdb.refresh(url, () => {});
      }
    } catch (_) {}
  }

  start() {
    this.disposed = false;
    this.clearTimers();
    this.attachKeyboardGuard();
    this.ptsCcMcpInstalled = isPtsCcMcpPresent(this.projectRoot);
    this.syncIdentity();

    if (this.settings.standaloneMode === 'on') {
      // Dev explicitly enabled Standalone MCP -> run it AND still register with pts-cc-mcp if present
      this.startStandaloneServer().catch((err) => {
        logWarn('Standalone MCP start failed:', err && err.message ? err.message : err);
      });
      if (this.ptsCcMcpInstalled) {
        this.attemptPtsCcMcpRegistrationWithRetries(false);
      }
      return;
    }

    if (this.settings.standaloneMode === 'off') {
      this.stopStandaloneServer();
      if (this.ptsCcMcpInstalled) {
        this.attemptPtsCcMcpRegistrationWithRetries(false);
      } else {
        this.broadcastHostStatus();
      }
      return;
    }

    // Default `standaloneMode === 'auto'`:
    //  - If pts-cc-mcp IS present -> register via pts-cc-mcp Hub (keep standalone HTTP OFF to save resources!)
    //  - If pts-cc-mcp is NOT present -> auto-activate standalone HTTP MCP immediately!
    if (this.ptsCcMcpInstalled) {
      logInfo('Detected `pts-cc-mcp` — connecting via shared 2x Hub (standalone MCP stays OFF to save resources).');
      this.attemptPtsCcMcpRegistrationWithRetries(true);
    } else {
      logInfo('`pts-cc-mcp` not detected — auto-activating standalone MCP server.');
      this.startStandaloneServer().catch((err) => {
        logWarn('Standalone MCP auto-start failed:', err && err.message ? err.message : err);
      });
    }
  }

  clearTimers() {
    for (let i = 0; i < this.retryTimers.length; i++) {
      clearTimeout(this.retryTimers[i]);
    }
    this.retryTimers = [];
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  attemptPtsCcMcpRegistrationWithRetries(allowFallbackToStandalone) {
    this.clearTimers();
    this.registerWithPtsCcMcp();

    // Retry briefly in case pts-cc-mcp loads right after pts-spine-preview
    const delays = [600, 1800, 3200];
    for (let i = 0; i < delays.length; i++) {
      const t = setTimeout(() => {
        if (!this.disposed && !this.ptsCcMcpConnected) {
          this.registerWithPtsCcMcp();
        }
      }, delays[i]);
      if (typeof t.unref === 'function') t.unref();
      this.retryTimers.push(t);
    }

    if (allowFallbackToStandalone) {
      this.fallbackTimer = setTimeout(() => {
        if (this.disposed || this.ptsCcMcpConnected || this.settings.standaloneMode !== 'auto') return;
        logWarn('`pts-cc-mcp` did not respond to external tool registration — auto-activating standalone MCP fallback.');
        this.ptsCcMcpError = 'pts-cc-mcp did not respond (may be disabled or outdated). Standalone MCP auto-activated as fallback.';
        this.startStandaloneServer().catch(() => {});
      }, 4500);
      if (typeof this.fallbackTimer.unref === 'function') this.fallbackTimer.unref();
    }
  }

  registerWithPtsCcMcp() {
    if (this.disposed) return Promise.resolve(false);
    this.ptsCcMcpInstalled = isPtsCcMcpPresent(this.projectRoot);
    if (typeof Editor === 'undefined' || !Editor.Ipc || typeof Editor.Ipc.sendToMain !== 'function') {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, 2500);

      try {
        const payload = {
          providerId: PKG_NAME,
          invokeChannel: `${PKG_NAME}:mcp-invoke`,
          category: 'spine_preview',
          timeoutMs: 60000,
          tools: buildHubToolDefinitions(),
          metadata: {
            packageName: PKG_NAME,
            version: '1.1.0',
            projectRoot: this.projectRoot
          }
        };
        Editor.Ipc.sendToMain(`${PTS_CC_MCP_PKG}:register-external-tools`, payload, (err, res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err || !res || !res.success) {
            this.ptsCcMcpError = err ? String(err.message || err) : 'Registration rejected';
            resolve(false);
            return;
          }
          this.ptsCcMcpInstalled = true;
          this.ptsCcMcpConnected = true;
          this.ptsCcMcpStatus = res.status || null;
          this.ptsCcMcpRegisteredTools = Array.isArray(res.registeredToolNames) ? res.registeredToolNames : ['spine_preview', 'spine_preview_code_mode'];
          this.ptsCcMcpError = null;
          this.clearTimers();

          // In `auto` mode, shut down any temporary fallback standalone HTTP server to save resources!
          if (this.settings.standaloneMode === 'auto' && this.standaloneServer) {
            this.stopStandaloneServer();
          }

          const id = this.syncIdentity();
          logInfo(
            `Registered with pts-cc-mcp Hub (projectId="${id.projectId}", tools=${this.ptsCcMcpRegisteredTools.join(', ')})`
          );
          this.broadcastHostStatus();
          resolve(true);
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.ptsCcMcpError = String(err && err.message ? err.message : err);
          resolve(false);
        }
      }
    });
  }

  unregisterFromPtsCcMcp() {
    if (!this.ptsCcMcpConnected) return;
    this.ptsCcMcpConnected = false;
    try {
      if (typeof Editor !== 'undefined' && Editor.Ipc && typeof Editor.Ipc.sendToMain === 'function') {
        Editor.Ipc.sendToMain(`${PTS_CC_MCP_PKG}:unregister-external-tools`, { providerId: PKG_NAME });
      }
    } catch (_) {}
  }

  onPtsCcMcpReady(payload) {
    this.ptsCcMcpInstalled = true;
    if (payload && payload.status) {
      this.ptsCcMcpStatus = payload.status;
    }
    this.registerWithPtsCcMcp();
  }

  onPtsCcMcpStatusChanged(status) {
    this.ptsCcMcpStatus = status || null;
    this.syncIdentity();
    this.broadcastHostStatus();
  }

  onPtsCcMcpUnloaded() {
    this.clearTimers();
    this.ptsCcMcpConnected = false;
    this.ptsCcMcpStatus = null;
    this.ptsCcMcpRegisteredTools = [];
    this.syncIdentity();
    if (this.settings.standaloneMode === 'auto' && !this.standaloneServer) {
      logInfo('`pts-cc-mcp` unloaded — auto-activating standalone MCP server.');
      this.startStandaloneServer().catch(() => {});
    } else {
      this.broadcastHostStatus();
    }
  }

  // =========================================================================
  // Optional Standalone HTTP MCP Server (OFF by default when pts-cc-mcp present)
  // =========================================================================

  startStandaloneServer(preferredPort, retriesLeft) {
    if (this.standaloneServer) {
      return Promise.resolve({ port: this.standaloneActivePort, identity: this.syncIdentity() });
    }
    const startPort = preferredPort || this.settings.standalonePort || DEFAULT_STANDALONE_PORT;
    const retries = typeof retriesLeft === 'number' ? retriesLeft : 10;

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleStandaloneHttp(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
          }
        });
      });

      server.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && retries > 0) {
          this.startStandaloneServer(startPort + 1, retries - 1).then(resolve, reject);
          return;
        }
        this.standaloneError = err ? String(err.message || err) : 'Server error';
        this.broadcastHostStatus();
        reject(err);
      });

      server.listen(startPort, '127.0.0.1', () => {
        const addr = server.address();
        this.standaloneServer = server;
        this.standaloneActivePort = typeof addr === 'object' && addr ? addr.port : startPort;
        this.standaloneError = null;
        this.syncIdentity();
        const identity = this.mcpModule.registerInstance();
        logInfo(
          `Standalone MCP active -> http://127.0.0.1:${this.standaloneActivePort}/mcp/${encodeURIComponent(identity.projectId)} (projectId="${identity.projectId}")`
        );
        this.broadcastHostStatus();
        resolve({ port: this.standaloneActivePort, identity });
      });
    });
  }

  stopStandaloneServer() {
    if (!this.standaloneServer) {
      this.syncIdentity();
      this.broadcastHostStatus();
      return;
    }
    const srv = this.standaloneServer;
    this.standaloneServer = null;
    this.standaloneActivePort = null;
    this.mcpModule.unregisterInstance();
    try {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close();
    } catch (_) {}
    this.syncIdentity();
    logInfo('Standalone MCP server stopped.');
    this.broadcastHostStatus();
  }

  async handleStandaloneHttp(req, res) {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    const handled = await this.mcpModule.handleHttpRequest(req, res, parsedUrl);
    if (handled) return;

    if (pathname === '/api/workspace-spines') {
      const items = scanner.scanWorkspaceSpines(this.projectRoot);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ root: this.projectRoot, count: items.length, items }));
      return;
    }

    if (pathname === '/workspace-file') {
      try {
        const rel = parsedUrl.searchParams.get('path') || '';
        const resolved = scanner.resolveSafeWorkspaceFile(this.projectRoot, rel);
        const data = fs.readFileSync(resolved);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(data);
      } catch (err) {
        res.writeHead(err && String(err.message).includes('Forbidden') ? 403 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err ? err.message : 'Not found');
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      error: 'Not found',
      hint: 'Use /mcp, /mcp/<projectId>, /sse, /api/code-mode, or /api/mcp/info'
    }));
  }

  async setStandaloneConfig(opts) {
    const o = opts || {};
    let needRestartStandalone = false;

    if (o.standaloneMode === 'auto' || o.standaloneMode === 'on' || o.standaloneMode === 'off') {
      this.settings.standaloneMode = o.standaloneMode;
    } else if (typeof o.enabled === 'boolean') {
      this.settings.standaloneMode = o.enabled ? 'on' : 'off';
    }

    if (o.standalonePort !== undefined || o.port !== undefined) {
      const p = Number(o.standalonePort !== undefined ? o.standalonePort : o.port);
      if (Number.isFinite(p) && p >= 1024 && p <= 65535 && Math.floor(p) !== this.settings.standalonePort) {
        this.settings.standalonePort = Math.floor(p);
        needRestartStandalone = true;
      }
    }

    if (typeof o.projectId === 'string') {
      this.settings.projectId = o.projectId.trim();
    }

    saveSettings(this.projectRoot, this.settings);
    this.syncIdentity();

    const wantStandalone =
      this.settings.standaloneMode === 'on' ||
      (this.settings.standaloneMode === 'auto' && !this.ptsCcMcpConnected);

    if (wantStandalone) {
      if (this.standaloneServer && needRestartStandalone) {
        this.stopStandaloneServer();
      }
      if (!this.standaloneServer) {
        await this.startStandaloneServer(this.settings.standalonePort, 10);
      }
    } else if (this.standaloneServer) {
      this.stopStandaloneServer();
    }

    this.broadcastHostStatus();
    return this.getHostStatus();
  }

  async toggleStandaloneMcp() {
    const nextEnabled = !this.standaloneServer;
    return await this.setStandaloneConfig({ enabled: nextEnabled });
  }

  setFollowSelection(enabled) {
    this.settings.followEditorSelection = !!enabled;
    saveSettings(this.projectRoot, this.settings);
    this.broadcastHostStatus();
    return this.getHostStatus();
  }

  // =========================================================================
  // Hub External Tool Invocation Handler (`pts-spine-preview:mcp-invoke`)
  // =========================================================================

  async handleExternalMcpInvoke(toolName, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? Object.assign({}, rawArgs) : {};

    if (toolName === 'spine_preview_code_mode') {
      const res = await this.mcpModule.executeTool('code_mode', {
        code: args.code,
        timeoutMs: args.timeoutMs
      });
      return res;
    }

    if (toolName === 'spine_preview') {
      const action = String(args.action || '').trim();
      if (!action) {
        return { success: false, error: 'Missing required parameter `action` for spine_preview.' };
      }
      if (action === 'get_host_status') {
        return { success: true, data: this.getHostStatus() };
      }
      if (action === 'open_panel') {
        return await this.opOpenPanel(args.loadSpine);
      }

      // Auto-open in-editor panel for viewer actions if requested & no panel connected yet
      const needsPanel = action === 'control_viewer' || action === 'capture_viewport' || action === 'quick_edit';
      if (needsPanel && this.panelClients.size === 0 && args.autoOpenPanel !== false) {
        await this.openPanelAndWait(4500);
      }

      const forwardArgs = Object.assign({}, args);
      delete forwardArgs.action;
      delete forwardArgs.autoOpenPanel;
      return await this.mcpModule.executeTool(action, forwardArgs);
    }

    // Also allow direct unprefixed tool names if ever invoked internally
    return await this.mcpModule.executeTool(toolName, args);
  }

  openPanel() {
    try {
      if (typeof Editor !== 'undefined' && Editor.Panel && typeof Editor.Panel.open === 'function') {
        Editor.Panel.open(PKG_NAME);
        return true;
      }
    } catch (err) {
      logWarn('Editor.Panel.open failed:', err && err.message ? err.message : err);
    }
    return false;
  }

  openPanelAndWait(timeoutMs) {
    if (this.panelClients.size > 0) return Promise.resolve(true);
    this.openPanel();
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(this.panelClients.size > 0);
      }, timeoutMs || 4500);
      this.panelWaiters.push(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async opOpenPanel(loadSpine) {
    const opened = this.openPanel();
    const ready = await this.openPanelAndWait(4500);
    let loaded = null;
    if (ready && loadSpine) {
      const ctrl = await this.mcpModule.executeTool('control_viewer', { loadSpine, useFocused: true });
      loaded = ctrl.success ? ctrl.data : { error: ctrl.error };
    }
    return {
      success: opened || ready,
      data: {
        panelOpened: opened,
        panelConnected: ready,
        identity: this.syncIdentity(),
        loaded
      }
    };
  }

  // =========================================================================
  // Panel IPC Bridge (In-Process Main <-> Panel)
  // =========================================================================

  registerPanelClient(event, payload) {
    const requestedId = (payload && payload.clientId) || 'cocos-panel';
    const sender = event && event.sender ? event.sender : null;
    const pendingCommands = new Map();

    const reg = this.mcpModule.registerInProcessClient(requestedId, {
      sendCommand: (action, cmdPayload) => {
        return new Promise((resolve, reject) => {
          const entry = this.panelClients.get(reg.clientId);
          const wc = entry && entry.webContents && !entry.webContents.isDestroyed() ? entry.webContents : null;
          const requestId = randomUuidV4();
          const timer = setTimeout(() => {
            pendingCommands.delete(requestId);
            reject(new Error(`Panel command '${action}' timed out.`));
          }, 15000);
          pendingCommands.set(requestId, { resolve, reject, timer });

          const frame = { requestId, clientId: reg.clientId, action, payload: cmdPayload || {} };
          if (wc) {
            wc.send(`${PKG_NAME}:panel-command`, frame);
          } else if (typeof Editor !== 'undefined' && Editor.Ipc && typeof Editor.Ipc.sendToPanel === 'function') {
            Editor.Ipc.sendToPanel(PKG_NAME, `${PKG_NAME}:panel-command`, frame);
          } else {
            clearTimeout(timer);
            pendingCommands.delete(requestId);
            reject(new Error('No live panel webContents available.'));
          }
        });
      },
      onEvent: (eventName, evPayload) => {
        this.sendToPanelClient(reg.clientId, `${PKG_NAME}:panel-event`, { eventName, data: evPayload });
      }
    });

    this.panelClients.set(reg.clientId, {
      clientId: reg.clientId,
      webContents: sender,
      pendingCommands
    });

    if (sender && typeof sender.once === 'function') {
      sender.once('destroyed', () => {
        this.unregisterPanelClient(reg.clientId);
      });
    }

    // Wake any waiters from `open_panel`
    const waiters = this.panelWaiters.splice(0, this.panelWaiters.length);
    for (let i = 0; i < waiters.length; i++) {
      try { waiters[i](); } catch (_) {}
    }

    // Flush queued Spine item if triggered before panel opened
    if (this.pendingOpenItem) {
      const queued = this.pendingOpenItem;
      this.pendingOpenItem = null;
      setTimeout(() => {
        this.sendToPanelClient(reg.clientId, `${PKG_NAME}:open-spine-item`, queued);
      }, 250);
    }

    return {
      clientId: reg.clientId,
      windowIndex: reg.windowIndex,
      identity: reg.identity,
      browserClients: reg.browserClients,
      mcpSessions: this.mcpModule.getStats().mcpSessions,
      hostStatus: this.getHostStatus()
    };
  }

  unregisterPanelClient(clientId) {
    const entry = this.panelClients.get(clientId);
    if (!entry) return;
    this.panelClients.delete(clientId);
    for (const [, p] of entry.pendingCommands.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('Spine Preview panel closed.'));
    }
    entry.pendingCommands.clear();
    this.mcpModule.unregisterInProcessClient(clientId);
  }

  handlePanelReply(payload) {
    if (!payload || !payload.requestId) return;
    for (const entry of this.panelClients.values()) {
      const pending = entry.pendingCommands.get(payload.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        entry.pendingCommands.delete(payload.requestId);
        if (payload.ok) pending.resolve(payload.result);
        else pending.reject(new Error(payload.error || 'Panel command failed'));
        return;
      }
    }
  }

  sendToPanelClient(clientId, channel, data) {
    const entry = this.panelClients.get(clientId);
    if (entry && entry.webContents && !entry.webContents.isDestroyed()) {
      try {
        entry.webContents.send(channel, data);
        return;
      } catch (_) {}
    }
    try {
      if (typeof Editor !== 'undefined' && Editor.Ipc && typeof Editor.Ipc.sendToWins === 'function') {
        Editor.Ipc.sendToWins(channel, data);
      }
    } catch (_) {}
  }

  broadcastToPanels(channel, data) {
    let sent = false;
    for (const entry of this.panelClients.values()) {
      if (entry.webContents && !entry.webContents.isDestroyed()) {
        try {
          entry.webContents.send(channel, data);
          sent = true;
        } catch (_) {}
      }
    }
    if (!sent && typeof Editor !== 'undefined' && Editor.Ipc && typeof Editor.Ipc.sendToWins === 'function') {
      try { Editor.Ipc.sendToWins(channel, data); } catch (_) {}
    }
  }

  broadcastHostStatus() {
    this.broadcastToPanels(`${PKG_NAME}:panel-event`, {
      eventName: 'host-status',
      data: this.getHostStatus()
    });
  }

  getHostStatus() {
    const identity = this.syncIdentity();
    const standalonePort = this.standaloneActivePort;
    const standaloneBase = this.standaloneServer && standalonePort
      ? `http://127.0.0.1:${standalonePort}`
      : null;
    return {
      packageName: PKG_NAME,
      projectRoot: this.projectRoot,
      identity,
      settings: Object.assign({}, this.settings),
      ptsCcMcp: {
        installed: this.ptsCcMcpInstalled,
        connected: this.ptsCcMcpConnected,
        registeredTools: this.ptsCcMcpRegisteredTools.slice(),
        hubStatus: this.ptsCcMcpStatus,
        baseUrl: this.ptsCcMcpStatus && this.ptsCcMcpStatus.baseUrl ? this.ptsCcMcpStatus.baseUrl : null,
        scopedUrl: this.ptsCcMcpStatus && this.ptsCcMcpStatus.scopedUrl ? this.ptsCcMcpStatus.scopedUrl : null,
        projectId: this.ptsCcMcpStatus && this.ptsCcMcpStatus.projectId ? this.ptsCcMcpStatus.projectId : null,
        error: this.ptsCcMcpError
      },
      standalone: {
        active: !!this.standaloneServer,
        mode: this.settings.standaloneMode,
        port: standalonePort || this.settings.standalonePort,
        mcpUrl: standaloneBase ? `${standaloneBase}/mcp` : null,
        scopedMcpUrl: standaloneBase ? `${standaloneBase}/mcp/${encodeURIComponent(identity.projectId)}` : null,
        sseUrl: standaloneBase ? `${standaloneBase}/sse` : null,
        codeModeUrl: standaloneBase ? `${standaloneBase}/api/code-mode` : null,
        error: this.standaloneError
      },
      otherInstances: this.mcpModule.listLiveInstances().filter((it) => it.instanceId !== identity.instanceId)
    };
  }

  getCombinedMcpInfo() {
    const info = this.mcpModule.getMcpInfo();
    info.cocosHost = this.getHostStatus();
    return info;
  }

  // =========================================================================
  // Cocos Asset Selection & Drag-and-Drop Resolution
  // =========================================================================

  resolveAssetUuidsToSpineItem(uuids) {
    if (!Array.isArray(uuids) || uuids.length === 0) return null;
    if (typeof Editor === 'undefined' || !Editor.assetdb) return null;
    for (let i = 0; i < uuids.length; i++) {
      const uuid = uuids[i];
      if (!uuid) continue;
      let fspath = null;
      try {
        if (typeof Editor.assetdb.uuidToFspath === 'function') {
          fspath = Editor.assetdb.uuidToFspath(uuid);
        } else if (typeof Editor.assetdb.assetInfoByUuid === 'function') {
          const info = Editor.assetdb.assetInfoByUuid(uuid);
          fspath = info && info.path ? info.path : null;
        }
      } catch (_) {}
      if (fspath) {
        const bundle = scanner.findSpineBundleForFilePath(this.projectRoot, fspath);
        if (bundle) return bundle;
      }
    }
    return null;
  }

  handleSelectionSelected(type, uuids) {
    if (!this.settings.followEditorSelection || this.panelClients.size === 0) return;
    if (!Array.isArray(uuids) || uuids.length === 0) return;

    if (type === 'asset') {
      const item = this.resolveAssetUuidsToSpineItem(uuids);
      if (item) {
        this.broadcastToPanels(`${PKG_NAME}:open-spine-item`, item);
      }
      return;
    }

    if (type === 'node' && typeof Editor !== 'undefined' && Editor.Scene && typeof Editor.Scene.callSceneScript === 'function') {
      try {
        Editor.Scene.callSceneScript(PKG_NAME, 'query-node-spine', uuids[0], (err, info) => {
          if (err || !info || !info.assetUuid) return;
          const item = this.resolveAssetUuidsToSpineItem([info.assetUuid]);
          if (item) {
            this.broadcastToPanels(`${PKG_NAME}:open-spine-item`, Object.assign({}, item, {
              _requestedAnimation: info.animation || null,
              _requestedSkin: info.skin || null
            }));
          }
        });
      } catch (_) {}
    }
  }

  // =========================================================================
  // Creator 2.4.x Keyboard Accelerator Guard (prevents hijacking shortcuts)
  // =========================================================================

  attachKeyboardGuard() {
    if (this.keyboardGuardAttached) return;
    try {
      const electron = require('electron');
      if (!electron || !electron.BrowserWindow || !electron.app) return;
      this.keyboardGuardAttached = true;

      const hookWin = (win) => {
        if (!win || !win.webContents || win.__ptsSpineKeyHooked) return;
        win.__ptsSpineKeyHooked = true;
        win.webContents.on('before-input-event', (event, input) => {
          if (!this.panelKeyboardFocused || this.panelClients.size === 0) return;
          if (!input || input.type !== 'keyDown') return;
          const key = String(input.key || '').toLowerCase();
          const ctrl = !!(input.control || input.meta);
          // Let our iframe handle Ctrl+Z, Ctrl+Y, Ctrl+S, Space, Delete, Escape without Creator's menu stealing them
          if (
            (ctrl && (key === 'z' || key === 'y' || key === 's')) ||
            key === 'delete' || key === 'backspace' || key === 'escape' || key === ' '
          ) {
            if (!ctrl && (key === 'backspace' || key === 'delete' || key === ' ')) {
              return; // Normal typing / DOM handlers receive these; only guard menu accelerators below
            }
            if (ctrl && (key === 'z' || key === 'y' || key === 's')) {
              event.preventDefault();
              this.broadcastToPanels(`${PKG_NAME}:forwarded-shortcut`, {
                key,
                ctrl: !!input.control,
                meta: !!input.meta,
                shift: !!input.shift,
                alt: !!input.alt
              });
            }
          }
        });
      };

      const wins = electron.BrowserWindow.getAllWindows();
      for (let i = 0; i < wins.length; i++) hookWin(wins[i]);
      electron.app.on('browser-window-created', (_e, win) => hookWin(win));
    } catch (_) {}
  }

  dispose() {
    this.disposed = true;
    this.clearTimers();
    this.unregisterFromPtsCcMcp();
    this.stopStandaloneServer();
    for (const cid of Array.from(this.panelClients.keys())) {
      this.unregisterPanelClient(cid);
    }
    this.mcpModule.close();
  }
}

// =========================================================================
// Singleton Lifecycle & Creator 2.4.x `messages` Export
// =========================================================================

function getOrCreateController() {
  if (!global[STATE_KEY]) {
    global[STATE_KEY] = new SpinePreviewExtensionController();
    try {
      const electron = require('electron');
      if (electron && electron.app && typeof electron.app.once === 'function') {
        electron.app.once('before-quit', () => {
          if (global[STATE_KEY]) {
            global[STATE_KEY].dispose();
            delete global[STATE_KEY];
          }
        });
      }
    } catch (_) {}
  }
  return global[STATE_KEY];
}

function load() {
  const ctrl = getOrCreateController();
  if (ctrl.unloadTimer) {
    clearTimeout(ctrl.unloadTimer);
    ctrl.unloadTimer = null;
    logInfo('Hot-reload detected — preserved active Spine Preview runtime.');
    ctrl.broadcastHostStatus();
    return;
  }
  ctrl.start();
}

function unload() {
  const ctrl = global[STATE_KEY];
  if (!ctrl) return;
  if (ctrl.unloadTimer) clearTimeout(ctrl.unloadTimer);
  // Grace period avoids tearing down servers/registrations during Creator 2.4's rapid unload->load reload cycle
  ctrl.unloadTimer = setTimeout(() => {
    ctrl.unloadTimer = null;
    if (global[STATE_KEY] === ctrl) {
      ctrl.dispose();
      delete global[STATE_KEY];
    }
  }, UNLOAD_GRACE_MS);
  if (typeof ctrl.unloadTimer.unref === 'function') ctrl.unloadTimer.unref();
}

const messages = {
  'open-panel'(event, opts) {
    const ctrl = getOrCreateController();
    if (opts && opts.loadSpine) {
      const found = scanner.scanWorkspaceSpines(ctrl.projectRoot).find(
        (it) => it.relPath === opts.loadSpine || it.name === opts.loadSpine
      );
      if (found) ctrl.pendingOpenItem = found;
    }
    ctrl.openPanel();
    replyOk(event, { opened: true });
  },

  'toggle-standalone-mcp'(event) {
    const ctrl = getOrCreateController();
    ctrl.toggleStandaloneMcp()
      .then((status) => replyOk(event, status))
      .catch((err) => replyErr(event, err));
  },

  'set-standalone-mcp'(event, opts) {
    const ctrl = getOrCreateController();
    ctrl.setStandaloneConfig(opts)
      .then((status) => replyOk(event, status))
      .catch((err) => replyErr(event, err));
  },

  'set-follow-selection'(event, enabled) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.setFollowSelection(enabled));
  },

  'get-host-status'(event) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.getHostStatus());
  },

  'get-mcp-info'(event) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.getCombinedMcpInfo());
  },

  'list-workspace-spines'(event) {
    const ctrl = getOrCreateController();
    const items = scanner.scanWorkspaceSpines(ctrl.projectRoot);
    replyOk(event, { root: ctrl.projectRoot, count: items.length, items });
  },

  'panel-connect'(event, payload) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.registerPanelClient(event, payload));
  },

  'panel-disconnect'(event, payload) {
    const ctrl = getOrCreateController();
    if (payload && payload.clientId) ctrl.unregisterPanelClient(payload.clientId);
    replyOk(event, { ok: true });
  },

  'panel-state'(event, body) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.mcpModule.updateInProcessClientState(body && body.clientId, body || {}));
  },

  'panel-focus'(event, body) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.mcpModule.updateInProcessClientFocus(body && body.clientId, body || {}));
  },

  'panel-keyboard-focus'(event, focused) {
    const ctrl = getOrCreateController();
    ctrl.panelKeyboardFocused = !!focused;
    replyOk(event, { ok: true });
  },

  'panel-save-to-disk'(event, body) {
    const ctrl = getOrCreateController();
    try {
      replyOk(event, ctrl.mcpModule.saveToDisk(body));
    } catch (err) {
      replyErr(event, err);
    }
  },

  'panel-reply'(event, payload) {
    const ctrl = getOrCreateController();
    ctrl.handlePanelReply(payload);
    replyOk(event, { ok: true });
  },

  'resolve-asset-uuids'(event, uuids) {
    const ctrl = getOrCreateController();
    replyOk(event, ctrl.resolveAssetUuidsToSpineItem(uuids));
  },

  // External Tool Provider invocation from `pts-cc-mcp`
  'mcp-invoke'(event, toolName, args) {
    const ctrl = getOrCreateController();
    ctrl.handleExternalMcpInvoke(toolName, args)
      .then((res) => replyOk(event, res))
      .catch((err) => replyErr(event, err));
  },

  // Listen to `pts-cc-mcp` lifecycle broadcasts
  'pts-cc-mcp:ready'(_event, payload) {
    const ctrl = getOrCreateController();
    ctrl.onPtsCcMcpReady(payload);
  },

  'pts-cc-mcp:status-changed'(_event, status) {
    const ctrl = getOrCreateController();
    ctrl.onPtsCcMcpStatusChanged(status);
  },

  'pts-cc-mcp:unloaded'() {
    const ctrl = getOrCreateController();
    ctrl.onPtsCcMcpUnloaded();
  },

  // Cocos Creator 2.4.x Editor broadcasts
  'selection:selected'(_event, type, uuids) {
    const ctrl = getOrCreateController();
    ctrl.handleSelectionSelected(type, uuids);
  },

  'asset-db:assets-created'() {
    const ctrl = getOrCreateController();
    ctrl.broadcastToPanels(`${PKG_NAME}:workspace-changed`, { reason: 'created' });
  },

  'asset-db:assets-moved'() {
    const ctrl = getOrCreateController();
    ctrl.broadcastToPanels(`${PKG_NAME}:workspace-changed`, { reason: 'moved' });
  },

  'asset-db:assets-deleted'() {
    const ctrl = getOrCreateController();
    ctrl.broadcastToPanels(`${PKG_NAME}:workspace-changed`, { reason: 'deleted' });
  }
};

module.exports = {
  load,
  unload,
  messages,
  SpinePreviewExtensionController,
  buildHubToolDefinitions
};

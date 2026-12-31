/**
 * SpinePreviewMcpModule — Built-in Zero-Dependency MCP Server (Streamable HTTP + Legacy SSE),
 * Sandboxed Code-Mode Engine, Live Browser Bridge (SSE + HTTP), and Windows-Safe File Watcher.
 *
 * Mounted directly inside tools/spine-preview/server.js so hosting server.js alone provides:
 *   - Web UI (http://127.0.0.1:<port>/)
 *   - Streamable HTTP MCP (http://127.0.0.1:<port>/mcp)
 *   - Legacy SSE MCP (http://127.0.0.1:<port>/sse + /messages)
 *   - Direct Code-Mode HTTP endpoint (POST /api/code-mode)
 *   - Live Browser <-> Server Bridge (/api/bridge/*)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const SERVER_INFO = {
  name: 'spine-preview-mcp',
  version: '1.0.0'
};

const CODE_MODE_API_DOC = [
  '// Available global `spine` object inside code_mode (all methods return Promises unless noted):',
  'await spine.listSpines(filter?)                    // -> workspace Spine bundles',
  'await spine.listWindows()                          // -> all connected browser windows (#1, #2, ...) with clientId, path, animation, edits',
  'await spine.getState(opts?)                        // { clientId?, path?, animation? } -> live session state + all connected windows',
  'await spine.inspectSkeleton(opts?)                 // { clientId?, path?, source?, sections?: [...], filter?, limit?, includeLivePose? }',
  'await spine.inspectAnimation(animation, opts?)     // { clientId?, path?, source?, filter?, includeKeys?: true }',
  'await spine.getUserChanges(opts?)                  // { clientId?, path?, animation?, allWindows?, includePatchedJson?, includeAnimationJson?, patchMode?, applyHiddenSlots? }',
  'await spine.applyUserChanges(opts?)                // { clientId?, path?, targetPath?, animation?, patchMode?, applyHiddenSlots?, applyAnimEdits?, backup?: true, dryRun? }',
  'await spine.control(opts)                          // { clientId?, path?, loadSpine?, animation?, time?, frame?, playing?, loop?, timeScale?, skins?, selectNode?, viewMode?: "animation"|"dual"|"atlas"|"bake", dualOptions?, transformTool?, openDopeSheet?, camera?, debug?, reload? }',
  'await spine.quickEdit(opts)                        // { clientId?, path?, animation?, bones?: [...], slots?: [...], drawOrder?: {...}, keyframes?: [...], resetAll? }',
  'await spine.captureViewport(opts?)                 // { clientId?, path?, target?: "auto"|"tool"|"disk"|"dual", animation?, time?, frame?, skins?, debug?, savePath?, returnBase64? }',
  'spine.readJson(relPath)                            // sync read JSON inside workspace',
  'spine.writeJson(relPath, data, { backup?: true })  // sync atomic write JSON inside workspace (auto-triggers live reload / Dual Mode)',
  'spine.readText(relPath)                            // sync read UTF-8 text inside workspace',
  'spine.workspaceRoot                                // absolute workspace root path'
].join('\n');

const SERVER_INSTRUCTIONS = [
  'You are connected to the live Spine Preview editor & tracker (server.js).',
  'Core workflows:',
  '1. Track Spine assets: use list_workspace_spines, get_session_state (also lists ALL connected browser windows!), inspect_skeleton, inspect_animation, or capture_viewport.',
  '2. Multi-Window Support (10+ open tabs/windows): Every browser window has a distinct `clientId` and short `#N` window tag. Always inspect `windows[]` from `get_session_state` when multiple windows are open, then pass `clientId` (or `path` + `animation` when multiple tabs edit different animations of the same file) to target the exact window unambiguously. Use `get_user_changes({ allWindows: true })` to inspect edits across all windows in one call.',
  '3. Dual Compare Mode (Disk vs Editing Tool): When you edit disk files with YOUR OWN tools while a user has unsaved edits in the browser, Spine Preview automatically spawns Dual Screen Mode showing the fresh Disk version alongside the user\'s Editing Tool version. You can also switch any window to Dual Mode via `control_viewer({ viewMode: "dual" })` and screenshot both screens via `capture_viewport({ target: "dual" })`.',
  '4. See what the user modified in the visual editor: call get_user_changes to retrieve exact bone/slot/mesh/drawOrder/animation diffs (and optionally patchedSkeletonJson), then either apply them with your own method or call apply_user_changes.',
  '5. For multi-step inspection, filtering, or batch operations across windows in ONE call, use code_mode with the injected async `spine` API.'
].join('\n');

function isInsideDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readJsonBody(req, maxBytes) {
  const limit = maxBytes || 32 * 1024 * 1024; // 32 MB for patched Spine JSON / screenshots
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > limit) {
        aborted = true;
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON body: ' + err.message));
      }
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function setCorsHeaders(res, extra) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, MCP-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
  if (extra) {
    for (const k of Object.keys(extra)) {
      res.setHeader(k, extra[k]);
    }
  }
}

function sendJson(res, status, obj, extraHeaders) {
  setCorsHeaders(res, extraHeaders);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(obj));
}

function safeStatSig(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    return `${st.mtimeMs}:${st.size}`;
  } catch (_) {
    return null;
  }
}

function atomicWriteTextWithBackup(absPath, text, createBackup) {
  const dir = path.dirname(absPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  let backupPath = null;
  if (createBackup !== false && fs.existsSync(absPath)) {
    backupPath = absPath + '.bak';
    fs.copyFileSync(absPath, backupPath);
  }
  const tmpPath = absPath + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmpPath, text, 'utf8');
  fs.renameSync(tmpPath, absPath);
  return { absPath, backupPath, bytes: Buffer.byteLength(text, 'utf8') };
}

function createMcpModule(config) {
  const WORKSPACE_ROOT = config.workspaceRoot;
  const scanWorkspaceSpines = config.scanWorkspaceSpines;
  const getPort = config.getPort || (() => 4177);

  // =========================================================================
  // Browser Live Bridge State (Multi-Window Aware)
  // =========================================================================

  /** @type {Map<string, { clientId: string, windowIndex: number, res: any, connectedAt: number, lastSeen: number, focused: boolean, lastActiveAt: number, state: any, watchedFiles: string[], changesSummary: any, changeSeq: number }>} */
  const browserClients = new Map();
  let activeClientId = null;
  let nextWindowIndex = 1;
  const knownWindowIndices = new Map(); // clientId -> stable windowIndex across brief reconnects

  /** @type {Map<string, { resolve: Function, reject: Function, timer: any, clientId: string }>} */
  const pendingReplies = new Map();

  // Last known user state cache (survives brief reconnects)
  let lastSessionSnapshot = null;
  let lastChangesSummary = null;
  let lastChangeSeq = 0;

  function normRel(p) {
    return String(p || '').replace(/\\/g, '/').trim().toLowerCase();
  }

  function getLiveBrowserClients() {
    const out = [];
    for (const [cid, c] of browserClients.entries()) {
      if (!c || !c.res || c.res.writableEnded) {
        browserClients.delete(cid);
        if (activeClientId === cid) activeClientId = null;
        continue;
      }
      out.push(c);
    }
    out.sort((a, b) => {
      if (!!a.focused !== !!b.focused) return a.focused ? -1 : 1;
      const aAct = a.lastActiveAt || a.lastSeen || 0;
      const bAct = b.lastActiveAt || b.lastSeen || 0;
      if (aAct !== bAct) return bAct - aAct;
      return a.windowIndex - b.windowIndex;
    });
    return out;
  }

  function summarizeClient(c) {
    const st = c.state || {};
    const sk = st.skeleton || null;
    const pb = st.playback || null;
    const pendingCount = typeof st.pendingChangesCount === 'number'
      ? st.pendingChangesCount
      : (c.changesSummary && typeof c.changesSummary.totalChanges === 'number' ? c.changesSummary.totalChanges : 0);
    return {
      clientId: c.clientId,
      windowIndex: c.windowIndex,
      windowTag: '#' + c.windowIndex,
      focused: !!c.focused,
      lastActiveAt: c.lastActiveAt || c.lastSeen,
      loaded: !!st.loaded,
      skeletonPath: sk ? (sk.relPath || null) : null,
      skeletonName: sk ? (sk.name || null) : null,
      skeletonFile: sk ? (sk.skeletonName || null) : null,
      animation: pb ? (pb.animation || null) : null,
      modifiedAnimations: Array.isArray(st.modifiedAnimations) ? st.modifiedAnimations : [],
      pendingChangesCount: pendingCount,
      viewMode: st.viewMode || 'animation',
      dualMode: !!(st.dualMode && st.dualMode.active)
    };
  }

  function clientMatchesPath(c, pathQuery) {
    if (!pathQuery) return true;
    const q = normRel(pathQuery);
    if (!q) return true;
    const st = c.state || {};
    const sk = st.skeleton || {};
    const rel = normRel(sk.relPath);
    const name = normRel(sk.name);
    const file = normRel(sk.skeletonName);
    if (rel && (rel === q || rel.endsWith('/' + q))) return true;
    if (file && file === q) return true;
    if (name && name === q) return true;
    // Also check watched files list
    if (Array.isArray(c.watchedFiles)) {
      for (const wf of c.watchedFiles) {
        const w = normRel(wf);
        if (w === q || w.endsWith('/' + q)) return true;
      }
    }
    return false;
  }

  function clientMatchesAnimation(c, animQuery) {
    if (!animQuery) return true;
    const q = String(animQuery).trim().toLowerCase();
    if (!q) return true;
    const st = c.state || {};
    const activeAnim = st.playback && st.playback.animation ? String(st.playback.animation).toLowerCase() : '';
    if (activeAnim && activeAnim === q) return true;
    if (Array.isArray(st.modifiedAnimations)) {
      for (const ma of st.modifiedAnimations) {
        if (String(ma).toLowerCase() === q) return true;
      }
    }
    if (c.changesSummary && Array.isArray(c.changesSummary.animations)) {
      for (const ca of c.changesSummary.animations) {
        if (ca && String(ca.name || '').toLowerCase() === q) return true;
      }
    }
    return false;
  }

  function formatWindowsList(clients) {
    return clients.map((c) => {
      const s = summarizeClient(c);
      return `#${s.windowIndex} (clientId="${s.clientId}", path=${s.skeletonPath || s.skeletonName || 'empty'}, anim=${s.animation || 'none'}, edits=${s.pendingChangesCount}${s.focused ? ', focused' : ''})`;
    }).join('; ');
  }

  function resolveBrowserClient(selector, options) {
    const sel = selector || {};
    const opts = options || {};
    const live = getLiveBrowserClients();

    if (live.length === 0) {
      throw new Error(
        `No live Spine Preview browser tab connected. Open http://127.0.0.1:${getPort()}/ in your browser first (or pass a workspace file 'path' for disk-only inspection).`
      );
    }

    // 1. Explicit clientId (also accepts "#2" or "2" window index shorthand)
    if (sel.clientId !== undefined && sel.clientId !== null && String(sel.clientId).trim() !== '') {
      const rawId = String(sel.clientId).trim();
      let found = live.find((c) => c.clientId === rawId);
      if (!found) {
        const numMatch = rawId.match(/^#?(\d+)$/);
        if (numMatch) {
          const idx = parseInt(numMatch[1], 10);
          found = live.find((c) => c.windowIndex === idx);
        }
      }
      if (!found) {
        throw new Error(`Browser window '${rawId}' not found. Open windows: ${formatWindowsList(live)}`);
      }
      return found;
    }

    let candidates = live.slice();
    const pathQuery = sel.path || sel.targetPath || sel.spine || '';
    const animQuery = sel.animation || '';

    // 2. Filter by skeleton path / name
    if (pathQuery) {
      const byPath = candidates.filter((c) => clientMatchesPath(c, pathQuery));
      if (byPath.length === 0) {
        throw new Error(
          `No open browser window matches Spine '${pathQuery}'. Open windows: ${formatWindowsList(live)}`
        );
      }
      candidates = byPath;
    }

    // 3. Filter / tie-break by animation (active or modified)
    if (animQuery && (candidates.length > 1 || !pathQuery)) {
      const byAnim = candidates.filter((c) => clientMatchesAnimation(c, animQuery));
      if (byAnim.length > 0) {
        candidates = byAnim;
      } else if (opts.strictAnimation) {
        throw new Error(
          `No open browser window is editing animation '${animQuery}'. Open windows: ${formatWindowsList(live)}`
        );
      }
    }

    // 4. Optional preference for windows that actually have pending user edits
    if (opts.preferWithChanges && candidates.length > 1) {
      const withEdits = candidates.filter((c) => summarizeClient(c).pendingChangesCount > 0);
      if (withEdits.length > 0) {
        candidates = withEdits;
      }
    }

    if (candidates.length === 1) {
      return candidates[0];
    }

    // 5. Fail closed on ambiguous multi-window mutating/write operations
    if (opts.requireUnambiguous && candidates.length > 1) {
      const act = opts.actionName || 'operation';
      throw new Error(
        `Ambiguous ${act}: ${candidates.length} browser windows match. Specify 'clientId' (or 'path' + 'animation') to choose the exact window. Matching windows: ${formatWindowsList(candidates)}`
      );
    }

    // 6. Default: pick focused window, else activeClientId, else most recently active
    const focused = candidates.find((c) => c.focused);
    if (focused) return focused;
    if (activeClientId) {
      const actClient = candidates.find((c) => c.clientId === activeClientId);
      if (actClient) return actClient;
    }
    return candidates[0];
  }

  // =========================================================================
  // MCP Sessions (Streamable HTTP + Legacy SSE)
  // =========================================================================

  /** @type {Map<string, { id: string, transport: 'streamable'|'sse', sseRes: any, createdAt: number, protocolVersion: string }>} */
  const mcpSessions = new Map();

  function notifyMcpResourceUpdated(uri) {
    const msg = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/resources/updated',
      params: { uri }
    });
    for (const sess of mcpSessions.values()) {
      if (sess.sseRes && !sess.sseRes.writableEnded) {
        try {
          sess.sseRes.write(`event: message\ndata: ${msg}\n\n`);
        } catch (_) {}
      }
    }
  }

  function broadcastToBrowsers(eventName, payload) {
    const data = JSON.stringify(payload);
    for (const [cid, client] of browserClients.entries()) {
      if (!client.res || client.res.writableEnded) {
        browserClients.delete(cid);
        continue;
      }
      try {
        client.res.write(`event: ${eventName}\ndata: ${data}\n\n`);
      } catch (_) {
        browserClients.delete(cid);
      }
    }
  }

  function notifyBrowserMcpActivity(toolName, status) {
    broadcastToBrowsers('mcp-activity', {
      tool: toolName,
      status: status || 'called',
      mcpSessions: mcpSessions.size,
      ts: Date.now()
    });
  }

  function getActiveBrowserClient() {
    const live = getLiveBrowserClients();
    if (live.length === 0) return null;
    const focused = live.find((c) => c.focused);
    if (focused) return focused;
    if (activeClientId) {
      const act = live.find((c) => c.clientId === activeClientId);
      if (act) return act;
    }
    return live[0];
  }

  function sendBrowserCommandTo(client, action, payload, timeoutMs) {
    if (!client || !client.res || client.res.writableEnded) {
      return Promise.reject(new Error('Target browser window is no longer connected.'));
    }

    const requestId = crypto.randomUUID();
    const waitMs = timeoutMs || 12000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingReplies.delete(requestId);
        reject(new Error(`Timed out waiting for browser window #${client.windowIndex} (${client.clientId}) response to '${action}' (${waitMs}ms).`));
      }, waitMs);

      pendingReplies.set(requestId, { resolve, reject, timer, clientId: client.clientId });
      try {
        const msg = JSON.stringify({ requestId, action, payload: payload || {} });
        client.res.write(`event: command\ndata: ${msg}\n\n`);
      } catch (err) {
        clearTimeout(timer);
        pendingReplies.delete(requestId);
        reject(err);
      }
    });
  }

  function sendBrowserCommand(action, payload, timeoutMs, selector, resolveOpts) {
    let client;
    try {
      client = resolveBrowserClient(selector, resolveOpts);
    } catch (err) {
      return Promise.reject(err);
    }
    return sendBrowserCommandTo(client, action, payload, timeoutMs);
  }

  // =========================================================================
  // Windows-Safe Live File Watcher (Parent-Dir fs.watch + Stat Verification)
  // =========================================================================

  const watchedFileEntries = new Map(); // absPathLower -> { absPath, relPath, sig, kind }
  const dirWatchers = new Map();        // dirLower -> { watcher, dir }
  const debounceTimers = new Map();     // absPathLower -> timer
  const selfWriteSuppress = new Map();  // absPathLower -> { expiresAt, source }

  function markSelfWrite(absPath, source, originClientId) {
    const key = path.resolve(absPath).toLowerCase();
    selfWriteSuppress.set(key, {
      expiresAt: Date.now() + 2500,
      source: source || 'mcp-apply',
      originClientId: originClientId || null
    });
  }

  function consumeWriteMeta(absPath) {
    const key = path.resolve(absPath).toLowerCase();
    const entry = selfWriteSuppress.get(key);
    if (entry && entry.expiresAt >= Date.now()) {
      selfWriteSuppress.delete(key);
      return { source: entry.source, originClientId: entry.originClientId || null };
    }
    selfWriteSuppress.delete(key);
    return { source: 'external', originClientId: null };
  }

  function classifyFileKind(relPath) {
    const lower = String(relPath || '').toLowerCase();
    if (lower.endsWith('.json')) return 'skeleton-json';
    if (lower.endsWith('.skel')) return 'skeleton-skel';
    if (lower.endsWith('.atlas') || lower.endsWith('.atlas.txt') || lower.endsWith('.txt')) return 'atlas';
    if (/\.(png|webp|jpg|jpeg)$/i.test(lower)) return 'texture';
    return 'other';
  }

  function triggerFileChanged(entry) {
    const key = entry.absPath.toLowerCase();
    if (debounceTimers.has(key)) clearTimeout(debounceTimers.get(key));

    const emitChange = (retryAttempt) => {
      const nextSig = safeStatSig(entry.absPath);
      if (!nextSig || nextSig === entry.sig) return;

      // For JSON files, verify JSON is complete before pushing hot-reload (handles partial non-atomic writes!)
      if (entry.kind === 'skeleton-json') {
        try {
          const text = fs.readFileSync(entry.absPath, 'utf8');
          JSON.parse(text);
        } catch (_) {
          if (retryAttempt < 3) {
            debounceTimers.set(key, setTimeout(() => emitChange(retryAttempt + 1), 220));
            return;
          }
        }
      }

      entry.sig = nextSig;
      const meta = consumeWriteMeta(entry.absPath);
      const eventPayload = {
        relPath: entry.relPath,
        kind: entry.kind,
        source: meta.source,
        originClientId: meta.originClientId,
        mtimeMs: Date.now()
      };
      broadcastToBrowsers('file-changed', eventPayload);
      notifyMcpResourceUpdated('spine-preview://session');
    };

    debounceTimers.set(key, setTimeout(() => emitChange(0), 180));
  }

  function rebuildWatchedFiles() {
    const desired = new Map();
    for (const client of browserClients.values()) {
      const list = Array.isArray(client.watchedFiles) ? client.watchedFiles : [];
      for (const rel of list) {
        if (!rel || typeof rel !== 'string') continue;
        const abs = path.resolve(WORKSPACE_ROOT, rel);
        if (!isInsideDir(abs, WORKSPACE_ROOT)) continue;
        const key = abs.toLowerCase();
        if (!desired.has(key)) {
          const prev = watchedFileEntries.get(key);
          desired.set(key, {
            absPath: abs,
            relPath: path.relative(WORKSPACE_ROOT, abs).replace(/\\/g, '/'),
            sig: prev ? prev.sig : safeStatSig(abs),
            kind: classifyFileKind(rel)
          });
        }
      }
    }

    watchedFileEntries.clear();
    const desiredDirs = new Map();
    for (const [key, entry] of desired.entries()) {
      watchedFileEntries.set(key, entry);
      const dir = path.dirname(entry.absPath);
      desiredDirs.set(dir.toLowerCase(), dir);
    }

    // Close obsolete directory watchers
    for (const [dKey, dw] of dirWatchers.entries()) {
      if (!desiredDirs.has(dKey)) {
        try { dw.watcher.close(); } catch (_) {}
        dirWatchers.delete(dKey);
      }
    }

    // Open new directory watchers
    for (const [dKey, dir] of desiredDirs.entries()) {
      if (dirWatchers.has(dKey)) continue;
      if (!fs.existsSync(dir)) continue;
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (filename) {
            const candidate = path.join(dir, String(filename)).toLowerCase();
            const entry = watchedFileEntries.get(candidate);
            if (entry) {
              triggerFileChanged(entry);
              return;
            }
          }
          // Fallback: check all watched entries in this directory
          for (const entry of watchedFileEntries.values()) {
            if (path.dirname(entry.absPath).toLowerCase() === dKey) {
              const sig = safeStatSig(entry.absPath);
              if (sig && sig !== entry.sig) triggerFileChanged(entry);
            }
          }
        });
        watcher.on('error', () => {});
        dirWatchers.set(dKey, { watcher, dir });
      } catch (_) {}
    }
  }

  // Fallback stat poll every 1.2s (catches atomic rename/cross-volume writes on Windows if fs.watch misses one)
  const pollTimer = setInterval(() => {
    if (watchedFileEntries.size === 0) return;
    for (const entry of watchedFileEntries.values()) {
      const sig = safeStatSig(entry.absPath);
      if (sig && sig !== entry.sig) {
        triggerFileChanged(entry);
      }
    }
  }, 1200);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();

  // SSE heartbeat every 20s for both browser clients and MCP SSE sessions
  const heartbeatTimer = setInterval(() => {
    for (const [cid, c] of browserClients.entries()) {
      if (!c.res || c.res.writableEnded) {
        browserClients.delete(cid);
      } else {
        try { c.res.write(': ping\n\n'); } catch (_) { browserClients.delete(cid); }
      }
    }
    for (const [sid, s] of mcpSessions.entries()) {
      if (s.sseRes && !s.sseRes.writableEnded) {
        try { s.sseRes.write(': ping\n\n'); } catch (_) { s.sseRes = null; }
      } else if (s.transport === 'sse') {
        mcpSessions.delete(sid);
      }
    }
  }, 20000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  // =========================================================================
  // Workspace Disk Helpers (Works even when no browser tab is open!)
  // =========================================================================

  function resolveWorkspacePath(relPath) {
    if (!relPath || typeof relPath !== 'string') {
      throw new Error('Missing workspace file path.');
    }
    const resolved = path.isAbsolute(relPath)
      ? path.resolve(relPath)
      : path.resolve(WORKSPACE_ROOT, relPath);
    if (!isInsideDir(resolved, WORKSPACE_ROOT)) {
      throw new Error('Path must be inside workspace root: ' + relPath);
    }
    return resolved;
  }

  function findWorkspaceSpineItem(query) {
    const items = scanWorkspaceSpines();
    if (!query) return null;
    const norm = String(query).replace(/\\/g, '/').trim().toLowerCase();
    return items.find((it) => it.relPath.toLowerCase() === norm)
      || items.find((it) => it.name.toLowerCase() === norm)
      || items.find((it) => it.skeletonName.toLowerCase() === norm)
      || items.find((it) => it.relPath.toLowerCase().endsWith('/' + norm))
      || null;
  }

  function inspectDiskSkeleton(relPath, options) {
    const opts = options || {};
    let resolved;
    const matched = findWorkspaceSpineItem(relPath);
    if (matched) {
      resolved = resolveWorkspacePath(matched.relPath);
    } else {
      resolved = resolveWorkspacePath(relPath);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error('Spine JSON file not found: ' + relPath);
    }
    if (path.extname(resolved).toLowerCase() !== '.json') {
      throw new Error('Disk inspection supports Spine .json files (binary .skel requires live browser viewer).');
    }
    const json = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const filter = opts.filter ? String(opts.filter).toLowerCase() : '';
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? opts.limit : 200;
    const sections = Array.isArray(opts.sections) && opts.sections.length > 0
      ? opts.sections
      : ['summary', 'animations', 'skins'];

    const skinsList = Array.isArray(json.skins)
      ? json.skins.map((s) => ({ name: s.name, slotsCount: s.attachments ? Object.keys(s.attachments).length : 0 }))
      : Object.keys(json.skins || {}).map((name) => ({ name, slotsCount: Object.keys(json.skins[name] || {}).length }));

    const animEntries = Object.entries(json.animations || {}).map(([name, anim]) => {
      let maxT = 0;
      const scanArr = (arr) => {
        if (!Array.isArray(arr) || arr.length === 0) return;
        const last = arr[arr.length - 1];
        if (last && typeof last.time === 'number' && last.time > maxT) maxT = last.time;
      };
      if (anim && anim.bones) {
        for (const bm of Object.values(anim.bones)) {
          for (const arr of Object.values(bm || {})) scanArr(arr);
        }
      }
      if (anim && anim.slots) {
        for (const sm of Object.values(anim.slots)) {
          for (const arr of Object.values(sm || {})) scanArr(arr);
        }
      }
      if (anim && Array.isArray(anim.events)) scanArr(anim.events);
      if (anim && Array.isArray(anim.drawOrder)) scanArr(anim.drawOrder);
      return {
        name,
        duration: Math.round(maxT * 10000) / 10000,
        boneTracks: anim && anim.bones ? Object.keys(anim.bones).length : 0,
        slotTracks: anim && anim.slots ? Object.keys(anim.slots).length : 0,
        hasEvents: !!(anim && Array.isArray(anim.events) && anim.events.length > 0),
        hasDrawOrder: !!(anim && Array.isArray(anim.drawOrder) && anim.drawOrder.length > 0)
      };
    });

    const out = {
      source: 'disk',
      relPath: path.relative(WORKSPACE_ROOT, resolved).replace(/\\/g, '/'),
      skeleton: json.skeleton || {},
      counts: {
        bones: (json.bones || []).length,
        slots: (json.slots || []).length,
        skins: skinsList.length,
        animations: animEntries.length,
        events: json.events ? Object.keys(json.events).length : 0,
        ik: (json.ik || []).length,
        transform: (json.transform || []).length,
        path: (json.path || []).length,
        physics: (json.physics || []).length
      }
    };

    const matchName = (n) => !filter || String(n || '').toLowerCase().includes(filter);

    if (sections.includes('bones')) {
      out.bones = (json.bones || [])
        .map((b, index) => ({ index, ...b }))
        .filter((b) => matchName(b.name) || matchName(b.parent))
        .slice(0, limit);
    }
    if (sections.includes('slots') || sections.includes('drawOrder')) {
      out.slots = (json.slots || [])
        .map((s, index) => ({ index, ...s }))
        .filter((s) => matchName(s.name) || matchName(s.bone) || matchName(s.attachment))
        .slice(0, limit);
    }
    if (sections.includes('skins')) {
      out.skins = skinsList.filter((s) => matchName(s.name)).slice(0, limit);
    }
    if (sections.includes('animations')) {
      out.animations = animEntries.filter((a) => matchName(a.name)).slice(0, limit);
    }
    if (sections.includes('events')) {
      out.events = json.events || {};
    }
    if (sections.includes('constraints')) {
      out.constraints = {
        ik: json.ik || [],
        transform: json.transform || [],
        path: json.path || [],
        physics: json.physics || []
      };
    }

    return out;
  }

  function inspectDiskAnimation(relPath, animationName, options) {
    const opts = options || {};
    const matched = findWorkspaceSpineItem(relPath);
    const resolved = resolveWorkspacePath(matched ? matched.relPath : relPath);
    const json = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!json.animations || !json.animations[animationName]) {
      throw new Error(`Animation '${animationName}' not found in ${relPath}. Available: ${Object.keys(json.animations || {}).join(', ')}`);
    }
    const anim = json.animations[animationName];
    const filter = opts.filter ? String(opts.filter).toLowerCase() : '';
    const includeKeys = opts.includeKeys !== false;

    const filterObj = (obj) => {
      if (!obj || typeof obj !== 'object') return {};
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        if (!filter || k.toLowerCase().includes(filter)) {
          if (includeKeys) {
            out[k] = v;
          } else {
            const summary = {};
            for (const [prop, arr] of Object.entries(v || {})) {
              summary[prop] = Array.isArray(arr) ? arr.length : 0;
            }
            out[k] = summary;
          }
        }
      }
      return out;
    };

    return {
      source: 'disk',
      relPath: path.relative(WORKSPACE_ROOT, resolved).replace(/\\/g, '/'),
      animation: animationName,
      bones: filterObj(anim.bones),
      slots: filterObj(anim.slots),
      events: anim.events || [],
      drawOrder: anim.drawOrder || [],
      deform: anim.deform || anim.attachments || null,
      ik: anim.ik || null,
      transform: anim.transform || null,
      path: anim.path || null,
      physics: anim.physics || null
    };
  }

  // =========================================================================
  // Core Service Operations (Shared by Standard MCP Tools AND Code-Mode!)
  // =========================================================================

  async function opListSpines(filter) {
    let items = scanWorkspaceSpines();
    if (filter) {
      const q = String(filter).toLowerCase();
      items = items.filter((it) =>
        it.name.toLowerCase().includes(q) ||
        it.relPath.toLowerCase().includes(q) ||
        (it.rawVersion && it.rawVersion.toLowerCase().includes(q))
      );
    }
    return {
      workspaceRoot: WORKSPACE_ROOT,
      count: items.length,
      items: items.map((it) => ({
        name: it.name,
        relPath: it.relPath,
        atlasRelPath: it.atlasRelPath,
        folder: it.folder,
        skeletonType: it.skeletonType,
        rawVersion: it.rawVersion,
        runtimeVersion: it.runtimeVersion,
        textures: (it.textures || []).map((t) => t.relPath)
      }))
    };
  }

  async function opListWindows() {
    const live = getLiveBrowserClients();
    const active = getActiveBrowserClient();
    return {
      count: live.length,
      activeClientId: active ? active.clientId : null,
      windows: live.map(summarizeClient)
    };
  }

  async function opGetSessionState(opts) {
    const o = opts || {};
    const live = getLiveBrowserClients();
    const windows = live.map(summarizeClient);
    const watched = Array.from(watchedFileEntries.values()).map((e) => ({
      relPath: e.relPath,
      kind: e.kind
    }));
    if (live.length === 0) {
      return {
        connected: false,
        browserClients: 0,
        mcpSessions: mcpSessions.size,
        serverUrl: `http://127.0.0.1:${getPort()}/`,
        mcpUrl: `http://127.0.0.1:${getPort()}/mcp`,
        sseUrl: `http://127.0.0.1:${getPort()}/sse`,
        watchedFiles: watched,
        windows: [],
        lastKnownSession: lastSessionSnapshot,
        lastChangeSeq
      };
    }

    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.spine,
      animation: o.animation
    }, { requireUnambiguous: false });

    try {
      const liveSnap = await sendBrowserCommandTo(client, 'getState', {}, 5000);
      client.state = liveSnap;
      lastSessionSnapshot = liveSnap;
      return {
        connected: true,
        browserClients: live.length,
        mcpSessions: mcpSessions.size,
        serverUrl: `http://127.0.0.1:${getPort()}/`,
        watchedFiles: watched,
        changeSeq: client.changeSeq || lastChangeSeq,
        activeClientId: client.clientId,
        windows: getLiveBrowserClients().map(summarizeClient),
        ...liveSnap
      };
    } catch (_) {
      return {
        connected: true,
        browserClients: live.length,
        mcpSessions: mcpSessions.size,
        serverUrl: `http://127.0.0.1:${getPort()}/`,
        watchedFiles: watched,
        changeSeq: client.changeSeq || lastChangeSeq,
        activeClientId: client.clientId,
        windows,
        ...(client.state || lastSessionSnapshot || {})
      };
    }
  }

  async function opInspectSkeleton(opts) {
    const o = opts || {};
    if (o.path && !o.clientId && o.source !== 'browser') {
      return inspectDiskSkeleton(o.path, o);
    }
    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path,
      animation: o.animation
    }, { requireUnambiguous: false });
    const res = await sendBrowserCommandTo(client, 'inspectSkeleton', {
      sections: o.sections || ['summary', 'animations', 'skins'],
      filter: o.filter || '',
      limit: o.limit || 200,
      includeLivePose: !!o.includeLivePose
    }, 10000);
    return Object.assign({ clientId: client.clientId, windowIndex: client.windowIndex }, res);
  }

  async function opInspectAnimation(animationName, opts) {
    const o = opts || {};
    if (o.path && !o.clientId && o.source !== 'browser') {
      return inspectDiskAnimation(o.path, animationName, o);
    }
    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path,
      animation: animationName
    }, { requireUnambiguous: false });
    const res = await sendBrowserCommandTo(client, 'inspectAnimation', {
      animation: animationName || null,
      filter: o.filter || '',
      includeKeys: o.includeKeys !== false
    }, 10000);
    return Object.assign({ clientId: client.clientId, windowIndex: client.windowIndex }, res);
  }

  async function opGetUserChanges(opts) {
    const o = opts || {};
    const live = getLiveBrowserClients();
    if (live.length === 0) {
      if (lastChangesSummary) {
        return {
          connected: false,
          stale: true,
          changeSeq: lastChangeSeq,
          ...lastChangesSummary
        };
      }
      throw new Error('No live Spine Preview browser tab connected.');
    }

    const cmdPayload = {
      includePatchedJson: !!o.includePatchedJson,
      includeAnimationJson: o.includeAnimationJson !== false,
      patchMode: o.patchMode || 'overrides',
      applyHiddenSlots: o.applyHiddenSlots,
      applyAnimEdits: o.applyAnimEdits !== false,
      syncOverridesToAnimations: o.syncOverridesToAnimations !== false
    };

    // Query ALL connected windows in parallel (e.g. 10 browser tabs open at once!)
    if (o.allWindows) {
      const results = await Promise.all(live.map(async (c) => {
        try {
          const det = await sendBrowserCommandTo(c, 'getUserChanges', cmdPayload, 15000);
          c.changesSummary = det;
          return {
            clientId: c.clientId,
            windowIndex: c.windowIndex,
            windowTag: '#' + c.windowIndex,
            focused: !!c.focused,
            ...det
          };
        } catch (err) {
          return {
            clientId: c.clientId,
            windowIndex: c.windowIndex,
            windowTag: '#' + c.windowIndex,
            error: String(err && err.message ? err.message : err)
          };
        }
      }));
      const withChanges = results.filter((r) => r && r.totalChanges > 0);
      return {
        connected: true,
        allWindows: true,
        windowCount: results.length,
        windowsWithChangesCount: withChanges.length,
        windows: results
      };
    }

    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.targetPath || o.spine,
      animation: o.animation
    }, { requireUnambiguous: false, preferWithChanges: true });

    const detailed = await sendBrowserCommandTo(client, 'getUserChanges', cmdPayload, 15000);
    client.changesSummary = detailed;
    lastChangesSummary = detailed;

    const otherWindows = live
      .filter((c) => c.clientId !== client.clientId)
      .map(summarizeClient);

    return {
      connected: true,
      clientId: client.clientId,
      windowIndex: client.windowIndex,
      windowTag: '#' + client.windowIndex,
      changeSeq: client.changeSeq || lastChangeSeq,
      otherWindowsCount: otherWindows.length,
      otherWindowsWithChanges: otherWindows.filter((w) => w.pendingChangesCount > 0),
      ...detailed
    };
  }

  async function opApplyUserChanges(opts) {
    const o = opts || {};
    const targetClient = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.targetPath || o.spine,
      animation: o.animation
    }, {
      requireUnambiguous: true,
      preferWithChanges: true,
      actionName: 'apply_user_changes'
    });

    const detailed = await sendBrowserCommandTo(targetClient, 'getUserChanges', {
      includePatchedJson: true,
      includeAnimationJson: false,
      patchMode: o.patchMode || 'overrides',
      applyHiddenSlots: o.applyHiddenSlots,
      applyAnimEdits: o.applyAnimEdits !== false,
      syncOverridesToAnimations: o.syncOverridesToAnimations !== false
    }, 15000);

    if (!detailed.skeleton || detailed.skeleton.type !== 'json') {
      throw new Error('Only Spine .json skeletons can be patched and written back to disk (binary .skel is manifest-only).');
    }
    if (!detailed.patchedSkeletonJson) {
      throw new Error('Failed to build patched skeleton JSON from live editor.');
    }

    const relTarget = o.targetPath || detailed.skeleton.relPath;
    if (!relTarget) {
      throw new Error('Active skeleton was loaded via drag-and-drop without a workspace path. Provide `targetPath` relative to the workspace root.');
    }

    const absTarget = resolveWorkspacePath(relTarget);
    // Validate JSON parses cleanly before touching disk
    const parsedCheck = JSON.parse(detailed.patchedSkeletonJson);
    if (!parsedCheck || !Array.isArray(parsedCheck.bones)) {
      throw new Error('Patched skeleton JSON validation failed (missing bones array).');
    }

    if (o.dryRun) {
      return {
        dryRun: true,
        clientId: targetClient.clientId,
        windowIndex: targetClient.windowIndex,
        targetRelPath: path.relative(WORKSPACE_ROOT, absTarget).replace(/\\/g, '/'),
        totalChanges: detailed.totalChanges,
        changes: detailed.changes,
        patchedBytes: Buffer.byteLength(detailed.patchedSkeletonJson, 'utf8')
      };
    }

    markSelfWrite(absTarget, 'mcp-apply', targetClient.clientId);
    const writeRes = atomicWriteTextWithBackup(absTarget, detailed.patchedSkeletonJson, o.backup !== false);

    // Reload the originating browser window cleanly & reset its applied overrides
    let reloaded = false;
    try {
      await sendBrowserCommandTo(targetClient, 'reloadFromDisk', { clearOverrides: true, reason: 'mcp-apply' }, 10000);
      reloaded = true;
    } catch (_) {}

    return {
      applied: true,
      clientId: targetClient.clientId,
      windowIndex: targetClient.windowIndex,
      targetRelPath: path.relative(WORKSPACE_ROOT, absTarget).replace(/\\/g, '/'),
      backupRelPath: writeRes.backupPath ? path.relative(WORKSPACE_ROOT, writeRes.backupPath).replace(/\\/g, '/') : null,
      bytesWritten: writeRes.bytes,
      totalChangesApplied: detailed.totalChanges,
      browserReloaded: reloaded,
      changes: detailed.changes
    };
  }

  async function opControlViewer(opts) {
    const o = Object.assign({}, opts || {});
    // Resolve loadSpine shorthand (name or partial relPath) to full workspace item payload
    if (o.loadSpine) {
      const item = findWorkspaceSpineItem(o.loadSpine);
      if (!item) {
        throw new Error(`Workspace Spine not found: '${o.loadSpine}'. Call list_workspace_spines to see available assets.`);
      }
      o._workspaceItem = item;
    }
    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.spine,
      animation: o.targetAnimation
    }, { requireUnambiguous: false });
    const res = await sendBrowserCommandTo(client, 'controlViewer', o, 15000);
    return Object.assign({ clientId: client.clientId, windowIndex: client.windowIndex }, res);
  }

  async function opQuickEdit(opts) {
    const o = opts || {};
    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.spine,
      animation: o.animation
    }, { requireUnambiguous: !o.clientId && !o.path && getLiveBrowserClients().length > 1, actionName: 'quick_edit' });
    const res = await sendBrowserCommandTo(client, 'quickEdit', o, 15000);
    return Object.assign({ clientId: client.clientId, windowIndex: client.windowIndex }, res);
  }

  async function opCaptureViewport(opts) {
    const o = opts || {};
    const client = resolveBrowserClient({
      clientId: o.clientId,
      path: o.path || o.spine,
      animation: o.targetAnimation
    }, { requireUnambiguous: false });
    const res = await sendBrowserCommandTo(client, 'captureViewport', {
      target: o.target || 'auto',
      animation: o.animation,
      time: o.time,
      frame: o.frame,
      skins: o.skins,
      debug: o.debug
    }, 15000);

    let savedRelPath = null;
    if (o.savePath && res && res.base64Png) {
      const absOut = resolveWorkspacePath(o.savePath);
      const dir = path.dirname(absOut);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(absOut, Buffer.from(res.base64Png, 'base64'));
      savedRelPath = path.relative(WORKSPACE_ROOT, absOut).replace(/\\/g, '/');
    }

    return {
      clientId: client.clientId,
      windowIndex: client.windowIndex,
      target: res.target || 'tool',
      width: res.width,
      height: res.height,
      animation: res.animation,
      time: res.time,
      skins: res.skins,
      savedRelPath,
      base64Png: res.base64Png
    };
  }

  // =========================================================================
  // Sandboxed Code-Mode Executor (Node built-in `vm`)
  // =========================================================================

  async function opRunCodeMode(code, timeoutMs) {
    if (!code || typeof code !== 'string') {
      throw new Error('`code` must be a non-empty JavaScript string.');
    }
    const maxTime = Math.max(500, Math.min(30000, Number(timeoutMs) || 15000));
    const logs = [];
    const formatLogArg = (a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    };

    const spineApi = Object.freeze({
      workspaceRoot: WORKSPACE_ROOT,
      listSpines: (filter) => opListSpines(filter),
      listWindows: () => opListWindows(),
      getState: (opts) => opGetSessionState(opts),
      inspectSkeleton: (opts) => opInspectSkeleton(opts),
      inspectAnimation: (anim, opts) => opInspectAnimation(anim, opts),
      getUserChanges: (opts) => opGetUserChanges(opts),
      applyUserChanges: (opts) => opApplyUserChanges(opts),
      control: (opts) => opControlViewer(opts),
      quickEdit: (opts) => opQuickEdit(opts),
      captureViewport: async (opts) => {
        const cap = await opCaptureViewport(opts);
        if (opts && opts.returnBase64) return cap;
        return {
          clientId: cap.clientId,
          windowIndex: cap.windowIndex,
          target: cap.target,
          width: cap.width,
          height: cap.height,
          animation: cap.animation,
          time: cap.time,
          skins: cap.skins,
          savedRelPath: cap.savedRelPath,
          pngBytes: cap.base64Png ? Math.floor((cap.base64Png.length * 3) / 4) : 0
        };
      },
      readText: (relPath) => {
        const abs = resolveWorkspacePath(relPath);
        return fs.readFileSync(abs, 'utf8');
      },
      readJson: (relPath) => {
        const abs = resolveWorkspacePath(relPath);
        return JSON.parse(fs.readFileSync(abs, 'utf8'));
      },
      writeJson: (relPath, data, opts) => {
        const abs = resolveWorkspacePath(relPath);
        const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        JSON.parse(text); // Validate JSON before writing
        markSelfWrite(abs, 'mcp-code-mode', null);
        const w = atomicWriteTextWithBackup(abs, text, !(opts && opts.backup === false));
        const watchEntry = watchedFileEntries.get(abs.toLowerCase());
        if (watchEntry) watchEntry.sig = safeStatSig(abs);
        // Notify browser immediately even before fs.watch debounce
        broadcastToBrowsers('file-changed', {
          relPath: path.relative(WORKSPACE_ROOT, abs).replace(/\\/g, '/'),
          kind: classifyFileKind(relPath),
          source: 'external',
          originClientId: null,
          mtimeMs: Date.now()
        });
        return {
          relPath: path.relative(WORKSPACE_ROOT, abs).replace(/\\/g, '/'),
          backupRelPath: w.backupPath ? path.relative(WORKSPACE_ROOT, w.backupPath).replace(/\\/g, '/') : null,
          bytes: w.bytes
        };
      }
    });

    const sandbox = {
      spine: spineApi,
      api: spineApi,
      console: {
        log: (...args) => logs.push(args.map(formatLogArg).join(' ')),
        info: (...args) => logs.push(args.map(formatLogArg).join(' ')),
        warn: (...args) => logs.push('[warn] ' + args.map(formatLogArg).join(' ')),
        error: (...args) => logs.push('[error] ' + args.map(formatLogArg).join(' '))
      },
      JSON, Math, Number, String, Boolean, Array, Object, Date, RegExp, Map, Set, Promise,
      parseInt, parseFloat, isNaN, isFinite,
      setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 5000)),
      clearTimeout
    };

    const wrapped = `(async () => {\n${code}\n})()`;
    const context = vm.createContext(sandbox);
    const script = new vm.Script(wrapped, { filename: 'spine-preview-code-mode.js' });

    let timeoutHandle = null;
    const execPromise = Promise.resolve().then(() => script.runInContext(context, { timeout: maxTime }));
    let result;
    try {
      result = await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`code_mode execution timed out after ${maxTime}ms`)), maxTime);
          if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
        })
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    return { ok: true, result: result === undefined ? null : result, logs };
  }

  // =========================================================================
  // MCP Tool & Resource Definitions
  // =========================================================================

  const MCP_TOOLS = [
    {
      name: 'list_workspace_spines',
      description: 'List all Spine skeleton bundles (.json/.skel + .atlas + textures) found in the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: 'Optional substring filter on name, path, or version.' }
        }
      }
    },
    {
      name: 'get_session_state',
      description: 'Get live Spine Preview browser session state: ALL connected browser windows (each with clientId, #windowIndex, skeletonPath, animation, modifiedAnimations, pendingChangesCount, dualMode, focused), plus full live details of the targeted/focused window.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional browser window clientId or "#N" window index to inspect.' },
          path: { type: 'string', description: 'Optional workspace Spine relPath or name to select the matching open window.' },
          animation: { type: 'string', description: 'Optional animation name tie-breaker when multiple windows have the same Spine open.' }
        }
      }
    },
    {
      name: 'inspect_skeleton',
      description: 'Inspect skeleton hierarchy & data (bones, slots, skins, animations, events, constraints, drawOrder, or livePose) from a live browser window OR a workspace Spine JSON file on disk.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index (routes to that live window).' },
          path: { type: 'string', description: 'Optional workspace relative path or bundle name (reads from disk by default, or targets matching live browser window when source="browser").' },
          source: { type: 'string', enum: ['disk', 'browser'], description: 'When path is set, choose "disk" (default) or "browser" to inspect the matching live window.' },
          animation: { type: 'string', description: 'Optional animation name tie-breaker when routing to a browser window.' },
          sections: {
            type: 'array',
            items: { type: 'string', enum: ['summary', 'bones', 'slots', 'skins', 'animations', 'events', 'constraints', 'drawOrder', 'livePose'] },
            description: 'Sections to include (default: ["summary", "animations", "skins"]).'
          },
          filter: { type: 'string', description: 'Optional case-insensitive substring filter on bone/slot/skin/animation names.' },
          limit: { type: 'number', description: 'Max items per section (default 200).' },
          includeLivePose: { type: 'boolean', description: 'When inspecting live browser bones, include live local + world transforms.' }
        }
      }
    },
    {
      name: 'inspect_animation',
      description: 'Inspect all timelines and keyframes (rotate, translate, scale, shear, attachment, color, deform, drawOrder, events) of an animation from live editor (including unsaved Dope Sheet edits) or disk JSON.',
      inputSchema: {
        type: 'object',
        properties: {
          animation: { type: 'string', description: 'Animation name (omit to inspect currently active animation in targeted window; also acts as window tie-breaker when multiple tabs are open).' },
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index.' },
          path: { type: 'string', description: 'Optional workspace Spine JSON path (reads from disk unless source="browser").' },
          source: { type: 'string', enum: ['disk', 'browser'], description: 'When path is set, choose "disk" (default) or "browser".' },
          filter: { type: 'string', description: 'Optional substring filter on bone/slot/track names.' },
          includeKeys: { type: 'boolean', description: 'Include full keyframe arrays (default true).' }
        }
      }
    },
    {
      name: 'get_user_changes',
      description: 'Inspect every modification the user made in the live Spine Preview editor (bone setup overrides + deltas, slot attachment/color overrides, hidden slots, drawOrder reorder, mesh deform/conversions, and Dope Sheet animation keyframe edits). Supports targeting a specific window via clientId/path/animation OR querying ALL open windows at once via allWindows=true.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index.' },
          path: { type: 'string', description: 'Optional workspace Spine relPath or name to target the matching open window.' },
          animation: { type: 'string', description: 'Optional animation name tie-breaker when multiple windows edit different animations of the same Spine.' },
          allWindows: { type: 'boolean', description: 'Set true to collect changes from ALL open browser windows in parallel in one call.' },
          includePatchedJson: { type: 'boolean', description: 'Include the complete WYSIWYG-patched Spine skeleton JSON string (default false).' },
          includeAnimationJson: { type: 'boolean', description: 'Include serialized Spine JSON fragments for each modified animation (default true).' },
          patchMode: { type: 'string', enum: ['overrides', 'bakePose'], description: 'How bone/slot changes are compiled when includePatchedJson is true (default "overrides").' },
          applyHiddenSlots: { type: 'boolean', description: 'Clear hidden slots in patched JSON.' }
        }
      }
    },
    {
      name: 'apply_user_changes',
      description: 'Write a browser window\'s live editor modifications directly to the workspace Spine .json file on disk (atomic write + automatic .bak backup + hot-reload). Fails closed if multiple windows have unsaved edits and no clientId/path/animation selector is given.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Target browser window clientId or "#N" index (recommended when multiple windows are open).' },
          path: { type: 'string', description: 'Match the open browser window editing this workspace Spine path/name.' },
          animation: { type: 'string', description: 'Tie-breaker animation name when multiple windows edit different animations of the same Spine file.' },
          targetPath: { type: 'string', description: 'Optional workspace relative output path (defaults to the targeted window\'s workspace skeleton file).' },
          patchMode: { type: 'string', enum: ['overrides', 'bakePose'], description: 'Patch mode (default "overrides").' },
          applyHiddenSlots: { type: 'boolean', description: 'Also clear hidden slots in JSON (default: true if any slots are hidden).' },
          applyAnimEdits: { type: 'boolean', description: 'Apply Dope Sheet animation edits (default true).' },
          syncOverridesToAnimations: { type: 'boolean', description: 'Reconcile conflicting animation slot/drawOrder tracks so playback matches editor 100% (default true).' },
          backup: { type: 'boolean', description: 'Create .bak backup before overwriting (default true).' },
          dryRun: { type: 'boolean', description: 'Preview diff & byte count without touching disk (default false).' }
        }
      }
    },
    {
      name: 'control_viewer',
      description: 'Control a live Spine Preview browser window: load any workspace Spine, switch animation/skins, scrub time/frame, play/pause, select bone/slot, toggle Dual Screen Mode (Disk vs Tool), toggle debug overlays, focus camera, open Dope Sheet, or force hot-reload from disk.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index.' },
          path: { type: 'string', description: 'Optional workspace Spine path/name to route to the window already showing that Spine.' },
          loadSpine: { type: 'string', description: 'Workspace Spine relative path or name to load in the browser.' },
          animation: { type: 'string', description: 'Animation name to play.' },
          time: { type: 'number', description: 'Seek to exact time in seconds (pauses playback unless playing=true).' },
          frame: { type: 'number', description: 'Seek to exact 30fps frame number.' },
          playing: { type: 'boolean', description: 'Play or pause animation.' },
          loop: { type: 'boolean', description: 'Toggle looping.' },
          timeScale: { type: 'number', description: 'Playback speed multiplier.' },
          skins: { type: 'array', items: { type: 'string' }, description: 'Skin name(s) to activate.' },
          selectNode: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['bone', 'slot', 'constraint'] },
              name: { type: 'string' }
            },
            description: 'Select a bone, slot, or constraint in Node Tree & viewport.'
          },
          viewMode: { type: 'string', enum: ['animation', 'dual', 'atlas', 'bake'], description: 'Switch view mode ("dual" shows Disk Version vs Editing Tool side-by-side).' },
          dualOptions: {
            type: 'object',
            properties: {
              layout: { type: 'string', enum: ['horizontal', 'vertical'] },
              swapped: { type: 'boolean' },
              syncCamera: { type: 'boolean' },
              syncPlayback: { type: 'boolean' },
              reloadDisk: { type: 'boolean' }
            },
            description: 'Configure Dual Screen Mode layout, swap, camera/playback sync, or force disk pane reload.'
          },
          transformTool: { type: 'string', enum: ['select', 'translate', 'rotate', 'scale', 'shear', 'mesh'] },
          openDopeSheet: { type: 'boolean' },
          camera: {
            type: 'object',
            properties: {
              reset: { type: 'boolean' },
              focusSelected: { type: 'boolean' },
              viewScale: { type: 'number' },
              panX: { type: 'number' },
              panY: { type: 'number' }
            }
          },
          debug: {
            type: 'object',
            properties: {
              drawBones: { type: 'boolean' },
              drawMeshTriangles: { type: 'boolean' },
              drawBoundingBoxes: { type: 'boolean' },
              drawPaths: { type: 'boolean' },
              drawClipping: { type: 'boolean' },
              drawGrid: { type: 'boolean' }
            }
          },
          reload: { type: 'boolean', description: 'Force hot-reload active Spine from disk preserving view state.' }
        }
      }
    },
    {
      name: 'quick_edit',
      description: 'Apply quick non-destructive live edits inside a browser window (bones, slots, drawOrder, or animation keyframes) so the user can visually inspect, compare in Dual Mode, undo, or export them immediately.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index (required when multiple windows are open unless path is given).' },
          path: { type: 'string', description: 'Optional workspace Spine path/name to route to the matching open window.' },
          animation: { type: 'string', description: 'Optional animation tie-breaker when multiple windows edit the same Spine.' },
          resetAll: { type: 'boolean', description: 'Reset all bone, slot, mesh, and drawOrder overrides first.' },
          bones: {
            type: 'array',
            description: 'Bone transform edits. mode="setup" (default) sets Setup Pose; mode="delta" adds delta to current Setup Pose; mode="live" sets target value at current frame; mode="reset" clears override.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                mode: { type: 'string', enum: ['setup', 'delta', 'live', 'reset'] },
                x: { type: 'number' },
                y: { type: 'number' },
                rotation: { type: 'number' },
                scaleX: { type: 'number' },
                scaleY: { type: 'number' },
                shearX: { type: 'number' },
                shearY: { type: 'number' }
              },
              required: ['name']
            }
          },
          slots: {
            type: 'array',
            description: 'Slot overrides (attachment placeholder name or null, #RRGGBB/#RRGGBBAA color, hidden boolean, or reset).',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                attachment: { type: ['string', 'null'] },
                color: { type: 'string', description: 'Hex color (#RRGGBB or #RRGGBBAA).' },
                hidden: { type: 'boolean' },
                reset: { type: 'boolean' }
              },
              required: ['name']
            }
          },
          drawOrder: {
            type: 'object',
            description: 'Reorder slots: { moves: [{ slot, toIndex }] } or { order: [slotNames...] } or { reset: true }.',
            properties: {
              reset: { type: 'boolean' },
              order: { type: 'array', items: { type: 'string' } },
              moves: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { slot: { type: 'string' }, toIndex: { type: 'number' } },
                  required: ['slot', 'toIndex']
                }
              }
            }
          },
          keyframes: {
            type: 'array',
            description: 'Insert, update, or delete Dope Sheet animation keyframes live.',
            items: {
              type: 'object',
              properties: {
                animation: { type: 'string', description: 'Target animation (defaults to active animation).' },
                bone: { type: 'string' },
                slot: { type: 'string' },
                property: { type: 'string', description: 'rotate, translate, scale, shear, attachment, color/rgba, event, drawOrder.' },
                time: { type: 'number', description: 'Keyframe time in seconds.' },
                values: { type: 'object', description: 'Keyframe payload (e.g. { angle: 30 }, { x: 10, y: 20 }, { name: "sword" }).' },
                curveType: { type: 'string', enum: ['linear', 'stepped', 'bezier'] },
                bezier: { type: 'array', items: { type: 'number' } },
                delete: { type: 'boolean' }
              },
              required: ['property', 'time']
            }
          }
        }
      }
    },
    {
      name: 'capture_viewport',
      description: 'Capture a live PNG screenshot of a browser window\'s Spine WebGL canvas — supports single Tool view, Disk view, or side-by-side Dual Compare composite (Disk vs Tool) — and return the image directly.',
      inputSchema: {
        type: 'object',
        properties: {
          clientId: { type: 'string', description: 'Optional target browser window clientId or "#N" index.' },
          path: { type: 'string', description: 'Optional workspace Spine path/name to route to the matching open window.' },
          target: { type: 'string', enum: ['auto', 'tool', 'disk', 'dual'], description: '"auto" (default: dual composite if window is in Dual Mode, else tool), "tool", "disk", or "dual" (labeled side-by-side Disk vs Tool composite).' },
          animation: { type: 'string' },
          time: { type: 'number' },
          frame: { type: 'number' },
          skins: { type: 'array', items: { type: 'string' } },
          debug: { type: 'object' },
          savePath: { type: 'string', description: 'Optional workspace relative path to also save the PNG file.' }
        }
      }
    },
    {
      name: 'code_mode',
      description: 'Run an async JavaScript snippet inside server.js with an injected `spine` API to batch queries, filter large skeletons, inspect user diffs, or perform multi-step live edits in a single tool call.\n\n' + CODE_MODE_API_DOC,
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

  const MCP_RESOURCES = [
    {
      uri: 'spine-preview://session',
      name: 'Live Spine Preview Session',
      description: 'Current browser viewer session state, active skeleton, animation, playback time, skins, and watched files.',
      mimeType: 'application/json'
    },
    {
      uri: 'spine-preview://changes',
      name: 'Pending User Editor Changes',
      description: 'Live structured diff of all bone, slot, mesh, drawOrder, and animation modifications made by the user in the browser editor.',
      mimeType: 'application/json'
    },
    {
      uri: 'spine-preview://workspace',
      name: 'Workspace Spine Assets',
      description: 'Index of all Spine bundles discovered inside the workspace.',
      mimeType: 'application/json'
    },
    {
      uri: 'spine-preview://code-mode-api',
      name: 'Code-Mode JavaScript API Reference',
      description: 'Concise reference of all methods available on `spine` inside the `code_mode` tool.',
      mimeType: 'text/plain'
    }
  ];

  // =========================================================================
  // JSON-RPC 2.0 MCP Dispatcher
  // =========================================================================

  async function executeToolCall(name, args) {
    notifyBrowserMcpActivity(name, 'running');
    try {
      let result;
      if (name === 'list_workspace_spines') {
        result = await opListSpines(args && args.filter);
      } else if (name === 'get_session_state') {
        result = await opGetSessionState(args);
      } else if (name === 'inspect_skeleton') {
        result = await opInspectSkeleton(args);
      } else if (name === 'inspect_animation') {
        result = await opInspectAnimation(args && args.animation, args);
      } else if (name === 'get_user_changes') {
        result = await opGetUserChanges(args);
      } else if (name === 'apply_user_changes') {
        result = await opApplyUserChanges(args);
      } else if (name === 'control_viewer') {
        result = await opControlViewer(args);
      } else if (name === 'quick_edit') {
        result = await opQuickEdit(args);
      } else if (name === 'capture_viewport') {
        const cap = await opCaptureViewport(args);
        notifyBrowserMcpActivity(name, 'done');
        const content = [
          {
            type: 'text',
            text: JSON.stringify({
              clientId: cap.clientId,
              windowIndex: cap.windowIndex,
              target: cap.target,
              width: cap.width,
              height: cap.height,
              animation: cap.animation,
              time: cap.time,
              skins: cap.skins,
              savedRelPath: cap.savedRelPath
            }, null, 2)
          }
        ];
        if (cap.base64Png) {
          content.push({
            type: 'image',
            data: cap.base64Png,
            mimeType: 'image/png'
          });
        }
        return { content };
      } else if (name === 'code_mode') {
        result = await opRunCodeMode(args && args.code, args && args.timeoutMs);
      } else {
        throw new Error('Unknown MCP tool: ' + name);
      }

      notifyBrowserMcpActivity(name, 'done');
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
      };
    } catch (err) {
      notifyBrowserMcpActivity(name, 'error');
      return {
        isError: true,
        content: [{ type: 'text', text: String(err && err.message ? err.message : err) }]
      };
    }
  }

  async function readMcpResource(uri) {
    if (uri === 'spine-preview://session') {
      const data = await opGetSessionState();
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'spine-preview://changes') {
      const multi = getLiveBrowserClients().length > 1;
      const data = await opGetUserChanges({ includePatchedJson: false, allWindows: multi });
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'spine-preview://workspace') {
      const data = await opListSpines();
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
    }
    if (uri === 'spine-preview://code-mode-api') {
      return { contents: [{ uri, mimeType: 'text/plain', text: CODE_MODE_API_DOC }] };
    }
    throw new Error('Unknown resource URI: ' + uri);
  }

  async function handleJsonRpcMessage(msg, session) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : undefined;
    const method = msg.method;
    const params = msg.params || {};

    // Notifications (no id) -> no response body
    if (id === undefined) {
      return null;
    }

    try {
      if (method === 'initialize') {
        const reqVer = params.protocolVersion;
        const chosenVer = SUPPORTED_PROTOCOL_VERSIONS.includes(reqVer) ? reqVer : SUPPORTED_PROTOCOL_VERSIONS[0];
        if (session) session.protocolVersion = chosenVer;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: chosenVer,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: true }
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS
          }
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        const res = await executeToolCall(params.name, params.arguments || {});
        return { jsonrpc: '2.0', id, result: res };
      }
      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      }
      if (method === 'resources/read') {
        const res = await readMcpResource(params.uri);
        return { jsonrpc: '2.0', id, result: res };
      }
      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(err && err.message ? err.message : err) }
      };
    }
  }

  // =========================================================================
  // HTTP Route Handler (Mounted in server.js)
  // =========================================================================

  async function handleHttpRequest(req, res, parsedUrl) {
    const pathname = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // CORS preflight for MCP & API routes
    if (method === 'OPTIONS' && (pathname === '/mcp' || pathname === '/sse' || pathname === '/messages' || pathname.startsWith('/api/'))) {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return true;
    }

    // -----------------------------------------------------------------------
    // 1. Standard MCP Streamable HTTP Endpoint (/mcp)
    // -----------------------------------------------------------------------
    if (pathname === '/mcp') {
      if (method === 'DELETE') {
        const sid = req.headers['mcp-session-id'];
        if (sid && mcpSessions.has(sid)) {
          const s = mcpSessions.get(sid);
          if (s.sseRes && !s.sseRes.writableEnded) {
            try { s.sseRes.end(); } catch (_) {}
          }
          mcpSessions.delete(sid);
        }
        setCorsHeaders(res);
        res.writeHead(204);
        res.end();
        return true;
      }

      if (method === 'GET') {
        let sid = req.headers['mcp-session-id'];
        let sess = sid ? mcpSessions.get(sid) : null;
        if (!sess) {
          sid = sid || crypto.randomUUID();
          sess = { id: sid, transport: 'streamable', sseRes: res, createdAt: Date.now(), protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0] };
          mcpSessions.set(sid, sess);
        } else {
          sess.sseRes = res;
        }
        setCorsHeaders(res, { 'Mcp-Session-Id': sid });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive'
        });
        res.write(': connected\n\n');
        req.on('close', () => {
          if (sess.sseRes === res) sess.sseRes = null;
        });
        return true;
      }

      if (method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } });
          return true;
        }

        let sid = req.headers['mcp-session-id'];
        let sess = sid ? mcpSessions.get(sid) : null;
        const isInit = Array.isArray(body)
          ? body.some((m) => m && m.method === 'initialize')
          : (body && body.method === 'initialize');

        if (!sess) {
          sid = sid || crypto.randomUUID();
          sess = { id: sid, transport: 'streamable', sseRes: null, createdAt: Date.now(), protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0] };
          mcpSessions.set(sid, sess);
          if (isInit) {
            broadcastToBrowsers('mcp-activity', { tool: 'initialize', status: 'connected', mcpSessions: mcpSessions.size, ts: Date.now() });
          }
        }

        const extraHeaders = {
          'Mcp-Session-Id': sess.id,
          'MCP-Protocol-Version': sess.protocolVersion || SUPPORTED_PROTOCOL_VERSIONS[0]
        };

        if (Array.isArray(body)) {
          const responses = [];
          for (const item of body) {
            const r = await handleJsonRpcMessage(item, sess);
            if (r) responses.push(r);
          }
          if (responses.length === 0) {
            setCorsHeaders(res, extraHeaders);
            res.writeHead(202);
            res.end();
          } else {
            sendJson(res, 200, responses, extraHeaders);
          }
          return true;
        }

        const reply = await handleJsonRpcMessage(body, sess);
        if (!reply) {
          setCorsHeaders(res, extraHeaders);
          res.writeHead(202);
          res.end();
          return true;
        }
        sendJson(res, 200, reply, extraHeaders);
        return true;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }

    // -----------------------------------------------------------------------
    // 2. Standard Legacy MCP HTTP+SSE Endpoints (/sse + /messages)
    // -----------------------------------------------------------------------
    if (pathname === '/sse' && method === 'GET') {
      const sid = crypto.randomUUID();
      const sess = { id: sid, transport: 'sse', sseRes: res, createdAt: Date.now(), protocolVersion: '2024-11-05' };
      mcpSessions.set(sid, sess);
      setCorsHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive'
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${encodeURIComponent(sid)}\n\n`);
      broadcastToBrowsers('mcp-activity', { tool: 'sse', status: 'connected', mcpSessions: mcpSessions.size, ts: Date.now() });
      req.on('close', () => {
        mcpSessions.delete(sid);
      });
      return true;
    }

    if (pathname === '/messages' && method === 'POST') {
      let sid = parsedUrl.searchParams.get('sessionId') || req.headers['mcp-session-id'];
      let sess = sid ? mcpSessions.get(sid) : null;
      if (!sess) {
        // Fallback if only 1 SSE session exists
        const sseList = Array.from(mcpSessions.values()).filter((s) => s.transport === 'sse');
        if (sseList.length === 1) sess = sseList[0];
      }
      if (!sess || !sess.sseRes || sess.sseRes.writableEnded) {
        sendJson(res, 404, { error: 'SSE session not found. Connect to GET /sse first.' });
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return true;
      }

      setCorsHeaders(res);
      res.writeHead(202, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Accepted');

      const messages = Array.isArray(body) ? body : [body];
      for (const m of messages) {
        const reply = await handleJsonRpcMessage(m, sess);
        if (reply && sess.sseRes && !sess.sseRes.writableEnded) {
          try {
            sess.sseRes.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
          } catch (_) {}
        }
      }
      return true;
    }

    // -----------------------------------------------------------------------
    // 3. Direct Discovery & Code-Mode HTTP Endpoints
    // -----------------------------------------------------------------------
    if (pathname === '/api/mcp/info' && method === 'GET') {
      const port = getPort();
      const base = `http://127.0.0.1:${port}`;
      sendJson(res, 200, {
        server: SERVER_INFO,
        endpoints: {
          ui: `${base}/`,
          mcpStreamableHttp: `${base}/mcp`,
          mcpLegacySse: `${base}/sse`,
          codeModeHttp: `${base}/api/code-mode`
        },
        status: {
          browserClients: getLiveBrowserClients().length,
          mcpSessions: mcpSessions.size,
          watchedFiles: Array.from(watchedFileEntries.values()).map((e) => e.relPath),
          windows: getLiveBrowserClients().map(summarizeClient),
          changeSeq: lastChangeSeq
        },
        tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description.split('\n')[0] })),
        clientConfigSnippets: {
          antigravityOrCursor: {
            mcpServers: {
              'spine-preview': {
                serverUrl: `${base}/mcp`
              }
            }
          },
          claudeCodeCli: `claude mcp add --transport http spine-preview ${base}/mcp`,
          legacySse: {
            mcpServers: {
              'spine-preview': {
                url: `${base}/sse`
              }
            }
          }
        },
        codeModeApi: CODE_MODE_API_DOC
      });
      return true;
    }

    if (pathname === '/api/code-mode' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await opRunCodeMode(body.code, body.timeoutMs);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err && err.message ? err.message : err) });
      }
      return true;
    }

    // -----------------------------------------------------------------------
    // 4. Live Browser <-> Server Bridge (/api/bridge/*)
    // -----------------------------------------------------------------------
    if (pathname === '/api/bridge/events' && method === 'GET') {
      const clientId = parsedUrl.searchParams.get('clientId') || crypto.randomUUID();
      setCorsHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive'
      });

      const prev = browserClients.get(clientId);
      let windowIndex = knownWindowIndices.get(clientId);
      if (!windowIndex) {
        windowIndex = nextWindowIndex++;
        knownWindowIndices.set(clientId, windowIndex);
      }

      const now = Date.now();
      const entry = {
        clientId,
        windowIndex,
        res,
        connectedAt: prev ? prev.connectedAt : now,
        lastSeen: now,
        focused: prev ? prev.focused : true,
        lastActiveAt: now,
        state: prev ? prev.state : null,
        watchedFiles: prev ? prev.watchedFiles : [],
        changesSummary: prev ? prev.changesSummary : null,
        changeSeq: prev ? prev.changeSeq : 0
      };
      browserClients.set(clientId, entry);
      activeClientId = clientId;

      const port = getPort();
      res.write(`event: connected\ndata: ${JSON.stringify({
        clientId,
        windowIndex,
        browserClients: getLiveBrowserClients().length,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        sseUrl: `http://127.0.0.1:${port}/sse`,
        mcpSessions: mcpSessions.size
      })}\n\n`);

      req.on('close', () => {
        if (browserClients.get(clientId) === entry) {
          browserClients.delete(clientId);
        }
        if (activeClientId === clientId) activeClientId = null;
        for (const [rid, p] of pendingReplies.entries()) {
          if (p.clientId === clientId) {
            clearTimeout(p.timer);
            pendingReplies.delete(rid);
            p.reject(new Error('Browser tab disconnected while processing command.'));
          }
        }
        rebuildWatchedFiles();
      });
      return true;
    }

    if (pathname === '/api/bridge/focus' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const clientId = body.clientId;
        const client = clientId ? browserClients.get(clientId) : null;
        if (client) {
          client.lastSeen = Date.now();
          client.focused = !!body.focused;
          if (body.focused) {
            client.lastActiveAt = body.lastActiveAt || Date.now();
            activeClientId = clientId;
            // Clear focused flag on other tabs in same browser session
            for (const [cid, other] of browserClients.entries()) {
              if (cid !== clientId) other.focused = false;
            }
          }
        }
        sendJson(res, 200, { ok: true, activeClientId });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    if (pathname === '/api/bridge/save-to-disk' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const targetPath = body.targetPath;
        const patchedJson = body.patchedSkeletonJson;
        if (!targetPath || typeof patchedJson !== 'string') {
          throw new Error('Missing targetPath or patchedSkeletonJson.');
        }
        const absTarget = resolveWorkspacePath(targetPath);
        if (path.extname(absTarget).toLowerCase() !== '.json') {
          throw new Error('Direct disk save only supports Spine .json files.');
        }
        const parsedCheck = JSON.parse(patchedJson);
        if (!parsedCheck || !Array.isArray(parsedCheck.bones)) {
          throw new Error('Patched skeleton JSON validation failed (missing bones array).');
        }
        markSelfWrite(absTarget, 'ui-save-to-disk', body.clientId || null);
        const writeRes = atomicWriteTextWithBackup(absTarget, patchedJson, body.backup !== false);
        sendJson(res, 200, {
          applied: true,
          targetRelPath: path.relative(WORKSPACE_ROOT, absTarget).replace(/\\/g, '/'),
          backupRelPath: writeRes.backupPath ? path.relative(WORKSPACE_ROOT, writeRes.backupPath).replace(/\\/g, '/') : null,
          bytesWritten: writeRes.bytes
        });
      } catch (err) {
        sendJson(res, 400, { applied: false, error: String(err && err.message ? err.message : err) });
      }
      return true;
    }

    if (pathname === '/api/bridge/state' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const clientId = body.clientId;
        const client = clientId ? browserClients.get(clientId) : null;
        if (client) {
          client.lastSeen = Date.now();
          if (typeof body.focused === 'boolean') client.focused = body.focused;
          if (typeof body.lastActiveAt === 'number') client.lastActiveAt = body.lastActiveAt;
          client.state = body.session || null;
          if (body.changesSummary) client.changesSummary = body.changesSummary;
          if (typeof body.changeSeq === 'number') client.changeSeq = body.changeSeq;
          if (Array.isArray(body.watchedFiles)) {
            client.watchedFiles = body.watchedFiles;
            rebuildWatchedFiles();
          }
          if (client.focused || !activeClientId) {
            activeClientId = clientId;
          }
        }
        if (body.session) lastSessionSnapshot = body.session;
        if (body.changesSummary) lastChangesSummary = body.changesSummary;
        if (typeof body.changeSeq === 'number' && body.changeSeq !== lastChangeSeq) {
          lastChangeSeq = body.changeSeq;
          notifyMcpResourceUpdated('spine-preview://changes');
        }
        sendJson(res, 200, {
          ok: true,
          browserClients: getLiveBrowserClients().length,
          watchedCount: watchedFileEntries.size,
          mcpSessions: mcpSessions.size
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    if (pathname === '/api/bridge/reply' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const pending = body.requestId ? pendingReplies.get(body.requestId) : null;
        if (pending) {
          clearTimeout(pending.timer);
          pendingReplies.delete(body.requestId);
          if (body.ok) pending.resolve(body.result);
          else pending.reject(new Error(body.error || 'Browser command failed'));
        }
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return true;
    }

    return false;
  }

  function close() {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    for (const dw of dirWatchers.values()) {
      try { dw.watcher.close(); } catch (_) {}
    }
    dirWatchers.clear();
    for (const t of debounceTimers.values()) clearTimeout(t);
    debounceTimers.clear();
    for (const c of browserClients.values()) {
      if (c.res && !c.res.writableEnded) {
        try { c.res.end(); } catch (_) {}
      }
    }
    browserClients.clear();
    for (const s of mcpSessions.values()) {
      if (s.sseRes && !s.sseRes.writableEnded) {
        try { s.sseRes.end(); } catch (_) {}
      }
    }
    mcpSessions.clear();
    for (const p of pendingReplies.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Server shutting down'));
    }
    pendingReplies.clear();
  }

  return {
    handleHttpRequest,
    close,
    getStats: () => ({
      browserClients: browserClients.size,
      mcpSessions: mcpSessions.size,
      watchedFiles: watchedFileEntries.size
    })
  };
}

module.exports = { createMcpModule };

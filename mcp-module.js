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
  'await spine.getState()                             // -> live browser session state & watched files',
  'await spine.inspectSkeleton(opts?)                 // { path?, sections?: [...], filter?, limit?, includeLivePose? }',
  'await spine.inspectAnimation(animation, opts?)     // { path?, filter?, includeKeys?: true }',
  'await spine.getUserChanges(opts?)                  // { includePatchedJson?, includeAnimationJson?, patchMode?, applyHiddenSlots? }',
  'await spine.applyUserChanges(opts?)                // { targetPath?, patchMode?, applyHiddenSlots?, applyAnimEdits?, backup?: true, dryRun? }',
  'await spine.control(opts)                          // { loadSpine?, animation?, time?, frame?, playing?, loop?, timeScale?, skins?, selectNode?, viewMode?, transformTool?, openDopeSheet?, camera?, debug?, reload? }',
  'await spine.quickEdit(opts)                        // { bones?: [...], slots?: [...], drawOrder?: {...}, keyframes?: [...], resetAll? }',
  'await spine.captureViewport(opts?)                 // { animation?, time?, frame?, skins?, debug?, savePath?, returnBase64? }',
  'spine.readJson(relPath)                            // sync read JSON inside workspace',
  'spine.writeJson(relPath, data, { backup?: true })  // sync atomic write JSON inside workspace (auto-triggers live reload)',
  'spine.readText(relPath)                            // sync read UTF-8 text inside workspace',
  'spine.workspaceRoot                                // absolute workspace root path'
].join('\n');

const SERVER_INSTRUCTIONS = [
  'You are connected to the live Spine Preview editor & tracker (server.js).',
  'Core workflows:',
  '1. Track Spine assets: use list_workspace_spines, get_session_state, inspect_skeleton, inspect_animation, or capture_viewport.',
  '2. Edit files with YOUR OWN tools (e.g. spine-studio, scripts, text edits): the built-in file watcher automatically hot-reloads the live browser preview while preserving camera, animation, skin, and time!',
  '3. See what the user modified in the visual editor: call get_user_changes to retrieve exact bone/slot/mesh/drawOrder/animation diffs (and optionally patchedSkeletonJson), then either apply them with your own method or call apply_user_changes.',
  '4. For quick live previews/tweaks in the editor without touching disk yet, use control_viewer or quick_edit.',
  '5. For multi-step inspection, filtering, or batch operations in ONE call, use code_mode with the injected async `spine` API.'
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
  // Browser Live Bridge State
  // =========================================================================

  /** @type {Map<string, { clientId: string, res: any, connectedAt: number, lastSeen: number, state: any, watchedFiles: string[] }>} */
  const browserClients = new Map();
  let activeClientId = null;

  /** @type {Map<string, { resolve: Function, reject: Function, timer: any, clientId: string }>} */
  const pendingReplies = new Map();

  // Last known user state cache (survives brief reconnects)
  let lastSessionSnapshot = null;
  let lastChangesSummary = null;
  let lastChangeSeq = 0;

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
    if (activeClientId && browserClients.has(activeClientId)) {
      const c = browserClients.get(activeClientId);
      if (c && c.res && !c.res.writableEnded) return c;
      browserClients.delete(activeClientId);
    }
    let best = null;
    for (const [cid, c] of browserClients.entries()) {
      if (!c.res || c.res.writableEnded) {
        browserClients.delete(cid);
        continue;
      }
      if (!best || c.lastSeen > best.lastSeen) {
        best = c;
        activeClientId = cid;
      }
    }
    return best;
  }

  function sendBrowserCommand(action, payload, timeoutMs) {
    const client = getActiveBrowserClient();
    if (!client) {
      return Promise.reject(new Error(
        `No live Spine Preview browser tab connected. Open http://127.0.0.1:${getPort()}/ in your browser first (or pass a workspace file 'path' for disk-only inspection).`
      ));
    }

    const requestId = crypto.randomUUID();
    const waitMs = timeoutMs || 12000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingReplies.delete(requestId);
        reject(new Error(`Timed out waiting for browser response to '${action}' (${waitMs}ms).`));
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

  // =========================================================================
  // Windows-Safe Live File Watcher (Parent-Dir fs.watch + Stat Verification)
  // =========================================================================

  const watchedFileEntries = new Map(); // absPathLower -> { absPath, relPath, sig, kind }
  const dirWatchers = new Map();        // dirLower -> { watcher, dir }
  const debounceTimers = new Map();     // absPathLower -> timer
  const selfWriteSuppress = new Map();  // absPathLower -> { expiresAt, source }

  function markSelfWrite(absPath, source) {
    const key = path.resolve(absPath).toLowerCase();
    selfWriteSuppress.set(key, { expiresAt: Date.now() + 2500, source: source || 'mcp-apply' });
  }

  function consumeWriteSource(absPath) {
    const key = path.resolve(absPath).toLowerCase();
    const entry = selfWriteSuppress.get(key);
    if (entry && entry.expiresAt >= Date.now()) {
      selfWriteSuppress.delete(key);
      return entry.source;
    }
    selfWriteSuppress.delete(key);
    return 'external';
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
      const source = consumeWriteSource(entry.absPath);
      const eventPayload = {
        relPath: entry.relPath,
        kind: entry.kind,
        source,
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

  async function opGetSessionState() {
    const client = getActiveBrowserClient();
    const watched = Array.from(watchedFileEntries.values()).map((e) => ({
      relPath: e.relPath,
      kind: e.kind
    }));
    if (!client) {
      return {
        connected: false,
        browserClients: 0,
        mcpSessions: mcpSessions.size,
        serverUrl: `http://127.0.0.1:${getPort()}/`,
        mcpUrl: `http://127.0.0.1:${getPort()}/mcp`,
        sseUrl: `http://127.0.0.1:${getPort()}/sse`,
        watchedFiles: watched,
        lastKnownSession: lastSessionSnapshot,
        lastChangeSeq
      };
    }

    try {
      const live = await sendBrowserCommand('getState', {}, 5000);
      client.state = live;
      lastSessionSnapshot = live;
      return {
        connected: true,
        browserClients: browserClients.size,
        mcpSessions: mcpSessions.size,
        serverUrl: `http://127.0.0.1:${getPort()}/`,
        watchedFiles: watched,
        changeSeq: lastChangeSeq,
        ...live
      };
    } catch (_) {
      return {
        connected: true,
        browserClients: browserClients.size,
        mcpSessions: mcpSessions.size,
        watchedFiles: watched,
        changeSeq: lastChangeSeq,
        ...(client.state || lastSessionSnapshot || {})
      };
    }
  }

  async function opInspectSkeleton(opts) {
    const o = opts || {};
    if (o.path) {
      return inspectDiskSkeleton(o.path, o);
    }
    const client = getActiveBrowserClient();
    if (!client) {
      throw new Error('No browser viewer connected and no `path` provided. Open Spine Preview in browser or pass `path`.');
    }
    return await sendBrowserCommand('inspectSkeleton', {
      sections: o.sections || ['summary', 'animations', 'skins'],
      filter: o.filter || '',
      limit: o.limit || 200,
      includeLivePose: !!o.includeLivePose
    }, 10000);
  }

  async function opInspectAnimation(animationName, opts) {
    const o = opts || {};
    if (o.path) {
      return inspectDiskAnimation(o.path, animationName, o);
    }
    const client = getActiveBrowserClient();
    if (!client) {
      throw new Error('No browser viewer connected and no `path` provided.');
    }
    return await sendBrowserCommand('inspectAnimation', {
      animation: animationName || null,
      filter: o.filter || '',
      includeKeys: o.includeKeys !== false
    }, 10000);
  }

  async function opGetUserChanges(opts) {
    const o = opts || {};
    const client = getActiveBrowserClient();
    if (!client) {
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
    const detailed = await sendBrowserCommand('getUserChanges', {
      includePatchedJson: !!o.includePatchedJson,
      includeAnimationJson: o.includeAnimationJson !== false,
      patchMode: o.patchMode || 'overrides',
      applyHiddenSlots: o.applyHiddenSlots,
      applyAnimEdits: o.applyAnimEdits !== false,
      syncOverridesToAnimations: o.syncOverridesToAnimations !== false
    }, 15000);
    lastChangesSummary = detailed;
    return {
      connected: true,
      changeSeq: lastChangeSeq,
      ...detailed
    };
  }

  async function opApplyUserChanges(opts) {
    const o = opts || {};
    const detailed = await opGetUserChanges({
      includePatchedJson: true,
      includeAnimationJson: false,
      patchMode: o.patchMode || 'overrides',
      applyHiddenSlots: o.applyHiddenSlots,
      applyAnimEdits: o.applyAnimEdits !== false,
      syncOverridesToAnimations: o.syncOverridesToAnimations !== false
    });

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
        targetRelPath: path.relative(WORKSPACE_ROOT, absTarget).replace(/\\/g, '/'),
        totalChanges: detailed.totalChanges,
        changes: detailed.changes,
        patchedBytes: Buffer.byteLength(detailed.patchedSkeletonJson, 'utf8')
      };
    }

    markSelfWrite(absTarget, 'mcp-apply');
    const writeRes = atomicWriteTextWithBackup(absTarget, detailed.patchedSkeletonJson, o.backup !== false);

    // Ask browser to hot-reload cleanly & reset applied overrides
    let reloaded = false;
    try {
      await sendBrowserCommand('reloadFromDisk', { clearOverrides: true, reason: 'mcp-apply' }, 10000);
      reloaded = true;
    } catch (_) {}

    return {
      applied: true,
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
    return await sendBrowserCommand('controlViewer', o, 15000);
  }

  async function opQuickEdit(opts) {
    return await sendBrowserCommand('quickEdit', opts || {}, 15000);
  }

  async function opCaptureViewport(opts) {
    const o = opts || {};
    const res = await sendBrowserCommand('captureViewport', {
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
      getState: () => opGetSessionState(),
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
        markSelfWrite(abs, 'mcp-code-mode');
        const w = atomicWriteTextWithBackup(abs, text, !(opts && opts.backup === false));
        // Notify browser immediately even before fs.watch debounce
        broadcastToBrowsers('file-changed', {
          relPath: path.relative(WORKSPACE_ROOT, abs).replace(/\\/g, '/'),
          kind: classifyFileKind(relPath),
          source: 'external',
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
      description: 'Get live Spine Preview browser session state: connected status, active skeleton, animation, time/frame, skins, selected bone/slot, pending user changes count, and watched files.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'inspect_skeleton',
      description: 'Inspect skeleton hierarchy & data (bones, slots, skins, animations, events, constraints, drawOrder, or livePose) from the live browser viewer OR a workspace Spine JSON file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional workspace relative path or bundle name to inspect directly from disk (omit to inspect active live browser skeleton).' },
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
          animation: { type: 'string', description: 'Animation name (omit to inspect currently active animation in browser).' },
          path: { type: 'string', description: 'Optional workspace Spine JSON path to read from disk instead of browser.' },
          filter: { type: 'string', description: 'Optional substring filter on bone/slot/track names.' },
          includeKeys: { type: 'boolean', description: 'Include full keyframe arrays (default true).' }
        }
      }
    },
    {
      name: 'get_user_changes',
      description: 'Inspect every modification the user made in the live Spine Preview editor (bone setup overrides + deltas, slot attachment/color overrides, hidden slots, drawOrder reorder, mesh deform/conversions, and Dope Sheet animation keyframe edits). Use this to see what the user changed so you can apply or adapt it to the Spine asset.',
      inputSchema: {
        type: 'object',
        properties: {
          includePatchedJson: { type: 'boolean', description: 'Include the complete WYSIWYG-patched Spine skeleton JSON string (default false).' },
          includeAnimationJson: { type: 'boolean', description: 'Include serialized Spine JSON fragments for each modified animation (default true).' },
          patchMode: { type: 'string', enum: ['overrides', 'bakePose'], description: 'How bone/slot changes are compiled when includePatchedJson is true (default "overrides").' },
          applyHiddenSlots: { type: 'boolean', description: 'Clear hidden slots in patched JSON.' }
        }
      }
    },
    {
      name: 'apply_user_changes',
      description: 'Write the user\'s current live editor modifications directly to the workspace Spine .json file on disk (atomic write + automatic .bak backup + hot-reload browser). Set dryRun=true to preview without writing.',
      inputSchema: {
        type: 'object',
        properties: {
          targetPath: { type: 'string', description: 'Optional workspace relative path (defaults to the active workspace skeleton file).' },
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
      description: 'Control the live Spine Preview browser viewer: load any workspace Spine, switch animation/skins, scrub time/frame, play/pause, select bone/slot, toggle debug overlays (bones/mesh/bounds), focus camera, open Dope Sheet, or force hot-reload from disk.',
      inputSchema: {
        type: 'object',
        properties: {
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
          viewMode: { type: 'string', enum: ['animation', 'atlas', 'bake'] },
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
      description: 'Apply quick non-destructive live edits inside the browser viewer (bones, slots, drawOrder, or animation keyframes) so the user can visually inspect, adjust, undo, or export them immediately.',
      inputSchema: {
        type: 'object',
        properties: {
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
      description: 'Capture a live PNG screenshot of the Spine WebGL canvas (optionally setting animation, time/frame, skins, or debug overlays first) and return the image directly.',
      inputSchema: {
        type: 'object',
        properties: {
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
        result = await opGetSessionState();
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
      const data = await opGetUserChanges({ includePatchedJson: false });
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
          browserClients: browserClients.size,
          mcpSessions: mcpSessions.size,
          watchedFiles: Array.from(watchedFileEntries.values()).map((e) => e.relPath),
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

      const entry = {
        clientId,
        res,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        state: null,
        watchedFiles: []
      };
      browserClients.set(clientId, entry);
      activeClientId = clientId;

      const port = getPort();
      res.write(`event: connected\ndata: ${JSON.stringify({
        clientId,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        sseUrl: `http://127.0.0.1:${port}/sse`,
        mcpSessions: mcpSessions.size
      })}\n\n`);

      req.on('close', () => {
        browserClients.delete(clientId);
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

    if (pathname === '/api/bridge/state' && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const clientId = body.clientId;
        const client = clientId ? browserClients.get(clientId) : null;
        if (client) {
          client.lastSeen = Date.now();
          client.state = body.session || null;
          if (Array.isArray(body.watchedFiles)) {
            client.watchedFiles = body.watchedFiles;
            rebuildWatchedFiles();
          }
          activeClientId = clientId;
        }
        if (body.session) lastSessionSnapshot = body.session;
        if (body.changesSummary) lastChangesSummary = body.changesSummary;
        if (typeof body.changeSeq === 'number' && body.changeSeq !== lastChangeSeq) {
          lastChangeSeq = body.changeSeq;
          notifyMcpResourceUpdated('spine-preview://changes');
        }
        sendJson(res, 200, {
          ok: true,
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

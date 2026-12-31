#!/usr/bin/env node
/**
 * Zero-dependency local HTTP server for tools/spine-preview.
 * Serves the web app AND exposes read-only /api/workspace-spines so users
 * can 1-click preview project Spine assets in addition to drag & drop.
 *
 * Usage:
 *   node tools/spine-preview/server.js [--port 4177] [--no-open]
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { createMcpModule } = require('./mcp-module');

const TOOL_DIR = __dirname;
const args = process.argv.slice(2);
const noOpen = args.includes('--no-open');

function readCliFlag(flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  return '';
}

const workspaceFlag = readCliFlag('--workspace') || process.env.SPINE_PREVIEW_WORKSPACE || '';
const WORKSPACE_ROOT = workspaceFlag
  ? path.resolve(workspaceFlag)
  : path.resolve(TOOL_DIR, '..', '..');

function detectWorkspaceProjectMeta(rootDir) {
  const folderName = path.basename(rootDir) || 'workspace';
  let projectName = folderName;
  let projectUuid = '';
  let engineVersion = null;
  try {
    const ccProjPath = path.join(rootDir, 'project.json');
    if (fs.existsSync(ccProjPath)) {
      const pj = JSON.parse(fs.readFileSync(ccProjPath, 'utf8'));
      if (pj.name) projectName = String(pj.name);
      if (pj.id) projectUuid = String(pj.id);
      if (pj.version) engineVersion = String(pj.version);
    } else {
      const pkgPath = path.join(rootDir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg.name) projectName = String(pkg.name);
      }
    }
  } catch (_) {}
  return { folderName, projectName, projectUuid, engineVersion };
}

const projectMeta = detectWorkspaceProjectMeta(WORKSPACE_ROOT);
const requestedProjectId = readCliFlag('--project-id') || process.env.SPINE_PREVIEW_PROJECT_ID || projectMeta.folderName;

let requestedPort = parseInt(process.env.PORT || '4177', 10) || 4177;
const portFlagVal = readCliFlag('--port');
if (portFlagVal) {
  requestedPort = parseInt(portFlagVal, 10) || requestedPort;
}
let activePort = requestedPort;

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
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const IMAGE_EXTS = new Set(['.png', '.webp', '.jpg', '.jpeg']);
const SCAN_ROOTS = ['assets', 'temp'];

function getExt(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.atlas.txt')) return '.atlas.txt';
  return path.extname(lower);
}

function getStem(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.atlas.txt')) return name.slice(0, -10);
  const ext = path.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

function normStem(name) {
  return getStem(name).toLowerCase().replace(/(-pro|-ess|-pma|_pma)$/i, '');
}

function detectVersionQuick(fullPath, type) {
  try {
    if (type === 'json') {
      const fd = fs.openSync(fullPath, 'r');
      const buf = Buffer.alloc(8192);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const head = buf.slice(0, bytesRead).toString('utf8');
      if (!/"skeleton"\s*:/.test(head) && !/"bones"\s*:\s*\[/.test(head)) {
        return null; // Not a Spine JSON
      }
      const m = head.match(/"spine"\s*:\s*"([^"]+)"/);
      const raw = m ? m[1].trim() : 'unknown';
      const mm = raw.match(/^(\d+)\.(\d+)/);
      return { rawVersion: raw, runtimeVersion: mm ? `${mm[1]}.${mm[2]}` : '3.8' };
    }
    if (type === 'skel') {
      const fd = fs.openSync(fullPath, 'r');
      const buf = Buffer.alloc(160);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const ascii = buf.slice(0, bytesRead).toString('latin1').replace(/[^\x20-\x7e]/g, ' ');
      const m = ascii.match(/\b((?:3\.[5-9]|4\.[0-3])\.\d+(?:\.\d+)?)\b/);
      const raw = m ? m[1] : 'unknown';
      const mm = raw.match(/^(\d+)\.(\d+)/);
      return { rawVersion: raw, runtimeVersion: mm ? `${mm[1]}.${mm[2]}` : '3.8' };
    }
  } catch (_) {}
  return null;
}

function isAtlasFileQuick(fullPath) {
  try {
    const fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.alloc(2048);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, bytesRead).toString('utf8');
    return /(?:^|\n)\s*(?:size|format|filter|repeat|xy|bounds|rotate)\s*:/i.test(head);
  } catch (_) {
    return false;
  }
}

function scanWorkspaceSpines() {
  const results = [];

  function walkDir(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    const files = [];
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walkDir(full);
      } else if (e.isFile()) {
        files.push({ name: e.name, full, ext: getExt(e.name) });
      }
    }

    const skels = files.filter((f) => f.ext === '.json' || f.ext === '.skel');
    if (skels.length === 0) return;

    const atlases = files.filter((f) => {
      if (f.ext === '.atlas' || f.ext === '.atlas.txt') return true;
      if (f.ext === '.txt') return isAtlasFileQuick(f.full);
      return false;
    });
    if (atlases.length === 0) return;

    const images = files.filter((f) => IMAGE_EXTS.has(f.ext));
    if (images.length === 0) return;

    for (const skel of skels) {
      const skelType = skel.ext === '.skel' ? 'skel' : 'json';
      const ver = detectVersionQuick(skel.full, skelType);
      if (!ver) continue;

      const sStem = normStem(skel.name);
      let matchedAtlas = atlases.find((a) => normStem(a.name) === sStem);
      if (!matchedAtlas && atlases.length === 1) matchedAtlas = atlases[0];
      if (!matchedAtlas) continue;

      const relSkel = path.relative(WORKSPACE_ROOT, skel.full).replace(/\\/g, '/');
      const relAtlas = path.relative(WORKSPACE_ROOT, matchedAtlas.full).replace(/\\/g, '/');
      const relFolder = path.relative(WORKSPACE_ROOT, dir).replace(/\\/g, '/');

      results.push({
        name: getStem(skel.name),
        folder: relFolder,
        relPath: relSkel,
        skeletonName: skel.name,
        skeletonType: skelType,
        skeletonUrl: '/workspace-file?path=' + encodeURIComponent(relSkel),
        atlasName: matchedAtlas.name,
        atlasRelPath: relAtlas,
        atlasUrl: '/workspace-file?path=' + encodeURIComponent(relAtlas),
        rawVersion: ver.rawVersion,
        runtimeVersion: ver.runtimeVersion,
        textures: images.map((im) => {
          const relImg = path.relative(WORKSPACE_ROOT, im.full).replace(/\\/g, '/');
          return {
            name: im.name,
            relPath: relImg,
            url: '/workspace-file?path=' + encodeURIComponent(relImg)
          };
        })
      });
    }
  }

  for (const sub of SCAN_ROOTS) {
    const abs = path.join(WORKSPACE_ROOT, sub);
    if (fs.existsSync(abs)) walkDir(abs);
  }

  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function sendFile(res, filePath, noStore) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Internal server error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': noStore ? 'no-store, no-cache, must-revalidate' : 'no-cache'
    });
    res.end(data);
  });
}

function isInsideDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const mcpModule = createMcpModule({
  workspaceRoot: WORKSPACE_ROOT,
  scanWorkspaceSpines,
  getPort: () => activePort,
  isHttpActive: () => true,
  projectId: requestedProjectId,
  projectName: projectMeta.projectName,
  projectUuid: projectMeta.projectUuid,
  engineVersion: projectMeta.engineVersion,
  hostMode: 'standalone-browser',
  packageName: 'spine-preview'
});

async function handleRequest(req, res) {
  const parsedUrl = new URL(req.url, 'http://127.0.0.1');
  const pathname = parsedUrl.pathname;

  // Built-in MCP (/mcp, /sse, /messages), Code-Mode (/api/code-mode), and Live Bridge (/api/bridge/*)
  try {
    const handled = await mcpModule.handleHttpRequest(req, res, parsedUrl);
    if (handled) return;
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err && err.message ? err.message : err) }));
    }
    return;
  }

  if (pathname === '/api/workspace-spines') {
    const items = scanWorkspaceSpines();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ root: WORKSPACE_ROOT, count: items.length, items }));
    return;
  }

  if (pathname === '/workspace-file') {
    const rel = parsedUrl.searchParams.get('path') || '';
    const resolved = path.resolve(WORKSPACE_ROOT, rel);
    if (!isInsideDir(resolved, WORKSPACE_ROOT)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    sendFile(res, resolved, true);
    return;
  }

  // Static files inside tools/spine-preview
  let safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  safeRel = decodeURIComponent(safeRel);
  const resolvedStatic = path.resolve(TOOL_DIR, safeRel);
  if (resolvedStatic !== TOOL_DIR && !isInsideDir(resolvedStatic, TOOL_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  sendFile(res, resolvedStatic, false);
}

function openBrowser(targetUrl) {
  const cmd = process.platform === 'win32'
    ? `start "" "${targetUrl}"`
    : process.platform === 'darwin'
      ? `open "${targetUrl}"`
      : `xdg-open "${targetUrl}"`;
  exec(cmd, () => {});
}

function startServer(port, retriesLeft, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && retriesLeft > 0) {
        startServer(port + 1, retriesLeft - 1, opts).then(resolve, reject);
        return;
      }
      if (opts.silent) {
        reject(err);
        return;
      }
      console.error('[spine-preview] Server error:', err.message);
      process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      activePort = typeof addr === 'object' && addr ? addr.port : port;
      const base = `http://127.0.0.1:${activePort}`;
      const identity = mcpModule.registerInstance();
      const scopedMcp = `${base}/mcp/${encodeURIComponent(identity.projectId)}`;
      if (!opts.silent) {
        console.log(`[spine-preview] Project ID:       ${identity.projectId} (${identity.instanceId})`);
        console.log(`[spine-preview] Web UI:           ${base}/`);
        console.log(`[spine-preview] MCP (HTTP):       ${base}/mcp`);
        console.log(`[spine-preview] MCP (Scoped):     ${scopedMcp}`);
        console.log(`[spine-preview] MCP (Legacy SSE): ${base}/sse`);
        console.log(`[spine-preview] Code-Mode API:    POST ${base}/api/code-mode`);
        console.log(`[spine-preview] Workspace root:   ${WORKSPACE_ROOT}`);
        console.log('[spine-preview] Press Ctrl+C to stop.');
        if (!noOpen && !opts.noOpen) openBrowser(`${base}/`);
      }
      resolve({ server, port: activePort, mcpModule, identity });
    });
  });
}

if (require.main === module) {
  startServer(requestedPort, 10).then(({ server }) => {
    const shutdown = () => {
      mcpModule.close();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('exit', () => {
      try { mcpModule.unregisterInstance(); } catch (_) {}
    });
  });
} else {
  module.exports = { startServer, scanWorkspaceSpines, mcpModule, WORKSPACE_ROOT };
}

/**
 * Cocos Creator 2.4.x Workspace Spine Scanner & Safe File Helper (Node 12 compatible).
 * Scans project `assets/` and `temp/` folders for Spine (.json/.skel + .atlas + textures)
 * without requiring an HTTP server.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const IMAGE_EXTS = new Set(['.png', '.webp', '.jpg', '.jpeg']);
const SCAN_ROOTS = ['assets', 'temp'];

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json',
  '.atlas': 'text/plain',
  '.txt': 'text/plain',
  '.skel': 'application/octet-stream'
};

function getExt(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.atlas.txt')) return '.atlas.txt';
  return path.extname(lower);
}

function getStem(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.atlas.txt')) return name.slice(0, -10);
  const ext = path.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

function normStem(name) {
  return getStem(name).toLowerCase().replace(/(-pro|-ess|-pma|_pma)$/i, '');
}

function isInsideDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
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
        return null;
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

function scanWorkspaceSpines(workspaceRoot, scanRoots) {
  const results = [];
  const roots = Array.isArray(scanRoots) && scanRoots.length > 0 ? scanRoots : SCAN_ROOTS;

  function walkDir(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }

    const files = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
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

    for (let s = 0; s < skels.length; s++) {
      const skel = skels[s];
      const skelType = skel.ext === '.skel' ? 'skel' : 'json';
      const ver = detectVersionQuick(skel.full, skelType);
      if (!ver) continue;

      const sStem = normStem(skel.name);
      let matchedAtlas = atlases.find((a) => normStem(a.name) === sStem);
      if (!matchedAtlas && atlases.length === 1) matchedAtlas = atlases[0];
      if (!matchedAtlas) continue;

      const relSkel = path.relative(workspaceRoot, skel.full).replace(/\\/g, '/');
      const relAtlas = path.relative(workspaceRoot, matchedAtlas.full).replace(/\\/g, '/');
      const relFolder = path.relative(workspaceRoot, dir).replace(/\\/g, '/');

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
          const relImg = path.relative(workspaceRoot, im.full).replace(/\\/g, '/');
          return {
            name: im.name,
            relPath: relImg,
            url: '/workspace-file?path=' + encodeURIComponent(relImg)
          };
        })
      });
    }
  }

  for (let i = 0; i < roots.length; i++) {
    const abs = path.join(workspaceRoot, roots[i]);
    if (fs.existsSync(abs)) walkDir(abs);
  }

  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function findSpineBundleForFilePath(workspaceRoot, filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!isInsideDir(resolved, workspaceRoot)) return null;
  const rel = path.relative(workspaceRoot, resolved).replace(/\\/g, '/').toLowerCase();
  const folder = path.relative(workspaceRoot, path.dirname(resolved)).replace(/\\/g, '/').toLowerCase();
  const items = scanWorkspaceSpines(workspaceRoot);
  // Exact skeleton / atlas / texture match first
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.relPath.toLowerCase() === rel) return it;
    if (it.atlasRelPath && it.atlasRelPath.toLowerCase() === rel) return it;
    if (Array.isArray(it.textures)) {
      for (let t = 0; t < it.textures.length; t++) {
        if (it.textures[t].relPath.toLowerCase() === rel) return it;
      }
    }
  }
  // Same folder fallback (e.g. selecting a folder containing 1 Spine asset)
  const inFolder = items.filter((it) => it.folder.toLowerCase() === folder || it.folder.toLowerCase() === rel);
  if (inFolder.length === 1) return inFolder[0];
  return null;
}

function resolveSafeWorkspaceFile(workspaceRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('Missing relative workspace path');
  }
  const resolved = path.isAbsolute(relPath)
    ? path.resolve(relPath)
    : path.resolve(workspaceRoot, relPath);
  if (!isInsideDir(resolved, workspaceRoot)) {
    throw new Error('Forbidden path outside workspace root: ' + relPath);
  }
  return resolved;
}

function getMimeType(filePath) {
  return MIME_BY_EXT[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

module.exports = {
  scanWorkspaceSpines,
  findSpineBundleForFilePath,
  resolveSafeWorkspaceFile,
  isInsideDir,
  getMimeType
};

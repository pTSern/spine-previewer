/**
 * SpineFileLoader — Drag & Drop, Folder Scanner, Asset Grouping & Auto Version Detection
 * Supports Spine 3.5 - 4.3 (.json, .skel, .atlas, .atlas.txt, .txt, multi-page .png/.webp/.jpg)
 */
(function (global) {
  'use strict';

  var SUPPORTED_RUNTIMES = ['3.5', '3.6', '3.7', '3.8', '4.0', '4.1', '4.2', '4.3'];
  var IMAGE_EXTS = ['.png', '.webp', '.jpg', '.jpeg'];
  var IGNORED_EXTS = ['.meta', '.bak', '.map', '.ds_store', '.db', '.md', '.ts', '.js', '.fire', '.prefab'];

  function getExt(filename) {
    var lower = String(filename || '').toLowerCase();
    if (lower.endsWith('.atlas.txt')) return '.atlas.txt';
    var idx = lower.lastIndexOf('.');
    return idx >= 0 ? lower.slice(idx) : '';
  }

  function getDir(filepath) {
    var norm = String(filepath || '').replace(/\\/g, '/');
    var idx = norm.lastIndexOf('/');
    return idx >= 0 ? norm.slice(0, idx) : '';
  }

  function getBaseName(filepath) {
    var norm = String(filepath || '').replace(/\\/g, '/');
    var idx = norm.lastIndexOf('/');
    return idx >= 0 ? norm.slice(idx + 1) : norm;
  }

  function getStem(filename) {
    var base = getBaseName(filename);
    var lower = base.toLowerCase();
    if (lower.endsWith('.atlas.txt')) return base.slice(0, -10);
    var idx = base.lastIndexOf('.');
    return idx >= 0 ? base.slice(0, idx) : base;
  }

  function normalizeStem(filename) {
    return getStem(filename)
      .toLowerCase()
      .replace(/(-pro|-ess|-pma|_pma)$/i, '');
  }

  function shouldIgnoreFile(name) {
    var lower = String(name || '').toLowerCase();
    if (!lower || lower.startsWith('.')) return true;
    if (lower === 'thumbs.db' || lower === 'desktop.ini' || lower === 'package.json' || lower === 'package-lock.json' || lower === 'tsconfig.json' || lower === 'jsconfig.json' || lower === 'project.json') {
      return true;
    }
    for (var i = 0; i < IGNORED_EXTS.length; i++) {
      if (lower.endsWith(IGNORED_EXTS[i])) return true;
    }
    return false;
  }

  /**
   * Maps any raw Spine version string (e.g. "3.8.79", "4.2.11", "4.1.0-beta") to a supported runtime key.
   */
  function normalizeRuntimeVersion(rawVersion) {
    if (!rawVersion || typeof rawVersion !== 'string') {
      return { runtimeVersion: '3.8', exact: false, fallback: true };
    }
    var m = rawVersion.trim().match(/^(\d+)\.(\d+)/);
    if (!m) {
      return { runtimeVersion: '3.8', exact: false, fallback: true };
    }
    var major = parseInt(m[1], 10);
    var minor = parseInt(m[2], 10);
    var key = major + '.' + minor;
    if (SUPPORTED_RUNTIMES.indexOf(key) !== -1) {
      return { runtimeVersion: key, exact: true, fallback: false };
    }
    if (major < 3 || (major === 3 && minor < 5)) {
      return { runtimeVersion: '3.5', exact: false, fallback: true };
    }
    if (major === 3 && minor > 8) {
      return { runtimeVersion: '3.8', exact: false, fallback: true };
    }
    if (major === 4 && minor > 3) {
      return { runtimeVersion: '4.3', exact: false, fallback: true };
    }
    if (major > 4) {
      return { runtimeVersion: '4.3', exact: false, fallback: true };
    }
    return { runtimeVersion: '3.8', exact: false, fallback: true };
  }

  /**
   * Quickly checks if JSON text looks like a Spine skeleton JSON.
   */
  function isSpineJsonText(text) {
    if (!text || typeof text !== 'string') return false;
    var trimmed = text.trim();
    if (trimmed[0] !== '{') return false;
    // Fast check before full JSON parse
    var head = trimmed.slice(0, 8192);
    if (/"skeleton"\s*:/.test(head) || /"bones"\s*:\s*\[/.test(head)) {
      return true;
    }
    try {
      var parsed = JSON.parse(trimmed);
      return !!(parsed && typeof parsed === 'object' && (parsed.skeleton || Array.isArray(parsed.bones) || parsed.animations));
    } catch (_) {
      return false;
    }
  }

  /**
   * Detects Spine version from a JSON skeleton text.
   * Priority:
   *  1. skeleton.spine field in JSON
   *  2. Structural heuristics (4.2 physics, 4.x curve/rotate format, 3.8 array skins vs 3.7 object skins)
   */
  function detectJsonVersion(text) {
    var rawVersion = null;
    var parsed = null;
    try {
      var head = text.slice(0, 12000);
      var fastMatch = head.match(/"spine"\s*:\s*"([^"]+)"/);
      if (fastMatch && fastMatch[1]) {
        rawVersion = fastMatch[1].trim();
      }
      if (!rawVersion) {
        parsed = JSON.parse(text);
        if (parsed && parsed.skeleton && typeof parsed.skeleton.spine === 'string') {
          rawVersion = parsed.skeleton.spine.trim();
        }
      }
    } catch (_) {
      // Ignore parse errors here; runtime will report detailed error
    }

    if (rawVersion) {
      var mapped = normalizeRuntimeVersion(rawVersion);
      return {
        rawVersion: rawVersion,
        runtimeVersion: mapped.runtimeVersion,
        source: 'json-header',
        exact: mapped.exact
      };
    }

    // Heuristic fallback when "spine" version field is missing
    try {
      if (!parsed) parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.physics) && parsed.physics.length > 0) {
          return { rawVersion: '4.2 (inferred)', runtimeVersion: '4.2', source: 'heuristic', exact: false };
        }
        // Check animation rotate/curve format: 4.x uses "value" on rotate and array curves [cx1, cy1, cx2, cy2]
        if (parsed.animations) {
          var animKeys = Object.keys(parsed.animations);
          for (var i = 0; i < animKeys.length; i++) {
            var anim = parsed.animations[animKeys[i]];
            if (anim && anim.bones) {
              var boneKeys = Object.keys(anim.bones);
              for (var j = 0; j < boneKeys.length; j++) {
                var bt = anim.bones[boneKeys[j]];
                if (bt && Array.isArray(bt.rotate) && bt.rotate.length > 0) {
                  var kf = bt.rotate[0];
                  if (kf && typeof kf.value === 'number' && typeof kf.angle === 'undefined') {
                    return { rawVersion: '4.0 (inferred)', runtimeVersion: '4.0', source: 'heuristic', exact: false };
                  }
                  if (kf && typeof kf.angle === 'number') {
                    var inferred3x = Array.isArray(parsed.skins) ? '3.8' : '3.7';
                    return { rawVersion: inferred3x + ' (inferred)', runtimeVersion: inferred3x, source: 'heuristic', exact: false };
                  }
                }
              }
            }
          }
        }
        if (Array.isArray(parsed.skins)) {
          return { rawVersion: '3.8 (inferred)', runtimeVersion: '3.8', source: 'heuristic', exact: false };
        }
        if (parsed.skins && typeof parsed.skins === 'object') {
          return { rawVersion: '3.7 (inferred)', runtimeVersion: '3.7', source: 'heuristic', exact: false };
        }
      }
    } catch (_) {}

    return { rawVersion: 'unknown', runtimeVersion: '3.8', source: 'fallback', exact: false };
  }

  /**
   * Detects Spine version from a binary .skel ArrayBuffer.
   * - Spine 4.x binary header: [int32 lowHash][int32 highHash][varint string version]
   * - Spine 3.x binary header: [varint string hash][varint string version]
   */
  function detectSkelVersion(buffer) {
    var bytes = new Uint8Array(buffer);
    if (bytes.length < 4) {
      return { rawVersion: 'unknown', runtimeVersion: '3.8', source: 'fallback', exact: false };
    }

    function readVarInt(state) {
      if (state.offset >= bytes.length) return -1;
      var b = bytes[state.offset++];
      var result = b & 0x7f;
      if ((b & 0x80) !== 0 && state.offset < bytes.length) {
        b = bytes[state.offset++];
        result |= (b & 0x7f) << 7;
        if ((b & 0x80) !== 0 && state.offset < bytes.length) {
          b = bytes[state.offset++];
          result |= (b & 0x7f) << 14;
          if ((b & 0x80) !== 0 && state.offset < bytes.length) {
            b = bytes[state.offset++];
            result |= (b & 0x7f) << 21;
            if ((b & 0x80) !== 0 && state.offset < bytes.length) {
              b = bytes[state.offset++];
              result |= (b & 0x7f) << 28;
            }
          }
        }
      }
      return result;
    }

    function readSpineString(state) {
      var charCount = readVarInt(state);
      if (charCount <= 0) return charCount === 0 ? null : '';
      var len = charCount - 1;
      if (len === 0) return '';
      if (len > 128 || state.offset + len > bytes.length) return null;
      var str = '';
      for (var i = 0; i < len; i++) {
        var c = bytes[state.offset++];
        if (c < 32 || c > 126) return null;
        str += String.fromCharCode(c);
      }
      return str;
    }

    var versionPattern = /^([234]\.\d+(?:\.\d+)?(?:-[\w.]+)?)$/;

    // 1. Try 4.x header (8-byte hash + string version)
    if (bytes.length > 10) {
      var st4 = { offset: 8 };
      var v4 = readSpineString(st4);
      if (v4 && versionPattern.test(v4)) {
        var m4 = normalizeRuntimeVersion(v4);
        return { rawVersion: v4, runtimeVersion: m4.runtimeVersion, source: 'skel-4x-header', exact: m4.exact };
      }
    }

    // 2. Try 3.x header (string hash + string version)
    var st3 = { offset: 0 };
    readSpineString(st3);
    var v3 = readSpineString(st3);
    if (v3 && versionPattern.test(v3)) {
      var m3 = normalizeRuntimeVersion(v3);
      return { rawVersion: v3, runtimeVersion: m3.runtimeVersion, source: 'skel-3x-header', exact: m3.exact };
    }

    // 3. Fallback ASCII scan in first 160 bytes
    var ascii = '';
    var limit = Math.min(bytes.length, 160);
    for (var k = 0; k < limit; k++) {
      var ch = bytes[k];
      ascii += (ch >= 32 && ch <= 126) ? String.fromCharCode(ch) : ' ';
    }
    var scanMatch = ascii.match(/\b((?:3\.[5-9]|4\.[0-3])\.\d+(?:\.\d+)?)\b/);
    if (scanMatch && scanMatch[1]) {
      var ms = normalizeRuntimeVersion(scanMatch[1]);
      return { rawVersion: scanMatch[1], runtimeVersion: ms.runtimeVersion, source: 'skel-scan', exact: ms.exact };
    }

    return { rawVersion: 'unknown (.skel)', runtimeVersion: '3.8', source: 'fallback', exact: false };
  }

  /**
   * Validates whether text content is a Spine TextureAtlas file.
   */
  function isAtlasText(text) {
    if (!text || typeof text !== 'string') return false;
    var sample = text.slice(0, 4096);
    var hasHeader = /(?:^|\n)\s*(?:size|format|filter|repeat|pma)\s*:/i.test(sample);
    var hasRegion = /(?:^|\n)\s*(?:xy|bounds|rotate|orig|index)\s*:/i.test(sample);
    return hasHeader || hasRegion;
  }

  /**
   * Parses page image filenames and PMA flag from a Spine .atlas text (3.x and 4.x).
   */
  function parseAtlasMeta(atlasText) {
    var lines = String(atlasText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    var pages = [];
    var pma = false;
    var expectPage = true;

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      var trimmed = raw.trim();
      if (trimmed.length === 0) {
        expectPage = true;
        continue;
      }
      if (/^pma\s*:\s*true$/i.test(trimmed)) {
        pma = true;
      }
      if (expectPage) {
        if (trimmed.indexOf(':') === -1) {
          pages.push(trimmed);
          expectPage = false;
        }
      }
    }

    return { pages: pages, pma: pma };
  }

  /**
   * Recursively extracts File objects with relative paths from a DragEvent dataTransfer.
   */
  function extractDroppedFiles(dataTransfer) {
    var items = dataTransfer && dataTransfer.items;
    if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
      var entries = [];
      for (var i = 0; i < items.length; i++) {
        var entry = items[i].webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
      if (entries.length > 0) {
        return walkEntries(entries, '').then(function (list) {
          return list.filter(function (f) { return !shouldIgnoreFile(f.name); });
        });
      }
    }

    var files = (dataTransfer && dataTransfer.files) ? Array.from(dataTransfer.files) : [];
    return Promise.resolve(
      files
        .filter(function (f) { return !shouldIgnoreFile(f.name); })
        .map(function (f) {
          var rel = (f.webkitRelativePath && f.webkitRelativePath.length > 0) ? f.webkitRelativePath : f.name;
          return {
            file: f,
            name: f.name,
            path: rel.replace(/\\/g, '/'),
            ext: getExt(f.name)
          };
        })
    );
  }

  function walkEntries(entries, prefix) {
    var promises = entries.map(function (entry) {
      if (entry.isFile) {
        return new Promise(function (resolve) {
          entry.file(
            function (file) {
              var relPath = prefix ? (prefix + '/' + file.name) : file.name;
              resolve([{
                file: file,
                name: file.name,
                path: relPath.replace(/\\/g, '/'),
                ext: getExt(file.name)
              }]);
            },
            function () { resolve([]); }
          );
        });
      }
      if (entry.isDirectory) {
        return readAllDirectoryEntries(entry.createReader()).then(function (children) {
          var nextPrefix = prefix ? (prefix + '/' + entry.name) : entry.name;
          return walkEntries(children, nextPrefix);
        });
      }
      return Promise.resolve([]);
    });

    return Promise.all(promises).then(function (nested) {
      var out = [];
      for (var i = 0; i < nested.length; i++) {
        for (var j = 0; j < nested[i].length; j++) {
          out.push(nested[i][j]);
        }
      }
      return out;
    });
  }

  function readAllDirectoryEntries(reader) {
    return new Promise(function (resolve) {
      var collected = [];
      function readNext() {
        reader.readEntries(
          function (batch) {
            if (!batch || batch.length === 0) {
              resolve(collected);
            } else {
              for (var i = 0; i < batch.length; i++) collected.push(batch[i]);
              readNext();
            }
          },
          function () { resolve(collected); }
        );
      }
      readNext();
    });
  }

  function wrapFileList(fileList) {
    var files = Array.from(fileList || []);
    return files
      .filter(function (f) { return !shouldIgnoreFile(f.name); })
      .map(function (f) {
        var rel = (f.webkitRelativePath && f.webkitRelativePath.length > 0) ? f.webkitRelativePath : f.name;
        return {
          file: f,
          name: f.name,
          path: rel.replace(/\\/g, '/'),
          ext: getExt(f.name)
        };
      });
  }

  function readFileAsText(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsText(file);
    });
  }

  function readFileAsArrayBuffer(file) {
    if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsArrayBuffer(file);
    });
  }

  /**
   * Classifies a batch of file entries into Spine skeletons, atlases, and images,
   * then pairs them into loadable Spine bundles.
   */
  function analyzeFileEntries(entries) {
    var skeletons = [];
    var atlases = [];
    var images = [];
    var ignored = [];

    var tasks = entries.map(function (entry) {
      var ext = entry.ext;
      if (IMAGE_EXTS.indexOf(ext) !== -1) {
        images.push(entry);
        return Promise.resolve();
      }
      if (ext === '.atlas' || ext === '.atlas.txt' || ext === '.txt') {
        return readFileAsText(entry.file).then(function (text) {
          if (ext === '.atlas' || ext === '.atlas.txt' || isAtlasText(text)) {
            var meta = parseAtlasMeta(text);
            atlases.push({
              entry: entry,
              text: text,
              pages: meta.pages,
              pma: meta.pma,
              dir: getDir(entry.path),
              stem: normalizeStem(entry.name)
            });
          } else {
            ignored.push(entry);
          }
        });
      }
      if (ext === '.json') {
        return readFileAsText(entry.file).then(function (text) {
          if (isSpineJsonText(text)) {
            var ver = detectJsonVersion(text);
            skeletons.push({
              entry: entry,
              type: 'json',
              text: text,
              buffer: null,
              version: ver,
              dir: getDir(entry.path),
              stem: normalizeStem(entry.name)
            });
          } else {
            ignored.push(entry);
          }
        });
      }
      if (ext === '.skel') {
        return readFileAsArrayBuffer(entry.file).then(function (buf) {
          var ver = detectSkelVersion(buf);
          skeletons.push({
            entry: entry,
            type: 'skel',
            text: null,
            buffer: buf,
            version: ver,
            dir: getDir(entry.path),
            stem: normalizeStem(entry.name)
          });
        });
      }
      ignored.push(entry);
      return Promise.resolve();
    });

    return Promise.all(tasks).then(function () {
      var bundles = skeletons.map(function (skel, index) {
        var matchedAtlas = matchAtlasForSkeleton(skel, atlases);
        var pageImages = {};
        var missingPages = [];
        var matchedImageList = [];
        var autoPma = false;

        if (matchedAtlas) {
          autoPma = matchedAtlas.pma || /[-_]pma\b/i.test(matchedAtlas.entry.name);
          var pages = matchedAtlas.pages;
          for (var p = 0; p < pages.length; p++) {
            var pageName = pages[p];
            var imgEntry = matchImageForPage(pageName, matchedAtlas.dir, skel.dir, images, pages.length);
            if (imgEntry) {
              pageImages[pageName] = imgEntry;
              matchedImageList.push(imgEntry);
              if (/[-_]pma\b/i.test(imgEntry.name)) autoPma = true;
            } else {
              missingPages.push(pageName);
            }
          }
        }

        return {
          id: skel.entry.path + '#' + index,
          name: getStem(skel.entry.name),
          folder: skel.dir,
          skeleton: skel,
          skeletonName: skel.entry.name,
          skeletonType: skel.type,
          rawVersion: skel.version.rawVersion,
          runtimeVersion: skel.version.runtimeVersion,
          versionSource: skel.version.source,
          atlas: matchedAtlas,
          atlasName: matchedAtlas ? matchedAtlas.entry.name : null,
          atlasPages: matchedAtlas ? matchedAtlas.pages : [],
          pageImages: pageImages,
          matchedImages: matchedImageList,
          missingPages: missingPages,
          autoPma: autoPma,
          ready: !!(matchedAtlas && matchedAtlas.pages.length > 0 && missingPages.length === 0)
        };
      });

      bundles.sort(function (a, b) {
        if (a.ready !== b.ready) return a.ready ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      return {
        bundles: bundles,
        skeletons: skeletons,
        atlases: atlases,
        images: images,
        ignored: ignored
      };
    });
  }

  function matchAtlasForSkeleton(skel, atlases) {
    if (!atlases.length) return null;
    var i;
    // 1. Same dir + exact normalized stem
    for (i = 0; i < atlases.length; i++) {
      if (atlases[i].dir === skel.dir && atlases[i].stem === skel.stem) return atlases[i];
    }
    // 2. Same dir + only 1 atlas in that dir
    var sameDir = atlases.filter(function (a) { return a.dir === skel.dir; });
    if (sameDir.length === 1) return sameDir[0];
    // 3. Same dir + prefix overlap
    for (i = 0; i < sameDir.length; i++) {
      if (skel.stem.indexOf(sameDir[i].stem) === 0 || sameDir[i].stem.indexOf(skel.stem) === 0) {
        return sameDir[i];
      }
    }
    // 4. Global exact normalized stem
    for (i = 0; i < atlases.length; i++) {
      if (atlases[i].stem === skel.stem) return atlases[i];
    }
    // 5. Only 1 atlas overall
    if (atlases.length === 1) return atlases[0];
    return null;
  }

  function matchImageForPage(pageName, atlasDir, skelDir, images, totalPages) {
    if (!images.length) return null;
    var targetNorm = String(pageName || '').replace(/\\/g, '/').toLowerCase();
    var targetBase = getBaseName(targetNorm);
    var targetStem = normalizeStem(targetBase);
    var preferredDir = atlasDir || skelDir;

    var i, img, imgPathLower, imgBaseLower;

    // 1. Exact relative path from atlasDir
    if (preferredDir) {
      var expectedRel = (preferredDir + '/' + targetNorm).toLowerCase();
      for (i = 0; i < images.length; i++) {
        if (images[i].path.toLowerCase() === expectedRel) return images[i];
      }
    }

    // 2. Same dir + exact basename
    for (i = 0; i < images.length; i++) {
      img = images[i];
      if (getDir(img.path) === preferredDir && img.name.toLowerCase() === targetBase) {
        return img;
      }
    }

    // 3. Any dir + exact suffix path match
    for (i = 0; i < images.length; i++) {
      imgPathLower = images[i].path.toLowerCase();
      if (imgPathLower === targetNorm || imgPathLower.endsWith('/' + targetNorm)) {
        return images[i];
      }
    }

    // 4. Any dir + exact basename match
    for (i = 0; i < images.length; i++) {
      imgBaseLower = images[i].name.toLowerCase();
      if (imgBaseLower === targetBase) return images[i];
    }

    // 5. Same dir + normalized stem (e.g. png vs webp or -pma)
    for (i = 0; i < images.length; i++) {
      img = images[i];
      if (getDir(img.path) === preferredDir && normalizeStem(img.name) === targetStem) {
        return img;
      }
    }

    // 6. Any dir + normalized stem
    for (i = 0; i < images.length; i++) {
      if (normalizeStem(images[i].name) === targetStem) return images[i];
    }

    // 7. Single-page fallback: if atlas only needs 1 image and there's only 1 image in dir (or overall)
    if (totalPages === 1) {
      var dirImgs = images.filter(function (im) { return getDir(im.path) === preferredDir; });
      if (dirImgs.length === 1) return dirImgs[0];
      if (images.length === 1) return images[0];
    }

    return null;
  }

  /**
   * Loads an HTMLImageElement from either a File/Blob or a URL string.
   */
  function loadImageFromEntry(imgEntry) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      var objectUrl = null;
      img.onload = function () {
        resolve({ image: img, objectUrl: objectUrl });
      };
      img.onerror = function () {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        reject(new Error('Failed to decode texture image: ' + (imgEntry.name || imgEntry.url)));
      };
      if (imgEntry.file) {
        objectUrl = URL.createObjectURL(imgEntry.file);
        img.src = objectUrl;
      } else if (imgEntry.url) {
        img.src = imgEntry.url;
      } else {
        reject(new Error('Invalid image entry'));
      }
    });
  }

  /**
   * Builds a loadable bundle directly from a server-provided OR Cocos host-bridge workspace item.
   * When hosted inside Cocos Creator 2.4.x (`__SPINE_HOST_BRIDGE__`), reads files directly via
   * local fs/IPC as Blobs (zero HTTP server needed and zero WebGL CORS taint).
   */
  function fetchWorkspaceBundle(item, cacheBust) {
    var hostBridge = global.__SPINE_HOST_BRIDGE__;
    var useHostBridge = !!(hostBridge && typeof hostBridge.readWorkspaceFile === 'function');
    var bust = cacheBust ? ('&_t=' + Date.now()) : '';

    var skelFetch = useHostBridge
      ? hostBridge.readWorkspaceFile(item.relPath, item.skeletonType === 'skel' ? 'arrayBuffer' : 'text')
      : fetch(item.skeletonUrl + bust, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status + ' loading ' + item.skeletonName);
        return item.skeletonType === 'skel' ? r.arrayBuffer() : r.text();
      });

    var atlasFetch = useHostBridge
      ? hostBridge.readWorkspaceFile(item.atlasRelPath, 'text')
      : fetch(item.atlasUrl + bust, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status + ' loading ' + item.atlasName);
        return r.text();
      });

    var texturesFetch = useHostBridge
      ? Promise.all((item.textures || []).map(function (t) {
        return hostBridge.readWorkspaceFile(t.relPath, 'blob').then(function (blob) {
          return { name: t.name, path: t.relPath || t.name, file: blob };
        });
      }))
      : Promise.resolve((item.textures || []).map(function (t) {
        return { name: t.name, path: t.relPath || t.name, url: t.url + bust };
      }));

    return Promise.all([skelFetch, atlasFetch, texturesFetch]).then(function (res) {
      var skelData = res[0];
      var atlasText = res[1];
      var serverImages = res[2];
      var ver = item.skeletonType === 'skel'
        ? detectSkelVersion(skelData)
        : detectJsonVersion(skelData);
      var atlasMeta = parseAtlasMeta(atlasText);
      var pageImages = {};
      var missingPages = [];
      var autoPma = atlasMeta.pma || /[-_]pma\b/i.test(item.atlasName);

      for (var i = 0; i < atlasMeta.pages.length; i++) {
        var pageName = atlasMeta.pages[i];
        var matched = matchImageForPage(pageName, '', '', serverImages, atlasMeta.pages.length);
        if (matched) {
          pageImages[pageName] = matched;
          if (/[-_]pma\b/i.test(matched.name)) autoPma = true;
        } else {
          missingPages.push(pageName);
        }
      }

      return {
        id: 'ws:' + item.relPath,
        name: item.name,
        folder: item.folder,
        _workspaceItem: item,
        skeleton: {
          entry: { name: item.skeletonName, path: item.relPath },
          type: item.skeletonType,
          text: item.skeletonType === 'json' ? skelData : null,
          buffer: item.skeletonType === 'skel' ? skelData : null,
          version: ver
        },
        skeletonName: item.skeletonName,
        skeletonType: item.skeletonType,
        rawVersion: ver.rawVersion,
        runtimeVersion: ver.runtimeVersion,
        versionSource: ver.source,
        atlas: {
          entry: { name: item.atlasName, path: item.atlasRelPath },
          text: atlasText,
          pages: atlasMeta.pages,
          pma: atlasMeta.pma
        },
        atlasName: item.atlasName,
        atlasPages: atlasMeta.pages,
        pageImages: pageImages,
        matchedImages: Object.keys(pageImages).map(function (k) { return pageImages[k]; }),
        missingPages: missingPages,
        autoPma: autoPma,
        ready: atlasMeta.pages.length > 0 && missingPages.length === 0
      };
    });
  }

  global.SpineFileLoader = {
    SUPPORTED_RUNTIMES: SUPPORTED_RUNTIMES,
    normalizeRuntimeVersion: normalizeRuntimeVersion,
    detectJsonVersion: detectJsonVersion,
    detectSkelVersion: detectSkelVersion,
    isSpineJsonText: isSpineJsonText,
    isAtlasText: isAtlasText,
    parseAtlasMeta: parseAtlasMeta,
    extractDroppedFiles: extractDroppedFiles,
    wrapFileList: wrapFileList,
    analyzeFileEntries: analyzeFileEntries,
    loadImageFromEntry: loadImageFromEntry,
    fetchWorkspaceBundle: fetchWorkspaceBundle,
    getExt: getExt,
    getDir: getDir,
    getBaseName: getBaseName,
    getStem: getStem
  };
})(window);

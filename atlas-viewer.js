/**
 * SpineAtlasViewer — Interactive Atlas Image Preview + Optimized Background Pre-Baking Parts Engine
 *
 * Crash-proof & low-memory architecture for small to huge (795+ region) Spine skeletons:
 * - Background pre-baking via idle-sliced scheduler (<= 5ms/tick while on Animation/Atlas, boosted when Baked Parts is active)
 * - O(1) GPU memory: reuses a single scratch canvas with willReadFrequently; stores lightweight WebP/PNG Blob ObjectURLs (<= 144px) for grid thumbnails
 * - On-demand full-resolution extraction for Lightbox, single PNG download, and async chunked ZIP export
 * - Lazy progressive DOM grid rendering (IntersectionObserver batching — never inserts 800 DOM nodes in 1 frame)
 * - Lazy, async-chunked Contact Sheet with adaptive column count and strict 8192px / 32MP canvas safety bounds
 * - Strict lifecycle cleanup: revokes ObjectURLs and zeros canvas backing stores on reset/re-bake
 */
(function (global) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  var THUMB_MAX_DIM = 144;
  var GRID_PAGE_SIZE = 72;
  var MAX_SHEET_DIM = 8192;
  var MAX_SHEET_PIXELS = 30000000; // ~30 MP safe cap across Chromium/Edge/Firefox GPUs
  var PREBAKE_START_DELAY_MS = 350;
  var BG_BUDGET_MS = 5;    // gentle budget while user views Animation/Atlas
  var FG_BUDGET_MS = 14;   // boosted budget when user is actively on Baked Parts

  // Detect WebP canvas encoding support once (3-5x smaller & faster thumbnails than PNG)
  var THUMB_MIME = (function () {
    try {
      var c = document.createElement('canvas');
      c.width = 2; c.height = 2;
      var url = c.toDataURL('image/webp');
      if (url && url.indexOf('data:image/webp') === 0) return 'image/webp';
    } catch (_) {}
    return 'image/png';
  })();

  var scheduleIdle = typeof global.requestIdleCallback === 'function'
    ? function (fn) { return global.requestIdleCallback(fn, { timeout: 120 }); }
    : function (fn) { return setTimeout(function () { fn({ timeRemaining: function () { return BG_BUDGET_MS; } }); }, 16); };

  var cancelIdle = typeof global.cancelIdleCallback === 'function'
    ? function (id) { global.cancelIdleCallback(id); }
    : function (id) { clearTimeout(id); };

  function nextFrame() {
    return new Promise(function (resolve) {
      requestAnimationFrame(function () { resolve(); });
    });
  }

  // Reuse shared zero-dependency ZIP utilities from exporter.js when loaded
  var ZipUtils = global.SpineZipUtils || {};
  var buildZipBlob = ZipUtils.buildZipBlob;
  var canvasToBlobAsync = ZipUtils.canvasToBlobAsync;
  var sanitizeFilename = ZipUtils.sanitizeFilename;
  var triggerDownload = ZipUtils.triggerDownload;

  function releaseCanvas(c) {
    if (!c) return;
    c.width = 0;
    c.height = 0;
  }

  // =========================================================================
  // Region Extraction & Baking Math (Spine 3.5 – 4.3 Exact Rotation + Trim)
  // =========================================================================

  function getRegionDegrees(reg) {
    if (typeof reg.degrees === 'number') return ((reg.degrees % 360) + 360) % 360;
    return reg.rotate ? 90 : 0;
  }

  function normalizeRegionRect(reg, img) {
    var page = reg.page || {};
    var imgW = img ? (img.naturalWidth || img.width) : (page.width || 1);
    var imgH = img ? (img.naturalHeight || img.height) : (page.height || 1);
    var scaleX = (page.width && page.width > 0) ? (imgW / page.width) : 1;
    var scaleY = (page.height && page.height > 0) ? (imgH / page.height) : 1;

    var deg = getRegionDegrees(reg);
    var uprightW = Math.max(1, Math.round((reg.width || 1) * scaleX));
    var uprightH = Math.max(1, Math.round((reg.height || 1) * scaleY));
    var packedW = (deg === 90 || deg === 270) ? uprightH : uprightW;
    var packedH = (deg === 90 || deg === 270) ? uprightW : uprightH;

    var sx = Math.round((reg.x || 0) * scaleX);
    var sy = Math.round((reg.y || 0) * scaleY);
    var origW = Math.max(uprightW, Math.round((reg.originalWidth || reg.width || 1) * scaleX));
    var origH = Math.max(uprightH, Math.round((reg.originalHeight || reg.height || 1) * scaleY));
    var offX = Math.round((reg.offsetX || 0) * scaleX);
    var offY = Math.round((reg.offsetY || 0) * scaleY);

    return {
      name: reg.name,
      pageName: page.name || '',
      index: (typeof reg.index === 'number') ? reg.index : -1,
      degrees: deg,
      sx: sx,
      sy: sy,
      packedW: packedW,
      packedH: packedH,
      uprightW: uprightW,
      uprightH: uprightH,
      origW: origW,
      origH: origH,
      offsetX: offX,
      offsetY: offY,
      raw: reg
    };
  }

  function unpremultiplyCanvas(canvas, ctx) {
    var w = canvas.width, h = canvas.height;
    if (w <= 0 || h <= 0) return;
    var c2d = ctx || canvas.getContext('2d', { willReadFrequently: true });
    var imgData = c2d.getImageData(0, 0, w, h);
    var d = imgData.data;
    for (var i = 0; i < d.length; i += 4) {
      var a = d[i + 3];
      if (a > 0 && a < 255) {
        var inv = 255 / a;
        d[i] = Math.min(255, Math.round(d[i] * inv));
        d[i + 1] = Math.min(255, Math.round(d[i + 1] * inv));
        d[i + 2] = Math.min(255, Math.round(d[i + 2] * inv));
      }
    }
    c2d.putImageData(imgData, 0, 0);
  }

  function applyTintToCanvas(canvas, ctx, color) {
    if (!color) return;
    if (Math.abs(color.r - 1) < 0.004 && Math.abs(color.g - 1) < 0.004 &&
        Math.abs(color.b - 1) < 0.004 && Math.abs(color.a - 1) < 0.004) {
      return;
    }
    var c2d = ctx || canvas.getContext('2d', { willReadFrequently: true });
    var imgData = c2d.getImageData(0, 0, canvas.width, canvas.height);
    var d = imgData.data;
    for (var i = 0; i < d.length; i += 4) {
      d[i] = Math.round(d[i] * color.r);
      d[i + 1] = Math.round(d[i + 1] * color.g);
      d[i + 2] = Math.round(d[i + 2] * color.b);
      d[i + 3] = Math.round(d[i + 3] * color.a);
    }
    c2d.putImageData(imgData, 0, 0);
  }

  /**
   * Renders an upright Spine atlas region into a provided (or newly created) canvas.
   * Supports optional maxDim downscaling BEFORE un-PMA so thumbnails run ~40x faster with O(1) memory!
   */
  function drawRegionOntoCanvas(info, img, opts, reusableCanvas, reusableMaskCanvas) {
    opts = opts || {};
    var useOriginal = !!opts.originalBounds;
    var fullW = Math.max(1, useOriginal ? info.origW : info.uprightW);
    var fullH = Math.max(1, useOriginal ? info.origH : info.uprightH);
    var maxDim = opts.maxDim || 0;

    // Fast path when no mesh clipping: downscale directly during drawImage!
    var hasMesh = !!(opts.meshAttachment && opts.meshAttachment.regionUVs && opts.meshAttachment.triangles);
    var scale = 1;
    if (maxDim > 0 && !hasMesh && (fullW > maxDim || fullH > maxDim)) {
      scale = Math.min(maxDim / fullW, maxDim / fullH);
    }

    var cw = Math.max(1, Math.round(fullW * scale));
    var ch = Math.max(1, Math.round(fullH * scale));
    var dx = (useOriginal ? info.offsetX : 0) * scale;
    var dy = (useOriginal ? Math.max(0, info.origH - info.offsetY - info.uprightH) : 0) * scale;
    var drawUprightW = info.uprightW * scale;
    var drawUprightH = info.uprightH * scale;
    var drawPackedW = (info.degrees === 90 || info.degrees === 270) ? drawUprightH : drawUprightW;
    var drawPackedH = (info.degrees === 90 || info.degrees === 270) ? drawUprightW : drawUprightH;

    var canvas = reusableCanvas || document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = scale < 1;

    ctx.save();
    if (info.degrees === 90) {
      ctx.translate(dx + drawUprightW, dy);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(img, info.sx, info.sy, info.packedW, info.packedH, 0, 0, drawPackedW, drawPackedH);
    } else if (info.degrees === 180) {
      ctx.translate(dx + drawUprightW, dy + drawUprightH);
      ctx.rotate(Math.PI);
      ctx.drawImage(img, info.sx, info.sy, info.packedW, info.packedH, 0, 0, drawPackedW, drawPackedH);
    } else if (info.degrees === 270) {
      ctx.translate(dx, dy + drawUprightH);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(img, info.sx, info.sy, info.packedW, info.packedH, 0, 0, drawPackedW, drawPackedH);
    } else {
      ctx.drawImage(img, info.sx, info.sy, info.packedW, info.packedH, dx, dy, drawUprightW, drawUprightH);
    }
    ctx.restore();

    var outCanvas = canvas;
    var outCtx = ctx;
    var outLogicalW = fullW;
    var outLogicalH = fullH;

    // Optional Mesh UV triangle clipping (clamped to safe max size)
    if (hasMesh) {
      var masked = maskCanvasWithMeshUVs(canvas, info, opts.meshAttachment, useOriginal, maxDim, reusableMaskCanvas);
      if (masked) {
        outCanvas = masked.canvas;
        outCtx = masked.ctx;
        outLogicalW = masked.logicalW;
        outLogicalH = masked.logicalH;
      }
    }

    if (opts.unPma) {
      unpremultiplyCanvas(outCanvas, outCtx);
    }

    if (opts.tintColor) {
      applyTintToCanvas(outCanvas, outCtx, opts.tintColor);
    }

    return {
      canvas: outCanvas,
      logicalW: outLogicalW,
      logicalH: outLogicalH
    };
  }

  function maskCanvasWithMeshUVs(srcCanvas, info, meshAtt, useOriginal, maxDim, reusableOut) {
    var ruvs = meshAtt.regionUVs;
    var tris = meshAtt.triangles;
    if (!ruvs || !tris || tris.length < 3) return null;

    var fullW = info.origW;
    var fullH = info.origH;
    var offX = useOriginal ? 0 : info.offsetX;
    var offY = useOriginal ? 0 : Math.max(0, info.origH - info.offsetY - info.uprightH);

    // Find tight mesh UV bounds first so we allocate only what we need
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var t = 0; t < tris.length; t += 3) {
      var i0 = tris[t] * 2, i1 = tris[t + 1] * 2, i2 = tris[t + 2] * 2;
      var x0 = ruvs[i0] * fullW - offX, y0 = ruvs[i0 + 1] * fullH - offY;
      var x1 = ruvs[i1] * fullW - offX, y1 = ruvs[i1 + 1] * fullH - offY;
      var x2 = ruvs[i2] * fullW - offX, y2 = ruvs[i2 + 1] * fullH - offY;
      minX = Math.min(minX, x0, x1, x2);
      minY = Math.min(minY, y0, y1, y2);
      maxX = Math.max(maxX, x0, x1, x2);
      maxY = Math.max(maxY, y0, y1, y2);
    }

    var cx0 = 0, cy0 = 0, logicalW = srcCanvas.width, logicalH = srcCanvas.height;
    if (!useOriginal && isFinite(minX) && maxX > minX + 1 && maxY > minY + 1) {
      cx0 = Math.max(0, Math.floor(minX) - 1);
      cy0 = Math.max(0, Math.floor(minY) - 1);
      var cx1 = Math.min(srcCanvas.width, Math.ceil(maxX) + 1);
      var cy1 = Math.min(srcCanvas.height, Math.ceil(maxY) + 1);
      if (cx1 - cx0 > 1 && cy1 - cy0 > 1) {
        logicalW = cx1 - cx0;
        logicalH = cy1 - cy0;
      }
    }

    var sc = 1;
    if (maxDim > 0 && (logicalW > maxDim || logicalH > maxDim)) {
      sc = Math.min(maxDim / logicalW, maxDim / logicalH);
    }

    var out = reusableOut || document.createElement('canvas');
    out.width = Math.max(1, Math.round(logicalW * sc));
    out.height = Math.max(1, Math.round(logicalH * sc));
    var ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = sc < 1;

    ctx.save();
    ctx.scale(sc, sc);
    ctx.translate(-cx0, -cy0);
    ctx.beginPath();
    for (var k = 0; k < tris.length; k += 3) {
      var a0 = tris[k] * 2, a1 = tris[k + 1] * 2, a2 = tris[k + 2] * 2;
      ctx.moveTo(ruvs[a0] * fullW - offX, ruvs[a0 + 1] * fullH - offY);
      ctx.lineTo(ruvs[a1] * fullW - offX, ruvs[a1 + 1] * fullH - offY);
      ctx.lineTo(ruvs[a2] * fullW - offX, ruvs[a2 + 1] * fullH - offY);
      ctx.closePath();
    }
    ctx.clip();
    ctx.drawImage(srcCanvas, 0, 0);
    ctx.restore();

    return { canvas: out, ctx: ctx, logicalW: logicalW, logicalH: logicalH };
  }

  function drawCheckerBg(ctx, w, h, tileSize, colA, colB, ox, oy) {
    var sz = tileSize || 12;
    var startX = ox || 0;
    var startY = oy || 0;
    ctx.fillStyle = colA || '#20242d';
    ctx.fillRect(startX, startY, w, h);
    ctx.fillStyle = colB || '#292e3a';
    var endX = startX + w;
    var endY = startY + h;
    for (var y = startY, row = 0; y < endY; y += sz, row++) {
      var offset = (row % 2) * sz;
      for (var x = startX + offset; x < endX; x += sz * 2) {
        ctx.fillRect(x, y, Math.min(sz, endX - x), Math.min(sz, endY - y));
      }
    }
  }

  // =========================================================================
  // SpineAtlasViewer Controller
  // =========================================================================

  function SpineAtlasViewer(engine, callbacks) {
    this.engine = engine;
    this.callbacks = callbacks || {};

    this.pages = [];
    this.pageByName = {};
    this.allRegions = [];
    this.regionUsage = {};
    this.activePageIdx = 0;

    // Atlas canvas interaction state
    this.atlasScale = 1;
    this.atlasPanX = 0;
    this.atlasPanY = 0;
    this.atlasPanning = false;
    this.atlasDragMoved = false;
    this.atlasLastX = 0;
    this.atlasLastY = 0;
    this.atlasBg = 'checker';
    this.showBoxes = true;
    this.showLabels = true;
    this.showUnused = true;
    this.hoveredRegion = null;
    this.selectedRegion = null;

    // Baked Parts & Background Pre-Baking state
    this.autoPreBake = true;
    this.isBakeViewActive = false;
    this.bakeSource = 'atlas'; // 'atlas' | 'slots'
    this.bakeBounds = 'trimmed'; // 'trimmed' | 'original'
    this.bakeUnPma = false;
    this.bakeMeshCutout = true;
    this.bakeSlotTint = false;
    this.bakeLayout = 'grid'; // 'grid' | 'sheet'
    this.bakeFilter = 'all';
    this.bakeSort = 'order';
    this.bakeSearch = '';
    this.bakeTileSize = 148;

    this.bakedParts = [];       // lightweight metadata + thumbUrl (NO permanent full-res canvases!)
    this._thumbUrls = [];       // tracked for guaranteed URL.revokeObjectURL cleanup
    this._bakedStatus = 'idle'; // 'idle' | 'baking' | 'ready'
    this._bakeJobId = 0;
    this._bakeTimerId = 0;
    this._bakeRafId = 0;
    this._bakeIdleId = 0;
    this._bakeTotal = 0;
    this._bakeDone = 0;
    this._bakeCacheKey = '';

    // Progressive Grid Rendering (prevents 800-node DOM stalls)
    this._gridFiltered = [];
    this._gridRenderedCount = 0;
    this._gridObserver = null;

    // Reused O(1) offscreen scratch canvases
    this._scratchCanvas = document.createElement('canvas');
    this._scratchMaskCanvas = document.createElement('canvas');

    // Lazy Contact Sheet state
    this.sheetCanvas = null;
    this._sheetJobId = 0;
    this._sheetBuiltKey = '';
    this.sheetScale = 1;
    this.sheetPanX = 0;
    this.sheetPanY = 0;
    this.sheetPanning = false;
    this.sheetLastX = 0;
    this.sheetLastY = 0;

    // Async ZIP export job guard
    this._exportJobId = 0;

    this._bindAtlasControls();
    this._bindBakeControls();
    this._setupGridObserver();
  }

  SpineAtlasViewer.prototype.setViewActive = function (mode) {
    var wasBake = this.isBakeViewActive;
    this.isBakeViewActive = (mode === 'bake');

    if (this.isBakeViewActive) {
      if (this._bakedStatus === 'idle' && this.pages.length > 0) {
        this.startBake({ priority: 'foreground' });
      } else if (this._bakedStatus === 'ready') {
        this._renderBakedView();
      } else if (this._bakedStatus === 'baking' && !wasBake) {
        // Already pre-baking in background: immediately render what is ready so far and let foreground boost stream the rest
        this._renderBakedView();
      }
    }
  };

  SpineAtlasViewer.prototype.onSkeletonLoaded = function () {
    this._cancelAllJobs();
    this._disposeBakedMemory();

    this.pages = [];
    this.pageByName = {};
    this.allRegions = [];
    this.regionUsage = {};
    this.activePageIdx = 0;
    this.hoveredRegion = null;
    this.selectedRegion = null;
    this.bakeUnPma = !!(this.engine && this.engine.options && this.engine.options.premultipliedAlpha);

    var chkUnPma = $('chkBakeUnPma');
    if (chkUnPma) chkUnPma.checked = this.bakeUnPma;

    if (!this.engine || !this.engine.atlas) {
      this._renderPageTabs();
      this.renderAtlas();
      this._updatePreBakeBadge();
      return;
    }

    this._indexRegionUsage();
    this._buildPageData();
    this._renderPageTabs();
    this.fitAtlas();
    this._renderRegionDetail(null);
    this._syncBakeOptionVisibility();

    // Schedule silent background pre-baking so parts are already ready when user opens Baked Parts!
    if (this.isBakeViewActive) {
      this.startBake({ priority: 'foreground' });
    } else if (this.autoPreBake && this.allRegions.length > 0) {
      this.scheduleBackgroundPreBake(PREBAKE_START_DELAY_MS);
    } else {
      this._updatePreBakeBadge();
    }
  };

  SpineAtlasViewer.prototype.reset = function () {
    this._cancelAllJobs();
    this._disposeBakedMemory();

    this.pages = [];
    this.pageByName = {};
    this.allRegions = [];
    this.regionUsage = {};
    this.hoveredRegion = null;
    this.selectedRegion = null;
    this._bakedStatus = 'idle';
    this._bakeTotal = 0;
    this._bakeDone = 0;

    this._renderPageTabs();
    this._renderRegionDetail(null);
    var grid = $('bakedPartsGrid');
    if (grid) grid.innerHTML = '<div class="empty-hint">Load a skeleton to pre-bake &amp; inspect every Spine part</div>';
    var stats = $('bakeStats');
    if (stats) stats.textContent = 'No parts baked';
    this._setProgressBar(false);
    this._updatePreBakeBadge();
  };

  SpineAtlasViewer.prototype.markBakeDirty = function (autoRestart) {
    this._bakedStatus = 'idle';
    this._sheetBuiltKey = '';
    if (this.isBakeViewActive) {
      this.startBake({ priority: 'foreground' });
    } else if (autoRestart !== false && this.autoPreBake && this.pages.length > 0) {
      this.scheduleBackgroundPreBake(250);
    } else {
      this._updatePreBakeBadge();
    }
  };

  SpineAtlasViewer.prototype._cancelAllJobs = function () {
    this._bakeJobId++;
    this._sheetJobId++;
    this._exportJobId++;
    if (this._bakeTimerId) {
      clearTimeout(this._bakeTimerId);
      this._bakeTimerId = 0;
    }
    if (this._bakeRafId) {
      cancelAnimationFrame(this._bakeRafId);
      this._bakeRafId = 0;
    }
    if (this._bakeIdleId) {
      cancelIdle(this._bakeIdleId);
      this._bakeIdleId = 0;
    }
  };

  SpineAtlasViewer.prototype._disposeBakedMemory = function () {
    for (var i = 0; i < this._thumbUrls.length; i++) {
      try { URL.revokeObjectURL(this._thumbUrls[i]); } catch (_) {}
    }
    this._thumbUrls = [];
    this.bakedParts = [];
    this._gridFiltered = [];
    this._gridRenderedCount = 0;
    releaseCanvas(this.sheetCanvas);
    this.sheetCanvas = null;
    this._sheetBuiltKey = '';
    releaseCanvas(this._scratchCanvas);
    releaseCanvas(this._scratchMaskCanvas);
  };

  SpineAtlasViewer.prototype._indexRegionUsage = function () {
    var sd = this.engine.skeletonData;
    var spine = this.engine.spine;
    if (!sd || !sd.skins) return;

    var slots = sd.slots || [];
    for (var s = 0; s < sd.skins.length; s++) {
      var skin = sd.skins[s];
      if (!skin || !skin.attachments) continue;
      for (var slotIdx = 0; slotIdx < skin.attachments.length; slotIdx++) {
        var map = skin.attachments[slotIdx];
        if (!map) continue;
        var slotName = slots[slotIdx] ? slots[slotIdx].name : ('slot_' + slotIdx);
        var keys = Object.keys(map);
        for (var k = 0; k < keys.length; k++) {
          var attName = keys[k];
          var att = map[attName];
          if (!att || !att.region || !att.region.name) continue;
          var rName = att.region.name;
          if (!this.regionUsage[rName]) this.regionUsage[rName] = [];
          var type = (spine && spine.MeshAttachment && att instanceof spine.MeshAttachment) ? 'Mesh' : 'Region';
          this.regionUsage[rName].push({
            skin: skin.name,
            slot: slotName,
            slotIndex: slotIdx,
            attachment: attName,
            type: type
          });
        }
      }
    }
  };

  SpineAtlasViewer.prototype._buildPageData = function () {
    var atlas = this.engine.atlas;
    var loadedPages = this.engine.loadedPages || {};
    this.pageByName = {};

    for (var i = 0; i < atlas.pages.length; i++) {
      var p = atlas.pages[i];
      var img = this._findImageForPage(p.name, loadedPages);
      var entry = {
        name: p.name,
        image: img,
        width: img ? (img.naturalWidth || img.width) : (p.width || 0),
        height: img ? (img.naturalHeight || img.height) : (p.height || 0),
        regions: []
      };
      this.pages.push(entry);
      this.pageByName[p.name] = entry;
    }

    var regions = atlas.regions || [];
    for (var r = 0; r < regions.length; r++) {
      var reg = regions[r];
      var pageName = reg.page ? reg.page.name : (this.pages[0] ? this.pages[0].name : '');
      var pageEntry = this.pageByName[pageName] || this.pages[0];
      if (!pageEntry) continue;
      var norm = normalizeRegionRect(reg, pageEntry.image);
      norm.order = r;
      norm.usages = this.regionUsage[norm.name] || [];
      norm.used = norm.usages.length > 0;
      pageEntry.regions.push(norm);
      this.allRegions.push(norm);
    }
  };

  SpineAtlasViewer.prototype._findImageForPage = function (pageName, loadedPages) {
    if (loadedPages[pageName]) return loadedPages[pageName];
    var lower = String(pageName || '').toLowerCase();
    var keys = Object.keys(loadedPages);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lower) return loadedPages[keys[i]];
    }
    return null;
  };

  SpineAtlasViewer.prototype._findRegionInfo = function (rawReg) {
    if (!rawReg) return null;
    for (var i = 0; i < this.allRegions.length; i++) {
      if (this.allRegions[i].raw === rawReg || this.allRegions[i].name === rawReg.name) {
        return this.allRegions[i];
      }
    }
    return null;
  };

  SpineAtlasViewer.prototype.focusRegionByName = function (regionName) {
    for (var p = 0; p < this.pages.length; p++) {
      var regs = this.pages[p].regions;
      for (var r = 0; r < regs.length; r++) {
        if (regs[r].name === regionName) {
          this.activePageIdx = p;
          this._renderPageTabs();
          this.selectedRegion = regs[r];
          this._centerAtlasOnRegion(regs[r]);
          this._renderRegionDetail(regs[r]);
          this.renderAtlas();
          return true;
        }
      }
    }
    return false;
  };

  // =========================================================================
  // Atlas Preview Canvas & Controls
  // =========================================================================

  SpineAtlasViewer.prototype._bindAtlasControls = function () {
    var self = this;
    var canvas = $('atlasCanvas');
    if (!canvas) return;

    canvas.addEventListener('wheel', function (e) {
      if (!self.pages.length) return;
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
      self._zoomAtlasAt(self.atlasScale * factor, e.clientX, e.clientY);
    }, { passive: false });

    canvas.addEventListener('auxclick', function (e) {
      if (e.button === 1) e.preventDefault();
    });

    canvas.addEventListener('mousedown', function (e) {
      if (!self.pages.length) return;
      if (e.button === 1) {
        e.preventDefault();
        self.atlasPanning = true;
        self.atlasDragMoved = true;
        self.atlasLastX = e.clientX;
        self.atlasLastY = e.clientY;
        canvas.classList.add('dragging');
        return;
      }
      if (e.button === 0) {
        self.atlasDragMoved = false;
        self.atlasLastX = e.clientX;
        self.atlasLastY = e.clientY;
      }
    });

    window.addEventListener('mousemove', function (e) {
      if (self.atlasPanning) {
        var dx = e.clientX - self.atlasLastX;
        var dy = e.clientY - self.atlasLastY;
        self.atlasLastX = e.clientX;
        self.atlasLastY = e.clientY;
        self.atlasPanX += dx;
        self.atlasPanY += dy;
        self.renderAtlas();
        return;
      }
      if (e.target === canvas && self.pages.length) {
        var hit = self._hitTestAtlasRegion(e.clientX, e.clientY);
        if (hit !== self.hoveredRegion) {
          self.hoveredRegion = hit;
          self.renderAtlas();
        }
        self._updateAtlasTooltip(hit, e.clientX, e.clientY);
      }
    });

    window.addEventListener('mouseup', function (e) {
      if (self.atlasPanning && e.button === 1) {
        self.atlasPanning = false;
        canvas.classList.remove('dragging');
        return;
      }
      if (e.button === 0 && !self.atlasPanning && e.target === canvas) {
        var hit = self._hitTestAtlasRegion(e.clientX, e.clientY);
        self.selectedRegion = hit;
        self._renderRegionDetail(hit);
        self.renderAtlas();
      }
    });

    canvas.addEventListener('mouseleave', function () {
      if (self.hoveredRegion) {
        self.hoveredRegion = null;
        self.renderAtlas();
      }
      var tip = $('atlasHoverTooltip');
      if (tip) tip.classList.add('hidden');
    });

    var bindToggle = function (id, prop) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('change', function () {
        self[prop] = !!el.checked;
        self.renderAtlas();
      });
    };
    bindToggle('chkAtlasBoxes', 'showBoxes');
    bindToggle('chkAtlasLabels', 'showLabels');
    bindToggle('chkAtlasUnused', 'showUnused');

    var btnFit = $('btnAtlasFit');
    if (btnFit) btnFit.addEventListener('click', function () { self.fitAtlas(); });
    var btn100 = $('btnAtlas100');
    if (btn100) btn100.addEventListener('click', function () {
      self.atlasScale = 1;
      self.atlasPanX = 0;
      self.atlasPanY = 0;
      self.renderAtlas();
    });

    var bgBtns = document.querySelectorAll('.atlas-bg-btn');
    for (var i = 0; i < bgBtns.length; i++) {
      bgBtns[i].addEventListener('click', function () {
        for (var j = 0; j < bgBtns.length; j++) bgBtns[j].classList.remove('active');
        this.classList.add('active');
        self.atlasBg = this.getAttribute('data-atlas-bg');
        self.renderAtlas();
      });
    }

    var btnCloseDetail = $('btnCloseRegionDetail');
    if (btnCloseDetail) {
      btnCloseDetail.addEventListener('click', function () {
        self.selectedRegion = null;
        self._renderRegionDetail(null);
        self.renderAtlas();
      });
    }

    var btnJumpBake = $('btnAtlasGoBake');
    if (btnJumpBake) {
      btnJumpBake.addEventListener('click', function () {
        if (self.callbacks.onRequestBakeView) self.callbacks.onRequestBakeView();
      });
    }
  };

  SpineAtlasViewer.prototype._renderPageTabs = function () {
    var container = $('atlasPageTabs');
    var infoEl = $('atlasPageInfo');
    if (!container) return;
    container.innerHTML = '';

    if (this.pages.length === 0) {
      if (infoEl) infoEl.textContent = 'No atlas loaded';
      return;
    }

    var self = this;
    for (var i = 0; i < this.pages.length; i++) {
      (function (idx, page) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'atlas-page-tab' + (idx === self.activePageIdx ? ' active' : '');
        btn.textContent = (self.pages.length > 1 ? ('#' + (idx + 1) + ' ') : '') + page.name;
        btn.addEventListener('click', function () {
          self.activePageIdx = idx;
          self.selectedRegion = null;
          self._renderPageTabs();
          self._renderRegionDetail(null);
          self.fitAtlas();
        });
        container.appendChild(btn);
      })(i, this.pages[i]);
    }

    var active = this.pages[this.activePageIdx];
    if (infoEl && active) {
      var unusedCount = active.regions.filter(function (r) { return !r.used; }).length;
      infoEl.textContent = active.width + '×' + active.height + ' · ' + active.regions.length + ' regions' +
        (unusedCount ? (' (' + unusedCount + ' unused)') : '');
    }
  };

  SpineAtlasViewer.prototype.fitAtlas = function () {
    var canvas = $('atlasCanvas');
    var page = this.pages[this.activePageIdx];
    if (!canvas || !page || !page.width || !page.height) {
      this.renderAtlas();
      return;
    }
    var cw = Math.max(100, canvas.clientWidth);
    var ch = Math.max(100, canvas.clientHeight);
    var pad = 40;
    var s = Math.min((cw - pad) / page.width, (ch - pad) / page.height);
    this.atlasScale = Math.max(0.05, Math.min(4, s));
    this.atlasPanX = 0;
    this.atlasPanY = 0;
    this.renderAtlas();
  };

  SpineAtlasViewer.prototype._centerAtlasOnRegion = function (reg) {
    var canvas = $('atlasCanvas');
    var page = this.pages[this.activePageIdx];
    if (!canvas || !page || !reg) return;
    var cw = Math.max(100, canvas.clientWidth);
    var ch = Math.max(100, canvas.clientHeight);
    var targetScale = Math.min(3, Math.max(0.5, Math.min((cw * 0.45) / reg.packedW, (ch * 0.45) / reg.packedH)));
    this.atlasScale = targetScale;
    var regCx = reg.sx + reg.packedW / 2;
    var regCy = reg.sy + reg.packedH / 2;
    this.atlasPanX = (page.width / 2 - regCx) * this.atlasScale;
    this.atlasPanY = (page.height / 2 - regCy) * this.atlasScale;
  };

  SpineAtlasViewer.prototype._zoomAtlasAt = function (nextScale, clientX, clientY) {
    var canvas = $('atlasCanvas');
    if (!canvas) return;
    var clamped = Math.max(0.05, Math.min(16, nextScale));
    var rect = canvas.getBoundingClientRect();
    var cx = clientX - rect.left - rect.width / 2;
    var cy = clientY - rect.top - rect.height / 2;
    var ratio = clamped / this.atlasScale;
    this.atlasPanX = cx - (cx - this.atlasPanX) * ratio;
    this.atlasPanY = cy - (cy - this.atlasPanY) * ratio;
    this.atlasScale = clamped;
    this.renderAtlas();
  };

  SpineAtlasViewer.prototype._atlasScreenToImage = function (clientX, clientY) {
    var canvas = $('atlasCanvas');
    var page = this.pages[this.activePageIdx];
    if (!canvas || !page) return null;
    var rect = canvas.getBoundingClientRect();
    var ox = rect.width / 2 + this.atlasPanX - (page.width * this.atlasScale) / 2;
    var oy = rect.height / 2 + this.atlasPanY - (page.height * this.atlasScale) / 2;
    return {
      x: (clientX - rect.left - ox) / this.atlasScale,
      y: (clientY - rect.top - oy) / this.atlasScale
    };
  };

  SpineAtlasViewer.prototype._hitTestAtlasRegion = function (clientX, clientY) {
    var page = this.pages[this.activePageIdx];
    if (!page) return null;
    var pt = this._atlasScreenToImage(clientX, clientY);
    if (!pt) return null;
    var best = null;
    var bestArea = Infinity;
    for (var i = 0; i < page.regions.length; i++) {
      var r = page.regions[i];
      if (pt.x >= r.sx && pt.x <= r.sx + r.packedW && pt.y >= r.sy && pt.y <= r.sy + r.packedH) {
        var area = r.packedW * r.packedH;
        if (area < bestArea) {
          bestArea = area;
          best = r;
        }
      }
    }
    return best;
  };

  SpineAtlasViewer.prototype._updateAtlasTooltip = function (reg, clientX, clientY) {
    var tip = $('atlasHoverTooltip');
    var wrap = $('atlasCanvasWrap');
    if (!tip || !wrap) return;
    if (!reg) {
      tip.classList.add('hidden');
      return;
    }
    var rect = wrap.getBoundingClientRect();
    var status = reg.used
      ? ('Used by ' + reg.usages[0].slot + (reg.usages.length > 1 ? (' +' + (reg.usages.length - 1)) : ''))
      : 'UNUSED in skeleton';
    tip.innerHTML =
      '<div class="tip-title">' + escapeHtml(reg.name) + '</div>' +
      '<div class="tip-sub">' + reg.uprightW + '×' + reg.uprightH +
      (reg.degrees ? (' · rot ' + reg.degrees + '°') : '') +
      ' · xy(' + reg.sx + ',' + reg.sy + ')</div>' +
      '<div class="tip-usage ' + (reg.used ? 'used' : 'unused') + '">' + escapeHtml(status) + '</div>';
    tip.classList.remove('hidden');

    var lx = Math.min(rect.width - tip.offsetWidth - 12, Math.max(8, clientX - rect.left + 14));
    var ly = Math.min(rect.height - tip.offsetHeight - 12, Math.max(8, clientY - rect.top + 14));
    tip.style.left = lx + 'px';
    tip.style.top = ly + 'px';
  };

  SpineAtlasViewer.prototype.renderAtlas = function () {
    var canvas = $('atlasCanvas');
    if (!canvas) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = Math.max(1, canvas.clientWidth);
    var cssH = Math.max(1, canvas.clientHeight);
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#14161c';
    ctx.fillRect(0, 0, cssW, cssH);

    var zoomEl = $('atlasZoomReadout');
    if (zoomEl) zoomEl.textContent = Math.round(this.atlasScale * 100) + '%';

    var page = this.pages[this.activePageIdx];
    if (!page || !page.image) {
      ctx.fillStyle = '#8f97ad';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Load a Spine skeleton to preview its Atlas texture & regions', cssW / 2, cssH / 2);
      return;
    }

    var drawW = page.width * this.atlasScale;
    var drawH = page.height * this.atlasScale;
    var ox = Math.round(cssW / 2 + this.atlasPanX - drawW / 2);
    var oy = Math.round(cssH / 2 + this.atlasPanY - drawH / 2);

    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, drawW, drawH);
    ctx.clip();
    if (this.atlasBg === 'checker') {
      drawCheckerBg(ctx, drawW, drawH, 12, '#1f232c', '#2a2f3b', Math.max(0, ox), Math.max(0, oy));
    } else {
      ctx.fillStyle = this.atlasBg;
      ctx.fillRect(ox, oy, drawW, drawH);
    }
    ctx.imageSmoothingEnabled = this.atlasScale < 2;
    ctx.drawImage(page.image, ox, oy, drawW, drawH);
    ctx.restore();

    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, drawW, drawH);

    if (this.showBoxes) {
      var regs = page.regions;
      for (var i = 0; i < regs.length; i++) {
        var r = regs[i];
        var rx = ox + r.sx * this.atlasScale;
        var ry = oy + r.sy * this.atlasScale;
        var rw = r.packedW * this.atlasScale;
        var rh = r.packedH * this.atlasScale;

        // Viewport frustum cull — huge win on 800-region atlases when zoomed in!
        if (rx + rw < 0 || ry + rh < 0 || rx > cssW || ry > cssH) continue;

        var isSel = this.selectedRegion === r;
        var isHov = this.hoveredRegion === r;

        ctx.save();
        if (!r.used && this.showUnused) {
          ctx.strokeStyle = isSel ? '#f87171' : 'rgba(248, 113, 113, 0.85)';
          ctx.fillStyle = isHov || isSel ? 'rgba(248, 113, 113, 0.22)' : 'rgba(248, 113, 113, 0.08)';
          ctx.setLineDash([4, 3]);
        } else if (r.degrees !== 0) {
          ctx.strokeStyle = isSel ? '#fde047' : 'rgba(251, 191, 36, 0.8)';
          ctx.fillStyle = isHov || isSel ? 'rgba(251, 191, 36, 0.2)' : 'rgba(251, 191, 36, 0.04)';
        } else {
          ctx.strokeStyle = isSel ? '#38bdf8' : 'rgba(91, 140, 255, 0.72)';
          ctx.fillStyle = isHov || isSel ? 'rgba(56, 189, 248, 0.22)' : 'rgba(91, 140, 255, 0.04)';
        }

        ctx.lineWidth = isSel ? 2.2 : (isHov ? 1.8 : 1);
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));
        ctx.restore();

        if (this.showLabels && (isSel || isHov || (rw >= 38 && rh >= 16))) {
          ctx.save();
          ctx.font = (isSel || isHov) ? '600 11px Consolas, monospace' : '10px Consolas, monospace';
          var label = r.name + (r.degrees ? (' [' + r.degrees + '°]') : '');
          var tw = ctx.measureText(label).width;
          var padX = 4;
          var boxW = Math.min(Math.max(tw + padX * 2, 20), Math.max(rw, isSel || isHov ? tw + padX * 2 : rw));
          ctx.fillStyle = isSel ? 'rgba(14, 165, 233, 0.92)' : 'rgba(16, 18, 24, 0.78)';
          ctx.fillRect(rx + 1, ry + 1, boxW, 14);
          ctx.fillStyle = '#f3f6ff';
          ctx.textBaseline = 'top';
          ctx.beginPath();
          ctx.rect(rx + 1, ry + 1, boxW - 2, 14);
          ctx.clip();
          ctx.fillText(label, rx + padX, ry + 2);
          ctx.restore();
        }
      }
    }
  };

  SpineAtlasViewer.prototype._renderRegionDetail = function (reg) {
    var panel = $('atlasRegionDetail');
    if (!panel) return;
    if (!reg) {
      panel.classList.add('hidden');
      return;
    }

    var page = this.pages[this.activePageIdx];
    if (!page || !page.image) return;
    panel.classList.remove('hidden');

    var previewCanvas = $('atlasRegionPreviewCanvas');
    var res = drawRegionOntoCanvas(reg, page.image, {
      originalBounds: false,
      unPma: this.bakeUnPma,
      maxDim: 220
    }, this._scratchCanvas, this._scratchMaskCanvas);

    if (previewCanvas) {
      var pw = 180, ph = 140;
      previewCanvas.width = pw;
      previewCanvas.height = ph;
      var pctx = previewCanvas.getContext('2d');
      drawCheckerBg(pctx, pw, ph, 10, '#1e222b', '#282d39');
      var sc = Math.min((pw - 16) / res.canvas.width, (ph - 16) / res.canvas.height, 4);
      var dw = Math.max(1, Math.round(res.canvas.width * sc));
      var dh = Math.max(1, Math.round(res.canvas.height * sc));
      pctx.imageSmoothingEnabled = sc < 2;
      pctx.drawImage(res.canvas, Math.round((pw - dw) / 2), Math.round((ph - dh) / 2), dw, dh);
    }

    $('atlasRegionTitle').textContent = reg.name;
    var meta = $('atlasRegionMeta');
    meta.innerHTML = '';
    var rows = [
      ['Packed XY', reg.sx + ', ' + reg.sy],
      ['Sprite Size', reg.uprightW + ' × ' + reg.uprightH],
      ['Original Size', reg.origW + ' × ' + reg.origH],
      ['Trim Offset', reg.offsetX + ', ' + reg.offsetY],
      ['Rotation', reg.degrees + '°' + (reg.degrees ? ' (un-rotated above)' : '')],
      ['Status', reg.used ? ('Used (' + reg.usages.length + ' ref)') : 'UNUSED']
    ];
    for (var i = 0; i < rows.length; i++) {
      var rDiv = document.createElement('div');
      rDiv.className = 'region-meta-row';
      rDiv.innerHTML = '<span class="muted">' + rows[i][0] + '</span><span>' + escapeHtml(rows[i][1]) + '</span>';
      meta.appendChild(rDiv);
    }

    var usagesEl = $('atlasRegionUsages');
    usagesEl.innerHTML = '';
    var self = this;
    if (reg.usages.length > 0) {
      var seenSlots = {};
      for (var u = 0; u < reg.usages.length; u++) {
        var us = reg.usages[u];
        if (seenSlots[us.slot]) continue;
        seenSlots[us.slot] = true;
        (function (usage) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'rel-chip chip-slot';
          btn.textContent = usage.slot + ' (' + usage.type + ')';
          btn.addEventListener('click', function () {
            if (self.callbacks.onJumpToSlot) self.callbacks.onJumpToSlot(usage.slot);
          });
          usagesEl.appendChild(btn);
        })(us);
      }
    } else {
      usagesEl.innerHTML = '<span class="muted" style="font-size:11px">Not referenced by any skin</span>';
    }

    var btnDl = $('btnDownloadSelectedRegion');
    if (btnDl) {
      btnDl.onclick = function () {
        var exp = drawRegionOntoCanvas(reg, page.image, {
          originalBounds: self.bakeBounds === 'original',
          unPma: self.bakeUnPma
        }, self._scratchCanvas, self._scratchMaskCanvas);
        canvasToBlobAsync(exp.canvas, 'image/png').then(function (blob) {
          if (!blob) return;
          var url = URL.createObjectURL(blob);
          triggerDownload(url, sanitizeFilename(reg.name).replace(/\//g, '_') + '.png');
          setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        });
      };
    }
  };

  // =========================================================================
  // Background Pre-Baking Scheduler & O(1)-Memory Parts Pipeline
  // =========================================================================

  SpineAtlasViewer.prototype._bindBakeControls = function () {
    var self = this;

    var selSource = $('bakeSourceSelect');
    if (selSource) {
      selSource.addEventListener('change', function () {
        self.bakeSource = selSource.value;
        self._syncBakeOptionVisibility();
        self.startBake({ priority: 'foreground' });
      });
    }

    var selBounds = $('bakeBoundsSelect');
    if (selBounds) {
      selBounds.addEventListener('change', function () {
        self.bakeBounds = selBounds.value;
        self.startBake({ priority: 'foreground' });
      });
    }

    var chkUnPma = $('chkBakeUnPma');
    if (chkUnPma) {
      chkUnPma.addEventListener('change', function () {
        self.bakeUnPma = !!chkUnPma.checked;
        self.startBake({ priority: 'foreground' });
      });
    }

    var chkMesh = $('chkBakeMeshCutout');
    if (chkMesh) {
      chkMesh.addEventListener('change', function () {
        self.bakeMeshCutout = !!chkMesh.checked;
        self.startBake({ priority: 'foreground' });
      });
    }

    var chkTint = $('chkBakeSlotTint');
    if (chkTint) {
      chkTint.addEventListener('change', function () {
        self.bakeSlotTint = !!chkTint.checked;
        self.startBake({ priority: 'foreground' });
      });
    }

    var chkAutoPre = $('chkAutoPreBake');
    if (chkAutoPre) {
      try {
        var saved = localStorage.getItem('spinePreview.autoPreBake');
        if (saved === 'false') this.autoPreBake = false;
      } catch (_) {}
      chkAutoPre.checked = this.autoPreBake;
      chkAutoPre.addEventListener('change', function () {
        self.autoPreBake = !!chkAutoPre.checked;
        try { localStorage.setItem('spinePreview.autoPreBake', String(self.autoPreBake)); } catch (_) {}
      });
    }

    var btnBakeNow = $('btnBakeNow');
    if (btnBakeNow) {
      btnBakeNow.addEventListener('click', function () {
        self.startBake({ priority: 'foreground' });
      });
    }

    var btnGridMode = $('btnBakeLayoutGrid');
    var btnSheetMode = $('btnBakeLayoutSheet');
    if (btnGridMode) {
      btnGridMode.addEventListener('click', function () {
        self.bakeLayout = 'grid';
        btnGridMode.classList.add('active');
        if (btnSheetMode) btnSheetMode.classList.remove('active');
        self._syncBakeLayoutView();
      });
    }
    if (btnSheetMode) {
      btnSheetMode.addEventListener('click', function () {
        self.bakeLayout = 'sheet';
        btnSheetMode.classList.add('active');
        if (btnGridMode) btnGridMode.classList.remove('active');
        self._syncBakeLayoutView();
      });
    }

    var searchEl = $('bakeSearchInput');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        self.bakeSearch = (searchEl.value || '').trim().toLowerCase();
        self._renderBakedView();
      });
    }

    var filterEl = $('bakeFilterSelect');
    if (filterEl) {
      filterEl.addEventListener('change', function () {
        self.bakeFilter = filterEl.value;
        self._renderBakedView();
      });
    }

    var sortEl = $('bakeSortSelect');
    if (sortEl) {
      sortEl.addEventListener('change', function () {
        self.bakeSort = sortEl.value;
        self._renderBakedView();
      });
    }

    var tileSlider = $('bakeTileSlider');
    if (tileSlider) {
      tileSlider.addEventListener('input', function () {
        self.bakeTileSize = parseInt(tileSlider.value, 10) || 148;
        var grid = $('bakedPartsGrid');
        if (grid) grid.style.setProperty('--tile-size', self.bakeTileSize + 'px');
      });
    }

    var btnDlSheet = $('btnDownloadBakedSheet');
    if (btnDlSheet) {
      btnDlSheet.addEventListener('click', function () {
        self.downloadContactSheet();
      });
    }

    var btnDlZip = $('btnDownloadAllPartsZip');
    if (btnDlZip) {
      btnDlZip.addEventListener('click', function () {
        self.downloadAllPartsZip();
      });
    }

    var btnCancelJob = $('btnCancelBakeJob');
    if (btnCancelJob) {
      btnCancelJob.addEventListener('click', function () {
        self._cancelAllJobs();
        self._setProgressBar(false);
        if (self._bakedStatus === 'baking') {
          self._bakedStatus = self.bakedParts.length > 0 ? 'ready' : 'idle';
        }
        self._updatePreBakeBadge();
      });
    }

    // Contact sheet pan/zoom
    var sheetCanvas = $('bakedSheetViewport');
    if (sheetCanvas) {
      sheetCanvas.addEventListener('wheel', function (e) {
        if (!self.sheetCanvas) return;
        e.preventDefault();
        var factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
        var next = Math.max(0.05, Math.min(8, self.sheetScale * factor));
        var rect = sheetCanvas.getBoundingClientRect();
        var cx = e.clientX - rect.left - rect.width / 2;
        var cy = e.clientY - rect.top - rect.height / 2;
        var ratio = next / self.sheetScale;
        self.sheetPanX = cx - (cx - self.sheetPanX) * ratio;
        self.sheetPanY = cy - (cy - self.sheetPanY) * ratio;
        self.sheetScale = next;
        self._renderSheetViewport();
      }, { passive: false });

      sheetCanvas.addEventListener('auxclick', function (e) {
        if (e.button === 1) e.preventDefault();
      });

      sheetCanvas.addEventListener('mousedown', function (e) {
        if (!self.sheetCanvas || e.button !== 1) return;
        e.preventDefault();
        self.sheetPanning = true;
        self.sheetLastX = e.clientX;
        self.sheetLastY = e.clientY;
        sheetCanvas.classList.add('dragging');
      });

      window.addEventListener('mousemove', function (e) {
        if (!self.sheetPanning) return;
        self.sheetPanX += e.clientX - self.sheetLastX;
        self.sheetPanY += e.clientY - self.sheetLastY;
        self.sheetLastX = e.clientX;
        self.sheetLastY = e.clientY;
        self._renderSheetViewport();
      });

      window.addEventListener('mouseup', function () {
        if (!self.sheetPanning) return;
        self.sheetPanning = false;
        sheetCanvas.classList.remove('dragging');
      });
    }

    var btnSheetFit = $('btnSheetFit');
    if (btnSheetFit) btnSheetFit.addEventListener('click', function () { self._fitSheetViewport(); });
    var btnSheet100 = $('btnSheet100');
    if (btnSheet100) btnSheet100.addEventListener('click', function () {
      self.sheetScale = 1;
      self.sheetPanX = 0;
      self.sheetPanY = 0;
      self._renderSheetViewport();
    });

    // Lightbox modal close
    var modal = $('partLightbox');
    if (modal) {
      modal.addEventListener('click', function (e) {
        if (e.target === modal) modal.classList.add('hidden');
      });
    }
    var btnCloseLb = $('btnClosePartLightbox');
    if (btnCloseLb) {
      btnCloseLb.addEventListener('click', function () {
        if (modal) modal.classList.add('hidden');
      });
    }
  };

  SpineAtlasViewer.prototype._setupGridObserver = function () {
    var self = this;
    var wrap = $('bakedGridWrap');
    if (!wrap || typeof IntersectionObserver !== 'function') return;

    this._gridObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].isIntersecting) {
          self._appendNextGridBatch();
          break;
        }
      }
    }, { root: wrap, rootMargin: '260px' });
  };

  SpineAtlasViewer.prototype._syncBakeOptionVisibility = function () {
    var isSlots = this.bakeSource === 'slots';
    var meshWrap = $('wrapBakeMeshCutout');
    var tintWrap = $('wrapBakeSlotTint');
    if (meshWrap) meshWrap.classList.toggle('hidden', !isSlots);
    if (tintWrap) tintWrap.classList.toggle('hidden', !isSlots);
  };

  SpineAtlasViewer.prototype.scheduleBackgroundPreBake = function (delayMs) {
    var self = this;
    this._cancelAllJobs();
    if (!this.pages.length) return;
    this._bakedStatus = 'idle';
    this._updatePreBakeBadge();
    this._bakeTimerId = setTimeout(function () {
      self._bakeTimerId = 0;
      if (!self.pages.length) return;
      self.startBake({ priority: self.isBakeViewActive ? 'foreground' : 'background' });
    }, typeof delayMs === 'number' ? delayMs : PREBAKE_START_DELAY_MS);
  };

  /**
   * Builds the list of lightweight part descriptors to bake (zero pixel work yet).
   */
  SpineAtlasViewer.prototype._collectBakeSpecs = function () {
    var specs = [];
    if (!this.engine || !this.engine.atlas || this.pages.length === 0) return specs;

    if (this.bakeSource === 'atlas') {
      for (var i = 0; i < this.allRegions.length; i++) {
        var reg = this.allRegions[i];
        var pg = this.pageByName[reg.pageName] || this.pages[0];
        if (!pg || !pg.image) continue;
        specs.push({
          id: 'reg:' + i,
          order: i,
          name: reg.name,
          subtitle: reg.usages.length ? ('slot: ' + reg.usages[0].slot) : 'unused',
          pageImage: pg.image,
          pageName: reg.pageName,
          regionInfo: reg,
          used: reg.used,
          usages: reg.usages,
          slotName: reg.usages.length ? reg.usages[0].slot : null,
          attType: reg.usages.length ? reg.usages[0].type : 'Region',
          meshAttachment: null,
          tintColor: null
        });
      }
    } else {
      var skel = this.engine.skeleton;
      var spine = this.engine.spine;
      var drawOrder = (skel && (skel.drawOrder || skel.slots)) || [];
      for (var d = 0; d < drawOrder.length; d++) {
        var slot = drawOrder[d];
        var att = this.engine.getSlotAttachment(slot);
        if (!att || !att.region) continue;
        var regionInfo = this._findRegionInfo(att.region);
        if (!regionInfo) continue;
        var sPg = this.pageByName[regionInfo.pageName] || this.pages[0];
        if (!sPg || !sPg.image) continue;
        var isMesh = !!(spine && spine.MeshAttachment && att instanceof spine.MeshAttachment);
        var sp = this.engine.getSlotActivePose(slot);
        var tint = (this.bakeSlotTint && sp && sp.color)
          ? { r: sp.color.r, g: sp.color.g, b: sp.color.b, a: sp.color.a }
          : null;
        specs.push({
          id: 'slot:' + d,
          order: d,
          name: slot.data.name,
          subtitle: att.name + ' (bone: ' + (slot.bone && slot.bone.data ? slot.bone.data.name : '?') + ')',
          pageImage: sPg.image,
          pageName: regionInfo.pageName,
          regionInfo: regionInfo,
          used: true,
          usages: [{ slot: slot.data.name, attachment: att.name, type: isMesh ? 'Mesh' : 'Region' }],
          slotName: slot.data.name,
          drawOrder: d,
          attType: isMesh ? 'Mesh' : 'Region',
          meshAttachment: (isMesh && this.bakeMeshCutout) ? att : null,
          tintColor: tint
        });
      }
    }
    return specs;
  };

  /**
   * Starts non-blocking incremental baking (background idle slices OR foreground boosted slices).
   * Reuses a single scratch canvas & stores compressed <=144px Blob URLs so even 795+ regions use <5MB RAM!
   */
  SpineAtlasViewer.prototype.startBake = function (opts) {
    var self = this;
    this._syncBakeOptionVisibility();
    this._cancelAllJobs();
    this._disposeBakedMemory();

    var jobId = ++this._bakeJobId;
    var specs = this._collectBakeSpecs();
    this._bakeTotal = specs.length;
    this._bakeDone = 0;

    if (specs.length === 0) {
      this._bakedStatus = 'ready';
      this._setProgressBar(false);
      this._updatePreBakeBadge();
      this._renderBakedView();
      return;
    }

    this._bakedStatus = 'baking';
    this._updatePreBakeBadge();

    var useOrig = this.bakeBounds === 'original';
    var unPma = this.bakeUnPma;
    var cursor = 0;
    var lastUiRefresh = 0;

    if (this.isBakeViewActive) {
      this._setProgressBar(true, 'Baking parts 0 / ' + specs.length + '...', 0);
      var grid = $('bakedPartsGrid');
      if (grid) grid.innerHTML = '';
    }

    function scheduleNextChunk() {
      if (jobId !== self._bakeJobId) return;
      if (self.isBakeViewActive) {
        self._bakeRafId = requestAnimationFrame(function () {
          self._bakeRafId = 0;
          processChunk(FG_BUDGET_MS);
        });
      } else {
        self._bakeIdleId = scheduleIdle(function (deadline) {
          self._bakeIdleId = 0;
          var avail = (deadline && typeof deadline.timeRemaining === 'function')
            ? Math.min(BG_BUDGET_MS, Math.max(2, deadline.timeRemaining() - 1))
            : BG_BUDGET_MS;
          processChunk(avail);
        });
      }
    }

    function processChunk(budgetMs) {
      if (jobId !== self._bakeJobId) return;
      var t0 = performance.now();
      var pendingBlobs = [];
      var maxPerSlice = self.isBakeViewActive ? 14 : 6;
      var processed = 0;

      while (cursor < specs.length && processed < maxPerSlice) {
        var spec = specs[cursor++];
        var res = drawRegionOntoCanvas(spec.regionInfo, spec.pageImage, {
          originalBounds: useOrig,
          unPma: unPma,
          meshAttachment: spec.meshAttachment,
          tintColor: spec.tintColor,
          maxDim: THUMB_MAX_DIM
        }, self._scratchCanvas, self._scratchMaskCanvas);

        // Kick off off-main-thread PNG/WebP blob encoding (canvas.toBlob snapshots synchronously!)
        pendingBlobs.push((function (s, logicalW, logicalH, blobPromise) {
          return blobPromise.then(function (blob) {
            if (jobId !== self._bakeJobId) return null;
            var url = blob ? URL.createObjectURL(blob) : '';
            if (url) self._thumbUrls.push(url);
            return {
              id: s.id,
              order: s.order,
              name: s.name,
              subtitle: s.subtitle,
              thumbUrl: url,
              width: logicalW,
              height: logicalH,
              origW: s.regionInfo.origW,
              origH: s.regionInfo.origH,
              degrees: s.regionInfo.degrees,
              pageName: s.pageName,
              pageImage: s.pageImage,
              used: s.used,
              usages: s.usages,
              slotName: s.slotName,
              drawOrder: s.drawOrder,
              attType: s.attType,
              regionInfo: s.regionInfo,
              meshAttachment: s.meshAttachment,
              tintColor: s.tintColor
            };
          });
        })(spec, res.logicalW, res.logicalH, canvasToBlobAsync(res.canvas, THUMB_MIME, 0.92)));

        processed++;
        if (performance.now() - t0 >= budgetMs) break;
      }

      Promise.all(pendingBlobs).then(function (items) {
        if (jobId !== self._bakeJobId) return;
        for (var i = 0; i < items.length; i++) {
          if (items[i]) self.bakedParts.push(items[i]);
        }
        self._bakeDone = self.bakedParts.length;
        self._updatePreBakeBadge();

        var now = performance.now();
        if (cursor < specs.length) {
          if (self.isBakeViewActive && (now - lastUiRefresh > 160 || self._bakeDone <= GRID_PAGE_SIZE)) {
            lastUiRefresh = now;
            var pct = Math.round((self._bakeDone / self._bakeTotal) * 100);
            self._setProgressBar(true, 'Baking parts ' + self._bakeDone + ' / ' + self._bakeTotal + '...', pct);
            self._renderBakedView({ streaming: true });
          }
          scheduleNextChunk();
        } else {
          // Finished! Release scratch canvas backing store cleanly
          releaseCanvas(self._scratchCanvas);
          releaseCanvas(self._scratchMaskCanvas);
          self._bakedStatus = 'ready';
          self._setProgressBar(false);
          self._updatePreBakeBadge();
          if (self.isBakeViewActive) {
            self._renderBakedView();
          }
        }
      });
    }

    scheduleNextChunk();
  };

  /**
   * Renders a SINGLE part at full resolution on demand (for Lightbox, PNG download, ZIP).
   */
  SpineAtlasViewer.prototype._extractPartFullRes = function (part) {
    return drawRegionOntoCanvas(part.regionInfo, part.pageImage, {
      originalBounds: this.bakeBounds === 'original',
      unPma: this.bakeUnPma,
      meshAttachment: part.meshAttachment,
      tintColor: part.tintColor
    }, this._scratchCanvas, this._scratchMaskCanvas).canvas;
  };

  SpineAtlasViewer.prototype._updatePreBakeBadge = function () {
    var badge = $('bakeModeBadge');
    var bar = $('bakeModeProgress');
    if (!badge) return;

    if (!this.pages.length || this._bakeTotal === 0) {
      badge.classList.add('hidden');
      if (bar) bar.style.width = '0%';
      return;
    }

    badge.classList.remove('hidden');
    if (this._bakedStatus === 'baking') {
      badge.className = 'mode-badge baking';
      badge.textContent = this._bakeDone + '/' + this._bakeTotal;
      if (bar) bar.style.width = Math.round((this._bakeDone / this._bakeTotal) * 100) + '%';
    } else if (this._bakedStatus === 'ready') {
      badge.className = 'mode-badge ready';
      badge.textContent = String(this.bakedParts.length);
      if (bar) bar.style.width = '0%';
    } else {
      badge.className = 'mode-badge idle';
      badge.textContent = String(this.allRegions.length);
      if (bar) bar.style.width = '0%';
    }
  };

  SpineAtlasViewer.prototype._setProgressBar = function (visible, text, percent, cancellable) {
    var wrap = $('bakeProgressWrap');
    var fill = $('bakeProgressFill');
    var lbl = $('bakeProgressText');
    var cancelBtn = $('btnCancelBakeJob');
    if (!wrap) return;
    wrap.classList.toggle('hidden', !visible);
    if (!visible) return;
    if (lbl) lbl.textContent = text || '';
    if (fill) fill.style.width = Math.max(0, Math.min(100, percent || 0)) + '%';
    if (cancelBtn) cancelBtn.classList.toggle('hidden', cancellable === false);
  };

  SpineAtlasViewer.prototype._getFilteredBakedParts = function () {
    var q = this.bakeSearch;
    var filter = this.bakeFilter;
    var list = this.bakedParts.filter(function (part) {
      if (filter === 'used' && !part.used) return false;
      if (filter === 'unused' && part.used) return false;
      if (filter === 'rotated' && !part.degrees) return false;
      if (q) {
        var hay = (part.name + ' ' + (part.subtitle || '') + ' ' + (part.slotName || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    if (this.bakeSort === 'name') {
      list.sort(function (a, b) { return a.name.localeCompare(b.name); });
    } else if (this.bakeSort === 'size') {
      list.sort(function (a, b) { return (b.width * b.height) - (a.width * a.height); });
    } else {
      list.sort(function (a, b) { return a.order - b.order; });
    }
    return list;
  };

  SpineAtlasViewer.prototype._renderBakedView = function (opts) {
    opts = opts || {};
    var filtered = this._getFilteredBakedParts();
    var stats = $('bakeStats');
    if (stats) {
      var usedN = this.bakedParts.filter(function (p) { return p.used; }).length;
      var unusedN = this.bakedParts.length - usedN;
      var suffix = this._bakedStatus === 'baking'
        ? (' (pre-baking ' + this._bakeDone + '/' + this._bakeTotal + '...)')
        : (this.bakeSource === 'atlas' ? (' · ' + usedN + ' used, ' + unusedN + ' unused') : ' (active skin draw order)');
      stats.textContent = filtered.length + ' / ' + this.bakedParts.length + ' parts' + suffix;
    }

    var btnSheet = $('btnDownloadBakedSheet');
    var btnZip = $('btnDownloadAllPartsZip');
    var busy = this._bakedStatus === 'baking';
    if (btnSheet) btnSheet.disabled = filtered.length === 0 || busy;
    if (btnZip) btnZip.disabled = filtered.length === 0 || busy;

    if (this.bakeLayout === 'grid') {
      this._renderPartsGridProgressive(filtered, opts.streaming);
    } else if (!opts.streaming) {
      this._ensureContactSheetAsync(filtered);
    }
    this._syncBakeLayoutView(opts.streaming);
  };

  SpineAtlasViewer.prototype._syncBakeLayoutView = function (skipSheetBuild) {
    var gridWrap = $('bakedGridWrap');
    var sheetWrap = $('bakedSheetWrap');
    if (gridWrap) gridWrap.classList.toggle('hidden', this.bakeLayout !== 'grid');
    if (sheetWrap) sheetWrap.classList.toggle('hidden', this.bakeLayout !== 'sheet');
    if (this.bakeLayout === 'sheet' && !skipSheetBuild) {
      var filtered = this._getFilteredBakedParts();
      this._ensureContactSheetAsync(filtered);
    }
  };

  // =========================================================================
  // Progressive Lazy Grid (Handles 795+ Parts with Zero DOM / GPU Stutter)
  // =========================================================================

  SpineAtlasViewer.prototype._renderPartsGridProgressive = function (parts, isStreaming) {
    var grid = $('bakedPartsGrid');
    if (!grid) return;
    grid.style.setProperty('--tile-size', this.bakeTileSize + 'px');

    if (this._gridObserver) this._gridObserver.disconnect();

    if (parts.length === 0) {
      this._gridFiltered = [];
      this._gridRenderedCount = 0;
      grid.innerHTML = '<div class="empty-hint">' +
        (this.bakedParts.length ? 'No parts match the current filter' :
          (this._bakedStatus === 'baking' ? 'Pre-baking parts...' : 'Load a skeleton to bake & view all Spine parts')) +
        '</div>';
      return;
    }

    // During streaming with default order & no search, append only new items up to initial page without wiping DOM
    if (isStreaming && this.bakeSort === 'order' && !this.bakeSearch && this.bakeFilter === 'all' &&
        this._gridRenderedCount > 0 && this._gridRenderedCount < GRID_PAGE_SIZE) {
      this._gridFiltered = parts;
      this._appendNextGridBatch(GRID_PAGE_SIZE - this._gridRenderedCount);
      return;
    }

    this._gridFiltered = parts;
    this._gridRenderedCount = 0;
    grid.innerHTML = '';
    this._appendNextGridBatch(GRID_PAGE_SIZE);
  };

  SpineAtlasViewer.prototype._appendNextGridBatch = function (count) {
    var grid = $('bakedPartsGrid');
    if (!grid) return;
    var batchSize = count || GRID_PAGE_SIZE;
    var total = this._gridFiltered.length;
    if (this._gridRenderedCount >= total) return;

    // Remove previous sentinel if present
    var oldSent = grid.querySelector('.grid-load-sentinel');
    if (oldSent) oldSent.remove();

    var end = Math.min(total, this._gridRenderedCount + batchSize);
    var frag = document.createDocumentFragment();
    for (var i = this._gridRenderedCount; i < end; i++) {
      frag.appendChild(this._createPartCard(this._gridFiltered[i]));
    }
    this._gridRenderedCount = end;

    if (this._gridRenderedCount < total) {
      var remaining = total - this._gridRenderedCount;
      var sentinel = document.createElement('div');
      sentinel.className = 'grid-load-sentinel';
      sentinel.innerHTML =
        '<span>Showing ' + this._gridRenderedCount + ' of ' + total + ' parts</span>' +
        '<button type="button" class="btn btn-xs">Load +' + Math.min(GRID_PAGE_SIZE, remaining) + ' more</button>';
      var self = this;
      sentinel.querySelector('button').addEventListener('click', function () {
        self._appendNextGridBatch(GRID_PAGE_SIZE);
      });
      frag.appendChild(sentinel);
      grid.appendChild(frag);
      if (this._gridObserver) this._gridObserver.observe(sentinel);
    } else {
      grid.appendChild(frag);
    }
  };

  SpineAtlasViewer.prototype._createPartCard = function (part) {
    var self = this;
    var card = document.createElement('div');
    card.className = 'part-card' + (!part.used ? ' part-unused' : '');

    var thumbWrap = document.createElement('div');
    thumbWrap.className = 'part-thumb';

    // Lightweight <img> backed by compressed WebP/PNG Blob — ZERO GPU <canvas> elements!
    var img = document.createElement('img');
    img.src = part.thumbUrl;
    img.alt = part.name;
    img.decoding = 'async';
    img.loading = 'lazy';
    img.draggable = false;
    thumbWrap.appendChild(img);

    var badges = document.createElement('div');
    badges.className = 'part-badges';
    if (typeof part.drawOrder === 'number') {
      badges.innerHTML += '<span class="part-badge pb-draw">#' + part.drawOrder + '</span>';
    }
    if (part.degrees) {
      badges.innerHTML += '<span class="part-badge pb-rot">' + part.degrees + '°</span>';
    }
    if (part.attType === 'Mesh') {
      badges.innerHTML += '<span class="part-badge pb-mesh">MESH</span>';
    }
    if (!part.used) {
      badges.innerHTML += '<span class="part-badge pb-unused">UNUSED</span>';
    }
    thumbWrap.appendChild(badges);
    card.appendChild(thumbWrap);

    var info = document.createElement('div');
    info.className = 'part-info';
    var nm = document.createElement('div');
    nm.className = 'part-name';
    nm.textContent = part.name;
    nm.title = part.name;
    var sub = document.createElement('div');
    sub.className = 'part-sub';
    sub.textContent = part.width + '×' + part.height + ' · ' + part.subtitle;
    sub.title = part.subtitle;
    info.appendChild(nm);
    info.appendChild(sub);
    card.appendChild(info);

    var actions = document.createElement('div');
    actions.className = 'part-actions';

    var btnPng = document.createElement('button');
    btnPng.type = 'button';
    btnPng.className = 'part-act-btn';
    btnPng.title = 'Download full-resolution part PNG';
    btnPng.textContent = 'PNG';
    btnPng.addEventListener('click', function (e) {
      e.stopPropagation();
      self._downloadSinglePartPng(part);
    });
    actions.appendChild(btnPng);

    if (part.regionInfo) {
      var btnLoc = document.createElement('button');
      btnLoc.type = 'button';
      btnLoc.className = 'part-act-btn';
      btnLoc.title = 'Locate region in Atlas';
      btnLoc.textContent = 'Atlas';
      btnLoc.addEventListener('click', function (e) {
        e.stopPropagation();
        if (self.callbacks.onLocateRegionInAtlas) {
          self.callbacks.onLocateRegionInAtlas(part.regionInfo.name);
        }
      });
      actions.appendChild(btnLoc);
    }

    if (part.slotName) {
      var btnSlot = document.createElement('button');
      btnSlot.type = 'button';
      btnSlot.className = 'part-act-btn';
      btnSlot.title = 'Select slot in Node Tree';
      btnSlot.textContent = 'Slot';
      btnSlot.addEventListener('click', function (e) {
        e.stopPropagation();
        if (self.callbacks.onJumpToSlot) self.callbacks.onJumpToSlot(part.slotName);
      });
      actions.appendChild(btnSlot);
    }

    card.appendChild(actions);

    card.addEventListener('click', function () {
      self._openPartLightbox(part);
    });

    return card;
  };

  SpineAtlasViewer.prototype._downloadSinglePartPng = function (part) {
    var fullCanvas = this._extractPartFullRes(part);
    canvasToBlobAsync(fullCanvas, 'image/png').then(function (blob) {
      if (!blob) return;
      var url = URL.createObjectURL(blob);
      triggerDownload(url, sanitizeFilename(part.name).replace(/\//g, '_') + '.png');
      setTimeout(function () { URL.revokeObjectURL(url); }, 2500);
    });
  };

  SpineAtlasViewer.prototype._openPartLightbox = function (part) {
    var self = this;
    var modal = $('partLightbox');
    var canvas = $('partLightboxCanvas');
    if (!modal || !canvas) return;
    modal.classList.remove('hidden');

    var fullCanvas = this._extractPartFullRes(part);
    var cw = 460, ch = 360;
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d');
    drawCheckerBg(ctx, cw, ch, 14, '#1b1f27', '#262b36');

    var sc = Math.min((cw - 32) / fullCanvas.width, (ch - 32) / fullCanvas.height, 6);
    var dw = Math.max(1, Math.round(fullCanvas.width * sc));
    var dh = Math.max(1, Math.round(fullCanvas.height * sc));
    var dx = Math.round((cw - dw) / 2);
    var dy = Math.round((ch - dh) / 2);
    ctx.imageSmoothingEnabled = sc < 2;
    ctx.drawImage(fullCanvas, dx, dy, dw, dh);
    ctx.strokeStyle = 'rgba(91, 140, 255, 0.5)';
    ctx.strokeRect(dx + 0.5, dy + 0.5, dw, dh);

    $('partLightboxTitle').textContent = part.name;
    $('partLightboxMeta').textContent =
      'Size: ' + part.width + '×' + part.height +
      ' (Orig: ' + part.origW + '×' + part.origH + ')' +
      (part.degrees ? (' · Un-rotated from ' + part.degrees + '°') : '') +
      ' · Page: ' + part.pageName +
      (part.slotName ? (' · Slot: ' + part.slotName) : ' · Unused');

    var btnDl = $('btnLightboxDownload');
    if (btnDl) {
      btnDl.onclick = function () {
        self._downloadSinglePartPng(part);
      };
    }
  };

  // =========================================================================
  // Lazy Async-Chunked Contact Sheet (Safe <= 8192px / 30MP for 795+ Parts!)
  // =========================================================================

  SpineAtlasViewer.prototype._computeSheetKey = function (parts) {
    return [
      this._bakeJobId,
      this.bakeSource,
      this.bakeBounds,
      this.bakeUnPma,
      this.bakeFilter,
      this.bakeSort,
      this.bakeSearch,
      parts.length
    ].join('|');
  };

  SpineAtlasViewer.prototype._ensureContactSheetAsync = function (parts) {
    if (!parts || parts.length === 0) {
      releaseCanvas(this.sheetCanvas);
      this.sheetCanvas = null;
      this._sheetBuiltKey = '';
      this._renderSheetViewport();
      return Promise.resolve(null);
    }

    var key = this._computeSheetKey(parts);
    if (this.sheetCanvas && this._sheetBuiltKey === key) {
      this._fitSheetViewport();
      return Promise.resolve(this.sheetCanvas);
    }

    return this._buildContactSheetAsync(parts, key);
  };

  SpineAtlasViewer.prototype._buildContactSheetAsync = function (parts, key) {
    var self = this;
    var jobId = ++this._sheetJobId;
    var n = parts.length;

    // Adaptive near-square aspect ratio so 795 parts becomes ~33x25 instead of 8x100!
    var cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.35)));
    var rows = Math.ceil(n / cols);
    var cellW = 192;
    var cellH = 206;
    var pad = 12;
    var headerH = 54;

    var rawW = pad + cols * (cellW + pad);
    var rawH = headerH + pad + rows * (cellH + pad);

    // Clamp cleanly within safe browser GPU canvas limits (8192px dim & 30MP total area)
    var scaleDown = 1;
    if (rawW > MAX_SHEET_DIM) scaleDown = Math.min(scaleDown, MAX_SHEET_DIM / rawW);
    if (rawH > MAX_SHEET_DIM) scaleDown = Math.min(scaleDown, MAX_SHEET_DIM / rawH);
    if ((rawW * scaleDown) * (rawH * scaleDown) > MAX_SHEET_PIXELS) {
      scaleDown *= Math.sqrt(MAX_SHEET_PIXELS / ((rawW * scaleDown) * (rawH * scaleDown)));
    }
    if (scaleDown < 1) {
      cellW = Math.max(76, Math.floor(cellW * scaleDown));
      cellH = Math.max(88, Math.floor(cellH * scaleDown));
      pad = Math.max(5, Math.floor(pad * scaleDown));
      rawW = Math.min(MAX_SHEET_DIM, pad + cols * (cellW + pad));
      rawH = Math.min(MAX_SHEET_DIM, headerH + pad + rows * (cellH + pad));
    }

    releaseCanvas(this.sheetCanvas);
    var c = document.createElement('canvas');
    c.width = rawW;
    c.height = rawH;
    var ctx = c.getContext('2d');
    if (!ctx) {
      this._setProgressBar(false);
      return Promise.resolve(null);
    }

    // Background + Header
    ctx.fillStyle = '#151821';
    ctx.fillRect(0, 0, rawW, rawH);
    ctx.fillStyle = '#1d212d';
    ctx.fillRect(0, 0, rawW, headerH);
    ctx.strokeStyle = '#2f3647';
    ctx.beginPath();
    ctx.moveTo(0, headerH + 0.5);
    ctx.lineTo(rawW, headerH + 0.5);
    ctx.stroke();

    var bundleName = (this.engine.activeBundle && this.engine.activeBundle.name) || 'Spine Skeleton';
    var ver = (this.engine.activeBundle && this.engine.activeBundle.rawVersion) || this.engine.runtimeVersion || '';
    ctx.fillStyle = '#eef2ff';
    ctx.font = 'bold 16px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(bundleName + ' — Baked Spine Parts Sheet', pad, 24);
    ctx.fillStyle = '#8f97ad';
    ctx.font = '11.5px Consolas, monospace';
    ctx.fillText(
      'Spine ' + ver + ' · ' + n + ' parts (' + cols + '×' + rows + ') · ' +
      rawW + '×' + rawH + 'px · ' +
      (this.bakeSource === 'atlas' ? 'All Atlas Regions' : 'Active Skin Slots') +
      ' · Bounds: ' + this.bakeBounds,
      pad, 42
    );

    this.sheetCanvas = c;
    this._sheetBuiltKey = '';
    this._fitSheetViewport();

    var footerH = cellH >= 140 ? 42 : 28;
    var useOrig = this.bakeBounds === 'original';
    var unPma = this.bakeUnPma;
    var maxCellSprite = Math.max(64, cellW - 14);
    var idx = 0;

    this._setProgressBar(true, 'Building Contact Sheet 0 / ' + n + '...', 0);

    return new Promise(function (resolve) {
      function step() {
        if (jobId !== self._sheetJobId) {
          resolve(null);
          return;
        }
        var t0 = performance.now();
        var drawn = 0;

        while (idx < n && drawn < 28) {
          var part = parts[idx];
          var col = idx % cols;
          var row = Math.floor(idx / cols);
          var x = pad + col * (cellW + pad);
          var y = headerH + pad + row * (cellH + pad);

          ctx.fillStyle = '#1b1f29';
          ctx.fillRect(x, y, cellW, cellH);
          ctx.strokeStyle = part.used ? '#31384a' : 'rgba(248, 113, 113, 0.55)';
          ctx.lineWidth = 1;
          ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);

          var imgAreaH = cellH - footerH - 2;
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 1, y + 1, cellW - 2, imgAreaH);
          ctx.clip();
          drawCheckerBg(ctx, cellW - 2, imgAreaH, 10, '#1f232d', '#282d39', x + 1, y + 1);

          var res = drawRegionOntoCanvas(part.regionInfo, part.pageImage, {
            originalBounds: useOrig,
            unPma: unPma,
            meshAttachment: part.meshAttachment,
            tintColor: part.tintColor,
            maxDim: maxCellSprite
          }, self._scratchCanvas, self._scratchMaskCanvas);

          var sc = Math.min((cellW - 14) / res.canvas.width, (imgAreaH - 12) / res.canvas.height, 2.5);
          var dw = Math.max(1, Math.round(res.canvas.width * sc));
          var dh = Math.max(1, Math.round(res.canvas.height * sc));
          ctx.imageSmoothingEnabled = sc < 2;
          ctx.drawImage(res.canvas, Math.round(x + (cellW - dw) / 2), Math.round(y + 1 + (imgAreaH - dh) / 2), dw, dh);
          ctx.restore();

          // Index & rotation pill
          ctx.fillStyle = 'rgba(15, 17, 23, 0.82)';
          ctx.fillRect(x + 4, y + 4, 32, 14);
          ctx.fillStyle = '#a5b4fc';
          ctx.font = 'bold 9.5px Consolas, monospace';
          ctx.fillText('#' + (typeof part.drawOrder === 'number' ? part.drawOrder : (idx + 1)), x + 7, y + 14);

          if (part.degrees) {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.9)';
            ctx.fillRect(x + cellW - 30, y + 4, 26, 14);
            ctx.fillStyle = '#111';
            ctx.fillText(part.degrees + '°', x + cellW - 27, y + 14);
          }

          // Label footer
          ctx.fillStyle = '#191c25';
          ctx.fillRect(x + 1, y + imgAreaH + 1, cellW - 2, footerH);
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 5, y + imgAreaH + 2, cellW - 10, footerH - 2);
          ctx.clip();
          ctx.fillStyle = '#e6e9f2';
          ctx.font = (cellW >= 140 ? '600 11px' : '600 9.5px') + ' -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
          ctx.fillText(part.name, x + 6, y + imgAreaH + (footerH >= 38 ? 16 : 12));
          if (footerH >= 38) {
            ctx.fillStyle = part.used ? '#8f97ad' : '#f87171';
            ctx.font = '9.5px Consolas, monospace';
            ctx.fillText(part.width + '×' + part.height + ' · ' + part.subtitle, x + 6, y + imgAreaH + 32);
          } else {
            ctx.fillStyle = part.used ? '#8f97ad' : '#f87171';
            ctx.font = '9px Consolas, monospace';
            ctx.fillText(part.width + '×' + part.height, x + 6, y + imgAreaH + 23);
          }
          ctx.restore();

          idx++;
          drawn++;
          if (performance.now() - t0 > 12) break;
        }

        self._renderSheetViewport();
        if (idx < n) {
          self._setProgressBar(true, 'Building Contact Sheet ' + idx + ' / ' + n + '...', Math.round((idx / n) * 100));
          requestAnimationFrame(step);
        } else {
          releaseCanvas(self._scratchCanvas);
          releaseCanvas(self._scratchMaskCanvas);
          self._sheetBuiltKey = key;
          self._setProgressBar(false);
          resolve(c);
        }
      }

      requestAnimationFrame(step);
    });
  };

  SpineAtlasViewer.prototype._fitSheetViewport = function () {
    var vp = $('bakedSheetViewport');
    if (!vp || !this.sheetCanvas) {
      this._renderSheetViewport();
      return;
    }
    var cw = Math.max(100, vp.clientWidth);
    var ch = Math.max(100, vp.clientHeight);
    var s = Math.min((cw - 32) / this.sheetCanvas.width, (ch - 32) / this.sheetCanvas.height, 1);
    this.sheetScale = Math.max(0.05, s);
    this.sheetPanX = 0;
    this.sheetPanY = 0;
    this._renderSheetViewport();
  };

  SpineAtlasViewer.prototype._renderSheetViewport = function () {
    var vp = $('bakedSheetViewport');
    if (!vp) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = Math.max(1, vp.clientWidth);
    var cssH = Math.max(1, vp.clientHeight);
    if (vp.width !== Math.round(cssW * dpr) || vp.height !== Math.round(cssH * dpr)) {
      vp.width = Math.round(cssW * dpr);
      vp.height = Math.round(cssH * dpr);
    }

    var ctx = vp.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#111319';
    ctx.fillRect(0, 0, cssW, cssH);

    var zoomEl = $('sheetZoomReadout');
    if (zoomEl) zoomEl.textContent = Math.round(this.sheetScale * 100) + '%';

    if (!this.sheetCanvas) {
      ctx.fillStyle = '#8f97ad';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No baked parts to display', cssW / 2, cssH / 2);
      return;
    }

    var dw = this.sheetCanvas.width * this.sheetScale;
    var dh = this.sheetCanvas.height * this.sheetScale;
    var ox = Math.round(cssW / 2 + this.sheetPanX - dw / 2);
    var oy = Math.round(cssH / 2 + this.sheetPanY - dh / 2);
    ctx.imageSmoothingEnabled = this.sheetScale < 1.5;
    ctx.drawImage(this.sheetCanvas, ox, oy, dw, dh);
  };

  SpineAtlasViewer.prototype.downloadContactSheet = function () {
    var self = this;
    var parts = this._getFilteredBakedParts();
    if (parts.length === 0) return;

    this._ensureContactSheetAsync(parts).then(function (sheet) {
      if (!sheet) return;
      self._setProgressBar(true, 'Encoding Contact Sheet PNG...', 100, false);
      return canvasToBlobAsync(sheet, 'image/png').then(function (blob) {
        self._setProgressBar(false);
        if (!blob) return;
        var base = (self.engine.activeBundle && self.engine.activeBundle.name) || 'spine';
        var url = URL.createObjectURL(blob);
        triggerDownload(url, sanitizeFilename(base) + '_baked_parts_sheet.png');
        setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
      });
    });
  };

  /**
   * Async chunked ZIP export (reuses single scratch canvas + off-thread toBlob so 795 parts never freeze the tab).
   */
  SpineAtlasViewer.prototype.downloadAllPartsZip = function () {
    var self = this;
    var parts = this._getFilteredBakedParts();
    if (parts.length === 0) return;

    var jobId = ++this._exportJobId;
    var usedNames = {};
    var entries = [];
    var idx = 0;

    this._setProgressBar(true, 'Exporting ZIP 0 / ' + parts.length + '...', 0);

    function encodeBatch() {
      if (jobId !== self._exportJobId) {
        self._setProgressBar(false);
        return;
      }
      var batchCount = 0;
      var tasks = [];
      while (idx < parts.length && batchCount < 6) {
        var part = parts[idx++];
        var base = sanitizeFilename(part.name);
        if (!base.toLowerCase().endsWith('.png')) base += '.png';
        if (usedNames[base]) {
          var dup = ++usedNames[base];
          base = base.replace(/\.png$/i, '_' + dup + '.png');
        } else {
          usedNames[base] = 1;
        }
        var fullCanvas = self._extractPartFullRes(part);
        tasks.push((function (entryName, blobPromise) {
          return blobPromise.then(function (blob) {
            if (!blob) return null;
            return blob.arrayBuffer().then(function (buf) {
              return { name: entryName, bytes: new Uint8Array(buf) };
            });
          });
        })(base, canvasToBlobAsync(fullCanvas, 'image/png')));
        batchCount++;
      }

      Promise.all(tasks).then(function (encoded) {
        if (jobId !== self._exportJobId) {
          self._setProgressBar(false);
          return;
        }
        for (var i = 0; i < encoded.length; i++) {
          if (encoded[i]) entries.push(encoded[i]);
        }

        if (idx < parts.length) {
          self._setProgressBar(true, 'Exporting ZIP ' + idx + ' / ' + parts.length + '...', Math.round((idx / parts.length) * 100));
          nextFrame().then(encodeBatch);
        } else {
          releaseCanvas(self._scratchCanvas);
          releaseCanvas(self._scratchMaskCanvas);
          self._setProgressBar(false);
          var zipBlob = buildZipBlob(entries);
          var url = URL.createObjectURL(zipBlob);
          var skelName = (self.engine.activeBundle && self.engine.activeBundle.name) || 'spine';
          triggerDownload(url, sanitizeFilename(skelName) + '_parts.zip');
          setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
        }
      });
    }

    encodeBatch();
  };

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  global.SpineAtlasViewer = SpineAtlasViewer;
})(window);

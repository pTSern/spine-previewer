/**
 * SpineDualViewer — Dual-Screen Comparison Mode (Disk Version vs Editing Tool Version)
 *
 * Lets the user compare the live on-disk Spine asset (e.g. updated by an AI agent or
 * external Spine tool) side-by-side against their active Editing version in the tool,
 * with locked camera & animation playback, live diff badges, split H/V & swap controls,
 * and 1-click resolution actions (Reload Disk, Use Disk -> Tool, Save Tool -> Disk).
 */
(function (global) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  function formatClock(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function SpineDualViewer(toolEngine, hooks) {
    this.toolEngine = toolEngine;
    this.hooks = hooks || {};
    this.diskEngine = null;

    this.active = false;
    this.layout = 'horizontal'; // 'horizontal' | 'vertical'
    this.swapped = false;       // false: Disk left/top, Tool right/bottom
    this.splitRatio = 0.5;
    this.syncCamera = true;
    this.syncPlayback = true;
    this.autoDualOnDiskChange = true;

    this.diskBundle = null;
    this.diskMeta = null;
    this.diskLoadedAt = 0;
    this.diskUpdatedExternally = false;
    this.diskChangedFile = null;
    this.diskSourceKind = 'none'; // 'none' | 'workspace' | 'snapshot' | 'custom'
    this.diskError = null;
    this._diskDirty = false;
    this._loadingSeq = 0;
    this._syncingCamera = false;
    this._lastSyncedAnim = null;
    this._lastSyncedTime = -1;
    this._lastSyncedSkinsKey = '';
    this._diskPanning = false;
    this._diskLastX = 0;
    this._diskLastY = 0;

    this._bindUi();
  }

  SpineDualViewer.prototype._ensureDiskEngine = function () {
    if (this.diskEngine) return this.diskEngine;
    var canvas = $('glCanvasDisk');
    if (!canvas || !global.SpinePreviewEngine) return null;
    var self = this;

    this.diskEngine = new global.SpinePreviewEngine(canvas, {
      startPaused: true,
      onBeforeRender: function () {
        self._beforeDiskRender();
      },
      onCameraChange: function (scale, panX, panY) {
        self._onDiskCameraChange(scale, panX, panY);
      },
      onError: function (err) {
        self._setDiskError('Disk render error: ' + (err && err.message ? err.message : String(err)));
      }
    });
    this.diskEngine.externalClockSync = this.syncPlayback;
    this._bindDiskCanvasInteraction(canvas);
    return this.diskEngine;
  };

  SpineDualViewer.prototype._bindUi = function () {
    var self = this;

    var btnLayout = $('btnDualLayout');
    if (btnLayout) {
      btnLayout.addEventListener('click', function () {
        self.setLayout(self.layout === 'horizontal' ? 'vertical' : 'horizontal');
      });
    }

    var btnSwap = $('btnDualSwap');
    if (btnSwap) {
      btnSwap.addEventListener('click', function () {
        self.setSwapped(!self.swapped);
      });
    }

    var btnLinkCam = $('btnDualLinkCam');
    if (btnLinkCam) {
      btnLinkCam.addEventListener('click', function () {
        self.setSyncCamera(!self.syncCamera);
      });
    }

    var btnLinkPlay = $('btnDualLinkPlay');
    if (btnLinkPlay) {
      btnLinkPlay.addEventListener('click', function () {
        self.setSyncPlayback(!self.syncPlayback);
      });
    }

    var btnReloadDisk = $('btnDualReloadDisk');
    if (btnReloadDisk) {
      btnReloadDisk.addEventListener('click', function () {
        self.reloadDiskFromSource({ manual: true });
      });
    }

    var btnUseDisk = $('btnDualUseDisk');
    if (btnUseDisk) {
      btnUseDisk.addEventListener('click', function () {
        self.acceptDiskIntoTool();
      });
    }

    var btnSaveToDisk = $('btnDualSaveToDisk');
    if (btnSaveToDisk) {
      btnSaveToDisk.addEventListener('click', function () {
        self.saveToolToDisk();
      });
    }

    var btnExit = $('btnDualExit');
    if (btnExit) {
      btnExit.addEventListener('click', function () {
        if (self.hooks.onRequestExitDual) self.hooks.onRequestExitDual();
      });
    }

    // Independent Disk Pane controls (when Link Play / Link Cam are OFF, or Load Disk File for non-workspace)
    var diskAnimSelect = $('dualDiskAnimSelect');
    if (diskAnimSelect) {
      diskAnimSelect.addEventListener('change', function (e) {
        if (!self.diskEngine || !self.diskEngine.skeleton) return;
        var anim = e.target.value;
        if (self.syncPlayback) self.setSyncPlayback(false);
        self.diskEngine.playAnimation(anim, false);
        self.diskEngine.setPlaying(true);
        self._updateDiskPlayButton();
      });
    }

    var btnDiskPlay = $('btnDualDiskPlay');
    if (btnDiskPlay) {
      btnDiskPlay.addEventListener('click', function () {
        if (!self.diskEngine || !self.diskEngine.skeleton) return;
        if (self.syncPlayback) self.setSyncPlayback(false);
        self.diskEngine.setPlaying(!self.diskEngine.playing);
        self._updateDiskPlayButton();
      });
    }

    var btnDiskFit = $('btnDualDiskFit');
    if (btnDiskFit) {
      btnDiskFit.addEventListener('click', function () {
        if (!self.diskEngine) return;
        if (self.syncCamera && self.toolEngine) {
          self.toolEngine.resetCamera();
          self.syncCameraFromTool();
        } else {
          self.diskEngine.resetCamera();
        }
      });
    }

    var btnDiskLoadFile = $('btnDualLoadDiskFile');
    var diskFileInput = $('dualDiskFileInput');
    if (btnDiskLoadFile && diskFileInput) {
      btnDiskLoadFile.addEventListener('click', function () {
        diskFileInput.click();
      });
      diskFileInput.addEventListener('change', function (e) {
        var entries = global.SpineFileLoader ? global.SpineFileLoader.wrapFileList(e.target.files) : [];
        e.target.value = '';
        if (entries.length) {
          self.loadCustomDiskEntries(entries);
        }
      });
    }

    var btnRetryDisk = $('btnDualDiskRetry');
    if (btnRetryDisk) {
      btnRetryDisk.addEventListener('click', function () {
        self.reloadDiskFromSource({ manual: true });
      });
    }

    // Draggable split divider
    this._bindSplitter();
  };

  SpineDualViewer.prototype._bindSplitter = function () {
    var splitter = $('dualSplitter');
    var splitArea = $('viewportSplitArea');
    if (!splitter || !splitArea) return;
    var self = this;
    var dragging = false;

    splitter.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !self.active) return;
      e.preventDefault();
      dragging = true;
      splitter.classList.add('dragging');
      document.body.style.cursor = self.layout === 'horizontal' ? 'col-resize' : 'row-resize';
    });

    splitter.addEventListener('dblclick', function () {
      if (!self.active) return;
      self.splitRatio = 0.5;
      self._applySplitFlex();
    });

    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var rect = splitArea.getBoundingClientRect();
      var ratio;
      if (self.layout === 'horizontal') {
        ratio = (e.clientX - rect.left) / Math.max(1, rect.width);
      } else {
        ratio = (e.clientY - rect.top) / Math.max(1, rect.height);
      }
      if (self.swapped) ratio = 1 - ratio;
      self.splitRatio = Math.max(0.2, Math.min(0.8, ratio));
      self._applySplitFlex();
    });

    window.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('dragging');
      document.body.style.cursor = '';
    });
  };

  SpineDualViewer.prototype._bindDiskCanvasInteraction = function (canvas) {
    var self = this;

    canvas.addEventListener('wheel', function (e) {
      if (!self.active || !self.diskEngine || !self.diskEngine.skeleton) return;
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.12 : (1 / 1.12);
      self.diskEngine.setViewScale(self.diskEngine.viewScale * factor, e.clientX, e.clientY);
    }, { passive: false });

    canvas.addEventListener('auxclick', function (e) {
      if (e.button === 1) e.preventDefault();
    });

    canvas.addEventListener('mousedown', function (e) {
      if (!self.active || !self.diskEngine || !self.diskEngine.skeleton) return;
      // Allow both Left-drag and Middle-drag to pan the read-only Disk preview canvas!
      if (e.button === 0 || e.button === 1) {
        e.preventDefault();
        self._diskPanning = true;
        self._diskLastX = e.clientX;
        self._diskLastY = e.clientY;
        canvas.classList.add('dragging');
      }
    });

    window.addEventListener('mousemove', function (e) {
      if (!self._diskPanning || !self.diskEngine) return;
      var dx = e.clientX - self._diskLastX;
      var dy = e.clientY - self._diskLastY;
      self._diskLastX = e.clientX;
      self._diskLastY = e.clientY;
      self.diskEngine.panBy(dx, dy);
    });

    window.addEventListener('mouseup', function () {
      if (!self._diskPanning) return;
      self._diskPanning = false;
      canvas.classList.remove('dragging');
    });
  };

  // =========================================================================
  // Activation & Layout State
  // =========================================================================

  SpineDualViewer.prototype.setActive = function (isActive, opts) {
    opts = opts || {};
    var next = !!isActive;
    var wasActive = this.active;
    this.active = next;

    var vp = $('viewportContainer');
    var dualBar = $('dualToolbar');
    var diskPane = $('dualDiskPane');
    var splitter = $('dualSplitter');
    var toolBadge = $('dualToolPaneBadge');

    if (vp) vp.classList.toggle('dual-mode', next);
    if (dualBar) dualBar.classList.toggle('hidden', !next);
    if (diskPane) diskPane.classList.toggle('hidden', !next);
    if (splitter) splitter.classList.toggle('hidden', !next);
    if (toolBadge) toolBadge.classList.toggle('hidden', !next);

    this._applyLayoutClasses();
    this._applySplitFlex();

    if (next) {
      var engine = this._ensureDiskEngine();
      if (engine) {
        engine.setRenderEnabled(true);
      }
      var st = this.hooks.getState ? this.hooks.getState() : null;
      var activeBundle = st && st.activeBundle;
      var needLoad = !!(activeBundle && (
        !this.diskBundle ||
        this._diskDirty ||
        opts.forceReloadDisk ||
        this._diskMatchesBundleId !== activeBundle.id
      ));
      if (needLoad) {
        this.reloadDiskFromSource({
          externalUpdate: !!opts.externalUpdate,
          changedFile: opts.changedFile || this.diskChangedFile
        });
      } else if (this.diskEngine && this.diskEngine.skeleton) {
        this._syncOptionsFromTool();
        this.syncCameraFromTool();
        this._syncDiskFrameFromTool(true);
      }
      this.refreshUi();
    } else {
      if (this.diskEngine) {
        this.diskEngine.setRenderEnabled(false);
      }
    }

    if (wasActive !== next) {
      if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
        requestAnimationFrame(function () { global.__REFRESH_ICON_COLLAPSE__(); });
      }
      if (this.hooks.onNotifyStateChange) this.hooks.onNotifyStateChange();
    }
  };

  SpineDualViewer.prototype.setLayout = function (layout) {
    if (layout !== 'horizontal' && layout !== 'vertical') return;
    this.layout = layout;
    this._applyLayoutClasses();
    this._applySplitFlex();
    this.refreshUi();
    if (this.hooks.onNotifyStateChange) this.hooks.onNotifyStateChange();
  };

  SpineDualViewer.prototype.setSwapped = function (swapped) {
    this.swapped = !!swapped;
    this._applyLayoutClasses();
    this._applySplitFlex();
    this.refreshUi();
    if (this.hooks.onNotifyStateChange) this.hooks.onNotifyStateChange();
  };

  SpineDualViewer.prototype.setSyncCamera = function (linked) {
    this.syncCamera = !!linked;
    if (this.diskEngine) {
      this.diskEngine.setExternalBounds(this.syncCamera && this.toolEngine ? this.toolEngine.bounds : null);
      if (this.syncCamera) this.syncCameraFromTool();
    }
    this.refreshUi();
    if (this.hooks.onNotifyStateChange) this.hooks.onNotifyStateChange();
  };

  SpineDualViewer.prototype.setSyncPlayback = function (linked) {
    this.syncPlayback = !!linked;
    if (this.diskEngine) {
      this.diskEngine.externalClockSync = this.syncPlayback;
      if (this.syncPlayback) {
        this._syncDiskFrameFromTool(true);
      } else {
        this.diskEngine.setPlaying(!!(this.toolEngine && this.toolEngine.playing));
      }
    }
    this.refreshUi();
    if (this.hooks.onNotifyStateChange) this.hooks.onNotifyStateChange();
  };

  SpineDualViewer.prototype._applyLayoutClasses = function () {
    var splitArea = $('viewportSplitArea');
    if (!splitArea) return;
    splitArea.classList.toggle('dual-vertical', this.layout === 'vertical');
    splitArea.classList.toggle('dual-swapped', this.swapped);
  };

  SpineDualViewer.prototype._applySplitFlex = function () {
    var diskPane = $('dualDiskPane');
    var toolPane = $('toolViewportPane');
    if (!diskPane || !toolPane) return;
    if (!this.active) {
      diskPane.style.flex = '';
      toolPane.style.flex = '';
      return;
    }
    var diskPct = Math.round(this.splitRatio * 1000) / 10;
    var toolPct = Math.round((1 - this.splitRatio) * 1000) / 10;
    diskPane.style.flex = '0 0 calc(' + diskPct + '% - 3px)';
    toolPane.style.flex = '0 0 calc(' + toolPct + '% - 3px)';
  };

  // =========================================================================
  // Loading & Live Reloading the Disk Version
  // =========================================================================

  SpineDualViewer.prototype.onToolSkeletonLoaded = function (bundle, opts) {
    opts = opts || {};
    this._diskMatchesBundleId = bundle ? bundle.id : null;
    this.diskError = null;
    this._setDiskError(null);

    if (opts.syncedWithDisk) {
      this.diskUpdatedExternally = false;
      this.diskChangedFile = null;
      this._setDualAlertDot(false);
    }

    if (!bundle) {
      this.reset();
      return;
    }

    if (this.active) {
      this.reloadDiskFromSource({ fromToolLoad: true });
    } else {
      this._diskDirty = true;
      this.refreshUi();
    }
  };

  SpineDualViewer.prototype.onDiskFileChanged = function (data) {
    this.diskUpdatedExternally = true;
    this.diskChangedFile = data && data.relPath ? data.relPath : null;
    this._diskDirty = true;
    this._setDualAlertDot(true);

    if (this.active) {
      this.reloadDiskFromSource({
        externalUpdate: true,
        changedFile: this.diskChangedFile
      });
    } else {
      this.refreshUi();
    }
  };

  SpineDualViewer.prototype.reloadDiskFromSource = function (opts) {
    opts = opts || {};
    var self = this;
    var st = this.hooks.getState ? this.hooks.getState() : null;
    var toolBundle = st && st.activeBundle;
    if (!toolBundle || !toolBundle.ready) {
      this.refreshUi();
      return Promise.resolve({ loaded: false, reason: 'No active skeleton loaded' });
    }

    var engine = this._ensureDiskEngine();
    if (!engine) return Promise.resolve({ loaded: false, reason: 'Disk WebGL engine unavailable' });

    var seq = ++this._loadingSeq;
    this._setDiskLoading(true);
    this._setDiskError(null);

    var bundlePromise;
    var sourceKind;
    if (toolBundle._workspaceItem && global.SpineFileLoader) {
      sourceKind = 'workspace';
      bundlePromise = global.SpineFileLoader.fetchWorkspaceBundle(toolBundle._workspaceItem, true);
    } else {
      sourceKind = 'snapshot';
      bundlePromise = Promise.resolve(toolBundle);
    }

    var rtOverride = this.hooks.getRuntimeOverride ? this.hooks.getRuntimeOverride() : 'auto';

    return bundlePromise.then(function (freshBundle) {
      if (seq !== self._loadingSeq) return { loaded: false, stale: true };
      if (!freshBundle || !freshBundle.ready) {
        throw new Error('Disk Spine bundle is incomplete (missing atlas or texture).');
      }
      return engine.loadBundle(freshBundle, rtOverride).then(function (meta) {
        if (seq !== self._loadingSeq) return { loaded: false, stale: true };
        self.diskBundle = freshBundle;
        self.diskMeta = meta;
        self.diskLoadedAt = Date.now();
        self.diskSourceKind = sourceKind;
        self._diskMatchesBundleId = toolBundle.id;
        self._diskDirty = false;
        self._lastSyncedAnim = null;
        self._lastSyncedTime = -1;
        self._lastSyncedSkinsKey = '';
        self._setDiskLoading(false);

        self._syncOptionsFromTool();
        engine.externalClockSync = self.syncPlayback;
        engine.setExternalBounds(self.syncCamera && self.toolEngine ? self.toolEngine.bounds : null);
        if (self.syncCamera) {
          self.syncCameraFromTool();
        }
        self._populateDiskAnimSelect(meta.animations || []);
        self._syncDiskFrameFromTool(true);

        if (opts.externalUpdate) {
          self._pulseDiskBadge();
        }
        self.refreshUi();
        if (self.hooks.onNotifyStateChange) self.hooks.onNotifyStateChange();
        return { loaded: true, sourceKind: sourceKind, loadedAt: self.diskLoadedAt };
      });
    }).catch(function (err) {
      if (seq !== self._loadingSeq) return { loaded: false, stale: true };
      self._setDiskLoading(false);
      var msg = err && err.message ? err.message : String(err);
      self._setDiskError('Failed to load disk version: ' + msg);
      self.refreshUi();
      return { loaded: false, error: msg };
    });
  };

  SpineDualViewer.prototype.loadCustomDiskEntries = function (entries) {
    var self = this;
    var engine = this._ensureDiskEngine();
    if (!engine || !global.SpineFileLoader) return Promise.resolve();

    // Merge with tool's atlas/textures if user only picked a single updated .json/.skel file!
    var st = this.hooks.getState ? this.hooks.getState() : null;
    var toolBundle = st && st.activeBundle;

    var seq = ++this._loadingSeq;
    this._setDiskLoading(true);
    this._setDiskError(null);

    return global.SpineFileLoader.analyzeFileEntries(entries).then(function (analyzed) {
      if (seq !== self._loadingSeq) return;
      var bundle = analyzed.bundles.find(function (b) { return b.ready; }) || analyzed.bundles[0];
      if (!bundle) {
        throw new Error('No Spine skeleton (.json / .skel) found in selected file(s).');
      }
      // If user only picked a .json/.skel, inherit atlas & texture pages from the loaded Tool bundle!
      if (!bundle.ready && toolBundle && toolBundle.atlas && toolBundle.pageImages) {
        bundle = Object.assign({}, bundle, {
          atlas: bundle.atlas || toolBundle.atlas,
          atlasName: bundle.atlasName || toolBundle.atlasName,
          atlasPages: (bundle.atlasPages && bundle.atlasPages.length) ? bundle.atlasPages : toolBundle.atlasPages,
          pageImages: (bundle.pageImages && Object.keys(bundle.pageImages).length) ? bundle.pageImages : toolBundle.pageImages,
          matchedImages: (bundle.matchedImages && bundle.matchedImages.length) ? bundle.matchedImages : toolBundle.matchedImages,
          missingPages: [],
          autoPma: bundle.atlas ? bundle.autoPma : toolBundle.autoPma,
          ready: true
        });
      }
      if (!bundle.ready) {
        throw new Error('Selected file is missing .atlas or textures.');
      }

      var rtOverride = self.hooks.getRuntimeOverride ? self.hooks.getRuntimeOverride() : 'auto';
      return engine.loadBundle(bundle, rtOverride).then(function (meta) {
        if (seq !== self._loadingSeq) return;
        self.diskBundle = bundle;
        self.diskMeta = meta;
        self.diskLoadedAt = Date.now();
        self.diskSourceKind = 'custom';
        self.diskUpdatedExternally = true;
        self.diskChangedFile = bundle.skeletonName;
        self._diskDirty = false;
        self._lastSyncedAnim = null;
        self._lastSyncedTime = -1;
        self._setDiskLoading(false);

        self._syncOptionsFromTool();
        engine.externalClockSync = self.syncPlayback;
        engine.setExternalBounds(self.syncCamera && self.toolEngine ? self.toolEngine.bounds : null);
        if (self.syncCamera) self.syncCameraFromTool();
        self._populateDiskAnimSelect(meta.animations || []);
        self._syncDiskFrameFromTool(true);
        self._pulseDiskBadge();
        self.refreshUi();
      });
    }).catch(function (err) {
      if (seq !== self._loadingSeq) return;
      self._setDiskLoading(false);
      self._setDiskError(err && err.message ? err.message : String(err));
      self.refreshUi();
    });
  };

  // =========================================================================
  // Real-Time Synchronization (Tool <-> Disk)
  // =========================================================================

  SpineDualViewer.prototype._syncOptionsFromTool = function () {
    if (!this.diskEngine || !this.toolEngine) return;
    var src = this.toolEngine.options;
    var keys = [
      'bgMode', 'bgColor', 'flipX', 'flipY', 'drawGrid',
      'drawBones', 'drawMeshTriangles', 'drawBoundingBoxes', 'drawPaths', 'drawClipping',
      'loop', 'timeScale', 'defaultMix'
    ];
    for (var i = 0; i < keys.length; i++) {
      this.diskEngine.setOption(keys[i], src[keys[i]]);
    }
  };

  SpineDualViewer.prototype.onToolOptionChanged = function (key, value) {
    if (!this.diskEngine) return;
    if (key === 'premultipliedAlpha') {
      this.diskEngine.setOption(key, value);
      return;
    }
    if (key === 'bgMode' || key === 'bgColor' || key === 'flipX' || key === 'flipY' ||
        key === 'drawGrid' || key === 'drawBones' || key === 'drawMeshTriangles' ||
        key === 'drawBoundingBoxes' || key === 'drawPaths' || key === 'drawClipping' ||
        key === 'loop' || key === 'timeScale' || key === 'defaultMix') {
      this.diskEngine.setOption(key, value);
    }
  };

  SpineDualViewer.prototype.onToolCameraChange = function () {
    if (!this.active || !this.syncCamera || this._syncingCamera) return;
    this.syncCameraFromTool();
  };

  SpineDualViewer.prototype.syncCameraFromTool = function () {
    if (!this.diskEngine || !this.toolEngine || this._syncingCamera) return;
    this._syncingCamera = true;
    try {
      this.diskEngine.setExternalBounds(this.toolEngine.bounds);
      this.diskEngine.viewScale = this.toolEngine.viewScale;
      this.diskEngine.panX = this.toolEngine.panX;
      this.diskEngine.panY = this.toolEngine.panY;
      this._updateDiskZoomReadout();
    } finally {
      this._syncingCamera = false;
    }
  };

  SpineDualViewer.prototype._onDiskCameraChange = function (scale, panX, panY) {
    this._updateDiskZoomReadout();
    if (!this.active || !this.syncCamera || this._syncingCamera || !this.toolEngine) return;
    this._syncingCamera = true;
    try {
      this.toolEngine.viewScale = scale;
      this.toolEngine.panX = panX;
      this.toolEngine.panY = panY;
      if (this.toolEngine.callbacks && this.toolEngine.callbacks.onCameraChange) {
        this.toolEngine.callbacks.onCameraChange(scale, panX, panY);
      }
    } finally {
      this._syncingCamera = false;
    }
  };

  SpineDualViewer.prototype._updateDiskZoomReadout = function () {
    var el = $('dualDiskZoom');
    if (!el || !this.diskEngine) return;
    el.textContent = Math.round((this.diskEngine.viewScale || 1) * 100) + '%';
  };

  SpineDualViewer.prototype._beforeDiskRender = function () {
    if (!this.active || !this.diskEngine || !this.diskEngine.skeleton) return;
    if (this.syncCamera && this.toolEngine) {
      this.diskEngine.setExternalBounds(this.toolEngine.bounds);
      if (!this._syncingCamera) {
        this.diskEngine.viewScale = this.toolEngine.viewScale;
        this.diskEngine.panX = this.toolEngine.panX;
        this.diskEngine.panY = this.toolEngine.panY;
      }
    }
    if (this.syncPlayback) {
      this._syncDiskFrameFromTool(false);
    }
  };

  SpineDualViewer.prototype._syncDiskFrameFromTool = function (force) {
    var dEng = this.diskEngine;
    var tEng = this.toolEngine;
    if (!dEng || !dEng.skeleton || !tEng || !tEng.skeleton) return;

    // 1. Sync skins if changed
    var tSkins = tEng.selectedSkins || [];
    var skinsKey = tSkins.join('\x00');
    if (force || skinsKey !== this._lastSyncedSkinsKey) {
      this._lastSyncedSkinsKey = skinsKey;
      var dAvail = dEng.getSkins();
      var matchedSkins = tSkins.filter(function (s) { return dAvail.indexOf(s) !== -1; });
      if (matchedSkins.length > 0) {
        dEng.setSkins(matchedSkins);
      }
    }

    // 2. Sync animation & exact frame time
    var tAnim = tEng.currentAnimation || '';
    var tTime = tEng.currentTime || 0;
    var missingBanner = $('dualDiskAnimMissing');

    if (!tAnim) {
      if (missingBanner) missingBanner.classList.add('hidden');
      if (force || this._lastSyncedAnim !== '') {
        this._lastSyncedAnim = '';
        dEng.playAnimation('', false);
      }
      return;
    }

    var diskAnimObj = dEng.skeletonData ? dEng.skeletonData.findAnimation(tAnim) : null;
    if (!diskAnimObj) {
      if (missingBanner) {
        missingBanner.textContent = 'Anim "' + tAnim + '" not in disk file';
        missingBanner.classList.remove('hidden');
      }
      if (force || this._lastSyncedAnim !== '__missing__:' + tAnim) {
        this._lastSyncedAnim = '__missing__:' + tAnim;
        dEng.animationState.clearTracks();
        dEng.skeleton.setToSetupPose();
        dEng._applyFlip();
        dEng._updateWorldTransform(0, true);
      }
      return;
    }

    if (missingBanner) missingBanner.classList.add('hidden');

    var diskDur = diskAnimObj.duration || 0;
    var mappedTime = diskDur > 0
      ? (tEng.options.loop ? (tTime % diskDur) : Math.min(tTime, diskDur))
      : 0;

    if (force || this._lastSyncedAnim !== tAnim) {
      this._lastSyncedAnim = tAnim;
      dEng.playAnimation(tAnim, false);
      var sel = $('dualDiskAnimSelect');
      if (sel) sel.value = tAnim;
    }

    if (force || Math.abs(mappedTime - this._lastSyncedTime) > 0.0002) {
      this._lastSyncedTime = mappedTime;
      dEng.seek(mappedTime);
    }
  };

  // =========================================================================
  // Resolution Actions (Accept Disk -> Tool, Save Tool -> Disk)
  // =========================================================================

  SpineDualViewer.prototype.acceptDiskIntoTool = function () {
    var self = this;
    var st = this.hooks.getState ? this.hooks.getState() : null;
    if (!st || !st.activeBundle) return Promise.resolve();

    // Workspace asset: hot-reload tool directly from disk
    if (st.activeBundle._workspaceItem && this.hooks.onRequestHotReloadTool) {
      return this.hooks.onRequestHotReloadTool().then(function () {
        self.diskUpdatedExternally = false;
        self.diskChangedFile = null;
        self._setDualAlertDot(false);
        self.reloadDiskFromSource({ manual: false });
        self.refreshUi();
      });
    }

    // Non-workspace drag-and-drop: if custom disk bundle loaded, load it into tool; otherwise reset tool overrides
    if (this.diskSourceKind === 'custom' && this.diskBundle && this.hooks.onLoadBundleIntoTool) {
      return this.hooks.onLoadBundleIntoTool(this.diskBundle).then(function () {
        self.diskUpdatedExternally = false;
        self._setDualAlertDot(false);
        self.refreshUi();
      });
    }

    if (this.toolEngine) {
      this.toolEngine.resetAllOverrides();
      this.toolEngine.resetSlotVisibility();
      if (typeof this.toolEngine.resetAllModifiedAnimations === 'function') {
        this.toolEngine.resetAllModifiedAnimations();
      }
      if (this.hooks.onAfterToolReset) this.hooks.onAfterToolReset();
      if (this.hooks.onToast) this.hooks.onToast('↺ Reset Tool edits to match Disk snapshot');
      this.refreshUi();
    }
    return Promise.resolve();
  };

  SpineDualViewer.prototype.saveToolToDisk = function () {
    var self = this;
    if (!this.hooks.onRequestSaveToolToDisk) return Promise.resolve();
    var btn = $('btnDualSaveToDisk');
    if (btn) btn.disabled = true;

    return this.hooks.onRequestSaveToolToDisk().then(function (res) {
      if (btn) btn.disabled = false;
      if (res && res.applied) {
        self.diskUpdatedExternally = false;
        self.diskChangedFile = null;
        self._setDualAlertDot(false);
        self.reloadDiskFromSource({ manual: false });
        self.refreshUi();
      }
      return res;
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      if (self.hooks.onToast) {
        self.hooks.onToast('⚠ Save failed: ' + (err && err.message ? err.message : String(err)));
      }
    });
  };

  // =========================================================================
  // Composite Dual Screenshot Capture (for UI button & MCP capture_viewport)
  // =========================================================================

  SpineDualViewer.prototype.captureCompositePngDataUrl = function (target) {
    var mode = target || 'dual';
    if (mode === 'tool') {
      return this.toolEngine ? this.toolEngine.capturePngDataUrl() : '';
    }
    if (mode === 'disk') {
      if (!this.diskEngine || !this.diskEngine.skeleton) {
        throw new Error('Disk preview is not loaded yet. Switch to Dual Mode first.');
      }
      this.diskEngine._renderFrame(0);
      return this.diskEngine.capturePngDataUrl();
    }

    // Composite both screens with crisp labels
    if (!this.toolEngine || !this.toolEngine.canvas) return '';
    if (!this.diskEngine || !this.diskEngine.canvas || !this.diskEngine.skeleton) {
      return this.toolEngine.capturePngDataUrl();
    }

    this.toolEngine._renderFrame(0);
    this.diskEngine._renderFrame(0);

    var cDisk = this.diskEngine.canvas;
    var cTool = this.toolEngine.canvas;
    var first = this.swapped ? { canvas: cTool, label: 'EDITING (TOOL)', accent: '#5b8cff' } : { canvas: cDisk, label: 'DISK VERSION', accent: '#4ade80' };
    var second = this.swapped ? { canvas: cDisk, label: 'DISK VERSION', accent: '#4ade80' } : { canvas: cTool, label: 'EDITING (TOOL)', accent: '#5b8cff' };

    var gap = 4;
    var out = document.createElement('canvas');
    if (this.layout === 'vertical') {
      out.width = Math.max(first.canvas.width, second.canvas.width);
      out.height = first.canvas.height + second.canvas.height + gap;
    } else {
      out.width = first.canvas.width + second.canvas.width + gap;
      out.height = Math.max(first.canvas.height, second.canvas.height);
    }

    var ctx = out.getContext('2d');
    ctx.fillStyle = '#0f1117';
    ctx.fillRect(0, 0, out.width, out.height);

    var drawLabel = function (x, y, text, color) {
      ctx.save();
      ctx.font = 'bold 13px "JetBrains Mono", Consolas, monospace';
      var padX = 10;
      var w = ctx.measureText(text).width + padX * 2 + 12;
      var h = 24;
      ctx.fillStyle = 'rgba(15, 18, 26, 0.86)';
      ctx.fillRect(x + 10, y + 10, w, h);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 10, y + 10, w, h);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x + 21, y + 22, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#eef2ff';
      ctx.fillText(text, x + 31, y + 27);
      ctx.restore();
    };

    ctx.drawImage(first.canvas, 0, 0);
    drawLabel(0, 0, first.label, first.accent);

    if (this.layout === 'vertical') {
      ctx.fillStyle = '#3e4559';
      ctx.fillRect(0, first.canvas.height, out.width, gap);
      ctx.drawImage(second.canvas, 0, first.canvas.height + gap);
      drawLabel(0, first.canvas.height + gap, second.label, second.accent);
    } else {
      ctx.fillStyle = '#3e4559';
      ctx.fillRect(first.canvas.width, 0, gap, out.height);
      ctx.drawImage(second.canvas, first.canvas.width + gap, 0);
      drawLabel(first.canvas.width + gap, 0, second.label, second.accent);
    }

    var url = out.toDataURL('image/png');
    out.width = 0;
    out.height = 0;
    return url;
  };

  // =========================================================================
  // UI Refresh & Diff Summary
  // =========================================================================

  SpineDualViewer.prototype.getSnapshot = function () {
    return {
      active: this.active,
      layout: this.layout,
      swapped: this.swapped,
      syncCamera: this.syncCamera,
      syncPlayback: this.syncPlayback,
      autoDualOnDiskChange: this.autoDualOnDiskChange,
      diskSourceKind: this.diskSourceKind,
      diskLoaded: !!(this.diskEngine && this.diskEngine.skeleton),
      diskLoadedAt: this.diskLoadedAt || null,
      diskUpdatedExternally: this.diskUpdatedExternally,
      diskChangedFile: this.diskChangedFile,
      diskError: this.diskError
    };
  };

  SpineDualViewer.prototype._populateDiskAnimSelect = function (anims) {
    var sel = $('dualDiskAnimSelect');
    if (!sel) return;
    sel.innerHTML = '';
    for (var i = 0; i < anims.length; i++) {
      var opt = document.createElement('option');
      opt.value = anims[i].name;
      opt.textContent = anims[i].name;
      sel.appendChild(opt);
    }
    if (this.diskEngine && this.diskEngine.currentAnimation) {
      sel.value = this.diskEngine.currentAnimation;
    }
  };

  SpineDualViewer.prototype._updateDiskPlayButton = function () {
    var btn = $('btnDualDiskPlay');
    if (!btn || !this.diskEngine) return;
    btn.textContent = this.diskEngine.playing ? '❚❚' : '▶';
    btn.title = this.diskEngine.playing ? 'Pause Disk Preview' : 'Play Disk Preview';
  };

  SpineDualViewer.prototype._setDiskLoading = function (loading) {
    var el = $('dualDiskLoading');
    if (el) el.classList.toggle('hidden', !loading);
  };

  SpineDualViewer.prototype._setDiskError = function (msg) {
    this.diskError = msg || null;
    var box = $('dualDiskError');
    var txt = $('dualDiskErrorText');
    if (box) box.classList.toggle('hidden', !msg);
    if (txt) txt.textContent = msg || '';
  };

  SpineDualViewer.prototype._pulseDiskBadge = function () {
    var badge = $('dualDiskPaneBadge');
    if (!badge) return;
    badge.classList.remove('dual-pulse');
    void badge.offsetWidth;
    badge.classList.add('dual-pulse');
  };

  SpineDualViewer.prototype._setDualAlertDot = function (show) {
    var dot = $('dualModeAlertDot');
    if (dot) dot.classList.toggle('hidden', !show);
  };

  SpineDualViewer.prototype.refreshUi = function () {
    var st = this.hooks.getState ? this.hooks.getState() : null;
    var toolBundle = st && st.activeBundle;
    var sum = (st && st.exporter) ? st.exporter.getChangesSummary() : null;
    var pending = sum ? sum.totalChanges : 0;
    var isWorkspace = !!(toolBundle && toolBundle._workspaceItem);
    var isJson = !!(toolBundle && toolBundle.skeletonType === 'json');

    // Toolbar toggles
    var btnLayout = $('btnDualLayout');
    if (btnLayout) {
      var lbl = btnLayout.querySelector('.btn-label');
      if (lbl) lbl.textContent = this.layout === 'horizontal' ? 'Split H' : 'Split V';
      btnLayout.title = this.layout === 'horizontal' ? 'Side-by-Side Split (click for Top/Bottom)' : 'Top/Bottom Split (click for Side-by-Side)';
    }
    var btnSwap = $('btnDualSwap');
    if (btnSwap) btnSwap.classList.toggle('active', this.swapped);

    var btnLinkCam = $('btnDualLinkCam');
    if (btnLinkCam) btnLinkCam.classList.toggle('active', this.syncCamera);

    var btnLinkPlay = $('btnDualLinkPlay');
    if (btnLinkPlay) btnLinkPlay.classList.toggle('active', this.syncPlayback);

    // Independent Disk controls visibility (show anim/play when Link Play is OFF)
    var diskIndep = $('dualDiskIndepControls');
    if (diskIndep) diskIndep.classList.toggle('hidden', this.syncPlayback);
    this._updateDiskPlayButton();

    // Resolution button states
    var btnReload = $('btnDualReloadDisk');
    if (btnReload) btnReload.disabled = !toolBundle;

    var btnUseDisk = $('btnDualUseDisk');
    if (btnUseDisk) {
      btnUseDisk.disabled = !toolBundle;
      var useLbl = btnUseDisk.querySelector('.btn-label');
      if (useLbl) useLbl.textContent = isWorkspace ? 'Use Disk' : 'Reset Tool';
    }

    var btnSave = $('btnDualSaveToDisk');
    if (btnSave) {
      var canSave = isWorkspace && isJson && pending > 0 && !!(st && st.liveBridge && st.liveBridge.connected);
      btnSave.disabled = !canSave;
      btnSave.title = !isWorkspace
        ? 'Save Tool -> Disk requires a Workspace Spine loaded from the Cocos project (use Export .zip for external dropped files)'
        : (!isJson
          ? 'Binary .skel cannot be patched directly on disk'
          : (pending === 0
            ? 'No pending tool edits to save to disk'
            : 'Write ' + pending + ' tool edit(s) to disk (atomic write + .bak backup)'));
    }

    // Disk Pane Header Badge
    var diskTitle = $('dualDiskBadgeTitle');
    var diskMeta = $('dualDiskBadgeMeta');
    if (diskTitle) {
      diskTitle.textContent = this.diskSourceKind === 'snapshot'
        ? 'DISK (ORIGINAL)'
        : (this.diskSourceKind === 'custom' ? 'DISK (FILE)' : 'DISK VERSION');
    }
    if (diskMeta) {
      if (this.diskError) {
        diskMeta.textContent = 'Error';
        diskMeta.className = 'dual-pane-meta err';
      } else if (this.diskUpdatedExternally && this.diskLoadedAt) {
        diskMeta.textContent = 'Updated ' + formatClock(this.diskLoadedAt);
        diskMeta.className = 'dual-pane-meta updated';
      } else if (this.diskLoadedAt) {
        diskMeta.textContent = (this.diskBundle ? this.diskBundle.skeletonName : 'Loaded') + ' · ' + formatClock(this.diskLoadedAt);
        diskMeta.className = 'dual-pane-meta';
      } else {
        diskMeta.textContent = 'Not loaded';
        diskMeta.className = 'dual-pane-meta';
      }
    }

    // Tool Pane Header Badge
    var toolMeta = $('dualToolBadgeMeta');
    if (toolMeta) {
      if (pending > 0) {
        toolMeta.textContent = pending + ' edit' + (pending === 1 ? '' : 's');
        toolMeta.className = 'dual-pane-meta dirty';
      } else {
        toolMeta.textContent = 'No edits';
        toolMeta.className = 'dual-pane-meta';
      }
    }

    // Top Dual Diff Summary Pill
    var diffPill = $('dualDiffSummary');
    if (diffPill) {
      var parts = [];
      if (this.diskUpdatedExternally) parts.push('Disk updated');
      if (pending > 0) parts.push(pending + ' tool edit' + (pending === 1 ? '' : 's'));

      // Structural delta check between disk skeleton and tool skeleton
      if (this.diskEngine && this.diskEngine.skeletonData && this.toolEngine && this.toolEngine.skeletonData) {
        var dData = this.diskEngine.skeletonData;
        var tData = this.toolEngine.skeletonData;
        var dB = (dData.bones || []).length, tB = (tData.bones || []).length;
        var dS = (dData.slots || []).length, tS = (tData.slots || []).length;
        var dA = (dData.animations || []).length, tA = (tData.animations || []).length;
        if (dB !== tB) parts.push('Bones ' + dB + ' vs ' + tB);
        if (dS !== tS) parts.push('Slots ' + dS + ' vs ' + tS);
        if (dA !== tA) parts.push('Anims ' + dA + ' vs ' + tA);
      }

      if (parts.length === 0) {
        diffPill.textContent = toolBundle ? 'In Sync' : 'Load a skeleton';
        diffPill.className = 'dual-diff-pill synced';
      } else {
        diffPill.textContent = parts.join(' · ');
        diffPill.className = 'dual-diff-pill ' + (this.diskUpdatedExternally ? 'conflict' : 'edited');
      }
    }

    this._updateDiskZoomReadout();
  };

  SpineDualViewer.prototype.reset = function () {
    this._loadingSeq++;
    this.diskBundle = null;
    this.diskMeta = null;
    this.diskLoadedAt = 0;
    this.diskUpdatedExternally = false;
    this.diskChangedFile = null;
    this.diskSourceKind = 'none';
    this.diskError = null;
    this._diskDirty = false;
    this._diskMatchesBundleId = null;
    this._lastSyncedAnim = null;
    this._lastSyncedTime = -1;
    this._lastSyncedSkinsKey = '';
    this._setDiskLoading(false);
    this._setDiskError(null);
    this._setDualAlertDot(false);
    if (this.diskEngine) {
      this.diskEngine.disposeSkeleton();
    }
    var missingBanner = $('dualDiskAnimMissing');
    if (missingBanner) missingBanner.classList.add('hidden');
    var sel = $('dualDiskAnimSelect');
    if (sel) sel.innerHTML = '';
    this.refreshUi();
  };

  global.SpineDualViewer = SpineDualViewer;
})(window);

/**
 * SpineDopeSheet — Authentic Spine Editor Dope Sheet Bottom Panel
 * Tracks all bone, slot, event, draw-order, and constraint animation timelines
 * with live property readouts, high-DPI canvas keyframe grid, direct drag/box-scale,
 * Auto-Key, curve/bezier editing, quick retiming, copy/paste, and undo/redo.
 */
(function (global) {
  'use strict';

  var FPS = 30;
  var ROW_H = 24;
  var RULER_H = 26;
  var LEFT_PAD = 18;
  var TIME_EPS = 0.0005;

  function $(id) { return document.getElementById(id); }

  function r4(v) {
    if (typeof v !== 'number' || !isFinite(v)) return 0;
    var n = Math.round(v * 10000) / 10000;
    return Object.is(n, -0) ? 0 : n;
  }

  function fmt(v, d) {
    if (typeof v !== 'number' || !isFinite(v)) return '0';
    var n = Number(v.toFixed(typeof d === 'number' ? d : 1));
    return Object.is(n, -0) ? '0' : String(n);
  }

  function formatFrameLabel(t) {
    var f = (t || 0) * FPS;
    var nearest = Math.round(f);
    if (Math.abs(f - nearest) < 0.02) return String(nearest);
    return Number(f.toFixed(1)).toString();
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, isFinite(v) ? v : 0));
  }

  function rgbToHex(r, g, b) {
    var h = function (f) {
      var n = Math.round(clamp01(f) * 255);
      return (n < 16 ? '0' : '') + n.toString(16);
    };
    return '#' + (h(r) + h(g) + h(b)).toUpperCase();
  }

  function hexToRgb01(hex) {
    var clean = String(hex || '#ffffff').replace('#', '');
    if (clean.length === 3) clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    var n = parseInt(clean, 16);
    if (isNaN(n)) return { r: 1, g: 1, b: 1 };
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255
    };
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function keysValuesEqual(track, k1, k2) {
    if (!k1 || !k2 || !k1.values || !k2.values) return false;
    var a = k1.values, b = k2.values;
    var pt = track.propType;
    if (pt === 'rotate') return Math.abs((a.angle || 0) - (b.angle || 0)) < 0.001;
    if (pt === 'translate' || pt === 'scale' || pt === 'shear') {
      return Math.abs((a.x || 0) - (b.x || 0)) < 0.001 && Math.abs((a.y || 0) - (b.y || 0)) < 0.001;
    }
    if (pt === 'translatex' || pt === 'translatey' || pt === 'scalex' || pt === 'scaley' ||
        pt === 'shearx' || pt === 'sheary' || pt === 'alpha') {
      return Math.abs((a.value || 0) - (b.value || 0)) < 0.001;
    }
    if (pt === 'attachment') return (a.name || null) === (b.name || null);
    if (pt === 'rgba' || pt === 'color') {
      return Math.abs((a.r || 0) - (b.r || 0)) < 0.002 &&
        Math.abs((a.g || 0) - (b.g || 0)) < 0.002 &&
        Math.abs((a.b || 0) - (b.b || 0)) < 0.002 &&
        Math.abs((a.a || 0) - (b.a || 0)) < 0.002;
    }
    if (pt === 'rgb') {
      return Math.abs((a.r || 0) - (b.r || 0)) < 0.002 &&
        Math.abs((a.g || 0) - (b.g || 0)) < 0.002 &&
        Math.abs((a.b || 0) - (b.b || 0)) < 0.002;
    }
    return false;
  }

  function formatKeyValueShort(track, k) {
    if (!k || !k.values) return '';
    var v = k.values;
    var pt = track.propType;
    if (pt === 'rotate') return fmt(v.angle, 1) + '°';
    if (pt === 'translate') return fmt(v.x, 1) + ', ' + fmt(v.y, 1);
    if (pt === 'scale') return fmt(v.x, 2) + ', ' + fmt(v.y, 2);
    if (pt === 'shear') return fmt(v.x, 1) + '°, ' + fmt(v.y, 1) + '°';
    if (pt === 'translatex' || pt === 'translatey') return fmt(v.value, 1);
    if (pt === 'scalex' || pt === 'scaley') return fmt(v.value, 2);
    if (pt === 'shearx' || pt === 'sheary') return fmt(v.value, 1) + '°';
    if (pt === 'attachment') return v.name ? v.name : '(none)';
    if (pt === 'rgba' || pt === 'color') return rgbToHex(v.r, v.g, v.b) + ' ' + Math.round(clamp01(v.a) * 100) + '%';
    if (pt === 'rgb') return rgbToHex(v.r, v.g, v.b);
    if (pt === 'alpha') return Math.round(clamp01(v.value) * 100) + '%';
    if (pt === 'rgba2' || pt === 'twocolor') return rgbToHex(v.r, v.g, v.b) + ' / ' + rgbToHex(v.r2, v.g2, v.b2);
    if (pt === 'event') return v.name || 'event';
    if (pt === 'drawOrder') return v.drawOrder ? 'custom' : 'setup';
    if (pt === 'deform') {
      var dAtt = (track.timeline && track.timeline.attachment) || track.attachment;
      var vCnt = (dAtt && dAtt.worldVerticesLength) ? (dAtt.worldVerticesLength >> 1) : (v.vertices ? (v.vertices.length >> 1) : 0);
      return vCnt > 0 ? (vCnt + ' verts') : 'mesh';
    }
    return '';
  }

  function cloneKeys(keys) {
    return (keys || []).map(function (k) {
      var valCopy = {};
      if (k.values) {
        for (var p in k.values) {
          if (Object.prototype.hasOwnProperty.call(k.values, p)) {
            valCopy[p] = Array.isArray(k.values[p]) ? k.values[p].slice() : k.values[p];
          }
        }
      }
      return {
        frameIndex: k.frameIndex,
        time: k.time,
        values: valCopy,
        curveType: k.curveType,
        bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
        rawCurve: k.rawCurve
      };
    });
  }

  function SpineDopeSheet(engine, callbacks) {
    this.engine = engine;
    this.callbacks = callbacks || {};

    this.isOpen = false;
    this.dockHeight = 296;
    this.treeWidth = 252;

    // Editor modes & filters
    this.autoKey = false;
    this.snapToFps = true;
    this.filterSelectedOnly = true; // Default ON: clicking a bone compactly focuses on that bone + its direct child slots
    this.lockedFilter = false;
    this.lockedNode = null;
    this._focusedNode = null;
    this._unkeyedChildSlotsExpanded = false;
    this.searchQuery = '';
    this.catFilter = { bone: true, slot: true, other: true };
    this.collapsedGroups = {}; // groupKey -> true

    // Timeline data cache
    this.animName = '';
    this.duration = 0;
    this.tracks = [];
    this.trackById = {};
    this.visibleRows = [];

    // Live tree DOM refs for zero-churn 30fps value updates
    this._treeLiveValueEls = {}; // trackId -> span
    this._treeKeyBtnEls = {};    // trackId -> button

    // Selection & clipboard
    // Key identifier string: trackId + '@' + frameIndex
    this.selectedKeys = {}; // { [keyUid]: { trackId, frameIndex } }
    this.hoveredHit = null;
    this.clipboard = null;  // { minTime, items: [{ trackId, propType, relTime, key }] }

    // Undo / Redo per session
    this.undoStack = [];
    this.redoStack = [];

    // Canvas viewport transform
    this.pxPerSec = 240;
    this.scrollX = 0;
    this.scrollY = 0;
    this._canvasW = 0;
    this._canvasH = 0;
    this._needsRedraw = true;
    this._rafScheduled = false;

    // Pointer interaction state
    this._interaction = null; // { mode: 'scrub'|'dragKeys'|'boxScale'|'marquee'|'pan', ... }
    this._syncingScroll = false;

    this._bindDom();
  }

  // =========================================================================
  // DOM Binding & Layout Controls
  // =========================================================================

  SpineDopeSheet.prototype._bindDom = function () {
    var self = this;

    // Toggle buttons
    var btnTop = $('btnToggleDopeSheet');
    var btnBar = $('btnTransportDopeSheet');
    var btnClose = $('btnCloseDopeSheet');
    if (btnTop) btnTop.addEventListener('click', function () { self.toggle(); });
    if (btnBar) btnBar.addEventListener('click', function () { self.toggle(); });
    if (btnClose) btnClose.addEventListener('click', function () { self.toggle(false); });

    // Vertical dock resizer
    var resizer = $('dopeSheetResizer');
    var dock = $('dopeSheetDock');
    if (resizer && dock) {
      var vResizing = false;
      var startY = 0;
      var startH = 252;
      resizer.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        vResizing = true;
        startY = e.clientY;
        startH = dock.getBoundingClientRect().height || self.dockHeight;
        resizer.classList.add('dragging');
        document.body.style.cursor = 'ns-resize';
      });
      window.addEventListener('mousemove', function (e) {
        if (!vResizing) return;
        var parentH = dock.parentElement ? dock.parentElement.getBoundingClientRect().height : 700;
        var maxH = Math.max(200, Math.floor(parentH * 0.72));
        var nextH = clamp(startH + (startY - e.clientY), 155, maxH);
        self.dockHeight = Math.round(nextH);
        dock.style.height = self.dockHeight + 'px';
        self.requestRedraw();
      });
      window.addEventListener('mouseup', function () {
        if (!vResizing) return;
        vResizing = false;
        resizer.classList.remove('dragging');
        document.body.style.cursor = '';
        self.requestRedraw();
      });
    }

    // Horizontal inner splitter between Dope Sheet tree & timeline canvas
    var splitResizer = $('dsTreeSplitter');
    var treeCol = $('dsTreePane');
    if (splitResizer && treeCol) {
      var hResizing = false;
      var hStartX = 0;
      var hStartW = 252;
      splitResizer.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        hResizing = true;
        hStartX = e.clientX;
        hStartW = treeCol.getBoundingClientRect().width || self.treeWidth;
        splitResizer.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
      });
      window.addEventListener('mousemove', function (e) {
        if (!hResizing) return;
        self.treeWidth = Math.round(clamp(hStartW + (e.clientX - hStartX), 170, 420));
        treeCol.style.width = self.treeWidth + 'px';
        self.requestRedraw();
      });
      window.addEventListener('mouseup', function () {
        if (!hResizing) return;
        hResizing = false;
        splitResizer.classList.remove('dragging');
        document.body.style.cursor = '';
        self.requestRedraw();
      });
    }

    // Toolbar controls
    var btnAuto = $('btnDsAutoKey');
    if (btnAuto) {
      btnAuto.addEventListener('click', function () {
        self.setAutoKey(!self.autoKey);
      });
    }

    var btnKeyNow = $('btnDsKeyNow');
    if (btnKeyNow) {
      btnKeyNow.addEventListener('click', function () {
        self.keyOverridesOrSelectionNow();
      });
    }

    var btnAddTrack = $('btnDsAddTrack');
    if (btnAddTrack) {
      btnAddTrack.addEventListener('click', function (e) {
        e.stopPropagation();
        self._toggleAddTrackPopover(btnAddTrack);
      });
    }

    var btnRetime = $('btnDsRetime');
    if (btnRetime) {
      btnRetime.addEventListener('click', function (e) {
        e.stopPropagation();
        self._toggleRetimePopover(btnRetime);
      });
    }

    var searchEl = $('dsSearch');
    if (searchEl) {
      searchEl.addEventListener('input', function (e) {
        self.searchQuery = (e.target.value || '').trim().toLowerCase();
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    }

    var btnSelOnly = $('btnDsFilterSelected');
    if (btnSelOnly) {
      btnSelOnly.classList.toggle('active', this.filterSelectedOnly);
      btnSelOnly.addEventListener('click', function () {
        self.filterSelectedOnly = !self.filterSelectedOnly;
        if (self.filterSelectedOnly && !self._focusedNode && self.engine && self.engine.selectedNode) {
          self._focusedNode = Object.assign({}, self.engine.selectedNode);
        }
        btnSelOnly.classList.toggle('active', self.filterSelectedOnly);
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    }

    var btnLock = $('btnDsLock');
    if (btnLock) {
      btnLock.addEventListener('click', function () {
        self.lockedFilter = !self.lockedFilter;
        var baseNode = self._focusedNode || (self.engine ? self.engine.selectedNode : null);
        self.lockedNode = self.lockedFilter ? (baseNode ? Object.assign({}, baseNode) : null) : null;
        if (self.lockedFilter && self.lockedNode) {
          self.filterSelectedOnly = true;
          if (btnSelOnly) btnSelOnly.classList.add('active');
        }
        btnLock.classList.toggle('active', self.lockedFilter);
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    }

    var bindCatBtn = function (id, catKey) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('click', function () {
        self.catFilter[catKey] = !self.catFilter[catKey];
        el.classList.toggle('active', self.catFilter[catKey]);
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    };
    bindCatBtn('btnDsCatBones', 'bone');
    bindCatBtn('btnDsCatSlots', 'slot');
    bindCatBtn('btnDsCatOther', 'other');

    var btnExp = $('btnDsExpandAll');
    if (btnExp) {
      btnExp.addEventListener('click', function () {
        self.collapsedGroups = {};
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    }

    var btnCol = $('btnDsCollapseAll');
    if (btnCol) {
      btnCol.addEventListener('click', function () {
        for (var i = 0; i < self.visibleRows.length; i++) {
          if (self.visibleRows[i].kind === 'group') {
            self.collapsedGroups[self.visibleRows[i].groupKey] = true;
          }
        }
        self._rebuildVisibleRows();
        self._renderTree();
        self.requestRedraw();
      });
    }

    var btnSnap = $('btnDsSnap');
    if (btnSnap) {
      btnSnap.addEventListener('click', function () {
        self.snapToFps = !self.snapToFps;
        btnSnap.classList.toggle('active', self.snapToFps);
      });
    }

    var btnZoomIn = $('btnDsZoomIn');
    var btnZoomOut = $('btnDsZoomOut');
    var btnZoomFit = $('btnDsZoomFit');
    if (btnZoomIn) btnZoomIn.addEventListener('click', function () { self.zoomBy(1.3); });
    if (btnZoomOut) btnZoomOut.addEventListener('click', function () { self.zoomBy(1 / 1.3); });
    if (btnZoomFit) btnZoomFit.addEventListener('click', function () { self.fitTimeline(); });

    var btnUndo = $('btnDsUndo');
    var btnRedo = $('btnDsRedo');
    var btnReset = $('btnDsResetAnim');
    if (btnUndo) btnUndo.addEventListener('click', function () { self.undo(); });
    if (btnRedo) btnRedo.addEventListener('click', function () { self.redo(); });
    if (btnReset) {
      btnReset.addEventListener('click', function () {
        if (!self.animName || !self.engine.isAnimationModified(self.animName)) return;
        self._pushUndo();
        self.engine.resetAnimationEdits(self.animName);
        self.selectedKeys = {};
        self.refreshFromEngine(false);
      });
    }

    // Scroll synchronization between Left Tree and Right Canvas
    var treeScroll = $('dsTreeScroll');
    if (treeScroll) {
      treeScroll.addEventListener('scroll', function () {
        if (self._syncingScroll) return;
        self._syncingScroll = true;
        self.scrollY = treeScroll.scrollTop;
        self.requestRedraw();
        self._syncingScroll = false;
      });
    }

    // Canvas mouse & wheel bindings
    this._bindCanvasEvents();

    // Global click dismisses popovers & context menu
    window.addEventListener('mousedown', function (e) {
      var pop = $('dsPopover');
      if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target) &&
          e.target !== $('btnDsAddTrack') && e.target !== $('btnDsRetime')) {
        pop.classList.add('hidden');
      }
      var menu = $('dsContextMenu');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        menu.classList.add('hidden');
      }
    });

    window.addEventListener('resize', function () {
      if (self.isOpen) self.requestRedraw();
    });
  };

  // =========================================================================
  // Public Lifecycle & Sync API
  // =========================================================================

  SpineDopeSheet.prototype.toggle = function (forceState) {
    var next = typeof forceState === 'boolean' ? forceState : !this.isOpen;
    this.isOpen = next;
    var dock = $('dopeSheetDock');
    var resizer = $('dopeSheetResizer');
    var btnTop = $('btnToggleDopeSheet');
    var btnBar = $('btnTransportDopeSheet');

    if (dock) {
      dock.classList.toggle('hidden', !next);
      if (next) dock.style.height = this.dockHeight + 'px';
    }
    if (resizer) resizer.classList.toggle('hidden', !next);
    if (btnTop) btnTop.classList.toggle('active', next);
    if (btnBar) btnBar.classList.toggle('active', next);

    if (next) {
      this.refreshFromEngine(true);
    } else {
      var pop = $('dsPopover');
      var menu = $('dsContextMenu');
      if (pop) pop.classList.add('hidden');
      if (menu) menu.classList.add('hidden');
    }
    if (this.callbacks.onToggle) {
      this.callbacks.onToggle(next);
    }
  };

  SpineDopeSheet.prototype.setAutoKey = function (enabled) {
    this.autoKey = !!enabled;
    var btn = $('btnDsAutoKey');
    if (btn) btn.classList.toggle('active', this.autoKey);
    if (this.callbacks.onAutoKeyChange) {
      this.callbacks.onAutoKeyChange(this.autoKey);
    }
  };

  SpineDopeSheet.prototype.onSkeletonLoaded = function () {
    this.collapsedGroups = {};
    this.selectedKeys = {};
    this.undoStack = [];
    this.redoStack = [];
    this.lockedFilter = false;
    this.lockedNode = null;
    this._focusedNode = null;
    this._unkeyedChildSlotsExpanded = false;
    var btnLock = $('btnDsLock');
    if (btnLock) btnLock.classList.remove('active');
    this.refreshFromEngine(true);
  };

  SpineDopeSheet.prototype.onAnimationChanged = function () {
    this.selectedKeys = {};
    this.scrollX = 0;
    this.scrollY = 0;
    var treeScroll = $('dsTreeScroll');
    if (treeScroll) treeScroll.scrollTop = 0;
    this.refreshFromEngine(true);
  };

  SpineDopeSheet.prototype.onNodeSelected = function (sel, opts) {
    var src = (opts && opts.source) || 'external';
    // Avoid yanking the Dope Sheet focus while user is clicking/dragging a keyframe inside the Dope Sheet itself
    if (src !== 'dopesheet') {
      var prevKey = this._focusedNode ? (this._focusedNode.type + ':' + this._focusedNode.index) : '';
      var nextKey = sel ? (sel.type + ':' + sel.index) : '';
      if (prevKey !== nextKey) {
        this._unkeyedChildSlotsExpanded = false;
      }
      this._focusedNode = sel ? Object.assign({}, sel) : null;
    }

    if (!this.lockedFilter && this.filterSelectedOnly && src !== 'dopesheet') {
      this.scrollY = 0;
      var treeScroll = $('dsTreeScroll');
      if (treeScroll) treeScroll.scrollTop = 0;
      this._rebuildVisibleRows();
      this._renderTree();
    } else {
      this._highlightSelectedTreeOwner();
    }
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.focusOnNode = function (sel) {
    this._focusedNode = sel ? Object.assign({}, sel) : null;
    this._unkeyedChildSlotsExpanded = false;
    if (sel) {
      this.filterSelectedOnly = true;
      var btnSelOnly = $('btnDsFilterSelected');
      if (btnSelOnly) btnSelOnly.classList.add('active');
    }
    this.scrollY = 0;
    var treeScroll = $('dsTreeScroll');
    if (treeScroll) treeScroll.scrollTop = 0;
    this._rebuildVisibleRows();
    this._renderTree();
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.clearFocus = function () {
    this.lockedFilter = false;
    this.lockedNode = null;
    this._focusedNode = null;
    var btnLock = $('btnDsLock');
    if (btnLock) btnLock.classList.remove('active');
    this.scrollY = 0;
    var treeScroll = $('dsTreeScroll');
    if (treeScroll) treeScroll.scrollTop = 0;
    this._rebuildVisibleRows();
    this._renderTree();
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.reset = function () {
    this.animName = '';
    this.duration = 0;
    this.tracks = [];
    this.trackById = {};
    this.visibleRows = [];
    this.selectedKeys = {};
    this.undoStack = [];
    this.redoStack = [];
    this._treeLiveValueEls = {};
    this._treeKeyBtnEls = {};
    this._updateHeaderStats();
    this._renderTree();
    this._renderKeyInspector();
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.refreshFromEngine = function (shouldFit) {
    if (!this.engine || !this.engine.skeleton || !this.engine.currentAnimation) {
      this.tracks = [];
      this.trackById = {};
      this.visibleRows = [];
      this.animName = '';
      this.duration = 0;
      this._updateHeaderStats();
      this._renderTree();
      this._renderKeyInspector();
      this.requestRedraw();
      return;
    }

    var data = this.engine.extractAnimationTracks(this.engine.currentAnimation);
    this.animName = data.animName;
    this.duration = data.duration || 0;
    this.tracks = data.tracks || [];
    this.trackById = {};
    for (var i = 0; i < this.tracks.length; i++) {
      this.trackById[this.tracks[i].id] = this.tracks[i];
    }

    // Prune invalid selected keys
    var nextSel = {};
    var selKeys = Object.keys(this.selectedKeys);
    for (var s = 0; s < selKeys.length; s++) {
      var ref = this.selectedKeys[selKeys[s]];
      var tr = this.trackById[ref.trackId];
      if (tr && ref.frameIndex >= 0 && ref.frameIndex < tr.keys.length) {
        nextSel[selKeys[s]] = ref;
      }
    }
    this.selectedKeys = nextSel;

    this._rebuildVisibleRows();
    this._updateHeaderStats();
    this._renderTree();
    this._renderKeyInspector();

    if (shouldFit) {
      var self = this;
      requestAnimationFrame(function () { self.fitTimeline(); });
    } else {
      this.requestRedraw();
    }
  };

  SpineDopeSheet.prototype.onTimeTick = function () {
    if (!this.isOpen) return;
    this.refreshLiveValues();
    this.requestRedraw();
  };

  SpineDopeSheet.prototype._updateHeaderStats = function () {
    var titleAnim = $('dsAnimBadge');
    var statsEl = $('dsAnimStats');
    var btnReset = $('btnDsResetAnim');
    var btnUndo = $('btnDsUndo');
    var btnRedo = $('btnDsRedo');
    var barBadge = $('dopeSheetKeyBadge');

    var totalKeys = 0;
    for (var i = 0; i < this.tracks.length; i++) totalKeys += this.tracks[i].keys.length;

    var isMod = this.animName && this.engine && this.engine.isAnimationModified(this.animName);

    if (titleAnim) {
      if (this.animName) {
        titleAnim.textContent = this.animName + (isMod ? ' *' : '');
        titleAnim.classList.toggle('modified', !!isMod);
        titleAnim.classList.remove('hidden');
      } else {
        titleAnim.classList.add('hidden');
      }
    }
    if (statsEl) {
      if (this.animName) {
        var frames = Math.round(this.duration * FPS);
        statsEl.textContent = this.duration.toFixed(2) + 's · ' + frames + 'f · ' + this.tracks.length + ' tracks · ' + totalKeys + ' keys';
      } else {
        statsEl.textContent = 'No animation';
      }
    }
    if (btnReset) btnReset.classList.toggle('hidden', !isMod);
    if (btnUndo) btnUndo.disabled = this.undoStack.length === 0;
    if (btnRedo) btnRedo.disabled = this.redoStack.length === 0;

    if (barBadge) {
      if (this.animName) {
        barBadge.textContent = isMod ? (totalKeys + '*') : String(totalKeys);
        barBadge.classList.toggle('modified', !!isMod);
        barBadge.classList.remove('hidden');
      } else {
        barBadge.classList.add('hidden');
      }
    }
    if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
      global.__REFRESH_ICON_COLLAPSE__();
    }
  };

  // =========================================================================
  // Row Model Construction (Summary -> Focused Bone & Direct Child Slots OR All Tracks)
  // =========================================================================

  SpineDopeSheet.prototype._getActiveFocusNode = function () {
    if (this.lockedFilter && this.lockedNode) return this.lockedNode;
    if (!this.filterSelectedOnly) return null;
    return this._focusedNode || null;
  };

  SpineDopeSheet.prototype._rebuildVisibleRows = function () {
    this.visibleRows = [];
    var hdrTitle = $('dsTreeHeaderTitle');
    if (!this.animName) {
      if (hdrTitle) hdrTitle.textContent = 'Tracks';
      return;
    }

    var q = this.searchQuery;
    var activeSel = this._getActiveFocusNode();
    var propOrder = {
      rotate: 0, translate: 1, translatex: 2, translatey: 3, scale: 4, scalex: 5, scaley: 6,
      shear: 7, shearx: 8, sheary: 9, inherit: 10,
      attachment: 0, rgba: 1, color: 1, rgb: 2, alpha: 3, rgba2: 4, twocolor: 4, rgb2: 5, deform: 6, sequence: 7,
      drawOrder: 0, event: 1
    };

    var sortTracksByProp = function (arr) {
      arr.sort(function (a, b) {
        var pa = propOrder[a.propType] !== undefined ? propOrder[a.propType] : 50;
        var pb = propOrder[b.propType] !== undefined ? propOrder[b.propType] : 50;
        if (pa !== pb) return pa - pb;
        return a.label.localeCompare(b.label);
      });
    };

    // -----------------------------------------------------------------------
    // COMPACT BONE + DIRECT CHILD SLOTS FOCUS MODE (no child bones / no other nodes!)
    // -----------------------------------------------------------------------
    if (activeSel && activeSel.type === 'bone' && this.engine && this.engine.skeleton && this.engine.skeleton.bones[activeSel.index]) {
      var boneIdx = activeSel.index;
      var boneObj = this.engine.skeleton.bones[boneIdx];
      var boneName = boneObj.data.name;
      var allSlots = this.engine.skeleton.slots || [];

      // Collect ONLY direct child slots of this exact bone (NOT child bones' slots!)
      var directChildSlotIndices = [];
      var directChildSlotSet = {};
      for (var si = 0; si < allSlots.length; si++) {
        var sl = allSlots[si];
        if (sl && sl.bone && sl.bone.data && sl.bone.data.index === boneIdx) {
          directChildSlotIndices.push(si);
          directChildSlotSet[si] = true;
        }
      }

      var boneTracks = [];
      var slotTracksByIndex = {};
      var focusedTracks = [];

      for (var ti = 0; ti < this.tracks.length; ti++) {
        var tr = this.tracks[ti];
        if (q) {
          var mOwner = (tr.ownerName || '').toLowerCase().indexOf(q) !== -1;
          var mProp = (tr.label || '').toLowerCase().indexOf(q) !== -1 || (tr.propType || '').toLowerCase().indexOf(q) !== -1;
          if (!mOwner && !mProp) continue;
        }
        if (tr.category === 'bone' && tr.ownerIndex === boneIdx) {
          if (!this.catFilter.bone) continue;
          boneTracks.push(tr);
          focusedTracks.push(tr);
        } else if (tr.category === 'slot' && directChildSlotSet[tr.ownerIndex]) {
          if (!this.catFilter.slot) continue;
          if (!slotTracksByIndex[tr.ownerIndex]) slotTracksByIndex[tr.ownerIndex] = [];
          slotTracksByIndex[tr.ownerIndex].push(tr);
          focusedTracks.push(tr);
        }
      }

      sortTracksByProp(boneTracks);

      if (hdrTitle) {
        hdrTitle.textContent = (this.lockedFilter ? '🔒 ' : '◎ ') + boneName + ' (' + directChildSlotIndices.length + 's)';
      }

      // Row 0: Scoped Focus Summary Row (aggregates ONLY this bone + its direct child slots)
      this.visibleRows.push({
        kind: 'summary',
        animName: this.animName,
        isFocused: true,
        focusType: 'bone',
        focusName: boneName,
        focusLocked: !!this.lockedFilter,
        childSlotCount: directChildSlotIndices.length,
        scopedTracks: focusedTracks,
        keyTimes: collectUniqueTimes(focusedTracks),
        totalKeys: focusedTracks.reduce(function (acc, t) { return acc + t.keys.length; }, 0)
      });

      // Row 1: The Focused Bone Group (always shown even if it has 0 tracks so user has direct context & +Key access)
      if (this.catFilter.bone) {
        var boneGroupKey = 'bone:' + boneIdx + ':' + boneName;
        var boneCollapsed = !q && !!this.collapsedGroups[boneGroupKey];
        this.visibleRows.push({
          kind: 'group',
          groupKey: boneGroupKey,
          category: 'bone',
          ownerIndex: boneIdx,
          ownerName: boneName,
          isFocusRoot: true,
          collapsed: boneCollapsed,
          tracks: boneTracks,
          keyTimes: collectUniqueTimes(boneTracks)
        });
        if (!boneCollapsed) {
          for (var bt = 0; bt < boneTracks.length; bt++) {
            this.visibleRows.push({
              kind: 'track',
              isTopLevel: false,
              groupKey: boneGroupKey,
              track: boneTracks[bt]
            });
          }
        }
      }

      // Nested Direct Child Slots ONLY (strictly slots owned by this bone, never child bones!)
      if (this.catFilter.slot && directChildSlotIndices.length > 0) {
        var keyedSlotIds = [];
        var unkeyedSlotIds = [];
        for (var ci = 0; ci < directChildSlotIndices.length; ci++) {
          var csIdx = directChildSlotIndices[ci];
          var csTracks = slotTracksByIndex[csIdx] || [];
          if (csTracks.length > 0) {
            keyedSlotIds.push(csIdx);
          } else {
            var csSlot = allSlots[csIdx];
            var csAtt = this.engine.getSlotAttachment(csSlot);
            if (!q || csSlot.data.name.toLowerCase().indexOf(q) !== -1 ||
                (csAtt && csAtt.name && csAtt.name.toLowerCase().indexOf(q) !== -1)) {
              unkeyedSlotIds.push(csIdx);
            }
          }
        }

        // Keyed direct child slots (nested under the focused bone, expanded by default)
        for (var ks = 0; ks < keyedSlotIds.length; ks++) {
          var sIdx = keyedSlotIds[ks];
          var sObj = allSlots[sIdx];
          var sTracks = slotTracksByIndex[sIdx];
          sortTracksByProp(sTracks);
          var sgKey = 'slot:' + sIdx + ':' + sObj.data.name;
          var sCollapsed = !q && !!this.collapsedGroups[sgKey];

          this.visibleRows.push({
            kind: 'group',
            groupKey: sgKey,
            category: 'slot',
            ownerIndex: sIdx,
            ownerName: sObj.data.name,
            isChildOfFocusedBone: true,
            collapsed: sCollapsed,
            tracks: sTracks,
            keyTimes: collectUniqueTimes(sTracks)
          });

          if (!sCollapsed) {
            for (var st = 0; st < sTracks.length; st++) {
              this.visibleRows.push({
                kind: 'track',
                isTopLevel: false,
                isChildOfFocusedBone: true,
                groupKey: sgKey,
                track: sTracks[st]
              });
            }
          }
        }

        // Unkeyed direct child slots (shown compactly directly if <= 4 or no keyed slots, else behind 1 compact toggle row)
        if (unkeyedSlotIds.length > 0) {
          var collapseUnkeyed = !q && keyedSlotIds.length > 0 && unkeyedSlotIds.length > 4 && !this._unkeyedChildSlotsExpanded;
          if (keyedSlotIds.length > 0 && unkeyedSlotIds.length > 4 && !q) {
            this.visibleRows.push({
              kind: 'unkeyedToggle',
              count: unkeyedSlotIds.length,
              expanded: !!this._unkeyedChildSlotsExpanded
            });
          }
          if (!collapseUnkeyed) {
            for (var us = 0; us < unkeyedSlotIds.length; us++) {
              var uIdx = unkeyedSlotIds[us];
              var uSlot = allSlots[uIdx];
              this.visibleRows.push({
                kind: 'unkeyedSlot',
                ownerIndex: uIdx,
                ownerName: uSlot.data.name,
                isChildOfFocusedBone: true
              });
            }
          }
        }
      }
      return;
    }

    // -----------------------------------------------------------------------
    // COMPACT SLOT FOCUS MODE (when user clicks a specific slot)
    // -----------------------------------------------------------------------
    if (activeSel && activeSel.type === 'slot' && this.engine && this.engine.skeleton && this.engine.skeleton.slots[activeSel.index]) {
      var fSlotIdx = activeSel.index;
      var fSlot = this.engine.skeleton.slots[fSlotIdx];
      var fSlotName = fSlot.data.name;
      var pBone = fSlot.bone && fSlot.bone.data ? { index: fSlot.bone.data.index, name: fSlot.bone.data.name } : null;

      var fSlotTracks = [];
      for (var ft = 0; ft < this.tracks.length; ft++) {
        var ftr = this.tracks[ft];
        if (ftr.category === 'slot' && ftr.ownerIndex === fSlotIdx) {
          if (q && (ftr.ownerName || '').toLowerCase().indexOf(q) === -1 && (ftr.label || '').toLowerCase().indexOf(q) === -1) continue;
          fSlotTracks.push(ftr);
        }
      }
      sortTracksByProp(fSlotTracks);

      if (hdrTitle) {
        hdrTitle.textContent = (this.lockedFilter ? '🔒 ' : '◎ ') + fSlotName;
      }

      this.visibleRows.push({
        kind: 'summary',
        animName: this.animName,
        isFocused: true,
        focusType: 'slot',
        focusName: fSlotName,
        focusLocked: !!this.lockedFilter,
        parentBone: pBone,
        scopedTracks: fSlotTracks,
        keyTimes: collectUniqueTimes(fSlotTracks),
        totalKeys: fSlotTracks.reduce(function (acc, t) { return acc + t.keys.length; }, 0)
      });

      var fsgKey = 'slot:' + fSlotIdx + ':' + fSlotName;
      var fsCollapsed = !q && !!this.collapsedGroups[fsgKey];
      this.visibleRows.push({
        kind: 'group',
        groupKey: fsgKey,
        category: 'slot',
        ownerIndex: fSlotIdx,
        ownerName: fSlotName,
        isFocusRoot: true,
        collapsed: fsCollapsed,
        tracks: fSlotTracks,
        keyTimes: collectUniqueTimes(fSlotTracks)
      });
      if (!fsCollapsed) {
        for (var fti = 0; fti < fSlotTracks.length; fti++) {
          this.visibleRows.push({
            kind: 'track',
            isTopLevel: false,
            groupKey: fsgKey,
            track: fSlotTracks[fti]
          });
        }
      }
      return;
    }

    // -----------------------------------------------------------------------
    // FULL ALL-TRACKS MODE (no node focused, or Focus toggled OFF)
    // -----------------------------------------------------------------------
    if (hdrTitle) hdrTitle.textContent = 'Tracks';

    var allSummaryTimes = collectUniqueTimes(this.tracks);
    this.visibleRows.push({
      kind: 'summary',
      animName: this.animName,
      isFocused: false,
      scopedTracks: this.tracks,
      keyTimes: allSummaryTimes,
      totalKeys: this.tracks.reduce(function (acc, t) { return acc + t.keys.length; }, 0)
    });

    var groupMap = {};
    var groupList = [];
    var catOrder = { bone: 0, slot: 1, global: 2, constraint: 3, other: 4 };

    for (var i = 0; i < this.tracks.length; i++) {
      var trAll = this.tracks[i];

      if (trAll.category === 'bone' && !this.catFilter.bone) continue;
      if (trAll.category === 'slot' && !this.catFilter.slot) continue;
      if (trAll.category !== 'bone' && trAll.category !== 'slot' && !this.catFilter.other) continue;

      if (activeSel && activeSel.type === 'constraint') {
        if (trAll.category !== 'constraint' || trAll.ownerName !== activeSel.name) continue;
      }

      if (q) {
        var matchOwner = (trAll.ownerName || '').toLowerCase().indexOf(q) !== -1;
        var matchProp = (trAll.label || '').toLowerCase().indexOf(q) !== -1 || (trAll.propType || '').toLowerCase().indexOf(q) !== -1;
        if (!matchOwner && !matchProp) continue;
      }

      var gKey = trAll.category === 'global'
        ? ('global:' + trAll.propType)
        : (trAll.category + ':' + trAll.ownerIndex + ':' + trAll.ownerName);

      if (!groupMap[gKey]) {
        groupMap[gKey] = {
          groupKey: gKey,
          category: trAll.category,
          ownerIndex: trAll.ownerIndex,
          ownerName: trAll.ownerName,
          tracks: []
        };
        groupList.push(groupMap[gKey]);
      }
      groupMap[gKey].tracks.push(trAll);
    }

    groupList.sort(function (a, b) {
      var ca = catOrder[a.category] !== undefined ? catOrder[a.category] : 9;
      var cb = catOrder[b.category] !== undefined ? catOrder[b.category] : 9;
      if (ca !== cb) return ca - cb;
      if (a.ownerIndex !== b.ownerIndex) return a.ownerIndex - b.ownerIndex;
      return (a.ownerName || '').localeCompare(b.ownerName || '');
    });

    for (var g = 0; g < groupList.length; g++) {
      var grp = groupList[g];
      sortTracksByProp(grp.tracks);

      if (grp.category === 'global' && grp.tracks.length === 1) {
        this.visibleRows.push({
          kind: 'track',
          isTopLevel: true,
          track: grp.tracks[0]
        });
        continue;
      }

      var isCollapsed = !q && !!this.collapsedGroups[grp.groupKey];
      this.visibleRows.push({
        kind: 'group',
        groupKey: grp.groupKey,
        category: grp.category,
        ownerIndex: grp.ownerIndex,
        ownerName: grp.ownerName,
        collapsed: isCollapsed,
        tracks: grp.tracks,
        keyTimes: collectUniqueTimes(grp.tracks)
      });

      if (!isCollapsed) {
        for (var t = 0; t < grp.tracks.length; t++) {
          this.visibleRows.push({
            kind: 'track',
            isTopLevel: false,
            groupKey: grp.groupKey,
            track: grp.tracks[t]
          });
        }
      }
    }
  };

  function collectUniqueTimes(tracks) {
    var times = [];
    for (var i = 0; i < tracks.length; i++) {
      var ks = tracks[i].keys;
      for (var j = 0; j < ks.length; j++) {
        times.push(ks[j].time);
      }
    }
    times.sort(function (a, b) { return a - b; });
    var unique = [];
    for (var u = 0; u < times.length; u++) {
      if (unique.length === 0 || Math.abs(times[u] - unique[unique.length - 1]) > TIME_EPS) {
        unique.push(times[u]);
      }
    }
    return unique;
  }

  // =========================================================================
  // Left Track Hierarchy Tree Rendering & Live Property Badges
  // =========================================================================

  SpineDopeSheet.prototype._renderTree = function () {
    var listEl = $('dsTreeRows');
    if (!listEl) return;
    this._treeLiveValueEls = {};
    this._treeKeyBtnEls = {};

    if (!this.animName || this.visibleRows.length === 0) {
      listEl.innerHTML = '<div class="empty-hint">' + (this.animName ? 'No animated tracks match filter' : 'Load a skeleton & animation') + '</div>';
      return;
    }

    var self = this;
    var frag = document.createDocumentFragment();
    var selNode = this.engine ? this.engine.selectedNode : null;

    for (var i = 0; i < this.visibleRows.length; i++) {
      var r = this.visibleRows[i];

      if (r.kind === 'summary') {
        (function (sumRow) {
          var sRow = document.createElement('div');
          sRow.className = 'ds-row ds-row-summary' + (sumRow.isFocused ? ' is-focused' : '');

          var dot = document.createElement('span');
          dot.className = 'ds-sum-dot';
          dot.textContent = sumRow.isFocused ? '◎' : '◆';
          sRow.appendChild(dot);

          var lbl = document.createElement('span');
          lbl.className = 'ds-row-label';
          if (sumRow.isFocused) {
            lbl.textContent = 'Focus: ' + sumRow.focusName;
            lbl.title = sumRow.focusType === 'bone'
              ? ('Focused on bone "' + sumRow.focusName + '" and its ' + sumRow.childSlotCount + ' direct child slot(s)')
              : ('Focused on slot "' + sumRow.focusName + '"');
          } else {
            lbl.textContent = sumRow.animName;
          }
          sRow.appendChild(lbl);

          if (sumRow.isFocused && sumRow.parentBone) {
            var pBtn = document.createElement('button');
            pBtn.type = 'button';
            pBtn.className = 'ds-focus-chip';
            pBtn.title = 'Focus parent bone "' + sumRow.parentBone.name + '" + its direct child slots';
            pBtn.textContent = '↑ ' + sumRow.parentBone.name;
            pBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              var pSel = { type: 'bone', index: sumRow.parentBone.index, name: sumRow.parentBone.name };
              if (self.callbacks.onSelectOwner) {
                self.callbacks.onSelectOwner('bone', pSel.index, pSel.name, { source: 'dopesheet-focus' });
              } else {
                self.focusOnNode(pSel);
              }
            });
            sRow.appendChild(pBtn);
          }

          if (sumRow.isFocused) {
            var allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'ds-focus-clear-btn';
            allBtn.title = 'Show all animation tracks';
            allBtn.textContent = 'All';
            allBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              self.clearFocus();
              if (self.callbacks.onClearSelection) self.callbacks.onClearSelection();
            });
            sRow.appendChild(allBtn);
          } else {
            var meta = document.createElement('span');
            meta.className = 'ds-row-meta';
            meta.textContent = sumRow.totalKeys + ' keys';
            sRow.appendChild(meta);
          }

          frag.appendChild(sRow);
        })(r);
      } else if (r.kind === 'group') {
        (function (grp) {
          var isSel = selNode && selNode.type === grp.category && selNode.index === grp.ownerIndex;
          var gRow = document.createElement('div');
          gRow.className = 'ds-row ds-row-group' +
            (isSel ? ' selected-owner' : '') +
            (grp.isFocusRoot ? ' focus-root' : '') +
            (grp.isChildOfFocusedBone ? ' child-of-focus' : '');
          gRow.setAttribute('data-owner', grp.category + ':' + grp.ownerIndex);

          if (grp.isChildOfFocusedBone) {
            var branch = document.createElement('span');
            branch.className = 'ds-tree-branch';
            branch.textContent = '└';
            gRow.appendChild(branch);
          }

          var chev = document.createElement('button');
          chev.type = 'button';
          chev.className = 'ds-chev' + (grp.tracks.length === 0 ? ' empty' : '');
          chev.textContent = grp.tracks.length > 0 ? (grp.collapsed ? '▸' : '▾') : '·';
          if (grp.tracks.length > 0) {
            chev.addEventListener('click', function (e) {
              e.stopPropagation();
              if (self.collapsedGroups[grp.groupKey]) delete self.collapsedGroups[grp.groupKey];
              else self.collapsedGroups[grp.groupKey] = true;
              self._rebuildVisibleRows();
              self._renderTree();
              self.requestRedraw();
            });
          }
          gRow.appendChild(chev);

          var ico = document.createElement('span');
          ico.className = 'ds-ico ds-ico-' + grp.category;
          ico.textContent = grp.category === 'bone' ? '●' : (grp.category === 'slot' ? '▣' : '◈');
          gRow.appendChild(ico);

          var lbl = document.createElement('span');
          lbl.className = 'ds-row-label';
          lbl.textContent = grp.ownerName;
          lbl.title = grp.category.toUpperCase() + ': ' + grp.ownerName;
          gRow.appendChild(lbl);

          var cnt = document.createElement('span');
          cnt.className = 'ds-row-meta';
          cnt.textContent = grp.tracks.length > 0 ? (grp.tracks.length + 't') : 'no keys';
          gRow.appendChild(cnt);

          // In All view, allow 1-click focus directly on any Bone group row
          if (!grp.isFocusRoot && !grp.isChildOfFocusedBone && grp.category === 'bone') {
            var focBtn = document.createElement('button');
            focBtn.type = 'button';
            focBtn.className = 'ds-row-focus-btn';
            focBtn.title = 'Focus Dope Sheet on "' + grp.ownerName + '" + its direct child slots';
            focBtn.textContent = '◎';
            focBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              if (self.callbacks.onSelectOwner) {
                self.callbacks.onSelectOwner('bone', grp.ownerIndex, grp.ownerName, { source: 'dopesheet-focus' });
              } else {
                self.focusOnNode({ type: 'bone', index: grp.ownerIndex, name: grp.ownerName });
              }
            });
            gRow.appendChild(focBtn);
          }

          // Quick "+Key" button on focus root when bone/slot has 0 tracks yet
          if (grp.isFocusRoot && grp.tracks.length === 0) {
            var qkBtn = document.createElement('button');
            qkBtn.type = 'button';
            qkBtn.className = 'ds-quick-key-btn';
            qkBtn.title = 'Insert keyframe at playhead for ' + grp.ownerName;
            qkBtn.textContent = '+Key';
            qkBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              var desc = grp.category === 'bone'
                ? self.engine.createTrackDescriptor('bone', grp.ownerIndex, 'rotate')
                : self.engine.createTrackDescriptor('slot', grp.ownerIndex, 'attachment');
              self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
            });
            gRow.appendChild(qkBtn);
          }

          gRow.addEventListener('click', function () {
            if ((grp.category === 'bone' || grp.category === 'slot') && self.callbacks.onSelectOwner) {
              self.callbacks.onSelectOwner(grp.category, grp.ownerIndex, grp.ownerName, { source: 'dopesheet' });
            }
          });

          frag.appendChild(gRow);
        })(r);
      } else if (r.kind === 'unkeyedToggle') {
        (function (utRow) {
          var rowEl = document.createElement('div');
          rowEl.className = 'ds-row ds-row-unkeyed-toggle';
          rowEl.innerHTML =
            '<span class="ds-tree-branch">└</span>' +
            '<span class="ds-chev">' + (utRow.expanded ? '▾' : '▸') + '</span>' +
            '<span class="ds-row-label muted">' + utRow.count + ' unkeyed child slot(s)</span>';
          rowEl.addEventListener('click', function () {
            self._unkeyedChildSlotsExpanded = !self._unkeyedChildSlotsExpanded;
            self._rebuildVisibleRows();
            self._renderTree();
            self.requestRedraw();
          });
          frag.appendChild(rowEl);
        })(r);
      } else if (r.kind === 'unkeyedSlot') {
        (function (uRow) {
          var isSel = selNode && selNode.type === 'slot' && selNode.index === uRow.ownerIndex;
          var sl = self.engine && self.engine.skeleton && self.engine.skeleton.slots[uRow.ownerIndex];
          var att = sl ? self.engine.getSlotAttachment(sl) : null;
          var rowEl = document.createElement('div');
          rowEl.className = 'ds-row ds-row-unkeyed-slot' + (isSel ? ' selected-owner' : '');
          rowEl.setAttribute('data-owner', 'slot:' + uRow.ownerIndex);

          var branch = document.createElement('span');
          branch.className = 'ds-tree-branch';
          branch.textContent = '└';
          rowEl.appendChild(branch);

          var ico = document.createElement('span');
          ico.className = 'ds-ico ds-ico-slot';
          ico.textContent = '▣';
          rowEl.appendChild(ico);

          var lbl = document.createElement('span');
          lbl.className = 'ds-row-label';
          lbl.textContent = uRow.ownerName;
          lbl.title = 'Child slot: ' + uRow.ownerName + ' (no animation keys yet)';
          rowEl.appendChild(lbl);

          var attPill = document.createElement('span');
          attPill.className = 'ds-live-val muted';
          attPill.textContent = att ? att.name : '—';
          rowEl.appendChild(attPill);

          var addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'ds-key-dot-btn';
          addBtn.title = 'Key attachment for "' + uRow.ownerName + '" at playhead';
          addBtn.textContent = '+';
          addBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            var desc = self.trackById['slot:' + uRow.ownerIndex + ':attachment'] ||
              self.engine.createTrackDescriptor('slot', uRow.ownerIndex, 'attachment');
            self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
          });
          rowEl.appendChild(addBtn);

          rowEl.addEventListener('click', function () {
            if (self.callbacks.onSelectOwner) {
              self.callbacks.onSelectOwner('slot', uRow.ownerIndex, uRow.ownerName, { source: 'dopesheet' });
            }
          });
          frag.appendChild(rowEl);
        })(r);
      } else if (r.kind === 'track') {
        (function (rowObj) {
          var tr = rowObj.track;
          var isSel = selNode && selNode.type === tr.category && selNode.index === tr.ownerIndex;
          var tRow = document.createElement('div');
          tRow.className = 'ds-row ds-row-track' +
            (rowObj.isTopLevel ? ' top-level' : '') +
            (rowObj.isChildOfFocusedBone ? ' child-of-focus' : '') +
            (isSel ? ' selected-owner' : '');
          tRow.setAttribute('data-track-id', tr.id);

          var dot = document.createElement('span');
          dot.className = 'ds-prop-dot';
          dot.style.background = tr.color;
          tRow.appendChild(dot);

          var lbl = document.createElement('span');
          lbl.className = 'ds-row-label';
          lbl.textContent = rowObj.isTopLevel ? tr.ownerName : tr.label;
          lbl.title = tr.ownerName + ' · ' + tr.label + ' (' + tr.keys.length + ' keys)';
          tRow.appendChild(lbl);

          // Live property readout pill
          var liveVal = document.createElement('span');
          liveVal.className = 'ds-live-val';
          liveVal.textContent = '';
          tRow.appendChild(liveVal);
          self._treeLiveValueEls[tr.id] = liveVal;

          // Spine-style Key toggle button (◆) on editable tracks
          if (tr.editableValues) {
            var kBtn = document.createElement('button');
            kBtn.type = 'button';
            kBtn.className = 'ds-key-dot-btn';
            kBtn.title = 'Click to add/update keyframe at current frame (Shift+Click to delete key at current frame)';
            kBtn.textContent = '◆';
            kBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              self._onTrackKeyDotClick(tr, e.shiftKey);
            });
            tRow.appendChild(kBtn);
            self._treeKeyBtnEls[tr.id] = kBtn;
          }

          tRow.addEventListener('click', function () {
            if ((tr.category === 'bone' || tr.category === 'slot') && self.callbacks.onSelectOwner) {
              self.callbacks.onSelectOwner(tr.category, tr.ownerIndex, tr.ownerName, { source: 'dopesheet' });
            }
          });
          tRow.addEventListener('contextmenu', function (e) {
            e.preventDefault();
            self._openContextMenu(e.clientX, e.clientY, { track: tr, time: self.engine.currentTime || 0 });
          });

          frag.appendChild(tRow);
        })(r);
      }
    }

    listEl.innerHTML = '';
    listEl.appendChild(frag);
    this.refreshLiveValues();
  };

  SpineDopeSheet.prototype._highlightSelectedTreeOwner = function () {
    var listEl = $('dsTreeRows');
    if (!listEl) return;
    var sel = this.engine ? this.engine.selectedNode : null;
    var key = sel ? (sel.type + ':' + sel.index) : '';
    var rows = listEl.querySelectorAll('.ds-row-group, .ds-row-track');
    for (var i = 0; i < rows.length; i++) {
      var owner = rows[i].getAttribute('data-owner');
      if (owner) {
        rows[i].classList.toggle('selected-owner', !!key && owner === key);
      } else {
        var tid = rows[i].getAttribute('data-track-id') || '';
        rows[i].classList.toggle('selected-owner', !!key && tid.indexOf(key + ':') === 0);
      }
    }
  };

  /**
   * Updates live animated property values & key-dot status badges in the Left Tree at ~30fps
   * without rebuilding DOM.
   */
  SpineDopeSheet.prototype.refreshLiveValues = function () {
    if (!this.isOpen || !this.engine || !this.engine.skeleton) return;
    var skel = this.engine.skeleton;
    var curTime = this.engine.currentTime || 0;

    for (var i = 0; i < this.tracks.length; i++) {
      var tr = this.tracks[i];
      var valEl = this._treeLiveValueEls[tr.id];
      var keyBtn = this._treeKeyBtnEls[tr.id];

      if (valEl) {
        var txt = '';
        if (tr.category === 'bone' && skel.bones[tr.ownerIndex]) {
          var bone = skel.bones[tr.ownerIndex];
          var lp = this.engine.getBoneLocalPose(bone);
          if (lp) {
            if (tr.propType === 'rotate') txt = fmt(lp.rotation, 1) + '°';
            else if (tr.propType === 'translate') txt = fmt(lp.x, 1) + ', ' + fmt(lp.y, 1);
            else if (tr.propType === 'translatex') txt = fmt(lp.x, 1);
            else if (tr.propType === 'translatey') txt = fmt(lp.y, 1);
            else if (tr.propType === 'scale') txt = fmt(lp.scaleX, 2) + ', ' + fmt(lp.scaleY, 2);
            else if (tr.propType === 'scalex') txt = fmt(lp.scaleX, 2);
            else if (tr.propType === 'scaley') txt = fmt(lp.scaleY, 2);
            else if (tr.propType === 'shear') txt = fmt(lp.shearX, 1) + ', ' + fmt(lp.shearY, 1);
            else if (tr.propType === 'shearx') txt = fmt(lp.shearX, 1);
            else if (tr.propType === 'sheary') txt = fmt(lp.shearY, 1);
          }
        } else if (tr.category === 'slot' && skel.slots[tr.ownerIndex]) {
          var slot = skel.slots[tr.ownerIndex];
          if (tr.propType === 'attachment') {
            var att = this.engine.getSlotAttachment(slot);
            txt = att ? att.name : '—';
          } else if (tr.propType === 'deform') {
            var defArr = this.engine.getSlotDeformArray(slot);
            var dAtt = (tr.timeline && tr.timeline.attachment) || tr.attachment || this.engine.getSlotAttachment(slot);
            var dVerts = (dAtt && dAtt.worldVerticesLength) ? (dAtt.worldVerticesLength >> 1) : (defArr ? (defArr.length >> 1) : 0);
            txt = defArr && defArr.length > 0 ? (dVerts + 'v') : 'setup';
          } else if (tr.propType === 'rgba' || tr.propType === 'color' || tr.propType === 'rgb' || tr.propType === 'alpha' || tr.propType === 'rgba2' || tr.propType === 'twocolor') {
            var sp = this.engine.getSlotActivePose(slot);
            if (sp && sp.color) {
              txt = Math.round(clamp01(sp.color.a) * 100) + '%';
              valEl.style.borderLeftColor = rgbToHex(sp.color.r, sp.color.g, sp.color.b);
              valEl.classList.add('has-swatch');
            }
          }
        } else if (tr.propType === 'event') {
          txt = tr.keys.length + ' ev';
        } else if (tr.propType === 'drawOrder') {
          txt = this.engine.hasDrawOrderOverride() ? 'edited' : (tr.keys.length + ' ord');
        }

        if (valEl.textContent !== txt) valEl.textContent = txt;
      }

      if (keyBtn) {
        var onKey = false;
        for (var k = 0; k < tr.keys.length; k++) {
          if (Math.abs(tr.keys[k].time - curTime) <= (1 / (FPS * 2.2))) {
            onKey = true;
            break;
          }
        }
        var hasOv = (tr.category === 'bone' && !!this.engine.boneOverrides[tr.ownerIndex]) ||
          (tr.category === 'slot' && tr.propType === 'deform' && !!this.engine.meshOverrides[tr.ownerIndex]) ||
          (tr.category === 'slot' && tr.propType !== 'deform' && !!this.engine.slotOverrides[tr.ownerIndex]) ||
          (tr.propType === 'drawOrder' && this.engine.hasDrawOrderOverride());
        keyBtn.classList.toggle('keyed', onKey);
        keyBtn.classList.toggle('overridden', !onKey && hasOv);
      }
    }
  };

  // =========================================================================
  // Canvas Coordinate Helpers & High-DPI Rendering
  // =========================================================================

  SpineDopeSheet.prototype.timeToX = function (t) {
    return LEFT_PAD + t * this.pxPerSec - this.scrollX;
  };

  SpineDopeSheet.prototype.timeToAlignedX = function (t) {
    return Math.round(this.timeToX(t)) + 0.5;
  };

  SpineDopeSheet.prototype.xToTime = function (x) {
    return Math.max(0, (x + this.scrollX - LEFT_PAD) / Math.max(1, this.pxPerSec));
  };

  SpineDopeSheet.prototype.snapTime = function (t, forceFree) {
    var clamped = Math.max(0, t);
    if (!forceFree && this.snapToFps) {
      return r4(Math.round(clamped * FPS) / FPS);
    }
    return r4(clamped);
  };

  /**
   * Returns scoped keyframe timestamps (from Row 0 summary — focused bone/slot or all tracks).
   */
  SpineDopeSheet.prototype._getScopedKeyTimes = function () {
    if (this.visibleRows && this.visibleRows.length > 0 && this.visibleRows[0].kind === 'summary' &&
        Array.isArray(this.visibleRows[0].keyTimes)) {
      return this.visibleRows[0].keyTimes;
    }
    return collectUniqueTimes(this.tracks);
  };

  /**
   * Finds the closest existing keyframe time within the integer frame cell [frame - 0.49, frame + 0.49]
   * so sub-frame keys (e.g. 0.64s = 19.2f) magnetically align with the playhead when scrubbing/stepping to frame 19.
   */
  SpineDopeSheet.prototype._findKeyInFrameCell = function (targetFrame, preferNearTime) {
    var times = this._getScopedKeyTimes();
    if (!times || times.length === 0) return null;
    var refT = typeof preferNearTime === 'number' ? preferNearTime : (targetFrame / FPS);
    var lo = (targetFrame - 0.49) / FPS;
    var hi = (targetFrame + 0.49) / FPS;
    var best = null;
    var bestDist = Infinity;
    for (var i = 0; i < times.length; i++) {
      var kt = times[i];
      if (kt < lo || kt > hi) continue;
      var d = Math.abs(kt - refT);
      if (d < bestDist) {
        bestDist = d;
        best = kt;
      }
    }
    return best;
  };

  /**
   * Resolves the exact timestamp to write when Auto-Key or Key-Dot runs.
   * Preserves existing sub-frame keyframe timestamps instead of snapping away and spawning ghost duplicates!
   */
  SpineDopeSheet.prototype._resolveKeyWriteTime = function (trackOrNull) {
    var curT = Math.max(0, r4(this.engine ? (this.engine.currentTime || 0) : 0));
    var nearTol = 1 / (FPS * 2.2);

    // 1. If targeting a specific track that already has a key right at/near playhead, update THAT exact key!
    if (trackOrNull && Array.isArray(trackOrNull.keys)) {
      var bestTrackT = null;
      var bestTrackDist = nearTol;
      for (var i = 0; i < trackOrNull.keys.length; i++) {
        var d = Math.abs(trackOrNull.keys[i].time - curT);
        if (d <= bestTrackDist) {
          bestTrackDist = d;
          bestTrackT = trackOrNull.keys[i].time;
        }
      }
      if (bestTrackT !== null) return r4(bestTrackT);
    }

    // 2. If playhead is already standing on an existing scoped keyframe column (e.g. 0.64s = 19.2f), keep exact curT!
    var scopedTimes = this._getScopedKeyTimes();
    for (var j = 0; j < scopedTimes.length; j++) {
      if (Math.abs(scopedTimes[j] - curT) <= TIME_EPS) {
        return r4(scopedTimes[j]);
      }
    }

    // 3. Otherwise apply standard snap setting
    return this.snapTime(curT, false);
  };

  /**
   * Steps playhead by +/- whole frames, snapping magnetically onto sub-frame keyframes in the target frame cell.
   */
  SpineDopeSheet.prototype.stepFrame = function (deltaFrames) {
    if (!this.engine || !this.animName) return;
    var curT = this.engine.currentTime || 0;
    var dur = this.duration || 0;
    var maxFrame = Math.max(0, Math.round(dur * FPS));
    var curFrame = Math.round(curT * FPS);
    var nextFrame = curFrame + (deltaFrames || 1);

    if (dur > 0) {
      if (nextFrame < 0) nextFrame = maxFrame;
      else if (nextFrame > maxFrame) nextFrame = 0;
    } else {
      nextFrame = 0;
    }

    var nextTime = nextFrame / FPS;
    if (this.snapToFps) {
      var cellKey = this._findKeyInFrameCell(nextFrame, nextTime);
      if (cellKey !== null) nextTime = cellKey;
    }
    if (dur > 0) nextTime = clamp(nextTime, 0, dur);

    if (this.engine.playing) {
      this.engine.setPlaying(false);
      if (this.callbacks.onPausePlayback) this.callbacks.onPausePlayback();
    }
    this.engine.seek(r4(nextTime));
    this.refreshLiveValues();
    this.requestRedraw();
  };

  /**
   * Jumps playhead directly to the previous (-1) or next (+1) keyframe in the active scope.
   */
  SpineDopeSheet.prototype.stepToAdjacentKey = function (dir) {
    if (!this.engine || !this.animName) return;
    var times = this._getScopedKeyTimes();
    if (!times || times.length === 0) return;
    var curT = this.engine.currentTime || 0;
    var target = null;
    if (dir > 0) {
      for (var i = 0; i < times.length; i++) {
        if (times[i] > curT + TIME_EPS) { target = times[i]; break; }
      }
      if (target === null) target = times[0];
    } else {
      for (var j = times.length - 1; j >= 0; j--) {
        if (times[j] < curT - TIME_EPS) { target = times[j]; break; }
      }
      if (target === null) target = times[times.length - 1];
    }
    if (target !== null) {
      this._scrubTo(target, true);
    }
  };

  SpineDopeSheet.prototype.fitTimeline = function () {
    var canvas = $('dsCanvas');
    if (!canvas) return;
    var w = canvas.clientWidth || 600;
    var dur = Math.max(this.duration || 0, 0.5);
    var usable = Math.max(120, w - LEFT_PAD - 44);
    this.pxPerSec = clamp(usable / (dur * 1.08), 30, 900);
    this.scrollX = 0;
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.zoomBy = function (factor, anchorX) {
    var canvas = $('dsCanvas');
    var cx = typeof anchorX === 'number' ? anchorX : ((canvas ? canvas.clientWidth : 600) * 0.4);
    var timeAtCursor = this.xToTime(cx);
    this.pxPerSec = clamp(this.pxPerSec * factor, 24, 1600);
    this.scrollX = Math.max(0, LEFT_PAD + timeAtCursor * this.pxPerSec - cx);
    this.requestRedraw();
  };

  SpineDopeSheet.prototype.requestRedraw = function () {
    this._needsRedraw = true;
    if (this._rafScheduled) return;
    this._rafScheduled = true;
    var self = this;
    requestAnimationFrame(function () {
      self._rafScheduled = false;
      if (self.isOpen && self._needsRedraw) {
        self._needsRedraw = false;
        self.renderCanvas();
      }
    });
  };

  SpineDopeSheet.prototype.renderCanvas = function () {
    var canvas = $('dsCanvas');
    if (!canvas) return;
    var cssW = Math.max(1, canvas.clientWidth);
    var cssH = Math.max(1, canvas.clientHeight);
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var targetW = Math.round(cssW * dpr);
    var targetH = Math.round(cssH * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    this._canvasW = cssW;
    this._canvasH = cssH;

    var ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#14171f';
    ctx.fillRect(0, 0, cssW, cssH);

    // Compute visible vertical grid & frame ticks
    var pxPerFrame = this.pxPerSec / FPS;
    var majorStep = 1;
    if (pxPerFrame < 2.2) majorStep = 30;
    else if (pxPerFrame < 4.5) majorStep = 15;
    else if (pxPerFrame < 9) majorStep = 10;
    else if (pxPerFrame < 22) majorStep = 5;
    else majorStep = 1;

    var minorStep = majorStep >= 10 ? 5 : (majorStep >= 5 ? 1 : 0);
    var startFrame = Math.max(0, Math.floor(this.xToTime(0) * FPS) - 1);
    var endFrame = Math.ceil(this.xToTime(cssW) * FPS) + 2;

    // 1. Track Rows Area (clipped below ruler)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, cssW, Math.max(0, cssH - RULER_H));
    ctx.clip();

    // Shade post-duration region
    var durX = this.timeToX(this.duration);
    if (durX < cssW) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
      ctx.fillRect(Math.max(0, durX), RULER_H, cssW - Math.max(0, durX), cssH - RULER_H);
    }

    // Row stripes
    var firstRow = Math.max(0, Math.floor(this.scrollY / ROW_H));
    var lastRow = Math.min(this.visibleRows.length - 1, Math.ceil((this.scrollY + cssH - RULER_H) / ROW_H));
    var selNode = this.engine ? this.engine.selectedNode : null;

    for (var ri = firstRow; ri <= lastRow; ri++) {
      var row = this.visibleRows[ri];
      var ry = RULER_H + ri * ROW_H - this.scrollY;

      if (row.kind === 'summary') {
        ctx.fillStyle = row.isFocused ? 'rgba(91, 140, 255, 0.14)' : 'rgba(245, 158, 11, 0.08)';
        ctx.fillRect(0, ry, cssW, ROW_H);
      } else if (row.kind === 'group') {
        var gSel = selNode && selNode.type === row.category && selNode.index === row.ownerIndex;
        ctx.fillStyle = gSel ? 'rgba(91, 140, 255, 0.12)' : (row.isFocusRoot ? '#1e2330' : '#1a1e28');
        ctx.fillRect(0, ry, cssW, ROW_H);
      } else if (row.kind === 'unkeyedSlot' || row.kind === 'unkeyedToggle') {
        ctx.fillStyle = '#151821';
        ctx.fillRect(0, ry, cssW, ROW_H);
      } else if (row.kind === 'track') {
        var tSel = selNode && selNode.type === row.track.category && selNode.index === row.track.ownerIndex;
        ctx.fillStyle = tSel ? 'rgba(91, 140, 255, 0.09)' : (ri % 2 === 0 ? '#14171f' : '#171b24');
        ctx.fillRect(0, ry, cssW, ROW_H);
      }

      // Row divider
      ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
      ctx.fillRect(0, ry + ROW_H - 1, cssW, 1);
    }

    // Vertical frame gridlines
    for (var f = startFrame; f <= endFrame; f++) {
      var fx = this.timeToAlignedX(f / FPS);
      if (fx < 0 || fx > cssW) continue;
      if (f % majorStep === 0) {
        ctx.strokeStyle = f === 0 ? 'rgba(91, 140, 255, 0.32)' : 'rgba(255, 255, 255, 0.085)';
        ctx.beginPath();
        ctx.moveTo(fx, RULER_H);
        ctx.lineTo(fx, cssH);
        ctx.stroke();
      } else if (minorStep > 0 && pxPerFrame >= 6 && f % minorStep === 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.032)';
        ctx.beginPath();
        ctx.moveTo(fx, RULER_H);
        ctx.lineTo(fx, cssH);
        ctx.stroke();
      }
    }

    // Duration end vertical marker
    if (this.duration > 0 && durX >= 0 && durX <= cssW) {
      var alignedDurX = this.timeToAlignedX(this.duration);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.52)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(alignedDurX, RULER_H);
      ctx.lineTo(alignedDurX, cssH);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    // Draw Keyframes & Interpolation Bars for visible rows
    var dragPreviewMap = this._buildDragPreviewTimeMap();

    for (var rIdx = firstRow; rIdx <= lastRow; rIdx++) {
      var rObj = this.visibleRows[rIdx];
      var cy = RULER_H + rIdx * ROW_H - this.scrollY + ROW_H * 0.5;

      if (rObj.kind === 'summary') {
        this._drawSummaryDiamonds(ctx, rObj.keyTimes, cy, '#fbbf24', true, rIdx);
      } else if (rObj.kind === 'group') {
        this._drawSummaryDiamonds(ctx, rObj.keyTimes, cy, '#94a3b8', false, rIdx);
      } else if (rObj.kind === 'track') {
        this._drawTrackKeys(ctx, rObj.track, cy, dragPreviewMap);
      }
    }

    // Draw Box-Scale selection brackets if 2+ distinct times are selected
    var selSpan = this._getSelectedTimeSpan(dragPreviewMap);
    if (selSpan && selSpan.maxTime - selSpan.minTime > 0.002) {
      var xL = this.timeToAlignedX(selSpan.minTime);
      var xR = this.timeToAlignedX(selSpan.maxTime);
      ctx.fillStyle = 'rgba(91, 140, 255, 0.08)';
      ctx.fillRect(xL, RULER_H, xR - xL, ROW_H);
      ctx.strokeStyle = '#739eff';
      ctx.lineWidth = 2;
      // Left bracket handle
      ctx.beginPath();
      ctx.moveTo(xL + 4, RULER_H + 3);
      ctx.lineTo(xL - 3, RULER_H + 3);
      ctx.lineTo(xL - 3, RULER_H + ROW_H - 3);
      ctx.lineTo(xL + 4, RULER_H + ROW_H - 3);
      ctx.stroke();
      // Right bracket handle
      ctx.beginPath();
      ctx.moveTo(xR - 4, RULER_H + 3);
      ctx.lineTo(xR + 3, RULER_H + 3);
      ctx.lineTo(xR + 3, RULER_H + ROW_H - 3);
      ctx.lineTo(xR - 4, RULER_H + ROW_H - 3);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    // Marquee selection box
    if (this._interaction && this._interaction.mode === 'marquee') {
      var m = this._interaction;
      var mx = Math.min(m.startX, m.curX);
      var my = Math.min(m.startY, m.curY);
      var mw = Math.abs(m.curX - m.startX);
      var mh = Math.abs(m.curY - m.startY);
      ctx.fillStyle = 'rgba(91, 140, 255, 0.18)';
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeStyle = '#5b8cff';
      ctx.strokeRect(mx + 0.5, my + 0.5, mw, mh);
    }

    ctx.restore(); // End rows clip

    // 2. Sticky Top Time Ruler
    ctx.fillStyle = '#1b1f2a';
    ctx.fillRect(0, 0, cssW, RULER_H);
    ctx.fillStyle = '#2e3342';
    ctx.fillRect(0, RULER_H - 1, cssW, 1);

    // Highlight active animation duration bar on ruler
    if (this.duration > 0) {
      var x0 = Math.max(0, this.timeToX(0));
      var xEnd = Math.min(cssW, this.timeToX(this.duration));
      if (xEnd > x0) {
        ctx.fillStyle = 'rgba(91, 140, 255, 0.16)';
        ctx.fillRect(x0, RULER_H - 4, xEnd - x0, 3);
      }
    }

    ctx.font = '10px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (var rf = startFrame; rf <= endFrame; rf++) {
      var rfx = this.timeToAlignedX(rf / FPS);
      if (rfx < -10 || rfx > cssW + 10) continue;
      if (rf % majorStep === 0) {
        ctx.strokeStyle = '#64748b';
        ctx.beginPath();
        ctx.moveTo(rfx, RULER_H - 8);
        ctx.lineTo(rfx, RULER_H - 1);
        ctx.stroke();
        ctx.fillStyle = '#9aa5be';
        ctx.fillText(String(rf), rfx, 4);
      } else if (minorStep > 0 && pxPerFrame >= 5 && rf % minorStep === 0) {
        ctx.strokeStyle = '#3f475c';
        ctx.beginPath();
        ctx.moveTo(rfx, RULER_H - 4);
        ctx.lineTo(rfx, RULER_H - 1);
        ctx.stroke();
      }
    }

    // 3. Playhead Scrubber Line & Top Frame Badge
    if (this.animName) {
      var curT = this.engine ? (this.engine.currentTime || 0) : 0;
      var phX = this.timeToAlignedX(curT);
      if (phX >= -20 && phX <= cssW + 20) {
        // Vertical playhead line
        ctx.strokeStyle = this.autoKey ? '#ef4444' : '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(phX, RULER_H);
        ctx.lineTo(phX, cssH);
        ctx.stroke();
        ctx.lineWidth = 1;

        // Top shield handle with exact current frame (shows decimal e.g. 19.2 on sub-frame keys!)
        var fText = formatFrameLabel(curT);
        var badgeW = Math.max(24, Math.ceil(fText.length * 6.5) + 10);
        var bx = phX - badgeW * 0.5;
        ctx.fillStyle = this.autoKey ? '#ef4444' : '#38bdf8';
        ctx.beginPath();
        ctx.moveTo(bx, 2);
        ctx.lineTo(bx + badgeW, 2);
        ctx.lineTo(bx + badgeW, RULER_H - 7);
        ctx.lineTo(phX, RULER_H - 1);
        ctx.lineTo(bx, RULER_H - 7);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#0b0e14';
        ctx.font = 'bold 10px "JetBrains Mono", Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(fText, phX, 11);
      }
    }

    // 4. Drag / Retime Floating Pill
    if (this._interaction && this._interaction.dragLabel) {
      var lbl = this._interaction.dragLabel;
      ctx.font = 'bold 11px "JetBrains Mono", Consolas, monospace';
      var tw = ctx.measureText(lbl).width + 16;
      var px = clamp(this._interaction.curX + 12, 8, Math.max(8, cssW - tw - 8));
      var py = clamp(this._interaction.curY - 28, RULER_H + 4, Math.max(RULER_H + 4, cssH - 26));
      ctx.fillStyle = 'rgba(15, 23, 42, 0.94)';
      ctx.strokeStyle = '#fbbf24';
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(px, py, tw, 22, 5) : ctx.rect(px, py, tw, 22);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lbl, px + 8, py + 11);
    }

    ctx.restore();
  };

  SpineDopeSheet.prototype._drawSummaryDiamonds = function (ctx, times, cy, color, filled, rowIndex) {
    for (var i = 0; i < times.length; i++) {
      var x = this.timeToAlignedX(times[i]);
      if (x < -10 || x > this._canvasW + 10) continue;
      var isHov = this.hoveredHit && this.hoveredHit.rowIndex === rowIndex && Math.abs(this.hoveredHit.time - times[i]) <= TIME_EPS;
      var r = isHov ? 5.5 : 4.3;
      ctx.beginPath();
      ctx.moveTo(x, cy - r);
      ctx.lineTo(x + r, cy);
      ctx.lineTo(x, cy + r);
      ctx.lineTo(x - r, cy);
      ctx.closePath();
      if (filled) {
        ctx.fillStyle = isHov ? '#fef08a' : color;
        ctx.fill();
        ctx.strokeStyle = '#14171f';
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        ctx.fillStyle = isHov ? 'rgba(226, 232, 240, 0.65)' : 'rgba(148, 163, 184, 0.28)';
        ctx.fill();
        ctx.strokeStyle = isHov ? '#ffffff' : color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
  };

  SpineDopeSheet.prototype._drawTrackKeys = function (ctx, track, cy, dragPreviewMap) {
    var keys = track.keys;
    if (!keys || keys.length === 0) return;

    var getEffectiveTime = function (fi) {
      var uid = track.id + '@' + fi;
      if (dragPreviewMap && Object.prototype.hasOwnProperty.call(dragPreviewMap, uid)) {
        return dragPreviewMap[uid];
      }
      return keys[fi].time;
    };

    // 1. Connecting interpolation bars
    for (var i = 0; i < keys.length - 1; i++) {
      var t1 = getEffectiveTime(i);
      var t2 = getEffectiveTime(i + 1);
      var x1 = this.timeToAlignedX(t1);
      var x2 = this.timeToAlignedX(t2);
      if (x2 < -10 || x1 > this._canvasW + 10 || x2 <= x1 + 2) continue;

      var k1 = keys[i];
      var k2 = keys[i + 1];
      var same = keysValuesEqual(track, k1, k2);

      ctx.save();
      if (same) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x1 + 4, cy);
        ctx.lineTo(x2 - 4, cy);
        ctx.stroke();
      } else if (k1.curveType === 'stepped') {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.58)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x1 + 4, cy);
        ctx.lineTo(x2 - 5, cy);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (k1.curveType === 'bezier') {
        // Spine-style subtle curved easing indicator bar
        ctx.strokeStyle = 'rgba(74, 222, 128, 0.62)';
        ctx.lineWidth = 2.4;
        var span = x2 - x1;
        var b = k1.bezier || [0.25, 0.1, 0.25, 1];
        ctx.beginPath();
        ctx.moveTo(x1 + 4, cy + 2);
        ctx.bezierCurveTo(
          x1 + span * clamp01(b[0]), cy + 2 - clamp(b[1], -0.4, 1.4) * 5,
          x1 + span * clamp01(b[2]), cy + 2 - clamp(b[3], -0.4, 1.4) * 5,
          x2 - 4, cy - 2
        );
        ctx.stroke();
      } else {
        ctx.strokeStyle = track.color + '66';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x1 + 4, cy);
        ctx.lineTo(x2 - 4, cy);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 2. Keyframe diamonds
    for (var j = 0; j < keys.length; j++) {
      var kx = this.timeToAlignedX(getEffectiveTime(j));
      if (kx < -12 || kx > this._canvasW + 12) continue;

      var uid = track.id + '@' + j;
      var isSel = !!this.selectedKeys[uid];
      var isHov = this.hoveredHit && this.hoveredHit.kind === 'key' && this.hoveredHit.uid === uid;
      var r = isSel ? 5.6 : (isHov ? 5.4 : 4.5);

      var fill = track.color;
      if ((track.propType === 'rgba' || track.propType === 'color' || track.propType === 'rgb') && keys[j].values) {
        fill = rgbToHex(keys[j].values.r, keys[j].values.g, keys[j].values.b);
      }

      ctx.beginPath();
      ctx.moveTo(kx, cy - r);
      ctx.lineTo(kx + r, cy);
      ctx.lineTo(kx, cy + r);
      ctx.lineTo(kx - r, cy);
      ctx.closePath();

      ctx.fillStyle = fill;
      ctx.fill();

      if (isSel) {
        ctx.strokeStyle = '#fef08a';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (isHov) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      } else {
        ctx.strokeStyle = 'rgba(10, 12, 18, 0.9)';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
      ctx.lineWidth = 1;
    }
  };

  // =========================================================================
  // Canvas Pointer Hit-Testing & Interactions
  // =========================================================================

  SpineDopeSheet.prototype._hitTestCanvas = function (localX, localY) {
    if (localY <= RULER_H) {
      return { kind: 'ruler', time: this.xToTime(localX) };
    }

    var rowIdx = Math.floor((localY - RULER_H + this.scrollY) / ROW_H);
    if (rowIdx < 0 || rowIdx >= this.visibleRows.length) {
      return { kind: 'empty', rowIndex: -1, time: this.xToTime(localX) };
    }

    // Check Box-Scale edge brackets on Row 0 (Summary row)
    if (rowIdx === 0) {
      var span = this._getSelectedTimeSpan(null);
      if (span && span.maxTime - span.minTime > 0.002) {
        var xL = this.timeToAlignedX(span.minTime);
        var xR = this.timeToAlignedX(span.maxTime);
        if (Math.abs(localX - (xL - 2)) <= 8) return { kind: 'scaleLeft', span: span };
        if (Math.abs(localX - (xR + 2)) <= 8) return { kind: 'scaleRight', span: span };
      }
    }

    var row = this.visibleRows[rowIdx];
    var hitTol = 8;

    if (row.kind === 'track') {
      var tr = row.track;
      var bestFi = -1;
      var bestDist = hitTol;
      for (var i = 0; i < tr.keys.length; i++) {
        var dx = Math.abs(this.timeToAlignedX(tr.keys[i].time) - localX);
        if (dx < bestDist) {
          bestDist = dx;
          bestFi = i;
        }
      }
      if (bestFi >= 0) {
        return {
          kind: 'key',
          rowIndex: rowIdx,
          track: tr,
          trackId: tr.id,
          frameIndex: bestFi,
          uid: tr.id + '@' + bestFi,
          key: tr.keys[bestFi],
          time: tr.keys[bestFi].time
        };
      }
      return { kind: 'trackEmpty', rowIndex: rowIdx, track: tr, time: this.xToTime(localX) };
    }

    if (row.kind === 'summary' || row.kind === 'group') {
      var bestT = null;
      var bestD = hitTol;
      for (var j = 0; j < row.keyTimes.length; j++) {
        var d = Math.abs(this.timeToAlignedX(row.keyTimes[j]) - localX);
        if (d < bestD) {
          bestD = d;
          bestT = row.keyTimes[j];
        }
      }
      if (bestT !== null) {
        return {
          kind: row.kind === 'summary' ? 'summaryKey' : 'groupKey',
          rowIndex: rowIdx,
          row: row,
          time: bestT
        };
      }
    }

    return { kind: 'empty', rowIndex: rowIdx, time: this.xToTime(localX) };
  };

  SpineDopeSheet.prototype._collectKeysAtTime = function (tracksList, targetTime) {
    var result = [];
    for (var i = 0; i < tracksList.length; i++) {
      var tr = tracksList[i];
      for (var j = 0; j < tr.keys.length; j++) {
        if (Math.abs(tr.keys[j].time - targetTime) <= TIME_EPS) {
          result.push({ trackId: tr.id, frameIndex: j, uid: tr.id + '@' + j, origTime: tr.keys[j].time });
        }
      }
    }
    return result;
  };

  SpineDopeSheet.prototype._getSelectedEntries = function () {
    var out = [];
    var uids = Object.keys(this.selectedKeys);
    for (var i = 0; i < uids.length; i++) {
      var ref = this.selectedKeys[uids[i]];
      var tr = this.trackById[ref.trackId];
      if (!tr || !tr.keys[ref.frameIndex]) continue;
      out.push({
        uid: uids[i],
        track: tr,
        trackId: tr.id,
        frameIndex: ref.frameIndex,
        key: tr.keys[ref.frameIndex],
        origTime: tr.keys[ref.frameIndex].time
      });
    }
    return out;
  };

  SpineDopeSheet.prototype._getSelectedTimeSpan = function (dragPreviewMap) {
    var entries = this._getSelectedEntries();
    if (entries.length < 2) return null;
    var minT = Infinity;
    var maxT = -Infinity;
    for (var i = 0; i < entries.length; i++) {
      var t = (dragPreviewMap && Object.prototype.hasOwnProperty.call(dragPreviewMap, entries[i].uid))
        ? dragPreviewMap[entries[i].uid]
        : entries[i].origTime;
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
    }
    return isFinite(minT) ? { minTime: minT, maxTime: maxT, count: entries.length } : null;
  };

  SpineDopeSheet.prototype._buildDragPreviewTimeMap = function () {
    var inter = this._interaction;
    if (!inter) return null;
    if (inter.mode === 'dragKeys' && inter.previewMap) return inter.previewMap;
    if (inter.mode === 'boxScale' && inter.previewMap) return inter.previewMap;
    return null;
  };

  SpineDopeSheet.prototype._bindCanvasEvents = function () {
    var self = this;
    var canvas = $('dsCanvas');
    if (!canvas) return;

    canvas.addEventListener('auxclick', function (e) {
      if (e.button === 1) e.preventDefault();
    });

    canvas.addEventListener('wheel', function (e) {
      if (!self.animName) return;
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey || ly <= RULER_H) {
        var factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
        self.zoomBy(factor, lx);
      } else if (e.shiftKey) {
        self.scrollX = Math.max(0, self.scrollX + e.deltaY);
        self.requestRedraw();
      } else {
        var maxScrollY = Math.max(0, self.visibleRows.length * ROW_H - Math.max(0, self._canvasH - RULER_H) + 16);
        self.scrollY = clamp(self.scrollY + e.deltaY, 0, maxScrollY);
        var treeScroll = $('dsTreeScroll');
        if (treeScroll) {
          self._syncingScroll = true;
          treeScroll.scrollTop = self.scrollY;
          self._syncingScroll = false;
        }
        self.requestRedraw();
      }
    }, { passive: false });

    canvas.addEventListener('mousedown', function (e) {
      if (!self.animName) return;
      var rect = canvas.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;

      // Middle Mouse Button -> Pan Timeline
      if (e.button === 1) {
        e.preventDefault();
        self._interaction = {
          mode: 'pan',
          startClientX: e.clientX,
          startClientY: e.clientY,
          startScrollX: self.scrollX,
          startScrollY: self.scrollY
        };
        canvas.classList.add('panning');
        return;
      }

      if (e.button !== 0) return;
      var hit = self._hitTestCanvas(lx, ly);

      // 1. Ruler click -> scrub playhead live
      if (hit.kind === 'ruler') {
        self._scrubTo(hit.time, e.altKey);
        self._interaction = { mode: 'scrub' };
        return;
      }

      // 2. Box-Scale edge bracket drag
      if (hit.kind === 'scaleLeft' || hit.kind === 'scaleRight') {
        var items = self._getSelectedEntries();
        if (items.length >= 2) {
          self._interaction = {
            mode: 'boxScale',
            edge: hit.kind === 'scaleLeft' ? 'left' : 'right',
            anchorTime: hit.kind === 'scaleLeft' ? hit.span.maxTime : hit.span.minTime,
            origSpan: hit.span.maxTime - hit.span.minTime,
            items: items,
            curX: lx,
            curY: ly,
            previewMap: {},
            moved: false,
            dragLabel: ''
          };
        }
        return;
      }

      // 3. Individual keyframe click / drag
      if (hit.kind === 'key') {
        if (e.ctrlKey || e.metaKey) {
          if (self.selectedKeys[hit.uid]) delete self.selectedKeys[hit.uid];
          else self.selectedKeys[hit.uid] = { trackId: hit.trackId, frameIndex: hit.frameIndex };
        } else if (e.shiftKey) {
          self.selectedKeys[hit.uid] = { trackId: hit.trackId, frameIndex: hit.frameIndex };
        } else if (!self.selectedKeys[hit.uid]) {
          self.selectedKeys = {};
          self.selectedKeys[hit.uid] = { trackId: hit.trackId, frameIndex: hit.frameIndex };
        }

        // Sync node selection with viewport/Node Tree without overriding Dope Sheet Focus mid-drag
        if ((hit.track.category === 'bone' || hit.track.category === 'slot') && self.callbacks.onSelectOwner) {
          self.callbacks.onSelectOwner(hit.track.category, hit.track.ownerIndex, hit.track.ownerName, { source: 'dopesheet' });
        }

        // Plain single-click on a keyframe aligns the playhead dead-center onto that key's exact timestamp!
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
          self._scrubTo(hit.time, true);
        }

        self._renderKeyInspector();
        self.requestRedraw();

        var dragItems = self._getSelectedEntries();
        self._interaction = {
          mode: 'dragKeys',
          startTime: self.xToTime(lx),
          startX: lx,
          startY: ly,
          curX: lx,
          curY: ly,
          anchorKeyOrigTime: hit.time,
          items: dragItems,
          previewMap: {},
          moved: false,
          dragLabel: ''
        };
        return;
      }

      // 4. Summary or Group diamond click / drag (moves focused/visible column or group at that frame!)
      if (hit.kind === 'summaryKey' || hit.kind === 'groupKey') {
        var scopeTracks = hit.kind === 'summaryKey' ? (hit.row.scopedTracks || self.tracks) : hit.row.tracks;
        var colKeys = self._collectKeysAtTime(scopeTracks, hit.time);
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
          self.selectedKeys = {};
        }
        for (var c = 0; c < colKeys.length; c++) {
          self.selectedKeys[colKeys[c].uid] = { trackId: colKeys[c].trackId, frameIndex: colKeys[c].frameIndex };
        }
        // Plain click on Summary/Group diamond aligns playhead directly onto that key column!
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
          self._scrubTo(hit.time, true);
        }
        self._renderKeyInspector();
        self.requestRedraw();

        self._interaction = {
          mode: 'dragKeys',
          startTime: self.xToTime(lx),
          startX: lx,
          startY: ly,
          anchorKeyOrigTime: hit.time,
          items: self._getSelectedEntries(),
          previewMap: {},
          moved: false,
          dragLabel: ''
        };
        return;
      }

      // 5. Empty area -> start Marquee selection
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
        self.selectedKeys = {};
        self._renderKeyInspector();
      }
      self._interaction = {
        mode: 'marquee',
        startX: lx,
        startY: ly,
        curX: lx,
        curY: ly,
        additive: !!(e.ctrlKey || e.metaKey || e.shiftKey),
        baseSelection: Object.assign({}, self.selectedKeys)
      };
      self.requestRedraw();
    });

    canvas.addEventListener('dblclick', function (e) {
      if (!self.animName) return;
      var rect = canvas.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;
      var hit = self._hitTestCanvas(lx, ly);

      if (hit.kind === 'key') {
        // Double-click keyframe -> jump playhead straight to that keyframe
        self._scrubTo(hit.time, true);
      } else if (hit.kind === 'trackEmpty' && hit.track && hit.track.editableValues) {
        // Double-click empty cell on editable track -> insert keyframe at clicked frame!
        var targetTime = self.snapTime(hit.time, e.altKey);
        self._insertKeyOnTrackAtTime(hit.track, targetTime);
      }
    });

    canvas.addEventListener('contextmenu', function (e) {
      if (!self.animName) return;
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;
      var hit = self._hitTestCanvas(lx, ly);

      if (hit.kind === 'key' && !self.selectedKeys[hit.uid]) {
        self.selectedKeys = {};
        self.selectedKeys[hit.uid] = { trackId: hit.trackId, frameIndex: hit.frameIndex };
        self._renderKeyInspector();
        self.requestRedraw();
      }
      self._openContextMenu(e.clientX, e.clientY, {
        hit: hit,
        track: hit.track || null,
        time: self.snapTime(hit.time != null ? hit.time : self.xToTime(lx), false)
      });
    });

    window.addEventListener('mousemove', function (e) {
      var rect = canvas.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;
      var inter = self._interaction;

      if (inter) {
        self._hideTooltip();
        if (inter.mode === 'pan') {
          var dx = e.clientX - inter.startClientX;
          var dy = e.clientY - inter.startClientY;
          self.scrollX = Math.max(0, inter.startScrollX - dx);
          var maxY = Math.max(0, self.visibleRows.length * ROW_H - Math.max(0, self._canvasH - RULER_H) + 16);
          self.scrollY = clamp(inter.startScrollY - dy, 0, maxY);
          var ts = $('dsTreeScroll');
          if (ts) {
            self._syncingScroll = true;
            ts.scrollTop = self.scrollY;
            self._syncingScroll = false;
          }
          self.requestRedraw();
          return;
        }
        if (inter.mode === 'scrub') {
          self._scrubTo(self.xToTime(lx), e.altKey);
          return;
        }
        if (inter.mode === 'dragKeys') {
          if (Math.abs(lx - inter.startX) > 3) inter.moved = true;
          if (!inter.moved) return;

          var rawDelta = self.xToTime(lx) - inter.startTime;
          var snappedTarget = self.snapTime(inter.anchorKeyOrigTime + rawDelta, e.altKey);
          var delta = snappedTarget - inter.anchorKeyOrigTime;

          // Clamp delta so earliest dragged key never goes below t = 0
          var minOrig = Infinity;
          for (var i = 0; i < inter.items.length; i++) {
            if (inter.items[i].origTime < minOrig) minOrig = inter.items[i].origTime;
          }
          if (minOrig + delta < 0) delta = -minOrig;

          inter.previewMap = {};
          for (var j = 0; j < inter.items.length; j++) {
            var it = inter.items[j];
            inter.previewMap[it.uid] = Math.max(0, r4(it.origTime + delta));
          }
          inter.curX = lx;
          inter.curY = ly;
          inter.appliedDelta = delta;

          var fFrom = formatFrameLabel(inter.anchorKeyOrigTime);
          var fTo = formatFrameLabel(inter.anchorKeyOrigTime + delta);
          var fDiff = Number((delta * FPS).toFixed(1));
          inter.dragLabel = 'f' + fFrom + ' → f' + fTo + ' (' + (fDiff >= 0 ? '+' : '') + fDiff + 'f · ' + (inter.anchorKeyOrigTime + delta).toFixed(3) + 's)';
          self.requestRedraw();
          return;
        }
        if (inter.mode === 'boxScale') {
          inter.moved = true;
          var cursorT = Math.max(0, self.xToTime(lx));
          var newSpan = inter.edge === 'right'
            ? Math.max(1 / FPS, cursorT - inter.anchorTime)
            : Math.max(1 / FPS, inter.anchorTime - cursorT);
          var ratio = clamp(newSpan / Math.max(1e-4, inter.origSpan), 0.05, 10);

          inter.previewMap = {};
          for (var s = 0; s < inter.items.length; s++) {
            var item = inter.items[s];
            var scaledT = inter.anchorTime + (item.origTime - inter.anchorTime) * ratio;
            inter.previewMap[item.uid] = self.snapTime(Math.max(0, scaledT), e.altKey);
          }
          inter.curX = lx;
          inter.curY = ly;
          inter.dragLabel = 'Scale ' + Math.round(ratio * 100) + '%';
          self.requestRedraw();
          return;
        }
        if (inter.mode === 'marquee') {
          inter.curX = lx;
          inter.curY = ly;
          var minX = Math.min(inter.startX, lx);
          var maxX = Math.max(inter.startX, lx);
          var minY = Math.min(inter.startY, ly);
          var maxY = Math.max(inter.startY, ly);
          var nextSel = inter.additive ? Object.assign({}, inter.baseSelection) : {};

          for (var r = 0; r < self.visibleRows.length; r++) {
            var ryMid = RULER_H + r * ROW_H - self.scrollY + ROW_H * 0.5;
            if (ryMid < minY || ryMid > maxY) continue;
            var row = self.visibleRows[r];
            if (row.kind === 'track') {
              var tr = row.track;
              for (var k = 0; k < tr.keys.length; k++) {
                var kx = self.timeToAlignedX(tr.keys[k].time);
                if (kx >= minX && kx <= maxX) {
                  nextSel[tr.id + '@' + k] = { trackId: tr.id, frameIndex: k };
                }
              }
            } else if (row.kind === 'summary') {
              // Box-selecting inside summary row grabs all keys in that time band within scope!
              var tLo = self.xToTime(minX);
              var tHi = self.xToTime(maxX);
              var sumScope = row.scopedTracks || self.tracks;
              for (var ti = 0; ti < sumScope.length; ti++) {
                var tk = sumScope[ti];
                for (var ki = 0; ki < tk.keys.length; ki++) {
                  if (tk.keys[ki].time >= tLo - TIME_EPS && tk.keys[ki].time <= tHi + TIME_EPS) {
                    nextSel[tk.id + '@' + ki] = { trackId: tk.id, frameIndex: ki };
                  }
                }
              }
            }
          }
          self.selectedKeys = nextSel;
          self._renderKeyInspector();
          self.requestRedraw();
          return;
        }
      }

      // Hover feedback + tooltip when pointer is over canvas
      if (e.target === canvas && self.isOpen && self.animName) {
        var hov = self._hitTestCanvas(lx, ly);
        self.hoveredHit = hov;
        if (hov.kind === 'scaleLeft' || hov.kind === 'scaleRight') {
          canvas.style.cursor = 'ew-resize';
          self._hideTooltip();
        } else if (hov.kind === 'key' || hov.kind === 'summaryKey' || hov.kind === 'groupKey') {
          canvas.style.cursor = 'grab';
          self._showHoverTooltip(hov, e.clientX, e.clientY);
        } else if (hov.kind === 'ruler') {
          canvas.style.cursor = 'col-resize';
          self._hideTooltip();
        } else {
          canvas.style.cursor = 'default';
          self._hideTooltip();
        }
        self.requestRedraw();
      } else if (self.hoveredHit) {
        self.hoveredHit = null;
        self._hideTooltip();
        self.requestRedraw();
      }
    });

    window.addEventListener('mouseup', function () {
      var inter = self._interaction;
      if (!inter) return;
      self._interaction = null;
      canvas.classList.remove('panning');

      if ((inter.mode === 'dragKeys' || inter.mode === 'boxScale') && inter.moved && inter.previewMap) {
        self._commitPreviewTimeMap(inter.previewMap);
      } else {
        self.requestRedraw();
      }
    });
  };

  SpineDopeSheet.prototype._scrubTo = function (rawTime, freeMode) {
    if (!this.engine || !this.animName) return;
    var t;
    if (!freeMode && this.snapToFps) {
      var targetFrame = Math.round(Math.max(0, rawTime) * FPS);
      var keyInCell = this._findKeyInFrameCell(targetFrame, rawTime);
      t = keyInCell !== null ? r4(keyInCell) : r4(targetFrame / FPS);
    } else {
      t = r4(Math.max(0, rawTime));
    }
    if (this.engine.playing) {
      this.engine.setPlaying(false);
      if (this.callbacks.onPausePlayback) this.callbacks.onPausePlayback();
    }
    this.engine.seek(t);
    this.refreshLiveValues();
    this.requestRedraw();
  };

  SpineDopeSheet.prototype._showHoverTooltip = function (hit, clientX, clientY) {
    var tip = $('dsTooltip');
    if (!tip) return;
    var fStr = formatFrameLabel(hit.time || 0);
    var html = '';
    if (hit.kind === 'key') {
      var valStr = formatKeyValueShort(hit.track, hit.key);
      var curveStr = hit.track.hasCurves ? (' · ' + hit.key.curveType) : '';
      html =
        '<div class="ds-tip-title">' + escapeHtml(hit.track.ownerName) + ' · ' + escapeHtml(hit.track.label) + '</div>' +
        '<div class="ds-tip-meta">f' + fStr + ' (' + hit.time.toFixed(3) + 's)' + curveStr + '</div>' +
        (valStr ? '<div class="ds-tip-val">' + escapeHtml(valStr) + '</div>' : '');
    } else if (hit.kind === 'summaryKey') {
      var sumTracks = (hit.row && hit.row.scopedTracks) ? hit.row.scopedTracks : this.tracks;
      var cnt = this._collectKeysAtTime(sumTracks, hit.time).length;
      html =
        '<div class="ds-tip-title">' + (hit.row && hit.row.isFocused ? ('Focus: ' + escapeHtml(hit.row.focusName)) : 'Summary Column') + '</div>' +
        '<div class="ds-tip-meta">f' + fStr + ' (' + hit.time.toFixed(3) + 's) · ' + cnt + ' key(s)</div>';
    } else if (hit.kind === 'groupKey') {
      var gCnt = this._collectKeysAtTime(hit.row.tracks, hit.time).length;
      html =
        '<div class="ds-tip-title">' + escapeHtml(hit.row.ownerName) + '</div>' +
        '<div class="ds-tip-meta">f' + fStr + ' (' + hit.time.toFixed(3) + 's) · ' + gCnt + ' key(s)</div>';
    }
    if (!html) { tip.classList.add('hidden'); return; }
    tip.innerHTML = html;
    tip.classList.remove('hidden');

    var wrap = $('dsCanvasWrap');
    if (wrap) {
      var rect = wrap.getBoundingClientRect();
      var left = clamp(clientX - rect.left + 12, 6, Math.max(6, rect.width - 210));
      var top = clamp(clientY - rect.top - 58, 6, Math.max(6, rect.height - 64));
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }
  };

  SpineDopeSheet.prototype._hideTooltip = function () {
    var tip = $('dsTooltip');
    if (tip) tip.classList.add('hidden');
  };

  // =========================================================================
  // Undo / Redo & Mutation Commits
  // =========================================================================

  SpineDopeSheet.prototype._pushUndo = function () {
    if (!this.animName || !this.engine) return;
    var snap = this.engine.captureAnimationSnapshot(this.animName);
    if (!snap) return;
    this.undoStack.push(snap);
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this._updateHeaderStats();
  };

  SpineDopeSheet.prototype.undo = function () {
    if (!this.undoStack.length || !this.engine) return false;
    var curSnap = this.engine.captureAnimationSnapshot(this.animName);
    if (curSnap) this.redoStack.push(curSnap);
    var prev = this.undoStack.pop();
    this.engine.restoreAnimationSnapshot(prev);
    this.selectedKeys = {};
    this.refreshFromEngine(false);
    return true;
  };

  SpineDopeSheet.prototype.redo = function () {
    if (!this.redoStack.length || !this.engine) return false;
    var curSnap = this.engine.captureAnimationSnapshot(this.animName);
    if (curSnap) this.undoStack.push(curSnap);
    var next = this.redoStack.pop();
    this.engine.restoreAnimationSnapshot(next);
    this.selectedKeys = {};
    this.refreshFromEngine(false);
    return true;
  };

  SpineDopeSheet.prototype._commitPreviewTimeMap = function (previewMap) {
    if (!this.animName) return;
    var affectedByTrack = {};
    var uids = Object.keys(previewMap);
    for (var i = 0; i < uids.length; i++) {
      var uid = uids[i];
      var ref = this.selectedKeys[uid];
      if (!ref) continue;
      if (!affectedByTrack[ref.trackId]) affectedByTrack[ref.trackId] = {};
      affectedByTrack[ref.trackId][ref.frameIndex] = previewMap[uid];
    }

    var trackIds = Object.keys(affectedByTrack);
    if (trackIds.length === 0) return;

    this._pushUndo();

    var updates = [];
    var newSelectionTargets = [];

    for (var t = 0; t < trackIds.length; t++) {
      var tid = trackIds[t];
      var tr = this.trackById[tid];
      if (!tr) continue;
      var keys = cloneKeys(tr.keys);
      var map = affectedByTrack[tid];
      for (var fiStr in map) {
        if (!Object.prototype.hasOwnProperty.call(map, fiStr)) continue;
        var fi = parseInt(fiStr, 10);
        if (keys[fi]) {
          keys[fi].time = map[fiStr];
          keys[fi].timeDirty = true;
          keys[fi].__wasSelected = true;
        }
      }
      // Deduplicate collided times cleanly (moved key wins)
      keys.sort(function (a, b) {
        if (Math.abs(a.time - b.time) <= TIME_EPS) {
          return (a.__wasSelected ? 1 : 0) - (b.__wasSelected ? 1 : 0);
        }
        return a.time - b.time;
      });
      var deduped = [];
      for (var d = 0; d < keys.length; d++) {
        if (deduped.length > 0 && Math.abs(keys[d].time - deduped[deduped.length - 1].time) <= TIME_EPS) {
          deduped[deduped.length - 1] = keys[d];
        } else {
          deduped.push(keys[d]);
        }
      }
      for (var k = 0; k < deduped.length; k++) {
        if (deduped[k].__wasSelected) {
          newSelectionTargets.push({ trackId: tid, frameIndex: k });
          delete deduped[k].__wasSelected;
        }
      }
      updates.push({ trackId: tid, track: tr, keys: deduped });
    }

    this.engine.applyTrackMutations(this.animName, updates);
    this.selectedKeys = {};
    for (var n = 0; n < newSelectionTargets.length; n++) {
      var st = newSelectionTargets[n];
      this.selectedKeys[st.trackId + '@' + st.frameIndex] = st;
    }
    this.refreshFromEngine(false);
  };

  SpineDopeSheet.prototype._onTrackKeyDotClick = function (track, shiftDelete) {
    if (!this.animName || !track.editableValues) return;
    var curT = this.engine.currentTime || 0;

    // Check if key exists near playhead
    var matchIdx = -1;
    var bestDist = 1 / (FPS * 2.2);
    for (var i = 0; i < track.keys.length; i++) {
      var d = Math.abs(track.keys[i].time - curT);
      if (d <= bestDist) {
        bestDist = d;
        matchIdx = i;
      }
    }

    if (shiftDelete && matchIdx >= 0) {
      this._pushUndo();
      var remaining = cloneKeys(track.keys);
      remaining.splice(matchIdx, 1);
      this.engine.applyTrackMutations(this.animName, [{ trackId: track.id, track: track, keys: remaining }]);
      this.selectedKeys = {};
      this.refreshFromEngine(false);
      return;
    }

    // Add or update keyframe at exact resolved time (updates sub-frame key in-place without duplicating!)
    var t = matchIdx >= 0 ? r4(track.keys[matchIdx].time) : this._resolveKeyWriteTime(track);
    this._insertKeyOnTrackAtTime(track, t);
  };

  SpineDopeSheet.prototype._insertKeyOnTrackAtTime = function (track, targetTime) {
    if (!this.animName || !this.engine || !this.engine.skeleton) return;
    var skel = this.engine.skeleton;
    var prevTime = this.engine.currentTime || 0;
    var wasPlaying = this.engine.playing;
    if (wasPlaying) {
      this.engine.setPlaying(false);
      if (this.callbacks.onPausePlayback) this.callbacks.onPausePlayback();
    }

    // Seek briefly if targetTime differs so sampled value matches the exact target frame
    if (Math.abs(targetTime - prevTime) > TIME_EPS) {
      this.engine.seek(targetTime);
    }

    this._pushUndo();
    var ok = false;

    if (track.category === 'bone' && skel.bones[track.ownerIndex]) {
      var bone = skel.bones[track.ownerIndex];
      var lp = this.engine.getBoneLocalPose(bone);
      var setup = this.engine.getBoneSetupPose(bone);
      var valObj = null;
      if (track.propType === 'rotate') valObj = { angle: r4(lp.rotation - setup.rotation) };
      else if (track.propType === 'translate') valObj = { x: r4(lp.x - setup.x), y: r4(lp.y - setup.y) };
      else if (track.propType === 'translatex') valObj = { value: r4(lp.x - setup.x) };
      else if (track.propType === 'translatey') valObj = { value: r4(lp.y - setup.y) };
      else if (track.propType === 'scale') {
        valObj = {
          x: r4(Math.abs(setup.scaleX) > 1e-6 ? (lp.scaleX / setup.scaleX) : lp.scaleX),
          y: r4(Math.abs(setup.scaleY) > 1e-6 ? (lp.scaleY / setup.scaleY) : lp.scaleY)
        };
      } else if (track.propType === 'scalex') valObj = { value: r4(Math.abs(setup.scaleX) > 1e-6 ? (lp.scaleX / setup.scaleX) : lp.scaleX) };
      else if (track.propType === 'scaley') valObj = { value: r4(Math.abs(setup.scaleY) > 1e-6 ? (lp.scaleY / setup.scaleY) : lp.scaleY) };
      else if (track.propType === 'shear') valObj = { x: r4(lp.shearX - setup.shearX), y: r4(lp.shearY - setup.shearY) };
      else if (track.propType === 'shearx') valObj = { value: r4(lp.shearX - setup.shearX) };
      else if (track.propType === 'sheary') valObj = { value: r4(lp.shearY - setup.shearY) };

      if (valObj) {
        ok = this._upsertKeyOnSpecificTrack(track, targetTime, valObj);
        delete this.engine.boneOverrides[track.ownerIndex];
      }
    } else if (track.category === 'slot' && skel.slots[track.ownerIndex]) {
      var slot = skel.slots[track.ownerIndex];
      if (track.propType === 'attachment') {
        var att = this.engine.getSlotAttachment(slot);
        var attKey = this.engine.getSlotAttachmentPlaceholderName
          ? this.engine.getSlotAttachmentPlaceholderName(slot, att)
          : (att ? att.name : null);
        ok = this._upsertKeyOnSpecificTrack(track, targetTime, { name: attKey || null });
        delete this.engine.slotOverrides[track.ownerIndex];
      } else if (track.propType === 'deform') {
        var dAtt = (track.timeline && track.timeline.attachment) || track.attachment || this.engine.getSlotAttachment(slot);
        if (dAtt && this.engine.isMeshAttachment(dAtt)) {
          var defArr = this.engine.getCurrentFullDeformArray(slot, dAtt);
          ok = this._upsertKeyOnSpecificTrack(track, targetTime, { vertices: defArr });
          delete this.engine.meshOverrides[track.ownerIndex];
        }
      } else {
        var sp = this.engine.getSlotActivePose(slot);
        var c = (sp && sp.color) ? sp.color : { r: 1, g: 1, b: 1, a: 1 };
        var cVal = track.propType === 'rgb'
          ? { r: r4(c.r), g: r4(c.g), b: r4(c.b) }
          : (track.propType === 'alpha' ? { value: r4(c.a) } : { r: r4(c.r), g: r4(c.g), b: r4(c.b), a: r4(c.a) });
        ok = this._upsertKeyOnSpecificTrack(track, targetTime, cVal);
        delete this.engine.slotOverrides[track.ownerIndex];
      }
    } else if (track.propType === 'drawOrder') {
      var curOrd = this.engine.getDrawOrderIndices();
      var isId = true;
      for (var oi = 0; oi < curOrd.length; oi++) { if (curOrd[oi] !== oi) { isId = false; break; } }
      ok = this._upsertKeyOnSpecificTrack(track, targetTime, { drawOrder: isId ? null : curOrd });
      this.engine.drawOrderOverride = null;
    } else if (track.propType === 'event') {
      var defEv = (this.engine.skeletonData && this.engine.skeletonData.events && this.engine.skeletonData.events[0])
        ? this.engine.skeletonData.events[0].name : 'ev_custom';
      ok = this._upsertKeyOnSpecificTrack(track, targetTime, {
        name: defEv, intValue: 0, floatValue: 0, stringValue: ''
      });
    }

    if (ok) {
      this.refreshFromEngine(false);
      // Select the newly inserted/updated key
      var updatedTr = this.trackById[track.id];
      if (updatedTr) {
        for (var k = 0; k < updatedTr.keys.length; k++) {
          if (Math.abs(updatedTr.keys[k].time - targetTime) <= TIME_EPS) {
            this.selectedKeys = {};
            this.selectedKeys[updatedTr.id + '@' + k] = { trackId: updatedTr.id, frameIndex: k };
            break;
          }
        }
        this._renderKeyInspector();
        this.requestRedraw();
      }
    }
  };

  SpineDopeSheet.prototype._upsertKeyOnSpecificTrack = function (track, targetTime, valObj) {
    var keys = cloneKeys(track.keys);
    var idx = -1;
    for (var i = 0; i < keys.length; i++) {
      if (Math.abs(keys[i].time - targetTime) <= TIME_EPS) { idx = i; break; }
    }
    if (idx >= 0) {
      keys[idx].values = Object.assign({}, keys[idx].values, valObj);
      keys[idx].valueDirty = true;
    } else {
      keys.push({
        frameIndex: keys.length,
        time: targetTime,
        values: valObj,
        curveType: track.hasCurves ? 'linear' : 'stepped',
        bezier: [0.25, 0.25, 0.75, 0.75],
        rawCurve: null
      });
    }
    return this.engine.applyTrackMutations(this.animName, [{ trackId: track.id, track: track, keys: keys }]);
  };

  SpineDopeSheet.prototype.keyOverridesOrSelectionNow = function () {
    if (!this.animName || !this.engine) return;
    this._pushUndo();
    var t = this._resolveKeyWriteTime(null);
    var res = this.engine.keyOverridesOrSelectionAtTime(t, this.engine.selectedNode);
    if (res && res.keyedCount > 0) {
      this.refreshFromEngine(false);
      if (this.callbacks.onOverridesCleared) this.callbacks.onOverridesCleared();
    } else {
      // Nothing to key; pop unused undo snapshot
      this.undoStack.pop();
      this._updateHeaderStats();
    }
  };

  /**
   * Called by App / NodeInspector when Auto-Key is active and user edits a Bone or Slot live.
   */
  SpineDopeSheet.prototype.recordAutoKeyBone = function (boneIndex, propType, absLocalPose, pushUndo) {
    if (!this.autoKey || !this.animName || !this.engine) return false;
    if (pushUndo !== false) this._pushUndo();
    var existingTr = this.trackById['bone:' + boneIndex + ':' + propType] || null;
    var t = this._resolveKeyWriteTime(existingTr);
    var ok = this.engine.upsertBoneKeyframe(this.animName, boneIndex, propType, t, absLocalPose);
    if (ok) this.refreshFromEngine(false);
    return ok;
  };

  SpineDopeSheet.prototype.recordAutoKeySlot = function (slotIndex, propType, value, pushUndo) {
    if (!this.autoKey || !this.animName || !this.engine) return false;
    if (pushUndo !== false) this._pushUndo();
    var cProp = propType;
    if (cProp === 'color' && this.engine.isV4Runtime()) cProp = 'rgba';
    var existingTr = this.trackById['slot:' + slotIndex + ':' + cProp] || this.trackById['slot:' + slotIndex + ':' + propType] || null;
    var t = this._resolveKeyWriteTime(existingTr);
    var ok = this.engine.upsertSlotKeyframe(this.animName, slotIndex, propType, t, value);
    if (ok) this.refreshFromEngine(false);
    return ok;
  };

  SpineDopeSheet.prototype.recordAutoKeyDeform = function (slotIndex, attachment, deformArray, pushUndo, forceRecord) {
    if ((!this.autoKey && !forceRecord) || !this.animName || !this.engine) return false;
    if (pushUndo !== false) this._pushUndo();
    var existingTr = this.trackById['slot:' + slotIndex + ':deform'] || null;
    var t = this._resolveKeyWriteTime(existingTr);
    var ok = this.engine.upsertDeformKeyframe(this.animName, slotIndex, attachment, t, deformArray);
    if (ok) this.refreshFromEngine(false);
    return ok;
  };

  SpineDopeSheet.prototype.recordAutoKeyDrawOrder = function (orderIndices, pushUndo, forceRecord) {
    if ((!this.autoKey && !forceRecord) || !this.animName || !this.engine) return false;
    if (pushUndo !== false) this._pushUndo();
    var existingTr = this.trackById['global:drawOrder'] || null;
    var t = this._resolveKeyWriteTime(existingTr);
    var ok = this.engine.upsertDrawOrderKeyframe(this.animName, t, orderIndices);
    if (ok) this.refreshFromEngine(false);
    return ok;
  };

  // =========================================================================
  // Delete / Copy / Paste / Duplicate / Curve Batch Actions
  // =========================================================================

  SpineDopeSheet.prototype.deleteSelectedKeys = function () {
    var entries = this._getSelectedEntries();
    if (!entries.length || !this.animName) return false;

    this._pushUndo();
    var byTrack = {};
    for (var i = 0; i < entries.length; i++) {
      if (!byTrack[entries[i].trackId]) byTrack[entries[i].trackId] = {};
      byTrack[entries[i].trackId][entries[i].frameIndex] = true;
    }

    var updates = [];
    var tids = Object.keys(byTrack);
    for (var t = 0; t < tids.length; t++) {
      var tr = this.trackById[tids[t]];
      if (!tr) continue;
      var rem = [];
      for (var k = 0; k < tr.keys.length; k++) {
        if (!byTrack[tids[t]][k]) rem.push(cloneKeys([tr.keys[k]])[0]);
      }
      updates.push({ trackId: tr.id, track: tr, keys: rem });
    }

    this.engine.applyTrackMutations(this.animName, updates);
    this.selectedKeys = {};
    this.refreshFromEngine(false);
    return true;
  };

  SpineDopeSheet.prototype.copySelectedKeys = function () {
    var entries = this._getSelectedEntries();
    if (!entries.length) return false;
    var minT = Infinity;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].origTime < minT) minT = entries[i].origTime;
    }
    this.clipboard = {
      minTime: minT,
      items: entries.map(function (e) {
        return {
          trackId: e.trackId,
          relTime: r4(e.origTime - minT),
          key: cloneKeys([e.key])[0]
        };
      })
    };
    this._renderKeyInspector();
    return true;
  };

  SpineDopeSheet.prototype.pasteKeysAtPlayhead = function (targetTime) {
    if (!this.clipboard || !this.clipboard.items.length || !this.animName) return false;
    var baseT = typeof targetTime === 'number'
      ? this.snapTime(targetTime, false)
      : this._resolveKeyWriteTime(null);
    this._pushUndo();

    var byTrack = {};
    for (var i = 0; i < this.clipboard.items.length; i++) {
      var ci = this.clipboard.items[i];
      if (!byTrack[ci.trackId]) byTrack[ci.trackId] = [];
      byTrack[ci.trackId].push(ci);
    }

    var updates = [];
    var tids = Object.keys(byTrack);
    for (var t = 0; t < tids.length; t++) {
      var tid = tids[t];
      var tr = this.trackById[tid];
      if (!tr) continue;
      var keys = cloneKeys(tr.keys);
      var pasted = byTrack[tid];
      for (var p = 0; p < pasted.length; p++) {
        var nk = cloneKeys([pasted[p].key])[0];
        nk.time = Math.max(0, r4(baseT + pasted[p].relTime));
        nk.timeDirty = true;
        // Overwrite existing key at exact same time if present
        var replaced = false;
        for (var e = 0; e < keys.length; e++) {
          if (Math.abs(keys[e].time - nk.time) <= TIME_EPS) {
            keys[e] = nk;
            replaced = true;
            break;
          }
        }
        if (!replaced) keys.push(nk);
      }
      updates.push({ trackId: tid, track: tr, keys: keys });
    }

    if (updates.length === 0) return false;
    this.engine.applyTrackMutations(this.animName, updates);
    this.refreshFromEngine(false);
    return true;
  };

  SpineDopeSheet.prototype.setCurveForSelectedKeys = function (curveType, bezierArr) {
    var entries = this._getSelectedEntries();
    if (!entries.length || !this.animName) return false;

    this._pushUndo();
    var byTrack = {};
    for (var i = 0; i < entries.length; i++) {
      if (!entries[i].track.hasCurves) continue;
      if (!byTrack[entries[i].trackId]) byTrack[entries[i].trackId] = [];
      byTrack[entries[i].trackId].push(entries[i].frameIndex);
    }

    var updates = [];
    var tids = Object.keys(byTrack);
    for (var t = 0; t < tids.length; t++) {
      var tr = this.trackById[tids[t]];
      if (!tr) continue;
      var keys = cloneKeys(tr.keys);
      var idxs = byTrack[tids[t]];
      for (var j = 0; j < idxs.length; j++) {
        var fi = idxs[j];
        if (!keys[fi]) continue;
        keys[fi].curveType = curveType;
        keys[fi].curveDirty = true;
        if (bezierArr && bezierArr.length === 4) {
          keys[fi].bezier = bezierArr.slice();
        }
      }
      updates.push({ trackId: tr.id, track: tr, keys: keys });
    }

    if (updates.length === 0) return false;
    this.engine.applyTrackMutations(this.animName, updates);
    this.refreshFromEngine(false);
    return true;
  };

  // =========================================================================
  // Bottom Quick Keyframe Inspector Bar
  // =========================================================================

  SpineDopeSheet.prototype._renderKeyInspector = function () {
    var bar = $('dsKeyInspector');
    if (!bar) return;

    var entries = this._getSelectedEntries();
    if (!this.animName) {
      bar.innerHTML = '<span class="ds-ki-hint">Load a skeleton to inspect & edit animation keyframes.</span>';
      return;
    }

    if (entries.length === 0) {
      var pasteHint = this.clipboard ? ' · Clipboard ready (' + this.clipboard.items.length + ' keys — Ctrl+V to paste)' : '';
      bar.innerHTML =
        '<span class="ds-ki-hint">Click a diamond to edit · Drag keys or Summary diamonds to retime · Double-click a track row to insert a key · Shift/Box-drag for multi-select' + pasteHint + '</span>';
      return;
    }

    var self = this;
    bar.innerHTML = '';

    if (entries.length > 1) {
      this._renderMultiKeyInspector(bar, entries);
      return;
    }

    // Single keyframe inline quick editor!
    var e0 = entries[0];
    var tr = e0.track;
    var kf = e0.key;
    var fi = e0.frameIndex;

    var tag = document.createElement('span');
    tag.className = 'ds-ki-tag';
    tag.style.borderColor = tr.color;
    tag.innerHTML = '<span class="ds-prop-dot" style="background:' + tr.color + '"></span>' +
      escapeHtml(tr.ownerName) + ' · ' + escapeHtml(tr.label);
    bar.appendChild(tag);

    // Frame input (30fps) & Time (s) input
    var commitSingleEdit = function (mutator) {
      self._pushUndo();
      var keys = cloneKeys(tr.keys);
      if (!keys[fi]) return;
      mutator(keys[fi]);
      keys[fi].__sel = true;
      keys.sort(function (a, b) { return a.time - b.time; });
      var newFi = 0;
      for (var q = 0; q < keys.length; q++) {
        if (keys[q].__sel) { newFi = q; delete keys[q].__sel; break; }
      }
      self.engine.applyTrackMutations(self.animName, [{ trackId: tr.id, track: tr, keys: keys }]);
      self.selectedKeys = {};
      self.selectedKeys[tr.id + '@' + newFi] = { trackId: tr.id, frameIndex: newFi };
      self.refreshFromEngine(false);
    };

    var frameField = makeCompactNumField('F', Number(formatFrameLabel(kf.time)), 0.1, 0, function (v) {
      var nt = Math.max(0, r4(v / FPS));
      commitSingleEdit(function (k) { k.time = nt; k.timeDirty = true; });
    });
    bar.appendChild(frameField);

    var timeField = makeCompactNumField('s', r4(kf.time), 0.033, 0, function (v) {
      var nt = Math.max(0, r4(v));
      commitSingleEdit(function (k) { k.time = nt; k.timeDirty = true; });
    });
    bar.appendChild(timeField);

    // Property-specific value editors
    var pt = tr.propType;
    var vals = kf.values || {};

    if (pt === 'rotate') {
      bar.appendChild(makeCompactNumField('Deg', r4(vals.angle || 0), 1, null, function (v) {
        commitSingleEdit(function (k) { k.values.angle = r4(v); k.valueDirty = true; });
      }));
    } else if (pt === 'translate' || pt === 'scale' || pt === 'shear') {
      var step = pt === 'scale' ? 0.05 : 1;
      bar.appendChild(makeCompactNumField('X', r4(vals.x), step, null, function (v) {
        commitSingleEdit(function (k) { k.values.x = r4(v); k.valueDirty = true; });
      }));
      bar.appendChild(makeCompactNumField('Y', r4(vals.y), step, null, function (v) {
        commitSingleEdit(function (k) { k.values.y = r4(v); k.valueDirty = true; });
      }));
    } else if (pt === 'translatex' || pt === 'translatey' || pt === 'scalex' || pt === 'scaley' || pt === 'shearx' || pt === 'sheary') {
      var step1 = (pt === 'scalex' || pt === 'scaley') ? 0.05 : 1;
      bar.appendChild(makeCompactNumField('Val', r4(vals.value), step1, null, function (v) {
        commitSingleEdit(function (k) { k.values.value = r4(v); k.valueDirty = true; });
      }));
    } else if (pt === 'attachment') {
      var selWrap = document.createElement('label');
      selWrap.className = 'ds-ki-field';
      selWrap.innerHTML = '<span>Attach</span>';
      var sel = document.createElement('select');
      sel.className = 'ds-ki-select';
      var optNone = document.createElement('option');
      optNone.value = '';
      optNone.textContent = '(None / Hide)';
      sel.appendChild(optNone);
      var avail = this.engine.getSlotAvailableAttachments(tr.ownerIndex);
      for (var a = 0; a < avail.length; a++) {
        var opt = document.createElement('option');
        opt.value = avail[a].name;
        opt.textContent = avail[a].name;
        sel.appendChild(opt);
      }
      sel.value = vals.name || '';
      sel.addEventListener('change', function () {
        commitSingleEdit(function (k) { k.values.name = sel.value || null; k.valueDirty = true; });
      });
      selWrap.appendChild(sel);
      bar.appendChild(selWrap);
    } else if (pt === 'rgba' || pt === 'color' || pt === 'rgb' || pt === 'rgba2' || pt === 'twocolor') {
      var colWrap = document.createElement('label');
      colWrap.className = 'ds-ki-field';
      colWrap.innerHTML = '<span>Color</span>';
      var cPicker = document.createElement('input');
      cPicker.type = 'color';
      cPicker.className = 'ds-ki-color';
      cPicker.value = rgbToHex(vals.r, vals.g, vals.b);
      cPicker.addEventListener('change', function () {
        var rgb = hexToRgb01(cPicker.value);
        commitSingleEdit(function (k) {
          k.values.r = r4(rgb.r); k.values.g = r4(rgb.g); k.values.b = r4(rgb.b);
          k.valueDirty = true;
        });
      });
      colWrap.appendChild(cPicker);
      bar.appendChild(colWrap);

      if (pt !== 'rgb') {
        bar.appendChild(makeCompactNumField('Alpha%', Math.round(clamp01(vals.a) * 100), 5, 0, function (v) {
          var a01 = clamp01(v / 100);
          commitSingleEdit(function (k) { k.values.a = r4(a01); k.valueDirty = true; });
        }, 100));
      }
    } else if (pt === 'alpha') {
      bar.appendChild(makeCompactNumField('Alpha%', Math.round(clamp01(vals.value) * 100), 5, 0, function (v) {
        commitSingleEdit(function (k) { k.values.value = r4(clamp01(v / 100)); k.valueDirty = true; });
      }, 100));
    } else if (pt === 'deform') {
      var defInfo = document.createElement('span');
      defInfo.className = 'ds-ki-field';
      var defAttRef = (tr.timeline && tr.timeline.attachment) || tr.attachment;
      var defVertCnt = (defAttRef && defAttRef.worldVerticesLength)
        ? (defAttRef.worldVerticesLength >> 1)
        : (vals.vertices ? (vals.vertices.length >> 1) : 0);
      defInfo.textContent = defVertCnt + ' verts';
      bar.appendChild(defInfo);
      bar.appendChild(makeKiBtn('Reset Setup', function () {
        var dAtt = (tr.timeline && tr.timeline.attachment) || tr.attachment;
        if (!dAtt) return;
        var baseArr = dAtt.bones ? new Array(self.engine.getMeshDeformLength(dAtt)).fill(0) : Array.from(dAtt.vertices || []);
        commitSingleEdit(function (k) { k.values.vertices = baseArr; k.valueDirty = true; });
      }));
    } else if (pt === 'drawOrder') {
      var ordInfo = document.createElement('span');
      ordInfo.className = 'ds-ki-field';
      ordInfo.textContent = vals.drawOrder ? 'Custom Z-Order' : 'Setup Z-Order';
      bar.appendChild(ordInfo);
      bar.appendChild(makeKiBtn('Setup Order', function () {
        commitSingleEdit(function (k) { k.values.drawOrder = null; });
      }));
    } else if (pt === 'event') {
      bar.appendChild(makeCompactTextField('Event', vals.name || '', function (txt) {
        commitSingleEdit(function (k) { k.values.name = txt.trim() || 'ev_custom'; k.values.eventData = null; });
      }));
      bar.appendChild(makeCompactNumField('Int', vals.intValue || 0, 1, null, function (v) {
        commitSingleEdit(function (k) { k.values.intValue = Math.round(v); });
      }));
      bar.appendChild(makeCompactTextField('Str', vals.stringValue || '', function (txt) {
        commitSingleEdit(function (k) { k.values.stringValue = txt; });
      }));
    }

    // Curve Editor (for CurveTimeline tracks and not the last frame)
    if (tr.hasCurves && fi < tr.keys.length - 1) {
      var curveWrap = document.createElement('label');
      curveWrap.className = 'ds-ki-field';
      curveWrap.innerHTML = '<span>Curve</span>';
      var cSel = document.createElement('select');
      cSel.className = 'ds-ki-select';
      var presets = global.SpineTimelineConstants.CURVE_PRESETS;
      var pKeys = Object.keys(presets);
      for (var p = 0; p < pKeys.length; p++) {
        var pk = pKeys[p];
        var po = document.createElement('option');
        po.value = pk;
        po.textContent = presets[pk].label;
        cSel.appendChild(po);
      }
      var customOpt = document.createElement('option');
      customOpt.value = 'custom';
      customOpt.textContent = 'Custom Bezier';
      cSel.appendChild(customOpt);

      cSel.value = detectCurvePresetKey(kf, presets);
      cSel.addEventListener('change', function () {
        var chosen = cSel.value;
        if (chosen === 'custom') {
          self.setCurveForSelectedKeys('bezier', kf.bezier || [0.25, 0.1, 0.25, 1]);
        } else if (presets[chosen]) {
          self.setCurveForSelectedKeys(presets[chosen].type, presets[chosen].bezier);
        }
      });
      curveWrap.appendChild(cSel);
      bar.appendChild(curveWrap);

      // Mini SVG Bezier Preview
      bar.appendChild(makeCurveMiniSvg(kf.curveType, kf.bezier));

      if (kf.curveType === 'bezier') {
        var b = kf.bezier || [0.25, 0.1, 0.25, 1];
        var bStr = b.map(function (n) { return fmt(n, 2); }).join(', ');
        bar.appendChild(makeCompactTextField('Bez', bStr, function (txt) {
          var nums = txt.split(/[,\s]+/).map(Number).filter(isFinite);
          if (nums.length >= 4) {
            self.setCurveForSelectedKeys('bezier', [clamp01(nums[0]), nums[1], clamp01(nums[2]), nums[3]]);
          }
        }, 88));
      }
    }

    // Spacer + Quick Action Buttons (SVG icon + collapsible label)
    var spacer = document.createElement('span');
    spacer.className = 'ds-ki-spacer';
    bar.appendChild(spacer);

    bar.appendChild(makeKiIconBtn('Jump', 'Jump playhead to keyframe', KI_ICONS.jump, function () { self._scrubTo(kf.time, true); }));
    bar.appendChild(makeKiIconBtn('Copy', 'Copy selected keyframe (Ctrl+C)', KI_ICONS.copy, function () { self.copySelectedKeys(); }));
    if (this.clipboard) {
      bar.appendChild(makeKiIconBtn('Paste', 'Paste copied keys at playhead (Ctrl+V)', KI_ICONS.paste, function () { self.pasteKeysAtPlayhead(); }));
    }
    var delBtn = makeKiIconBtn('Delete', 'Delete selected keyframe (Del)', KI_ICONS.del, function () { self.deleteSelectedKeys(); });
    delBtn.classList.add('btn-danger-soft');
    bar.appendChild(delBtn);

    if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
      global.__REFRESH_ICON_COLLAPSE__(bar);
    }
  };

  SpineDopeSheet.prototype._renderMultiKeyInspector = function (bar, entries) {
    var self = this;
    var span = this._getSelectedTimeSpan(null);
    var fMin = span ? Math.round(span.minTime * FPS) : 0;
    var fMax = span ? Math.round(span.maxTime * FPS) : 0;

    var tag = document.createElement('span');
    tag.className = 'ds-ki-tag';
    tag.textContent = entries.length + ' keys selected (f' + fMin + ' – f' + fMax + ')';
    bar.appendChild(tag);

    // Quick Shift ± frames
    bar.appendChild(makeKiBtn('-1f', function () { self._shiftSelectedByFrames(-1); }));
    bar.appendChild(makeKiBtn('+1f', function () { self._shiftSelectedByFrames(1); }));
    bar.appendChild(makeKiBtn('+5f', function () { self._shiftSelectedByFrames(5); }));

    // Batch Curve selector
    var cWrap = document.createElement('label');
    cWrap.className = 'ds-ki-field';
    cWrap.innerHTML = '<span>Set Curve</span>';
    var cSel = document.createElement('select');
    cSel.className = 'ds-ki-select';
    cSel.innerHTML = '<option value="">—</option><option value="linear">Linear</option><option value="stepped">Stepped</option><option value="easeInOut">Ease In-Out</option><option value="easeOut">Ease Out</option><option value="easeIn">Ease In</option>';
    cSel.addEventListener('change', function () {
      var presets = global.SpineTimelineConstants.CURVE_PRESETS;
      if (presets[cSel.value]) {
        self.setCurveForSelectedKeys(presets[cSel.value].type, presets[cSel.value].bezier);
      }
    });
    cWrap.appendChild(cSel);
    bar.appendChild(cWrap);

    var spacer = document.createElement('span');
    spacer.className = 'ds-ki-spacer';
    bar.appendChild(spacer);

    bar.appendChild(makeKiIconBtn('Copy', 'Copy selected keyframes (Ctrl+C)', KI_ICONS.copy, function () { self.copySelectedKeys(); }));
    if (this.clipboard) {
      bar.appendChild(makeKiIconBtn('Paste', 'Paste copied keys at playhead (Ctrl+V)', KI_ICONS.paste, function () { self.pasteKeysAtPlayhead(); }));
    }
    var delBtn = makeKiIconBtn('Delete (' + entries.length + ')', 'Delete selected keyframes (Del)', KI_ICONS.del, function () { self.deleteSelectedKeys(); });
    delBtn.classList.add('btn-danger-soft');
    bar.appendChild(delBtn);

    if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
      global.__REFRESH_ICON_COLLAPSE__(bar);
    }
  };

  SpineDopeSheet.prototype._shiftSelectedByFrames = function (deltaFrames) {
    var entries = this._getSelectedEntries();
    if (!entries.length) return;
    var delta = deltaFrames / FPS;
    var previewMap = {};
    for (var i = 0; i < entries.length; i++) {
      previewMap[entries[i].uid] = Math.max(0, r4(entries[i].origTime + delta));
    }
    this._commitPreviewTimeMap(previewMap);
  };

  // =========================================================================
  // Popovers: + Add Track & Quick Retime / Speed / Shift / Reverse
  // =========================================================================

  SpineDopeSheet.prototype._toggleAddTrackPopover = function (anchorBtn) {
    var pop = $('dsPopover');
    if (!pop) return;
    if (!pop.classList.contains('hidden') && pop.getAttribute('data-kind') === 'addTrack') {
      pop.classList.add('hidden');
      return;
    }
    if (!this.engine || !this.engine.skeleton || !this.animName) return;

    var self = this;
    var skel = this.engine.skeleton;
    var sel = this.engine.selectedNode;
    var defaultBoneIdx = (sel && sel.type === 'bone') ? sel.index
      : ((sel && sel.type === 'slot' && skel.slots[sel.index] && skel.slots[sel.index].bone)
        ? skel.slots[sel.index].bone.data.index : 0);
    var defaultSlotIdx = (sel && sel.type === 'slot') ? sel.index : 0;

    pop.setAttribute('data-kind', 'addTrack');
    pop.innerHTML = '';

    var title = document.createElement('div');
    title.className = 'ds-pop-title';
    title.textContent = 'Add Track @ Current Frame (f' + formatFrameLabel(this.engine.currentTime || 0) + ')';
    pop.appendChild(title);

    // Bone track quick-add
    var boneRow = document.createElement('div');
    boneRow.className = 'ds-pop-section';
    boneRow.innerHTML = '<div class="ds-pop-lbl">Bone Property</div>';
    var boneSel = document.createElement('select');
    boneSel.className = 'ds-pop-select';
    for (var b = 0; b < skel.bones.length; b++) {
      var bo = document.createElement('option');
      bo.value = String(b);
      bo.textContent = skel.bones[b].data.name;
      if (b === defaultBoneIdx) bo.selected = true;
      boneSel.appendChild(bo);
    }
    boneRow.appendChild(boneSel);

    var bBtns = document.createElement('div');
    bBtns.className = 'ds-pop-btns';
    ['rotate', 'translate', 'scale', 'shear'].forEach(function (pt) {
      var btn = makeKiBtn('+ ' + pt.charAt(0).toUpperCase() + pt.slice(1), function () {
        var bIdx = parseInt(boneSel.value, 10) || 0;
        var desc = self.trackById['bone:' + bIdx + ':' + pt] || self.engine.createTrackDescriptor('bone', bIdx, pt);
        self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
        pop.classList.add('hidden');
      });
      bBtns.appendChild(btn);
    });
    boneRow.appendChild(bBtns);
    pop.appendChild(boneRow);

    // Slot track quick-add
    if (skel.slots.length > 0) {
      var slotRow = document.createElement('div');
      slotRow.className = 'ds-pop-section';
      slotRow.innerHTML = '<div class="ds-pop-lbl">Slot Property</div>';
      var slotSel = document.createElement('select');
      slotSel.className = 'ds-pop-select';
      for (var s = 0; s < skel.slots.length; s++) {
        var so = document.createElement('option');
        so.value = String(s);
        so.textContent = skel.slots[s].data.name;
        if (s === defaultSlotIdx) so.selected = true;
        slotSel.appendChild(so);
      }
      slotRow.appendChild(slotSel);

      var sBtns = document.createElement('div');
      sBtns.className = 'ds-pop-btns';
      sBtns.appendChild(makeKiBtn('+ Attachment', function () {
        var sIdx = parseInt(slotSel.value, 10) || 0;
        var desc = self.trackById['slot:' + sIdx + ':attachment'] || self.engine.createTrackDescriptor('slot', sIdx, 'attachment');
        self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
        pop.classList.add('hidden');
      }));
      sBtns.appendChild(makeKiBtn('+ Color', function () {
        var sIdx = parseInt(slotSel.value, 10) || 0;
        var cProp = self.engine.isV4Runtime() ? 'rgba' : 'color';
        var desc = self.trackById['slot:' + sIdx + ':' + cProp] || self.engine.createTrackDescriptor('slot', sIdx, cProp);
        self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
        pop.classList.add('hidden');
      }));
      sBtns.appendChild(makeKiBtn('+ Mesh Deform', function () {
        var sIdx = parseInt(slotSel.value, 10) || 0;
        var slObj = skel.slots[sIdx];
        var attObj = slObj ? self.engine.getSlotAttachment(slObj) : null;
        if (attObj && self.engine.isMeshAttachment(attObj)) {
          var fullDef = self.engine.getCurrentFullDeformArray(slObj, attObj);
          self.recordAutoKeyDeform(sIdx, attObj, fullDef, true, true);
        }
        pop.classList.add('hidden');
      }));
      slotRow.appendChild(sBtns);
      pop.appendChild(slotRow);
    }

    // Global Event & Draw Order quick-add
    var evRow = document.createElement('div');
    evRow.className = 'ds-pop-section';
    evRow.innerHTML = '<div class="ds-pop-lbl">Global</div>';
    var evBtns = document.createElement('div');
    evBtns.className = 'ds-pop-btns';
    evBtns.appendChild(makeKiBtn('+ Event Key', function () {
      var desc = self.trackById['global:event'] || self.engine.createTrackDescriptor('global', -1, 'event');
      self._insertKeyOnTrackAtTime(desc, self._resolveKeyWriteTime(desc));
      pop.classList.add('hidden');
    }));
    evBtns.appendChild(makeKiBtn('+ Draw Order Key', function () {
      self.recordAutoKeyDrawOrder(self.engine.getDrawOrderIndices(), true, true);
      pop.classList.add('hidden');
    }));
    evRow.appendChild(evBtns);
    pop.appendChild(evRow);

    this._positionPopover(pop, anchorBtn);
  };

  SpineDopeSheet.prototype._toggleRetimePopover = function (anchorBtn) {
    var pop = $('dsPopover');
    if (!pop) return;
    if (!pop.classList.contains('hidden') && pop.getAttribute('data-kind') === 'retime') {
      pop.classList.add('hidden');
      return;
    }
    if (!this.animName || !this.engine) return;

    var self = this;
    pop.setAttribute('data-kind', 'retime');
    pop.innerHTML = '';

    var title = document.createElement('div');
    title.className = 'ds-pop-title';
    title.textContent = 'Quick Animation Timing (' + this.duration.toFixed(2) + 's · ' + Math.round(this.duration * FPS) + 'f)';
    pop.appendChild(title);

    // Duration scale presets
    var secScale = document.createElement('div');
    secScale.className = 'ds-pop-section';
    secScale.innerHTML = '<div class="ds-pop-lbl">Stretch / Compress Duration</div>';
    var scaleBtns = document.createElement('div');
    scaleBtns.className = 'ds-pop-btns';
    [
      { label: '0.5× (2× Fast)', f: 0.5 },
      { label: '0.75×', f: 0.75 },
      { label: '1.25×', f: 1.25 },
      { label: '1.5×', f: 1.5 },
      { label: '2× (Slow)', f: 2.0 }
    ].forEach(function (preset) {
      scaleBtns.appendChild(makeKiBtn(preset.label, function () {
        self._pushUndo();
        self.engine.scaleEntireAnimationTiming(self.animName, preset.f, self.snapToFps);
        self.selectedKeys = {};
        self.refreshFromEngine(true);
        pop.classList.add('hidden');
      }));
    });
    secScale.appendChild(scaleBtns);

    // Target exact frames input
    var targetRow = document.createElement('div');
    targetRow.className = 'ds-pop-inline';
    targetRow.innerHTML = '<span class="muted">Target frames:</span>';
    var inpFrames = document.createElement('input');
    inpFrames.type = 'number';
    inpFrames.min = '1';
    inpFrames.step = '1';
    inpFrames.className = 'ds-ki-num';
    inpFrames.value = String(Math.max(1, Math.round(this.duration * FPS)));
    var btnApplyFrames = makeKiBtn('Apply', function () {
      var targetF = parseInt(inpFrames.value, 10);
      var curDur = self.duration || 0;
      if (targetF > 0 && curDur > 0.001) {
        self._pushUndo();
        self.engine.scaleEntireAnimationTiming(self.animName, (targetF / FPS) / curDur, self.snapToFps);
        self.selectedKeys = {};
        self.refreshFromEngine(true);
        pop.classList.add('hidden');
      }
    });
    btnApplyFrames.classList.add('btn-primary');
    targetRow.appendChild(inpFrames);
    targetRow.appendChild(btnApplyFrames);
    secScale.appendChild(targetRow);
    pop.appendChild(secScale);

    // Shift & Reverse
    var secOps = document.createElement('div');
    secOps.className = 'ds-pop-section';
    secOps.innerHTML = '<div class="ds-pop-lbl">Shift / Reverse Whole Animation</div>';
    var opBtns = document.createElement('div');
    opBtns.className = 'ds-pop-btns';
    opBtns.appendChild(makeKiBtn('Shift -2f', function () {
      self._pushUndo();
      self.engine.shiftEntireAnimationTiming(self.animName, -2 / FPS, self.snapToFps);
      self.refreshFromEngine(false);
    }));
    opBtns.appendChild(makeKiBtn('Shift +2f', function () {
      self._pushUndo();
      self.engine.shiftEntireAnimationTiming(self.animName, 2 / FPS, self.snapToFps);
      self.refreshFromEngine(false);
    }));
    opBtns.appendChild(makeKiBtn('⇄ Reverse Anim', function () {
      self._pushUndo();
      self.engine.reverseEntireAnimation(self.animName);
      self.selectedKeys = {};
      self.refreshFromEngine(false);
      pop.classList.add('hidden');
    }));
    opBtns.appendChild(makeKiBtn('⊞ Snap Keys → 30fps', function () {
      self._pushUndo();
      if (typeof self.engine.quantizeAnimationToFps === 'function') {
        self.engine.quantizeAnimationToFps(self.animName);
      } else {
        self.engine.scaleEntireAnimationTiming(self.animName, 1, true);
      }
      self.selectedKeys = {};
      self.refreshFromEngine(false);
      pop.classList.add('hidden');
    }));
    secOps.appendChild(opBtns);
    pop.appendChild(secOps);

    this._positionPopover(pop, anchorBtn);
  };

  SpineDopeSheet.prototype._positionPopover = function (pop, anchorBtn) {
    pop.classList.remove('hidden');
    var dock = $('dopeSheetDock');
    if (!dock || !anchorBtn) return;
    var dockRect = dock.getBoundingClientRect();
    var btnRect = anchorBtn.getBoundingClientRect();
    var left = clamp(btnRect.left - dockRect.left, 8, Math.max(8, dockRect.width - 280));
    pop.style.left = left + 'px';
    pop.style.top = (btnRect.bottom - dockRect.top + 4) + 'px';
  };

  // =========================================================================
  // Right-Click Context Menu
  // =========================================================================

  SpineDopeSheet.prototype._openContextMenu = function (clientX, clientY, ctx) {
    var menu = $('dsContextMenu');
    var dock = $('dopeSheetDock');
    if (!menu || !dock) return;
    var self = this;
    menu.innerHTML = '';

    var addItem = function (label, onClick, danger) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ds-ctx-item' + (danger ? ' danger' : '');
      btn.textContent = label;
      btn.addEventListener('click', function () {
        menu.classList.add('hidden');
        onClick();
      });
      menu.appendChild(btn);
    };

    var addSep = function () {
      var sep = document.createElement('div');
      sep.className = 'ds-ctx-sep';
      menu.appendChild(sep);
    };

    var selCount = Object.keys(this.selectedKeys).length;

    if (ctx.track && ctx.track.editableValues) {
      addItem('Insert Key @ f' + formatFrameLabel(ctx.time || 0), function () {
        self._insertKeyOnTrackAtTime(ctx.track, ctx.time || 0);
      });
    }

    if (selCount > 0) {
      addItem('Copy Selected (' + selCount + ')', function () { self.copySelectedKeys(); });
      if (this.clipboard) {
        addItem('Paste @ f' + formatFrameLabel(ctx.time || 0), function () {
          self.pasteKeysAtPlayhead(ctx.time);
        });
      }
      addSep();
      var presets = global.SpineTimelineConstants.CURVE_PRESETS;
      addItem('Curve: Linear', function () { self.setCurveForSelectedKeys('linear', presets.linear.bezier); });
      addItem('Curve: Stepped', function () { self.setCurveForSelectedKeys('stepped', presets.stepped.bezier); });
      addItem('Curve: Ease In-Out', function () { self.setCurveForSelectedKeys('bezier', presets.easeInOut.bezier); });
      addItem('Curve: Ease Out', function () { self.setCurveForSelectedKeys('bezier', presets.easeOut.bezier); });
      addSep();
      addItem('Delete Selected Key(s)', function () { self.deleteSelectedKeys(); }, true);
    } else if (this.clipboard) {
      addItem('Paste Keys @ f' + formatFrameLabel(ctx.time || 0), function () {
        self.pasteKeysAtPlayhead(ctx.time);
      });
    }

    if (ctx.track) {
      addSep();
      addItem('Delete Entire Track (' + ctx.track.label + ')', function () {
        self._pushUndo();
        self.engine.applyTrackMutations(self.animName, [{ trackId: ctx.track.id, track: ctx.track, keys: [] }]);
        self.selectedKeys = {};
        self.refreshFromEngine(false);
      }, true);
    }

    if (menu.children.length === 0) return;

    menu.classList.remove('hidden');
    var dockRect = dock.getBoundingClientRect();
    var mW = menu.offsetWidth || 175;
    var mH = menu.offsetHeight || 180;
    menu.style.left = clamp(clientX - dockRect.left, 6, Math.max(6, dockRect.width - mW - 6)) + 'px';
    menu.style.top = clamp(clientY - dockRect.top, 6, Math.max(6, dockRect.height - mH - 6)) + 'px';
  };

  // =========================================================================
  // Compact UI Helpers
  // =========================================================================

  function detectCurvePresetKey(kf, presets) {
    if (kf.curveType === 'linear') return 'linear';
    if (kf.curveType === 'stepped') return 'stepped';
    var b = kf.bezier || [0.25, 0.1, 0.25, 1];
    var keys = Object.keys(presets);
    for (var i = 0; i < keys.length; i++) {
      var p = presets[keys[i]];
      if (p.type !== 'bezier') continue;
      if (Math.abs(p.bezier[0] - b[0]) < 0.03 &&
          Math.abs(p.bezier[1] - b[1]) < 0.03 &&
          Math.abs(p.bezier[2] - b[2]) < 0.03 &&
          Math.abs(p.bezier[3] - b[3]) < 0.03) {
        return keys[i];
      }
    }
    return 'custom';
  }

  function makeCurveMiniSvg(curveType, bezier) {
    var wrap = document.createElement('span');
    wrap.className = 'ds-curve-preview';
    var pathD = 'M 3 17 L 25 3';
    var stroke = '#94a3b8';
    if (curveType === 'stepped') {
      pathD = 'M 3 17 L 25 17 L 25 3';
      stroke = '#fbbf24';
    } else if (curveType === 'bezier') {
      var b = bezier || [0.25, 0.1, 0.25, 1];
      var x1 = (3 + clamp01(b[0]) * 22).toFixed(1);
      var y1 = (17 - clamp(b[1], -0.35, 1.35) * 14).toFixed(1);
      var x2 = (3 + clamp01(b[2]) * 22).toFixed(1);
      var y2 = (17 - clamp(b[3], -0.35, 1.35) * 14).toFixed(1);
      pathD = 'M 3 17 C ' + x1 + ' ' + y1 + ', ' + x2 + ' ' + y2 + ', 25 3';
      stroke = '#4ade80';
    }
    wrap.innerHTML = '<svg width="28" height="20" viewBox="0 0 28 20" fill="none">' +
      '<path d="' + pathD + '" stroke="' + stroke + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    return wrap;
  }

  function makeCompactNumField(label, val, step, minVal, onChange, maxVal) {
    var wrap = document.createElement('label');
    wrap.className = 'ds-ki-field';
    var sp = document.createElement('span');
    sp.textContent = label;
    var inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'ds-ki-num';
    inp.step = String(step || 1);
    if (typeof minVal === 'number') inp.min = String(minVal);
    if (typeof maxVal === 'number') inp.max = String(maxVal);
    inp.value = String(val);
    inp.addEventListener('change', function () {
      var n = parseFloat(inp.value);
      if (isFinite(n)) onChange(n);
    });
    wrap.appendChild(sp);
    wrap.appendChild(inp);
    return wrap;
  }

  function makeCompactTextField(label, val, onChange, widthPx) {
    var wrap = document.createElement('label');
    wrap.className = 'ds-ki-field';
    var sp = document.createElement('span');
    sp.textContent = label;
    var inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'ds-ki-text';
    if (widthPx) inp.style.width = widthPx + 'px';
    inp.value = val;
    inp.addEventListener('change', function () {
      onChange(inp.value);
    });
    wrap.appendChild(sp);
    wrap.appendChild(inp);
    return wrap;
  }

  var KI_ICONS = {
    jump: '<svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
    copy: '<svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    paste: '<svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>',
    del: '<svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>'
  };

  function makeKiBtn(text, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-xs';
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function makeKiIconBtn(text, title, svgHtml, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-xs';
    b.title = title || text;
    b.innerHTML = svgHtml + '<span class="btn-label">' + escapeHtml(text) + '</span>';
    b.addEventListener('click', onClick);
    return b;
  }

  global.SpineDopeSheet = SpineDopeSheet;
})(window);

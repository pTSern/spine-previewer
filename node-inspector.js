/**
 * SpineNodeInspector — Cocos / Spine Editor style Hierarchy (Node Tree) & Live Property Panel
 * Supports Spine 3.5 – 4.3 (including 4.3 pose/appliedPose and 4.2+ inherit/physics).
 */
(function (global) {
  'use strict';

  var RAD_DEG = 180 / Math.PI;

  function $(id) { return document.getElementById(id); }

  function fmt(v, digits) {
    if (typeof v !== 'number' || !isFinite(v)) return '0';
    var d = typeof digits === 'number' ? digits : 2;
    var n = Number(v.toFixed(d));
    return Object.is(n, -0) ? '0' : String(n);
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, isFinite(v) ? v : 0));
  }

  function colorToHex(c) {
    if (!c) return '#ffffff';
    var r = Math.round(clamp01(c.r) * 255);
    var g = Math.round(clamp01(c.g) * 255);
    var b = Math.round(clamp01(c.b) * 255);
    return '#' +
      ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase();
  }

  function hexToRgba01(hex, alpha) {
    var clean = String(hex || '#ffffff').replace('#', '');
    if (clean.length === 3) clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    var n = parseInt(clean, 16);
    if (isNaN(n)) return { r: 1, g: 1, b: 1, a: clamp01(alpha) };
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255,
      a: clamp01(alpha)
    };
  }

  function decodeEnumName(enumObj, val, fallbackList) {
    if (typeof val === 'string') return val;
    if (typeof val !== 'number') return 'Normal';
    if (enumObj) {
      for (var k in enumObj) {
        if (Object.prototype.hasOwnProperty.call(enumObj, k) && enumObj[k] === val && isNaN(Number(k))) {
          return k;
        }
      }
    }
    if (fallbackList && fallbackList[val]) return fallbackList[val];
    return String(val);
  }

  var BLEND_NAMES = ['Normal', 'Additive', 'Multiply', 'Screen'];
  var TRANSFORM_NAMES = ['Normal', 'OnlyTranslation', 'NoRotationOrReflection', 'NoScale', 'NoScaleOrReflection'];
  var INHERIT_NAMES = ['Normal', 'OnlyTranslation', 'NoRotationOrReflection', 'NoScale', 'NoScaleOrReflection', 'NoFlip'];

  function getAttachmentType(spine, att) {
    if (!att) return 'None';
    if (spine) {
      if (spine.RegionAttachment && att instanceof spine.RegionAttachment) return 'Region';
      if (spine.MeshAttachment && att instanceof spine.MeshAttachment) {
        return att.parentMesh ? 'LinkedMesh' : 'Mesh';
      }
      if (spine.BoundingBoxAttachment && att instanceof spine.BoundingBoxAttachment) return 'BoundingBox';
      if (spine.PathAttachment && att instanceof spine.PathAttachment) return 'Path';
      if (spine.ClippingAttachment && att instanceof spine.ClippingAttachment) return 'Clipping';
      if (spine.PointAttachment && att instanceof spine.PointAttachment) return 'Point';
    }
    if (att.triangles && att.uvs) return 'Mesh';
    if (att.region) return 'Region';
    return 'Attachment';
  }

  function getBoneBreadcrumb(bone) {
    var chain = [];
    var cur = bone;
    var guard = 0;
    while (cur && guard < 128) {
      chain.unshift(cur);
      cur = cur.parent;
      guard++;
    }
    return chain;
  }

  function SpineNodeInspector(engine, callbacks) {
    this.engine = engine;
    this.callbacks = callbacks || {};

    this.treeMode = 'hierarchy'; // 'hierarchy' | 'drawOrder'
    this.showSlots = true;
    this.showConstraints = true;
    this.searchQuery = '';
    this.collapsed = {}; // nodeKey -> true
    this.selected = null; // { type: 'bone'|'slot'|'constraint', index, name, constraintType? }

    // Cached live DOM elements in Property Panel so 30fps playback updates never rebuild DOM
    this._liveRefs = null;
    this._treeSlotAttBadges = {}; // slotIndex -> span element
    this._treeBoneModDots = {};   // boneIndex -> span element
    this._drawOrderDrag = null;   // active pointer drag state in Draw Order panel
    this._editingDrawIdx = false; // true while inline #number input is open
    this._lastDrawOrderSig = '';
    this._flashSlotIndex = -1;

    this._bindControls();
    this._bindDrawOrderDragGlobals();
  }

  SpineNodeInspector.prototype._bindControls = function () {
    var self = this;

    var btnHier = $('treeModeHierarchy');
    var btnDraw = $('treeModeDrawOrder');
    var syncTreeModeToolbar = function () {
      var isHier = self.treeMode === 'hierarchy';
      var tSlots = $('treeToggleSlots');
      var bExp = $('btnTreeExpandAll');
      var bCol = $('btnTreeCollapseAll');
      if (tSlots) tSlots.classList.toggle('hidden', !isHier);
      if (bExp) bExp.classList.toggle('hidden', !isHier);
      if (bCol) bCol.classList.toggle('hidden', !isHier);
    };
    if (btnHier) {
      btnHier.addEventListener('click', function () {
        self.treeMode = 'hierarchy';
        btnHier.classList.add('active');
        if (btnDraw) btnDraw.classList.remove('active');
        syncTreeModeToolbar();
        self.renderTree();
      });
    }
    if (btnDraw) {
      btnDraw.addEventListener('click', function () {
        self.treeMode = 'drawOrder';
        btnDraw.classList.add('active');
        if (btnHier) btnHier.classList.remove('active');
        syncTreeModeToolbar();
        self.renderTree();
      });
    }

    var search = $('treeSearch');
    if (search) {
      search.addEventListener('input', function (e) {
        self.searchQuery = (e.target.value || '').trim().toLowerCase();
        self.renderTree();
      });
    }

    var chkSlots = $('treeToggleSlots');
    if (chkSlots) {
      chkSlots.addEventListener('click', function () {
        self.showSlots = !self.showSlots;
        chkSlots.classList.toggle('active', self.showSlots);
        self.renderTree();
      });
    }

    var btnExp = $('btnTreeExpandAll');
    if (btnExp) {
      btnExp.addEventListener('click', function () {
        self.collapsed = {};
        self.renderTree();
      });
    }

    var btnCol = $('btnTreeCollapseAll');
    if (btnCol) {
      btnCol.addEventListener('click', function () {
        self._collapseAll();
        self.renderTree();
      });
    }

    var btnResetVis = $('btnTreeResetVis');
    if (btnResetVis) {
      btnResetVis.addEventListener('click', function () {
        self.engine.resetSlotVisibility();
        self.renderTree();
        self.renderProperties();
      });
    }

    var btnResetOrder = $('btnTreeResetOrder');
    if (btnResetOrder) {
      btnResetOrder.addEventListener('click', function () {
        if (self.callbacks.onPushUndo && self.engine.hasDrawOrderOverride()) {
          self.callbacks.onPushUndo({
            type: 'drawOrder',
            prevOverride: self.engine.drawOrderOverride.slice()
          });
        }
        self.engine.resetDrawOrderOverride();
        self.renderTree();
        self.renderProperties();
      });
    }

    var btnResetOv = $('btnResetAllOverrides');
    if (btnResetOv) {
      btnResetOv.addEventListener('click', function () {
        self.engine.resetAllOverrides();
        self.renderTree();
        self.renderProperties();
      });
    }
  };

  SpineNodeInspector.prototype._bindDrawOrderDragGlobals = function () {
    var self = this;

    window.addEventListener('mousemove', function (e) {
      var d = self._drawOrderDrag;
      if (!d) return;
      if (!d.active && Math.abs(e.clientY - d.startY) > 4) {
        d.active = true;
        if (d.sourceRow) d.sourceRow.classList.add('dragging-source');
        var ghost = document.createElement('div');
        ghost.className = 'draw-order-drag-ghost';
        ghost.textContent = '#' + d.oldDrawPos + ' · ' + d.slotName;
        document.body.appendChild(ghost);
        d.ghostEl = ghost;
        document.body.style.cursor = 'grabbing';
      }
      if (!d.active) return;

      if (d.ghostEl) {
        d.ghostEl.style.left = (e.clientX + 12) + 'px';
        d.ghostEl.style.top = (e.clientY - 12) + 'px';
      }

      var body = $('nodeTreeBody');
      if (!body) return;
      var bodyRect = body.getBoundingClientRect();
      // Auto-scroll when near top or bottom of Draw Order list
      if (e.clientY < bodyRect.top + 26) {
        body.scrollTop = Math.max(0, body.scrollTop - 8);
      } else if (e.clientY > bodyRect.bottom - 26) {
        body.scrollTop += 8;
      }

      // Clear previous drop markers
      if (d.hoverRow) {
        d.hoverRow.classList.remove('drop-above', 'drop-below');
        d.hoverRow = null;
      }

      var rows = body.querySelectorAll('.tree-row-draworder');
      var bestRow = null;
      var bestDist = Infinity;
      var placeAbove = true;

      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var rect = r.getBoundingClientRect();
        var mid = rect.top + rect.height * 0.5;
        if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
          bestRow = r;
          placeAbove = e.clientY < mid;
          break;
        }
        var dist = Math.abs(e.clientY - mid);
        if (dist < bestDist) {
          bestDist = dist;
          bestRow = r;
          placeAbove = e.clientY < mid;
        }
      }

      if (bestRow) {
        var targetPos = parseInt(bestRow.getAttribute('data-draw-pos'), 10);
        if (!isNaN(targetPos)) {
          var insertPos;
          if (placeAbove) {
            insertPos = (d.oldDrawPos < targetPos) ? targetPos : (targetPos + 1);
          } else {
            insertPos = (d.oldDrawPos < targetPos) ? (targetPos - 1) : targetPos;
          }
          var total = self.engine.getDrawOrderSlots().length;
          insertPos = Math.max(0, Math.min(total - 1, insertPos));
          d.targetInsertPos = insertPos;
          d.hoverRow = bestRow;
          bestRow.classList.add(placeAbove ? 'drop-above' : 'drop-below');
          if (d.ghostEl) {
            d.ghostEl.textContent = '#' + d.oldDrawPos + ' → #' + insertPos + ' · ' + d.slotName;
          }
        }
      }
    });

    window.addEventListener('mouseup', function () {
      var d = self._drawOrderDrag;
      if (!d) return;
      self._drawOrderDrag = null;
      if (d.sourceRow) d.sourceRow.classList.remove('dragging-source');
      if (d.hoverRow) d.hoverRow.classList.remove('drop-above', 'drop-below');
      if (d.ghostEl && d.ghostEl.parentNode) d.ghostEl.parentNode.removeChild(d.ghostEl);
      document.body.style.cursor = '';

      if (d.active && typeof d.targetInsertPos === 'number' && d.targetInsertPos !== d.oldDrawPos) {
        self._suppressNextRowClick = true;
        setTimeout(function () { self._suppressNextRowClick = false; }, 60);
        self._applyDrawOrderMove(d.slotIndex, d.targetInsertPos);
      }
    });

    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && self._drawOrderDrag) {
        var d = self._drawOrderDrag;
        self._drawOrderDrag = null;
        if (d.sourceRow) d.sourceRow.classList.remove('dragging-source');
        if (d.hoverRow) d.hoverRow.classList.remove('drop-above', 'drop-below');
        if (d.ghostEl && d.ghostEl.parentNode) d.ghostEl.parentNode.removeChild(d.ghostEl);
        document.body.style.cursor = '';
      }
    });
  };

  SpineNodeInspector.prototype._applyDrawOrderMove = function (slotIndex, targetDrawPos) {
    if (!this.engine || !this.engine.skeleton) return false;
    var res = this.engine.computeMovedDrawOrder(slotIndex, targetDrawPos);
    if (!res || !res.changed) return false;

    if (this.callbacks.isAutoKeyEnabled && this.callbacks.isAutoKeyEnabled() &&
        this.callbacks.onAutoKeyDrawOrder && this.engine.currentAnimation) {
      this.engine.drawOrderOverride = null;
      this.callbacks.onAutoKeyDrawOrder(res.order, true);
    } else {
      if (this.callbacks.onPushUndo) {
        this.callbacks.onPushUndo({
          type: 'drawOrder',
          prevOverride: Array.isArray(this.engine.drawOrderOverride) ? this.engine.drawOrderOverride.slice() : null
        });
      }
      this.engine.setDrawOrderOverride(res.order);
    }

    this._flashSlotIndex = slotIndex;
    this.renderTree();
    this.renderProperties();
    var self = this;
    setTimeout(function () {
      self._flashSlotIndex = -1;
      var body = $('nodeTreeBody');
      if (body) {
        var flashed = body.querySelectorAll('.draw-order-flash');
        for (var i = 0; i < flashed.length; i++) flashed[i].classList.remove('draw-order-flash');
      }
    }, 650);
    return true;
  };

  SpineNodeInspector.prototype.onSkeletonLoaded = function () {
    this.collapsed = {};
    this.selected = null;
    this._liveRefs = null;
    this.engine.setSelectedNode(null);

    // Auto-select root bone so user immediately sees the property panel populated
    if (this.engine.skeleton && this.engine.skeleton.bones && this.engine.skeleton.bones.length > 0) {
      this.selected = {
        type: 'bone',
        index: 0,
        name: this.engine.skeleton.bones[0].data.name
      };
      // Don't highlight root gizmo aggressively until explicitly clicked; keep properties ready
      this.engine.setSelectedNode(null);
    }

    this.renderTree();
    this.renderProperties();
  };

  SpineNodeInspector.prototype.reset = function () {
    this.collapsed = {};
    this.selected = null;
    this._liveRefs = null;
    this._treeSlotAttBadges = {};
    this._treeBoneModDots = {};
    var body = $('nodeTreeBody');
    if (body) body.innerHTML = '<div class="empty-hint">Load a skeleton to browse hierarchy</div>';
    var stats = $('treeStats');
    if (stats) stats.textContent = '0 bones · 0 slots';
    var props = $('nodePropertiesBody');
    if (props) props.innerHTML = '<div class="empty-hint">Select a bone, slot, or constraint in the Node Tree to inspect properties</div>';
    this._syncToolbarBadges();
  };

  SpineNodeInspector.prototype.selectNode = function (sel, options) {
    options = options || {};
    this.selected = sel || null;
    this.engine.setSelectedNode(this.selected);

    if (this.selected && this.selected.type === 'bone') {
      this._expandAncestorsForBone(this.selected.index);
    } else if (this.selected && this.selected.type === 'slot' && this.engine.skeleton) {
      var slot = this.engine.skeleton.slots[this.selected.index];
      if (slot && slot.bone && slot.bone.data) {
        this._expandAncestorsForBone(slot.bone.data.index);
        delete this.collapsed['bone:' + slot.bone.data.index];
      }
    }

    this.renderTree();
    this.renderProperties();

    if (options.scrollIntoView !== false) {
      this._scrollSelectedTreeRow();
    }

    if (this.callbacks.onSelectNode) {
      this.callbacks.onSelectNode(this.selected, options);
    }
  };

  SpineNodeInspector.prototype.selectSlotByName = function (slotName, options) {
    if (!this.engine.skeleton) return false;
    var slots = this.engine.skeleton.slots || [];
    for (var i = 0; i < slots.length; i++) {
      if (slots[i].data && slots[i].data.name === slotName) {
        this.selectNode({ type: 'slot', index: i, name: slotName }, options);
        return true;
      }
    }
    return false;
  };

  SpineNodeInspector.prototype.selectBoneByName = function (boneName, options) {
    if (!this.engine.skeleton) return false;
    var bones = this.engine.skeleton.bones || [];
    for (var i = 0; i < bones.length; i++) {
      if (bones[i].data && bones[i].data.name === boneName) {
        this.selectNode({ type: 'bone', index: i, name: boneName }, options);
        return true;
      }
    }
    return false;
  };

  SpineNodeInspector.prototype._expandAncestorsForBone = function (boneIndex) {
    if (!this.engine.skeleton) return;
    var bone = this.engine.skeleton.bones[boneIndex];
    var cur = bone ? bone.parent : null;
    var guard = 0;
    while (cur && guard < 128) {
      if (cur.data) delete this.collapsed['bone:' + cur.data.index];
      cur = cur.parent;
      guard++;
    }
  };

  SpineNodeInspector.prototype._collapseAll = function () {
    if (!this.engine.skeleton) return;
    var bones = this.engine.skeleton.bones || [];
    for (var i = 1; i < bones.length; i++) {
      this.collapsed['bone:' + i] = true;
    }
    this.collapsed['group:constraints'] = true;
  };

  SpineNodeInspector.prototype._scrollSelectedTreeRow = function () {
    var body = $('nodeTreeBody');
    if (!body) return;
    var active = body.querySelector('.tree-row.selected');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  };

  SpineNodeInspector.prototype._syncToolbarBadges = function () {
    var btnVis = $('btnTreeResetVis');
    if (btnVis) {
      btnVis.classList.toggle('hidden', !this.engine.hasHiddenOrSoloSlots());
    }
    var btnOrd = $('btnTreeResetOrder');
    if (btnOrd) {
      btnOrd.classList.toggle('hidden', !this.engine.hasDrawOrderOverride());
    }
    var btnOv = $('btnResetAllOverrides');
    if (btnOv) {
      btnOv.classList.toggle('hidden', !this.engine.hasAnyOverrides());
    }
    if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
      var treeBar = document.querySelector('[data-icon-collapse="tree"]');
      if (treeBar) global.__REFRESH_ICON_COLLAPSE__(treeBar);
    }
  };

  // =========================================================================
  // Node Tree Rendering
  // =========================================================================

  SpineNodeInspector.prototype.renderTree = function () {
    var body = $('nodeTreeBody');
    var stats = $('treeStats');
    if (!body) return;

    this._treeSlotAttBadges = {};
    this._treeBoneModDots = {};
    this._syncToolbarBadges();

    var skel = this.engine.skeleton;
    if (!skel) {
      body.innerHTML = '<div class="empty-hint">Load a skeleton to browse hierarchy</div>';
      if (stats) stats.textContent = '0 bones · 0 slots';
      return;
    }

    var bones = skel.bones || [];
    var slots = skel.slots || [];
    if (stats) {
      stats.textContent = bones.length + ' bones · ' + slots.length + ' slots';
    }

    body.innerHTML = '';
    var frag = document.createDocumentFragment();

    if (this.treeMode === 'drawOrder') {
      this._renderDrawOrderTree(frag, skel);
    } else {
      this._renderHierarchyTree(frag, skel);
    }

    if (frag.childNodes.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'empty-hint';
      empty.textContent = 'No matching nodes';
      frag.appendChild(empty);
    }

    body.appendChild(frag);
  };

  SpineNodeInspector.prototype._renderHierarchyTree = function (frag, skel) {
    var self = this;
    var bones = skel.bones || [];
    var slots = skel.slots || [];
    var q = this.searchQuery;

    // Group child bones & slots by bone index
    var childBones = {};
    var boneSlots = {};
    var roots = [];
    for (var i = 0; i < bones.length; i++) {
      var b = bones[i];
      var pIdx = (b.parent && b.parent.data) ? b.parent.data.index : -1;
      if (pIdx >= 0) {
        if (!childBones[pIdx]) childBones[pIdx] = [];
        childBones[pIdx].push(i);
      } else {
        roots.push(i);
      }
    }
    for (var s = 0; s < slots.length; s++) {
      var sl = slots[s];
      var bIdx = (sl.bone && sl.bone.data) ? sl.bone.data.index : 0;
      if (!boneSlots[bIdx]) boneSlots[bIdx] = [];
      boneSlots[bIdx].push(s);
    }

    // Filter match memoization when search query is active
    var matchCache = {};
    function boneMatchesOrHasMatch(bIdx) {
      if (!q) return true;
      if (matchCache[bIdx] !== undefined) return matchCache[bIdx];
      var bName = bones[bIdx].data.name.toLowerCase();
      if (bName.indexOf(q) !== -1) {
        matchCache[bIdx] = true;
        return true;
      }
      if (self.showSlots && boneSlots[bIdx]) {
        for (var si = 0; si < boneSlots[bIdx].length; si++) {
          var sl = slots[boneSlots[bIdx][si]];
          var att = self.engine.getSlotAttachment(sl);
          if (sl.data.name.toLowerCase().indexOf(q) !== -1 ||
              (att && att.name && att.name.toLowerCase().indexOf(q) !== -1)) {
            matchCache[bIdx] = true;
            return true;
          }
        }
      }
      var kids = childBones[bIdx] || [];
      for (var k = 0; k < kids.length; k++) {
        if (boneMatchesOrHasMatch(kids[k])) {
          matchCache[bIdx] = true;
          return true;
        }
      }
      matchCache[bIdx] = false;
      return false;
    }

    function appendBone(bIdx, depth) {
      if (!boneMatchesOrHasMatch(bIdx)) return;
      var bone = bones[bIdx];
      var kids = childBones[bIdx] || [];
      var attachedSlots = self.showSlots ? (boneSlots[bIdx] || []) : [];
      var hasChildren = kids.length > 0 || attachedSlots.length > 0;
      var key = 'bone:' + bIdx;
      var isCollapsed = !q && !!self.collapsed[key];
      var isSelected = self.selected && self.selected.type === 'bone' && self.selected.index === bIdx;

      var row = document.createElement('div');
      row.className = 'tree-row tree-row-bone' + (isSelected ? ' selected' : '');
      row.style.paddingLeft = (6 + depth * 14) + 'px';

      var chev = document.createElement('button');
      chev.className = 'tree-chevron' + (hasChildren ? '' : ' leaf');
      chev.type = 'button';
      chev.textContent = hasChildren ? (isCollapsed ? '▸' : '▾') : '';
      if (hasChildren) {
        chev.addEventListener('click', function (e) {
          e.stopPropagation();
          if (self.collapsed[key]) delete self.collapsed[key];
          else self.collapsed[key] = true;
          self.renderTree();
        });
      }
      row.appendChild(chev);

      var icon = document.createElement('span');
      icon.className = 'tree-icon icon-bone';
      icon.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.2 2.5a2 2 0 1 1 2.1 3.3l4.1 4.1a2 2 0 1 1-1.5 3.4 2 2 0 0 1-1.9-1.9L2.9 7.3a2 2 0 1 1 1.3-4.8z"/></svg>';
      row.appendChild(icon);

      var label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = bone.data.name;
      label.title = bone.data.name + ' (bone #' + bIdx + ')';
      row.appendChild(label);

      var modDot = document.createElement('span');
      modDot.className = 'tree-mod-dot' + (self.engine.boneOverrides[bIdx] ? '' : ' hidden');
      modDot.title = 'Transform overridden';
      row.appendChild(modDot);
      self._treeBoneModDots[bIdx] = modDot;

      if (kids.length > 0 || attachedSlots.length > 0) {
        var meta = document.createElement('span');
        meta.className = 'tree-meta';
        meta.textContent = (attachedSlots.length ? attachedSlots.length + 's' : '');
        row.appendChild(meta);
      }

      row.addEventListener('click', function () {
        self.selectNode({ type: 'bone', index: bIdx, name: bone.data.name }, { scrollIntoView: false, openProperties: true, source: 'tree' });
      });
      row.addEventListener('dblclick', function () {
        self.engine.focusOnNode({ type: 'bone', index: bIdx, name: bone.data.name });
      });

      frag.appendChild(row);

      if (!isCollapsed) {
        // Attached slots first (matching Spine Editor!)
        for (var si = 0; si < attachedSlots.length; si++) {
          var sIdx = attachedSlots[si];
          var sl = slots[sIdx];
          var att = self.engine.getSlotAttachment(sl);
          if (q) {
            var slMatch = sl.data.name.toLowerCase().indexOf(q) !== -1 ||
              (att && att.name && att.name.toLowerCase().indexOf(q) !== -1) ||
              bone.data.name.toLowerCase().indexOf(q) !== -1;
            if (!slMatch) continue;
          }
          frag.appendChild(self._createSlotRow(sl, sIdx, depth + 1, false));
        }
        // Child bones
        for (var k = 0; k < kids.length; k++) {
          appendBone(kids[k], depth + 1);
        }
      }
    }

    for (var r = 0; r < roots.length; r++) {
      appendBone(roots[r], 0);
    }

    // Constraints section
    var constraints = this._collectConstraints(skel);
    if (constraints.length > 0) {
      var filteredC = !q ? constraints : constraints.filter(function (c) {
        return c.name.toLowerCase().indexOf(q) !== -1 || c.badge.toLowerCase().indexOf(q) !== -1;
      });
      if (filteredC.length > 0) {
        var cKey = 'group:constraints';
        var cCollapsed = !q && !!this.collapsed[cKey];
        var hdr = document.createElement('div');
        hdr.className = 'tree-group-header';
        hdr.innerHTML = '<span>' + (cCollapsed ? '▸' : '▾') + ' Constraints</span><span class="tree-meta">' + filteredC.length + '</span>';
        hdr.addEventListener('click', function () {
          if (self.collapsed[cKey]) delete self.collapsed[cKey];
          else self.collapsed[cKey] = true;
          self.renderTree();
        });
        frag.appendChild(hdr);

        if (!cCollapsed) {
          for (var ci = 0; ci < filteredC.length; ci++) {
            (function (item) {
              var isSel = self.selected &&
                self.selected.type === 'constraint' &&
                self.selected.constraintType === item.constraintType &&
                self.selected.index === item.index;
              var crow = document.createElement('div');
              crow.className = 'tree-row tree-row-constraint' + (isSel ? ' selected' : '');
              crow.style.paddingLeft = '16px';

              var pill = document.createElement('span');
              pill.className = 'tree-pill pill-' + item.constraintType;
              pill.textContent = item.badge;
              crow.appendChild(pill);

              var lbl = document.createElement('span');
              lbl.className = 'tree-label';
              lbl.textContent = item.name;
              crow.appendChild(lbl);

              crow.addEventListener('click', function () {
                self.selectNode({
                  type: 'constraint',
                  constraintType: item.constraintType,
                  index: item.index,
                  name: item.name
                }, { scrollIntoView: false, openProperties: true });
              });
              frag.appendChild(crow);
            })(filteredC[ci]);
          }
        }
      }
    }
  };

  SpineNodeInspector.prototype._renderDrawOrderTree = function (frag, skel) {
    var drawOrder = this.engine.getDrawOrderSlots();
    var q = this.searchQuery;
    var sigParts = [];

    // Topmost rendered slot at top (reverse of drawOrder array: #N-1 at top -> #0 at bottom)
    for (var d = drawOrder.length - 1; d >= 0; d--) {
      var slot = drawOrder[d];
      var sIdx = (slot && slot.data && typeof slot.data.index === 'number') ? slot.data.index : skel.slots.indexOf(slot);
      sigParts.push(sIdx);
      var att = this.engine.getSlotAttachment(slot);
      if (q) {
        var bName = (slot.bone && slot.bone.data) ? slot.bone.data.name.toLowerCase() : '';
        var sName = slot.data.name.toLowerCase();
        var aName = (att && att.name) ? att.name.toLowerCase() : '';
        if (sName.indexOf(q) === -1 && bName.indexOf(q) === -1 && aName.indexOf(q) === -1) continue;
      }
      frag.appendChild(this._createSlotRow(slot, sIdx, 0, true, d, drawOrder.length));
    }
    this._lastDrawOrderSig = sigParts.join(',');
  };

  SpineNodeInspector.prototype._createSlotRow = function (slot, sIdx, depth, showDrawIndex, drawPos, totalDrawCount) {
    var self = this;
    var att = this.engine.getSlotAttachment(slot);
    var isSel = this.selected && this.selected.type === 'slot' && this.selected.index === sIdx;
    var isVis = this.engine.isSlotVisible(sIdx);
    var isSolo = this.engine.soloSlotIndex === sIdx;
    var hasSlotMod = !!(this.engine.slotOverrides[sIdx] || this.engine.meshOverrides[sIdx] || this.engine.meshConvertedAttachments[sIdx]);

    var row = document.createElement('div');
    row.className = 'tree-row tree-row-slot' +
      (showDrawIndex ? ' tree-row-draworder' : '') +
      (isSel ? ' selected' : '') +
      (!isVis ? ' slot-hidden' : '') +
      (isSolo ? ' slot-solo' : '') +
      (showDrawIndex && this._flashSlotIndex === sIdx ? ' draw-order-flash' : '');
    row.style.paddingLeft = (6 + depth * 14) + 'px';

    if (showDrawIndex) {
      row.setAttribute('data-slot-index', String(sIdx));
      row.setAttribute('data-draw-pos', String(drawPos));

      // Drag handle grip for Way 2 (drag node up/down)
      var grip = document.createElement('span');
      grip.className = 'tree-drag-handle';
      grip.title = 'Drag up/down to reorder z-order';
      grip.textContent = '⋮⋮';
      row.appendChild(grip);

      // Clickable #number badge for Way 1 (click -> enter new order -> auto re-sort)
      var idxBadge = document.createElement('span');
      idxBadge.className = 'tree-draw-idx editable';
      idxBadge.textContent = '#' + drawPos;
      idxBadge.title = 'Click to change z-order (0 = back, ' + ((totalDrawCount || 1) - 1) + ' = front)';
      idxBadge.addEventListener('mousedown', function (e) {
        e.stopPropagation();
      });
      idxBadge.addEventListener('click', function (e) {
        e.stopPropagation();
        self._openInlineDrawOrderEditor(idxBadge, sIdx, drawPos, totalDrawCount || self.engine.getDrawOrderSlots().length);
      });
      row.appendChild(idxBadge);

      // Pointer-based row dragging (never collides with file drop overlay!)
      row.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        if (e.target.closest('.tree-eye-btn, .tree-draw-idx, .tree-draw-idx-input')) return;
        self._drawOrderDrag = {
          slotIndex: sIdx,
          slotName: slot.data.name,
          oldDrawPos: drawPos,
          startY: e.clientY,
          sourceRow: row,
          hoverRow: null,
          ghostEl: null,
          targetInsertPos: drawPos,
          active: false
        };
      });
    } else {
      var spacer = document.createElement('span');
      spacer.className = 'tree-chevron leaf';
      row.appendChild(spacer);
    }

    var icon = document.createElement('span');
    icon.className = 'tree-icon icon-slot';
    icon.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><circle cx="8" cy="8" r="2.1" fill="currentColor" stroke="none"/></svg>';
    row.appendChild(icon);

    var label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = slot.data.name;
    label.title = slot.data.name + ' (bone: ' + (slot.bone && slot.bone.data ? slot.bone.data.name : '?') + ')';
    row.appendChild(label);

    if (hasSlotMod) {
      var sModDot = document.createElement('span');
      sModDot.className = 'tree-mod-dot';
      sModDot.title = this.engine.meshOverrides[sIdx] ? 'Mesh deformed' : 'Slot overridden';
      row.appendChild(sModDot);
    }

    var attBadge = document.createElement('span');
    attBadge.className = 'tree-att-badge' + (att ? '' : ' empty');
    attBadge.textContent = att ? att.name : '—';
    attBadge.title = att ? ('Attachment: ' + att.name) : 'No attachment';
    row.appendChild(attBadge);
    this._treeSlotAttBadges[sIdx] = attBadge;

    var eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'tree-eye-btn' + (!isVis ? ' off' : '') + (isSolo ? ' solo' : '');
    eye.title = isSolo ? 'Solo active (Alt+Click to unsolo)' : 'Toggle visibility (Alt+Click to solo)';
    eye.textContent = isSolo ? 'S' : (isVis ? '●' : '○');
    eye.addEventListener('click', function (e) {
      e.stopPropagation();
      if (e.altKey) {
        self.engine.setSoloSlot(sIdx);
      } else {
        if (self.engine.soloSlotIndex >= 0) {
          self.engine.soloSlotIndex = -1;
        }
        self.engine.setSlotHidden(sIdx, isVis);
      }
      self.renderTree();
      if (self.selected && self.selected.type === 'slot' && self.selected.index === sIdx) {
        self.renderProperties();
      }
    });
    row.appendChild(eye);

    row.addEventListener('click', function () {
      if (self._suppressNextRowClick) return;
      self.selectNode({ type: 'slot', index: sIdx, name: slot.data.name }, { scrollIntoView: false, openProperties: true, source: 'tree' });
    });
    row.addEventListener('dblclick', function (e) {
      if (e.target.closest('.tree-draw-idx, .tree-draw-idx-input')) return;
      self.engine.focusOnNode({ type: 'slot', index: sIdx, name: slot.data.name });
    });

    return row;
  };

  SpineNodeInspector.prototype._openInlineDrawOrderEditor = function (badgeEl, slotIndex, curDrawPos, totalSlots) {
    if (!badgeEl || !badgeEl.parentNode) return;
    var self = this;
    this._editingDrawIdx = true;

    var inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'tree-draw-idx-input';
    inp.min = '0';
    inp.max = String(Math.max(0, totalSlots - 1));
    inp.step = '1';
    inp.value = String(curDrawPos);
    inp.title = 'Enter new z-order (0 – ' + Math.max(0, totalSlots - 1) + ') and press Enter';

    var finished = false;
    var closeEditor = function (commit) {
      if (finished) return;
      finished = true;
      self._editingDrawIdx = false;
      var parsed = parseInt(inp.value, 10);
      if (commit && !isNaN(parsed)) {
        var clamped = Math.max(0, Math.min(Math.max(0, totalSlots - 1), parsed));
        if (clamped !== curDrawPos) {
          self._applyDrawOrderMove(slotIndex, clamped);
          return;
        }
      }
      if (inp.parentNode) {
        inp.parentNode.replaceChild(badgeEl, inp);
      }
    };

    inp.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    inp.addEventListener('click', function (e) { e.stopPropagation(); });
    inp.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        closeEditor(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeEditor(false);
      }
    });
    inp.addEventListener('blur', function () {
      closeEditor(true);
    });

    badgeEl.parentNode.replaceChild(inp, badgeEl);
    inp.focus();
    inp.select();
  };

  SpineNodeInspector.prototype._collectConstraints = function (skel) {
    var out = [];
    var pushGroup = function (list, cType, badge) {
      if (!Array.isArray(list)) return;
      for (var i = 0; i < list.length; i++) {
        out.push({
          constraintType: cType,
          badge: badge,
          index: i,
          name: (list[i].data && list[i].data.name) || (badge + '_' + i)
        });
      }
    };
    pushGroup(skel.ikConstraints, 'ik', 'IK');
    pushGroup(skel.transformConstraints, 'transform', 'TRF');
    pushGroup(skel.pathConstraints, 'path', 'PATH');
    pushGroup(skel.physicsConstraints, 'physics', 'PHY');
    return out;
  };

  // =========================================================================
  // Property Panel Rendering (Cocos / Spine Inspector Style)
  // =========================================================================

  SpineNodeInspector.prototype.renderProperties = function () {
    var body = $('nodePropertiesBody');
    if (!body) return;
    this._liveRefs = null;
    this._syncToolbarBadges();

    var skel = this.engine.skeleton;
    if (!skel || !this.selected) {
      body.innerHTML = '<div class="empty-hint">Select a bone, slot, or constraint in the Node Tree or click the canvas to inspect properties</div>';
      return;
    }

    body.innerHTML = '';

    if (this.selected.type === 'bone') {
      var bone = skel.bones[this.selected.index];
      if (bone) this._renderBoneProperties(body, bone, this.selected.index);
    } else if (this.selected.type === 'slot') {
      var slot = skel.slots[this.selected.index];
      if (slot) this._renderSlotProperties(body, slot, this.selected.index);
    } else if (this.selected.type === 'constraint') {
      this._renderConstraintProperties(body, this.selected);
    }

    this.refreshLiveValues();
  };

  SpineNodeInspector.prototype._renderBoneProperties = function (body, bone, boneIndex) {
    var self = this;
    var data = bone.data;
    var hasOverride = !!this.engine.boneOverrides[boneIndex];

    // 1. Header & Breadcrumb
    var card = document.createElement('div');
    card.className = 'prop-header-card';

    var topLine = document.createElement('div');
    topLine.className = 'prop-header-top';
    topLine.innerHTML =
      '<span class="node-type-badge badge-bone">BONE</span>' +
      '<span class="prop-node-name" title="' + escapeAttr(data.name) + '">' + escapeHtml(data.name) + '</span>' +
      '<span class="prop-node-idx">#' + boneIndex + '</span>';
    card.appendChild(topLine);

    // Breadcrumb
    var chain = getBoneBreadcrumb(bone);
    var bc = document.createElement('div');
    bc.className = 'prop-breadcrumb';
    for (var c = 0; c < chain.length; c++) {
      (function (b, isLast) {
        if (c > 0) {
          var sep = document.createElement('span');
          sep.className = 'bc-sep';
          sep.textContent = '›';
          bc.appendChild(sep);
        }
        var link = document.createElement('button');
        link.type = 'button';
        link.className = 'bc-item' + (isLast ? ' current' : '');
        link.textContent = b.data.name;
        if (!isLast) {
          link.addEventListener('click', function () {
            self.selectNode({ type: 'bone', index: b.data.index, name: b.data.name });
          });
        }
        bc.appendChild(link);
      })(chain[c], c === chain.length - 1);
    }
    card.appendChild(bc);

    // Action buttons
    var actions = document.createElement('div');
    actions.className = 'prop-header-actions';

    var btnFocus = makeMiniBtn('Focus (F)', function () {
      self.engine.focusOnNode({ type: 'bone', index: boneIndex, name: data.name });
    });
    actions.appendChild(btnFocus);

    var btnCopy = makeMiniBtn('Copy Pose JSON', function () {
      var snap = self._buildBoneSnapshot(bone);
      copyText(JSON.stringify(snap, null, 2), btnCopy);
    });
    actions.appendChild(btnCopy);

    var btnResetBone = makeMiniBtn('Reset Override', function () {
      self.engine.resetBoneOverride(boneIndex);
      self.renderTree();
      self.renderProperties();
    });
    btnResetBone.classList.add('btn-warn');
    if (!hasOverride) btnResetBone.classList.add('hidden');
    actions.appendChild(btnResetBone);

    card.appendChild(actions);
    body.appendChild(card);

    // 2. Local Transform (Editable Live Inspector)
    var secLocal = makePropSection('Local Transform', hasOverride ? 'OVERRIDDEN' : 'LIVE');
    var localBadge = secLocal.badge;
    var inputs = {};
    var deltas = {};

    var makeVec2Row = function (label, keyX, keyY, step) {
      var row = document.createElement('div');
      row.className = 'inspector-vec2-row';

      var lbl = document.createElement('span');
      lbl.className = 'inspector-lbl';
      lbl.textContent = label;
      row.appendChild(lbl);

      var pair = document.createElement('div');
      pair.className = 'vec2-pair';

      var buildAxis = function (axisText, axisClass, key) {
        var wrap = document.createElement('label');
        wrap.className = 'axis-field ' + axisClass;
        var tag = document.createElement('span');
        tag.className = 'axis-tag';
        tag.textContent = axisText;
        var inp = document.createElement('input');
        inp.type = 'number';
        inp.step = String(step);
        inp.className = 'axis-input';
        inp.addEventListener('change', function () {
          var val = parseFloat(inp.value);
          if (isFinite(val)) {
            if (self.callbacks.isAutoKeyEnabled && self.callbacks.isAutoKeyEnabled() && self.callbacks.onAutoKeyBone) {
              var lpCur = self.engine.getBoneLocalPose(bone);
              var nextPose = lpCur ? Object.assign({}, lpCur) : { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0 };
              nextPose[key] = val;
              var propType = (key === 'x' || key === 'y') ? 'translate' : ((key === 'scaleX' || key === 'scaleY') ? 'scale' : 'shear');
              self.callbacks.onAutoKeyBone(boneIndex, propType, nextPose, true);
              return;
            }
            self.engine.setBoneOverride(boneIndex, key, val);
            localBadge.textContent = 'OVERRIDDEN';
            localBadge.classList.add('badge-warn');
            btnResetBone.classList.remove('hidden');
            if (self._treeBoneModDots[boneIndex]) self._treeBoneModDots[boneIndex].classList.remove('hidden');
            self._syncToolbarBadges();
          }
        });
        wrap.appendChild(tag);
        wrap.appendChild(inp);
        inputs[key] = inp;
        return wrap;
      };

      pair.appendChild(buildAxis('X', 'axis-x', keyX));
      pair.appendChild(buildAxis('Y', 'axis-y', keyY));
      row.appendChild(pair);

      var dSpan = document.createElement('span');
      dSpan.className = 'delta-hint';
      deltas[label] = dSpan;
      row.appendChild(dSpan);

      secLocal.content.appendChild(row);
    };

    makeVec2Row('Position', 'x', 'y', 1);

    // Rotation row (number + slider)
    var rotRow = document.createElement('div');
    rotRow.className = 'inspector-rot-row';
    var rotLbl = document.createElement('span');
    rotLbl.className = 'inspector-lbl';
    rotLbl.textContent = 'Rotation';
    rotRow.appendChild(rotLbl);

    var rotCtrl = document.createElement('div');
    rotCtrl.className = 'rot-ctrl';
    var rotSlider = document.createElement('input');
    rotSlider.type = 'range';
    rotSlider.min = '-180';
    rotSlider.max = '180';
    rotSlider.step = '0.5';
    var rotWrap = document.createElement('label');
    rotWrap.className = 'axis-field axis-rot';
    var rotTag = document.createElement('span');
    rotTag.className = 'axis-tag';
    rotTag.textContent = '°';
    var rotInput = document.createElement('input');
    rotInput.type = 'number';
    rotInput.step = '0.5';
    rotInput.className = 'axis-input';

    var applyRot = function (val, pushUndo) {
      if (!isFinite(val)) return;
      if (self.callbacks.isAutoKeyEnabled && self.callbacks.isAutoKeyEnabled() && self.callbacks.onAutoKeyBone) {
        var lpCur = self.engine.getBoneLocalPose(bone);
        var nextPose = lpCur ? Object.assign({}, lpCur) : { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0 };
        nextPose.rotation = val;
        self.callbacks.onAutoKeyBone(boneIndex, 'rotate', nextPose, pushUndo !== false);
        return;
      }
      self.engine.setBoneOverride(boneIndex, 'rotation', val);
      localBadge.textContent = 'OVERRIDDEN';
      localBadge.classList.add('badge-warn');
      btnResetBone.classList.remove('hidden');
      if (self._treeBoneModDots[boneIndex]) self._treeBoneModDots[boneIndex].classList.remove('hidden');
      self._syncToolbarBadges();
    };
    var rotSliderUndoPending = true;
    rotSlider.addEventListener('mousedown', function () { rotSliderUndoPending = true; });
    rotSlider.addEventListener('input', function () {
      var v = parseFloat(rotSlider.value);
      rotInput.value = fmt(v, 2);
      applyRot(v, rotSliderUndoPending);
      rotSliderUndoPending = false;
    });
    rotInput.addEventListener('change', function () {
      var v = parseFloat(rotInput.value);
      if (isFinite(v)) {
        rotSlider.value = String(Math.max(-180, Math.min(180, ((v + 180) % 360 + 360) % 360 - 180)));
        applyRot(v, true);
      }
    });

    rotWrap.appendChild(rotTag);
    rotWrap.appendChild(rotInput);
    rotCtrl.appendChild(rotSlider);
    rotCtrl.appendChild(rotWrap);
    rotRow.appendChild(rotCtrl);

    var rotDelta = document.createElement('span');
    rotDelta.className = 'delta-hint';
    deltas['Rotation'] = rotDelta;
    rotRow.appendChild(rotDelta);
    secLocal.content.appendChild(rotRow);

    inputs.rotation = rotInput;
    inputs.rotationSlider = rotSlider;

    makeVec2Row('Scale', 'scaleX', 'scaleY', 0.05);
    makeVec2Row('Shear', 'shearX', 'shearY', 0.5);

    if (hasOverride) localBadge.classList.add('badge-warn');
    body.appendChild(secLocal.el);

    // 3. World Transform (Live Read-only)
    var secWorld = makePropSection('World Transform', 'MATRIX');
    var worldGrid = document.createElement('div');
    worldGrid.className = 'prop-kv-grid';
    var worldEls = {
      worldPos: addKvCell(worldGrid, 'World Pos', '0, 0'),
      worldRot: addKvCell(worldGrid, 'World Rot (X/Y)', '0° / 90°'),
      worldScale: addKvCell(worldGrid, 'World Scale', '1, 1'),
      worldMatrix: addKvCell(worldGrid, 'Matrix [a,b,c,d]', '1, 0, 0, 1')
    };
    secWorld.content.appendChild(worldGrid);
    body.appendChild(secWorld.el);

    // 4. Setup Pose & Bone Metadata
    var secSetup = makePropSection('Setup Pose & Config');
    var setupGrid = document.createElement('div');
    setupGrid.className = 'prop-kv-grid';
    addKvCell(setupGrid, 'Setup Pos', fmt(data.x) + ', ' + fmt(data.y));
    addKvCell(setupGrid, 'Setup Rot', fmt(data.rotation) + '°');
    addKvCell(setupGrid, 'Setup Scale', fmt(data.scaleX) + ', ' + fmt(data.scaleY));
    addKvCell(setupGrid, 'Setup Shear', fmt(data.shearX) + ', ' + fmt(data.shearY));
    addKvCell(setupGrid, 'Length', fmt(data.length, 2) + ' px');

    var inheritVal = (typeof data.inherit !== 'undefined')
      ? decodeEnumName(this.engine.spine && this.engine.spine.Inherit, data.inherit, INHERIT_NAMES)
      : decodeEnumName(this.engine.spine && this.engine.spine.TransformMode, data.transformMode, TRANSFORM_NAMES);
    addKvCell(setupGrid, (typeof data.inherit !== 'undefined') ? 'Inherit' : 'Transform Mode', inheritVal);
    addKvCell(setupGrid, 'Skin Required', data.skinRequired ? 'Yes' : 'No');
    var activeCell = addKvCell(setupGrid, 'Active', bone.active === false ? 'No' : 'Yes');

    secSetup.content.appendChild(setupGrid);
    body.appendChild(secSetup.el);

    // 5. Connected Children & Slots
    var childBones = [];
    var bones = this.engine.skeleton.bones || [];
    for (var i = 0; i < bones.length; i++) {
      if (bones[i].parent === bone) childBones.push(bones[i]);
    }
    var attachedSlots = [];
    var slots = this.engine.skeleton.slots || [];
    for (var s = 0; s < slots.length; s++) {
      if (slots[s].bone === bone) attachedSlots.push({ slot: slots[s], index: s });
    }

    if (childBones.length > 0 || attachedSlots.length > 0) {
      var secRel = makePropSection('Children & Slots', (childBones.length + attachedSlots.length) + '');
      if (attachedSlots.length > 0) {
        var subS = document.createElement('div');
        subS.className = 'rel-group';
        subS.innerHTML = '<div class="rel-title">Slots (' + attachedSlots.length + ')</div>';
        var chipsS = document.createElement('div');
        chipsS.className = 'rel-chips';
        for (var j = 0; j < attachedSlots.length; j++) {
          (function (item) {
            var ch = document.createElement('button');
            ch.type = 'button';
            ch.className = 'rel-chip chip-slot';
            var att = self.engine.getSlotAttachment(item.slot);
            ch.textContent = item.slot.data.name + (att ? ' [' + att.name + ']' : '');
            ch.addEventListener('click', function () {
              self.selectNode({ type: 'slot', index: item.index, name: item.slot.data.name });
            });
            chipsS.appendChild(ch);
          })(attachedSlots[j]);
        }
        subS.appendChild(chipsS);
        secRel.content.appendChild(subS);
      }

      if (childBones.length > 0) {
        var subB = document.createElement('div');
        subB.className = 'rel-group';
        subB.innerHTML = '<div class="rel-title">Child Bones (' + childBones.length + ')</div>';
        var chipsB = document.createElement('div');
        chipsB.className = 'rel-chips';
        for (var k = 0; k < childBones.length; k++) {
          (function (cb) {
            var ch = document.createElement('button');
            ch.type = 'button';
            ch.className = 'rel-chip chip-bone';
            ch.textContent = cb.data.name;
            ch.addEventListener('click', function () {
              self.selectNode({ type: 'bone', index: cb.data.index, name: cb.data.name });
            });
            chipsB.appendChild(ch);
          })(childBones[k]);
        }
        subB.appendChild(chipsB);
        secRel.content.appendChild(subB);
      }

      body.appendChild(secRel.el);
    }

    this._liveRefs = {
      type: 'bone',
      bone: bone,
      boneIndex: boneIndex,
      inputs: inputs,
      deltas: deltas,
      worldEls: worldEls,
      activeCell: activeCell,
      localBadge: localBadge,
      btnResetBone: btnResetBone
    };
  };

  SpineNodeInspector.prototype._renderSlotProperties = function (body, slot, slotIndex) {
    var self = this;
    var data = slot.data;
    var att = this.engine.getSlotAttachment(slot);
    var attType = getAttachmentType(this.engine.spine, att);
    var isVis = this.engine.isSlotVisible(slotIndex);
    var isSolo = this.engine.soloSlotIndex === slotIndex;
    var hasOverride = !!this.engine.slotOverrides[slotIndex];
    var drawOrderList = this.engine.getDrawOrderSlots();
    var drawPos = drawOrderList.indexOf(slot);
    if (drawPos < 0) drawPos = slotIndex;

    // 1. Header Card
    var card = document.createElement('div');
    card.className = 'prop-header-card';

    var topLine = document.createElement('div');
    topLine.className = 'prop-header-top';
    topLine.innerHTML =
      '<span class="node-type-badge badge-slot">SLOT</span>' +
      '<span class="prop-node-name" title="' + escapeAttr(data.name) + '">' + escapeHtml(data.name) + '</span>';
    var drawIdxSpan = document.createElement('span');
    drawIdxSpan.className = 'prop-node-idx';
    drawIdxSpan.textContent = 'Draw #' + drawPos;
    topLine.appendChild(drawIdxSpan);
    card.appendChild(topLine);

    if (slot.bone && slot.bone.data) {
      var parentRow = document.createElement('div');
      parentRow.className = 'prop-parent-line';
      parentRow.innerHTML = '<span class="muted">Bone:</span>';
      var bLink = document.createElement('button');
      bLink.type = 'button';
      bLink.className = 'rel-chip chip-bone';
      bLink.textContent = slot.bone.data.name;
      bLink.addEventListener('click', function () {
        self.selectNode({ type: 'bone', index: slot.bone.data.index, name: slot.bone.data.name });
      });
      parentRow.appendChild(bLink);
      card.appendChild(parentRow);
    }

    var actions = document.createElement('div');
    actions.className = 'prop-header-actions';

    actions.appendChild(makeMiniBtn(isVis ? 'Hide' : 'Show', function () {
      if (self.engine.soloSlotIndex >= 0) self.engine.soloSlotIndex = -1;
      self.engine.setSlotHidden(slotIndex, isVis);
      self.renderTree();
      self.renderProperties();
    }));

    var btnSolo = makeMiniBtn(isSolo ? 'Unsolo' : 'Solo', function () {
      self.engine.setSoloSlot(slotIndex);
      self.renderTree();
      self.renderProperties();
    });
    if (isSolo) btnSolo.classList.add('btn-accent-soft');
    actions.appendChild(btnSolo);

    actions.appendChild(makeMiniBtn('Focus (F)', function () {
      self.engine.focusOnNode({ type: 'slot', index: slotIndex, name: data.name });
    }));

    if (hasOverride) {
      var btnResetSlot = makeMiniBtn('Reset Override', function () {
        self.engine.resetSlotOverride(slotIndex);
        self.renderTree();
        self.renderProperties();
      });
      btnResetSlot.classList.add('btn-warn');
      actions.appendChild(btnResetSlot);
    }

    card.appendChild(actions);
    body.appendChild(card);

    // 2. Attachment Switcher & Atlas Jump
    var secAtt = makePropSection('Attachment', attType.toUpperCase());
    var avail = this.engine.getSlotAvailableAttachments(slotIndex);
    var attSelectRow = document.createElement('div');
    attSelectRow.className = 'inspector-select-row';
    var selEl = document.createElement('select');
    selEl.className = 'inspector-select';

    var optAnim = document.createElement('option');
    optAnim.value = '__ANIM__';
    optAnim.textContent = '(Animation / Skin Default)';
    selEl.appendChild(optAnim);

    var optNone = document.createElement('option');
    optNone.value = '';
    optNone.textContent = '(None / Empty)';
    selEl.appendChild(optNone);

    for (var a = 0; a < avail.length; a++) {
      var opt = document.createElement('option');
      opt.value = avail[a].name;
      opt.textContent = avail[a].name + (avail[a].skin !== 'default' ? (' [' + avail[a].skin + ']') : '');
      selEl.appendChild(opt);
    }

    var curSlotOv = this.engine.slotOverrides[slotIndex];
    if (curSlotOv && Object.prototype.hasOwnProperty.call(curSlotOv, 'attachmentName')) {
      selEl.value = curSlotOv.attachmentName || '';
    } else {
      selEl.value = '__ANIM__';
    }

    selEl.addEventListener('change', function () {
      var val = selEl.value;
      if (self.callbacks.isAutoKeyEnabled && self.callbacks.isAutoKeyEnabled() && self.callbacks.onAutoKeySlot && val !== '__ANIM__') {
        self.callbacks.onAutoKeySlot(slotIndex, 'attachment', val || null, true);
        self.renderTree();
        self.renderProperties();
        return;
      }
      if (val === '__ANIM__') {
        if (self.engine.slotOverrides[slotIndex]) {
          delete self.engine.slotOverrides[slotIndex].attachmentName;
          if (Object.keys(self.engine.slotOverrides[slotIndex]).length === 0) {
            delete self.engine.slotOverrides[slotIndex];
          }
        }
        self.engine._reapplyCurrentPose();
      } else {
        self.engine.setSlotOverride(slotIndex, { attachmentName: val || null });
      }
      self.renderTree();
      self.renderProperties();
    });

    attSelectRow.appendChild(selEl);
    secAtt.content.appendChild(attSelectRow);

    var activeAttReadout = document.createElement('div');
    activeAttReadout.className = 'prop-kv-grid';
    var attNameCell = addKvCell(activeAttReadout, 'Active Name', att ? att.name : 'None');
    var attPathCell = addKvCell(activeAttReadout, 'Region / Path', (att && (att.path || (att.region && att.region.name))) || '—');
    secAtt.content.appendChild(activeAttReadout);

    if (att && att.region && att.region.name && this.callbacks.onJumpToAtlasRegion) {
      var jumpBtn = makeMiniBtn('Inspect "' + att.region.name + '" in Atlas →', function () {
        self.callbacks.onJumpToAtlasRegion(att.region.name, slot.data.name);
      });
      jumpBtn.classList.add('btn-full', 'btn-accent-soft');
      secAtt.content.appendChild(jumpBtn);
    }
    body.appendChild(secAtt.el);

    // 3. Color & Blending
    var secColor = makePropSection('Color & Blending');
    var sp = this.engine.getSlotActivePose(slot);
    var col = (sp && sp.color) ? sp.color : { r: 1, g: 1, b: 1, a: 1 };

    var colorRow = document.createElement('div');
    colorRow.className = 'inspector-color-row';
    var colorPicker = document.createElement('input');
    colorPicker.type = 'color';
    colorPicker.className = 'inspector-color-picker';
    colorPicker.value = colorToHex(col);

    var hexSpan = document.createElement('span');
    hexSpan.className = 'mono-code';
    hexSpan.textContent = colorToHex(col);

    var alphaSlider = document.createElement('input');
    alphaSlider.type = 'range';
    alphaSlider.min = '0';
    alphaSlider.max = '1';
    alphaSlider.step = '0.01';
    alphaSlider.value = String(clamp01(col.a));

    var alphaLabel = document.createElement('span');
    alphaLabel.className = 'mono-code alpha-val';
    alphaLabel.textContent = Math.round(clamp01(col.a) * 100) + '%';

    var colorUndoPending = true;
    var applyColorOverride = function () {
      var rgba = hexToRgba01(colorPicker.value, parseFloat(alphaSlider.value));
      hexSpan.textContent = colorPicker.value.toUpperCase();
      alphaLabel.textContent = Math.round(rgba.a * 100) + '%';
      if (self.callbacks.isAutoKeyEnabled && self.callbacks.isAutoKeyEnabled() && self.callbacks.onAutoKeySlot) {
        self.callbacks.onAutoKeySlot(slotIndex, 'color', rgba, colorUndoPending);
        colorUndoPending = false;
        return;
      }
      self.engine.setSlotOverride(slotIndex, { color: rgba });
      self._syncToolbarBadges();
    };
    colorPicker.addEventListener('mousedown', function () { colorUndoPending = true; });
    alphaSlider.addEventListener('mousedown', function () { colorUndoPending = true; });
    colorPicker.addEventListener('input', applyColorOverride);
    alphaSlider.addEventListener('input', applyColorOverride);

    colorRow.appendChild(colorPicker);
    colorRow.appendChild(hexSpan);
    colorRow.appendChild(alphaSlider);
    colorRow.appendChild(alphaLabel);
    secColor.content.appendChild(colorRow);

    var blendGrid = document.createElement('div');
    blendGrid.className = 'prop-kv-grid';
    var blendModeName = decodeEnumName(this.engine.spine && this.engine.spine.BlendMode, data.blendMode, BLEND_NAMES);
    addKvCell(blendGrid, 'Blend Mode', blendModeName);
    var rgbaCell = addKvCell(blendGrid, 'RGBA (0–1)', fmt(col.r) + ', ' + fmt(col.g) + ', ' + fmt(col.b) + ', ' + fmt(col.a));
    if (sp && sp.darkColor) {
      addKvCell(blendGrid, 'Dark Tint', colorToHex(sp.darkColor));
    }
    addKvCell(blendGrid, 'Setup Attach', data.attachmentName || '—');
    secColor.content.appendChild(blendGrid);
    body.appendChild(secColor.el);

    // 4. Attachment Geometry / Interactive Mesh Editor
    var meshUiRefs = null;
    if (att) {
      var isMesh = (attType === 'Mesh' || attType === 'LinkedMesh');
      var hasMeshOv = !!(this.engine.meshOverrides[slotIndex] || this.engine.meshConvertedAttachments[slotIndex]);
      var secGeom = makePropSection(isMesh ? 'Mesh Editor & Geometry' : (attType + ' Geometry'), isMesh && hasMeshOv ? 'MODIFIED' : '');
      if (isMesh && hasMeshOv && secGeom.badge) secGeom.badge.classList.add('badge-warn');

      // Interactive Mesh Editing Controls
      if (isMesh) {
        var meshBox = document.createElement('div');
        meshBox.className = 'mesh-editor-box';

        var isMeshToolActive = (this.callbacks.getTransformTool && this.callbacks.getTransformTool() === 'mesh');
        var toolRow = document.createElement('div');
        toolRow.className = 'mesh-tool-row';

        var btnEditMesh = makeMiniBtn(isMeshToolActive ? 'Editing Mesh (V)' : 'Edit Mesh (V)', function () {
          if (self.callbacks.onRequestTransformTool) {
            var cur = self.callbacks.getTransformTool ? self.callbacks.getTransformTool() : 'select';
            self.callbacks.onRequestTransformTool(cur === 'mesh' ? 'select' : 'mesh');
          }
        });
        btnEditMesh.classList.add(isMeshToolActive ? 'btn-primary' : 'btn-accent-soft');
        toolRow.appendChild(btnEditMesh);

        var btnKeyMesh = makeMiniBtn('Key Deform', function () {
          if (self.callbacks.onKeyDeformNow) self.callbacks.onKeyDeformNow(slotIndex);
        });
        btnKeyMesh.title = 'Insert or update Deform keyframe in Dope Sheet at current frame';
        toolRow.appendChild(btnKeyMesh);

        var btnResetMesh = makeMiniBtn('Reset Mesh', function () {
          if (self.callbacks.onPushUndo && self.engine.meshOverrides[slotIndex]) {
            self.callbacks.onPushUndo({
              type: 'mesh',
              slotIndex: slotIndex,
              prevOverride: Object.assign({}, self.engine.meshOverrides[slotIndex], { delta: (self.engine.meshOverrides[slotIndex].delta || []).slice() })
            });
          }
          self.engine.resetMeshOverride(slotIndex);
          self.renderTree();
          self.renderProperties();
        });
        btnResetMesh.classList.add('btn-warn');
        if (!hasMeshOv) btnResetMesh.classList.add('hidden');
        toolRow.appendChild(btnResetMesh);
        meshBox.appendChild(toolRow);

        // Soft Brush Radius Slider
        var brushRow = document.createElement('div');
        brushRow.className = 'mesh-brush-row';
        var brushLbl = document.createElement('span');
        brushLbl.className = 'inspector-lbl';
        brushLbl.textContent = 'Soft Brush';
        var brushSlider = document.createElement('input');
        brushSlider.type = 'range';
        brushSlider.min = '0';
        brushSlider.max = '120';
        brushSlider.step = '2';
        brushSlider.value = String(Math.round(this.engine.meshBrushRadius || 0));
        var brushVal = document.createElement('span');
        brushVal.className = 'mono-code alpha-val';
        brushVal.textContent = (this.engine.meshBrushRadius > 0) ? (Math.round(this.engine.meshBrushRadius) + 'px') : 'Off';
        brushSlider.addEventListener('input', function () {
          var r = parseFloat(brushSlider.value) || 0;
          self.engine.meshBrushRadius = r;
          brushVal.textContent = r > 0 ? (Math.round(r) + 'px') : 'Off';
        });
        brushRow.appendChild(brushLbl);
        brushRow.appendChild(brushSlider);
        brushRow.appendChild(brushVal);
        meshBox.appendChild(brushRow);

        // Vertex Selection Quick Buttons
        var totalV = (att.worldVerticesLength || 0) >> 1;
        var hullV = (att.hullLength || 0) >> 1;
        var selRow = document.createElement('div');
        selRow.className = 'mesh-sel-row';
        var selCountSpan = document.createElement('span');
        selCountSpan.className = 'mono-code muted';
        selRow.appendChild(selCountSpan);

        var applySel = function (indices) {
          self.engine.setMeshSelection(slotIndex, indices);
          if (self.callbacks.onRequestTransformTool && self.callbacks.getTransformTool && self.callbacks.getTransformTool() !== 'mesh') {
            self.callbacks.onRequestTransformTool('mesh');
          }
          self.refreshMeshSelectionUI();
          if (self.callbacks.onMeshSelectionChange) self.callbacks.onMeshSelectionChange();
        };
        selRow.appendChild(makeMiniBtn('All', function () {
          var arr = []; for (var k = 0; k < totalV; k++) arr.push(k);
          applySel(arr);
        }));
        selRow.appendChild(makeMiniBtn('Hull', function () {
          var arr = []; for (var k = 0; k < hullV; k++) arr.push(k);
          applySel(arr);
        }));
        if (totalV > hullV) {
          selRow.appendChild(makeMiniBtn('Inner', function () {
            var arr = []; for (var k = hullV; k < totalV; k++) arr.push(k);
            applySel(arr);
          }));
        }
        selRow.appendChild(makeMiniBtn('None', function () { applySel([]); }));
        meshBox.appendChild(selRow);

        // Single Selected Vertex World X / Y Direct Editor
        var vertPosWrap = document.createElement('div');
        vertPosWrap.className = 'inspector-vec2-row hidden';
        var vertPosLbl = document.createElement('span');
        vertPosLbl.className = 'inspector-lbl';
        vertPosLbl.textContent = 'Vertex #0 World';
        vertPosWrap.appendChild(vertPosLbl);
        var vertPair = document.createElement('div');
        vertPair.className = 'vec2-pair';

        var makeVertAxis = function (axisText, axisCls) {
          var w = document.createElement('label');
          w.className = 'axis-field ' + axisCls;
          var t = document.createElement('span');
          t.className = 'axis-tag';
          t.textContent = axisText;
          var inp = document.createElement('input');
          inp.type = 'number';
          inp.step = '0.5';
          inp.className = 'axis-input';
          w.appendChild(t);
          w.appendChild(inp);
          return { wrap: w, input: inp };
        };
        var vxField = makeVertAxis('X', 'axis-x');
        var vyField = makeVertAxis('Y', 'axis-y');
        var commitSingleVertexPos = function () {
          var selIds = self.engine.getSelectedMeshVertexIndices(slotIndex);
          if (selIds.length !== 1) return;
          var nx = parseFloat(vxField.input.value);
          var ny = parseFloat(vyField.input.value);
          if (!isFinite(nx) || !isFinite(ny)) return;
          var res = self.engine.setMeshVertexWorldPosition(slotIndex, selIds[0], nx, ny);
          if (res) self._handleMeshMutationResult(res);
        };
        vxField.input.addEventListener('change', commitSingleVertexPos);
        vyField.input.addEventListener('change', commitSingleVertexPos);
        vertPair.appendChild(vxField.wrap);
        vertPair.appendChild(vyField.wrap);
        vertPosWrap.appendChild(vertPair);
        meshBox.appendChild(vertPosWrap);

        // Nudge ΔX / ΔY Row
        var nudgeRow = document.createElement('div');
        nudgeRow.className = 'mesh-nudge-row';
        var dxInp = document.createElement('input');
        dxInp.type = 'number'; dxInp.step = '1'; dxInp.value = '0'; dxInp.className = 'num-input'; dxInp.title = 'Delta X (world px)';
        var dyInp = document.createElement('input');
        dyInp.type = 'number'; dyInp.step = '1'; dyInp.value = '0'; dyInp.className = 'num-input'; dyInp.title = 'Delta Y (world px)';
        var btnNudge = makeMiniBtn('Move Δ', function () {
          var dx = parseFloat(dxInp.value) || 0;
          var dy = parseFloat(dyInp.value) || 0;
          if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
          var res = self.engine.transformMeshVertices(slotIndex, { type: 'nudge', dx: dx, dy: dy });
          if (res) self._handleMeshMutationResult(res);
        });
        nudgeRow.appendChild(dxInp);
        nudgeRow.appendChild(dyInp);
        nudgeRow.appendChild(btnNudge);
        meshBox.appendChild(nudgeRow);

        // Quick Sculpt Operations Grid
        var opsGrid = document.createElement('div');
        opsGrid.className = 'mesh-ops-grid';
        var runMeshOp = function (op) {
          var res = self.engine.transformMeshVertices(slotIndex, op);
          if (res) self._handleMeshMutationResult(res);
        };
        opsGrid.appendChild(makeMiniBtn('Scale -5%', function () { runMeshOp({ type: 'scale', sx: 0.95, sy: 0.95 }); }));
        opsGrid.appendChild(makeMiniBtn('Scale +5%', function () { runMeshOp({ type: 'scale', sx: 1.05, sy: 1.05 }); }));
        opsGrid.appendChild(makeMiniBtn('Rot -5°', function () { runMeshOp({ type: 'rotate', angleDeg: -5 }); }));
        opsGrid.appendChild(makeMiniBtn('Rot +5°', function () { runMeshOp({ type: 'rotate', angleDeg: 5 }); }));
        opsGrid.appendChild(makeMiniBtn('Smooth', function () { runMeshOp({ type: 'smooth', factor: 0.45 }); }));
        opsGrid.appendChild(makeMiniBtn('Reset Sel', function () { runMeshOp({ type: 'resetSelected' }); }));
        meshBox.appendChild(opsGrid);

        secGeom.content.appendChild(meshBox);

        meshUiRefs = {
          slotIndex: slotIndex,
          attachment: att,
          totalVerts: totalV,
          btnEditMesh: btnEditMesh,
          btnResetMesh: btnResetMesh,
          badge: secGeom.badge,
          selCountSpan: selCountSpan,
          vertPosWrap: vertPosWrap,
          vertPosLbl: vertPosLbl,
          vxInput: vxField.input,
          vyInput: vyField.input
        };
      } else if (attType === 'Region' && att.region) {
        // One-click Convert Region -> Editable Grid Mesh!
        var convRow = document.createElement('div');
        convRow.className = 'mesh-convert-row';
        var gridSel = document.createElement('select');
        gridSel.className = 'mini-select';
        gridSel.innerHTML = '<option value="2">2×2 Mesh</option><option value="3" selected>3×3 Mesh</option><option value="4">4×4 Mesh</option>';
        var btnConvert = makeMiniBtn('Convert to Editable Mesh', function () {
          var g = parseInt(gridSel.value, 10) || 3;
          var mesh = self.engine.convertRegionSlotToMesh(slotIndex, g, g);
          if (mesh) {
            if (self.callbacks.onRequestTransformTool) self.callbacks.onRequestTransformTool('mesh');
            self.renderTree();
            self.renderProperties();
          }
        });
        btnConvert.classList.add('btn-accent-soft');
        convRow.appendChild(gridSel);
        convRow.appendChild(btnConvert);
        secGeom.content.appendChild(convRow);
      }

      var gGrid = document.createElement('div');
      gGrid.className = 'prop-kv-grid';

      if (attType === 'Region') {
        addKvCell(gGrid, 'Offset X / Y', fmt(att.x) + ', ' + fmt(att.y));
        addKvCell(gGrid, 'Rotation', fmt(att.rotation) + '°');
        addKvCell(gGrid, 'Scale X / Y', fmt(att.scaleX) + ', ' + fmt(att.scaleY));
        addKvCell(gGrid, 'Size (W×H)', fmt(att.width, 1) + ' × ' + fmt(att.height, 1));
      } else if (isMesh) {
        var vCount = (att.worldVerticesLength || 0) >> 1;
        var tCount = att.triangles ? Math.floor(att.triangles.length / 3) : 0;
        var hCount = (att.hullLength || 0) >> 1;
        addKvCell(gGrid, 'Vertices / Hull', vCount + ' / ' + hCount);
        addKvCell(gGrid, 'Triangles', String(tCount));
        addKvCell(gGrid, 'Weighted', att.bones ? 'Yes (Skinned)' : 'No (Rigid)');
        addKvCell(gGrid, 'Size (W×H)', fmt(att.width, 1) + ' × ' + fmt(att.height, 1));
      } else if (att.worldVerticesLength) {
        addKvCell(gGrid, 'Vertices', String(att.worldVerticesLength >> 1));
        if (typeof att.closed === 'boolean') addKvCell(gGrid, 'Closed', att.closed ? 'Yes' : 'No');
        if (att.endSlot) addKvCell(gGrid, 'End Slot', att.endSlot.name || String(att.endSlot));
      }

      if (att.region) {
        var reg = att.region;
        var deg = typeof reg.degrees === 'number' ? reg.degrees : (reg.rotate ? 90 : 0);
        addKvCell(gGrid, 'Atlas Page', (reg.page && reg.page.name) || '—');
        addKvCell(gGrid, 'Atlas Rect', reg.x + ', ' + reg.y + ' (' + reg.width + '×' + reg.height + ')');
        addKvCell(gGrid, 'Original Size', (reg.originalWidth || reg.width) + ' × ' + (reg.originalHeight || reg.height));
        addKvCell(gGrid, 'Atlas Rotate', deg + '°');
      }

      secGeom.content.appendChild(gGrid);
      body.appendChild(secGeom.el);
    }

    // 5. Parent Bone Live Summary
    var parentBoneEls = null;
    if (slot.bone) {
      var secPB = makePropSection('Parent Bone Live', slot.bone.data.name);
      var pbGrid = document.createElement('div');
      pbGrid.className = 'prop-kv-grid';
      parentBoneEls = {
        bone: slot.bone,
        localPos: addKvCell(pbGrid, 'Local Pos', '0, 0'),
        localRot: addKvCell(pbGrid, 'Local Rot', '0°'),
        localScale: addKvCell(pbGrid, 'Local Scale', '1, 1'),
        localShear: addKvCell(pbGrid, 'Local Shear', '0, 0'),
        worldPos: addKvCell(pbGrid, 'World Pos', '0, 0'),
        worldRot: addKvCell(pbGrid, 'World Rot', '0°')
      };
      secPB.content.appendChild(pbGrid);
      body.appendChild(secPB.el);
    }

    this._liveRefs = {
      type: 'slot',
      slot: slot,
      slotIndex: slotIndex,
      drawIdxSpan: drawIdxSpan,
      lastAttName: att ? att.name : '',
      attNameCell: attNameCell,
      attPathCell: attPathCell,
      colorPicker: colorPicker,
      hexSpan: hexSpan,
      alphaSlider: alphaSlider,
      alphaLabel: alphaLabel,
      rgbaCell: rgbaCell,
      parentBoneEls: parentBoneEls,
      meshUiRefs: meshUiRefs
    };
    if (meshUiRefs) this.refreshMeshSelectionUI();
  };

  SpineNodeInspector.prototype._handleMeshMutationResult = function (res) {
    if (!res) return;
    if (this.callbacks.isAutoKeyEnabled && this.callbacks.isAutoKeyEnabled() &&
        this.callbacks.onAutoKeyDeform && this.engine.currentAnimation) {
      if (res.prevOverride) {
        this.engine.meshOverrides[res.slotIndex] = Object.assign({}, res.prevOverride, { delta: (res.prevOverride.delta || []).slice() });
      } else {
        delete this.engine.meshOverrides[res.slotIndex];
      }
      this.callbacks.onAutoKeyDeform(res.slotIndex, res.attachment, res.nextDeform, true);
    } else if (this.callbacks.onPushUndo) {
      this.callbacks.onPushUndo({
        type: 'mesh',
        slotIndex: res.slotIndex,
        prevOverride: res.prevOverride
      });
    }
    this.renderTree();
    this.refreshMeshSelectionUI();
    this._syncToolbarBadges();
  };

  SpineNodeInspector.prototype.refreshMeshToolState = function () {
    var refs = this._liveRefs;
    if (!refs || refs.type !== 'slot' || !refs.meshUiRefs) return;
    var m = refs.meshUiRefs;
    var isActive = !!(this.callbacks.getTransformTool && this.callbacks.getTransformTool() === 'mesh');
    m.btnEditMesh.textContent = isActive ? 'Editing Mesh (V)' : 'Edit Mesh (V)';
    m.btnEditMesh.classList.toggle('btn-primary', isActive);
    m.btnEditMesh.classList.toggle('btn-accent-soft', !isActive);
  };

  SpineNodeInspector.prototype.refreshMeshSelectionUI = function () {
    var refs = this._liveRefs;
    if (!refs || refs.type !== 'slot' || !refs.meshUiRefs || !this.engine || !this.engine.skeleton) return;
    var m = refs.meshUiRefs;
    var selIds = this.engine.getSelectedMeshVertexIndices(m.slotIndex);
    var hasOv = !!(this.engine.meshOverrides[m.slotIndex] || this.engine.meshConvertedAttachments[m.slotIndex]);

    if (m.selCountSpan) {
      m.selCountSpan.textContent = selIds.length + ' / ' + m.totalVerts + ' sel';
    }
    if (m.btnResetMesh) {
      m.btnResetMesh.classList.toggle('hidden', !hasOv);
    }
    if (m.badge) {
      m.badge.textContent = hasOv ? 'MODIFIED' : '';
      m.badge.classList.toggle('badge-warn', hasOv);
    }
    if (m.vertPosWrap) {
      if (selIds.length === 1) {
        var vi = selIds[0];
        var wv = this.engine.getMeshWorldVertices(refs.slot, m.attachment);
        if (wv && vi * 2 + 1 < wv.length) {
          m.vertPosWrap.classList.remove('hidden');
          m.vertPosLbl.textContent = 'Vertex #' + vi + ' (World)';
          var activeEl = document.activeElement;
          if (activeEl !== m.vxInput) m.vxInput.value = fmt(wv[vi * 2], 2);
          if (activeEl !== m.vyInput) m.vyInput.value = fmt(wv[vi * 2 + 1], 2);
        }
      } else {
        m.vertPosWrap.classList.add('hidden');
      }
    }
    this.refreshMeshToolState();
  };

  SpineNodeInspector.prototype._renderConstraintProperties = function (body, sel) {
    var self = this;
    var list = this.engine._getConstraintListByType(sel.constraintType);
    var con = list && list[sel.index];
    if (!con) return;
    var data = con.data || {};
    var pose = (this.engine.isV43 && con.appliedPose) ? con.appliedPose : con;

    var card = document.createElement('div');
    card.className = 'prop-header-card';
    card.innerHTML =
      '<div class="prop-header-top">' +
      '<span class="node-type-badge badge-constraint">' + sel.constraintType.toUpperCase() + '</span>' +
      '<span class="prop-node-name">' + escapeHtml(data.name || sel.name) + '</span>' +
      '<span class="prop-node-idx">Order #' + (data.order || 0) + '</span>' +
      '</div>';
    body.appendChild(card);

    var sec = makePropSection('Constraint Parameters', 'LIVE');
    var grid = document.createElement('div');
    grid.className = 'prop-kv-grid';
    var liveCells = {};

    if (sel.constraintType === 'ik') {
      liveCells.mix = addKvCell(grid, 'Mix', fmt(pose.mix));
      liveCells.softness = addKvCell(grid, 'Softness', fmt(pose.softness));
      liveCells.bend = addKvCell(grid, 'Bend Dir', pose.bendDirection >= 0 ? '+1 (CCW)' : '-1 (CW)');
      addKvCell(grid, 'Compress / Stretch', (pose.compress ? 'Yes' : 'No') + ' / ' + (pose.stretch ? 'Yes' : 'No'));
    } else if (sel.constraintType === 'transform') {
      var mxR = ('mixRotate' in pose) ? pose.mixRotate : pose.rotateMix;
      var mxX = ('mixX' in pose) ? pose.mixX : pose.translateMix;
      var mxS = ('mixScaleX' in pose) ? pose.mixScaleX : pose.scaleMix;
      var mxSh = ('mixShearY' in pose) ? pose.mixShearY : pose.shearMix;
      liveCells.mixRotate = addKvCell(grid, 'Rotate Mix', fmt(mxR));
      liveCells.mixTranslate = addKvCell(grid, 'Translate Mix', fmt(mxX));
      liveCells.mixScale = addKvCell(grid, 'Scale Mix', fmt(mxS));
      liveCells.mixShear = addKvCell(grid, 'Shear Mix', fmt(mxSh));
    } else if (sel.constraintType === 'path') {
      liveCells.position = addKvCell(grid, 'Position', fmt(pose.position));
      liveCells.spacing = addKvCell(grid, 'Spacing', fmt(pose.spacing));
      liveCells.mixRotate = addKvCell(grid, 'Rotate Mix', fmt(('mixRotate' in pose) ? pose.mixRotate : pose.rotateMix));
      liveCells.mixX = addKvCell(grid, 'Translate Mix', fmt(('mixX' in pose) ? pose.mixX : pose.translateMix));
    } else if (sel.constraintType === 'physics') {
      liveCells.inertia = addKvCell(grid, 'Inertia', fmt(pose.inertia));
      liveCells.strength = addKvCell(grid, 'Strength', fmt(pose.strength));
      liveCells.damping = addKvCell(grid, 'Damping', fmt(pose.damping));
      liveCells.gravity = addKvCell(grid, 'Gravity', fmt(pose.gravity));
      liveCells.wind = addKvCell(grid, 'Wind', fmt(pose.wind));
      liveCells.mix = addKvCell(grid, 'Mix', fmt(pose.mix));
    }

    sec.content.appendChild(grid);
    body.appendChild(sec.el);

    // Target & affected bones
    var secB = makePropSection('Linked Bones');
    var chips = document.createElement('div');
    chips.className = 'rel-chips';
    var addBoneChip = function (b, prefix) {
      if (!b || !b.data) return;
      var ch = document.createElement('button');
      ch.type = 'button';
      ch.className = 'rel-chip chip-bone';
      ch.textContent = (prefix ? prefix + ': ' : '') + b.data.name;
      ch.addEventListener('click', function () {
        self.selectNode({ type: 'bone', index: b.data.index, name: b.data.name });
      });
      chips.appendChild(ch);
    };
    if (con.target && con.target.data) {
      if (con.target.bone) {
        // Path target is a slot
        var st = document.createElement('button');
        st.type = 'button';
        st.className = 'rel-chip chip-slot';
        st.textContent = 'Target Slot: ' + con.target.data.name;
        st.addEventListener('click', function () {
          self.selectNode({ type: 'slot', index: con.target.data.index, name: con.target.data.name });
        });
        chips.appendChild(st);
      } else {
        addBoneChip(con.target, 'Target');
      }
    }
    if (con.bone) addBoneChip(con.bone, 'Bone');
    if (Array.isArray(con.bones)) {
      for (var i = 0; i < con.bones.length; i++) addBoneChip(con.bones[i], '');
    }
    secB.content.appendChild(chips);
    body.appendChild(secB.el);

    this._liveRefs = {
      type: 'constraint',
      constraintType: sel.constraintType,
      con: con,
      liveCells: liveCells
    };
  };

  // =========================================================================
  // Live 30fps Property & Tree Attachment Refresh
  // =========================================================================

  SpineNodeInspector.prototype.refreshLiveValues = function () {
    var skel = this.engine.skeleton;
    if (!skel) return;

    // 1. Lightweight update of slot active attachment tags in tree
    var slots = skel.slots || [];
    for (var s = 0; s < slots.length; s++) {
      var badge = this._treeSlotAttBadges[s];
      if (!badge) continue;
      var att = this.engine.getSlotAttachment(slots[s]);
      var txt = att ? att.name : '—';
      if (badge.textContent !== txt) {
        badge.textContent = txt;
        badge.classList.toggle('empty', !att);
      }
    }

    // 1b. Keep Draw Order panel synced if an animation mutates DrawOrderTimeline live
    if (this.treeMode === 'drawOrder' && !this._drawOrderDrag && !this._editingDrawIdx) {
      var liveOrder = this.engine.getDrawOrderIndices();
      var liveSig = liveOrder.slice().reverse().join(',');
      if (liveSig !== this._lastDrawOrderSig) {
        this.renderTree();
      }
    }

    var refs = this._liveRefs;
    if (!refs) return;

    var activeEl = document.activeElement;

    if (refs.type === 'bone' && refs.bone) {
      var bone = refs.bone;
      var lp = this.engine.getBoneLocalPose(bone);
      var wp = this.engine.getBoneWorldPose(bone);
      var d = this.engine.getBoneSetupPose(bone) || bone.data;
      if (!lp || !wp) return;

      var setInputIfIdle = function (inp, val, digits) {
        if (!inp || activeEl === inp) return;
        inp.value = fmt(val, digits);
      };

      setInputIfIdle(refs.inputs.x, lp.x, 2);
      setInputIfIdle(refs.inputs.y, lp.y, 2);
      setInputIfIdle(refs.inputs.rotation, lp.rotation, 2);
      if (refs.inputs.rotationSlider && activeEl !== refs.inputs.rotationSlider) {
        var normRot = ((lp.rotation + 180) % 360 + 360) % 360 - 180;
        refs.inputs.rotationSlider.value = String(normRot);
      }
      setInputIfIdle(refs.inputs.scaleX, lp.scaleX, 3);
      setInputIfIdle(refs.inputs.scaleY, lp.scaleY, 3);
      setInputIfIdle(refs.inputs.shearX, lp.shearX, 2);
      setInputIfIdle(refs.inputs.shearY, lp.shearY, 2);

      // Animated deltas relative to Setup Pose
      var dx = lp.x - d.x, dy = lp.y - d.y;
      var dr = lp.rotation - d.rotation;
      var dsx = lp.scaleX - d.scaleX, dsy = lp.scaleY - d.scaleY;
      var dshx = lp.shearX - d.shearX, dshy = lp.shearY - d.shearY;

      refs.deltas.Position.textContent = (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)
        ? ('Δ ' + signedFmt(dx, 1) + ', ' + signedFmt(dy, 1)) : '';
      refs.deltas.Rotation.textContent = Math.abs(dr) > 0.01
        ? ('Δ ' + signedFmt(dr, 1) + '°') : '';
      refs.deltas.Scale.textContent = (Math.abs(dsx) > 0.005 || Math.abs(dsy) > 0.005)
        ? ('Δ ' + signedFmt(dsx, 2) + ', ' + signedFmt(dsy, 2)) : '';
      refs.deltas.Shear.textContent = (Math.abs(dshx) > 0.01 || Math.abs(dshy) > 0.01)
        ? ('Δ ' + signedFmt(dshx, 1) + ', ' + signedFmt(dshy, 1)) : '';

      // World transform
      var wRotX = Math.atan2(wp.c, wp.a) * RAD_DEG;
      var wRotY = Math.atan2(wp.d, wp.b) * RAD_DEG;
      var wScaleX = Math.sqrt(wp.a * wp.a + wp.c * wp.c);
      var wScaleY = Math.sqrt(wp.b * wp.b + wp.d * wp.d);

      refs.worldEls.worldPos.textContent = fmt(wp.worldX, 2) + ', ' + fmt(wp.worldY, 2);
      refs.worldEls.worldRot.textContent = fmt(wRotX, 1) + '° / ' + fmt(wRotY, 1) + '°';
      refs.worldEls.worldScale.textContent = fmt(wScaleX, 3) + ', ' + fmt(wScaleY, 3);
      refs.worldEls.worldMatrix.textContent = fmt(wp.a, 2) + ', ' + fmt(wp.b, 2) + ', ' + fmt(wp.c, 2) + ', ' + fmt(wp.d, 2);
      if (refs.activeCell) {
        refs.activeCell.textContent = bone.active === false ? 'No' : 'Yes';
      }
      var hasOv = !!this.engine.boneOverrides[refs.boneIndex];
      if (refs.localBadge) {
        refs.localBadge.textContent = hasOv ? 'OVERRIDDEN' : 'LIVE';
        refs.localBadge.classList.toggle('badge-warn', hasOv);
      }
      if (refs.btnResetBone) {
        refs.btnResetBone.classList.toggle('hidden', !hasOv);
      }
      if (this._treeBoneModDots[refs.boneIndex]) {
        this._treeBoneModDots[refs.boneIndex].classList.toggle('hidden', !hasOv);
      }
      this._syncToolbarBadges();
    } else if (refs.type === 'slot' && refs.slot) {
      var slot = refs.slot;
      var curAtt = this.engine.getSlotAttachment(slot);
      var curName = curAtt ? curAtt.name : '';
      if (curName !== refs.lastAttName) {
        // Attachment changed during animation — re-render slot inspector cleanly
        this.renderProperties();
        return;
      }
      var sp = this.engine.getSlotActivePose(slot);
      var col = (sp && sp.color) ? sp.color : { r: 1, g: 1, b: 1, a: 1 };
      var hex = colorToHex(col);
      if (refs.colorPicker && activeEl !== refs.colorPicker) refs.colorPicker.value = hex;
      if (refs.hexSpan) refs.hexSpan.textContent = hex;
      if (refs.alphaSlider && activeEl !== refs.alphaSlider) refs.alphaSlider.value = String(clamp01(col.a));
      if (refs.alphaLabel) refs.alphaLabel.textContent = Math.round(clamp01(col.a) * 100) + '%';
      if (refs.rgbaCell) refs.rgbaCell.textContent = fmt(col.r) + ', ' + fmt(col.g) + ', ' + fmt(col.b) + ', ' + fmt(col.a);

      if (refs.drawIdxSpan) {
        var curDrawPos = this.engine.getDrawOrderSlots().indexOf(slot);
        if (curDrawPos >= 0) refs.drawIdxSpan.textContent = 'Draw #' + curDrawPos;
      }
      if (refs.meshUiRefs) {
        this.refreshMeshSelectionUI();
      }

      if (refs.parentBoneEls && refs.parentBoneEls.bone) {
        var pb = refs.parentBoneEls.bone;
        var pLp = this.engine.getBoneLocalPose(pb);
        var pWp = this.engine.getBoneWorldPose(pb);
        if (pLp && pWp) {
          refs.parentBoneEls.localPos.textContent = fmt(pLp.x, 1) + ', ' + fmt(pLp.y, 1);
          refs.parentBoneEls.localRot.textContent = fmt(pLp.rotation, 1) + '°';
          refs.parentBoneEls.localScale.textContent = fmt(pLp.scaleX, 2) + ', ' + fmt(pLp.scaleY, 2);
          refs.parentBoneEls.localShear.textContent = fmt(pLp.shearX, 1) + ', ' + fmt(pLp.shearY, 1);
          refs.parentBoneEls.worldPos.textContent = fmt(pWp.worldX, 1) + ', ' + fmt(pWp.worldY, 1);
          refs.parentBoneEls.worldRot.textContent = fmt(Math.atan2(pWp.c, pWp.a) * RAD_DEG, 1) + '°';
        }
      }
    } else if (refs.type === 'constraint' && refs.con) {
      var pose = (this.engine.isV43 && refs.con.appliedPose) ? refs.con.appliedPose : refs.con;
      var lc = refs.liveCells;
      if (lc.mix) lc.mix.textContent = fmt(pose.mix);
      if (lc.softness) lc.softness.textContent = fmt(pose.softness);
      if (lc.bend) lc.bend.textContent = pose.bendDirection >= 0 ? '+1 (CCW)' : '-1 (CW)';
      if (lc.position) lc.position.textContent = fmt(pose.position);
      if (lc.spacing) lc.spacing.textContent = fmt(pose.spacing);
      if (lc.inertia) lc.inertia.textContent = fmt(pose.inertia);
      if (lc.strength) lc.strength.textContent = fmt(pose.strength);
      if (lc.damping) lc.damping.textContent = fmt(pose.damping);
      if (lc.gravity) lc.gravity.textContent = fmt(pose.gravity);
      if (lc.wind) lc.wind.textContent = fmt(pose.wind);
    }
  };

  SpineNodeInspector.prototype._buildBoneSnapshot = function (bone) {
    var lp = this.engine.getBoneLocalPose(bone) || bone;
    var wp = this.engine.getBoneWorldPose(bone) || bone;
    return {
      name: bone.data.name,
      parent: bone.parent ? bone.parent.data.name : null,
      animation: this.engine.currentAnimation || null,
      time: Number((this.engine.currentTime || 0).toFixed(3)),
      local: {
        x: Number(lp.x.toFixed(3)),
        y: Number(lp.y.toFixed(3)),
        rotation: Number(lp.rotation.toFixed(3)),
        scaleX: Number(lp.scaleX.toFixed(4)),
        scaleY: Number(lp.scaleY.toFixed(4)),
        shearX: Number(lp.shearX.toFixed(3)),
        shearY: Number(lp.shearY.toFixed(3))
      },
      world: {
        x: Number(wp.worldX.toFixed(3)),
        y: Number(wp.worldY.toFixed(3)),
        rotationX: Number((Math.atan2(wp.c, wp.a) * RAD_DEG).toFixed(3)),
        rotationY: Number((Math.atan2(wp.d, wp.b) * RAD_DEG).toFixed(3)),
        scaleX: Number(Math.sqrt(wp.a * wp.a + wp.c * wp.c).toFixed(4)),
        scaleY: Number(Math.sqrt(wp.b * wp.b + wp.d * wp.d).toFixed(4))
      },
      setup: {
        x: bone.data.x,
        y: bone.data.y,
        rotation: bone.data.rotation,
        scaleX: bone.data.scaleX,
        scaleY: bone.data.scaleY,
        shearX: bone.data.shearX,
        shearY: bone.data.shearY,
        length: bone.data.length
      }
    };
  };

  // =========================================================================
  // DOM Helpers
  // =========================================================================

  function signedFmt(v, d) {
    var s = fmt(v, d);
    return (v > 0 ? '+' : '') + s;
  }

  function makePropSection(title, badgeText) {
    var el = document.createElement('div');
    el.className = 'prop-section';
    var hdr = document.createElement('div');
    hdr.className = 'prop-section-header';
    var t = document.createElement('span');
    t.textContent = title;
    hdr.appendChild(t);
    var badge = null;
    if (badgeText) {
      badge = document.createElement('span');
      badge.className = 'prop-mini-badge';
      badge.textContent = badgeText;
      hdr.appendChild(badge);
    }
    var content = document.createElement('div');
    content.className = 'prop-section-body';
    el.appendChild(hdr);
    el.appendChild(content);
    return { el: el, content: content, badge: badge };
  }

  function addKvCell(grid, label, value) {
    var cell = document.createElement('div');
    cell.className = 'meta-cell';
    var lbl = document.createElement('div');
    lbl.className = 'meta-label';
    lbl.textContent = label;
    var val = document.createElement('div');
    val.className = 'meta-value';
    val.textContent = value;
    cell.appendChild(lbl);
    cell.appendChild(val);
    grid.appendChild(cell);
    return val;
  }

  function makeMiniBtn(text, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-xs';
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function copyText(str, btn) {
    var orig = btn.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(str).then(function () {
        btn.textContent = 'Copied!';
        setTimeout(function () { btn.textContent = orig; }, 1100);
      }).catch(function () {});
    }
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/"/g, '&quot;');
  }

  global.SpineNodeInspector = SpineNodeInspector;
})(window);

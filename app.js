/**
 * Spine Preview App Controller
 * Connects Drag & Drop / File Picker / Optional Workspace Browser to SpinePreviewEngine.
 */
(function (global) {
  'use strict';

  var Loader = global.SpineFileLoader;
  var EngineClass = global.SpinePreviewEngine;
  var InspectorClass = global.SpineNodeInspector;
  var DopeSheetClass = global.SpineDopeSheet;
  var AtlasViewerClass = global.SpineAtlasViewer;
  var DualViewerClass = global.SpineDualViewer;
  var ExporterClass = global.SpineExporter;
  var LiveBridgeClass = global.SpineLiveBridge;

  // DOM helpers
  function $(id) { return document.getElementById(id); }
  function isAnimView(mode) { return mode === 'animation' || mode === 'dual'; }

  var state = {
    engine: null,
    inspector: null,
    dopeSheet: null,
    atlasViewer: null,
    dualViewer: null,
    exporter: null,
    liveBridge: null,
    viewMode: 'animation', // 'animation' | 'dual' | 'atlas' | 'bake'
    transformTool: 'select', // 'select' | 'translate' | 'rotate' | 'scale' | 'shear' | 'mesh'
    treeVisible: true,
    stagedEntries: [],
    bundles: [],
    activeBundle: null,
    activeMeta: null,
    animations: [],
    skins: [],
    selectedSkins: [],
    supportsMultiSkin: false,
    runtimeOverride: 'auto',
    workspaceItems: [],
    undoStack: [],
    isScrubbing: false,
    isPanning: false,
    isLeftDown: false,
    leftMoved: false,
    gizmoDragging: false,
    meshDragging: false,
    meshMarqueeActive: false,
    pendingGizmoPart: null,
    downPointerX: 0,
    downPointerY: 0,
    lastPointerX: 0,
    lastPointerY: 0,
    dragDepth: 0,
    eventToastTimer: 0
  };

  function init() {
    var canvas = $('glCanvas');
    try {
      state.engine = new EngineClass(canvas, {
        onTimeUpdate: onEngineTimeUpdate,
        onCameraChange: onEngineCameraChange,
        onSpineEvent: onEngineSpineEvent,
        onInspectorTick: function () {
          if (state.inspector) state.inspector.refreshLiveValues();
          if (state.dopeSheet) state.dopeSheet.onTimeTick();
        },
        onAnimationMutated: function (animName, newDuration) {
          for (var ai = 0; ai < state.animations.length; ai++) {
            if (state.animations[ai].name === animName) {
              state.animations[ai].duration = newDuration;
            }
          }
          if (state.engine && state.engine.currentAnimation === animName) {
            var slider = $('timelineSlider');
            if (slider) slider.max = String(newDuration > 0 ? newDuration : 1);
            updateTimeLabel(state.engine.currentTime, newDuration);
          }
          renderAnimationList();
        },
        onChangesUpdate: function () {
          if (state.exporter) state.exporter.updateTopbarBadge();
          if (state.dualViewer) state.dualViewer.refreshUi();
          if (state.liveBridge) state.liveBridge.notifyChangesUpdated();
        },
        onError: function (err) {
          showError('Render error: ' + (err && err.message ? err.message : String(err)));
        }
      });
    } catch (err) {
      showError(err.message || 'Failed to initialize WebGL.');
      return;
    }

    if (InspectorClass) {
      state.inspector = new InspectorClass(state.engine, {
        onSelectNode: function (sel, opts) {
          updateGizmoTargetLabel();
          if (state.dopeSheet) state.dopeSheet.onNodeSelected(sel, opts);
          if (sel && opts && opts.openProperties) {
            switchTab('properties');
          }
          if (sel && sel.type === 'slot' && state.viewMode === 'atlas' && state.atlasViewer && state.engine.skeleton) {
            var sl = state.engine.skeleton.slots[sel.index];
            var att = sl ? state.engine.getSlotAttachment(sl) : null;
            if (att && att.region && att.region.name) {
              state.atlasViewer.focusRegionByName(att.region.name);
            }
          }
        },
        onJumpToAtlasRegion: function (regionName) {
          setViewMode('atlas');
          if (state.atlasViewer) {
            state.atlasViewer.focusRegionByName(regionName);
          }
        },
        isAutoKeyEnabled: function () {
          return !!(state.dopeSheet && state.dopeSheet.autoKey);
        },
        onAutoKeyBone: function (boneIndex, propType, nextPose, pushUndo) {
          if (state.dopeSheet) {
            state.dopeSheet.recordAutoKeyBone(boneIndex, propType, nextPose, pushUndo);
          }
        },
        onAutoKeySlot: function (slotIndex, propType, value, pushUndo) {
          if (state.dopeSheet) {
            state.dopeSheet.recordAutoKeySlot(slotIndex, propType, value, pushUndo);
          }
        },
        onAutoKeyDeform: function (slotIndex, attachment, deformArray, pushUndo) {
          if (state.dopeSheet) {
            state.dopeSheet.recordAutoKeyDeform(slotIndex, attachment, deformArray, pushUndo);
          }
        },
        onAutoKeyDrawOrder: function (orderIndices, pushUndo) {
          if (state.dopeSheet) {
            state.dopeSheet.recordAutoKeyDrawOrder(orderIndices, pushUndo);
          }
        },
        onKeyDeformNow: function (slotIndex) {
          if (state.dopeSheet && state.engine && state.engine.skeleton && state.engine.skeleton.slots[slotIndex]) {
            var sl = state.engine.skeleton.slots[slotIndex];
            var att = state.engine.getSlotAttachment(sl);
            if (att && state.engine.isMeshAttachment(att)) {
              var fullDef = state.engine.getCurrentFullDeformArray(sl, att);
              delete state.engine.meshOverrides[slotIndex];
              state.dopeSheet.recordAutoKeyDeform(slotIndex, att, fullDef, true, true);
              if (state.inspector) {
                state.inspector.renderTree();
                state.inspector.renderProperties();
              }
            }
          }
        },
        onPushUndo: function (entry) {
          if (!entry) return;
          state.undoStack.push(entry);
          if (state.undoStack.length > 50) state.undoStack.shift();
        },
        onRequestTransformTool: function (tool) {
          setTransformTool(tool);
        },
        onMeshSelectionChange: function () {
          updateGizmoTargetLabel();
        },
        getTransformTool: function () {
          return state.transformTool;
        }
      });
    }

    if (DopeSheetClass) {
      state.dopeSheet = new DopeSheetClass(state.engine, {
        onToggle: function (opened) {
          if (opened && !isAnimView(state.viewMode)) {
            setViewMode('animation');
          }
        },
        onAutoKeyChange: function () {
          updateGizmoTargetLabel();
        },
        onPausePlayback: function () {
          updatePlayIcon(false);
        },
        onSelectOwner: function (category, ownerIndex, ownerName, opts) {
          if (state.inspector && (category === 'bone' || category === 'slot')) {
            var merged = Object.assign({ openProperties: false, scrollIntoView: true, source: 'dopesheet' }, opts || {});
            state.inspector.selectNode({ type: category, index: ownerIndex, name: ownerName }, merged);
          }
        },
        onClearSelection: function () {
          if (state.inspector) {
            state.inspector.selectNode(null, { openProperties: false, scrollIntoView: false, source: 'dopesheet-clear' });
          } else if (state.engine) {
            state.engine.setSelectedNode(null);
            updateGizmoTargetLabel();
          }
        },
        onOverridesCleared: function () {
          if (state.inspector) {
            state.inspector.renderTree();
            state.inspector.renderProperties();
          }
        }
      });
    }

    if (AtlasViewerClass) {
      state.atlasViewer = new AtlasViewerClass(state.engine, {
        onRequestBakeView: function () {
          setViewMode('bake');
        },
        onLocateRegionInAtlas: function (regionName) {
          setViewMode('atlas');
          state.atlasViewer.focusRegionByName(regionName);
        },
        onJumpToSlot: function (slotName) {
          setViewMode('animation');
          if (state.inspector) {
            state.inspector.selectSlotByName(slotName, { openProperties: true });
          }
        }
      });
    }

    if (ExporterClass) {
      state.exporter = new ExporterClass(state.engine, state.atlasViewer);
    }

    if (DualViewerClass) {
      state.dualViewer = new DualViewerClass(state.engine, {
        getState: function () { return state; },
        getRuntimeOverride: function () { return state.runtimeOverride; },
        onRequestHotReloadTool: function () {
          return hotReloadActiveBundle({ clearOverrides: true, reason: 'dual-use-disk' });
        },
        onRequestSaveToolToDisk: function () {
          return state.liveBridge ? state.liveBridge.saveToolToDisk() : Promise.resolve({ applied: false });
        },
        onRequestExitDual: function () {
          setViewMode('animation');
        },
        onRequestOpenDual: function (opts) {
          setViewMode('dual', opts);
        },
        onLoadBundleIntoTool: function (bundle) {
          return loadBundle(bundle, { syncedWithDisk: true });
        },
        onAfterToolReset: function () {
          if (state.inspector) {
            state.inspector.renderTree();
            state.inspector.renderProperties();
          }
          if (state.dopeSheet) state.dopeSheet.refreshFromEngine(false);
          if (state.exporter) state.exporter.updateTopbarBadge();
          if (state.liveBridge) state.liveBridge.notifyChangesUpdated();
        },
        onNotifyStateChange: function () {
          if (state.liveBridge) state.liveBridge.scheduleStatePush();
        },
        onToast: function (msg) {
          if (state.liveBridge) state.liveBridge.showLiveToast(msg);
        }
      });
    }

    if (LiveBridgeClass) {
      state.liveBridge = new LiveBridgeClass({
        state: state,
        loadWorkspaceItem: loadWorkspaceItem,
        hotReloadActiveBundle: hotReloadActiveBundle,
        setViewMode: setViewMode,
        openDualMode: function (opts) {
          setViewMode('dual', opts);
        },
        setTransformTool: setTransformTool,
        switchTab: switchTab,
        setSpeed: setSpeed,
        updatePlayIcon: updatePlayIcon,
        refreshSkinsUi: function () {
          renderSkinChips();
          if (state.inspector) {
            state.inspector.renderTree();
            state.inspector.renderProperties();
          }
        },
        refreshAnimationsUi: function () {
          renderAnimationList();
          var activeAnimObj = state.animations.find(function (a) { return a.name === state.engine.currentAnimation; });
          syncTimelineRange(activeAnimObj ? activeAnimObj.duration : (state.engine.duration || 0));
        }
      });
    }

    bindTopbarEvents();
    bindTreeDockResizer();
    bindResponsiveIconBars();
    bindDropAndFileEvents();
    bindCanvasInteraction();
    bindTransportEvents();
    bindSidebarControls();
    bindKeyboardShortcuts();
    probeWorkspaceServer();
    if (state.liveBridge) state.liveBridge.start();

    // Expose debug hook for automated QA / inspection
    global.__SPINE_PREVIEW_APP__ = {
      state: state,
      loadBundle: loadBundle,
      loadWorkspaceItem: loadWorkspaceItem,
      hotReloadActiveBundle: hotReloadActiveBundle,
      handleIncomingEntries: handleIncomingEntries,
      setViewMode: setViewMode,
      setTransformTool: setTransformTool,
      undoLastTransform: undoLastTransform,
      switchTab: switchTab,
      toggleTreeDock: toggleTreeDock,
      toggleDopeSheet: function (force) {
        if (state.dopeSheet) state.dopeSheet.toggle(force);
      }
    };
  }

  // =========================================================================
  // Topbar & Tabs
  // =========================================================================

  function bindTopbarEvents() {
    $('btnOpenFiles').addEventListener('click', function () { $('fileInput').click(); });
    $('btnOpenFolder').addEventListener('click', function () { $('folderInput').click(); });
    $('btnEmptyFiles').addEventListener('click', function () { $('fileInput').click(); });
    $('btnEmptyFolder').addEventListener('click', function () { $('folderInput').click(); });
    $('btnEmptyWorkspace').addEventListener('click', function () { switchTab('workspace'); });

    $('btnResetAll').addEventListener('click', resetAll);
    $('btnClearStaging').addEventListener('click', function () {
      state.stagedEntries = [];
      hideStaging();
    });
    $('btnDismissError').addEventListener('click', hideError);

    $('runtimeOverride').addEventListener('change', function (e) {
      state.runtimeOverride = e.target.value;
      if (state.activeBundle && state.activeBundle.ready) {
        loadBundle(state.activeBundle);
      }
    });

    $('btnScreenshot').addEventListener('click', function () {
      if (!state.activeBundle || !state.engine) return;
      try {
        var isDual = state.viewMode === 'dual' && state.dualViewer;
        var url = isDual
          ? state.dualViewer.captureCompositePngDataUrl('dual')
          : state.engine.capturePngDataUrl();
        var a = document.createElement('a');
        var anim = state.engine.currentAnimation || 'pose';
        a.download = state.activeBundle.name + '_' + anim + (isDual ? '_dual' : '') + '.png';
        a.href = url;
        a.click();
      } catch (err) {
        showError('Screenshot failed: ' + err.message);
      }
    });

    var btnExportZip = $('btnExportZip');
    if (btnExportZip) {
      btnExportZip.addEventListener('click', function () {
        if (state.exporter) state.exporter.openModal();
      });
    }

    // Topbar Mode Switcher (Animation | Atlas | Baked Parts)
    var modeBtns = document.querySelectorAll('.mode-btn');
    for (var m = 0; m < modeBtns.length; m++) {
      modeBtns[m].addEventListener('click', function () {
        setViewMode(this.getAttribute('data-mode'));
      });
    }

    var btnTree = $('btnToggleTree');
    if (btnTree) {
      btnTree.addEventListener('click', function () {
        toggleTreeDock();
      });
    }

    // Cocos-style Transform Mode Toolbar buttons
    var toolBtns = document.querySelectorAll('.tool-btn[data-tool]');
    for (var tb = 0; tb < toolBtns.length; tb++) {
      toolBtns[tb].addEventListener('click', function () {
        setTransformTool(this.getAttribute('data-tool'));
      });
    }

    // Sidebar tabs
    var tabButtons = document.querySelectorAll('.tab-btn');
    for (var i = 0; i < tabButtons.length; i++) {
      tabButtons[i].addEventListener('click', function () {
        switchTab(this.getAttribute('data-tab'));
      });
    }
  }

  function setViewMode(mode, opts) {
    if (mode !== 'animation' && mode !== 'dual' && mode !== 'atlas' && mode !== 'bake') return;
    state.viewMode = mode;

    var btns = document.querySelectorAll('.mode-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-mode') === mode);
    }

    $('viewAnimation').classList.toggle('active', isAnimView(mode));
    $('viewAtlas').classList.toggle('active', mode === 'atlas');
    $('viewBake').classList.toggle('active', mode === 'bake');

    if (state.dualViewer) {
      state.dualViewer.setActive(mode === 'dual', opts || {});
    }

    if (state.atlasViewer) {
      state.atlasViewer.setViewActive(mode === 'dual' ? 'animation' : mode);
    }

    if (mode === 'atlas' && state.atlasViewer) {
      requestAnimationFrame(function () { state.atlasViewer.fitAtlas(); });
    }
    if (state.liveBridge) {
      state.liveBridge.scheduleStatePush();
    }
  }

  function setTransformTool(tool) {
    if (tool !== 'select' && tool !== 'translate' && tool !== 'rotate' && tool !== 'scale' && tool !== 'shear' && tool !== 'mesh') return;
    state.transformTool = tool;
    if (state.engine) {
      state.engine.setTransformTool(tool);
      if (tool === 'mesh') {
        // Auto-resolve an editable mesh slot when entering Mesh tool
        var meshTarget = state.engine.getActiveMeshTarget();
        if (!meshTarget && state.engine.skeleton) {
          var firstMesh = state.engine.findFirstVisibleMeshSlot();
          if (firstMesh && state.inspector) {
            state.inspector.selectNode(firstMesh, { openProperties: true, scrollIntoView: true, source: 'tool' });
          }
        } else if (meshTarget && state.engine.selectedNode && state.engine.selectedNode.type === 'bone' && state.inspector) {
          state.inspector.selectNode({ type: 'slot', index: meshTarget.slotIndex, name: meshTarget.slot.data.name }, { openProperties: true, scrollIntoView: true, source: 'tool' });
        }
      } else if (tool !== 'select' && !state.engine.selectedNode && state.engine.skeleton && state.engine.skeleton.bones.length > 0) {
        var idx = state.inspector && state.inspector.selected && state.inspector.selected.type === 'bone'
          ? state.inspector.selected.index : 0;
        var bone = state.engine.skeleton.bones[idx] || state.engine.skeleton.bones[0];
        if (state.inspector && bone) {
          state.inspector.selectNode({ type: 'bone', index: bone.data.index, name: bone.data.name }, { openProperties: true, scrollIntoView: false, source: 'tool' });
        }
      }
    }

    var btns = document.querySelectorAll('.tool-btn[data-tool]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-tool') === tool);
    }
    updateGizmoTargetLabel();
    updateCanvasCursor(null);
    if (state.inspector) {
      state.inspector.refreshMeshToolState();
    }
  }

  function updateGizmoTargetLabel() {
    var lbl = $('gizmoTargetLabel');
    if (!lbl || !state.engine) return;
    var autoTag = (state.dopeSheet && state.dopeSheet.autoKey) ? ' ●KEY' : '';
    if (state.transformTool === 'mesh') {
      var mTarget = state.engine.getActiveMeshTarget();
      if (mTarget) {
        var selCnt = state.engine.getSelectedMeshVertexIndices(mTarget.slotIndex).length;
        lbl.textContent = 'MESH: ' + mTarget.slot.data.name + ' (' + (selCnt ? (selCnt + '/') : '') + mTarget.vertexCount + 'v)' + autoTag;
        lbl.classList.remove('muted');
        lbl.classList.add('has-target');
      } else {
        lbl.textContent = 'Pick a mesh slot' + autoTag;
        lbl.classList.add('muted');
        lbl.classList.remove('has-target');
      }
      return;
    }
    var target = state.engine.getActiveTransformBone();
    if (target && target.bone && target.bone.data) {
      lbl.textContent = 'BONE: ' + target.bone.data.name + autoTag;
      lbl.classList.remove('muted');
      lbl.classList.add('has-target');
    } else {
      lbl.textContent = autoTag ? ('Pick a bone' + autoTag) : 'Pick a bone';
      lbl.classList.add('muted');
      lbl.classList.remove('has-target');
    }
  }

  function setGizmoReadout(text) {
    var el = $('gizmoDragReadout');
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = text;
      el.classList.remove('hidden');
    }
  }

  function updateCanvasCursor(hoverPart) {
    var canvas = $('glCanvas');
    if (!canvas) return;
    canvas.classList.toggle('dragging', state.isPanning);
    canvas.classList.toggle('tool-editing', state.gizmoDragging || state.meshDragging);
    canvas.classList.toggle('tool-hover', !state.isPanning && !state.gizmoDragging && !state.meshDragging && !!hoverPart);
    canvas.classList.toggle('tool-rotate', !state.isPanning && !state.gizmoDragging && !state.meshDragging && !hoverPart && (state.transformTool === 'rotate' || state.transformTool === 'mesh'));
  }

  function undoLastTransform() {
    if (!state.undoStack.length || !state.engine) return false;
    var entry = state.undoStack.pop();
    if (entry.type === 'mesh') {
      if (entry.prevOverride) {
        state.engine.meshOverrides[entry.slotIndex] = Object.assign({}, entry.prevOverride, {
          delta: entry.prevOverride.delta ? entry.prevOverride.delta.slice() : []
        });
      } else {
        delete state.engine.meshOverrides[entry.slotIndex];
      }
    } else if (entry.type === 'drawOrder') {
      if (Array.isArray(entry.prevOverride)) {
        state.engine.drawOrderOverride = entry.prevOverride.slice();
      } else {
        state.engine.drawOrderOverride = null;
      }
    } else {
      if (entry.prevOverride) {
        state.engine.boneOverrides[entry.boneIndex] = Object.assign({}, entry.prevOverride);
      } else {
        delete state.engine.boneOverrides[entry.boneIndex];
      }
    }
    state.engine._reapplyCurrentPose();
    state.engine._notifyChanges();
    if (state.inspector) {
      state.inspector.renderTree();
      state.inspector.renderProperties();
    }
    return true;
  }

  function toggleTreeDock(forceState) {
    var next = typeof forceState === 'boolean' ? forceState : !state.treeVisible;
    state.treeVisible = next;
    var dock = $('nodeTreeDock');
    var resizer = $('treeResizer');
    var btn = $('btnToggleTree');
    if (dock) dock.classList.toggle('collapsed', !next);
    if (resizer) resizer.classList.toggle('hidden-dock', !next);
    if (btn) btn.classList.toggle('active', next);
    if (state.viewMode === 'atlas' && state.atlasViewer) {
      requestAnimationFrame(function () { state.atlasViewer.renderAtlas(); });
    } else if (state.viewMode === 'bake' && state.atlasViewer && state.atlasViewer.bakeLayout === 'sheet') {
      requestAnimationFrame(function () { state.atlasViewer._renderSheetViewport(); });
    }
  }

  function bindTreeDockResizer() {
    var resizer = $('treeResizer');
    var dock = $('nodeTreeDock');
    if (!resizer || !dock) return;
    var resizing = false;

    resizer.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      resizing = true;
      resizer.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
    });

    window.addEventListener('mousemove', function (e) {
      if (!resizing) return;
      var w = Math.max(190, Math.min(440, e.clientX));
      dock.style.width = w + 'px';
      if (state.viewMode === 'atlas' && state.atlasViewer) state.atlasViewer.renderAtlas();
    });

    window.addEventListener('mouseup', function () {
      if (!resizing) return;
      resizing = false;
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
    });

    window.addEventListener('resize', function () {
      if (state.viewMode === 'atlas' && state.atlasViewer) state.atlasViewer.renderAtlas();
      if (state.viewMode === 'bake' && state.atlasViewer && state.atlasViewer.bakeLayout === 'sheet') {
        state.atlasViewer._renderSheetViewport();
      }
      refreshAllIconCollapseBars();
    });
  }

  /**
   * Automatic Overflow-Aware Responsive Icon-Only Mode:
   * Whenever any toolbar container ([data-icon-collapse]) becomes too narrow to hold
   * its button labels on a single clean row, collapses `.btn-label` so only crisp SVG
   * icons (+ badges/tooltips) remain visible. Restores full labels automatically when
   * space grows back (with hysteresis to prevent flicker).
   */
  var _iconCollapseBars = [];

  function checkIconCollapseBar(bar) {
    if (!bar || !bar.isConnected) return;
    var availW = bar.clientWidth;
    if (availW <= 0) return;

    // For floating HUD toolbar (width fits content up to max-width), compare against parent width
    var isFloatingHud = bar.classList.contains('transform-toolbar');
    var parentMaxW = isFloatingHud && bar.parentElement
      ? Math.max(120, bar.parentElement.clientWidth - 28)
      : availW;

    var isOverflowing = function () {
      if (isFloatingHud) {
        return bar.scrollWidth > parentMaxW || bar.scrollWidth > bar.clientWidth + 2;
      }
      // Check horizontal overflow OR individual child button text clipping
      if (bar.scrollWidth > bar.clientWidth + 2) return true;
      var btns = bar.querySelectorAll('button:not(.hidden)');
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.clientWidth > 0 && b.scrollWidth > b.clientWidth + 2) return true;
      }
      return false;
    };

    var wasCompact = bar.classList.contains('icon-only');
    // Test whether full-text mode fits cleanly (only re-expand once container exceeds hysteresis threshold or fresh content)
    var needThreshold = bar._iconExpandThreshold || 0;
    var currentW = isFloatingHud ? parentMaxW : availW;

    if (!wasCompact) {
      if (isOverflowing()) {
        bar._iconExpandThreshold = currentW + 14;
        bar.classList.add('icon-only');
      }
    } else if (currentW >= needThreshold) {
      bar.classList.remove('icon-only');
      if (isOverflowing()) {
        bar._iconExpandThreshold = currentW + 14;
        bar.classList.add('icon-only');
      } else {
        bar._iconExpandThreshold = 0;
      }
    }
  }

  function refreshAllIconCollapseBars() {
    for (var i = 0; i < _iconCollapseBars.length; i++) {
      checkIconCollapseBar(_iconCollapseBars[i]);
    }
  }

  function bindResponsiveIconBars() {
    var nodes = document.querySelectorAll('[data-icon-collapse]');
    _iconCollapseBars = Array.prototype.slice.call(nodes);

    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var target = entries[i].target;
          if (target.hasAttribute('data-icon-collapse')) {
            checkIconCollapseBar(target);
          } else {
            // Parent container resized (e.g. viewportContainer for transformToolbar)
            var childBar = target.querySelector('[data-icon-collapse="transform"]');
            if (childBar) checkIconCollapseBar(childBar);
          }
        }
      });
      for (var j = 0; j < _iconCollapseBars.length; j++) {
        ro.observe(_iconCollapseBars[j]);
      }
      var vp = $('toolViewportPane') || $('viewportContainer');
      if (vp) ro.observe(vp);
    }

    global.__REFRESH_ICON_COLLAPSE__ = function (bar) {
      if (bar) {
        bar._iconExpandThreshold = 0;
        checkIconCollapseBar(bar);
      } else {
        for (var k = 0; k < _iconCollapseBars.length; k++) {
          _iconCollapseBars[k]._iconExpandThreshold = 0;
          checkIconCollapseBar(_iconCollapseBars[k]);
        }
      }
    };

    requestAnimationFrame(refreshAllIconCollapseBars);
  }

  function switchTab(tabName) {
    var btns = document.querySelectorAll('.tab-btn');
    var panels = document.querySelectorAll('.tab-panel');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-tab') === tabName);
    }
    for (var j = 0; j < panels.length; j++) {
      panels[j].classList.toggle('active', panels[j].id === 'tab-' + tabName);
    }
  }

  // =========================================================================
  // Drag & Drop + File/Folder Pickers
  // =========================================================================

  function bindDropAndFileEvents() {
    var overlay = $('globalDropOverlay');

    var isFileDrag = function (e) {
      var dt = e.dataTransfer;
      if (!dt || !dt.types) return false;
      for (var t = 0; t < dt.types.length; t++) {
        if (dt.types[t] === 'Files') return true;
      }
      return false;
    };

    window.addEventListener('dragenter', function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      state.dragDepth++;
      overlay.classList.remove('hidden');
    });

    window.addEventListener('dragover', function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('dragleave', function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) {
        overlay.classList.add('hidden');
      }
    });

    window.addEventListener('drop', function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      state.dragDepth = 0;
      overlay.classList.add('hidden');
      if (!e.dataTransfer) return;

      Loader.extractDroppedFiles(e.dataTransfer).then(function (entries) {
        if (!entries || entries.length === 0) {
          showError('No Spine files (.json, .skel, .atlas, .png) found in dropped items.');
          return;
        }
        handleIncomingEntries(entries);
      }).catch(function (err) {
        showError('Failed reading dropped items: ' + err.message);
      });
    });

    $('fileInput').addEventListener('change', function (e) {
      var entries = Loader.wrapFileList(e.target.files);
      e.target.value = '';
      if (entries.length) handleIncomingEntries(entries);
    });

    $('folderInput').addEventListener('change', function (e) {
      var entries = Loader.wrapFileList(e.target.files);
      e.target.value = '';
      if (entries.length) handleIncomingEntries(entries);
    });

    // Multi-bundle switcher HUD
    $('bundleSelect').addEventListener('change', function (e) {
      var idx = parseInt(e.target.value, 10);
      if (!isNaN(idx) && state.bundles[idx]) {
        selectBundle(state.bundles[idx]);
      }
    });
    $('btnPrevBundle').addEventListener('click', function () { stepBundle(-1); });
    $('btnNextBundle').addEventListener('click', function () { stepBundle(1); });
  }

  function mergeEntries(prev, next) {
    var byPath = {};
    var i;
    for (i = 0; i < prev.length; i++) byPath[prev[i].path] = prev[i];
    for (i = 0; i < next.length; i++) byPath[next[i].path] = next[i];
    return Object.keys(byPath).map(function (k) { return byPath[k]; });
  }

  function handleIncomingEntries(entries) {
    hideError();

    // First analyze the newly dropped batch by itself
    return Loader.analyzeFileEntries(entries).then(function (fresh) {
      var hasReadyFresh = fresh.bundles.some(function (b) { return b.ready; });

      // If the drop itself already forms at least one complete Spine bundle, use it cleanly.
      if (hasReadyFresh) {
        state.stagedEntries = entries;
        return applyAnalyzedResult(fresh);
      }

      // Otherwise merge with previously staged incomplete files (supports dropping .json, then .atlas, then .png one by one!)
      var merged = mergeEntries(state.stagedEntries, entries);
      state.stagedEntries = merged;
      return Loader.analyzeFileEntries(merged).then(function (combined) {
        return applyAnalyzedResult(combined);
      });
    }).catch(function (err) {
      showError('Failed to analyze files: ' + (err && err.message ? err.message : String(err)));
    });
  }

  function applyAnalyzedResult(analyzed) {
    state.bundles = analyzed.bundles;

    if (analyzed.bundles.length === 0) {
      var parts = [];
      if (analyzed.atlases.length) parts.push(analyzed.atlases.length + ' atlas');
      if (analyzed.images.length) parts.push(analyzed.images.length + ' texture(s)');
      if (parts.length > 0) {
        showStaging('Staged ' + parts.join(' + ') + ' — now drop the matching .json or .skel skeleton file.');
      } else {
        showError('No Spine skeleton (.json / .skel), .atlas, or texture files recognized.');
      }
      updateBundleHud();
      return;
    }

    updateBundleHud();

    // Pick first ready bundle, or show staging instructions for first incomplete bundle
    var readyBundle = null;
    for (var i = 0; i < analyzed.bundles.length; i++) {
      if (analyzed.bundles[i].ready) {
        readyBundle = analyzed.bundles[i];
        break;
      }
    }

    if (readyBundle) {
      hideStaging();
      return selectBundle(readyBundle);
    }

    var incomplete = analyzed.bundles[0];
    var missing = [];
    if (!incomplete.atlas) missing.push('.atlas / .atlas.txt');
    if (incomplete.missingPages && incomplete.missingPages.length) {
      missing.push('texture(s): ' + incomplete.missingPages.join(', '));
    }
    showStaging(
      'Staged ' + incomplete.skeletonName + ' (detected v' + incomplete.rawVersion + ') — drop missing ' + missing.join(' + ') + ' to preview.'
    );
  }

  function updateBundleHud() {
    var hud = $('bundleHud');
    var select = $('bundleSelect');
    if (!state.bundles || state.bundles.length <= 1) {
      hud.classList.add('hidden');
      return;
    }

    select.innerHTML = '';
    for (var i = 0; i < state.bundles.length; i++) {
      var b = state.bundles[i];
      var opt = document.createElement('option');
      opt.value = String(i);
      var status = b.ready ? '' : ' [incomplete]';
      opt.textContent = b.name + ' (v' + b.runtimeVersion + ')' + status;
      if (state.activeBundle && state.activeBundle.id === b.id) {
        opt.selected = true;
      }
      select.appendChild(opt);
    }
    hud.classList.remove('hidden');
  }

  function stepBundle(delta) {
    if (!state.bundles || state.bundles.length <= 1) return;
    var curIdx = 0;
    for (var i = 0; i < state.bundles.length; i++) {
      if (state.activeBundle && state.bundles[i].id === state.activeBundle.id) {
        curIdx = i;
        break;
      }
    }
    var nextIdx = (curIdx + delta + state.bundles.length) % state.bundles.length;
    $('bundleSelect').value = String(nextIdx);
    selectBundle(state.bundles[nextIdx]);
  }

  function selectBundle(bundle) {
    if (!bundle.ready) {
      var missing = [];
      if (!bundle.atlas) missing.push('.atlas');
      if (bundle.missingPages && bundle.missingPages.length) missing.push(bundle.missingPages.join(', '));
      showStaging(bundle.skeletonName + ' is missing: ' + missing.join(' + '));
      return Promise.resolve();
    }
    hideStaging();
    return loadBundle(bundle);
  }

  function loadBundle(bundle, loadOpts) {
    loadOpts = loadOpts || {};
    var preserve = loadOpts.preserveState || null;
    hideError();
    state.activeBundle = bundle;
    updateBundleHud();

    return state.engine.loadBundle(bundle, state.runtimeOverride).then(function (meta) {
      state.activeMeta = meta;
      state.animations = meta.animations || [];
      state.skins = meta.skins || [];
      state.supportsMultiSkin = !!meta.supportsMultiSkin;
      state.selectedSkins = (meta.initialSkins && meta.initialSkins.length > 0)
        ? meta.initialSkins.slice()
        : (state.skins.length > 0 ? [state.skins[0]] : []);

      // If hot-reloading after disk edit, seamlessly restore skins, animation, time, playing, and camera!
      if (preserve) {
        if (Array.isArray(preserve.skins) && preserve.skins.length > 0) {
          var keptSkins = preserve.skins.filter(function (s) { return state.skins.indexOf(s) !== -1; });
          if (keptSkins.length > 0) {
            state.selectedSkins = keptSkins;
            state.engine.setSkins(keptSkins);
          }
        }
        if (preserve.animation && state.animations.some(function (a) { return a.name === preserve.animation; })) {
          state.engine.playAnimation(preserve.animation, false);
          var dur = state.engine.duration || 0;
          var t = Math.max(0, dur > 0 ? Math.min(preserve.time || 0, dur) : 0);
          state.engine.seek(t);
        }
        if (typeof preserve.playing === 'boolean') {
          state.engine.setPlaying(preserve.playing);
        }
        if (preserve.camera) {
          state.engine.viewScale = preserve.camera.viewScale || 1;
          state.engine.panX = preserve.camera.panX || 0;
          state.engine.panY = preserve.camera.panY || 0;
          onEngineCameraChange(state.engine.viewScale, state.engine.panX, state.engine.panY);
        }
      }

      $('emptyDropZone').classList.add('hidden');
      $('transformToolbar').classList.remove('hidden');
      state.undoStack = [];
      state.engine.setTransformTool(state.transformTool);
      updateGizmoTargetLabel();
      $('btnScreenshot').disabled = false;
      $('btnResetAll').disabled = false;
      $('btnPlayPause').disabled = false;
      $('btnStepBack').disabled = false;
      $('btnStepFwd').disabled = false;
      $('timelineSlider').disabled = false;

      // Update header title & version pill
      $('activeSkeletonTitle').textContent = bundle.name;
      $('activeSkeletonTitle').classList.remove('muted');

      var badge = $('versionBadge');
      var isV4 = meta.runtimeVersion.charAt(0) === '4';
      badge.className = 'version-badge ' + (isV4 ? 'v4' : 'v3');
      var overrideTag = state.runtimeOverride !== 'auto' ? ' (manual)' : '';
      badge.textContent = 'Spine ' + meta.rawVersion + ' → RT ' + meta.runtimeBuild + overrideTag;

      // Sync PMA toggle
      $('chkPma').checked = !!meta.premultipliedAlpha;

      // Sync play/pause icon
      updatePlayIcon(!!state.engine.playing);

      // Render lists, inspector, dope sheet, node tree & atlas viewer
      renderAnimationList();
      renderSkinChips();
      renderInspector(bundle, meta);
      if (state.inspector) {
        state.inspector.onSkeletonLoaded();
        if (preserve && preserve.selectedNode) {
          if (preserve.selectedNode.type === 'bone') {
            state.inspector.selectBoneByName(preserve.selectedNode.name, { openProperties: false, scrollIntoView: false });
          } else if (preserve.selectedNode.type === 'slot') {
            state.inspector.selectSlotByName(preserve.selectedNode.name, { openProperties: false, scrollIntoView: false });
          }
        }
      }
      if (state.dopeSheet) state.dopeSheet.onSkeletonLoaded();
      if (state.atlasViewer) {
        state.atlasViewer.onSkeletonLoaded();
      }
      if (state.dualViewer) {
        state.dualViewer.onToolSkeletonLoaded(bundle, { syncedWithDisk: !!(loadOpts && loadOpts.syncedWithDisk) });
      }
      if (state.exporter) {
        state.exporter.updateTopbarBadge();
      }
      clearEventsLog();

      // Update timeline bounds for actual active animation
      var activeAnimObj = state.animations.find(function (a) { return a.name === state.engine.currentAnimation; }) || state.animations[0];
      syncTimelineRange(activeAnimObj ? activeAnimObj.duration : 0);
      if (preserve) {
        onEngineTimeUpdate(state.engine.currentTime || 0, state.engine.duration || 0);
      }

      // Highlight active item in workspace tab if open
      highlightWorkspaceActive(bundle.id);
      if (state.liveBridge) state.liveBridge.pushStateNow();
      if (typeof global.__REFRESH_ICON_COLLAPSE__ === 'function') {
        requestAnimationFrame(function () { global.__REFRESH_ICON_COLLAPSE__(); });
      }
    }).catch(function (err) {
      console.error('[SpinePreview] loadBundle error:', err);
      var hint = '';
      if (state.runtimeOverride === 'auto') {
        hint = ' — Try selecting another version in the top-right Runtime dropdown if the file header version does not match its schema.';
      }
      showError('Failed to load ' + bundle.skeletonName + ': ' + (err && err.message ? err.message : String(err)) + hint);
      if (loadOpts.rethrow) throw err;
    });
  }

  function hotReloadActiveBundle(opts) {
    var b = state.activeBundle;
    if (!b || !b._workspaceItem) {
      return Promise.resolve({ reloaded: false, reason: 'No active workspace Spine bundle' });
    }
    var preserveState = {
      animation: state.engine ? state.engine.currentAnimation : '',
      time: state.engine ? (state.engine.currentTime || 0) : 0,
      playing: state.engine ? !!state.engine.playing : true,
      skins: state.selectedSkins ? state.selectedSkins.slice() : [],
      selectedNode: state.engine && state.engine.selectedNode ? Object.assign({}, state.engine.selectedNode) : null,
      camera: state.engine ? {
        viewScale: state.engine.viewScale,
        panX: state.engine.panX,
        panY: state.engine.panY
      } : null
    };
    return Loader.fetchWorkspaceBundle(b._workspaceItem, true).then(function (freshBundle) {
      state.bundles = [freshBundle];
      return loadBundle(freshBundle, { preserveState: preserveState, rethrow: true, syncedWithDisk: true }).then(function () {
        return {
          reloaded: true,
          skeleton: freshBundle.name,
          animation: state.engine ? state.engine.currentAnimation : null,
          time: state.engine ? state.engine.currentTime : 0
        };
      });
    });
  }

  function resetAll() {
    if (state.engine) state.engine.disposeSkeleton();
    state.stagedEntries = [];
    state.bundles = [];
    state.activeBundle = null;
    state.activeMeta = null;
    state.animations = [];
    state.skins = [];
    state.selectedSkins = [];

    $('emptyDropZone').classList.remove('hidden');
    $('transformToolbar').classList.add('hidden');
    setGizmoReadout('');
    state.undoStack = [];
    $('bundleHud').classList.add('hidden');
    $('activeSkeletonTitle').textContent = 'No skeleton loaded';
    $('activeSkeletonTitle').classList.add('muted');
    $('versionBadge').classList.add('hidden');

    $('btnScreenshot').disabled = true;
    $('btnResetAll').disabled = true;
    $('btnPlayPause').disabled = true;
    $('btnStepBack').disabled = true;
    $('btnStepFwd').disabled = true;
    $('timelineSlider').disabled = true;
    $('timelineSlider').value = '0';
    $('timeReadout').textContent = '0.00s / 0.00s';

    $('animList').innerHTML = '<div class="empty-hint">Load a skeleton to list animations</div>';
    $('animCount').textContent = '0';
    $('skinList').innerHTML = '<div class="empty-hint">No skins</div>';
    $('skinCount').textContent = '0';
    $('skinModeHint').textContent = '';
    $('metaGrid').innerHTML = '<div class="empty-hint">No skeleton loaded</div>';
    $('assetFilesList').innerHTML = '<div class="empty-hint">None</div>';
    if (state.inspector) state.inspector.reset();
    if (state.dopeSheet) state.dopeSheet.reset();
    if (state.atlasViewer) state.atlasViewer.reset();
    if (state.dualViewer) state.dualViewer.reset();
    if (state.exporter) state.exporter.updateTopbarBadge();
    if (state.liveBridge) state.liveBridge.pushStateNow();
    clearEventsLog();
    hideStaging();
    hideError();
  }

  // =========================================================================
  // Canvas Pan / Zoom / Background Swatches
  // =========================================================================

  function bindCanvasInteraction() {
    var canvas = $('glCanvas');

    canvas.addEventListener('wheel', function (e) {
      if (!state.activeBundle) return;
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.12 : (1 / 1.12);
      state.engine.setViewScale(state.engine.viewScale * factor, e.clientX, e.clientY);
    }, { passive: false });

    // Prevent Windows browser auto-scroll circle on Middle Mouse click
    canvas.addEventListener('auxclick', function (e) {
      if (e.button === 1) e.preventDefault();
    });

    canvas.addEventListener('mousedown', function (e) {
      if (!state.activeBundle) return;

      // Middle Mouse Button (button === 1) -> Camera Grip / Pan
      if (e.button === 1) {
        e.preventDefault();
        state.isPanning = true;
        state.lastPointerX = e.clientX;
        state.lastPointerY = e.clientY;
        updateCanvasCursor(null);
        return;
      }

      // Left Mouse Button (button === 0) -> Pick, Live Transform Edit, or Mesh Vertex Edit
      if (e.button === 0) {
        state.isLeftDown = true;
        state.leftMoved = false;
        state.gizmoDragging = false;
        state.meshDragging = false;
        state.meshMarqueeActive = false;
        state.pendingGizmoPart = null;
        state.downPointerX = e.clientX;
        state.downPointerY = e.clientY;
        state.lastPointerX = e.clientX;
        state.lastPointerY = e.clientY;

        if (state.transformTool === 'mesh' && state.engine) {
          var hitVert = state.engine.hitTestMeshVertex(e.clientX, e.clientY);
          if (hitVert >= 0) {
            if (state.engine.playing) {
              state.engine.setPlaying(false);
              updatePlayIcon(false);
            }
            var mDrag = state.engine.beginMeshVertexDrag(e.clientX, e.clientY, hitVert, e.shiftKey || e.ctrlKey || e.metaKey);
            if (mDrag) {
              state.meshDragging = true;
              updateGizmoTargetLabel();
              updateCanvasCursor('vertex');
              if (state.inspector) state.inspector.refreshMeshSelectionUI();
            }
          }
        } else if (state.transformTool !== 'select' && state.engine) {
          var hitPart = state.engine.hitTestGizmo(e.clientX, e.clientY);
          if (hitPart) {
            // Directly grabbed a gizmo handle (X / Y / XY / Ring) -> start live transform immediately!
            if (state.engine.playing) {
              state.engine.setPlaying(false);
              updatePlayIcon(false);
            }
            var drag = state.engine.beginGizmoDrag(e.clientX, e.clientY, hitPart);
            if (drag) {
              state.gizmoDragging = true;
              updateCanvasCursor(hitPart);
            }
          } else {
            state.pendingGizmoPart = (state.transformTool === 'rotate') ? 'ring' : 'xy';
          }
        }
      }
    });

    window.addEventListener('mousemove', function (e) {
      // Middle-Mouse Camera Grip Panning
      if (state.isPanning) {
        var dx = e.clientX - state.lastPointerX;
        var dy = e.clientY - state.lastPointerY;
        state.lastPointerX = e.clientX;
        state.lastPointerY = e.clientY;
        state.engine.panBy(dx, dy);
        return;
      }

      // Left-Mouse Transform / Mesh Drag
      if (state.isLeftDown) {
        var movedDist = Math.hypot(e.clientX - state.downPointerX, e.clientY - state.downPointerY);
        if (movedDist > 4) state.leftMoved = true;

        if (state.transformTool === 'mesh' && state.engine) {
          if (state.meshDragging) {
            var mReadout = state.engine.updateMeshVertexDrag(e.clientX, e.clientY, e.shiftKey);
            setGizmoReadout(mReadout);
          } else if (state.leftMoved && !state.meshMarqueeActive && state.engine.getActiveMeshTarget()) {
            state.engine.beginMeshMarquee(state.downPointerX, state.downPointerY, e.shiftKey || e.ctrlKey || e.metaKey);
            state.meshMarqueeActive = true;
          }
          if (state.meshMarqueeActive) {
            state.engine.updateMeshMarquee(e.clientX, e.clientY);
            updateGizmoTargetLabel();
            if (state.inspector) state.inspector.refreshMeshSelectionUI();
          }
          return;
        }

        // If user dragged > 4px in a transform tool (even outside handle), begin free-mode transform on active bone!
        if (!state.gizmoDragging && state.leftMoved && state.transformTool !== 'select' && state.engine) {
          // If no bone selected yet, auto-pick under mousedown point first
          if (!state.engine.getActiveTransformBone()) {
            var autoHit = state.engine.pickNodeAt(state.downPointerX, state.downPointerY);
            if (autoHit && state.inspector) {
              state.inspector.selectNode(autoHit, { openProperties: true, scrollIntoView: true, source: 'viewport' });
            }
          }
          if (state.engine.getActiveTransformBone()) {
            if (state.engine.playing) {
              state.engine.setPlaying(false);
              updatePlayIcon(false);
            }
            var started = state.engine.beginGizmoDrag(state.downPointerX, state.downPointerY, state.pendingGizmoPart);
            if (started) {
              state.gizmoDragging = true;
              updateCanvasCursor(state.pendingGizmoPart);
            }
          }
        }

        if (state.gizmoDragging && state.engine) {
          var readout = state.engine.updateGizmoDrag(e.clientX, e.clientY, e.shiftKey);
          setGizmoReadout(readout);
        }
        return;
      }

      // Hover highlight on Mesh vertices OR Transform Gizmo handles
      if (e.target === canvas && state.activeBundle && state.engine && state.transformTool === 'mesh') {
        var hVert = state.engine.hitTestMeshVertex(e.clientX, e.clientY);
        state.engine.hoveredMeshVertex = hVert;
        updateCanvasCursor(hVert >= 0 ? 'vertex' : null);
      } else if (e.target === canvas && state.activeBundle && state.engine && state.transformTool !== 'select') {
        var hover = state.engine.hitTestGizmo(e.clientX, e.clientY);
        state.engine.hoveredGizmoPart = hover;
        updateCanvasCursor(hover);
      } else if (state.engine && (state.engine.hoveredGizmoPart || state.engine.hoveredMeshVertex >= 0)) {
        state.engine.hoveredGizmoPart = null;
        state.engine.hoveredMeshVertex = -1;
        updateCanvasCursor(null);
      }
    });

    window.addEventListener('mouseup', function (e) {
      if (state.isPanning && e.button === 1) {
        state.isPanning = false;
        updateCanvasCursor(null);
        return;
      }

      if (state.isLeftDown && e.button === 0) {
        var wasClick = !state.leftMoved && !state.gizmoDragging && !state.meshDragging && !state.meshMarqueeActive && e.target === canvas;
        state.isLeftDown = false;

        if (state.meshDragging && state.engine) {
          var finMesh = state.engine.endMeshVertexDrag();
          state.meshDragging = false;
          setGizmoReadout('');
          updateCanvasCursor(null);
          if (finMesh && finMesh.changed) {
            if (state.dopeSheet && state.dopeSheet.autoKey && state.engine.currentAnimation) {
              var nextDef = finMesh.lastDeform ? finMesh.lastDeform.slice() : null;
              if (finMesh.prevOverride) {
                state.engine.meshOverrides[finMesh.slotIndex] = Object.assign({}, finMesh.prevOverride, { delta: (finMesh.prevOverride.delta || []).slice() });
              } else {
                delete state.engine.meshOverrides[finMesh.slotIndex];
              }
              if (nextDef) {
                state.dopeSheet.recordAutoKeyDeform(finMesh.slotIndex, finMesh.attachment, nextDef, true);
              }
              if (state.inspector) {
                state.inspector.renderTree();
                state.inspector.refreshMeshSelectionUI();
              }
            } else {
              state.undoStack.push({
                type: 'mesh',
                slotIndex: finMesh.slotIndex,
                prevOverride: finMesh.prevOverride
              });
              if (state.undoStack.length > 50) state.undoStack.shift();
              if (state.inspector) {
                state.inspector.refreshLiveValues();
                state.inspector.refreshMeshSelectionUI();
              }
            }
          } else if (state.inspector) {
            state.inspector.refreshMeshSelectionUI();
          }
          updateGizmoTargetLabel();
          return;
        }

        if (state.meshMarqueeActive && state.engine) {
          state.engine.endMeshMarquee();
          state.meshMarqueeActive = false;
          updateGizmoTargetLabel();
          if (state.inspector) state.inspector.refreshMeshSelectionUI();
          return;
        }

        if (state.gizmoDragging && state.engine) {
          var finished = state.engine.endGizmoDrag();
          state.gizmoDragging = false;
          setGizmoReadout('');
          updateCanvasCursor(null);
          if (finished && finished.changed) {
            if (state.dopeSheet && state.dopeSheet.autoKey && state.engine.currentAnimation) {
              var bObj = state.engine.skeleton && state.engine.skeleton.bones[finished.boneIndex];
              var lpSnap = bObj ? Object.assign({}, state.engine.getBoneLocalPose(bObj)) : null;
              // Restore static boneOverride AND bone.data Setup Pose to pre-drag state before recording keyframe
              if (finished.prevOverride) {
                state.engine.boneOverrides[finished.boneIndex] = Object.assign({}, finished.prevOverride);
              } else {
                delete state.engine.boneOverrides[finished.boneIndex];
              }
              state.engine._syncBoneSetupOverridesToData();
              var propMap = { translate: 'translate', rotate: 'rotate', scale: 'scale', shear: 'shear' };
              var pType = propMap[finished.tool];
              if (lpSnap && pType) {
                state.dopeSheet.recordAutoKeyBone(finished.boneIndex, pType, lpSnap, true);
              }
              if (state.inspector) {
                state.inspector.renderTree();
                state.inspector.refreshLiveValues();
              }
            } else {
              state.undoStack.push({
                type: 'bone',
                boneIndex: finished.boneIndex,
                prevOverride: finished.prevOverride
              });
              if (state.undoStack.length > 50) state.undoStack.shift();
              if (state.inspector) {
                state.inspector.refreshLiveValues();
              }
            }
          }
        } else if (wasClick && state.engine && state.inspector) {
          var hit = state.engine.pickNodeAt(e.clientX, e.clientY);
          if (hit) {
            state.inspector.selectNode(hit, { openProperties: true, scrollIntoView: true, source: 'viewport' });
          } else {
            if (state.transformTool === 'mesh' && state.engine.meshSelection.slotIndex >= 0 &&
                Object.keys(state.engine.meshSelection.vertices).length > 0) {
              state.engine.setMeshSelection(state.engine.meshSelection.slotIndex, []);
              updateGizmoTargetLabel();
              state.inspector.refreshMeshSelectionUI();
            } else {
              state.inspector.selectNode(null, { openProperties: false, scrollIntoView: false, source: 'viewport' });
            }
          }
        }
      }
    });

    $('btnResetCamera').addEventListener('click', function () {
      if (state.engine) state.engine.resetCamera();
      if (state.dualViewer && state.dualViewer.active) state.dualViewer.syncCameraFromTool();
    });

    // Background swatches
    var swatches = document.querySelectorAll('.swatch[data-bg]');
    for (var i = 0; i < swatches.length; i++) {
      swatches[i].addEventListener('click', function () {
        var val = this.getAttribute('data-bg');
        setActiveSwatch(this);
        if (val === 'checker') {
          state.engine.setOption('bgMode', 'checker');
          if (state.dualViewer) state.dualViewer.onToolOptionChanged('bgMode', 'checker');
        } else {
          state.engine.setOption('bgMode', 'solid');
          state.engine.setOption('bgColor', val);
          if (state.dualViewer) {
            state.dualViewer.onToolOptionChanged('bgMode', 'solid');
            state.dualViewer.onToolOptionChanged('bgColor', val);
          }
          $('bgColorPicker').value = val;
        }
      });
    }

    $('bgColorPicker').addEventListener('input', function (e) {
      setActiveSwatch(this.parentElement);
      state.engine.setOption('bgMode', 'solid');
      state.engine.setOption('bgColor', e.target.value);
      if (state.dualViewer) {
        state.dualViewer.onToolOptionChanged('bgMode', 'solid');
        state.dualViewer.onToolOptionChanged('bgColor', e.target.value);
      }
    });
  }

  function setActiveSwatch(el) {
    var all = document.querySelectorAll('.swatch');
    for (var i = 0; i < all.length; i++) all[i].classList.remove('active');
    if (el) el.classList.add('active');
  }

  function onEngineCameraChange(scale, panX, panY) {
    $('zoomReadout').textContent = Math.round(scale * 100) + '%';
    $('panReadout').textContent = '(' + Math.round(panX) + ', ' + Math.round(-panY) + ')';
    $('inputViewScale').value = String(Math.round(scale * 100) / 100);
    $('sliderViewScale').value = String(Math.min(5, Math.max(0.1, scale)));
    if (state.dualViewer) state.dualViewer.onToolCameraChange();
  }

  // =========================================================================
  // Transport & Timeline
  // =========================================================================

  function bindTransportEvents() {
    $('btnPlayPause').addEventListener('click', togglePlay);
    $('btnStepBack').addEventListener('click', function () {
      if (!state.activeBundle) return;
      if (state.dopeSheet && state.dopeSheet.isOpen) state.dopeSheet.stepFrame(-1);
      else state.engine.stepFrame(-1, 30);
      updatePlayIcon(false);
    });
    $('btnStepFwd').addEventListener('click', function () {
      if (!state.activeBundle) return;
      if (state.dopeSheet && state.dopeSheet.isOpen) state.dopeSheet.stepFrame(1);
      else state.engine.stepFrame(1, 30);
      updatePlayIcon(false);
    });

    $('btnLoopToggle').addEventListener('click', function () {
      var next = !state.engine.options.loop;
      state.engine.setOption('loop', next);
      if (state.dualViewer) state.dualViewer.onToolOptionChanged('loop', next);
      this.classList.toggle('active', next);
    });

    var slider = $('timelineSlider');
    slider.addEventListener('input', function () {
      if (!state.activeBundle) return;
      state.isScrubbing = true;
      var t = parseFloat(slider.value) || 0;
      state.engine.setPlaying(false);
      updatePlayIcon(false);
      state.engine.seek(t);
    });
    slider.addEventListener('change', function () {
      state.isScrubbing = false;
    });

    // Speed preset pills
    var pills = document.querySelectorAll('.speed-pill');
    for (var i = 0; i < pills.length; i++) {
      pills[i].addEventListener('click', function () {
        var sp = parseFloat(this.getAttribute('data-speed')) || 1;
        setSpeed(sp);
      });
    }
  }

  function togglePlay() {
    if (!state.activeBundle || !state.engine) return;
    var next = !state.engine.playing;
    if (next && !state.engine.options.loop && state.engine.duration > 0 && state.engine.currentTime >= state.engine.duration - 0.001) {
      state.engine.seek(0);
    }
    state.engine.setPlaying(next);
    updatePlayIcon(next);
  }

  function updatePlayIcon(isPlaying) {
    $('iconPause').classList.toggle('hidden', !isPlaying);
    $('iconPlay').classList.toggle('hidden', isPlaying);
  }

  function syncTimelineRange(duration) {
    var slider = $('timelineSlider');
    slider.max = String(duration > 0 ? duration : 1);
    slider.value = '0';
    updateTimeLabel(0, duration);
  }

  function onEngineTimeUpdate(current, duration) {
    if (!state.isScrubbing) {
      var slider = $('timelineSlider');
      if (duration > 0) {
        slider.max = String(duration);
        slider.value = String(Math.min(duration, Math.max(0, current)));
      } else {
        slider.value = '0';
      }
    }
    updateTimeLabel(current, duration);
    if (state.dopeSheet) state.dopeSheet.onTimeTick();
  }

  function updateTimeLabel(current, duration) {
    var cur = Math.max(0, current || 0);
    var dur = Math.max(0, duration || 0);
    var fmtF = function (sec) {
      var f = sec * 30;
      var n = Math.round(f);
      return Math.abs(f - n) < 0.02 ? String(n) : Number(f.toFixed(1)).toString();
    };
    $('timeReadout').textContent = cur.toFixed(2) + 's / ' + dur.toFixed(2) + 's · f' + fmtF(cur) + '/' + fmtF(dur);
  }

  function setSpeed(val) {
    var clamped = Math.max(0, Math.min(10, parseFloat(val) || 0));
    state.engine.setOption('timeScale', clamped);
    if (state.dualViewer) state.dualViewer.onToolOptionChanged('timeScale', clamped);
    $('inputTimeScale').value = String(clamped);
    $('sliderTimeScale').value = String(Math.min(3, clamped));
    var pills = document.querySelectorAll('.speed-pill');
    for (var i = 0; i < pills.length; i++) {
      var sp = parseFloat(pills[i].getAttribute('data-speed'));
      pills[i].classList.toggle('active', Math.abs(sp - clamped) < 0.001);
    }
  }

  // =========================================================================
  // Sidebar Controls, Skins, Animations, Inspector
  // =========================================================================

  function bindSidebarControls() {
    $('animSearch').addEventListener('input', renderAnimationList);

    // View Scale
    $('sliderViewScale').addEventListener('input', function (e) {
      state.engine.setViewScale(parseFloat(e.target.value) || 1);
    });
    $('inputViewScale').addEventListener('change', function (e) {
      state.engine.setViewScale(parseFloat(e.target.value) || 1);
    });

    // Time Scale
    $('sliderTimeScale').addEventListener('input', function (e) { setSpeed(e.target.value); });
    $('inputTimeScale').addEventListener('change', function (e) { setSpeed(e.target.value); });

    // Default Mix
    $('sliderDefaultMix').addEventListener('input', function (e) {
      var v = parseFloat(e.target.value) || 0;
      $('inputDefaultMix').value = String(v);
      state.engine.setOption('defaultMix', v);
      if (state.dualViewer) state.dualViewer.onToolOptionChanged('defaultMix', v);
    });
    $('inputDefaultMix').addEventListener('change', function (e) {
      var v = Math.max(0, Math.min(2, parseFloat(e.target.value) || 0));
      $('sliderDefaultMix').value = String(Math.min(1, v));
      state.engine.setOption('defaultMix', v);
      if (state.dualViewer) state.dualViewer.onToolOptionChanged('defaultMix', v);
    });

    // Checkboxes
    bindCheckbox('chkFlipX', 'flipX');
    bindCheckbox('chkFlipY', 'flipY');
    bindCheckbox('chkPma', 'premultipliedAlpha');
    bindCheckbox('chkGrid', 'drawGrid');
    bindCheckbox('chkBones', 'drawBones');
    bindCheckbox('chkMesh', 'drawMeshTriangles');
    bindCheckbox('chkBounds', 'drawBoundingBoxes');
    bindCheckbox('chkPaths', 'drawPaths');
    bindCheckbox('chkClipping', 'drawClipping');

    $('btnClearEvents').addEventListener('click', clearEventsLog);
  }

  function bindCheckbox(id, optionKey) {
    $(id).addEventListener('change', function (e) {
      var checked = !!e.target.checked;
      state.engine.setOption(optionKey, checked);
      if (state.dualViewer) state.dualViewer.onToolOptionChanged(optionKey, checked);
    });
  }

  function renderAnimationList() {
    var listEl = $('animList');
    var query = ($('animSearch').value || '').trim().toLowerCase();
    var filtered = state.animations.filter(function (a) {
      return !query || a.name.toLowerCase().indexOf(query) !== -1;
    });

    $('animCount').textContent = String(state.animations.length);

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-hint">' + (state.animations.length ? 'No matching animations' : 'No animations in skeleton') + '</div>';
      return;
    }

    listEl.innerHTML = '';
    for (var i = 0; i < filtered.length; i++) {
      (function (anim) {
        var btn = document.createElement('button');
        btn.className = 'list-item' + (state.engine.currentAnimation === anim.name ? ' active' : '');
        var nameSpan = document.createElement('span');
        nameSpan.className = 'list-item-name';
        nameSpan.textContent = anim.name;
        var durSpan = document.createElement('span');
        durSpan.className = 'list-item-sub';
        durSpan.textContent = anim.duration.toFixed(2) + 's';
        btn.appendChild(nameSpan);
        btn.appendChild(durSpan);

        btn.addEventListener('click', function () {
          state.engine.playAnimation(anim.name, state.engine.options.defaultMix > 0);
          state.engine.setPlaying(true);
          updatePlayIcon(true);
          syncTimelineRange(anim.duration);
          renderAnimationList();
          if (state.dopeSheet) state.dopeSheet.onAnimationChanged();
          if (state.liveBridge) state.liveBridge.scheduleStatePush();
        });
        listEl.appendChild(btn);
      })(filtered[i]);
    }
  }

  function renderSkinChips() {
    var listEl = $('skinList');
    $('skinCount').textContent = String(state.skins.length);
    $('skinModeHint').textContent = (state.supportsMultiSkin && state.skins.length > 1) ? 'Ctrl+Click to combine' : '';

    if (state.skins.length === 0) {
      listEl.innerHTML = '<div class="empty-hint">No skins</div>';
      return;
    }

    listEl.innerHTML = '';
    for (var i = 0; i < state.skins.length; i++) {
      (function (skinName) {
        var chip = document.createElement('button');
        var isSelected = state.selectedSkins.indexOf(skinName) !== -1;
        chip.className = 'skin-chip' + (isSelected ? ' active' : '');
        chip.textContent = skinName;

        chip.addEventListener('click', function (e) {
          if (state.supportsMultiSkin && (e.ctrlKey || e.metaKey)) {
            var idx = state.selectedSkins.indexOf(skinName);
            if (idx >= 0) {
              if (state.selectedSkins.length > 1) state.selectedSkins.splice(idx, 1);
            } else {
              state.selectedSkins.push(skinName);
            }
          } else {
            state.selectedSkins = [skinName];
          }
          state.engine.setSkins(state.selectedSkins);
          renderSkinChips();
          if (state.inspector) {
            state.inspector.renderTree();
            state.inspector.renderProperties();
          }
          if (state.atlasViewer && state.atlasViewer.bakeSource === 'slots') {
            state.atlasViewer.markBakeDirty(true);
          }
          if (state.liveBridge) state.liveBridge.scheduleStatePush();
        });
        listEl.appendChild(chip);
      })(state.skins[i]);
    }
  }

  function renderInspector(bundle, meta) {
    var grid = $('metaGrid');
    var cells = [
      ['File Version', meta.rawVersion],
      ['WebGL Runtime', meta.runtimeBuild],
      ['Format', bundle.skeletonType.toUpperCase()],
      ['Dimensions', meta.width + ' × ' + meta.height],
      ['Bones', String(meta.bonesCount)],
      ['Slots', String(meta.slotsCount)],
      ['Skins', String(meta.skins.length)],
      ['Animations', String(meta.animations.length)],
      ['IK / Events', meta.ikCount + ' / ' + meta.eventsCount],
      ['Physics (4.2+)', String(meta.physicsCount)]
    ];
    grid.innerHTML = '';
    for (var i = 0; i < cells.length; i++) {
      var cell = document.createElement('div');
      cell.className = 'meta-cell';
      var lbl = document.createElement('div');
      lbl.className = 'meta-label';
      lbl.textContent = cells[i][0];
      var val = document.createElement('div');
      val.className = 'meta-value';
      val.textContent = cells[i][1];
      cell.appendChild(lbl);
      cell.appendChild(val);
      grid.appendChild(cell);
    }

    var filesEl = $('assetFilesList');
    filesEl.innerHTML = '';
    addFileRow(filesEl, 'Skeleton', bundle.skeletonName);
    addFileRow(filesEl, 'Atlas', bundle.atlasName || '—');
    for (var t = 0; t < meta.textures.length; t++) {
      var tx = meta.textures[t];
      addFileRow(filesEl, 'Page ' + (t + 1), tx.name + ' (' + tx.width + '×' + tx.height + ')');
    }
  }

  function addFileRow(container, label, value) {
    var row = document.createElement('div');
    row.className = 'asset-file-row';
    var l = document.createElement('span');
    l.className = 'muted';
    l.textContent = label;
    var v = document.createElement('span');
    v.textContent = value;
    row.appendChild(l);
    row.appendChild(v);
    container.appendChild(row);
  }

  // =========================================================================
  // Live Spine Events Log
  // =========================================================================

  function onEngineSpineEvent(ev) {
    var payloadParts = [];
    if (ev.intValue) payloadParts.push('int=' + ev.intValue);
    if (ev.floatValue) payloadParts.push('float=' + ev.floatValue);
    if (ev.stringValue) payloadParts.push('"' + ev.stringValue + '"');
    var payload = payloadParts.length ? (' (' + payloadParts.join(', ') + ')') : '';

    var toast = $('eventToast');
    toast.textContent = '⚡ ' + ev.name + payload + ' @ ' + (ev.time || 0).toFixed(2) + 's';
    toast.classList.remove('hidden');
    clearTimeout(state.eventToastTimer);
    state.eventToastTimer = setTimeout(function () {
      toast.classList.add('hidden');
    }, 1500);

    var log = $('eventsLog');
    if (log.querySelector('.empty-hint')) log.innerHTML = '';
    var row = document.createElement('div');
    row.className = 'event-row';
    var left = document.createElement('span');
    left.className = 'event-name';
    left.textContent = ev.name + payload;
    var right = document.createElement('span');
    right.className = 'muted';
    right.textContent = (ev.time || 0).toFixed(2) + 's';
    row.appendChild(left);
    row.appendChild(right);
    log.insertBefore(row, log.firstChild);
    while (log.children.length > 60) {
      log.removeChild(log.lastChild);
    }
  }

  function clearEventsLog() {
    clearTimeout(state.eventToastTimer);
    $('eventToast').classList.add('hidden');
    $('eventsLog').innerHTML = '<div class="empty-hint">Events triggered during playback appear here</div>';
  }

  // =========================================================================
  // Keyboard Shortcuts
  // =========================================================================

  function bindKeyboardShortcuts() {
    window.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        if (state.activeBundle && state.exporter) {
          e.preventDefault();
          state.exporter.openModal();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        var tagZ = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        if (tagZ !== 'input' && tagZ !== 'textarea' && state.activeBundle) {
          e.preventDefault();
          if (e.shiftKey && state.dopeSheet) {
            state.dopeSheet.redo();
          } else if (state.dopeSheet && state.dopeSheet.isOpen && state.dopeSheet.undoStack.length > 0) {
            state.dopeSheet.undo();
          } else {
            undoLastTransform();
          }
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
        var tagY = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        if (tagY !== 'input' && tagY !== 'textarea' && state.activeBundle && state.dopeSheet) {
          e.preventDefault();
          state.dopeSheet.redo();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
        var tagC = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        if (tagC !== 'input' && tagC !== 'textarea' && state.dopeSheet && state.dopeSheet.isOpen && Object.keys(state.dopeSheet.selectedKeys).length > 0) {
          e.preventDefault();
          state.dopeSheet.copySelectedKeys();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) {
        var tagV = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
        if (tagV !== 'input' && tagV !== 'textarea' && state.dopeSheet && state.dopeSheet.isOpen && state.dopeSheet.clipboard) {
          e.preventDefault();
          state.dopeSheet.pasteKeysAtPlayhead();
        }
        return;
      }

      var tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      if (e.key === 'Escape') {
        var expModal = $('exportModal');
        if (expModal && !expModal.classList.contains('hidden')) {
          if (state.exporter && !state.exporter._exporting) state.exporter.closeModal();
          return;
        }
        var mcpModalEl = $('mcpModal');
        if (mcpModalEl && !mcpModalEl.classList.contains('hidden')) {
          if (state.liveBridge) state.liveBridge.closeMcpModal();
          return;
        }
        var lb = $('partLightbox');
        if (lb && !lb.classList.contains('hidden')) {
          lb.classList.add('hidden');
          return;
        }
        if (state.inspector) {
          state.inspector.selectNode(null, { openProperties: false, scrollIntoView: false, source: 'keyboard' });
        } else if (state.engine) {
          state.engine.setSelectedNode(null);
          updateGizmoTargetLabel();
        }
        return;
      }

      if (e.key === '1') { setViewMode('animation'); return; }
      if (e.key === '2') { setViewMode('atlas'); return; }
      if (e.key === '3') { setViewMode('bake'); return; }
      if (e.key === '4') { setViewMode(state.viewMode === 'dual' ? 'animation' : 'dual'); return; }
      if (e.key === 't' || e.key === 'T') { toggleTreeDock(); return; }
      if (e.key === 'd' || e.key === 'D') {
        if (state.dopeSheet) state.dopeSheet.toggle();
        return;
      }

      if (!state.activeBundle) return;

      if ((e.key === 'k' || e.key === 'K') && isAnimView(state.viewMode) && state.dopeSheet) {
        state.dopeSheet.keyOverridesOrSelectionNow();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && state.dopeSheet && state.dopeSheet.isOpen && Object.keys(state.dopeSheet.selectedKeys).length > 0) {
        e.preventDefault();
        state.dopeSheet.deleteSelectedKeys();
        return;
      }

      // Cocos-style Transform Mode hotkeys (Animation & Dual Views)
      if (isAnimView(state.viewMode)) {
        if (e.key === 'q' || e.key === 'Q') { setTransformTool('select'); return; }
        if (e.key === 'w' || e.key === 'W') { setTransformTool('translate'); return; }
        if (e.key === 'e' || e.key === 'E') { setTransformTool('rotate'); return; }
        if (e.key === 's' || e.key === 'S') { setTransformTool('scale'); return; }
        if (e.key === 'h' || e.key === 'H') { setTransformTool('shear'); return; }
        if (e.key === 'v' || e.key === 'V') { setTransformTool('mesh'); return; }
      }

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        if (state.dopeSheet && state.dopeSheet.isOpen) state.dopeSheet.stepFrame(-1);
        else state.engine.stepFrame(-1, 30);
        updatePlayIcon(false);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        if (state.dopeSheet && state.dopeSheet.isOpen) state.dopeSheet.stepFrame(1);
        else state.engine.stepFrame(1, 30);
        updatePlayIcon(false);
      } else if (e.key === ',' && state.dopeSheet && state.dopeSheet.isOpen) {
        e.preventDefault();
        state.dopeSheet.stepToAdjacentKey(-1);
        updatePlayIcon(false);
      } else if (e.key === '.' && state.dopeSheet && state.dopeSheet.isOpen) {
        e.preventDefault();
        state.dopeSheet.stepToAdjacentKey(1);
        updatePlayIcon(false);
      } else if (e.key === 'f' || e.key === 'F') {
        if (state.inspector && state.inspector.selected) {
          state.engine.focusOnNode(state.inspector.selected);
        }
      } else if (e.key === 'r' || e.key === 'R') {
        if (state.viewMode === 'atlas' && state.atlasViewer) state.atlasViewer.fitAtlas();
        else if (state.viewMode === 'bake' && state.atlasViewer) state.atlasViewer._fitSheetViewport();
        else {
          state.engine.resetCamera();
          if (state.dualViewer && state.dualViewer.active) state.dualViewer.syncCameraFromTool();
        }
      } else if (e.key === 'b' || e.key === 'B') {
        var cb = $('chkBones');
        cb.checked = !cb.checked;
        state.engine.setOption('drawBones', cb.checked);
        if (state.dualViewer) state.dualViewer.onToolOptionChanged('drawBones', cb.checked);
      } else if (e.key === 'm' || e.key === 'M') {
        var cm = $('chkMesh');
        cm.checked = !cm.checked;
        state.engine.setOption('drawMeshTriangles', cm.checked);
        if (state.dualViewer) state.dualViewer.onToolOptionChanged('drawMeshTriangles', cm.checked);
      }
    });
  }

  // =========================================================================
  // Workspace Browser (Host Bridge in Cocos Creator 2.4.x OR HTTP server.js)
  // =========================================================================

  var _wsUiBound = false;
  var _wsRefreshTimer = 0;

  function fetchWorkspaceSpinesList() {
    var hb = global.__SPINE_HOST_BRIDGE__;
    if (hb && typeof hb.listWorkspaceSpines === 'function') {
      return Promise.resolve(hb.listWorkspaceSpines());
    }
    if (window.location.protocol === 'file:') {
      return Promise.resolve(null);
    }
    return fetch('/api/workspace-spines').then(function (r) { return r.ok ? r.json() : null; });
  }

  function probeWorkspaceServer() {
    var hb = global.__SPINE_HOST_BRIDGE__;
    if (hb && typeof hb.onOpenWorkspaceItem === 'function') {
      hb.onOpenWorkspaceItem(function (item) {
        if (!item) return;
        loadWorkspaceItem(item).then(function () {
          if (item._requestedSkin && state.engine) {
            state.selectedSkins = [item._requestedSkin];
            state.engine.setSkins(state.selectedSkins);
            renderSkinChips();
          }
          if (item._requestedAnimation && state.engine) {
            state.engine.setAnimation(item._requestedAnimation, true);
            renderAnimationList();
          }
        });
      });
    }
    if (hb && typeof hb.onWorkspaceChanged === 'function') {
      hb.onWorkspaceChanged(function () {
        clearTimeout(_wsRefreshTimer);
        _wsRefreshTimer = setTimeout(refreshWorkspace, 350);
      });
    }

    fetchWorkspaceSpinesList()
      .then(function (data) {
        if (!data || !Array.isArray(data.items)) return;
        state.workspaceItems = data.items;
        $('tabBtnWorkspace').classList.remove('hidden');
        $('btnEmptyWorkspace').classList.remove('hidden');
        if (!_wsUiBound) {
          _wsUiBound = true;
          $('wsSearch').addEventListener('input', renderWorkspaceList);
          $('btnRefreshWorkspace').addEventListener('click', refreshWorkspace);
        }
        renderWorkspaceList();
      })
      .catch(function () {
        // Running as plain static site without API — completely fine
      });
  }

  function refreshWorkspace() {
    fetchWorkspaceSpinesList()
      .then(function (data) {
        if (data && Array.isArray(data.items)) {
          state.workspaceItems = data.items;
          renderWorkspaceList();
        }
      })
      .catch(function () {});
  }

  function renderWorkspaceList() {
    var listEl = $('wsList');
    var query = ($('wsSearch').value || '').trim().toLowerCase();
    var filtered = state.workspaceItems.filter(function (item) {
      if (!query) return true;
      return item.name.toLowerCase().indexOf(query) !== -1 ||
        item.relPath.toLowerCase().indexOf(query) !== -1 ||
        (item.rawVersion && item.rawVersion.toLowerCase().indexOf(query) !== -1);
    });

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-hint">No Spine assets found</div>';
      return;
    }

    listEl.innerHTML = '';
    for (var i = 0; i < filtered.length; i++) {
      (function (item) {
        var btn = document.createElement('button');
        var itemId = 'ws:' + item.relPath;
        btn.className = 'list-item' + (state.activeBundle && state.activeBundle.id === itemId ? ' active' : '');
        btn.setAttribute('data-ws-id', itemId);
        btn.title = item.relPath;

        var left = document.createElement('span');
        left.className = 'list-item-name';
        left.textContent = item.name;

        var right = document.createElement('span');
        right.className = 'list-item-sub';
        var verTag = item.runtimeVersion ? ('v' + item.runtimeVersion) : '?';
        right.textContent = verTag + ' · ' + item.folder.split('/')[0];

        btn.appendChild(left);
        btn.appendChild(right);

        btn.addEventListener('click', function () {
          loadWorkspaceItem(item);
        });
        listEl.appendChild(btn);
      })(filtered[i]);
    }
  }

  function loadWorkspaceItem(item) {
    hideError();
    hideStaging();
    return Loader.fetchWorkspaceBundle(item).then(function (bundle) {
      state.bundles = [bundle];
      return loadBundle(bundle);
    }).catch(function (err) {
      showError('Failed loading workspace asset ' + item.name + ': ' + err.message);
    });
  }

  function highlightWorkspaceActive(activeId) {
    var nodes = document.querySelectorAll('[data-ws-id]');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle('active', nodes[i].getAttribute('data-ws-id') === activeId);
    }
  }

  // =========================================================================
  // Notices
  // =========================================================================

  function showStaging(msg) {
    $('stagingText').textContent = msg;
    $('stagingBanner').classList.remove('hidden');
  }

  function hideStaging() {
    $('stagingBanner').classList.add('hidden');
  }

  function showError(msg) {
    $('errorText').textContent = msg;
    $('errorBanner').classList.remove('hidden');
  }

  function hideError() {
    $('errorBanner').classList.add('hidden');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);

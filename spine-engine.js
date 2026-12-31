/**
 * SpinePreviewEngine — Unified Multi-Version Spine WebGL Engine (3.5 - 4.3)
 * Dynamically loads isolated Spine runtimes without global collisions,
 * handles 3.x & 4.x API differences (TextureAtlas, Physics, GLTexture, flipX/scaleX),
 * renders WebGL checkerboard / solid background, origin grid, debug overlays,
 * playback/scrubbing, multi-skin combining, live events, and PNG capture.
 */
(function (global) {
  'use strict';

  var _runtimePromises = {};

  function loadRuntime(version) {
    global.__SPINE_RUNTIMES__ = global.__SPINE_RUNTIMES__ || {};
    if (global.__SPINE_RUNTIMES__[version]) {
      return Promise.resolve(global.__SPINE_RUNTIMES__[version]);
    }
    if (_runtimePromises[version]) {
      return _runtimePromises[version];
    }

    _runtimePromises[version] = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = './runtimes/' + version + '/spine-webgl.js';
      script.async = true;
      script.onload = function () {
        var rt = global.__SPINE_RUNTIMES__ && global.__SPINE_RUNTIMES__[version];
        if (!rt) {
          delete _runtimePromises[version];
          reject(new Error('Spine runtime ' + version + ' loaded but failed to register.'));
          return;
        }
        resolve(rt);
      };
      script.onerror = function () {
        delete _runtimePromises[version];
        reject(new Error('Failed to load Spine runtime script: ./runtimes/' + version + '/spine-webgl.js'));
      };
      document.head.appendChild(script);
    });

    return _runtimePromises[version];
  }

  function hexToRgb01(hex) {
    var clean = String(hex || '#2b2b2b').replace('#', '');
    if (clean.length === 3) {
      clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
    }
    var n = parseInt(clean, 16);
    if (isNaN(n)) return [0.17, 0.17, 0.17];
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  /**
   * Minimal WebGL checkerboard background renderer.
   * Renders directly into the opaque WebGL framebuffer so Spine Additive/Multiply/Screen
   * blend modes composite accurately without browser canvas alpha artifacts.
   */
  function CheckerRenderer(gl) {
    this.gl = gl;
    var vsSrc = [
      'attribute vec2 a_pos;',
      'void main() {',
      '  gl_Position = vec4(a_pos, 0.0, 1.0);',
      '}'
    ].join('\n');
    var fsSrc = [
      'precision mediump float;',
      'uniform float u_tile;',
      'uniform vec3 u_colorA;',
      'uniform vec3 u_colorB;',
      'void main() {',
      '  vec2 cell = floor(gl_FragCoord.xy / u_tile);',
      '  float parity = mod(cell.x + cell.y, 2.0);',
      '  vec3 col = mix(u_colorA, u_colorB, parity);',
      '  gl_FragColor = vec4(col, 1.0);',
      '}'
    ].join('\n');

    var vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    var fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    this.program = prog;
    this.posLoc = gl.getAttribLocation(prog, 'a_pos');
    this.tileLoc = gl.getUniformLocation(prog, 'u_tile');
    this.colALoc = gl.getUniformLocation(prog, 'u_colorA');
    this.colBLoc = gl.getUniformLocation(prog, 'u_colorB');

    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  CheckerRenderer.prototype.draw = function (tileSize, colorA, colorB) {
    var gl = this.gl;
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.enableVertexAttribArray(this.posLoc);
    gl.vertexAttribPointer(this.posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1f(this.tileLoc, tileSize || 16);
    gl.uniform3f(this.colALoc, colorA[0], colorA[1], colorA[2]);
    gl.uniform3f(this.colBLoc, colorB[0], colorB[1], colorB[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disableVertexAttribArray(this.posLoc);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(null);
  };

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    return sh;
  }

  function SpinePreviewEngine(canvas, callbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks || {};

    this.gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true
    });
    if (!this.gl) {
      throw new Error('WebGL is not supported in this browser.');
    }

    this.checkerRenderer = new CheckerRenderer(this.gl);

    // Active runtime & WebGL helpers
    this.spine = null;
    this.wgl = null;
    this.runtimeVersion = null;
    this.isV43 = false;
    this.hasPhysics = false;
    this.shader = null;
    this.batcher = null;
    this.mvp = null;
    this.skeletonRenderer = null;
    this.debugRenderer = null;
    this.debugShader = null;
    this.shapeRenderer = null;
    this.atlas = null;
    this.glTextures = [];
    this.objectUrls = [];

    // Active skeleton & animation state
    this.skeletonData = null;
    this.skeleton = null;
    this.animationState = null;
    this.animationStateData = null;
    this.bounds = { offset: { x: 0, y: 0 }, size: { x: 200, y: 200 } };
    this.textureSizes = [];
    this.loadedPages = {};
    this.activeBundle = null;

    // Inspector selection, visibility, and live pose overrides
    this.selectedNode = null; // { type: 'bone'|'slot'|'constraint', index, name, constraintType? }
    this.transformTool = 'select'; // 'select' | 'translate' | 'rotate' | 'scale' | 'shear' | 'mesh'
    this.hoveredGizmoPart = null;  // 'x' | 'y' | 'xy' | 'ring' | null
    this.activeGizmoDrag = null;   // { tool, part, boneIndex, pivotX, pivotY, startAngle, curAngle, ... }
    this.hiddenSlots = {};
    this.soloSlotIndex = -1;
    this.originalBoneSetup = {}; // { [boneIndex]: { x, y, rotation, scaleX, scaleY, shearX, shearY } }
    this.boneOverrides = {}; // { [boneIndex]: { x?, y?, rotation?, scaleX?, scaleY?, shearX?, shearY? } } (Setup Pose overrides)
    this.slotOverrides = {}; // { [slotIndex]: { attachmentName?, color? } }
    this.drawOrderOverride = null; // null | number[] (setup slot indices in bottom->top draw order)
    this.meshOverrides = {}; // { [slotIndex]: { attachmentName, placeholderKey, attachment, deformAttachment, isWeighted, delta: number[] } }
    this.meshConvertedAttachments = {}; // { [slotIndex]: { attachmentName, placeholderKey, originalAttachment, meshAttachment, replacedSkins, cols, rows } }
    this.meshSelection = { slotIndex: -1, vertices: {} }; // { slotIndex, vertices: { [vi]: true } }
    this.meshBrushRadius = 0; // world px soft-selection radius (0 = hard selection)
    this.hoveredMeshVertex = -1;
    this.activeMeshDrag = null;
    this.meshMarquee = null; // { startWorldX, startWorldY, curWorldX, curWorldY, additive, baseVertices }
    this.originalAnimations = {}; // { [animName]: { timelines, duration } }
    this.modifiedAnimations = {}; // { [animName]: { editedTrackIds, editCount, originalDuration } }
    this._sourceJsonCache = null;
    this._origJsonCurvesCache = {};
    this._pickVerts = new Float32Array(2048);
    this._lastView = null;
    this._lastInspectorNotify = 0;

    // Options
    this.options = {
      bgMode: 'checker', // 'checker' | 'solid'
      bgColor: '#2b2b2b',
      premultipliedAlpha: false,
      loop: true,
      timeScale: 1.0,
      defaultMix: 0.15,
      flipX: false,
      flipY: false,
      drawGrid: true,
      drawBones: false,
      drawBoundingBoxes: false,
      drawMeshTriangles: false,
      drawPaths: false,
      drawClipping: false
    };

    // Camera state (offset in canvas pixels, viewScale > 0)
    this.viewScale = 1.0;
    this.panX = 0;
    this.panY = 0;
    this.baseWorldScale = 1.0;

    // Playback state
    this.playing = true;
    this.currentAnimation = '';
    this.selectedSkins = [];
    this.currentTime = 0;
    this.duration = 0;
    this.renderEnabled = !(this.callbacks && this.callbacks.startPaused);
    this.externalClockSync = false;
    this.externalBounds = null;
    this._rafId = 0;
    this._lastFrameTime = 0;
    this._lastTimeNotify = 0;
    this._disposed = false;

    this._renderBound = this._renderLoop.bind(this);
    if (this.renderEnabled) {
      this._startLoop();
    }
  }

  SpinePreviewEngine.prototype._startLoop = function () {
    if (this._disposed || !this.renderEnabled) return;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._lastFrameTime = performance.now() / 1000;
    this._rafId = requestAnimationFrame(this._renderBound);
  };

  SpinePreviewEngine.prototype.setRenderEnabled = function (enabled) {
    var next = !!enabled;
    if (this.renderEnabled === next) return;
    this.renderEnabled = next;
    if (!next) {
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = 0;
      }
    } else if (!this._disposed) {
      this._startLoop();
    }
  };

  SpinePreviewEngine.prototype.setExternalBounds = function (bounds) {
    this.externalBounds = bounds ? {
      offset: { x: bounds.offset.x, y: bounds.offset.y },
      size: { x: bounds.size.x, y: bounds.size.y }
    } : null;
  };

  SpinePreviewEngine.prototype._resetGLState = function () {
    var gl = this.gl;
    if (!gl) return;
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  };

  SpinePreviewEngine.prototype.disposeSkeleton = function () {
    var safeDispose = function (obj) {
      if (obj && typeof obj.dispose === 'function') {
        try { obj.dispose(); } catch (_) {}
      }
    };

    safeDispose(this.atlas);
    for (var i = 0; i < this.glTextures.length; i++) {
      safeDispose(this.glTextures[i]);
    }
    this.glTextures = [];

    for (var j = 0; j < this.objectUrls.length; j++) {
      try { URL.revokeObjectURL(this.objectUrls[j]); } catch (_) {}
    }
    this.objectUrls = [];

    safeDispose(this.shader);
    safeDispose(this.batcher);
    safeDispose(this.debugShader);
    safeDispose(this.shapeRenderer);
    safeDispose(this.debugRenderer);

    this.atlas = null;
    this.shader = null;
    this.batcher = null;
    this.mvp = null;
    this.skeletonRenderer = null;
    this.debugRenderer = null;
    this.debugShader = null;
    this.shapeRenderer = null;
    this.skeletonData = null;
    this.skeleton = null;
    this.animationState = null;
    this.animationStateData = null;
    this.currentAnimation = '';
    this.selectedSkins = [];
    this.currentTime = 0;
    this.duration = 0;
    this.textureSizes = [];
    this.loadedPages = {};
    this.activeBundle = null;
    this.selectedNode = null;
    this.hoveredGizmoPart = null;
    this.activeGizmoDrag = null;
    this.hiddenSlots = {};
    this.soloSlotIndex = -1;
    this.originalBoneSetup = {};
    this.boneOverrides = {};
    this.slotOverrides = {};
    this.drawOrderOverride = null;
    this.meshOverrides = {};
    this.meshConvertedAttachments = {};
    this.meshSelection = { slotIndex: -1, vertices: {} };
    this.hoveredMeshVertex = -1;
    this.activeMeshDrag = null;
    this.meshMarquee = null;
    this.originalAnimations = {};
    this.modifiedAnimations = {};
    this._sourceJsonCache = null;
    this._origJsonCurvesCache = {};

    this._resetGLState();
  };

  /**
   * Loads a Spine bundle (auto-detected or manually overridden runtime version).
   */
  SpinePreviewEngine.prototype.loadBundle = function (bundle, overrideRuntimeVersion) {
    var self = this;
    if (!bundle || !bundle.ready) {
      return Promise.reject(new Error('Incomplete Spine bundle (missing atlas or texture page).'));
    }

    var targetVer = (overrideRuntimeVersion && overrideRuntimeVersion !== 'auto')
      ? overrideRuntimeVersion
      : bundle.runtimeVersion;

    // Load runtime + decode all atlas texture images in parallel
    var pageNames = bundle.atlasPages;
    var imagePromises = pageNames.map(function (pageName) {
      return global.SpineFileLoader.loadImageFromEntry(bundle.pageImages[pageName]).then(function (decoded) {
        return { pageName: pageName, image: decoded.image, objectUrl: decoded.objectUrl };
      });
    });

    return Promise.all([loadRuntime(targetVer), Promise.all(imagePromises)]).then(function (results) {
      var spine = results[0];
      var loadedPages = results[1];

      // Dispose previous skeleton cleanly
      self.disposeSkeleton();

      for (var i = 0; i < loadedPages.length; i++) {
        if (loadedPages[i].objectUrl) self.objectUrls.push(loadedPages[i].objectUrl);
      }

      var wgl = spine.webgl || spine;
      var gl = self.gl;
      self.spine = spine;
      self.wgl = wgl;
      self.runtimeVersion = targetVer;
      self.isV43 = (targetVer === '4.3');
      self.hasPhysics = !!(spine.Physics && typeof spine.Physics.update !== 'undefined');
      self.options.premultipliedAlpha = !!bundle.autoPma;

      // Initialize WebGL helpers for this runtime version
      self.shader = wgl.Shader.newTwoColoredTextured(gl);
      self.batcher = new wgl.PolygonBatcher(gl, true);
      self.mvp = new wgl.Matrix4();
      self.skeletonRenderer = new wgl.SkeletonRenderer(gl, true);
      self.debugRenderer = new wgl.SkeletonDebugRenderer(gl);
      self.debugShader = wgl.Shader.newColored(gl);
      self.shapeRenderer = new wgl.ShapeRenderer(gl);

      // Build texture map
      var imageByPage = {};
      self.textureSizes = [];
      self.loadedPages = {};
      self.activeBundle = bundle;
      for (var k = 0; k < loadedPages.length; k++) {
        var lp = loadedPages[k];
        imageByPage[lp.pageName] = lp.image;
        self.loadedPages[lp.pageName] = lp.image;
        self.textureSizes.push({
          name: lp.pageName,
          width: lp.image.naturalWidth || lp.image.width,
          height: lp.image.naturalHeight || lp.image.height
        });
      }

      var createTexture = function (pageName) {
        var img = imageByPage[pageName];
        if (!img) {
          // Case-insensitive fallback
          var lower = String(pageName).toLowerCase();
          var keys = Object.keys(imageByPage);
          for (var m = 0; m < keys.length; m++) {
            if (keys[m].toLowerCase() === lower) {
              img = imageByPage[keys[m]];
              break;
            }
          }
        }
        if (!img) {
          throw new Error('Texture page not found in dropped files: ' + pageName);
        }
        var tex;
        if (self.isV43) {
          tex = new wgl.GLTexture(gl, img, self.options.premultipliedAlpha, false);
        } else {
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          tex = new wgl.GLTexture(gl, img, false);
        }
        self.glTextures.push(tex);
        return tex;
      };

      // Construct TextureAtlas (3.5-3.8 take (text, loader); 4.0-4.3 take (text) + page.setTexture)
      var atlas;
      if (spine.TextureAtlas.length >= 2) {
        atlas = new spine.TextureAtlas(bundle.atlas.text, createTexture);
      } else {
        atlas = new spine.TextureAtlas(bundle.atlas.text);
        for (var p = 0; p < atlas.pages.length; p++) {
          var page = atlas.pages[p];
          page.setTexture(createTexture(page.name));
        }
      }
      self.atlas = atlas;

      // Parse skeleton data
      var atlasLoader = new spine.AtlasAttachmentLoader(atlas);
      var skeletonData;
      if (bundle.skeletonType === 'json') {
        var jsonParser = new spine.SkeletonJson(atlasLoader);
        skeletonData = jsonParser.readSkeletonData(bundle.skeleton.text);
      } else if (bundle.skeletonType === 'skel') {
        if (!spine.SkeletonBinary) {
          throw new Error('Spine JS runtime ' + targetVer + ' does not support binary .skel files (requires 3.8+ or JSON export).');
        }
        var binParser = new spine.SkeletonBinary(atlasLoader);
        skeletonData = binParser.readSkeletonData(new Uint8Array(bundle.skeleton.buffer));
      } else {
        throw new Error('Unsupported skeleton file type: ' + bundle.skeletonType);
      }

      self.skeletonData = skeletonData;
      self.skeleton = new spine.Skeleton(skeletonData);
      self._captureOriginalBoneSetup();
      self._applyFlip();

      self.animationStateData = new spine.AnimationStateData(skeletonData);
      self.animationStateData.defaultMix = self.options.defaultMix;
      self.animationState = new spine.AnimationState(self.animationStateData);
      self.animationState.timeScale = self.options.timeScale;

      var skinNames = self.getSkins();
      var animNames = self.getAnimations();

      // Smart initial skin selection: if skins[0] ("default") has no visible attachments,
      // automatically pick the first skin that renders visible geometry (preferring a skin matching skeleton name).
      if (skinNames.length > 0) {
        var initialSkin = self._pickInitialSkin(skinNames, bundle.name);
        self.setSkins([initialSkin]);
      }

      // Compute smart bounds (falls back to animation sample if setup pose is empty, e.g. VFX!)
      self.bounds = self._calculateSmartBounds(animNames);
      self.resetCamera();

      // Attach live Spine event listener AFTER bounds sampling so sampling does not fire spurious events
      if (typeof self.animationState.addListener === 'function') {
        self.animationState.addListener({
          event: function (entry, event) {
            if (self.callbacks.onSpineEvent) {
              self.callbacks.onSpineEvent({
                name: event.data ? event.data.name : String(event),
                time: entry ? entry.getAnimationTime() : self.currentTime,
                intValue: event.intValue,
                floatValue: event.floatValue,
                stringValue: event.stringValue
              });
            }
          }
        });
      }

      // Auto-play preferred animation ("idle" if present, otherwise first animation)
      if (animNames.length > 0) {
        var initialAnim = self._pickInitialAnimation(animNames);
        self.playAnimation(initialAnim, false);
      } else {
        self._updateWorldTransform(0, true);
      }

      self.playing = true;
      self._lastFrameTime = performance.now() / 1000;

      return {
        runtimeVersion: targetVer,
        runtimeBuild: spine.__runtimeBuild || targetVer,
        rawVersion: bundle.rawVersion,
        versionSource: bundle.versionSource,
        skins: skinNames,
        initialSkins: self.selectedSkins.slice(),
        animations: animNames,
        initialAnimation: self.currentAnimation,
        supportsMultiSkin: !!(spine.Skin && spine.Skin.prototype && typeof spine.Skin.prototype.addSkin === 'function'),
        bonesCount: skeletonData.bones ? skeletonData.bones.length : 0,
        slotsCount: skeletonData.slots ? skeletonData.slots.length : 0,
        eventsCount: skeletonData.events ? skeletonData.events.length : 0,
        ikCount: skeletonData.ikConstraints ? skeletonData.ikConstraints.length : 0,
        physicsCount: skeletonData.physicsConstraints ? skeletonData.physicsConstraints.length : 0,
        width: Math.round(skeletonData.width || self.bounds.size.x || 0),
        height: Math.round(skeletonData.height || self.bounds.size.y || 0),
        textures: self.textureSizes,
        premultipliedAlpha: self.options.premultipliedAlpha
      };
    });
  };

  SpinePreviewEngine.prototype.getSkins = function () {
    if (!this.skeletonData || !this.skeletonData.skins) return [];
    return this.skeletonData.skins.map(function (s) { return s.name; });
  };

  SpinePreviewEngine.prototype.getAnimations = function () {
    if (!this.skeletonData || !this.skeletonData.animations) return [];
    return this.skeletonData.animations.map(function (a) {
      return { name: a.name, duration: a.duration || 0 };
    });
  };

  SpinePreviewEngine.prototype._applyFlip = function () {
    if (!this.skeleton) return;
    if ('scaleX' in this.skeleton) {
      this.skeleton.scaleX = this.options.flipX ? -1 : 1;
      this.skeleton.scaleY = this.options.flipY ? -1 : 1;
    } else {
      this.skeleton.flipX = !!this.options.flipX;
      this.skeleton.flipY = !!this.options.flipY;
    }
  };

  SpinePreviewEngine.prototype._updateWorldTransform = function (delta, resetPhysics) {
    if (!this.skeleton) return;
    if (this.hasPhysics) {
      if (!resetPhysics && typeof this.skeleton.update === 'function') {
        this.skeleton.update(delta || 0);
      }
      this.skeleton.updateWorldTransform(resetPhysics ? this.spine.Physics.reset : this.spine.Physics.update);
    } else {
      this.skeleton.updateWorldTransform();
    }
  };

  SpinePreviewEngine.prototype._getBoundsSafe = function () {
    var offset = new this.spine.Vector2();
    var size = new this.spine.Vector2();
    try {
      this.skeleton.getBounds(offset, size, []);
    } catch (_) {
      offset.x = -100; offset.y = 0; size.x = 200; size.y = 200;
    }
    return { offset: { x: offset.x, y: offset.y }, size: { x: size.x, y: size.y } };
  };

  SpinePreviewEngine.prototype._pickInitialSkin = function (skinNames, bundleName) {
    if (!skinNames || skinNames.length === 0) return '';
    if (skinNames.length === 1) return skinNames[0];

    var hasVisibleBounds = function (selfRef) {
      selfRef.skeleton.setToSetupPose();
      selfRef._updateWorldTransform(0, true);
      var b = selfRef._getBoundsSafe();
      return isFinite(b.size.x) && isFinite(b.size.y) && b.size.x > 1 && b.size.y > 1;
    };

    // Test skins[0] first (e.g. "default")
    this.setSkins([skinNames[0]]);
    if (hasVisibleBounds(this)) return skinNames[0];

    // skins[0] had no visible attachments: prefer a skin matching bundleName (e.g. "Hero"), else first visible skin
    var lowerBundle = String(bundleName || '').toLowerCase();
    var candidates = skinNames.slice(1);
    candidates.sort(function (a, b) {
      var al = a.toLowerCase();
      var bl = b.toLowerCase();
      var aExact = al === lowerBundle ? 0 : (lowerBundle && al.indexOf(lowerBundle) === 0 ? 1 : 2);
      var bExact = bl === lowerBundle ? 0 : (lowerBundle && bl.indexOf(lowerBundle) === 0 ? 1 : 2);
      return aExact - bExact;
    });

    for (var i = 0; i < candidates.length; i++) {
      this.setSkins([candidates[i]]);
      if (hasVisibleBounds(this)) return candidates[i];
    }

    return skinNames[0];
  };

  SpinePreviewEngine.prototype._pickInitialAnimation = function (animList) {
    if (!animList || animList.length === 0) return '';
    for (var i = 0; i < animList.length; i++) {
      if (/^idle(?:[_-]?\d*)?$/i.test(animList[i].name)) {
        return animList[i].name;
      }
    }
    for (var j = 0; j < animList.length; j++) {
      if (animList[j].name.toLowerCase().indexOf('idle') !== -1) {
        return animList[j].name;
      }
    }
    return animList[0].name;
  };

  SpinePreviewEngine.prototype._calculateSmartBounds = function (animList) {
    this.skeleton.setToSetupPose();
    this._updateWorldTransform(0, true);
    var b = this._getBoundsSafe();

    var valid = isFinite(b.size.x) && isFinite(b.size.y) && b.size.x > 1 && b.size.y > 1;
    if (!valid && animList && animList.length > 0) {
      // Sample first animation at 0%, 25%, 50%, 75% to catch VFX/hidden-at-setup skeletons
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      var firstAnim = this.skeletonData.findAnimation(animList[0].name);
      if (firstAnim) {
        var dur = firstAnim.duration || 0;
        var samples = dur > 0 ? [0, dur * 0.25, dur * 0.5, dur * 0.75] : [0];
        for (var i = 0; i < samples.length; i++) {
          this.skeleton.setToSetupPose();
          this.animationState.setAnimation(0, animList[0].name, false);
          this.animationState.update(samples[i]);
          this.animationState.apply(this.skeleton);
          this._updateWorldTransform(samples[i], true);
          var sb = this._getBoundsSafe();
          if (isFinite(sb.size.x) && sb.size.x > 0 && isFinite(sb.size.y) && sb.size.y > 0) {
            minX = Math.min(minX, sb.offset.x);
            minY = Math.min(minY, sb.offset.y);
            maxX = Math.max(maxX, sb.offset.x + sb.size.x);
            maxY = Math.max(maxY, sb.offset.y + sb.size.y);
          }
        }
        this.animationState.clearTracks();
        this.skeleton.setToSetupPose();
        this._updateWorldTransform(0, true);
      }
      if (isFinite(minX) && maxX > minX && maxY > minY) {
        b = {
          offset: { x: minX, y: minY },
          size: { x: maxX - minX, y: maxY - minY }
        };
        valid = true;
      }
    }

    if (!valid) {
      var sw = (this.skeletonData.width && this.skeletonData.width > 1) ? this.skeletonData.width : 300;
      var sh = (this.skeletonData.height && this.skeletonData.height > 1) ? this.skeletonData.height : 300;
      b = {
        offset: { x: this.skeletonData.x || (-sw / 2), y: this.skeletonData.y || 0 },
        size: { x: sw, y: sh }
      };
    }

    return b;
  };

  SpinePreviewEngine.prototype.setSkins = function (skinNames) {
    if (!this.skeleton || !this.skeletonData) return;
    var list = Array.isArray(skinNames) ? skinNames.filter(Boolean) : (skinNames ? [skinNames] : []);
    this.selectedSkins = list.slice();

    if (list.length === 0) {
      this.skeleton.setSkin(null);
      this.skeleton.setSlotsToSetupPose();
      this._updateWorldTransform(0, false);
      return;
    }

    if (list.length === 1 || !this.spine.Skin || typeof this.spine.Skin.prototype.addSkin !== 'function') {
      var single = this.skeletonData.findSkin(list[0]);
      if (single) {
        this.skeleton.setSkin(single);
        this.skeleton.setSlotsToSetupPose();
      }
    } else {
      var combined = new this.spine.Skin('__combined__');
      for (var i = 0; i < list.length; i++) {
        var sk = this.skeletonData.findSkin(list[i]);
        if (sk) combined.addSkin(sk);
      }
      this.skeleton.setSkin(combined);
      this.skeleton.setSlotsToSetupPose();
    }
    this._applyInspectorOverrides();
    this._updateWorldTransform(0, false);
    if (this.callbacks.onInspectorTick) {
      this.callbacks.onInspectorTick();
    }
  };

  SpinePreviewEngine.prototype.playAnimation = function (name, useMix) {
    if (!this.skeleton || !this.animationState) return;
    if (!name) {
      this.currentAnimation = '';
      this.duration = 0;
      this.currentTime = 0;
      this.animationState.clearTracks();
      this.skeleton.setToSetupPose();
      this._updateWorldTransform(0, true);
      return;
    }

    var animObj = this.skeletonData.findAnimation(name);
    if (!animObj) return;

    this.currentAnimation = name;
    this.duration = animObj.duration || 0;
    this.currentTime = 0;

    if (!useMix) {
      this.animationState.clearTracks();
      this.skeleton.setToSetupPose();
      this._applyFlip();
    }

    var entry = this.animationState.setAnimation(0, name, this.options.loop);
    if (entry && !useMix) {
      entry.mixDuration = 0;
    }
    this.animationState.apply(this.skeleton);
    this._applyInspectorOverrides();
    this._updateWorldTransform(0, !useMix);

    if (this.callbacks.onTimeUpdate) {
      this.callbacks.onTimeUpdate(0, this.duration);
    }
    if (this.callbacks.onInspectorTick) {
      this.callbacks.onInspectorTick();
    }
  };

  SpinePreviewEngine.prototype.setPlaying = function (isPlaying) {
    this.playing = !!isPlaying;
    this._lastFrameTime = performance.now() / 1000;
  };

  SpinePreviewEngine.prototype.seek = function (targetTime) {
    if (!this.skeleton || !this.animationState || !this.currentAnimation) return;
    var dur = this.duration || 0;
    var clamped = Math.max(0, dur > 0 ? Math.min(targetTime, dur) : 0);

    var entry = this.animationState.getCurrent(0);
    if (!entry) {
      entry = this.animationState.setAnimation(0, this.currentAnimation, this.options.loop);
      if (entry) entry.mixDuration = 0;
    }
    if (entry) {
      entry.trackTime = clamped;
      this.skeleton.setToSetupPose();
      this._applyFlip();
      this.animationState.apply(this.skeleton);
      this._applyInspectorOverrides();
      this._updateWorldTransform(0, false);
      this.currentTime = clamped;
      if (this.callbacks.onTimeUpdate) {
        this.callbacks.onTimeUpdate(this.currentTime, this.duration);
      }
      if (this.callbacks.onInspectorTick) {
        this.callbacks.onInspectorTick();
      }
    }
  };

  SpinePreviewEngine.prototype.stepFrame = function (deltaFrames, fps) {
    var rate = fps || 30;
    this.setPlaying(false);
    var curFrame = Math.round((this.currentTime || 0) * rate);
    var maxFrame = this.duration > 0 ? Math.round(this.duration * rate) : 0;
    var nextFrame = curFrame + (deltaFrames || 1);
    if (this.duration > 0) {
      if (nextFrame < 0) nextFrame = maxFrame;
      else if (nextFrame > maxFrame) nextFrame = 0;
    } else {
      nextFrame = 0;
    }
    var next = Math.min(this.duration || 0, Math.max(0, nextFrame / rate));
    this.seek(next);
  };

  SpinePreviewEngine.prototype.setOption = function (key, value) {
    this.options[key] = value;

    if (key === 'timeScale' && this.animationState) {
      this.animationState.timeScale = parseFloat(value) || 0;
    } else if (key === 'defaultMix' && this.animationStateData) {
      this.animationStateData.defaultMix = Math.max(0, parseFloat(value) || 0);
    } else if (key === 'loop' && this.animationState) {
      var cur = this.animationState.getCurrent(0);
      if (cur) cur.loop = !!value;
      if (value && this.currentAnimation && !this.playing) {
        // Keep current frame
      } else if (value && this.currentAnimation && cur && cur.trackTime >= cur.animationEnd) {
        this.playAnimation(this.currentAnimation, false);
      }
    } else if (key === 'flipX' || key === 'flipY') {
      this._applyFlip();
      this._updateWorldTransform(0, false);
    } else if (key === 'premultipliedAlpha' && this.isV43) {
      // Spine 4.3 stores PMA per GLTexture and re-uploads with UNPACK_PREMULTIPLY_ALPHA_WEBGL = !pma
      for (var i = 0; i < this.glTextures.length; i++) {
        this.glTextures[i].pma = !!value;
        this.glTextures[i].update(false);
      }
    }
  };

  SpinePreviewEngine.prototype.resetCamera = function () {
    this.viewScale = 1.0;
    this.panX = 0;
    this.panY = 0;
    if (this.callbacks.onCameraChange) {
      this.callbacks.onCameraChange(this.viewScale, this.panX, this.panY);
    }
  };

  SpinePreviewEngine.prototype.setViewScale = function (scale, pivotClientX, pivotClientY) {
    var clamped = Math.max(0.05, Math.min(20, scale));
    if (typeof pivotClientX === 'number' && typeof pivotClientY === 'number' && this.canvas) {
      // Zoom smoothly around cursor position
      var rect = this.canvas.getBoundingClientRect();
      var cx = pivotClientX - rect.left - rect.width / 2;
      var cy = pivotClientY - rect.top - rect.height / 2;
      var ratio = clamped / this.viewScale;
      this.panX = cx - (cx - this.panX) * ratio;
      this.panY = cy - (cy - this.panY) * ratio;
    }
    this.viewScale = Math.round(clamped * 1000) / 1000;
    if (this.callbacks.onCameraChange) {
      this.callbacks.onCameraChange(this.viewScale, this.panX, this.panY);
    }
  };

  SpinePreviewEngine.prototype.panBy = function (dx, dy) {
    this.panX += dx;
    this.panY += dy;
    if (this.callbacks.onCameraChange) {
      this.callbacks.onCameraChange(this.viewScale, this.panX, this.panY);
    }
  };

  SpinePreviewEngine.prototype.capturePngDataUrl = function () {
    this._renderFrame(0);
    return this.canvas.toDataURL('image/png');
  };

  SpinePreviewEngine.prototype._resizeAndUpdateMvp = function () {
    var canvas = this.canvas;
    var gl = this.gl;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = Math.max(1, canvas.clientWidth);
    var cssH = Math.max(1, canvas.clientHeight);
    var targetW = Math.round(cssW * dpr);
    var targetH = Math.round(cssH * dpr);

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    gl.viewport(0, 0, targetW, targetH);

    if (!this.mvp) return { worldScale: 1, x: 0, y: 0, width: cssW, height: cssH };

    var activeBounds = this.externalBounds || this.bounds;
    var centerX = (activeBounds.offset.x + activeBounds.size.x / 2) || 0;
    var centerY = (activeBounds.offset.y + activeBounds.size.y / 2) || 0;

    var ratioX = activeBounds.size.x / cssW;
    var ratioY = activeBounds.size.y / cssH;
    var baseScale = Math.max(ratioX, ratioY) * 1.25;
    if (!isFinite(baseScale) || baseScale <= 0) baseScale = 1;
    this.baseWorldScale = baseScale;

    var worldScale = baseScale / this.viewScale;
    var width = cssW * worldScale;
    var height = cssH * worldScale;
    var x = (centerX - width / 2) - (this.panX * worldScale);
    var y = (centerY - height / 2) + (this.panY * worldScale);

    this.mvp.ortho2d(x, y, width, height);
    return { worldScale: worldScale, x: x, y: y, width: width, height: height, dpr: dpr };
  };

  SpinePreviewEngine.prototype._drawBackground = function () {
    var gl = this.gl;
    if (this.options.bgMode === 'checker') {
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.checkerRenderer.draw(14 * dpr, [0.16, 0.17, 0.20], [0.21, 0.22, 0.26]);
    } else {
      var rgb = hexToRgb01(this.options.bgColor);
      gl.clearColor(rgb[0], rgb[1], rgb[2], 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  };

  SpinePreviewEngine.prototype._drawOriginGrid = function (view) {
    if (!this.debugShader || !this.shapeRenderer || !this.mvp) return;
    var wgl = this.wgl;
    var shapes = this.shapeRenderer;

    this.debugShader.bind();
    this.debugShader.setUniform4x4f(wgl.Shader.MVP_MATRIX, this.mvp.values);
    var gl = this.gl;
    if (typeof shapes.setBlendMode === 'function') {
      if (shapes.setBlendMode.length >= 3) {
        shapes.setBlendMode(gl.SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        shapes.setBlendMode(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
    }
    shapes.begin(this.debugShader);

    // Choose clean grid step based on zoom level
    var rawStep = 60 * view.worldScale;
    var pow10 = Math.pow(10, Math.floor(Math.log10(Math.max(1, rawStep))));
    var step = pow10;
    if (rawStep / pow10 > 5) step = pow10 * 5;
    else if (rawStep / pow10 > 2) step = pow10 * 2;

    var minX = Math.floor(view.x / step) * step;
    var maxX = view.x + view.width;
    var minY = Math.floor(view.y / step) * step;
    var maxY = view.y + view.height;

    shapes.setColorWith(1, 1, 1, 0.08);
    var guard = 0;
    for (var gx = minX; gx <= maxX && guard < 120; gx += step, guard++) {
      if (Math.abs(gx) < 0.001) continue;
      shapes.line(gx, view.y, gx, maxY);
    }
    guard = 0;
    for (var gy = minY; gy <= maxY && guard < 120; gy += step, guard++) {
      if (Math.abs(gy) < 0.001) continue;
      shapes.line(view.x, gy, maxX, gy);
    }

    // Origin X (red) and Y (green) axes
    shapes.setColorWith(0.92, 0.34, 0.34, 0.55);
    shapes.line(view.x, 0, maxX, 0);
    shapes.setColorWith(0.32, 0.82, 0.48, 0.55);
    shapes.line(0, view.y, 0, maxY);

    shapes.end();
    this.debugShader.unbind();
  };

  SpinePreviewEngine.prototype._renderFrame = function (delta) {
    if (this.callbacks && typeof this.callbacks.onBeforeRender === 'function') {
      this.callbacks.onBeforeRender(delta);
    }

    var view = this._resizeAndUpdateMvp();
    this._lastView = view;
    this._drawBackground();

    if (!this.skeleton || !this.shader || !this.batcher || !this.skeletonRenderer) {
      return;
    }

    var wgl = this.wgl;

    if (this.options.drawGrid) {
      this._drawOriginGrid(view);
    }

    if (!this.externalClockSync && this.playing && delta > 0) {
      this._syncBoneSetupOverridesToData();
      this.animationState.update(delta);
      this.skeleton.setToSetupPose();
      this._applyFlip();
      this.animationState.apply(this.skeleton);
      this._applyInspectorOverrides();
      this._updateWorldTransform(delta, false);

      var entry = this.animationState.getCurrent(0);
      if (entry) {
        this.currentTime = entry.getAnimationTime();
        var nowMs = performance.now();
        if (this.callbacks.onTimeUpdate && nowMs - this._lastTimeNotify > 33) {
          this._lastTimeNotify = nowMs;
          this.callbacks.onTimeUpdate(this.currentTime, this.duration);
        }
        if (this.callbacks.onInspectorTick && nowMs - this._lastInspectorNotify > 45) {
          this._lastInspectorNotify = nowMs;
          this.callbacks.onInspectorTick();
        }
      }
    }

    // Temporarily mask hidden/non-solo slots without mutating persistent animation state
    var savedSlotAttachments = this._beginSlotVisibilityMask();

    // Draw Spine skeleton
    this.shader.bind();
    this.shader.setUniformi(wgl.Shader.SAMPLER, 0);
    this.shader.setUniform4x4f(wgl.Shader.MVP_MATRIX, this.mvp.values);

    this.batcher.begin(this.shader);
    if (!this.isV43) {
      this.skeletonRenderer.premultipliedAlpha = !!this.options.premultipliedAlpha;
    }
    this.skeletonRenderer.draw(this.batcher, this.skeleton);
    this.batcher.end();
    this.shader.unbind();

    this._endSlotVisibilityMask(savedSlotAttachments);

    // Draw debug overlays if enabled
    var anyDebug = this.options.drawBones ||
      this.options.drawBoundingBoxes ||
      this.options.drawMeshTriangles ||
      this.options.drawPaths ||
      this.options.drawClipping;

    if (anyDebug && this.debugRenderer && this.debugShader && this.shapeRenderer) {
      this.debugShader.bind();
      this.debugShader.setUniform4x4f(wgl.Shader.MVP_MATRIX, this.mvp.values);

      if (!this.isV43) {
        this.debugRenderer.premultipliedAlpha = !!this.options.premultipliedAlpha;
      }
      this.debugRenderer.drawBones = !!this.options.drawBones;
      this.debugRenderer.drawSkeletonXY = !!this.options.drawBones;
      this.debugRenderer.drawBoundingBoxes = !!this.options.drawBoundingBoxes;
      this.debugRenderer.drawRegionAttachments = !!this.options.drawBoundingBoxes;
      this.debugRenderer.drawMeshHull = !!this.options.drawMeshTriangles;
      this.debugRenderer.drawMeshTriangles = !!this.options.drawMeshTriangles;
      this.debugRenderer.drawPaths = !!this.options.drawPaths;
      if ('drawClipping' in this.debugRenderer) {
        this.debugRenderer.drawClipping = !!this.options.drawClipping;
      }
      if ('scale' in this.debugRenderer) {
        this.debugRenderer.scale = Math.max(0.2, view.worldScale);
      }

      this.shapeRenderer.begin(this.debugShader);
      this.debugRenderer.draw(this.shapeRenderer, this.skeleton);
      this.shapeRenderer.end();
      this.debugShader.unbind();
    }

    // Draw active selection gizmo (Bone axes/wedge or Slot attachment highlight)
    if (this.selectedNode && this.debugShader && this.shapeRenderer) {
      this._drawSelectionOverlay(view);
    }
  };

  SpinePreviewEngine.prototype._renderLoop = function () {
    if (this._disposed || !this.renderEnabled) {
      this._rafId = 0;
      return;
    }
    var now = performance.now() / 1000;
    var delta = Math.min(0.1, Math.max(0, now - this._lastFrameTime));
    this._lastFrameTime = now;

    try {
      this._renderFrame(delta);
    } catch (err) {
      console.error('[SpinePreviewEngine] Render error:', err);
      this.playing = false;
      if (this.callbacks.onError) {
        this.callbacks.onError(err);
      }
    }

    if (!this._disposed && this.renderEnabled) {
      this._rafId = requestAnimationFrame(this._renderBound);
    } else {
      this._rafId = 0;
    }
  };

  SpinePreviewEngine.prototype.destroy = function () {
    this._disposed = true;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this.disposeSkeleton();
  };

  // =========================================================================
  // Cross-Version Inspector Helpers (Spine 3.5 – 4.3), Overrides & Gizmos
  // =========================================================================

  SpinePreviewEngine.prototype.getBoneLocalPose = function (bone) {
    if (!bone) return null;
    return (this.isV43 && bone.pose) ? bone.pose : bone;
  };

  SpinePreviewEngine.prototype.getBoneSetupPose = function (bone) {
    if (!bone || !bone.data) return null;
    return (this.isV43 && bone.data.setupPose) ? bone.data.setupPose : bone.data;
  };

  SpinePreviewEngine.prototype.getBoneWorldPose = function (bone) {
    if (!bone) return null;
    return (this.isV43 && bone.appliedPose) ? bone.appliedPose : bone;
  };

  SpinePreviewEngine.prototype.getSlotSetupColor = function (slot) {
    if (!slot || !slot.data) return null;
    return (this.isV43 && slot.data.setupPose) ? slot.data.setupPose.color : slot.data.color;
  };

  SpinePreviewEngine.prototype.isV4Runtime = function () {
    return !!(this.runtimeVersion && this.runtimeVersion.charAt(0) === '4');
  };

  SpinePreviewEngine.prototype.getSlotActivePose = function (slot) {
    if (!slot) return null;
    return (this.isV43 && slot.appliedPose) ? slot.appliedPose : slot;
  };

  SpinePreviewEngine.prototype.getSlotLocalPose = function (slot) {
    if (!slot) return null;
    return (this.isV43 && slot.pose) ? slot.pose : slot;
  };

  SpinePreviewEngine.prototype.getSlotAttachment = function (slot) {
    if (!slot) return null;
    if (this.isV43 && slot.appliedPose) return slot.appliedPose.attachment || null;
    if (typeof slot.getAttachment === 'function') return slot.getAttachment();
    return slot.attachment || null;
  };

  SpinePreviewEngine.prototype.setSlotAttachmentSafe = function (slot, attachment) {
    if (!slot) return;
    if (this.isV43 && slot.pose) {
      slot.pose.attachment = attachment;
      if (slot.appliedPose) slot.appliedPose.attachment = attachment;
      return;
    }
    if (typeof slot.setAttachment === 'function') {
      slot.setAttachment(attachment);
    } else {
      slot.attachment = attachment;
    }
  };

  SpinePreviewEngine.prototype.setSelectedNode = function (sel) {
    this.selectedNode = sel || null;
  };

  SpinePreviewEngine.prototype.setTransformTool = function (tool) {
    if (tool === 'select' || tool === 'translate' || tool === 'rotate' || tool === 'scale' || tool === 'shear' || tool === 'mesh') {
      this.transformTool = tool;
      this.hoveredGizmoPart = null;
      this.hoveredMeshVertex = -1;
      this.activeMeshDrag = null;
      this.meshMarquee = null;
    }
  };

  /**
   * Resolves the active Bone for transform gizmo manipulation.
   * If a Slot is selected, targets its parent Bone automatically (just like Spine/Cocos).
   */
  SpinePreviewEngine.prototype.getActiveTransformBone = function () {
    if (!this.skeleton || !this.selectedNode) return null;
    if (this.selectedNode.type === 'bone') {
      var b = this.skeleton.bones[this.selectedNode.index];
      return b ? { bone: b, index: this.selectedNode.index } : null;
    }
    if (this.selectedNode.type === 'slot') {
      var sl = this.skeleton.slots[this.selectedNode.index];
      if (sl && sl.bone && sl.bone.data) {
        return { bone: sl.bone, index: sl.bone.data.index };
      }
    }
    return null;
  };

  /**
   * Computes world-space geometry of the active bone's transform gizmo (for rendering & hit-testing).
   */
  SpinePreviewEngine.prototype.getGizmoGeometry = function () {
    if (!this.skeleton || !this._lastView) return null;
    var target = this.getActiveTransformBone();
    if (!target) return null;
    var bone = target.bone;
    var wp = this.getBoneWorldPose(bone);
    if (!wp) return null;

    var px = Math.max(0.5, this._lastView.worldScale);
    var skX = this.skeleton.x || 0;
    var skY = this.skeleton.y || 0;
    var bx = skX + wp.worldX;
    var by = skY + wp.worldY;
    var handleLen = 58 * px;
    var ringRadius = 52 * px;
    var centerRadius = 11 * px;

    // For Position (translate), axes match parent bone's local X/Y so X arrow modifies ONLY bone.x and Y arrow modifies ONLY bone.y!
    // For Scale & Shear, axes match the bone's OWN local X/Y axes!
    var axX, ayX, axY, ayY;
    if (this.transformTool === 'translate') {
      var parentWp = bone.parent ? this.getBoneWorldPose(bone.parent) : null;
      if (parentWp) {
        var plx = Math.hypot(parentWp.a, parentWp.c) || 1;
        var ply = Math.hypot(parentWp.b, parentWp.d) || 1;
        axX = parentWp.a / plx; ayX = parentWp.c / plx;
        axY = parentWp.b / ply; ayY = parentWp.d / ply;
      } else {
        var sx = ('scaleX' in this.skeleton) ? (this.skeleton.scaleX < 0 ? -1 : 1) : (this.skeleton.flipX ? -1 : 1);
        var sy = ('scaleY' in this.skeleton) ? (this.skeleton.scaleY < 0 ? -1 : 1) : (this.skeleton.flipY ? -1 : 1);
        axX = sx; ayX = 0;
        axY = 0; ayY = sy;
      }
    } else {
      var lx = Math.hypot(wp.a, wp.c) || 1;
      var ly = Math.hypot(wp.b, wp.d) || 1;
      axX = wp.a / lx; ayX = wp.c / lx;
      axY = wp.b / ly; ayY = wp.d / ly;
    }

    return {
      bone: bone,
      boneIndex: target.index,
      px: px,
      bx: bx,
      by: by,
      handleLen: handleLen,
      ringRadius: ringRadius,
      centerRadius: centerRadius,
      uX: { x: axX, y: ayX },
      uY: { x: axY, y: ayY },
      tipX: { x: bx + axX * handleLen, y: by + ayX * handleLen },
      tipY: { x: bx + axY * handleLen, y: by + ayY * handleLen }
    };
  };

  function distPointToSegment(px, py, x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1;
    var lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
    var t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  /**
   * Hit-tests the interactive Cocos-style Transform Gizmo handles ('xy' | 'x' | 'y' | 'ring' | null).
   */
  SpinePreviewEngine.prototype.hitTestGizmo = function (clientX, clientY) {
    if (this.transformTool === 'select') return null;
    var g = this.getGizmoGeometry();
    if (!g) return null;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return null;

    var tol = 11 * g.px;
    var dCenter = Math.hypot(pt.x - g.bx, pt.y - g.by);

    if (this.transformTool === 'rotate') {
      if (Math.abs(dCenter - g.ringRadius) <= 13 * g.px) return 'ring';
      if (dCenter <= g.centerRadius * 1.3) return 'ring';
      return null;
    }

    // Center XY / Uniform handle takes priority
    if (dCenter <= g.centerRadius * 1.35) return 'xy';

    // X / Y axis handles (tip + stem)
    var dXTip = Math.hypot(pt.x - g.tipX.x, pt.y - g.tipX.y);
    var dYTip = Math.hypot(pt.x - g.tipY.x, pt.y - g.tipY.y);
    var dXSeg = distPointToSegment(pt.x, pt.y, g.bx, g.by, g.tipX.x, g.tipX.y);
    var dYSeg = distPointToSegment(pt.x, pt.y, g.bx, g.by, g.tipY.x, g.tipY.y);
    var bestX = Math.min(dXTip, dXSeg);
    var bestY = Math.min(dYTip, dYSeg);

    if (bestX <= tol && bestX <= bestY) return 'x';
    if (bestY <= tol) return 'y';
    return null;
  };

  /**
   * Begins an interactive Left-Mouse transform drag on the active bone.
   */
  SpinePreviewEngine.prototype.beginGizmoDrag = function (clientX, clientY, forcedPart) {
    if (this.transformTool === 'select') return null;
    var g = this.getGizmoGeometry();
    if (!g) return null;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return null;

    var lp = this.getBoneLocalPose(g.bone);
    var setup = this.getBoneSetupPose(g.bone);
    if (!lp || !setup) return null;

    var part = forcedPart || this.hitTestGizmo(clientX, clientY);
    if (!part) {
      part = (this.transformTool === 'rotate') ? 'ring' : 'xy';
    }

    // Capture parent 2x2 matrix at drag start (for exact world-to-parent inverse & handedness)
    var pa = 1, pb = 0, pc = 0, pd = 1;
    if (g.bone.parent) {
      var pwp = this.getBoneWorldPose(g.bone.parent);
      if (pwp) { pa = pwp.a; pb = pwp.b; pc = pwp.c; pd = pwp.d; }
    } else {
      pa = ('scaleX' in this.skeleton) ? (this.skeleton.scaleX || 1) : (this.skeleton.flipX ? -1 : 1);
      pd = ('scaleY' in this.skeleton) ? (this.skeleton.scaleY || 1) : (this.skeleton.flipY ? -1 : 1);
    }
    var parentDet = pa * pd - pb * pc;
    if (Math.abs(parentDet) < 1e-6) parentDet = 1;

    var startAng = Math.atan2(pt.y - g.by, pt.x - g.bx) * (180 / Math.PI);
    var prevOverride = this.boneOverrides[g.boneIndex]
      ? Object.assign({}, this.boneOverrides[g.boneIndex])
      : null;

    var animRatioScaleX = Math.abs(setup.scaleX) > 1e-6
      ? (lp.scaleX / setup.scaleX)
      : this._probeAnimBoneScaleRatio(g.boneIndex, 'scaleX');
    var animRatioScaleY = Math.abs(setup.scaleY) > 1e-6
      ? (lp.scaleY / setup.scaleY)
      : this._probeAnimBoneScaleRatio(g.boneIndex, 'scaleY');

    this.activeGizmoDrag = {
      tool: this.transformTool,
      part: part,
      boneIndex: g.boneIndex,
      boneName: g.bone.data.name,
      prevOverride: prevOverride,
      startClientX: clientX,
      startClientY: clientY,
      startWorldX: pt.x,
      startWorldY: pt.y,
      pivotX: g.bx,
      pivotY: g.by,
      px: g.px,
      handleLen: g.handleLen,
      uX: g.uX,
      uY: g.uY,
      pa: pa, pb: pb, pc: pc, pd: pd,
      parentDet: parentDet,
      startX: lp.x,
      startY: lp.y,
      startRotation: lp.rotation,
      startScaleX: lp.scaleX,
      startScaleY: lp.scaleY,
      startShearX: lp.shearX,
      startShearY: lp.shearY,
      animDeltaX: lp.x - setup.x,
      animDeltaY: lp.y - setup.y,
      animDeltaRot: lp.rotation - setup.rotation,
      animRatioScaleX: animRatioScaleX,
      animRatioScaleY: animRatioScaleY,
      animDeltaShearX: lp.shearX - setup.shearX,
      animDeltaShearY: lp.shearY - setup.shearY,
      startAng: startAng,
      lastAng: startAng,
      accumAng: 0,
      curAng: startAng,
      changed: false
    };
    return this.activeGizmoDrag;
  };

  /**
   * Updates the active bone transform live during Left-Mouse drag.
   * Stores exact Setup Pose values in boneOverrides so Editor playback and Exported JSON match 100%.
   */
  SpinePreviewEngine.prototype.updateGizmoDrag = function (clientX, clientY, snapKey) {
    var d = this.activeGizmoDrag;
    if (!d || !this.skeleton) return '';
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return '';

    var dwX = pt.x - d.startWorldX;
    var dwY = pt.y - d.startWorldY;
    var bIdx = d.boneIndex;
    var sign = d.parentDet < 0 ? -1 : 1;

    if (!this.boneOverrides[bIdx]) this.boneOverrides[bIdx] = {};
    var ov = this.boneOverrides[bIdx];
    d.changed = true;
    var readout = '';

    if (d.tool === 'translate') {
      // Exact world-to-parent-local inverse transform
      var dlx = (dwX * d.pd - dwY * d.pb) / d.parentDet;
      var dly = (dwY * d.pa - dwX * d.pc) / d.parentDet;
      var nx = d.startX + (d.part === 'y' ? 0 : dlx);
      var ny = d.startY + (d.part === 'x' ? 0 : dly);
      if (snapKey) {
        if (d.part !== 'y') nx = Math.round(nx / 5) * 5;
        if (d.part !== 'x') ny = Math.round(ny / 5) * 5;
      }
      if (d.part !== 'y') ov.x = Math.round((nx - d.animDeltaX) * 1000) / 1000;
      if (d.part !== 'x') ov.y = Math.round((ny - d.animDeltaY) * 1000) / 1000;
      readout = 'Pos (' + (d.part.toUpperCase()) + '): ' + nx.toFixed(1) + ', ' + ny.toFixed(1);
    } else if (d.tool === 'rotate') {
      var curAng = Math.atan2(pt.y - d.pivotY, pt.x - d.pivotX) * (180 / Math.PI);
      var step = curAng - d.lastAng;
      if (step > 180) step -= 360;
      if (step < -180) step += 360;
      d.accumAng += step;
      d.lastAng = curAng;
      d.curAng = curAng;
      var nr = d.startRotation + d.accumAng * sign;
      if (snapKey) nr = Math.round(nr / 15) * 15;
      ov.rotation = Math.round((nr - d.animDeltaRot) * 1000) / 1000;
      readout = 'Rot: ' + nr.toFixed(1) + '°' + (snapKey ? ' (15° snap)' : '');
    } else if (d.tool === 'scale') {
      var baseStep = Math.max(12, d.handleLen);
      var sx = d.startScaleX;
      var sy = d.startScaleY;
      if (d.part === 'x') {
        var projX = dwX * d.uX.x + dwY * d.uX.y;
        sx = d.startScaleX + (projX / baseStep) * Math.max(0.5, Math.abs(d.startScaleX));
        if (snapKey) sx = Math.round(sx * 10) / 10;
        var setupSx = Math.abs(d.animRatioScaleX) > 1e-6 ? (sx / d.animRatioScaleX) : sx;
        ov.scaleX = Math.round(setupSx * 10000) / 10000;
      } else if (d.part === 'y') {
        var projY = dwX * d.uY.x + dwY * d.uY.y;
        sy = d.startScaleY + (projY / baseStep) * Math.max(0.5, Math.abs(d.startScaleY));
        if (snapKey) sy = Math.round(sy * 10) / 10;
        var setupSy = Math.abs(d.animRatioScaleY) > 1e-6 ? (sy / d.animRatioScaleY) : sy;
        ov.scaleY = Math.round(setupSy * 10000) / 10000;
      } else {
        // Uniform scale from horizontal/upward screen drag
        var screenDelta = ((clientX - d.startClientX) - (clientY - d.startClientY)) / 140;
        var factor = Math.max(0.05, 1 + screenDelta);
        sx = (Math.abs(d.startScaleX) < 0.01 ? screenDelta : d.startScaleX * factor);
        sy = (Math.abs(d.startScaleY) < 0.01 ? screenDelta : d.startScaleY * factor);
        if (snapKey) {
          sx = Math.round(sx * 10) / 10;
          sy = Math.round(sy * 10) / 10;
        }
        var uSx = Math.abs(d.animRatioScaleX) > 1e-6 ? (sx / d.animRatioScaleX) : sx;
        var uSy = Math.abs(d.animRatioScaleY) > 1e-6 ? (sy / d.animRatioScaleY) : sy;
        ov.scaleX = Math.round(uSx * 10000) / 10000;
        ov.scaleY = Math.round(uSy * 10000) / 10000;
      }
      readout = 'Scale (' + (d.part === 'xy' ? 'UNI' : d.part.toUpperCase()) + '): ' + sx.toFixed(2) + ', ' + sy.toFixed(2);
    } else if (d.tool === 'shear') {
      var shx = d.startShearX;
      var shy = d.startShearY;
      if (d.part === 'x') {
        var pX = (dwX * d.uY.x + dwY * d.uY.y) / Math.max(10, d.handleLen) * 55;
        shx = d.startShearX + pX;
        if (snapKey) shx = Math.round(shx / 5) * 5;
        ov.shearX = Math.round((shx - d.animDeltaShearX) * 1000) / 1000;
      } else if (d.part === 'y') {
        var pY = -(dwX * d.uX.x + dwY * d.uX.y) / Math.max(10, d.handleLen) * 55;
        shy = d.startShearY + pY;
        if (snapKey) shy = Math.round(shy / 5) * 5;
        ov.shearY = Math.round((shy - d.animDeltaShearY) * 1000) / 1000;
      } else {
        shx = d.startShearX + (clientX - d.startClientX) * 0.45;
        shy = d.startShearY - (clientY - d.startClientY) * 0.45;
        if (snapKey) {
          shx = Math.round(shx / 5) * 5;
          shy = Math.round(shy / 5) * 5;
        }
        ov.shearX = Math.round((shx - d.animDeltaShearX) * 1000) / 1000;
        ov.shearY = Math.round((shy - d.animDeltaShearY) * 1000) / 1000;
      }
      readout = 'Shear (' + d.part.toUpperCase() + '): ' + shx.toFixed(1) + '°, ' + shy.toFixed(1) + '°';
    }

    this._reapplyCurrentPose();
    this._notifyChanges();
    return readout;
  };

  SpinePreviewEngine.prototype.endGizmoDrag = function () {
    var d = this.activeGizmoDrag;
    this.activeGizmoDrag = null;
    return d;
  };

  SpinePreviewEngine.prototype._notifyChanges = function () {
    if (this.callbacks.onChangesUpdate) {
      this.callbacks.onChangesUpdate();
    }
  };

  SpinePreviewEngine.prototype.setSlotHidden = function (slotIndex, hidden) {
    if (hidden) this.hiddenSlots[slotIndex] = true;
    else delete this.hiddenSlots[slotIndex];
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.isSlotVisible = function (slotIndex) {
    if (this.soloSlotIndex >= 0) return this.soloSlotIndex === slotIndex;
    return !this.hiddenSlots[slotIndex];
  };

  SpinePreviewEngine.prototype.setSoloSlot = function (slotIndex) {
    this.soloSlotIndex = (this.soloSlotIndex === slotIndex) ? -1 : slotIndex;
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.resetSlotVisibility = function () {
    this.hiddenSlots = {};
    this.soloSlotIndex = -1;
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.hasHiddenOrSoloSlots = function () {
    return this.soloSlotIndex >= 0 || Object.keys(this.hiddenSlots).length > 0;
  };

  SpinePreviewEngine.prototype._captureOriginalBoneSetup = function () {
    this.originalBoneSetup = {};
    if (!this.skeleton || !this.skeleton.bones) return;
    for (var i = 0; i < this.skeleton.bones.length; i++) {
      var s = this.getBoneSetupPose(this.skeleton.bones[i]);
      if (!s) continue;
      this.originalBoneSetup[i] = {
        x: s.x || 0,
        y: s.y || 0,
        rotation: s.rotation || 0,
        scaleX: typeof s.scaleX === 'number' ? s.scaleX : 1,
        scaleY: typeof s.scaleY === 'number' ? s.scaleY : 1,
        shearX: s.shearX || 0,
        shearY: s.shearY || 0
      };
    }
  };

  SpinePreviewEngine.prototype.getOriginalBoneSetup = function (boneIndex) {
    if (this.originalBoneSetup && this.originalBoneSetup[boneIndex]) {
      return this.originalBoneSetup[boneIndex];
    }
    var bone = this.skeleton && this.skeleton.bones && this.skeleton.bones[boneIndex];
    var s = bone ? this.getBoneSetupPose(bone) : null;
    if (!s) return { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0 };
    return {
      x: s.x || 0, y: s.y || 0, rotation: s.rotation || 0,
      scaleX: typeof s.scaleX === 'number' ? s.scaleX : 1,
      scaleY: typeof s.scaleY === 'number' ? s.scaleY : 1,
      shearX: s.shearX || 0, shearY: s.shearY || 0
    };
  };

  SpinePreviewEngine.prototype._syncBoneSetupOverridesToData = function () {
    if (!this.skeleton || !this.skeleton.bones) return;
    var bones = this.skeleton.bones;
    for (var i = 0; i < bones.length; i++) {
      var orig = this.originalBoneSetup[i];
      if (!orig) continue;
      var setup = this.getBoneSetupPose(bones[i]);
      if (!setup) continue;
      var ov = this.boneOverrides[i];
      setup.x = (ov && typeof ov.x === 'number') ? ov.x : orig.x;
      setup.y = (ov && typeof ov.y === 'number') ? ov.y : orig.y;
      setup.rotation = (ov && typeof ov.rotation === 'number') ? ov.rotation : orig.rotation;
      setup.scaleX = (ov && typeof ov.scaleX === 'number') ? ov.scaleX : orig.scaleX;
      setup.scaleY = (ov && typeof ov.scaleY === 'number') ? ov.scaleY : orig.scaleY;
      setup.shearX = (ov && typeof ov.shearX === 'number') ? ov.shearX : orig.shearX;
      setup.shearY = (ov && typeof ov.shearY === 'number') ? ov.shearY : orig.shearY;
    }
  };

  SpinePreviewEngine.prototype._probeAnimBoneScaleRatio = function (boneIndex, prop) {
    if (!this.skeleton || !this.skeleton.bones[boneIndex]) return 1;
    if (!this.animationState || !this.currentAnimation) return 1;
    var bone = this.skeleton.bones[boneIndex];
    var setup = this.getBoneSetupPose(bone);
    var lp = this.getBoneLocalPose(bone);
    if (!setup || !lp) return 1;
    var savedSetup = setup[prop];
    var savedLive = lp[prop];
    setup[prop] = 1;
    lp[prop] = 1;
    this.animationState.apply(this.skeleton);
    var ratio = lp[prop];
    setup[prop] = savedSetup;
    lp[prop] = savedLive;
    return isFinite(ratio) ? ratio : 1;
  };

  /**
   * Sets a Bone override from a desired LIVE local value at the current animation frame.
   * Converts into the exact Setup Pose value so Editor playback and Exported JSON are 100% identical!
   */
  SpinePreviewEngine.prototype.setBoneOverride = function (boneIndex, prop, value) {
    if (!this.skeleton || !this.skeleton.bones[boneIndex]) return;
    var bone = this.skeleton.bones[boneIndex];
    var lp = this.getBoneLocalPose(bone);
    var setup = this.getBoneSetupPose(bone);
    var setupVal = value;
    if (lp && setup) {
      if (prop === 'scaleX' || prop === 'scaleY') {
        var animRatio = Math.abs(setup[prop]) > 1e-6
          ? (lp[prop] / setup[prop])
          : this._probeAnimBoneScaleRatio(boneIndex, prop);
        setupVal = Math.abs(animRatio) > 1e-6 ? (value / animRatio) : value;
      } else if (prop === 'x' || prop === 'y' || prop === 'rotation' || prop === 'shearX' || prop === 'shearY') {
        var animDelta = lp[prop] - setup[prop];
        setupVal = value - animDelta;
      }
    }
    this.setBoneSetupOverride(boneIndex, prop, Math.round(setupVal * 10000) / 10000);
  };

  /**
   * Directly sets a Bone's Setup Pose override property.
   */
  SpinePreviewEngine.prototype.setBoneSetupOverride = function (boneIndex, prop, setupValue) {
    if (!this.skeleton || !this.skeleton.bones[boneIndex]) return;
    if (!this.boneOverrides[boneIndex]) this.boneOverrides[boneIndex] = {};
    this.boneOverrides[boneIndex][prop] = setupValue;
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.resetBoneOverride = function (boneIndex) {
    delete this.boneOverrides[boneIndex];
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.setSlotOverride = function (slotIndex, patch) {
    if (!this.skeleton || !this.skeleton.slots[slotIndex]) return;
    if (!this.slotOverrides[slotIndex]) this.slotOverrides[slotIndex] = {};
    var target = this.slotOverrides[slotIndex];
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) {
        target[k] = patch[k];
      }
    }
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.resetSlotOverride = function (slotIndex) {
    delete this.slotOverrides[slotIndex];
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.resetAllOverrides = function () {
    this.boneOverrides = {};
    this.slotOverrides = {};
    this.drawOrderOverride = null;
    this.meshOverrides = {};
    this._restoreAllConvertedMeshes();
    this.meshSelection = { slotIndex: -1, vertices: {} };
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.hasAnyOverrides = function () {
    return Object.keys(this.boneOverrides).length > 0 ||
      Object.keys(this.slotOverrides).length > 0 ||
      this.drawOrderOverride !== null ||
      Object.keys(this.meshOverrides).length > 0 ||
      Object.keys(this.meshConvertedAttachments).length > 0;
  };

  // =========================================================================
  // Cross-Version Draw Order Helpers & Live Reordering (Spine 3.5 – 4.3)
  // =========================================================================

  SpinePreviewEngine.prototype.getDrawOrderSlots = function () {
    if (!this.skeleton) return [];
    var d = this.skeleton.drawOrder;
    if (Array.isArray(d)) return d;
    if (d && Array.isArray(d.appliedPose)) return d.appliedPose;
    if (d && Array.isArray(d.pose)) return d.pose;
    return this.skeleton.slots || [];
  };

  SpinePreviewEngine.prototype.getDrawOrderIndices = function () {
    if (!this.skeleton) return [];
    var slots = this.skeleton.slots || [];
    var list = this.getDrawOrderSlots();
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var sl = list[i];
      var idx = (sl && sl.data && typeof sl.data.index === 'number') ? sl.data.index : slots.indexOf(sl);
      out.push(idx);
    }
    return out;
  };

  SpinePreviewEngine.prototype.setDrawOrderIndicesOnSkeleton = function (orderIndices) {
    if (!this.skeleton || !Array.isArray(orderIndices)) return;
    var slots = this.skeleton.slots || [];
    if (orderIndices.length !== slots.length) return;
    var d = this.skeleton.drawOrder;
    if (Array.isArray(d)) {
      for (var i = 0; i < orderIndices.length; i++) {
        d[i] = slots[orderIndices[i]];
      }
    } else if (d && (Array.isArray(d.pose) || Array.isArray(d.appliedPose))) {
      for (var j = 0; j < orderIndices.length; j++) {
        var sl = slots[orderIndices[j]];
        if (Array.isArray(d.pose)) d.pose[j] = sl;
        if (Array.isArray(d.appliedPose)) d.appliedPose[j] = sl;
      }
    }
  };

  SpinePreviewEngine.prototype.hasDrawOrderOverride = function () {
    return Array.isArray(this.drawOrderOverride);
  };

  SpinePreviewEngine.prototype.setDrawOrderOverride = function (orderIndices) {
    if (!this.skeleton || !Array.isArray(orderIndices)) return false;
    var slots = this.skeleton.slots || [];
    if (orderIndices.length !== slots.length) return false;
    // Check if matches setup pose identity order when no animation drawOrder exists
    this.drawOrderOverride = orderIndices.slice();
    this._reapplyCurrentPose();
    this._notifyChanges();
    return true;
  };

  SpinePreviewEngine.prototype.resetDrawOrderOverride = function () {
    this.drawOrderOverride = null;
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.computeMovedDrawOrder = function (slotIndex, targetDrawPos) {
    if (!this.skeleton) return null;
    var order = this.getDrawOrderIndices();
    var oldPos = order.indexOf(slotIndex);
    if (oldPos < 0) return null;
    var clamped = Math.max(0, Math.min(order.length - 1, Math.round(targetDrawPos)));
    if (clamped === oldPos) return { order: order, oldPos: oldPos, newPos: clamped, changed: false };
    var next = order.slice();
    next.splice(oldPos, 1);
    next.splice(clamped, 0, slotIndex);
    return { order: next, oldPos: oldPos, newPos: clamped, changed: true };
  };

  // =========================================================================
  // Cross-Version Mesh Deform Helpers & Interactive Mesh Editing (3.5 – 4.3)
  // =========================================================================

  SpinePreviewEngine.prototype.isMeshAttachment = function (att) {
    if (!att) return false;
    if (this.spine && this.spine.MeshAttachment && att instanceof this.spine.MeshAttachment) return true;
    return !!(att.triangles && (att.uvs || att.regionUVs) && att.worldVerticesLength > 0);
  };

  SpinePreviewEngine.prototype.isRegionAttachment = function (att) {
    if (!att) return false;
    if (this.spine && this.spine.RegionAttachment && att instanceof this.spine.RegionAttachment) return true;
    return !!(att.region && !att.triangles && typeof att.width === 'number');
  };

  SpinePreviewEngine.prototype.getSlotDeformArray = function (slot) {
    if (!slot) return [];
    if (this.isV43) {
      if (slot.appliedPose && Array.isArray(slot.appliedPose.deform)) return slot.appliedPose.deform;
      if (slot.pose && Array.isArray(slot.pose.deform)) return slot.pose.deform;
      return [];
    }
    if (Array.isArray(slot.deform)) return slot.deform;
    if (Array.isArray(slot.attachmentVertices)) return slot.attachmentVertices;
    return [];
  };

  SpinePreviewEngine.prototype.setSlotDeformArray = function (slot, values) {
    if (!slot) return;
    var copyInto = function (target) {
      if (!Array.isArray(target)) return;
      target.length = values ? values.length : 0;
      if (values) {
        for (var i = 0; i < values.length; i++) target[i] = values[i];
      }
    };
    if (this.isV43) {
      if (slot.pose && Array.isArray(slot.pose.deform)) copyInto(slot.pose.deform);
      if (slot.appliedPose && slot.appliedPose !== slot.pose && Array.isArray(slot.appliedPose.deform)) {
        copyInto(slot.appliedPose.deform);
      }
      return;
    }
    if (Array.isArray(slot.deform)) {
      copyInto(slot.deform);
    } else if (Array.isArray(slot.attachmentVertices)) {
      copyInto(slot.attachmentVertices);
    }
  };

  SpinePreviewEngine.prototype.getMeshDeformTargetAttachment = function (att) {
    if (!att) return null;
    if (att.timelineAttachment) return att.timelineAttachment;
    if (att.deformAttachment) return att.deformAttachment;
    if (att.sourceMesh) return att.sourceMesh;
    if (att.parentMesh) return att.parentMesh;
    return att;
  };

  SpinePreviewEngine.prototype.getMeshDeformLength = function (att) {
    if (!att) return 0;
    if (!att.bones) return att.worldVerticesLength || (att.vertices ? att.vertices.length : 0);
    // Weighted mesh: vertices array stores [vx, vy, weight] per influence -> deform stores [dx, dy] per influence
    return att.vertices ? Math.floor(att.vertices.length / 3) * 2 : 0;
  };

  /**
   * Builds per-vertex mapping from vertex index `vi` (0..N-1) to its bone influences
   * and indices inside `att.vertices` & `slot.deform`.
   */
  SpinePreviewEngine.prototype.getMeshVertexWeightMap = function (att) {
    if (!att || !att.worldVerticesLength) return [];
    var nVerts = att.worldVerticesLength >> 1;
    var map = new Array(nVerts);
    if (!att.bones) {
      for (var i = 0; i < nVerts; i++) {
        map[i] = { weighted: false, deformOffset: i * 2 };
      }
      return map;
    }
    var bones = att.bones;
    var verts = att.vertices || [];
    var v = 0;
    var skip = 0;
    for (var vi = 0; vi < nVerts; vi++) {
      var count = bones[v++] || 0;
      var influences = [];
      var sumW = 0;
      for (var k = 0; k < count; k++, v++, skip++) {
        var bIdx = bones[v];
        var w = verts[skip * 3 + 2] || 0;
        sumW += w;
        influences.push({
          boneIndex: bIdx,
          vertOffset: skip * 3,
          deformOffset: skip * 2,
          weight: w
        });
      }
      map[vi] = { weighted: true, influences: influences, sumWeight: sumW || 1 };
    }
    return map;
  };

  /**
   * Resolves the currently active MeshAttachment slot for mesh editing.
   * Priority: selected slot (if mesh) -> first visible mesh slot on selected bone -> null.
   */
  SpinePreviewEngine.prototype.getActiveMeshTarget = function () {
    if (!this.skeleton || !this.selectedNode) return null;
    var slots = this.skeleton.slots || [];
    if (this.selectedNode.type === 'slot') {
      var sl = slots[this.selectedNode.index];
      var att = sl ? this.getSlotAttachment(sl) : null;
      if (sl && this.isMeshAttachment(att)) {
        return {
          slot: sl,
          slotIndex: this.selectedNode.index,
          attachment: att,
          deformAttachment: this.getMeshDeformTargetAttachment(att),
          isWeighted: !!att.bones,
          vertexCount: (att.worldVerticesLength || 0) >> 1,
          hullCount: (att.hullLength || 0) >> 1
        };
      }
      return null;
    }
    if (this.selectedNode.type === 'bone') {
      var bIdx = this.selectedNode.index;
      for (var i = 0; i < slots.length; i++) {
        var s = slots[i];
        if (!s || !s.bone || !s.bone.data || s.bone.data.index !== bIdx) continue;
        if (!this.isSlotVisible(i)) continue;
        var a = this.getSlotAttachment(s);
        if (this.isMeshAttachment(a)) {
          return {
            slot: s,
            slotIndex: i,
            attachment: a,
            deformAttachment: this.getMeshDeformTargetAttachment(a),
            isWeighted: !!a.bones,
            vertexCount: (a.worldVerticesLength || 0) >> 1,
            hullCount: (a.hullLength || 0) >> 1
          };
        }
      }
    }
    return null;
  };

  SpinePreviewEngine.prototype.findFirstVisibleMeshSlot = function () {
    if (!this.skeleton) return null;
    var drawOrder = this.getDrawOrderSlots();
    var slots = this.skeleton.slots || [];
    for (var i = drawOrder.length - 1; i >= 0; i--) {
      var sl = drawOrder[i];
      var sIdx = (sl && sl.data && typeof sl.data.index === 'number') ? sl.data.index : slots.indexOf(sl);
      if (!this.isSlotVisible(sIdx)) continue;
      var att = this.getSlotAttachment(sl);
      if (this.isMeshAttachment(att)) {
        return { type: 'slot', index: sIdx, name: sl.data.name };
      }
    }
    return null;
  };

  /**
   * Returns a fresh Float32Array of length `att.worldVerticesLength` with all vertex world [x, y] positions.
   */
  SpinePreviewEngine.prototype.getMeshWorldVertices = function (slot, att) {
    if (!this.skeleton || !slot || !att || !att.worldVerticesLength) return null;
    var len = att.worldVerticesLength;
    var out = new Float32Array(len);
    try {
      if (this.isV43) {
        att.computeWorldVertices(this.skeleton, slot, 0, len, out, 0, 2);
      } else {
        att.computeWorldVertices(slot, 0, len, out, 0, 2);
      }
    } catch (_) {
      return null;
    }
    var skX = this.skeleton.x || 0;
    var skY = this.skeleton.y || 0;
    if (skX !== 0 || skY !== 0) {
      for (var i = 0; i < len; i += 2) {
        out[i] += skX;
        out[i + 1] += skY;
      }
    }
    return out;
  };

  /**
   * Returns a full-length base deform array representing the slot's current deform state.
   * For unweighted meshes, empty deform means setup `att.vertices`.
   * For weighted meshes, empty deform means all zeros (`length = (att.vertices.length / 3) * 2`).
   */
  SpinePreviewEngine.prototype.getCurrentFullDeformArray = function (slot, att) {
    var expectedLen = this.getMeshDeformLength(att);
    var cur = this.getSlotDeformArray(slot);
    if (cur && cur.length === expectedLen) {
      var copy = new Array(expectedLen);
      for (var i = 0; i < expectedLen; i++) copy[i] = cur[i];
      return copy;
    }
    if (!att.bones) {
      var setup = new Array(expectedLen);
      for (var j = 0; j < expectedLen; j++) setup[j] = att.vertices[j] || 0;
      return setup;
    }
    var zeros = new Array(expectedLen);
    for (var z = 0; z < expectedLen; z++) zeros[z] = 0;
    return zeros;
  };

  /**
   * Applies a map of world-space deltas `{ [vertexIndex]: { dx, dy } }` onto `baseDeform`
   * using exact inverse bone matrices (works identically for unweighted AND weighted meshes!).
   */
  SpinePreviewEngine.prototype.applyWorldDeltasToDeform = function (slot, att, baseDeform, deltaByVertex) {
    if (!this.skeleton || !slot || !att || !baseDeform) return null;
    var next = baseDeform.slice();
    var wMap = this.getMeshVertexWeightMap(att);
    var bones = this.skeleton.bones || [];
    var slotBoneWp = this.getBoneWorldPose(slot.bone);

    var invTransform = function (wp, dwX, dwY) {
      if (!wp) return [dwX, dwY];
      var det = wp.a * wp.d - wp.b * wp.c;
      if (Math.abs(det) < 1e-6) return [0, 0];
      return [
        (dwX * wp.d - dwY * wp.b) / det,
        (dwY * wp.a - dwX * wp.c) / det
      ];
    };

    var vKeys = Object.keys(deltaByVertex);
    for (var k = 0; k < vKeys.length; k++) {
      var vi = parseInt(vKeys[k], 10);
      var d = deltaByVertex[vKeys[k]];
      if (!d || (Math.abs(d.dx) < 1e-6 && Math.abs(d.dy) < 1e-6)) continue;
      var info = wMap[vi];
      if (!info) continue;

      if (!info.weighted) {
        var dl = invTransform(slotBoneWp, d.dx, d.dy);
        next[info.deformOffset] = (next[info.deformOffset] || 0) + dl[0];
        next[info.deformOffset + 1] = (next[info.deformOffset + 1] || 0) + dl[1];
      } else {
        var scaleW = Math.abs(info.sumWeight) > 1e-6 ? (1 / info.sumWeight) : 1;
        var sdx = d.dx * scaleW;
        var sdy = d.dy * scaleW;
        for (var j = 0; j < info.influences.length; j++) {
          var inf = info.influences[j];
          var bObj = bones[inf.boneIndex];
          var bWp = this.getBoneWorldPose(bObj);
          var bdl = invTransform(bWp, sdx, sdy);
          next[inf.deformOffset] = (next[inf.deformOffset] || 0) + bdl[0];
          next[inf.deformOffset + 1] = (next[inf.deformOffset + 1] || 0) + bdl[1];
        }
      }
    }
    return next;
  };

  SpinePreviewEngine.prototype.setMeshOverride = function (slotIndex, attachment, deltaArray) {
    if (!this.skeleton || !this.skeleton.slots[slotIndex] || !attachment || !deltaArray) return false;
    var slot = this.skeleton.slots[slotIndex];
    this.meshOverrides[slotIndex] = {
      attachmentName: attachment.name,
      placeholderKey: this.getSlotAttachmentPlaceholderName(slot, attachment),
      attachment: attachment,
      deformAttachment: this.getMeshDeformTargetAttachment(attachment),
      isWeighted: !!attachment.bones,
      delta: deltaArray.slice()
    };
    this._reapplyCurrentPose();
    this._notifyChanges();
    return true;
  };

  SpinePreviewEngine.prototype.resetMeshOverride = function (slotIndex) {
    delete this.meshOverrides[slotIndex];
    if (this.meshConvertedAttachments[slotIndex]) {
      this._restoreConvertedMesh(slotIndex);
    }
    if (this.meshSelection.slotIndex === slotIndex) {
      this.meshSelection.vertices = {};
    }
    this._reapplyCurrentPose();
    this._notifyChanges();
  };

  SpinePreviewEngine.prototype.setMeshSelection = function (slotIndex, vertexIndices) {
    var map = {};
    if (Array.isArray(vertexIndices)) {
      for (var i = 0; i < vertexIndices.length; i++) map[vertexIndices[i]] = true;
    } else if (vertexIndices && typeof vertexIndices === 'object') {
      for (var k in vertexIndices) {
        if (Object.prototype.hasOwnProperty.call(vertexIndices, k) && vertexIndices[k]) map[k] = true;
      }
    }
    this.meshSelection = { slotIndex: slotIndex, vertices: map };
  };

  SpinePreviewEngine.prototype.getSelectedMeshVertexIndices = function (slotIndex) {
    if (this.meshSelection.slotIndex !== slotIndex) return [];
    return Object.keys(this.meshSelection.vertices).map(function (k) { return parseInt(k, 10); }).filter(function (n) { return !isNaN(n); }).sort(function (a, b) { return a - b; });
  };

  SpinePreviewEngine.prototype.hitTestMeshVertex = function (clientX, clientY) {
    if (this.transformTool !== 'mesh' || !this._lastView) return -1;
    var target = this.getActiveMeshTarget();
    if (!target) return -1;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return -1;
    var worldVerts = this.getMeshWorldVertices(target.slot, target.attachment);
    if (!worldVerts) return -1;

    var tol = 10 * Math.max(0.5, this._lastView.worldScale);
    var bestIdx = -1;
    var bestDist = tol;
    for (var i = 0; i < worldVerts.length; i += 2) {
      var d = Math.hypot(worldVerts[i] - pt.x, worldVerts[i + 1] - pt.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i >> 1;
      }
    }
    return bestIdx;
  };

  SpinePreviewEngine.prototype.beginMeshVertexDrag = function (clientX, clientY, hitVertexIndex, toggleKey) {
    var target = this.getActiveMeshTarget();
    if (!target) return null;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return null;
    var worldVerts = this.getMeshWorldVertices(target.slot, target.attachment);
    if (!worldVerts) return null;

    if (this.meshSelection.slotIndex !== target.slotIndex) {
      this.meshSelection = { slotIndex: target.slotIndex, vertices: {} };
    }

    if (toggleKey) {
      if (this.meshSelection.vertices[hitVertexIndex]) {
        delete this.meshSelection.vertices[hitVertexIndex];
      } else {
        this.meshSelection.vertices[hitVertexIndex] = true;
      }
    } else if (!this.meshSelection.vertices[hitVertexIndex]) {
      this.meshSelection.vertices = {};
      this.meshSelection.vertices[hitVertexIndex] = true;
    }

    var selIndices = this.getSelectedMeshVertexIndices(target.slotIndex);
    if (selIndices.length === 0) {
      this.meshSelection.vertices[hitVertexIndex] = true;
      selIndices = [hitVertexIndex];
    }

    // Precompute per-vertex brush influence weights (1.0 for selected vertices, smooth falloff inside meshBrushRadius)
    var weightsByVertex = {};
    for (var i = 0; i < selIndices.length; i++) {
      weightsByVertex[selIndices[i]] = 1.0;
    }
    var brushR = Math.max(0, this.meshBrushRadius || 0);
    if (brushR > 0) {
      var nVerts = worldVerts.length >> 1;
      for (var vi = 0; vi < nVerts; vi++) {
        if (weightsByVertex[vi]) continue;
        var vx = worldVerts[vi * 2], vy = worldVerts[vi * 2 + 1];
        var minD = Infinity;
        for (var s = 0; s < selIndices.length; s++) {
          var si = selIndices[s];
          var dist = Math.hypot(vx - worldVerts[si * 2], vy - worldVerts[si * 2 + 1]);
          if (dist < minD) minD = dist;
        }
        if (minD < brushR) {
          var falloff = 0.5 * (1 + Math.cos(Math.PI * (minD / brushR)));
          if (falloff > 0.005) weightsByVertex[vi] = falloff;
        }
      }
    }

    var prevOverride = this.meshOverrides[target.slotIndex]
      ? Object.assign({}, this.meshOverrides[target.slotIndex], { delta: (this.meshOverrides[target.slotIndex].delta || []).slice() })
      : null;

    var defLen = this.getMeshDeformLength(target.attachment);
    var prevDelta = (prevOverride && prevOverride.delta && prevOverride.delta.length === defLen)
      ? prevOverride.delta.slice()
      : new Array(defLen).fill(0);

    this.activeMeshDrag = {
      slotIndex: target.slotIndex,
      slot: target.slot,
      attachment: target.attachment,
      hitVertexIndex: hitVertexIndex,
      selectedIndices: selIndices,
      weightsByVertex: weightsByVertex,
      startWorldX: pt.x,
      startWorldY: pt.y,
      prevOverride: prevOverride,
      prevDelta: prevDelta,
      lastDelta: prevDelta.slice(),
      lastDeform: this.getCurrentFullDeformArray(target.slot, target.attachment),
      changed: false
    };
    return this.activeMeshDrag;
  };

  SpinePreviewEngine.prototype.updateMeshVertexDrag = function (clientX, clientY, snapKey) {
    var d = this.activeMeshDrag;
    if (!d || !this.skeleton) return '';
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return '';

    var dwX = pt.x - d.startWorldX;
    var dwY = pt.y - d.startWorldY;
    if (snapKey) {
      var step = (this._lastView && this._lastView.worldScale < 0.35) ? 1 : 5;
      dwX = Math.round(dwX / step) * step;
      dwY = Math.round(dwY / step) * step;
    }

    var deltaMap = {};
    var vKeys = Object.keys(d.weightsByVertex);
    for (var i = 0; i < vKeys.length; i++) {
      var w = d.weightsByVertex[vKeys[i]];
      deltaMap[vKeys[i]] = { dx: dwX * w, dy: dwY * w };
    }

    var nextDelta = this.applyWorldDeltasToDeform(d.slot, d.attachment, d.prevDelta, deltaMap);
    if (!nextDelta) return '';

    d.changed = true;
    d.lastDelta = nextDelta;
    this.meshOverrides[d.slotIndex] = {
      attachmentName: d.attachment.name,
      placeholderKey: this.getSlotAttachmentPlaceholderName(d.slot, d.attachment),
      attachment: d.attachment,
      deformAttachment: this.getMeshDeformTargetAttachment(d.attachment),
      isWeighted: !!d.attachment.bones,
      delta: nextDelta
    };
    this._reapplyCurrentPose();
    d.lastDeform = this.getCurrentFullDeformArray(d.slot, d.attachment);
    this._notifyChanges();

    var cnt = d.selectedIndices.length;
    var label = cnt === 1 ? ('Vert #' + d.hitVertexIndex) : (cnt + ' verts');
    if (this.meshBrushRadius > 0) label += ' (R' + Math.round(this.meshBrushRadius) + ')';
    return label + ': Δ' + (dwX >= 0 ? '+' : '') + dwX.toFixed(1) + ', ' + (dwY >= 0 ? '+' : '') + dwY.toFixed(1);
  };

  SpinePreviewEngine.prototype.endMeshVertexDrag = function () {
    var d = this.activeMeshDrag;
    this.activeMeshDrag = null;
    return d;
  };

  SpinePreviewEngine.prototype.beginMeshMarquee = function (clientX, clientY, additive) {
    var target = this.getActiveMeshTarget();
    if (!target) return null;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return null;
    if (this.meshSelection.slotIndex !== target.slotIndex) {
      this.meshSelection = { slotIndex: target.slotIndex, vertices: {} };
    }
    this.meshMarquee = {
      slotIndex: target.slotIndex,
      startWorldX: pt.x,
      startWorldY: pt.y,
      curWorldX: pt.x,
      curWorldY: pt.y,
      additive: !!additive,
      baseVertices: additive ? Object.assign({}, this.meshSelection.vertices) : {}
    };
    return this.meshMarquee;
  };

  SpinePreviewEngine.prototype.updateMeshMarquee = function (clientX, clientY) {
    var m = this.meshMarquee;
    if (!m) return;
    var target = this.getActiveMeshTarget();
    if (!target || target.slotIndex !== m.slotIndex) return;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return;
    m.curWorldX = pt.x;
    m.curWorldY = pt.y;

    var minX = Math.min(m.startWorldX, m.curWorldX);
    var maxX = Math.max(m.startWorldX, m.curWorldX);
    var minY = Math.min(m.startWorldY, m.curWorldY);
    var maxY = Math.max(m.startWorldY, m.curWorldY);

    var worldVerts = this.getMeshWorldVertices(target.slot, target.attachment);
    if (!worldVerts) return;
    var nextSel = Object.assign({}, m.baseVertices);
    for (var i = 0; i < worldVerts.length; i += 2) {
      var x = worldVerts[i], y = worldVerts[i + 1];
      if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
        nextSel[i >> 1] = true;
      }
    }
    this.meshSelection = { slotIndex: target.slotIndex, vertices: nextSel };
  };

  SpinePreviewEngine.prototype.endMeshMarquee = function () {
    var m = this.meshMarquee;
    this.meshMarquee = null;
    return m;
  };

  /**
   * Sets a single mesh vertex to an exact world (X, Y) coordinate.
   */
  SpinePreviewEngine.prototype.setMeshVertexWorldPosition = function (slotIndex, vertexIndex, targetWorldX, targetWorldY) {
    if (!this.skeleton || !this.skeleton.slots[slotIndex]) return null;
    var slot = this.skeleton.slots[slotIndex];
    var att = this.getSlotAttachment(slot);
    if (!this.isMeshAttachment(att)) return null;
    var worldVerts = this.getMeshWorldVertices(slot, att);
    if (!worldVerts || vertexIndex * 2 + 1 >= worldVerts.length) return null;

    var curX = worldVerts[vertexIndex * 2];
    var curY = worldVerts[vertexIndex * 2 + 1];
    var dx = targetWorldX - curX;
    var dy = targetWorldY - curY;
    var prevOverride = this.meshOverrides[slotIndex]
      ? Object.assign({}, this.meshOverrides[slotIndex], { delta: (this.meshOverrides[slotIndex].delta || []).slice() })
      : null;
    var defLen = this.getMeshDeformLength(att);
    var prevDelta = (prevOverride && prevOverride.delta && prevOverride.delta.length === defLen)
      ? prevOverride.delta.slice()
      : new Array(defLen).fill(0);
    var deltaMap = {};
    deltaMap[vertexIndex] = { dx: dx, dy: dy };
    var nextDelta = this.applyWorldDeltasToDeform(slot, att, prevDelta, deltaMap);
    if (!nextDelta) return null;
    this.setMeshOverride(slotIndex, att, nextDelta);
    var fullDeform = this.getCurrentFullDeformArray(slot, att);
    return { slotIndex: slotIndex, attachment: att, prevOverride: prevOverride, nextDelta: nextDelta, nextDeform: fullDeform };
  };

  /**
   * Applies batch geometric operations to the selected mesh vertices (or all vertices if none selected):
   * - { type: 'nudge', dx, dy }
   * - { type: 'scale', sx, sy }
   * - { type: 'rotate', angleDeg }
   * - { type: 'smooth', factor }
   * - { type: 'resetSelected' }
   */
  SpinePreviewEngine.prototype.transformMeshVertices = function (slotIndex, op) {
    if (!this.skeleton || !this.skeleton.slots[slotIndex] || !op) return null;
    var slot = this.skeleton.slots[slotIndex];
    var att = this.getSlotAttachment(slot);
    if (!this.isMeshAttachment(att)) return null;
    var worldVerts = this.getMeshWorldVertices(slot, att);
    if (!worldVerts) return null;

    var nVerts = worldVerts.length >> 1;
    var sel = this.getSelectedMeshVertexIndices(slotIndex);
    if (sel.length === 0) {
      for (var i = 0; i < nVerts; i++) sel.push(i);
    }

    var prevOverride = this.meshOverrides[slotIndex]
      ? Object.assign({}, this.meshOverrides[slotIndex], { delta: (this.meshOverrides[slotIndex].delta || []).slice() })
      : null;
    var defLen = this.getMeshDeformLength(att);
    var prevDelta = (prevOverride && prevOverride.delta && prevOverride.delta.length === defLen)
      ? prevOverride.delta.slice()
      : new Array(defLen).fill(0);
    var nextDelta = null;

    if (op.type === 'resetSelected') {
      nextDelta = prevDelta.slice();
      var wMap = this.getMeshVertexWeightMap(att);
      for (var r = 0; r < sel.length; r++) {
        var info = wMap[sel[r]];
        if (!info) continue;
        if (!info.weighted) {
          nextDelta[info.deformOffset] = 0;
          nextDelta[info.deformOffset + 1] = 0;
        } else {
          for (var j = 0; j < info.influences.length; j++) {
            var inf = info.influences[j];
            nextDelta[inf.deformOffset] = 0;
            nextDelta[inf.deformOffset + 1] = 0;
          }
        }
      }
    } else {
      // Compute centroid of selected vertices
      var cx = 0, cy = 0;
      for (var c = 0; c < sel.length; c++) {
        cx += worldVerts[sel[c] * 2];
        cy += worldVerts[sel[c] * 2 + 1];
      }
      cx /= Math.max(1, sel.length);
      cy /= Math.max(1, sel.length);

      var deltaMap = {};
      if (op.type === 'nudge') {
        var ndx = parseFloat(op.dx) || 0;
        var ndy = parseFloat(op.dy) || 0;
        for (var n = 0; n < sel.length; n++) deltaMap[sel[n]] = { dx: ndx, dy: ndy };
      } else if (op.type === 'scale') {
        var sx = typeof op.sx === 'number' ? op.sx : 1;
        var sy = typeof op.sy === 'number' ? op.sy : sx;
        for (var sc = 0; sc < sel.length; sc++) {
          var vi = sel[sc];
          var rx = worldVerts[vi * 2] - cx;
          var ry = worldVerts[vi * 2 + 1] - cy;
          deltaMap[vi] = { dx: rx * (sx - 1), dy: ry * (sy - 1) };
        }
      } else if (op.type === 'rotate') {
        var rad = (parseFloat(op.angleDeg) || 0) * Math.PI / 180;
        var cos = Math.cos(rad), sin = Math.sin(rad);
        for (var rt = 0; rt < sel.length; rt++) {
          var rvi = sel[rt];
          var ox = worldVerts[rvi * 2] - cx;
          var oy = worldVerts[rvi * 2 + 1] - cy;
          var nx = ox * cos - oy * sin;
          var ny = ox * sin + oy * cos;
          deltaMap[rvi] = { dx: nx - ox, dy: ny - oy };
        }
      } else if (op.type === 'smooth') {
        var factor = typeof op.factor === 'number' ? op.factor : 0.4;
        var adj = {};
        var tris = att.triangles || [];
        var addEdge = function (a, b) {
          if (!adj[a]) adj[a] = {};
          if (!adj[b]) adj[b] = {};
          adj[a][b] = true;
          adj[b][a] = true;
        };
        for (var t = 0; t + 2 < tris.length; t += 3) {
          addEdge(tris[t], tris[t + 1]);
          addEdge(tris[t + 1], tris[t + 2]);
          addEdge(tris[t + 2], tris[t]);
        }
        for (var sm = 0; sm < sel.length; sm++) {
          var svi = sel[sm];
          var nbrs = adj[svi] ? Object.keys(adj[svi]) : [];
          if (nbrs.length === 0) continue;
          var ax = 0, ay = 0;
          for (var nb = 0; nb < nbrs.length; nb++) {
            var ni = parseInt(nbrs[nb], 10);
            ax += worldVerts[ni * 2];
            ay += worldVerts[ni * 2 + 1];
          }
          ax /= nbrs.length;
          ay /= nbrs.length;
          deltaMap[svi] = {
            dx: (ax - worldVerts[svi * 2]) * factor,
            dy: (ay - worldVerts[svi * 2 + 1]) * factor
          };
        }
      }
      nextDelta = this.applyWorldDeltasToDeform(slot, att, prevDelta, deltaMap);
    }

    if (!nextDelta) return null;
    this.setMeshOverride(slotIndex, att, nextDelta);
    var fullDeform = this.getCurrentFullDeformArray(slot, att);
    return { slotIndex: slotIndex, attachment: att, prevOverride: prevOverride, nextDelta: nextDelta, nextDeform: fullDeform };
  };

  /**
   * Converts a RegionAttachment on `slotIndex` into an editable grid MeshAttachment (cols x rows).
   * Preserves exact corners, atlas rotation/trim UVs, and color across Spine 3.5 – 4.3!
   */
  SpinePreviewEngine.prototype.convertRegionSlotToMesh = function (slotIndex, cols, rows) {
    if (!this.skeleton || !this.spine || !this.skeleton.slots[slotIndex]) return null;
    var slot = this.skeleton.slots[slotIndex];
    var regAtt = this.getSlotAttachment(slot);
    if (!this.isRegionAttachment(regAtt) || !regAtt.region) return null;

    var cCount = Math.max(1, Math.min(10, parseInt(cols, 10) || 2));
    var rCount = Math.max(1, Math.min(10, parseInt(rows, 10) || 2));

    // Read the 4 bone-local corners: 0=BL, 1=TL, 2=TR, 3=BR
    var offsets = (this.isV43 && typeof regAtt.getOffsets === 'function')
      ? regAtt.getOffsets(slot.appliedPose)
      : regAtt.offset;
    if (!offsets || offsets.length < 8) return null;

    var blX = offsets[0], blY = offsets[1];
    var tlX = offsets[2], tlY = offsets[3];
    var trX = offsets[4], trY = offsets[5];
    var brX = offsets[6], brY = offsets[7];

    var reg = regAtt.region;
    var origW = reg.originalWidth || reg.width || 1;
    var origH = reg.originalHeight || reg.height || 1;
    var offX = reg.offsetX || 0;
    var offY = reg.offsetY || 0;
    var regW = reg.width || origW;
    var regH = reg.height || origH;

    var isPre38 = (this.runtimeVersion === '3.5' || this.runtimeVersion === '3.6' || this.runtimeVersion === '3.7');
    var uMin = isPre38 ? 0 : (offX / origW);
    var uMax = isPre38 ? 1 : ((offX + regW) / origW);
    var vTop = isPre38 ? 0 : ((origH - offY - regH) / origH);
    var vBot = isPre38 ? 1 : ((origH - offY) / origH);

    // Order perimeter (hull) vertices first, then interior vertices (standard Spine MeshAttachment layout)
    var gridToIdx = {};
    var vertices = [];
    var regionUVs = [];

    var pushGridPoint = function (c, r) {
      var key = c + ',' + r;
      if (gridToIdx[key] !== undefined) return gridToIdx[key];
      var s = c / cCount;
      var t = r / rCount; // 0 = top, 1 = bottom
      var px = (1 - s) * (1 - t) * tlX + s * (1 - t) * trX + (1 - s) * t * blX + s * t * brX;
      var py = (1 - s) * (1 - t) * tlY + s * (1 - t) * trY + (1 - s) * t * blY + s * t * brY;
      var u = uMin + s * (uMax - uMin);
      var v = vTop + t * (vBot - vTop);
      var idx = vertices.length >> 1;
      vertices.push(px, py);
      regionUVs.push(u, v);
      gridToIdx[key] = idx;
      return idx;
    };

    // Perimeter clockwise: top edge -> right edge -> bottom edge -> left edge
    var c, r;
    for (c = 0; c <= cCount; c++) pushGridPoint(c, 0);
    for (r = 1; r <= rCount; r++) pushGridPoint(cCount, r);
    for (c = cCount - 1; c >= 0; c--) pushGridPoint(c, rCount);
    for (r = rCount - 1; r >= 1; r--) pushGridPoint(0, r);
    var hullLength = vertices.length;

    // Interior vertices
    for (r = 1; r < rCount; r++) {
      for (c = 1; c < cCount; c++) {
        pushGridPoint(c, r);
      }
    }

    var triangles = [];
    for (r = 0; r < rCount; r++) {
      for (c = 0; c < cCount; c++) {
        var iTL = gridToIdx[c + ',' + r];
        var iTR = gridToIdx[(c + 1) + ',' + r];
        var iBR = gridToIdx[(c + 1) + ',' + (r + 1)];
        var iBL = gridToIdx[c + ',' + (r + 1)];
        triangles.push(iTL, iTR, iBR, iTL, iBR, iBL);
      }
    }

    var spine = this.spine;
    var mesh = null;
    if (this.isV43 && regAtt.sequence && typeof regAtt.sequence.copy === 'function') {
      mesh = new spine.MeshAttachment(regAtt.name, regAtt.sequence.copy());
    } else if (spine.MeshAttachment.length >= 2) {
      mesh = new spine.MeshAttachment(regAtt.name, regAtt.path || regAtt.name);
    } else {
      mesh = new spine.MeshAttachment(regAtt.name);
      mesh.path = regAtt.path || regAtt.name;
    }

    mesh.region = reg;
    if ('rendererObject' in regAtt) mesh.rendererObject = regAtt.rendererObject;
    mesh.bones = null;
    mesh.vertices = new Float32Array(vertices);
    mesh.worldVerticesLength = vertices.length;
    mesh.regionUVs = new Float32Array(regionUVs);
    mesh.triangles = triangles;
    mesh.hullLength = hullLength;
    mesh.width = regAtt.width || origW;
    mesh.height = regAtt.height || origH;
    if (regAtt.color && mesh.color && typeof mesh.color.setFromColor === 'function') {
      mesh.color.setFromColor(regAtt.color);
    }

    if (typeof mesh.updateSequence === 'function') {
      mesh.updateSequence();
    } else if (typeof mesh.updateRegion === 'function') {
      mesh.updateRegion();
    } else if (typeof mesh.updateUVs === 'function') {
      mesh.updateUVs();
    }

    // Store conversion record and replace inside active skin so animations keep resolving it cleanly
    var placeholderKey = this.getSlotAttachmentPlaceholderName(slot, regAtt) || regAtt.name;
    var replacedSkins = [];
    var skins = (this.skeletonData && this.skeletonData.skins) || [];
    for (var si = 0; si < skins.length; si++) {
      var sk = skins[si];
      if (!sk || !sk.attachments || !sk.attachments[slotIndex]) continue;
      var skMap = sk.attachments[slotIndex];
      var mKeys = Object.keys(skMap);
      for (var mk = 0; mk < mKeys.length; mk++) {
        if (skMap[mKeys[mk]] === regAtt) {
          skMap[mKeys[mk]] = mesh;
          replacedSkins.push({ skinName: sk.name, key: mKeys[mk] });
        }
      }
    }
    if (this.skeleton.skin && this.skeleton.skin.attachments && this.skeleton.skin.attachments[slotIndex]) {
      var curMap = this.skeleton.skin.attachments[slotIndex];
      var cmKeys = Object.keys(curMap);
      for (var cm = 0; cm < cmKeys.length; cm++) {
        if (curMap[cmKeys[cm]] === regAtt) curMap[cmKeys[cm]] = mesh;
      }
    }

    this.meshConvertedAttachments[slotIndex] = {
      slotIndex: slotIndex,
      attachmentName: regAtt.name,
      placeholderKey: placeholderKey,
      originalAttachment: regAtt,
      meshAttachment: mesh,
      replacedSkins: replacedSkins,
      cols: cCount,
      rows: rCount
    };

    this.setSlotAttachmentSafe(slot, mesh);
    this.meshSelection = { slotIndex: slotIndex, vertices: {} };
    this._reapplyCurrentPose();
    this._notifyChanges();
    return mesh;
  };

  SpinePreviewEngine.prototype._restoreConvertedMesh = function (slotIndex) {
    var rec = this.meshConvertedAttachments[slotIndex];
    if (!rec || !this.skeleton) return;
    var skins = (this.skeletonData && this.skeletonData.skins) || [];
    for (var i = 0; i < skins.length; i++) {
      var sk = skins[i];
      if (!sk || !sk.attachments || !sk.attachments[slotIndex]) continue;
      var skMap = sk.attachments[slotIndex];
      var mKeys = Object.keys(skMap);
      for (var mk = 0; mk < mKeys.length; mk++) {
        if (skMap[mKeys[mk]] === rec.meshAttachment) {
          skMap[mKeys[mk]] = rec.originalAttachment;
        }
      }
    }
    if (this.skeleton.skin && this.skeleton.skin.attachments && this.skeleton.skin.attachments[slotIndex]) {
      var curMap = this.skeleton.skin.attachments[slotIndex];
      var cmKeys = Object.keys(curMap);
      for (var cm = 0; cm < cmKeys.length; cm++) {
        if (curMap[cmKeys[cm]] === rec.meshAttachment) curMap[cmKeys[cm]] = rec.originalAttachment;
      }
    }
    var slot = this.skeleton.slots[slotIndex];
    if (slot && this.getSlotAttachment(slot) === rec.meshAttachment) {
      this.setSlotAttachmentSafe(slot, rec.originalAttachment);
    }
    delete this.meshConvertedAttachments[slotIndex];
  };

  SpinePreviewEngine.prototype._restoreAllConvertedMeshes = function () {
    var keys = Object.keys(this.meshConvertedAttachments || {});
    for (var i = 0; i < keys.length; i++) {
      this._restoreConvertedMesh(parseInt(keys[i], 10));
    }
    this.meshConvertedAttachments = {};
  };

  SpinePreviewEngine.prototype._reapplyCurrentPose = function () {
    if (!this.skeleton) return;
    this._syncBoneSetupOverridesToData();
    this.skeleton.setToSetupPose();
    this._applyFlip();
    if (this.animationState && this.currentAnimation) {
      this.animationState.apply(this.skeleton);
    }
    this._applyInspectorOverrides();
    this._updateWorldTransform(0, false);
    if (this.callbacks.onInspectorTick) {
      this.callbacks.onInspectorTick();
    }
  };

  SpinePreviewEngine.prototype._applyInspectorOverrides = function () {
    if (!this.skeleton) return;
    // NOTE: Bone overrides are synced directly into bone.data Setup Pose via _syncBoneSetupOverridesToData()
    // BEFORE setToSetupPose() + animationState.apply() so Editor playback matches Exported JSON 100%!

    var sKeys = Object.keys(this.slotOverrides);
    for (var j = 0; j < sKeys.length; j++) {
      var sIdx = parseInt(sKeys[j], 10);
      var slot = this.skeleton.slots[sIdx];
      var sov = this.slotOverrides[sKeys[j]];
      if (!slot || !sov) continue;
      if (Object.prototype.hasOwnProperty.call(sov, 'attachmentName')) {
        if (!sov.attachmentName) {
          this.setSlotAttachmentSafe(slot, null);
        } else {
          var foundAtt = this.findAttachmentForSlot(sIdx, sov.attachmentName);
          this.setSlotAttachmentSafe(slot, foundAtt);
        }
      }
      if (sov.color) {
        var sp = this.getSlotLocalPose(slot);
        if (sp && sp.color) {
          sp.color.r = sov.color.r;
          sp.color.g = sov.color.g;
          sp.color.b = sov.color.b;
          sp.color.a = sov.color.a;
        }
        var ap = this.getSlotActivePose(slot);
        if (ap && ap !== sp && ap.color) {
          ap.color.r = sov.color.r;
          ap.color.g = sov.color.g;
          ap.color.b = sov.color.b;
          ap.color.a = sov.color.a;
        }
      }
    }

    // Apply live Draw Order override if user reordered slots
    if (Array.isArray(this.drawOrderOverride)) {
      this.setDrawOrderIndicesOnSkeleton(this.drawOrderOverride);
    }

    // Apply live Mesh Deform overrides as pure additive setup-vertex delta (never double-bakes animation deform!)
    var mKeys = Object.keys(this.meshOverrides || {});
    for (var m = 0; m < mKeys.length; m++) {
      var mSlotIdx = parseInt(mKeys[m], 10);
      var mSlot = this.skeleton.slots[mSlotIdx];
      var mOv = this.meshOverrides[mKeys[m]];
      if (!mSlot || !mOv || !mOv.delta) continue;
      var curAtt = this.getSlotAttachment(mSlot);
      if (curAtt && this.isMeshAttachment(curAtt) &&
          (curAtt === mOv.attachment || curAtt.name === mOv.attachmentName ||
           this.getMeshDeformTargetAttachment(curAtt) === mOv.deformAttachment)) {
        var baseDef = this.getCurrentFullDeformArray(mSlot, curAtt);
        var len = Math.min(baseDef.length, mOv.delta.length);
        for (var vi = 0; vi < len; vi++) {
          baseDef[vi] += mOv.delta[vi];
        }
        this.setSlotDeformArray(mSlot, baseDef);
      }
    }
  };

  /**
   * Resolves the exact skin placeholder key (slot attachment key in Spine JSON) for a live Attachment.
   * Crucial when a skin uses placeholders where skinMapKey !== attachment.name!
   */
  SpinePreviewEngine.prototype.getSlotAttachmentPlaceholderName = function (slot, att) {
    if (!slot) return null;
    var targetAtt = (arguments.length >= 2) ? att : this.getSlotAttachment(slot);
    if (!targetAtt) return null;
    var slotIndex = (slot.data && typeof slot.data.index === 'number')
      ? slot.data.index
      : (this.skeleton ? this.skeleton.slots.indexOf(slot) : -1);
    if (slotIndex < 0) return targetAtt.name || null;

    var searchSkin = function (sk) {
      if (!sk || !sk.attachments || !sk.attachments[slotIndex]) return null;
      var map = sk.attachments[slotIndex];
      var keys = Object.keys(map);
      for (var i = 0; i < keys.length; i++) {
        if (map[keys[i]] === targetAtt) return keys[i];
      }
      return null;
    };

    if (this.skeleton && this.skeleton.skin) {
      var k1 = searchSkin(this.skeleton.skin);
      if (k1) return k1;
    }
    if (this.skeletonData && this.skeletonData.defaultSkin) {
      var k2 = searchSkin(this.skeletonData.defaultSkin);
      if (k2) return k2;
    }
    var skins = (this.skeletonData && this.skeletonData.skins) || [];
    for (var s = 0; s < skins.length; s++) {
      var k3 = searchSkin(skins[s]);
      if (k3) return k3;
    }
    if (slot.data && slot.data.attachmentName) {
      var setupResolved = this.findAttachmentForSlot(slotIndex, slot.data.attachmentName);
      if (setupResolved === targetAtt) return slot.data.attachmentName;
    }
    return targetAtt.name || null;
  };

  /**
   * Resolves all `{ skinName, placeholderKey }` locations for an attachment on `slotIndex`.
   */
  SpinePreviewEngine.prototype.findAttachmentSkinLocations = function (slotIndex, targetAtt, fallbackName) {
    var locs = [];
    var skins = (this.skeletonData && this.skeletonData.skins) || [];
    for (var i = 0; i < skins.length; i++) {
      var sk = skins[i];
      if (!sk || !sk.attachments || !sk.attachments[slotIndex]) continue;
      var map = sk.attachments[slotIndex];
      var keys = Object.keys(map);
      for (var k = 0; k < keys.length; k++) {
        var entry = map[keys[k]];
        if (targetAtt && entry === targetAtt) {
          locs.push({ skinName: sk.name, placeholderKey: keys[k] });
        }
      }
    }
    if (locs.length === 0 && fallbackName) {
      for (var j = 0; j < skins.length; j++) {
        var sk2 = skins[j];
        if (!sk2 || !sk2.attachments || !sk2.attachments[slotIndex]) continue;
        var map2 = sk2.attachments[slotIndex];
        if (map2[fallbackName]) {
          locs.push({ skinName: sk2.name, placeholderKey: fallbackName });
        }
      }
    }
    return locs;
  };

  SpinePreviewEngine.prototype.findAttachmentForSlot = function (slotIndex, attachmentName) {
    if (!this.skeleton || !this.skeletonData || !attachmentName) return null;
    try {
      var att = this.skeleton.getAttachment(slotIndex, attachmentName);
      if (att) return att;
    } catch (_) {}
    var skins = this.skeletonData.skins || [];
    for (var i = 0; i < skins.length; i++) {
      try {
        var sa = skins[i].getAttachment(slotIndex, attachmentName);
        if (sa) return sa;
      } catch (_) {}
    }
    return null;
  };

  SpinePreviewEngine.prototype.getSlotAvailableAttachments = function (slotIndex) {
    var names = [];
    var seen = {};
    if (!this.skeletonData || !this.skeletonData.skins) return names;
    var skins = this.skeletonData.skins;
    for (var i = 0; i < skins.length; i++) {
      var sk = skins[i];
      if (!sk || !sk.attachments || !sk.attachments[slotIndex]) continue;
      var map = sk.attachments[slotIndex];
      var keys = Object.keys(map);
      for (var k = 0; k < keys.length; k++) {
        var attName = keys[k];
        if (!seen[attName]) {
          seen[attName] = true;
          names.push({ name: attName, skin: sk.name, attachment: map[attName] });
        }
      }
    }
    return names;
  };

  SpinePreviewEngine.prototype._beginSlotVisibilityMask = function () {
    if (!this.skeleton || !this.hasHiddenOrSoloSlots()) return null;
    var saved = [];
    var slots = this.skeleton.slots;
    for (var i = 0; i < slots.length; i++) {
      if (!this.isSlotVisible(i)) {
        var slot = slots[i];
        var prev = this.getSlotAttachment(slot);
        if (prev) {
          saved.push([slot, prev]);
          if (this.isV43 && slot.appliedPose) {
            slot.appliedPose.attachment = null;
          } else {
            slot.attachment = null;
          }
        }
      }
    }
    return saved;
  };

  SpinePreviewEngine.prototype._endSlotVisibilityMask = function (saved) {
    if (!saved) return;
    for (var i = 0; i < saved.length; i++) {
      var slot = saved[i][0];
      var prev = saved[i][1];
      if (this.isV43 && slot.appliedPose) {
        slot.appliedPose.attachment = prev;
      } else {
        slot.attachment = prev;
      }
    }
  };

  SpinePreviewEngine.prototype.computeAttachmentWorldPoly = function (slot, attachment) {
    if (!this.skeleton || !this.spine || !slot || !attachment) return null;
    var spine = this.spine;
    var verts = this._pickVerts;
    try {
      if (spine.RegionAttachment && attachment instanceof spine.RegionAttachment) {
        if (this.isV43) {
          attachment.computeWorldVertices(slot, attachment.getOffsets(slot.appliedPose), verts, 0, 2);
        } else if (this.runtimeVersion && this.runtimeVersion.charAt(0) === '4') {
          attachment.computeWorldVertices(slot, verts, 0, 2);
        } else {
          attachment.computeWorldVertices(slot.bone, verts, 0, 2);
        }
        return {
          type: 'quad',
          count: 4,
          vertices: [verts[0], verts[1], verts[2], verts[3], verts[4], verts[5], verts[6], verts[7]]
        };
      }
      if (typeof attachment.computeWorldVertices === 'function' && attachment.worldVerticesLength > 0) {
        var len = attachment.worldVerticesLength;
        if (verts.length < len) {
          this._pickVerts = new Float32Array(len + 64);
          verts = this._pickVerts;
        }
        if (this.isV43) {
          attachment.computeWorldVertices(this.skeleton, slot, 0, len, verts, 0, 2);
        } else {
          attachment.computeWorldVertices(slot, 0, len, verts, 0, 2);
        }
        var hullLen = (spine.MeshAttachment && attachment instanceof spine.MeshAttachment && attachment.hullLength > 0)
          ? attachment.hullLength
          : len;
        var out = [];
        for (var i = 0; i < hullLen; i++) out.push(verts[i]);
        return {
          type: (spine.PathAttachment && attachment instanceof spine.PathAttachment) ? 'path' : 'poly',
          count: hullLen >> 1,
          vertices: out,
          allVertices: verts,
          allLength: len,
          triangles: attachment.triangles || null
        };
      }
    } catch (_) {}
    return null;
  };

  SpinePreviewEngine.prototype._drawSelectionOverlay = function (view) {
    var sel = this.selectedNode;
    if (!sel || !this.skeleton) return;
    var wgl = this.wgl;
    var gl = this.gl;
    var shapes = this.shapeRenderer;

    this.debugShader.bind();
    this.debugShader.setUniform4x4f(wgl.Shader.MVP_MATRIX, this.mvp.values);
    if (typeof shapes.setBlendMode === 'function') {
      if (shapes.setBlendMode.length >= 3) {
        shapes.setBlendMode(gl.SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        shapes.setBlendMode(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
    }
    shapes.begin(this.debugShader);

    var px = Math.max(0.5, view.worldScale);
    var skX = this.skeleton.x || 0;
    var skY = this.skeleton.y || 0;

    if (sel.type === 'bone') {
      var bone = this.skeleton.bones[sel.index];
      if (bone) {
        this._drawBoneGizmo(shapes, bone, skX, skY, px, true);
      }
    } else if (sel.type === 'slot') {
      var slot = this.skeleton.slots[sel.index];
      if (slot) {
        var att = this.getSlotAttachment(slot);
        var poly = att ? this.computeAttachmentWorldPoly(slot, att) : null;
        if (poly && poly.vertices.length >= 4) {
          var v = poly.vertices;
          // Draw mesh triangles faintly if mesh
          if (poly.triangles && poly.allVertices) {
            shapes.setColorWith(0.22, 0.85, 1.0, 0.28);
            var tris = poly.triangles;
            var av = poly.allVertices;
            for (var ti = 0; ti < tris.length; ti += 3) {
              var i0 = tris[ti] * 2, i1 = tris[ti + 1] * 2, i2 = tris[ti + 2] * 2;
              shapes.line(av[i0], av[i0 + 1], av[i1], av[i1 + 1]);
              shapes.line(av[i1], av[i1 + 1], av[i2], av[i2 + 1]);
              shapes.line(av[i2], av[i2 + 1], av[i0], av[i0 + 1]);
            }
          }
          // Bright cyan hull outline
          shapes.setColorWith(0.22, 0.88, 1.0, 0.98);
          for (var p = 0; p < v.length - 2; p += 2) {
            shapes.line(v[p], v[p + 1], v[p + 2], v[p + 3]);
          }
          if (poly.type !== 'path') {
            shapes.line(v[v.length - 2], v[v.length - 1], v[0], v[1]);
          }
          // Corner dots
          shapes.setColorWith(1.0, 0.84, 0.25, 1.0);
          var rDot = 3 * px;
          for (var c = 0; c < v.length; c += 2) {
            shapes.rect(true, v[c] - rDot, v[c + 1] - rDot, rDot * 2, rDot * 2);
          }
        }
        // Subtle parent bone gizmo
        if (slot.bone) {
          this._drawBoneGizmo(shapes, slot.bone, skX, skY, px, false);
        }
      }
    } else if (sel.type === 'constraint') {
      var list = this._getConstraintListByType(sel.constraintType);
      var con = list && list[sel.index];
      if (con) {
        if (con.target && typeof con.target.worldX === 'number') {
          this._drawBoneGizmo(shapes, con.target, skX, skY, px, true);
        } else if (con.target && con.target.appliedPose) {
          this._drawBoneGizmo(shapes, con.target, skX, skY, px, true);
        }
        if (con.bone) this._drawBoneGizmo(shapes, con.bone, skX, skY, px, true);
        if (Array.isArray(con.bones)) {
          for (var bi = 0; bi < con.bones.length; bi++) {
            this._drawBoneGizmo(shapes, con.bones[bi], skX, skY, px, false);
          }
        }
      }
    }

    // Draw active transform gizmo (Move / Rotate / Scale / Shear) OR interactive Mesh Vertex Overlay
    if (this.transformTool === 'mesh') {
      this._drawMeshEditOverlay(shapes, view);
    } else if (this.transformTool !== 'select' && (sel.type === 'bone' || sel.type === 'slot')) {
      this._drawTransformGizmo(shapes);
    }

    shapes.end();
    this.debugShader.unbind();
  };

  SpinePreviewEngine.prototype._drawMeshEditOverlay = function (shapes, view) {
    var target = this.getActiveMeshTarget();
    if (!target) return;
    var att = target.attachment;
    var worldVerts = this.getMeshWorldVertices(target.slot, att);
    if (!worldVerts || worldVerts.length < 4) return;

    var px = Math.max(0.5, view.worldScale);
    var nVerts = worldVerts.length >> 1;
    var hullCount = target.hullCount || 0;
    var selMap = (this.meshSelection.slotIndex === target.slotIndex) ? this.meshSelection.vertices : {};

    // 1. Interior mesh triangles wireframe
    var tris = att.triangles || [];
    shapes.setColorWith(0.55, 0.72, 1.0, 0.42);
    for (var ti = 0; ti + 2 < tris.length; ti += 3) {
      var i0 = tris[ti] * 2, i1 = tris[ti + 1] * 2, i2 = tris[ti + 2] * 2;
      if (i0 + 1 >= worldVerts.length || i1 + 1 >= worldVerts.length || i2 + 1 >= worldVerts.length) continue;
      shapes.line(worldVerts[i0], worldVerts[i0 + 1], worldVerts[i1], worldVerts[i1 + 1]);
      shapes.line(worldVerts[i1], worldVerts[i1 + 1], worldVerts[i2], worldVerts[i2 + 1]);
      shapes.line(worldVerts[i2], worldVerts[i2 + 1], worldVerts[i0], worldVerts[i0 + 1]);
    }

    // 2. Hull outline (bright violet-cyan)
    if (hullCount >= 2) {
      shapes.setColorWith(0.32, 0.92, 1.0, 0.95);
      for (var h = 0; h < hullCount; h++) {
        var nextH = (h + 1) % hullCount;
        shapes.line(worldVerts[h * 2], worldVerts[h * 2 + 1], worldVerts[nextH * 2], worldVerts[nextH * 2 + 1]);
      }
    }

    // 3. Soft-selection brush radius ring around hovered or active vertex
    var brushR = Math.max(0, this.meshBrushRadius || 0);
    if (brushR > 0) {
      var refVi = this.activeMeshDrag ? this.activeMeshDrag.hitVertexIndex : this.hoveredMeshVertex;
      if (refVi >= 0 && refVi < nVerts) {
        shapes.setColorWith(0.68, 0.55, 1.0, 0.65);
        shapes.circle(false, worldVerts[refVi * 2], worldVerts[refVi * 2 + 1], brushR, null, 40);
      }
    }

    // 4. Interactive vertex control handles
    var rNorm = 3.6 * px;
    var rSel = 5.0 * px;
    var hasOv = !!this.meshOverrides[target.slotIndex];
    for (var vi = 0; vi < nVerts; vi++) {
      var vx = worldVerts[vi * 2];
      var vy = worldVerts[vi * 2 + 1];
      var isSel = !!selMap[vi];
      var isHov = (vi === this.hoveredMeshVertex);
      var isHull = vi < hullCount;

      if (isSel) {
        shapes.setColorWith(1.0, 0.85, 0.18, 1.0);
        shapes.rect(true, vx - rSel, vy - rSel, rSel * 2, rSel * 2);
        shapes.setColorWith(1.0, 1.0, 1.0, 0.95);
        shapes.rect(false, vx - rSel - 1.2 * px, vy - rSel - 1.2 * px, (rSel + 1.2 * px) * 2, (rSel + 1.2 * px) * 2);
      } else if (isHov) {
        shapes.setColorWith(1.0, 1.0, 1.0, 1.0);
        shapes.rect(true, vx - rSel, vy - rSel, rSel * 2, rSel * 2);
        shapes.setColorWith(0.36, 0.85, 1.0, 1.0);
        shapes.rect(false, vx - rSel - 1.2 * px, vy - rSel - 1.2 * px, (rSel + 1.2 * px) * 2, (rSel + 1.2 * px) * 2);
      } else {
        if (hasOv) {
          shapes.setColorWith(0.98, 0.62, 0.25, 0.92);
        } else if (isHull) {
          shapes.setColorWith(0.24, 0.88, 1.0, 0.92);
        } else {
          shapes.setColorWith(0.68, 0.56, 1.0, 0.92);
        }
        shapes.rect(true, vx - rNorm, vy - rNorm, rNorm * 2, rNorm * 2);
        shapes.setColorWith(0.06, 0.08, 0.12, 0.95);
        shapes.rect(false, vx - rNorm, vy - rNorm, rNorm * 2, rNorm * 2);
      }
    }

    // 5. Marquee box selection rectangle
    if (this.meshMarquee) {
      var m = this.meshMarquee;
      var mx = Math.min(m.startWorldX, m.curWorldX);
      var my = Math.min(m.startWorldY, m.curWorldY);
      var mw = Math.abs(m.curWorldX - m.startWorldX);
      var mh = Math.abs(m.curWorldY - m.startWorldY);
      shapes.setColorWith(0.36, 0.55, 1.0, 0.18);
      shapes.rect(true, mx, my, mw, mh);
      shapes.setColorWith(0.45, 0.7, 1.0, 0.92);
      shapes.rect(false, mx, my, mw, mh);
    }
  };

  SpinePreviewEngine.prototype._drawTransformGizmo = function (shapes) {
    var g = this.getGizmoGeometry();
    if (!g) return;
    var activePart = this.activeGizmoDrag ? this.activeGizmoDrag.part : this.hoveredGizmoPart;
    var px = g.px;

    var drawThickLine = function (x1, y1, x2, y2, width) {
      if (typeof shapes.rectLine === 'function') {
        shapes.rectLine(true, x1, y1, x2, y2, width);
      } else {
        shapes.line(x1, y1, x2, y2);
      }
    };

    if (this.transformTool === 'rotate') {
      var isHot = activePart === 'ring';
      // Outer interactive rotation ring
      shapes.setColorWith(isHot ? 1.0 : 0.36, isHot ? 0.92 : 0.68, isHot ? 0.45 : 1.0, isHot ? 1.0 : 0.92);
      shapes.circle(false, g.bx, g.by, g.ringRadius, null, 48);
      shapes.circle(false, g.bx, g.by, g.ringRadius + 1.4 * px, null, 48);

      // Subtle 45-degree reference ticks around ring
      shapes.setColorWith(1.0, 1.0, 1.0, 0.38);
      for (var t = 0; t < 8; t++) {
        var ang = (t * Math.PI) / 4;
        var ca = Math.cos(ang), sa = Math.sin(ang);
        var r0 = g.ringRadius - 4 * px;
        var r1 = g.ringRadius + 4 * px;
        shapes.line(g.bx + ca * r0, g.by + sa * r0, g.bx + ca * r1, g.by + sa * r1);
      }

      // Live drag angle indicator lines
      if (this.activeGizmoDrag && this.activeGizmoDrag.tool === 'rotate') {
        var a0 = this.activeGizmoDrag.startAng * (Math.PI / 180);
        var a1 = this.activeGizmoDrag.curAng * (Math.PI / 180);
        shapes.setColorWith(1.0, 1.0, 1.0, 0.55);
        shapes.line(g.bx, g.by, g.bx + Math.cos(a0) * g.ringRadius, g.by + Math.sin(a0) * g.ringRadius);
        shapes.setColorWith(1.0, 0.85, 0.25, 1.0);
        drawThickLine(g.bx, g.by, g.bx + Math.cos(a1) * (g.ringRadius + 8 * px), g.by + Math.sin(a1) * (g.ringRadius + 8 * px), 2.2 * px);
      }
      return;
    }

    // X axis (Red) and Y axis (Green) for Move / Scale / Shear
    var xHot = activePart === 'x' || activePart === 'xy';
    var yHot = activePart === 'y' || activePart === 'xy';
    var cHot = activePart === 'xy';
    var lw = 2.4 * px;

    // X stem
    shapes.setColorWith(xHot ? 1.0 : 0.96, xHot ? 0.88 : 0.3, xHot ? 0.32 : 0.34, 1.0);
    drawThickLine(g.bx, g.by, g.tipX.x, g.tipX.y, xHot ? lw * 1.35 : lw);

    // Y stem
    shapes.setColorWith(yHot ? 1.0 : 0.26, yHot ? 0.95 : 0.88, yHot ? 0.42 : 0.46, 1.0);
    drawThickLine(g.bx, g.by, g.tipY.x, g.tipY.y, yHot ? lw * 1.35 : lw);

    // Distinct tip shapes per tool (Cocos Creator / Unity convention!)
    var tipR = 7 * px;
    if (this.transformTool === 'translate') {
      // Arrowhead tips
      var drawArrow = function (tip, u, r, gCol, bCol) {
        var perpX = -u.y, perpY = u.x;
        var baseX = tip.x - u.x * (tipR * 1.7), baseY = tip.y - u.y * (tipR * 1.7);
        var p1x = baseX + perpX * (tipR * 0.72), p1y = baseY + perpY * (tipR * 0.72);
        var p2x = baseX - perpX * (tipR * 0.72), p2y = baseY - perpY * (tipR * 0.72);
        shapes.setColorWith(r, gCol, bCol, 1.0);
        shapes.triangle(true, tip.x + u.x * (tipR * 0.4), tip.y + u.y * (tipR * 0.4), p1x, p1y, p2x, p2y);
      };
      drawArrow(g.tipX, g.uX, xHot ? 1.0 : 0.98, xHot ? 0.88 : 0.32, xHot ? 0.32 : 0.36);
      drawArrow(g.tipY, g.uY, yHot ? 1.0 : 0.28, yHot ? 0.95 : 0.9, yHot ? 0.42 : 0.48);
    } else if (this.transformTool === 'scale') {
      // Square box tips
      var sBox = 5.5 * px;
      shapes.setColorWith(xHot ? 1.0 : 0.98, xHot ? 0.88 : 0.32, xHot ? 0.32 : 0.36, 1.0);
      shapes.rect(true, g.tipX.x - sBox, g.tipX.y - sBox, sBox * 2, sBox * 2);
      shapes.setColorWith(yHot ? 1.0 : 0.28, yHot ? 0.95 : 0.9, yHot ? 0.42 : 0.48, 1.0);
      shapes.rect(true, g.tipY.x - sBox, g.tipY.y - sBox, sBox * 2, sBox * 2);
    } else if (this.transformTool === 'shear') {
      // Diamond / Skew tips
      var drawDiamond = function (tip, r, gCol, bCol) {
        var dr = 6.5 * px;
        shapes.setColorWith(r, gCol, bCol, 1.0);
        shapes.triangle(true, tip.x, tip.y + dr, tip.x + dr, tip.y, tip.x, tip.y - dr);
        shapes.triangle(true, tip.x, tip.y + dr, tip.x - dr, tip.y, tip.x, tip.y - dr);
      };
      drawDiamond(g.tipX, xHot ? 1.0 : 0.98, xHot ? 0.88 : 0.32, xHot ? 0.32 : 0.36);
      drawDiamond(g.tipY, yHot ? 1.0 : 0.28, yHot ? 0.95 : 0.9, yHot ? 0.42 : 0.48);
    }

    // Center XY / Uniform drag square
    var cr = 7.5 * px;
    shapes.setColorWith(cHot ? 1.0 : 0.98, cHot ? 0.95 : 0.78, cHot ? 0.55 : 0.2, cHot ? 0.9 : 0.45);
    shapes.rect(true, g.bx - cr, g.by - cr, cr * 2, cr * 2);
    shapes.setColorWith(1.0, 0.88, 0.3, 1.0);
    shapes.rect(false, g.bx - cr, g.by - cr, cr * 2, cr * 2);
  };

  SpinePreviewEngine.prototype._drawBoneGizmo = function (shapes, bone, skX, skY, px, primary) {
    var wp = this.getBoneWorldPose(bone);
    if (!wp) return;
    var bx = skX + wp.worldX;
    var by = skY + wp.worldY;
    var len = (bone.data && bone.data.length > 0) ? bone.data.length : (26 * px);
    var tipX = bx + len * wp.a;
    var tipY = by + len * wp.c;

    // Bone wedge
    var alpha = primary ? 0.98 : 0.65;
    if (primary) {
      shapes.setColorWith(1.0, 0.78, 0.2, alpha);
    } else {
      shapes.setColorWith(0.35, 0.85, 1.0, alpha);
    }

    if (bone.data && bone.data.length > 0) {
      var dx = tipX - bx;
      var dy = tipY - by;
      var dist = Math.sqrt(dx * dx + dy * dy) || 1;
      var nx = (-dy / dist) * Math.min(dist * 0.14, 7 * px);
      var ny = (dx / dist) * Math.min(dist * 0.14, 7 * px);
      var midX = bx + dx * 0.18;
      var midY = by + dy * 0.18;
      shapes.line(bx, by, midX + nx, midY + ny);
      shapes.line(midX + nx, midY + ny, tipX, tipY);
      shapes.line(tipX, tipY, midX - nx, midY - ny);
      shapes.line(midX - nx, midY - ny, bx, by);
    }

    // Local X (red) and Local Y (green) axis arrows
    var axisLen = (primary ? 34 : 20) * px;
    var xLen = Math.sqrt(wp.a * wp.a + wp.c * wp.c) || 1;
    var yLen = Math.sqrt(wp.b * wp.b + wp.d * wp.d) || 1;
    shapes.setColorWith(1.0, 0.34, 0.38, alpha);
    shapes.line(bx, by, bx + (wp.a / xLen) * axisLen, by + (wp.c / xLen) * axisLen);
    shapes.setColorWith(0.28, 0.92, 0.52, alpha);
    shapes.line(bx, by, bx + (wp.b / yLen) * axisLen, by + (wp.d / yLen) * axisLen);

    // Joint ring + diamond
    var r = (primary ? 6 : 4) * px;
    shapes.setColorWith(primary ? 1.0 : 0.35, primary ? 0.82 : 0.88, primary ? 0.25 : 1.0, 1.0);
    shapes.line(bx - r, by, bx, by + r);
    shapes.line(bx, by + r, bx + r, by);
    shapes.line(bx + r, by, bx, by - r);
    shapes.line(bx, by - r, bx - r, by);
    shapes.circle(false, bx, by, r * 1.45, null, 20);
  };

  SpinePreviewEngine.prototype._getConstraintListByType = function (constraintType) {
    if (!this.skeleton) return null;
    if (constraintType === 'ik') return this.skeleton.ikConstraints || [];
    if (constraintType === 'transform') return this.skeleton.transformConstraints || [];
    if (constraintType === 'path') return this.skeleton.pathConstraints || [];
    if (constraintType === 'physics') return this.skeleton.physicsConstraints || [];
    return null;
  };

  SpinePreviewEngine.prototype.screenToWorld = function (clientX, clientY) {
    if (!this.canvas || !this._lastView) return null;
    var rect = this.canvas.getBoundingClientRect();
    var view = this._lastView;
    var nx = (clientX - rect.left) / Math.max(1, rect.width);
    var ny = 1 - ((clientY - rect.top) / Math.max(1, rect.height));
    return {
      x: view.x + nx * view.width,
      y: view.y + ny * view.height
    };
  };

  function pointInPolygon(px, py, verts) {
    var inside = false;
    var n = verts.length;
    for (var i = 0, j = n - 2; i < n; j = i, i += 2) {
      var xi = verts[i], yi = verts[i + 1];
      var xj = verts[j], yj = verts[j + 1];
      var intersect = ((yi > py) !== (yj > py)) &&
        (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /**
   * Click-to-pick nearest Bone joint (priority when Bones overlay active or very close)
   * or topmost visible Slot attachment under pointer.
   */
  SpinePreviewEngine.prototype.pickNodeAt = function (clientX, clientY) {
    if (!this.skeleton || !this._lastView) return null;
    var pt = this.screenToWorld(clientX, clientY);
    if (!pt) return null;

    var px = Math.max(0.5, this._lastView.worldScale);
    var skX = this.skeleton.x || 0;
    var skY = this.skeleton.y || 0;

    // 1. Check bone joints (larger radius when drawBones is enabled)
    var boneHitRadius = (this.options.drawBones ? 14 : 7) * px;
    var bestBone = null;
    var bestDist = boneHitRadius;
    var bones = this.skeleton.bones || [];
    for (var b = bones.length - 1; b >= 0; b--) {
      var wp = this.getBoneWorldPose(bones[b]);
      if (!wp) continue;
      var dx = (skX + wp.worldX) - pt.x;
      var dy = (skY + wp.worldY) - pt.y;
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d < bestDist) {
        bestDist = d;
        bestBone = { type: 'bone', index: b, name: bones[b].data.name };
      }
    }
    if (bestBone && this.options.drawBones) return bestBone;

    // 2. Check visible slots from top of drawOrder down to bottom
    var drawOrder = this.getDrawOrderSlots();
    for (var s = drawOrder.length - 1; s >= 0; s--) {
      var slot = drawOrder[s];
      var slotIdx = slot.data ? slot.data.index : this.skeleton.slots.indexOf(slot);
      if (!this.isSlotVisible(slotIdx)) continue;
      var att = this.getSlotAttachment(slot);
      if (!att) continue;
      var poly = this.computeAttachmentWorldPoly(slot, att);
      if (!poly || poly.vertices.length < 6) continue;
      if (pointInPolygon(pt.x, pt.y, poly.vertices)) {
        return { type: 'slot', index: slotIdx, name: slot.data.name };
      }
    }

    return bestBone;
  };

  SpinePreviewEngine.prototype.focusOnNode = function (sel) {
    if (!sel || !this.skeleton || !this._lastView) return;
    var targetX = null;
    var targetY = null;
    var skX = this.skeleton.x || 0;
    var skY = this.skeleton.y || 0;

    if (sel.type === 'bone') {
      var bone = this.skeleton.bones[sel.index];
      var wp = this.getBoneWorldPose(bone);
      if (wp) {
        targetX = skX + wp.worldX;
        targetY = skY + wp.worldY;
      }
    } else if (sel.type === 'slot') {
      var slot = this.skeleton.slots[sel.index];
      if (slot) {
        var att = this.getSlotAttachment(slot);
        var poly = att ? this.computeAttachmentWorldPoly(slot, att) : null;
        if (poly && poly.vertices.length >= 2) {
          var sx = 0, sy = 0, cnt = poly.vertices.length / 2;
          for (var i = 0; i < poly.vertices.length; i += 2) {
            sx += poly.vertices[i];
            sy += poly.vertices[i + 1];
          }
          targetX = sx / cnt;
          targetY = sy / cnt;
        } else if (slot.bone) {
          var bwp = this.getBoneWorldPose(slot.bone);
          if (bwp) {
            targetX = skX + bwp.worldX;
            targetY = skY + bwp.worldY;
          }
        }
      }
    }

    if (targetX === null || targetY === null) return;
    var centerX = (this.bounds.offset.x + this.bounds.size.x / 2) || 0;
    var centerY = (this.bounds.offset.y + this.bounds.size.y / 2) || 0;
    var worldScale = this.baseWorldScale / this.viewScale;
    this.panX = -(targetX - centerX) / worldScale;
    this.panY = (targetY - centerY) / worldScale;
    if (this.callbacks.onCameraChange) {
      this.callbacks.onCameraChange(this.viewScale, this.panX, this.panY);
    }
  };

  global.SpinePreviewEngine = SpinePreviewEngine;
  global.SpinePreviewEngine.loadRuntime = loadRuntime;
})(window);

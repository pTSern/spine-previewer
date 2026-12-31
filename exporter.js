/**
 * SpineExporter — Export Modified Spine Assets, Changes Manifest, Preview & Baked Parts as .zip
 * Also exposes shared zero-dependency Store ZIP builder (window.SpineZipUtils).
 */
(function (global) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  // =========================================================================
  // Shared Zero-Dependency Store ZIP Builder (CRC32 + UTF-8 Filenames)
  // =========================================================================

  var CRC_TABLE = (function () {
    var tbl = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[n] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(bytes) {
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipBlob(files) {
    var enc = new TextEncoder();
    var localParts = [];
    var centralParts = [];
    var offset = 0;

    for (var i = 0; i < files.length; i++) {
      var nameBytes = enc.encode(files[i].name);
      var data = files[i].bytes;
      var crc = crc32(data);
      var size = data.length;

      var lh = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      localParts.push(lh, data);

      var ch = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centralParts.push(ch);

      offset += lh.length + size;
    }

    var centralSize = 0;
    for (var j = 0; j < centralParts.length; j++) centralSize += centralParts[j].length;

    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob(localParts.concat(centralParts, [eocd]), { type: 'application/zip' });
  }

  function canvasToBlobAsync(canvas, mime, quality) {
    return new Promise(function (resolve) {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(function (blob) { resolve(blob); }, mime || 'image/png', quality);
      } else {
        try {
          var bin = atob(canvas.toDataURL(mime || 'image/png', quality).split(',')[1]);
          var arr = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          resolve(new Blob([arr], { type: mime || 'image/png' }));
        } catch (_) {
          resolve(null);
        }
      }
    });
  }

  function sanitizeFilename(name) {
    return String(name || 'part')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/[^a-zA-Z0-9._\-\/]/g, '_');
  }

  function triggerDownload(url, filename) {
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  global.SpineZipUtils = {
    crc32: crc32,
    buildZipBlob: buildZipBlob,
    canvasToBlobAsync: canvasToBlobAsync,
    sanitizeFilename: sanitizeFilename,
    triggerDownload: triggerDownload
  };

  // =========================================================================
  // Formatting & Spine JSON Patching Helpers
  // =========================================================================

  var RAD_DEG = 180 / Math.PI;
  var TEXT_ENC = new TextEncoder();

  function r4(v) {
    if (typeof v !== 'number' || !isFinite(v)) return 0;
    var n = Math.round(v * 10000) / 10000;
    return Object.is(n, -0) ? 0 : n;
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, isFinite(v) ? v : 0));
  }

  function rgbaToSpineHex(c) {
    if (!c) return 'ffffffff';
    var toHex = function (f) {
      var n = Math.round(clamp01(f) * 255);
      return (n < 16 ? '0' : '') + n.toString(16);
    };
    return (toHex(c.r) + toHex(c.g) + toHex(c.b) + toHex(c.a)).toLowerCase();
  }

  function setOrDeleteDefault(obj, key, val, defVal) {
    var rounded = r4(val);
    if (Math.abs(rounded - defVal) < 0.0001) {
      delete obj[key];
    } else {
      obj[key] = rounded;
    }
  }

  function readImageEntryBytes(imgEntry, fallbackImg) {
    if (imgEntry && imgEntry.file) {
      if (typeof imgEntry.file.arrayBuffer === 'function') {
        return imgEntry.file.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
      }
      return new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () { resolve(new Uint8Array(r.result)); };
        r.onerror = function () { reject(r.error); };
        r.readAsArrayBuffer(imgEntry.file);
      });
    }
    if (imgEntry && imgEntry.url) {
      return fetch(imgEntry.url).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.arrayBuffer();
      }).then(function (buf) { return new Uint8Array(buf); });
    }
    if (fallbackImg) {
      var c = document.createElement('canvas');
      c.width = fallbackImg.naturalWidth || fallbackImg.width || 1;
      c.height = fallbackImg.naturalHeight || fallbackImg.height || 1;
      c.getContext('2d').drawImage(fallbackImg, 0, 0);
      return canvasToBlobAsync(c, 'image/png').then(function (blob) {
        c.width = 0; c.height = 0;
        return blob ? blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); }) : null;
      });
    }
    return Promise.resolve(null);
  }

  function nextFrame() {
    return new Promise(function (resolve) { requestAnimationFrame(function () { resolve(); }); });
  }

  // =========================================================================
  // SpineExporter Controller
  // =========================================================================

  function SpineExporter(engine, atlasViewer) {
    this.engine = engine;
    this.atlasViewer = atlasViewer;
    this._exporting = false;
    this._lastExportResult = null;
    this._bindModalEvents();
  }

  SpineExporter.prototype._bindModalEvents = function () {
    var self = this;
    var modal = $('exportModal');
    if (modal) {
      modal.addEventListener('click', function (e) {
        if (e.target === modal && !self._exporting) self.closeModal();
      });
    }
    var btnClose = $('btnCloseExportModal');
    if (btnClose) {
      btnClose.addEventListener('click', function () {
        if (!self._exporting) self.closeModal();
      });
    }
    var btnCancel = $('btnCancelExportModal');
    if (btnCancel) {
      btnCancel.addEventListener('click', function () {
        if (!self._exporting) self.closeModal();
      });
    }
    var btnConfirm = $('btnConfirmExportZip');
    if (btnConfirm) {
      btnConfirm.addEventListener('click', function () {
        self.runExportFromModal();
      });
    }
  };

  /**
   * Counts all active user modifications (bone overrides, slot overrides, hidden/solo slots).
   */
  SpineExporter.prototype.getChangesSummary = function () {
    var engine = this.engine;
    var skel = engine && engine.skeleton;
    var bundle = engine && engine.activeBundle;
    var bones = [];
    var slots = [];
    var hiddenSlots = [];
    var meshes = [];
    var drawOrder = null;

    if (skel) {
      var bKeys = Object.keys(engine.boneOverrides || {});
      for (var i = 0; i < bKeys.length; i++) {
        var bIdx = parseInt(bKeys[i], 10);
        var bone = skel.bones[bIdx];
        var ov = engine.boneOverrides[bKeys[i]];
        if (!bone || !ov) continue;
        var lp = engine.getBoneLocalPose(bone) || bone;
        var wp = engine.getBoneWorldPose(bone) || bone;
        var origSetup = engine.getOriginalBoneSetup ? engine.getOriginalBoneSetup(bIdx) : engine.getBoneSetupPose(bone);
        var curSetup = engine.getBoneSetupPose(bone) || origSetup;
        var d = bone.data;
        var delta = {};
        if (typeof ov.x === 'number') delta.dx = r4(ov.x - origSetup.x);
        if (typeof ov.y === 'number') delta.dy = r4(ov.y - origSetup.y);
        if (typeof ov.rotation === 'number') delta.dRotation = r4(ov.rotation - origSetup.rotation);
        if (typeof ov.scaleX === 'number') delta.scaleRatioX = Math.abs(origSetup.scaleX) > 1e-6 ? r4(ov.scaleX / origSetup.scaleX) : r4(ov.scaleX);
        if (typeof ov.scaleY === 'number') delta.scaleRatioY = Math.abs(origSetup.scaleY) > 1e-6 ? r4(ov.scaleY / origSetup.scaleY) : r4(ov.scaleY);
        if (typeof ov.shearX === 'number') delta.dShearX = r4(ov.shearX - origSetup.shearX);
        if (typeof ov.shearY === 'number') delta.dShearY = r4(ov.shearY - origSetup.shearY);
        bones.push({
          index: bIdx,
          name: d.name,
          overrides: Object.assign({}, ov),
          delta: delta,
          setup: {
            x: r4(origSetup.x), y: r4(origSetup.y), rotation: r4(origSetup.rotation),
            scaleX: r4(origSetup.scaleX), scaleY: r4(origSetup.scaleY),
            shearX: r4(origSetup.shearX), shearY: r4(origSetup.shearY)
          },
          newSetup: {
            x: r4(curSetup.x), y: r4(curSetup.y), rotation: r4(curSetup.rotation),
            scaleX: r4(curSetup.scaleX), scaleY: r4(curSetup.scaleY),
            shearX: r4(curSetup.shearX), shearY: r4(curSetup.shearY)
          },
          currentLocal: {
            x: r4(lp.x), y: r4(lp.y), rotation: r4(lp.rotation),
            scaleX: r4(lp.scaleX), scaleY: r4(lp.scaleY),
            shearX: r4(lp.shearX), shearY: r4(lp.shearY)
          },
          currentWorld: {
            x: r4(wp.worldX), y: r4(wp.worldY),
            rotationX: r4(Math.atan2(wp.c, wp.a) * RAD_DEG),
            scaleX: r4(Math.sqrt(wp.a * wp.a + wp.c * wp.c)),
            scaleY: r4(Math.sqrt(wp.b * wp.b + wp.d * wp.d))
          }
        });
      }

      var sKeys = Object.keys(engine.slotOverrides || {});
      for (var j = 0; j < sKeys.length; j++) {
        var sIdx = parseInt(sKeys[j], 10);
        var slot = skel.slots[sIdx];
        var sov = engine.slotOverrides[sKeys[j]];
        if (!slot || !sov) continue;
        var sd = slot.data;
        var setupCol = engine.getSlotSetupColor ? engine.getSlotSetupColor(slot) : sd.color;
        var entry = {
          index: sIdx,
          name: sd.name,
          bone: slot.bone && slot.bone.data ? slot.bone.data.name : null,
          setupAttachment: sd.attachmentName || null,
          setupColor: rgbaToSpineHex(setupCol)
        };
        if (Object.prototype.hasOwnProperty.call(sov, 'attachmentName')) {
          entry.attachment = sov.attachmentName || null;
        }
        if (sov.color) {
          entry.color = rgbaToSpineHex(sov.color);
          entry.rgba = { r: r4(sov.color.r), g: r4(sov.color.g), b: r4(sov.color.b), a: r4(sov.color.a) };
        }
        slots.push(entry);
      }

      if (engine.hasHiddenOrSoloSlots()) {
        for (var s = 0; s < skel.slots.length; s++) {
          if (!engine.isSlotVisible(s)) {
            hiddenSlots.push({
              index: s,
              name: skel.slots[s].data.name
            });
          }
        }
      }

      // Mesh deform overrides & Region -> Mesh conversions
      var seenMeshSlots = {};
      var mKeys = Object.keys(engine.meshOverrides || {});
      var cKeys = Object.keys(engine.meshConvertedAttachments || {});
      var allMeshKeys = mKeys.concat(cKeys);
      for (var mk = 0; mk < allMeshKeys.length; mk++) {
        var msIdx = parseInt(allMeshKeys[mk], 10);
        if (seenMeshSlots[msIdx]) continue;
        seenMeshSlots[msIdx] = true;
        var mSlot = skel.slots[msIdx];
        if (!mSlot) continue;
        var mOv = engine.meshOverrides && engine.meshOverrides[msIdx];
        var mConv = engine.meshConvertedAttachments && engine.meshConvertedAttachments[msIdx];
        var mAtt = (mOv && mOv.attachment) || (mConv && mConv.meshAttachment) || engine.getSlotAttachment(mSlot);
        meshes.push({
          slotIndex: msIdx,
          slotName: mSlot.data.name,
          attachmentName: (mOv && mOv.attachmentName) || (mConv && mConv.attachmentName) || (mAtt && mAtt.name) || 'mesh',
          placeholderKey: (mOv && mOv.placeholderKey) || (mConv && mConv.placeholderKey) || (engine.getSlotAttachmentPlaceholderName ? engine.getSlotAttachmentPlaceholderName(mSlot, mAtt) : null) || 'mesh',
          isWeighted: !!(mAtt && mAtt.bones),
          convertedFromRegion: !!mConv,
          grid: mConv ? (mConv.cols + 'x' + mConv.rows) : null,
          vertexCount: mAtt && mAtt.worldVerticesLength ? (mAtt.worldVerticesLength >> 1) : 0,
          hasDeform: !!(mOv && mOv.delta && mOv.delta.some(function (v) { return Math.abs(v) > 1e-4; }))
        });
      }

      if (engine.hasDrawOrderOverride()) {
        var curOrder = engine.drawOrderOverride.slice();
        var movedCount = 0;
        for (var di = 0; di < curOrder.length; di++) {
          if (curOrder[di] !== di) movedCount++;
        }
        drawOrder = {
          indices: curOrder,
          slotNames: curOrder.map(function (idx) { return skel.slots[idx] ? skel.slots[idx].data.name : ('slot_' + idx); }),
          movedSlotsCount: movedCount
        };
      }
    }

    var animations = (engine && typeof engine.getModifiedAnimationsSummary === 'function')
      ? engine.getModifiedAnimationsSummary()
      : [];

    var totalChanges = bones.length + slots.length + hiddenSlots.length + meshes.length + (drawOrder ? 1 : 0) + animations.length;
    return {
      bundleName: bundle ? bundle.name : '',
      skeletonName: bundle ? bundle.skeletonName : '',
      skeletonType: bundle ? bundle.skeletonType : '',
      rawVersion: bundle ? bundle.rawVersion : '',
      runtimeVersion: engine ? engine.runtimeVersion : '',
      activeSkins: engine ? (engine.selectedSkins || []).slice() : [],
      activeAnimation: engine ? (engine.currentAnimation || null) : null,
      currentTime: engine ? r4(engine.currentTime || 0) : 0,
      flipX: !!(engine && engine.options && engine.options.flipX),
      flipY: !!(engine && engine.options && engine.options.flipY),
      bones: bones,
      slots: slots,
      hiddenSlots: hiddenSlots,
      meshes: meshes,
      drawOrder: drawOrder,
      animations: animations,
      soloSlotIndex: engine ? engine.soloSlotIndex : -1,
      totalChanges: totalChanges
    };
  };

  /**
   * Produces a rich, AI-friendly diff payload of all pending user edits in the browser editor,
   * including exact modified animation track keys & version-accurate JSON fragments.
   */
  SpineExporter.prototype.getDetailedChangesForAI = function (options) {
    options = options || {};
    var summary = this.getChangesSummary();
    var bundle = this.engine && this.engine.activeBundle;
    var srcJson = (this.engine && typeof this.engine._getSourceJson === 'function')
      ? this.engine._getSourceJson()
      : null;

    var detailedAnimations = [];
    for (var i = 0; i < summary.animations.length; i++) {
      var am = summary.animations[i];
      var origAnimJson = (srcJson && srcJson.animations) ? srcJson.animations[am.name] : null;
      var patchedAnimJson = (this.engine && typeof this.engine.serializeModifiedAnimationToJson === 'function')
        ? this.engine.serializeModifiedAnimationToJson(am.name, origAnimJson)
        : null;
      var extracted = (this.engine && typeof this.engine.extractAnimationTracks === 'function')
        ? this.engine.extractAnimationTracks(am.name)
        : { tracks: [] };

      var editedTrackSet = {};
      for (var t = 0; t < am.editedTracks.length; t++) editedTrackSet[am.editedTracks[t]] = true;

      var trackSummaries = [];
      for (var k = 0; k < extracted.tracks.length; k++) {
        var tr = extracted.tracks[k];
        if (!am.globalRetimed && !editedTrackSet[tr.id]) continue;
        trackSummaries.push({
          id: tr.id,
          category: tr.category,
          ownerName: tr.ownerName,
          propType: tr.propType,
          keyCount: tr.keys.length,
          keys: tr.keys.map(function (kf) {
            return {
              time: kf.time,
              frame: Math.round(kf.time * 30),
              values: kf.values,
              curveType: kf.curveType,
              bezier: kf.curveType === 'bezier' ? kf.bezier : undefined
            };
          })
        });
      }

      var item = Object.assign({}, am, {
        tracks: trackSummaries
      });
      if (options.includeAnimationJson !== false && patchedAnimJson) {
        item.patchedAnimationJson = patchedAnimJson;
      }
      detailedAnimations.push(item);
    }

    var payload = {
      skeleton: {
        name: summary.bundleName,
        file: summary.skeletonName,
        relPath: (bundle && bundle.skeleton && bundle.skeleton.entry && bundle.skeleton.entry.path) || null,
        folder: (bundle && bundle.folder) || null,
        type: summary.skeletonType,
        spineVersion: summary.rawVersion,
        runtimeVersion: summary.runtimeVersion
      },
      viewState: {
        activeSkins: summary.activeSkins,
        activeAnimation: summary.activeAnimation,
        time: summary.currentTime,
        frame: Math.round((summary.currentTime || 0) * 30),
        flipX: summary.flipX,
        flipY: summary.flipY
      },
      totalChanges: summary.totalChanges,
      changes: {
        bones: summary.bones,
        slots: summary.slots,
        hiddenSlots: summary.hiddenSlots,
        soloSlotIndex: summary.soloSlotIndex,
        meshes: summary.meshes,
        drawOrder: summary.drawOrder,
        animations: detailedAnimations
      }
    };

    if (options.includePatchedJson && bundle && bundle.skeletonType === 'json') {
      payload.patchedSkeletonJson = this.buildPatchedSkeletonJson({
        patchMode: options.patchMode || 'overrides',
        applyHiddenSlots: options.applyHiddenSlots !== undefined ? !!options.applyHiddenSlots : (summary.hiddenSlots.length > 0),
        applyAnimEdits: options.applyAnimEdits !== false,
        syncOverridesToAnimations: options.syncOverridesToAnimations !== false
      });
    }

    return payload;
  };

  SpineExporter.prototype.updateTopbarBadge = function () {
    var btn = $('btnExportZip');
    var badge = $('exportChangeBadge');
    var hasBundle = !!(this.engine && this.engine.activeBundle && this.engine.skeleton);
    if (btn) btn.disabled = !hasBundle;
    if (!badge) return;
    if (!hasBundle) {
      badge.classList.add('hidden');
      return;
    }
    var sum = this.getChangesSummary();
    if (sum.totalChanges > 0) {
      badge.textContent = String(sum.totalChanges);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  };

  SpineExporter.prototype.openModal = function () {
    if (!this.engine || !this.engine.activeBundle || !this.engine.skeleton) return;
    var modal = $('exportModal');
    if (!modal) return;

    var summary = this.getChangesSummary();
    var isJson = summary.skeletonType === 'json';

    // Update header & binary warning
    var titleEl = $('exportModalSubtitle');
    if (titleEl) {
      titleEl.textContent = summary.bundleName + ' (Spine ' + summary.rawVersion + ' · ' + summary.skeletonType.toUpperCase() + ')';
    }

    var binNotice = $('exportBinaryNotice');
    if (binNotice) binNotice.classList.toggle('hidden', isJson);

    var modeWrap = $('exportPatchModeGroup');
    if (modeWrap) modeWrap.classList.toggle('hidden', !isJson);

    var chkHidden = $('chkExportApplyHidden');
    if (chkHidden) {
      chkHidden.checked = summary.hiddenSlots.length > 0;
      chkHidden.disabled = !isJson;
    }

    var chkAnim = $('chkExportAnimEdits');
    if (chkAnim) {
      chkAnim.checked = summary.animations.length > 0;
      chkAnim.disabled = !isJson;
    }

    // Render live changes diff list
    var listEl = $('exportChangesList');
    if (listEl) {
      listEl.innerHTML = '';
      if (summary.totalChanges === 0) {
        listEl.innerHTML = '<div class="export-empty-note">No bone or slot overrides yet — will export current Spine package, pose state, and selected extras.</div>';
      } else {
        for (var i = 0; i < summary.bones.length; i++) {
          var b = summary.bones[i];
          var parts = [];
          for (var k in b.overrides) {
            if (Object.prototype.hasOwnProperty.call(b.overrides, k)) {
              parts.push(k + ': ' + b.setup[k] + ' → ' + r4(b.overrides[k]));
            }
          }
          addDiffRow(listEl, 'BONE', 'badge-bone', b.name, parts.join(', '));
        }
        for (var j = 0; j < summary.slots.length; j++) {
          var s = summary.slots[j];
          var sp = [];
          if (Object.prototype.hasOwnProperty.call(s, 'attachment')) {
            sp.push('attach: ' + (s.setupAttachment || 'none') + ' → ' + (s.attachment || 'none'));
          }
          if (s.color) {
            sp.push('color: #' + s.color.toUpperCase());
          }
          addDiffRow(listEl, 'SLOT', 'badge-slot', s.name, sp.join(', '));
        }
        if (summary.hiddenSlots.length > 0) {
          var hNames = summary.hiddenSlots.slice(0, 6).map(function (h) { return h.name; }).join(', ');
          if (summary.hiddenSlots.length > 6) hNames += ' +' + (summary.hiddenSlots.length - 6) + ' more';
          addDiffRow(listEl, 'HIDE', 'badge-constraint', summary.hiddenSlots.length + ' hidden slot(s)', hNames);
        }
        for (var mi = 0; mi < summary.meshes.length; mi++) {
          var mm = summary.meshes[mi];
          var mDesc = [];
          if (mm.convertedFromRegion) mDesc.push('Region → ' + mm.grid + ' Mesh');
          if (mm.hasDeform) mDesc.push('deformed (' + mm.vertexCount + ' verts' + (mm.isWeighted ? ', weighted' : '') + ')');
          addDiffRow(listEl, 'MESH', 'badge-mesh', mm.slotName + ' / ' + mm.attachmentName, mDesc.join(' · '));
        }
        if (summary.drawOrder) {
          addDiffRow(listEl, 'ORDER', 'badge-slot', 'Draw Order', summary.drawOrder.movedSlotsCount + ' slot(s) reordered');
        }
        for (var a = 0; a < summary.animations.length; a++) {
          var am = summary.animations[a];
          var durInfo = Math.abs(am.originalDuration - am.currentDuration) > 0.001
            ? (' · ' + am.originalDuration.toFixed(2) + 's → ' + am.currentDuration.toFixed(2) + 's')
            : (' · ' + am.currentDuration.toFixed(2) + 's');
          var trackInfo = am.globalRetimed
            ? ('retimed all tracks (' + am.timelinesCount + ')')
            : (am.editedTracks.length + ' edited track(s)');
          addDiffRow(listEl, 'ANIM', 'badge-constraint', am.name, trackInfo + durInfo);
        }
      }
    }

    this._setExportStatus('');
    $('btnConfirmExportZip').disabled = false;
    modal.classList.remove('hidden');
  };

  SpineExporter.prototype.closeModal = function () {
    var modal = $('exportModal');
    if (modal) modal.classList.add('hidden');
  };

  SpineExporter.prototype._setExportStatus = function (text) {
    var el = $('exportProgressText');
    if (el) el.textContent = text || '';
  };

  /**
   * Produces a patched deep copy of the original Spine JSON applying either:
   * - 'overrides': only user bone/slot overrides (+ optional hidden slots cleared)
   * - 'bakePose': current live pose of ALL bones & slots written to Setup Pose
   */
  SpineExporter.prototype.buildPatchedSkeletonJson = function (options) {
    var bundle = this.engine.activeBundle;
    var skel = this.engine.skeleton;
    if (!bundle || bundle.skeletonType !== 'json' || !bundle.skeleton || !bundle.skeleton.text) {
      return null;
    }

    var json = JSON.parse(bundle.skeleton.text);
    var mode = options.patchMode || 'overrides';
    var applyHidden = !!options.applyHiddenSlots;
    var syncOverridesToAnims = options.syncOverridesToAnimations !== false;
    var isV4 = this.engine.isV4Runtime ? this.engine.isV4Runtime() : false;

    // Index json.bones and json.slots by name
    var jsonBonesByName = {};
    if (Array.isArray(json.bones)) {
      for (var i = 0; i < json.bones.length; i++) {
        jsonBonesByName[json.bones[i].name] = json.bones[i];
      }
    }
    var jsonSlotsByName = {};
    if (Array.isArray(json.slots)) {
      for (var j = 0; j < json.slots.length; j++) {
        jsonSlotsByName[json.slots[j].name] = json.slots[j];
      }
    }

    // Track slot overrides / hidden slots that must stay consistent across animations
    var overriddenSlotAttachments = {}; // slotName -> true
    var overriddenSlotColors = {};      // slotName -> true

    // Apply Dope Sheet animation edits FIRST so subsequent bakePose compensation or override sync sees final tracks
    if (options.applyAnimEdits !== false && typeof this.engine.getModifiedAnimationNames === 'function') {
      var modAnims = this.engine.getModifiedAnimationNames();
      if (modAnims.length > 0) {
        if (!json.animations) json.animations = {};
        for (var ma = 0; ma < modAnims.length; ma++) {
          var aName = modAnims[ma];
          var patchedAnim = this.engine.serializeModifiedAnimationToJson(aName, json.animations[aName]);
          if (patchedAnim) {
            json.animations[aName] = patchedAnim;
            if (Array.isArray(patchedAnim.events) && patchedAnim.events.length > 0) {
              if (!json.events) json.events = {};
              for (var evi = 0; evi < patchedAnim.events.length; evi++) {
                var evName = patchedAnim.events[evi].name;
                if (evName && !Object.prototype.hasOwnProperty.call(json.events, evName)) {
                  json.events[evName] = {};
                }
              }
            }
          }
        }
      }
    }

    if (mode === 'bakePose') {
      // Bake ALL current live bone & slot transforms into Setup Pose AND compensate animations so they don't double-apply!
      var bones = skel.bones || [];
      var boneSetupShifts = {}; // boneName -> { dx, dy, dRot, scaleRatioX, scaleRatioY, dShearX, dShearY }
      for (var bi = 0; bi < bones.length; bi++) {
        var bone = bones[bi];
        var jb = jsonBonesByName[bone.data.name];
        if (!jb) continue;
        var lp = this.engine.getBoneLocalPose(bone) || bone;
        var curSetup = this.engine.getBoneSetupPose(bone) || bone.data;
        var shift = {
          dx: lp.x - curSetup.x,
          dy: lp.y - curSetup.y,
          dRot: lp.rotation - curSetup.rotation,
          scaleRatioX: Math.abs(lp.scaleX) > 1e-6 ? (curSetup.scaleX / lp.scaleX) : 1,
          scaleRatioY: Math.abs(lp.scaleY) > 1e-6 ? (curSetup.scaleY / lp.scaleY) : 1,
          dShearX: lp.shearX - curSetup.shearX,
          dShearY: lp.shearY - curSetup.shearY
        };
        if (Math.abs(shift.dx) > 1e-4 || Math.abs(shift.dy) > 1e-4 || Math.abs(shift.dRot) > 1e-4 ||
            Math.abs(shift.scaleRatioX - 1) > 1e-4 || Math.abs(shift.scaleRatioY - 1) > 1e-4 ||
            Math.abs(shift.dShearX) > 1e-4 || Math.abs(shift.dShearY) > 1e-4) {
          boneSetupShifts[bone.data.name] = shift;
        }
        setOrDeleteDefault(jb, 'x', lp.x, 0);
        setOrDeleteDefault(jb, 'y', lp.y, 0);
        setOrDeleteDefault(jb, 'rotation', lp.rotation, 0);
        setOrDeleteDefault(jb, 'scaleX', lp.scaleX, 1);
        setOrDeleteDefault(jb, 'scaleY', lp.scaleY, 1);
        setOrDeleteDefault(jb, 'shearX', lp.shearX, 0);
        setOrDeleteDefault(jb, 'shearY', lp.shearY, 0);
      }

      // Compensate existing animation timelines for the baked Setup Pose shift so animations keep exact original poses!
      if (syncOverridesToAnims && json.animations && Object.keys(boneSetupShifts).length > 0) {
        var rotKey = isV4 ? 'value' : 'angle';
        var bAnimNames = Object.keys(json.animations);
        for (var bai = 0; bai < bAnimNames.length; bai++) {
          var bAnim = json.animations[bAnimNames[bai]];
          if (!bAnim || !bAnim.bones) continue;
          var shBoneNames = Object.keys(boneSetupShifts);
          for (var sbi = 0; sbi < shBoneNames.length; sbi++) {
            var bName = shBoneNames[sbi];
            var bt = bAnim.bones[bName];
            if (!bt) continue;
            var sh = boneSetupShifts[bName];
            if (Array.isArray(bt.rotate) && Math.abs(sh.dRot) > 1e-4) {
              for (var rki = 0; rki < bt.rotate.length; rki++) {
                var rkf = bt.rotate[rki];
                var rVal = (typeof rkf[rotKey] === 'number' ? rkf[rotKey] : 0) - sh.dRot;
                setOrDeleteDefault(rkf, rotKey, rVal, 0);
                if (isV4 && Array.isArray(rkf.curve)) {
                  for (var ci = 1; ci < rkf.curve.length; ci += 2) rkf.curve[ci] = r4(rkf.curve[ci] - sh.dRot);
                }
              }
            }
            if (Array.isArray(bt.translate) && (Math.abs(sh.dx) > 1e-4 || Math.abs(sh.dy) > 1e-4)) {
              for (var tki = 0; tki < bt.translate.length; tki++) {
                var tkf = bt.translate[tki];
                setOrDeleteDefault(tkf, 'x', (typeof tkf.x === 'number' ? tkf.x : 0) - sh.dx, 0);
                setOrDeleteDefault(tkf, 'y', (typeof tkf.y === 'number' ? tkf.y : 0) - sh.dy, 0);
                if (isV4 && Array.isArray(tkf.curve)) {
                  if (tkf.curve.length >= 4) { tkf.curve[1] = r4(tkf.curve[1] - sh.dx); tkf.curve[3] = r4(tkf.curve[3] - sh.dx); }
                  if (tkf.curve.length >= 8) { tkf.curve[5] = r4(tkf.curve[5] - sh.dy); tkf.curve[7] = r4(tkf.curve[7] - sh.dy); }
                }
              }
            }
            if (Array.isArray(bt.translatex) && Math.abs(sh.dx) > 1e-4) {
              for (var txki = 0; txki < bt.translatex.length; txki++) {
                var txkf = bt.translatex[txki];
                setOrDeleteDefault(txkf, 'value', (typeof txkf.value === 'number' ? txkf.value : 0) - sh.dx, 0);
                if (isV4 && Array.isArray(txkf.curve)) {
                  for (var txc = 1; txc < txkf.curve.length; txc += 2) txkf.curve[txc] = r4(txkf.curve[txc] - sh.dx);
                }
              }
            }
            if (Array.isArray(bt.translatey) && Math.abs(sh.dy) > 1e-4) {
              for (var tyki = 0; tyki < bt.translatey.length; tyki++) {
                var tykf = bt.translatey[tyki];
                setOrDeleteDefault(tykf, 'value', (typeof tykf.value === 'number' ? tykf.value : 0) - sh.dy, 0);
                if (isV4 && Array.isArray(tykf.curve)) {
                  for (var tyc = 1; tyc < tykf.curve.length; tyc += 2) tykf.curve[tyc] = r4(tykf.curve[tyc] - sh.dy);
                }
              }
            }
            if (Array.isArray(bt.scale) && (Math.abs(sh.scaleRatioX - 1) > 1e-4 || Math.abs(sh.scaleRatioY - 1) > 1e-4)) {
              for (var ski = 0; ski < bt.scale.length; ski++) {
                var skf = bt.scale[ski];
                setOrDeleteDefault(skf, 'x', (typeof skf.x === 'number' ? skf.x : 1) * sh.scaleRatioX, 1);
                setOrDeleteDefault(skf, 'y', (typeof skf.y === 'number' ? skf.y : 1) * sh.scaleRatioY, 1);
                if (isV4 && Array.isArray(skf.curve)) {
                  if (skf.curve.length >= 4) { skf.curve[1] = r4(skf.curve[1] * sh.scaleRatioX); skf.curve[3] = r4(skf.curve[3] * sh.scaleRatioX); }
                  if (skf.curve.length >= 8) { skf.curve[5] = r4(skf.curve[5] * sh.scaleRatioY); skf.curve[7] = r4(skf.curve[7] * sh.scaleRatioY); }
                }
              }
            }
            if (Array.isArray(bt.scalex) && Math.abs(sh.scaleRatioX - 1) > 1e-4) {
              for (var sxki = 0; sxki < bt.scalex.length; sxki++) {
                var sxkf = bt.scalex[sxki];
                setOrDeleteDefault(sxkf, 'value', (typeof sxkf.value === 'number' ? sxkf.value : 1) * sh.scaleRatioX, 1);
              }
            }
            if (Array.isArray(bt.scaley) && Math.abs(sh.scaleRatioY - 1) > 1e-4) {
              for (var syki = 0; syki < bt.scaley.length; syki++) {
                var sykf = bt.scaley[syki];
                setOrDeleteDefault(sykf, 'value', (typeof sykf.value === 'number' ? sykf.value : 1) * sh.scaleRatioY, 1);
              }
            }
            if (Array.isArray(bt.shear) && (Math.abs(sh.dShearX) > 1e-4 || Math.abs(sh.dShearY) > 1e-4)) {
              for (var shki = 0; shki < bt.shear.length; shki++) {
                var shkf = bt.shear[shki];
                setOrDeleteDefault(shkf, 'x', (typeof shkf.x === 'number' ? shkf.x : 0) - sh.dShearX, 0);
                setOrDeleteDefault(shkf, 'y', (typeof shkf.y === 'number' ? shkf.y : 0) - sh.dShearY, 0);
              }
            }
          }
        }
      }

      var slots = skel.slots || [];
      for (var si = 0; si < slots.length; si++) {
        var slot = slots[si];
        var js = jsonSlotsByName[slot.data.name];
        if (!js) continue;
        if (applyHidden && !this.engine.isSlotVisible(si)) {
          delete js.attachment;
          overriddenSlotAttachments[slot.data.name] = true;
        } else {
          var att = this.engine.getSlotAttachment(slot);
          var attKey = this.engine.getSlotAttachmentPlaceholderName
            ? this.engine.getSlotAttachmentPlaceholderName(slot, att)
            : (att ? att.name : null);
          if (attKey) js.attachment = attKey;
          else delete js.attachment;
        }
        var sp = this.engine.getSlotActivePose(slot);
        if (sp && sp.color) {
          var hex = rgbaToSpineHex(sp.color);
          if (hex === 'ffffffff') delete js.color;
          else js.color = hex;
        }
      }
    } else {
      // 'overrides': surgically patch user Setup Pose bone overrides & slot overrides
      // (Since boneOverrides are already Setup Pose values synced into bone.data during live preview,
      // writing them directly to json.bones guarantees 100% WYSIWYG parity across all animations!)
      var bKeys = Object.keys(this.engine.boneOverrides || {});
      for (var bk = 0; bk < bKeys.length; bk++) {
        var bIdx = parseInt(bKeys[bk], 10);
        var bObj = skel.bones[bIdx];
        var ov = this.engine.boneOverrides[bKeys[bk]];
        if (!bObj || !ov) continue;
        var targetJb = jsonBonesByName[bObj.data.name];
        if (!targetJb) continue;
        if (typeof ov.x === 'number') setOrDeleteDefault(targetJb, 'x', ov.x, 0);
        if (typeof ov.y === 'number') setOrDeleteDefault(targetJb, 'y', ov.y, 0);
        if (typeof ov.rotation === 'number') setOrDeleteDefault(targetJb, 'rotation', ov.rotation, 0);
        if (typeof ov.scaleX === 'number') setOrDeleteDefault(targetJb, 'scaleX', ov.scaleX, 1);
        if (typeof ov.scaleY === 'number') setOrDeleteDefault(targetJb, 'scaleY', ov.scaleY, 1);
        if (typeof ov.shearX === 'number') setOrDeleteDefault(targetJb, 'shearX', ov.shearX, 0);
        if (typeof ov.shearY === 'number') setOrDeleteDefault(targetJb, 'shearY', ov.shearY, 0);
      }

      var sKeys = Object.keys(this.engine.slotOverrides || {});
      for (var sk = 0; sk < sKeys.length; sk++) {
        var sIdx = parseInt(sKeys[sk], 10);
        var sObj = skel.slots[sIdx];
        var sov = this.engine.slotOverrides[sKeys[sk]];
        if (!sObj || !sov) continue;
        var targetJs = jsonSlotsByName[sObj.data.name];
        if (!targetJs) continue;
        if (Object.prototype.hasOwnProperty.call(sov, 'attachmentName')) {
          if (sov.attachmentName) targetJs.attachment = sov.attachmentName;
          else delete targetJs.attachment;
          overriddenSlotAttachments[sObj.data.name] = true;
        }
        if (sov.color) {
          var sHex = rgbaToSpineHex(sov.color);
          if (sHex === 'ffffffff') delete targetJs.color;
          else targetJs.color = sHex;
          overriddenSlotColors[sObj.data.name] = true;
        }
      }

      if (applyHidden && this.engine.hasHiddenOrSoloSlots()) {
        for (var hs = 0; hs < skel.slots.length; hs++) {
          if (!this.engine.isSlotVisible(hs)) {
            var hsName = skel.slots[hs].data.name;
            var hJs = jsonSlotsByName[hsName];
            if (hJs) delete hJs.attachment;
            overriddenSlotAttachments[hsName] = true;
          }
        }
      }
    }

    // Reconcile conflicting animation slot tracks so overridden/hidden slots match editor preview during playback!
    if (syncOverridesToAnims && json.animations &&
        (Object.keys(overriddenSlotAttachments).length > 0 || Object.keys(overriddenSlotColors).length > 0)) {
      var animNamesForSlots = Object.keys(json.animations);
      for (var sa = 0; sa < animNamesForSlots.length; sa++) {
        var saObj = json.animations[animNamesForSlots[sa]];
        if (!saObj || !saObj.slots) continue;
        var slNames = Object.keys(saObj.slots);
        for (var slI = 0; slI < slNames.length; slI++) {
          var slN = slNames[slI];
          var slTrack = saObj.slots[slN];
          if (!slTrack) continue;
          if (overriddenSlotAttachments[slN]) {
            delete slTrack.attachment;
          }
          if (overriddenSlotColors[slN]) {
            delete slTrack.color;
            delete slTrack.rgba;
            delete slTrack.rgb;
            delete slTrack.alpha;
          }
          if (Object.keys(slTrack).length === 0) {
            delete saObj.slots[slN];
          }
        }
        if (Object.keys(saObj.slots).length === 0) {
          delete saObj.slots;
        }
      }
    }

    // Patch modified Mesh vertices & Region->Mesh conversions into json.skins (supports 3.5-3.7 object & 3.8-4.3 array skins,
    // AND handles skin placeholder keys where skinKey !== entry.name!)
    var forEachSkinAttachment = function (slotName, placeholderKey, attName, allowedSkins, fn) {
      if (!json.skins) return;
      var visitSkinMap = function (skinName, skinMap) {
        if (allowedSkins && allowedSkins.length > 0 && allowedSkins.indexOf(skinName) === -1) return;
        if (!skinMap || !skinMap[slotName]) return;
        var slotMap = skinMap[slotName];
        if (placeholderKey && slotMap[placeholderKey]) {
          fn(slotMap, placeholderKey, skinName);
          return;
        }
        if (attName && slotMap[attName]) {
          fn(slotMap, attName, skinName);
          return;
        }
        var keys = Object.keys(slotMap);
        for (var k = 0; k < keys.length; k++) {
          var entry = slotMap[keys[k]];
          if (entry && attName && entry.name === attName) {
            fn(slotMap, keys[k], skinName);
          }
        }
      };

      if (Array.isArray(json.skins)) {
        for (var i = 0; i < json.skins.length; i++) {
          var skObj = json.skins[i];
          if (skObj && skObj.attachments) visitSkinMap(skObj.name, skObj.attachments);
        }
      } else if (typeof json.skins === 'object') {
        var skNames = Object.keys(json.skins);
        for (var j = 0; j < skNames.length; j++) {
          visitSkinMap(skNames[j], json.skins[skNames[j]]);
        }
      }
    };

    var buildWeightedJsonVertices = function (att, deltaArr) {
      var out = [];
      var bones = att.bones || [];
      var verts = att.vertices || [];
      var nVerts = (att.worldVerticesLength || 0) >> 1;
      var v = 0, skip = 0;
      for (var vi = 0; vi < nVerts; vi++) {
        var count = bones[v++] || 0;
        out.push(count);
        for (var k = 0; k < count; k++, v++, skip++) {
          var bIdx = bones[v];
          var vx = (verts[skip * 3] || 0) + ((deltaArr && deltaArr[skip * 2]) || 0);
          var vy = (verts[skip * 3 + 1] || 0) + ((deltaArr && deltaArr[skip * 2 + 1]) || 0);
          var w = verts[skip * 3 + 2] || 0;
          out.push(bIdx, r4(vx), r4(vy), r4(w));
        }
      }
      return out;
    };

    var convKeys = Object.keys(this.engine.meshConvertedAttachments || {});
    for (var ck = 0; ck < convKeys.length; ck++) {
      var cIdx = parseInt(convKeys[ck], 10);
      var conv = this.engine.meshConvertedAttachments[convKeys[ck]];
      var cSlot = skel.slots[cIdx];
      if (!conv || !cSlot || !conv.meshAttachment) continue;
      var mAtt = conv.meshAttachment;
      var mOvForConv = this.engine.meshOverrides && this.engine.meshOverrides[cIdx];
      var baseVerts = Array.from(mAtt.vertices || []);
      var finalVerts = baseVerts.map(function (v, idx) {
        return v + ((mOvForConv && mOvForConv.delta && mOvForConv.delta[idx]) || 0);
      });
      var convAllowedSkins = Array.isArray(conv.replacedSkins)
        ? conv.replacedSkins.map(function (r) { return typeof r === 'string' ? r : r.skinName; })
        : null;
      forEachSkinAttachment(cSlot.data.name, conv.placeholderKey, conv.attachmentName, convAllowedSkins, function (slotAttMap, aKey) {
        var origEntry = slotAttMap[aKey] || {};
        var meshJson = {
          type: 'mesh',
          uvs: Array.from(mAtt.regionUVs || []).map(r4),
          triangles: Array.from(mAtt.triangles || []),
          vertices: finalVerts.map(r4),
          hull: (mAtt.hullLength || 0) >> 1,
          width: r4(mAtt.width || origEntry.width || 0),
          height: r4(mAtt.height || origEntry.height || 0)
        };
        if (origEntry.name) meshJson.name = origEntry.name;
        if (origEntry.path || (mAtt.path && mAtt.path !== (origEntry.name || aKey))) {
          meshJson.path = origEntry.path || mAtt.path;
        }
        if (origEntry.color) meshJson.color = origEntry.color;
        slotAttMap[aKey] = meshJson;
      });
    }

    var meshOvKeys = Object.keys(this.engine.meshOverrides || {});
    for (var mk = 0; mk < meshOvKeys.length; mk++) {
      var msIdx = parseInt(meshOvKeys[mk], 10);
      if (this.engine.meshConvertedAttachments && this.engine.meshConvertedAttachments[msIdx]) continue;
      var mov = this.engine.meshOverrides[meshOvKeys[mk]];
      var mSlotObj = skel.slots[msIdx];
      if (!mov || !mov.delta || !mov.attachment || !mSlotObj) continue;
      var targetDefAtt = mov.deformAttachment || mov.attachment;
      var newJsonVerts;
      if (targetDefAtt.bones) {
        newJsonVerts = buildWeightedJsonVertices(targetDefAtt, mov.delta);
      } else {
        var origVerts = targetDefAtt.vertices || [];
        newJsonVerts = [];
        for (var vi = 0; vi < origVerts.length; vi++) {
          newJsonVerts.push(r4((origVerts[vi] || 0) + (mov.delta[vi] || 0)));
        }
      }
      var locs = this.engine.findAttachmentSkinLocations
        ? this.engine.findAttachmentSkinLocations(msIdx, targetDefAtt, mov.placeholderKey || targetDefAtt.name)
        : [];
      var allowedSkinNames = locs.length > 0 ? locs.map(function (l) { return l.skinName; }) : null;
      var targetKey = (locs.length > 0 && locs[0].placeholderKey) ? locs[0].placeholderKey : (mov.placeholderKey || targetDefAtt.name);
      forEachSkinAttachment(mSlotObj.data.name, targetKey, targetDefAtt.name, allowedSkinNames, function (slotAttMap, aKey) {
        if (slotAttMap[aKey]) {
          slotAttMap[aKey].vertices = newJsonVerts;
        }
      });
    }

    // Patch Setup Draw Order if user reordered slots (or baked live draw order)
    var targetDrawOrder = null;
    var hasUserDrawOrderOverride = this.engine.hasDrawOrderOverride();
    if (hasUserDrawOrderOverride) {
      targetDrawOrder = this.engine.drawOrderOverride.slice();
    } else if (mode === 'bakePose') {
      var curLiveOrd = this.engine.getDrawOrderIndices();
      for (var oi = 0; oi < curLiveOrd.length; oi++) {
        if (curLiveOrd[oi] !== oi) { targetDrawOrder = curLiveOrd; break; }
      }
    }
    if (targetDrawOrder && Array.isArray(json.slots) && targetDrawOrder.length === skel.slots.length) {
      var newJsonSlots = [];
      var newIndexBySlotName = {};
      for (var di = 0; di < targetDrawOrder.length; di++) {
        var slName = skel.slots[targetDrawOrder[di]].data.name;
        if (jsonSlotsByName[slName]) {
          newIndexBySlotName[slName] = newJsonSlots.length;
          newJsonSlots.push(jsonSlotsByName[slName]);
        }
      }
      if (newJsonSlots.length === json.slots.length) {
        if (hasUserDrawOrderOverride && syncOverridesToAnims && json.animations) {
          // User explicitly pinned a custom Draw Order override -> remove conflicting anim.drawOrder timelines
          // so exported playback preserves the exact Z-order shown in the editor!
          var dAnimKeys = Object.keys(json.animations);
          for (var dak = 0; dak < dAnimKeys.length; dak++) {
            var dAnim = json.animations[dAnimKeys[dak]];
            if (dAnim && Array.isArray(dAnim.drawOrder)) {
              delete dAnim.drawOrder;
            }
          }
        } else if (json.animations && typeof global.SpineEncodeDrawOrderOffsets === 'function') {
          // Preserve animations' drawOrder keyframes relative to the newly baked json.slots order
          var origNames = json.slots.map(function (s) { return s.name; });
          var animKeys = Object.keys(json.animations);
          for (var ak = 0; ak < animKeys.length; ak++) {
            var animObj = json.animations[animKeys[ak]];
            if (!animObj || !Array.isArray(animObj.drawOrder)) continue;
            for (var kfIdx = 0; kfIdx < animObj.drawOrder.length; kfIdx++) {
              var kf = animObj.drawOrder[kfIdx];
              if (!kf || !Array.isArray(kf.offsets) || kf.offsets.length === 0) continue;
              var n = origNames.length;
              var resolved = new Array(n);
              for (var r0 = 0; r0 < n; r0++) resolved[r0] = -1;
              var unchanged = [];
              var origI = 0;
              var valid = true;
              for (var offI = 0; offI < kf.offsets.length; offI++) {
                var sPos = origNames.indexOf(kf.offsets[offI].slot);
                if (sPos < origI || sPos < 0) { valid = false; break; }
                while (origI < sPos) unchanged.push(origI++);
                var dest = origI + (kf.offsets[offI].offset || 0);
                if (dest < 0 || dest >= n) { valid = false; break; }
                resolved[dest] = origI++;
              }
              if (!valid) continue;
              while (origI < n) unchanged.push(origI++);
              var uPtr = unchanged.length - 1;
              for (var fill = n - 1; fill >= 0; fill--) {
                if (resolved[fill] === -1) resolved[fill] = unchanged[uPtr--];
              }
              var permInNew = resolved.map(function (oldIdx) { return newIndexBySlotName[origNames[oldIdx]]; });
              var reEncoded = global.SpineEncodeDrawOrderOffsets(permInNew, newJsonSlots);
              if (reEncoded.length > 0) kf.offsets = reEncoded;
              else delete kf.offsets;
            }
          }
        }
        json.slots = newJsonSlots;
      }
    }

    return JSON.stringify(json, null, 2);
  };

  /**
   * Builds and returns the export ZIP Blob + metadata (optionally triggering browser download).
   */
  SpineExporter.prototype.exportZip = function (options) {
    var self = this;
    options = options || {};
    var bundle = this.engine.activeBundle;
    if (!bundle || !this.engine.skeleton) {
      return Promise.reject(new Error('No Spine skeleton loaded.'));
    }

    var summary = this.getChangesSummary();
    var zipEntries = [];
    var addedNames = {};
    var pushFile = function (name, bytes) {
      if (!bytes) return;
      var clean = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
      if (addedNames[clean]) return;
      addedNames[clean] = true;
      zipEntries.push({ name: clean, bytes: bytes });
    };

    var tasks = [];

    // 1. Patched Skeleton JSON (or original .skel binary)
    if (options.includeSkeleton !== false) {
      if (bundle.skeletonType === 'json') {
        var patchedText = this.buildPatchedSkeletonJson(options);
        if (patchedText) {
          pushFile(bundle.skeletonName || (bundle.name + '.json'), TEXT_ENC.encode(patchedText));
        }
      } else if (bundle.skeleton && bundle.skeleton.buffer) {
        pushFile(bundle.skeletonName || (bundle.name + '.skel'), new Uint8Array(bundle.skeleton.buffer.slice(0)));
      }
    }

    // 2. Atlas + Original Texture Pages (ready-to-drop complete Spine package)
    if (options.includeAtlasAndTextures !== false && bundle.atlas) {
      if (bundle.atlas.text) {
        pushFile(bundle.atlasName || (bundle.name + '.atlas'), TEXT_ENC.encode(bundle.atlas.text));
      }
      var pageNames = bundle.atlasPages || [];
      for (var p = 0; p < pageNames.length; p++) {
        (function (pageName) {
          var imgEntry = bundle.pageImages && bundle.pageImages[pageName];
          var fallbackImg = self.engine.loadedPages && self.engine.loadedPages[pageName];
          var entryFilename = (imgEntry && imgEntry.name) ? imgEntry.name : pageName;
          tasks.push(
            readImageEntryBytes(imgEntry, fallbackImg).then(function (bytes) {
              if (bytes) pushFile(entryFilename, bytes);
            })
          );
        })(pageNames[p]);
      }
    }

    // 3. Structured Changes Manifest (changes.json)
    if (options.includeManifest !== false) {
      var manifest = {
        exportedAt: new Date().toISOString(),
        tool: 'tools/spine-preview',
        patchMode: bundle.skeletonType === 'json' ? (options.patchMode || 'overrides') : 'binary-manifest-only',
        appliedHiddenSlotsToSkeleton: !!(bundle.skeletonType === 'json' && options.applyHiddenSlots),
        skeleton: {
          name: summary.bundleName,
          file: summary.skeletonName,
          type: summary.skeletonType,
          spineVersion: summary.rawVersion,
          runtimeVersion: summary.runtimeVersion
        },
        viewState: {
          activeSkins: summary.activeSkins,
          activeAnimation: summary.activeAnimation,
          time: summary.currentTime,
          flipX: summary.flipX,
          flipY: summary.flipY
        },
        changes: {
          totalCount: summary.totalChanges,
          bones: summary.bones,
          slots: summary.slots,
          hiddenSlots: summary.hiddenSlots,
          meshes: summary.meshes,
          drawOrder: summary.drawOrder,
          animations: summary.animations,
          soloSlotIndex: summary.soloSlotIndex
        }
      };
      pushFile('changes.json', TEXT_ENC.encode(JSON.stringify(manifest, null, 2)));
    }

    // 4. Optional Viewport Preview Snapshot PNG
    if (options.includePreviewPng) {
      tasks.push(new Promise(function (resolve) {
        try {
          var dataUrl = self.engine.capturePngDataUrl();
          var bin = atob(dataUrl.split(',')[1]);
          var arr = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          pushFile('preview.png', arr);
        } catch (_) {}
        resolve();
      }));
    }

    // 5. Optional Baked Parts (chunked async extraction via atlasViewer so large skeletons never freeze)
    return Promise.all(tasks).then(function () {
      if (!options.includeBakedParts || !self.atlasViewer || !self.atlasViewer.allRegions.length) {
        return;
      }
      self._setExportStatus('Baking sprite parts into ZIP...');
      var av = self.atlasViewer;
      var specs = av._collectBakeSpecs();
      var idx = 0;
      var usedPartNames = {};

      function bakeChunk() {
        var batch = [];
        var count = 0;
        while (idx < specs.length && count < 6) {
          var spec = specs[idx++];
          var partName = global.SpineZipUtils.sanitizeFilename(spec.name);
          if (!partName.toLowerCase().endsWith('.png')) partName += '.png';
          if (usedPartNames[partName]) {
            var dup = ++usedPartNames[partName];
            partName = partName.replace(/\.png$/i, '_' + dup + '.png');
          } else {
            usedPartNames[partName] = 1;
          }
          var fullCanvas = av._extractPartFullRes(spec);
          batch.push((function (zipPath, blobPromise) {
            return blobPromise.then(function (blob) {
              if (!blob) return;
              return blob.arrayBuffer().then(function (buf) {
                pushFile('parts/' + zipPath, new Uint8Array(buf));
              });
            });
          })(partName, canvasToBlobAsync(fullCanvas, 'image/png')));
          count++;
        }
        return Promise.all(batch).then(function () {
          self._setExportStatus('Packing parts ' + idx + ' / ' + specs.length + '...');
          if (idx < specs.length) {
            return nextFrame().then(bakeChunk);
          }
        });
      }

      return bakeChunk();
    }).then(function () {
      self._setExportStatus('Packaging ZIP (' + zipEntries.length + ' files)...');
      var zipBlob = buildZipBlob(zipEntries);
      var suffix = summary.totalChanges > 0 ? '_edited' : '_export';
      var filename = sanitizeFilename(bundle.name || 'spine') + suffix + '.zip';

      var result = {
        filename: filename,
        blob: zipBlob,
        fileCount: zipEntries.length,
        files: zipEntries.map(function (e) { return { name: e.name, size: e.bytes.length }; }),
        totalChanges: summary.totalChanges
      };
      self._lastExportResult = result;

      if (options.download !== false) {
        var url = URL.createObjectURL(zipBlob);
        triggerDownload(url, filename);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      }
      return result;
    });
  };

  SpineExporter.prototype.runExportFromModal = function () {
    if (this._exporting) return;
    var self = this;
    this._exporting = true;
    var btn = $('btnConfirmExportZip');
    if (btn) btn.disabled = true;

    var patchModeEl = document.querySelector('input[name="exportPatchMode"]:checked');
    var opts = {
      patchMode: patchModeEl ? patchModeEl.value : 'overrides',
      applyHiddenSlots: !!($('chkExportApplyHidden') && $('chkExportApplyHidden').checked),
      applyAnimEdits: !!($('chkExportAnimEdits') && $('chkExportAnimEdits').checked),
      syncOverridesToAnimations: !($('chkExportSyncAnims') && !$('chkExportSyncAnims').checked),
      includeSkeleton: !!($('chkExportSkeleton') && $('chkExportSkeleton').checked),
      includeAtlasAndTextures: !!($('chkExportAtlas') && $('chkExportAtlas').checked),
      includeManifest: !!($('chkExportManifest') && $('chkExportManifest').checked),
      includePreviewPng: !!($('chkExportPreview') && $('chkExportPreview').checked),
      includeBakedParts: !!($('chkExportBakedParts') && $('chkExportBakedParts').checked),
      download: true
    };

    this._setExportStatus('Preparing export...');
    this.exportZip(opts).then(function (res) {
      self._exporting = false;
      if (btn) btn.disabled = false;
      self._setExportStatus('Exported ' + res.filename + ' (' + res.fileCount + ' files)');
      setTimeout(function () {
        if (!self._exporting) self.closeModal();
      }, 900);
    }).catch(function (err) {
      self._exporting = false;
      if (btn) btn.disabled = false;
      self._setExportStatus('Export failed: ' + (err && err.message ? err.message : String(err)));
    });
  };

  function addDiffRow(container, badgeText, badgeCls, name, detail) {
    var row = document.createElement('div');
    row.className = 'export-diff-row';
    row.innerHTML =
      '<span class="node-type-badge ' + badgeCls + '">' + badgeText + '</span>' +
      '<span class="export-diff-name">' + escapeHtml(name) + '</span>' +
      '<span class="export-diff-detail">' + escapeHtml(detail) + '</span>';
    container.appendChild(row);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  global.SpineExporter = SpineExporter;
})(window);

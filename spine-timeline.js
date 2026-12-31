/**
 * SpineTimelineEngine — Cross-Version Spine Animation Track Extraction, Live Mutation,
 * Keyframing, Retiming & Version-Accurate JSON Serialization (Spine 3.5 – 4.3).
 * Attaches animation-editing methods onto SpinePreviewEngine.prototype.
 */
(function (global) {
  'use strict';

  var Engine = global.SpinePreviewEngine;
  if (!Engine) return;

  var FPS = 30;
  var TIME_EPS = 0.0005;

  // Spine Editor authentic property colors
  var TRACK_COLORS = {
    summary: '#f59e0b',
    rotate: '#4ade80',
    translate: '#38bdf8',
    translatex: '#38bdf8',
    translatey: '#22d3ee',
    scale: '#fb923c',
    scalex: '#fb923c',
    scaley: '#fdba74',
    shear: '#c084fc',
    shearx: '#c084fc',
    sheary: '#d8b4fe',
    inherit: '#2dd4bf',
    attachment: '#60a5fa',
    rgba: '#f472b6',
    color: '#f472b6',
    rgb: '#f472b6',
    alpha: '#fbcfe8',
    rgba2: '#ec4899',
    twocolor: '#ec4899',
    rgb2: '#ec4899',
    deform: '#a78bfa',
    sequence: '#818cf8',
    drawOrder: '#facc15',
    event: '#f87171',
    ik: '#f472b6',
    transform: '#a78bfa',
    path: '#34d399',
    physics: '#fb923c',
    other: '#94a3b8'
  };

  var TRACK_LABELS = {
    rotate: 'Rotate',
    translate: 'Translate',
    translatex: 'Translate X',
    translatey: 'Translate Y',
    scale: 'Scale',
    scalex: 'Scale X',
    scaley: 'Scale Y',
    shear: 'Shear',
    shearx: 'Shear X',
    sheary: 'Shear Y',
    inherit: 'Inherit',
    attachment: 'Attachment',
    rgba: 'Color (RGBA)',
    color: 'Color',
    rgb: 'Color (RGB)',
    alpha: 'Alpha',
    rgba2: 'Two Color',
    twocolor: 'Two Color',
    rgb2: 'Two Color RGB',
    deform: 'Deform',
    sequence: 'Sequence',
    drawOrder: 'Draw Order',
    event: 'Events',
    ik: 'IK Constraint',
    transform: 'Transform',
    pathPos: 'Path Position',
    pathSpace: 'Path Spacing',
    pathMix: 'Path Mix',
    physics: 'Physics',
    other: 'Timeline'
  };

  var CURVE_PRESETS = {
    linear: { label: 'Linear', type: 'linear', bezier: [0.25, 0.25, 0.75, 0.75] },
    stepped: { label: 'Stepped', type: 'stepped', bezier: [0, 0, 1, 1] },
    easeInOut: { label: 'Ease In-Out', type: 'bezier', bezier: [0.42, 0, 0.58, 1] },
    easeOut: { label: 'Ease Out', type: 'bezier', bezier: [0.2, 0.75, 0.4, 1] },
    easeIn: { label: 'Ease In', type: 'bezier', bezier: [0.55, 0, 0.85, 0.35] },
    overshoot: { label: 'Overshoot', type: 'bezier', bezier: [0.34, 1.45, 0.64, 1] }
  };

  function r4(v) {
    if (typeof v !== 'number' || !isFinite(v)) return 0;
    var n = Math.round(v * 10000) / 10000;
    return Object.is(n, -0) ? 0 : n;
  }

  function clamp01(v) {
    return Math.max(0, Math.min(1, isFinite(v) ? v : 0));
  }

  function rgbaToHex8(r, g, b, a) {
    var h = function (f) {
      var n = Math.round(clamp01(f) * 255);
      return (n < 16 ? '0' : '') + n.toString(16);
    };
    return (h(r) + h(g) + h(b) + h(a)).toLowerCase();
  }

  function rgbToHex6(r, g, b) {
    var h = function (f) {
      var n = Math.round(clamp01(f) * 255);
      return (n < 16 ? '0' : '') + n.toString(16);
    };
    return (h(r) + h(g) + h(b)).toLowerCase();
  }

  function isInst(obj, ctor) {
    return !!(ctor && obj instanceof ctor);
  }

  function getTimelineEntries(tl, fallback) {
    if (typeof tl.getFrameEntries === 'function') return tl.getFrameEntries();
    if (tl.constructor && typeof tl.constructor.ENTRIES === 'number') return tl.constructor.ENTRIES;
    return fallback || 1;
  }

  function getTimelineFrameCount(tl, entries) {
    if (typeof tl.getFrameCount === 'function') return tl.getFrameCount();
    if (tl.frames && entries > 0) return Math.floor(tl.frames.length / entries);
    return 0;
  }

  function getTimelineDuration(tl, entries) {
    if (typeof tl.getDuration === 'function') return tl.getDuration();
    if (!tl.frames || tl.frames.length === 0) return 0;
    var step = entries || getTimelineEntries(tl, 1);
    return tl.frames[tl.frames.length - step] || 0;
  }

  /**
   * Parses and caches the loaded JSON text (for exact Bezier handle recovery on .json skeletons).
   */
  Engine.prototype._getSourceJson = function () {
    if (this._sourceJsonCache) return this._sourceJsonCache;
    var b = this.activeBundle;
    if (!b || b.skeletonType !== 'json' || !b.skeleton || !b.skeleton.text) return null;
    try {
      this._sourceJsonCache = JSON.parse(b.skeleton.text);
    } catch (_) {
      this._sourceJsonCache = null;
    }
    return this._sourceJsonCache;
  };

  Engine.prototype.getCurrentAnimationObject = function (animName) {
    if (!this.skeletonData) return null;
    var name = animName || this.currentAnimation;
    if (!name) return null;
    return this.skeletonData.findAnimation(name) || null;
  };

  /**
   * Snapshots original animation timelines lazily before first edit so Reset works losslessly.
   */
  Engine.prototype._ensureOriginalAnimationSnapshot = function (animName) {
    if (!animName || this.originalAnimations[animName]) return;
    var anim = this.getCurrentAnimationObject(animName);
    if (!anim) return;
    this.originalAnimations[animName] = {
      timelines: anim.timelines ? anim.timelines.slice() : [],
      duration: anim.duration || 0
    };
  };

  /**
   * Captures a lightweight immutable-array snapshot for Undo/Redo.
   */
  Engine.prototype.captureAnimationSnapshot = function (animName) {
    var name = animName || this.currentAnimation;
    var anim = this.getCurrentAnimationObject(name);
    if (!anim) return null;
    var mod = this.modifiedAnimations[name];
    return {
      animName: name,
      timelines: anim.timelines ? anim.timelines.slice() : [],
      duration: anim.duration || 0,
      modState: mod ? {
        editedTrackIds: Object.assign({}, mod.editedTrackIds),
        globalRetimed: !!mod.globalRetimed,
        editCount: mod.editCount || 0,
        originalDuration: mod.originalDuration
      } : null
    };
  };

  /**
   * Restores a previously captured animation snapshot (used by Undo/Redo & Reset).
   */
  Engine.prototype.restoreAnimationSnapshot = function (snapshot) {
    if (!snapshot || !this.skeletonData) return false;
    var anim = this.getCurrentAnimationObject(snapshot.animName);
    if (!anim) return false;

    this._setAnimationTimelinesSafe(anim, snapshot.timelines.slice(), snapshot.duration);
    if (snapshot.modState) {
      this.modifiedAnimations[snapshot.animName] = {
        editedTrackIds: Object.assign({}, snapshot.modState.editedTrackIds),
        globalRetimed: !!snapshot.modState.globalRetimed,
        editCount: snapshot.modState.editCount || 0,
        originalDuration: snapshot.modState.originalDuration
      };
    } else {
      delete this.modifiedAnimations[snapshot.animName];
    }

    this._refreshAfterAnimationMutation(snapshot.animName);
    return true;
  };

  Engine.prototype.resetAnimationEdits = function (animName) {
    var name = animName || this.currentAnimation;
    var orig = this.originalAnimations[name];
    if (!orig) return false;
    return this.restoreAnimationSnapshot({
      animName: name,
      timelines: orig.timelines.slice(),
      duration: orig.duration,
      modState: null
    });
  };

  Engine.prototype.isAnimationModified = function (animName) {
    var name = animName || this.currentAnimation;
    return !!(name && this.modifiedAnimations[name]);
  };

  Engine.prototype.getModifiedAnimationNames = function () {
    return Object.keys(this.modifiedAnimations || {});
  };

  /**
   * Safely replaces an Animation's timelines & duration across Spine 3.5 – 4.3.
   */
  Engine.prototype._setAnimationTimelinesSafe = function (anim, newTimelines, newDuration) {
    if (!anim) return;
    if (typeof anim.setTimelines === 'function') {
      anim.setTimelines(newTimelines);
    } else {
      anim.timelines = newTimelines;
      if (Array.isArray(anim.timelineIds)) {
        anim.timelineIds = [];
        for (var i = 0; i < newTimelines.length; i++) {
          if (typeof newTimelines[i].getPropertyId === 'function') {
            anim.timelineIds[newTimelines[i].getPropertyId()] = true;
          }
        }
      }
    }
    anim.duration = Math.max(0, isFinite(newDuration) ? newDuration : 0);
  };

  Engine.prototype._computeTimelinesMaxDuration = function (timelines) {
    var maxT = 0;
    for (var i = 0; i < timelines.length; i++) {
      var tl = timelines[i];
      var d = 0;
      if (typeof tl.getDuration === 'function') {
        d = tl.getDuration();
      } else if (tl.frames && tl.frames.length > 0) {
        var step = getTimelineEntries(tl, 1);
        d = tl.frames[tl.frames.length - step] || 0;
      }
      if (isFinite(d) && d > maxT) maxT = d;
    }
    return r4(maxT);
  };

  /**
   * Re-binds the active TrackEntry cleanly after any timeline mutation so AnimationState
   * timelineMode/timelineHoldMix/animationEnd stay 100% consistent across all Spine versions.
   */
  Engine.prototype._refreshAfterAnimationMutation = function (animName) {
    var anim = this.getCurrentAnimationObject(animName);
    if (!anim) return;

    if (this.currentAnimation === animName) {
      var prevTime = this.currentTime || 0;
      this.duration = anim.duration || 0;
      var clampedTime = this.duration > 0 ? Math.min(prevTime, this.duration) : 0;

      if (this.animationState) {
        this.animationState.clearTrack(0);
        var entry = this.animationState.setAnimation(0, animName, this.options.loop);
        if (entry) {
          entry.mixDuration = 0;
          entry.animationEnd = this.duration;
          entry.trackTime = clampedTime;
        }
      }
      this.currentTime = clampedTime;
      this._reapplyCurrentPose();

      if (this.callbacks.onTimeUpdate) {
        this.callbacks.onTimeUpdate(this.currentTime, this.duration);
      }
    }

    this._notifyChanges();
    if (this.callbacks.onAnimationMutated) {
      this.callbacks.onAnimationMutated(animName, anim.duration || 0);
    }
  };

  Engine.prototype._markAnimationEdited = function (animName, trackId, isGlobal) {
    var anim = this.getCurrentAnimationObject(animName);
    if (!this.modifiedAnimations[animName]) {
      var orig = this.originalAnimations[animName];
      this.modifiedAnimations[animName] = {
        editedTrackIds: {},
        globalRetimed: false,
        editCount: 0,
        originalDuration: orig ? orig.duration : (anim ? anim.duration : 0)
      };
    }
    var rec = this.modifiedAnimations[animName];
    if (trackId) rec.editedTrackIds[trackId] = true;
    if (isGlobal) rec.globalRetimed = true;
    rec.editCount = (rec.editCount || 0) + 1;
  };

  // =========================================================================
  // Cross-Version Timeline Classification & Extraction (3.5 – 4.3)
  // =========================================================================

  function classifyTimeline(spine, tl, skeletonData, timelineIndex) {
    var bones = (skeletonData && skeletonData.bones) || [];
    var slots = (skeletonData && skeletonData.slots) || [];
    var info = {
      timelineIndex: timelineIndex,
      timeline: tl,
      category: 'other',
      ownerIndex: -1,
      ownerName: 'Animation',
      propType: 'other',
      label: 'Timeline',
      color: TRACK_COLORS.other,
      entries: getTimelineEntries(tl, 1),
      channels: 0,
      hasCurves: isInst(tl, spine.CurveTimeline),
      editableValues: false,
      jsonSection: null,
      jsonProp: null
    };

    var boneNameOf = function (idx) {
      return (bones[idx] && bones[idx].name) ? bones[idx].name : ('bone_' + idx);
    };
    var slotNameOf = function (idx) {
      return (slots[idx] && slots[idx].name) ? slots[idx].name : ('slot_' + idx);
    };

    // NOTE: Check ShearTimeline and ScaleTimeline BEFORE TranslateTimeline (3.x inheritance!)
    if (isInst(tl, spine.RotateTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'rotate';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'rotate';
    } else if (isInst(tl, spine.ShearXTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'shearx';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'shearx';
    } else if (isInst(tl, spine.ShearYTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'sheary';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'sheary';
    } else if (isInst(tl, spine.ShearTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'shear';
      info.entries = 3;
      info.channels = 2;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'shear';
    } else if (isInst(tl, spine.ScaleXTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'scalex';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'scalex';
    } else if (isInst(tl, spine.ScaleYTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'scaley';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'scaley';
    } else if (isInst(tl, spine.ScaleTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'scale';
      info.entries = 3;
      info.channels = 2;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'scale';
    } else if (isInst(tl, spine.TranslateXTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'translatex';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'translatex';
    } else if (isInst(tl, spine.TranslateYTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'translatey';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'translatey';
    } else if (isInst(tl, spine.TranslateTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'translate';
      info.entries = 3;
      info.channels = 2;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'translate';
    } else if (isInst(tl, spine.InheritTimeline)) {
      info.category = 'bone';
      info.ownerIndex = tl.boneIndex;
      info.ownerName = boneNameOf(tl.boneIndex);
      info.propType = 'inherit';
      info.entries = 2;
      info.channels = 0;
      info.hasCurves = false;
      info.editableValues = true;
      info.jsonSection = 'bones';
      info.jsonProp = 'inherit';
    } else if (isInst(tl, spine.AttachmentTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'attachment';
      info.entries = 1;
      info.channels = 0;
      info.hasCurves = false;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = 'attachment';
    } else if (isInst(tl, spine.TwoColorTimeline) || isInst(tl, spine.RGBA2Timeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = isInst(tl, spine.RGBA2Timeline) ? 'rgba2' : 'twocolor';
      info.entries = 8;
      info.channels = 7;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = isInst(tl, spine.RGBA2Timeline) ? 'rgba2' : 'twoColor';
    } else if (isInst(tl, spine.RGB2Timeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'rgb2';
      info.entries = 7;
      info.channels = 6;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = 'rgb2';
    } else if (isInst(tl, spine.RGBATimeline) || isInst(tl, spine.ColorTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = isInst(tl, spine.RGBATimeline) ? 'rgba' : 'color';
      info.entries = 5;
      info.channels = 4;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = isInst(tl, spine.RGBATimeline) ? 'rgba' : 'color';
    } else if (isInst(tl, spine.RGBTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'rgb';
      info.entries = 4;
      info.channels = 3;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = 'rgb';
    } else if (isInst(tl, spine.AlphaTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'alpha';
      info.entries = 2;
      info.channels = 1;
      info.editableValues = true;
      info.jsonSection = 'slots';
      info.jsonProp = 'alpha';
    } else if (isInst(tl, spine.DeformTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'deform';
      info.entries = 1;
      info.channels = 1;
      info.attachment = tl.attachment || null;
      info.attachmentName = (tl.attachment && tl.attachment.name) || 'mesh';
      info.label = 'Deform (' + info.attachmentName + ')';
      info.editableValues = true;
      info.jsonSection = 'deform';
    } else if (isInst(tl, spine.SequenceTimeline)) {
      info.category = 'slot';
      info.ownerIndex = tl.slotIndex;
      info.ownerName = slotNameOf(tl.slotIndex);
      info.propType = 'sequence';
      info.entries = 3;
      info.hasCurves = false;
      info.jsonSection = 'slots';
      info.jsonProp = 'sequence';
    } else if (isInst(tl, spine.DrawOrderTimeline)) {
      info.category = 'global';
      info.ownerIndex = -1;
      info.ownerName = 'Draw Order';
      info.propType = 'drawOrder';
      info.entries = 1;
      info.hasCurves = false;
      info.editableValues = true;
      info.jsonSection = 'drawOrder';
    } else if (isInst(tl, spine.EventTimeline)) {
      info.category = 'global';
      info.ownerIndex = -1;
      info.ownerName = 'Events';
      info.propType = 'event';
      info.entries = 1;
      info.hasCurves = false;
      info.editableValues = true;
      info.jsonSection = 'events';
    } else if (isInst(tl, spine.IkConstraintTimeline)) {
      var ikIdx = typeof tl.ikConstraintIndex === 'number' ? tl.ikConstraintIndex : tl.constraintIndex;
      var ikData = skeletonData && skeletonData.ikConstraints && skeletonData.ikConstraints[ikIdx];
      info.category = 'constraint';
      info.ownerIndex = ikIdx;
      info.ownerName = (ikData && ikData.name) || ('IK #' + ikIdx);
      info.propType = 'ik';
      info.jsonSection = 'ik';
    } else if (isInst(tl, spine.TransformConstraintTimeline)) {
      var trIdx = typeof tl.transformConstraintIndex === 'number' ? tl.transformConstraintIndex : tl.constraintIndex;
      var trData = skeletonData && skeletonData.transformConstraints && skeletonData.transformConstraints[trIdx];
      info.category = 'constraint';
      info.ownerIndex = trIdx;
      info.ownerName = (trData && trData.name) || ('Transform #' + trIdx);
      info.propType = 'transform';
      info.jsonSection = 'transform';
    } else if (isInst(tl, spine.PathConstraintPositionTimeline) ||
               isInst(tl, spine.PathConstraintSpacingTimeline) ||
               isInst(tl, spine.PathConstraintMixTimeline)) {
      var paIdx = typeof tl.pathConstraintIndex === 'number' ? tl.pathConstraintIndex : tl.constraintIndex;
      var paData = skeletonData && skeletonData.pathConstraints && skeletonData.pathConstraints[paIdx];
      info.category = 'constraint';
      info.ownerIndex = paIdx;
      info.ownerName = (paData && paData.name) || ('Path #' + paIdx);
      info.propType = isInst(tl, spine.PathConstraintPositionTimeline)
        ? 'pathPos'
        : (isInst(tl, spine.PathConstraintSpacingTimeline) ? 'pathSpace' : 'pathMix');
      info.color = TRACK_COLORS.path;
      info.jsonSection = 'path';
    } else if (spine.PhysicsConstraintTimeline && isInst(tl, spine.PhysicsConstraintTimeline)) {
      var phIdx = typeof tl.constraintIndex === 'number' ? tl.constraintIndex : -1;
      var phData = phIdx >= 0 && skeletonData && skeletonData.physicsConstraints && skeletonData.physicsConstraints[phIdx];
      info.category = 'constraint';
      info.ownerIndex = phIdx;
      info.ownerName = (phData && phData.name) || 'Physics';
      info.propType = 'physics';
      info.label = (tl.constructor && tl.constructor.name ? tl.constructor.name.replace(/^PhysicsConstraint|Timeline$/g, '') : '') || 'Physics';
      info.color = TRACK_COLORS.physics;
      info.jsonSection = 'physics';
    }

    if (info.label === 'Timeline') {
      info.label = TRACK_LABELS[info.propType] || info.propType;
    }
    if (info.color === TRACK_COLORS.other && TRACK_COLORS[info.propType]) {
      info.color = TRACK_COLORS[info.propType];
    }

    // Build stable track ID
    if (info.propType === 'deform') {
      info.id = 'slot:' + info.ownerIndex + ':deform:' + (info.attachmentName || timelineIndex);
    } else if (info.category === 'global') {
      info.id = 'global:' + info.propType;
    } else if (info.category === 'constraint') {
      info.id = 'constraint:' + info.propType + ':' + info.ownerIndex + ':' + timelineIndex;
    } else {
      info.id = info.category + ':' + info.ownerIndex + ':' + info.propType;
    }

    return info;
  }

  /**
   * Reads curve state for keyframe i (0 .. frameCount-2) across Spine 3.5–4.3.
   */
  function extractCurveInfo(spine, tl, i, frameCount, isV4, jsonKf, t1, t2, v1, v2) {
    if (i >= frameCount - 1 || !tl.curves) {
      return { curveType: 'linear', bezier: [0.25, 0.25, 0.75, 0.75], rawCurve: null };
    }

    var savedMetaBez = (tl.__bezierMeta && tl.__bezierMeta[i]) ? tl.__bezierMeta[i].slice() : null;
    var savedMetaV4Abs = (tl.__v4AbsMeta && tl.__v4AbsMeta[i]) ? tl.__v4AbsMeta[i].slice() : null;

    if (!isV4) {
      var BSIZE = (spine.CurveTimeline && spine.CurveTimeline.BEZIER_SIZE) || 19;
      var base = i * BSIZE;
      var cType = tl.curves[base];
      if (cType === 1) {
        return { curveType: 'stepped', bezier: [0, 0, 1, 1], rawCurve: null };
      }
      if (cType === 2) {
        var bez = savedMetaBez || [0.25, 0.1, 0.25, 1];
        if (!savedMetaBez && jsonKf) {
          if (Array.isArray(jsonKf.curve) && jsonKf.curve.length >= 4) {
            bez = [Number(jsonKf.curve[0]) || 0, Number(jsonKf.curve[1]) || 0, Number(jsonKf.curve[2]) || 1, Number(jsonKf.curve[3]) || 1];
          } else if (typeof jsonKf.curve === 'number') {
            bez = [
              jsonKf.curve,
              typeof jsonKf.c2 === 'number' ? jsonKf.c2 : 0,
              typeof jsonKf.c3 === 'number' ? jsonKf.c3 : 1,
              typeof jsonKf.c4 === 'number' ? jsonKf.c4 : 1
            ];
          }
        } else if (!savedMetaBez) {
          // Approximate normalized handles from 9-point LUT (only when no JSON source exists, e.g. binary .skel)
          var p3x = tl.curves[base + 5];
          var p3y = tl.curves[base + 6];
          var p7x = tl.curves[base + 13];
          var p7y = tl.curves[base + 14];
          if (isFinite(p3x) && isFinite(p3y) && isFinite(p7x) && isFinite(p7y)) {
            bez = [r4(clamp01(p3x)), r4(p3y), r4(clamp01(p7x)), r4(p7y)];
          }
        }
        var rawLut = [];
        for (var k = 0; k < BSIZE; k++) rawLut.push(tl.curves[base + k]);
        return { curveType: 'bezier', bezier: bez, rawCurve: { v3Lut: rawLut } };
      }
      return { curveType: 'linear', bezier: [0.25, 0.25, 0.75, 0.75], rawCurve: null };
    }

    // Spine 4.x CurveTimeline
    var code = tl.curves[i];
    if (code === 1) {
      return { curveType: 'stepped', bezier: [0, 0, 1, 1], rawCurve: null };
    }
    if (code >= 2) {
      var dt = Math.max(1e-6, (t2 - t1) || 1);
      var dv = (v2 - v1);
      var bez4 = savedMetaBez || [0.25, 0.1, 0.25, 1];
      var rawAbs = savedMetaV4Abs || null;

      if (!savedMetaBez && jsonKf && Array.isArray(jsonKf.curve) && jsonKf.curve.length >= 4) {
        rawAbs = jsonKf.curve.slice();
        var nx1 = (rawAbs[0] - t1) / dt;
        var ny1 = Math.abs(dv) > 1e-6 ? ((rawAbs[1] - v1) / dv) : 0.25;
        var nx2 = (rawAbs[2] - t1) / dt;
        var ny2 = Math.abs(dv) > 1e-6 ? ((rawAbs[3] - v1) / dv) : 0.75;
        bez4 = [r4(clamp01(nx1)), r4(ny1), r4(clamp01(nx2)), r4(ny2)];
      } else if (!savedMetaBez) {
        // Infer normalized handle preview from first channel LUT
        var lutOff = code - 2;
        if (lutOff >= 0 && lutOff + 17 < tl.curves.length) {
          var sx1 = (tl.curves[lutOff + 4] - t1) / dt;
          var sy1 = Math.abs(dv) > 1e-6 ? ((tl.curves[lutOff + 5] - v1) / dv) : 0.25;
          var sx2 = (tl.curves[lutOff + 12] - t1) / dt;
          var sy2 = Math.abs(dv) > 1e-6 ? ((tl.curves[lutOff + 13] - v1) / dv) : 0.75;
          if (isFinite(sx1) && isFinite(sy1) && isFinite(sx2) && isFinite(sy2)) {
            bez4 = [r4(clamp01(sx1)), r4(sy1), r4(clamp01(sx2)), r4(sy2)];
          }
        }
      }
      return { curveType: 'bezier', bezier: bez4, rawCurve: rawAbs ? { v4Abs: rawAbs } : null };
    }
    return { curveType: 'linear', bezier: [0.25, 0.25, 0.75, 0.75], rawCurve: null };
  }

  function findOriginalJsonTrackArray(sourceJson, animName, info) {
    if (!sourceJson || !sourceJson.animations || !sourceJson.animations[animName]) return null;
    var aJson = sourceJson.animations[animName];
    if (info.jsonSection === 'bones' && aJson.bones && aJson.bones[info.ownerName]) {
      return aJson.bones[info.ownerName][info.jsonProp] || null;
    }
    if (info.jsonSection === 'slots' && aJson.slots && aJson.slots[info.ownerName]) {
      return aJson.slots[info.ownerName][info.jsonProp] || null;
    }
    return null;
  }

  /**
   * Extracts all animation tracks and normalized keyframes for the Dope Sheet.
   */
  Engine.prototype.extractAnimationTracks = function (animName) {
    var name = animName || this.currentAnimation;
    var anim = this.getCurrentAnimationObject(name);
    if (!anim || !this.spine || !this.skeletonData) {
      return { animName: name || '', duration: 0, tracks: [] };
    }

    var spine = this.spine;
    var isV4 = this.isV4Runtime();
    // Always keep sourceJson available per UNTOUCHED track so editing Track 1 never corrupts curves on Track 2..N!
    var sourceJson = this._getSourceJson();
    var modRec = this.modifiedAnimations && this.modifiedAnimations[name];
    var timelines = anim.timelines || [];
    var tracks = [];

    for (var t = 0; t < timelines.length; t++) {
      var tl = timelines[t];
      var info = classifyTimeline(spine, tl, this.skeletonData, t);
      var entries = info.entries;
      var count = getTimelineFrameCount(tl, entries);
      var trackWasEdited = !!(modRec && (modRec.globalRetimed || (modRec.editedTrackIds && modRec.editedTrackIds[info.id])));
      var jsonArr = (!trackWasEdited && !tl.__bezierMeta) ? findOriginalJsonTrackArray(sourceJson, name, info) : null;
      var keys = [];

      for (var i = 0; i < count; i++) {
        var fOff = i * entries;
        var time = (tl.frames && fOff < tl.frames.length) ? tl.frames[fOff] : 0;
        var nextTime = (i + 1 < count && tl.frames) ? tl.frames[(i + 1) * entries] : time;
        var values = null;
        var v1 = 0, v2 = 0;

        if (info.propType === 'rotate') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = { angle: r4(v1) };
        } else if (info.propType === 'translate' || info.propType === 'scale' || info.propType === 'shear') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = { x: r4(tl.frames[fOff + 1]), y: r4(tl.frames[fOff + 2]) };
        } else if (info.propType === 'translatex' || info.propType === 'translatey' ||
                   info.propType === 'scalex' || info.propType === 'scaley' ||
                   info.propType === 'shearx' || info.propType === 'sheary' ||
                   info.propType === 'alpha') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = { value: r4(v1) };
        } else if (info.propType === 'inherit') {
          values = { inherit: tl.frames[fOff + 1] };
        } else if (info.propType === 'attachment') {
          values = { name: tl.attachmentNames ? (tl.attachmentNames[i] || null) : null };
        } else if (info.propType === 'rgba' || info.propType === 'color') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = {
            r: r4(tl.frames[fOff + 1]),
            g: r4(tl.frames[fOff + 2]),
            b: r4(tl.frames[fOff + 3]),
            a: r4(tl.frames[fOff + 4])
          };
        } else if (info.propType === 'rgb') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = {
            r: r4(tl.frames[fOff + 1]),
            g: r4(tl.frames[fOff + 2]),
            b: r4(tl.frames[fOff + 3])
          };
        } else if (info.propType === 'rgba2' || info.propType === 'twocolor') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = {
            r: r4(tl.frames[fOff + 1]),
            g: r4(tl.frames[fOff + 2]),
            b: r4(tl.frames[fOff + 3]),
            a: r4(tl.frames[fOff + 4]),
            r2: r4(tl.frames[fOff + 5]),
            g2: r4(tl.frames[fOff + 6]),
            b2: r4(tl.frames[fOff + 7])
          };
        } else if (info.propType === 'rgb2') {
          v1 = tl.frames[fOff + 1];
          v2 = (i + 1 < count) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = {
            r: r4(tl.frames[fOff + 1]),
            g: r4(tl.frames[fOff + 2]),
            b: r4(tl.frames[fOff + 3]),
            r2: r4(tl.frames[fOff + 4]),
            g2: r4(tl.frames[fOff + 5]),
            b2: r4(tl.frames[fOff + 6])
          };
        } else if (info.propType === 'event') {
          var ev = tl.events && tl.events[i];
          values = ev ? {
            name: ev.data ? ev.data.name : '',
            eventData: ev.data || null,
            intValue: ev.intValue || 0,
            floatValue: ev.floatValue || 0,
            stringValue: ev.stringValue != null ? String(ev.stringValue) : '',
            volume: typeof ev.volume === 'number' ? ev.volume : 1,
            balance: typeof ev.balance === 'number' ? ev.balance : 0
          } : { name: '', intValue: 0, floatValue: 0, stringValue: '' };
        } else if (info.propType === 'drawOrder') {
          var orderArr = tl.drawOrders && tl.drawOrders[i];
          values = { drawOrder: orderArr ? Array.from(orderArr) : null };
        } else if (info.propType === 'deform') {
          var vList = tl.vertices || tl.frameVertices;
          var verts = vList && vList[i];
          values = { vertices: verts ? Array.from(verts) : [] };
          v1 = 0;
          v2 = 1;
        } else {
          // Generic fallback (constraints, sequence, etc.): preserve all raw frame floats
          var rawFloats = [];
          for (var rf = 1; rf < entries; rf++) {
            rawFloats.push(tl.frames[fOff + rf]);
          }
          v1 = rawFloats[0] || 0;
          v2 = (i + 1 < count && entries > 1) ? tl.frames[(i + 1) * entries + 1] : v1;
          values = { raw: rawFloats };
        }

        var jsonKf = (jsonArr && jsonArr[i]) ? jsonArr[i] : null;
        var curve = info.hasCurves
          ? extractCurveInfo(spine, tl, i, count, isV4, jsonKf, time, nextTime, v1, v2)
          : { curveType: 'stepped', bezier: [0, 0, 1, 1], rawCurve: null };

        keys.push({
          frameIndex: i,
          time: r4(time),
          values: values,
          curveType: curve.curveType,
          bezier: curve.bezier,
          rawCurve: curve.rawCurve
        });
      }

      info.keys = keys;
      tracks.push(info);
    }

    return {
      animName: name,
      duration: anim.duration || 0,
      tracks: tracks
    };
  };

  // =========================================================================
  // Rebuilding Runtime Timelines (3.5 – 4.3)
  // =========================================================================

  function applyCurvesToTimeline(spine, tl, keys, isV4, channelGetters) {
    if (!tl || !tl.curves || keys.length <= 1) return;
    var count = keys.length;
    var bezMeta = {};

    if (!isV4) {
      var BSIZE = (spine.CurveTimeline && spine.CurveTimeline.BEZIER_SIZE) || 19;
      for (var i = 0; i < count - 1; i++) {
        var k = keys[i];
        if (k.curveType === 'stepped') {
          tl.setStepped(i);
        } else if (k.curveType === 'bezier') {
          var b = k.bezier || [0.25, 0.1, 0.25, 1];
          bezMeta[i] = b.slice();
          if (k.rawCurve && k.rawCurve.v3Lut && k.rawCurve.v3Lut.length === BSIZE && !k.curveDirty) {
            var base = i * BSIZE;
            for (var c = 0; c < BSIZE; c++) tl.curves[base + c] = k.rawCurve.v3Lut[c];
          } else {
            tl.setCurve(i, b[0], b[1], b[2], b[3]);
          }
        } else {
          tl.setLinear(i);
        }
      }
      tl.__bezierMeta = bezMeta;
      return;
    }

    // Spine 4.x CurveTimeline
    var bezIdx = 0;
    var numCh = channelGetters ? channelGetters.length : 1;
    var v4AbsMeta = {};
    for (var j = 0; j < count - 1; j++) {
      var k1 = keys[j];
      var k2 = keys[j + 1];
      if (k1.curveType === 'stepped') {
        tl.setStepped(j);
      } else if (k1.curveType === 'bezier') {
        var nb = k1.bezier || [0.25, 0.1, 0.25, 1];
        bezMeta[j] = nb.slice();
        var t1 = k1.time;
        var t2 = k2.time;
        var dt = t2 - t1;
        var chAbs = [];
        for (var ch = 0; ch < numCh; ch++) {
          var v1 = channelGetters ? channelGetters[ch](k1) : 0;
          var v2 = channelGetters ? channelGetters[ch](k2) : 0;
          var dv = v2 - v1;
          var cx1, cy1, cx2, cy2;
          if (k1.rawCurve && k1.rawCurve.v4Abs && k1.rawCurve.v4Abs.length >= (ch + 1) * 4 && !k1.curveDirty && !k1.timeDirty && !k1.valueDirty) {
            cx1 = k1.rawCurve.v4Abs[ch * 4];
            cy1 = k1.rawCurve.v4Abs[ch * 4 + 1];
            cx2 = k1.rawCurve.v4Abs[ch * 4 + 2];
            cy2 = k1.rawCurve.v4Abs[ch * 4 + 3];
          } else {
            cx1 = t1 + nb[0] * dt;
            cy1 = v1 + nb[1] * dv;
            cx2 = t1 + nb[2] * dt;
            cy2 = v1 + nb[3] * dv;
          }
          chAbs.push(cx1, cy1, cx2, cy2);
          tl.setBezier(bezIdx++, j, ch, t1, v1, cx1, cy1, cx2, cy2, t2, v2);
        }
        v4AbsMeta[j] = chAbs;
      } else {
        tl.setLinear(j);
      }
    }
    tl.__bezierMeta = bezMeta;
    tl.__v4AbsMeta = v4AbsMeta;
    if (typeof tl.shrink === 'function') {
      tl.shrink(bezIdx);
    }
  }

  function countBezierFrames(keys) {
    var n = 0;
    for (var i = 0; i < keys.length - 1; i++) {
      if (keys[i].curveType === 'bezier') n++;
    }
    return n;
  }

  Engine.prototype._buildRuntimeTimelineFromTrack = function (track, keys) {
    if (!keys || keys.length === 0) return null;
    var spine = this.spine;
    var isV4 = this.isV4Runtime();

    // Sort ascending by time
    var sorted = keys.slice().sort(function (a, b) { return a.time - b.time; });
    for (var s = 0; s < sorted.length; s++) {
      if (sorted[s].time < 0) sorted[s].time = 0;
    }

    var n = sorted.length;
    var bezFrames = countBezierFrames(sorted);
    var pt = track.propType;
    var idx = track.ownerIndex;
    var tl = null;
    var i, k, v;

    if (pt === 'rotate') {
      tl = isV4 ? new spine.RotateTimeline(n, bezFrames, idx) : new spine.RotateTimeline(n);
      if (!isV4) tl.boneIndex = idx;
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.angle || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return kf.values.angle || 0; }]);
    } else if (pt === 'translate') {
      tl = isV4 ? new spine.TranslateTimeline(n, bezFrames * 2, idx) : new spine.TranslateTimeline(n);
      if (!isV4) tl.boneIndex = idx;
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.x || 0, sorted[i].values.y || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return kf.values.x || 0; },
        function (kf) { return kf.values.y || 0; }
      ]);
    } else if (pt === 'translatex' && spine.TranslateXTimeline) {
      tl = new spine.TranslateXTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.value || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return kf.values.value || 0; }]);
    } else if (pt === 'translatey' && spine.TranslateYTimeline) {
      tl = new spine.TranslateYTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.value || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return kf.values.value || 0; }]);
    } else if (pt === 'scale') {
      tl = isV4 ? new spine.ScaleTimeline(n, bezFrames * 2, idx) : new spine.ScaleTimeline(n);
      if (!isV4) tl.boneIndex = idx;
      for (i = 0; i < n; i++) {
        v = sorted[i].values;
        tl.setFrame(i, sorted[i].time, typeof v.x === 'number' ? v.x : 1, typeof v.y === 'number' ? v.y : 1);
      }
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return typeof kf.values.x === 'number' ? kf.values.x : 1; },
        function (kf) { return typeof kf.values.y === 'number' ? kf.values.y : 1; }
      ]);
    } else if (pt === 'scalex' && spine.ScaleXTimeline) {
      tl = new spine.ScaleXTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, typeof sorted[i].values.value === 'number' ? sorted[i].values.value : 1);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return typeof kf.values.value === 'number' ? kf.values.value : 1; }]);
    } else if (pt === 'scaley' && spine.ScaleYTimeline) {
      tl = new spine.ScaleYTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, typeof sorted[i].values.value === 'number' ? sorted[i].values.value : 1);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return typeof kf.values.value === 'number' ? kf.values.value : 1; }]);
    } else if (pt === 'shear') {
      tl = isV4 ? new spine.ShearTimeline(n, bezFrames * 2, idx) : new spine.ShearTimeline(n);
      if (!isV4) tl.boneIndex = idx;
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.x || 0, sorted[i].values.y || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return kf.values.x || 0; },
        function (kf) { return kf.values.y || 0; }
      ]);
    } else if (pt === 'shearx' && spine.ShearXTimeline) {
      tl = new spine.ShearXTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.value || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return kf.values.value || 0; }]);
    } else if (pt === 'sheary' && spine.ShearYTimeline) {
      tl = new spine.ShearYTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.value || 0);
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return kf.values.value || 0; }]);
    } else if (pt === 'inherit' && spine.InheritTimeline) {
      tl = new spine.InheritTimeline(n, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.inherit || 0);
    } else if (pt === 'attachment') {
      tl = isV4 ? new spine.AttachmentTimeline(n, idx) : new spine.AttachmentTimeline(n);
      if (!isV4) tl.slotIndex = idx;
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, sorted[i].values.name || null);
    } else if (pt === 'rgba' || pt === 'color') {
      if (isV4 && spine.RGBATimeline) {
        tl = new spine.RGBATimeline(n, bezFrames * 4, idx);
      } else {
        tl = new spine.ColorTimeline(n);
        tl.slotIndex = idx;
      }
      for (i = 0; i < n; i++) {
        v = sorted[i].values;
        tl.setFrame(i, sorted[i].time, clamp01(v.r), clamp01(v.g), clamp01(v.b), clamp01(v.a));
      }
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return clamp01(kf.values.r); },
        function (kf) { return clamp01(kf.values.g); },
        function (kf) { return clamp01(kf.values.b); },
        function (kf) { return clamp01(kf.values.a); }
      ]);
    } else if (pt === 'rgb' && spine.RGBTimeline) {
      tl = new spine.RGBTimeline(n, bezFrames * 3, idx);
      for (i = 0; i < n; i++) {
        v = sorted[i].values;
        tl.setFrame(i, sorted[i].time, clamp01(v.r), clamp01(v.g), clamp01(v.b));
      }
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return clamp01(kf.values.r); },
        function (kf) { return clamp01(kf.values.g); },
        function (kf) { return clamp01(kf.values.b); }
      ]);
    } else if (pt === 'alpha' && spine.AlphaTimeline) {
      tl = new spine.AlphaTimeline(n, bezFrames, idx);
      for (i = 0; i < n; i++) tl.setFrame(i, sorted[i].time, clamp01(sorted[i].values.value));
      applyCurvesToTimeline(spine, tl, sorted, isV4, [function (kf) { return clamp01(kf.values.value); }]);
    } else if (pt === 'rgba2' || pt === 'twocolor') {
      if (isV4 && spine.RGBA2Timeline) {
        tl = new spine.RGBA2Timeline(n, bezFrames * 7, idx);
      } else {
        tl = new spine.TwoColorTimeline(n);
        tl.slotIndex = idx;
      }
      for (i = 0; i < n; i++) {
        v = sorted[i].values;
        tl.setFrame(i, sorted[i].time, clamp01(v.r), clamp01(v.g), clamp01(v.b), clamp01(v.a), clamp01(v.r2), clamp01(v.g2), clamp01(v.b2));
      }
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return clamp01(kf.values.r); },
        function (kf) { return clamp01(kf.values.g); },
        function (kf) { return clamp01(kf.values.b); },
        function (kf) { return clamp01(kf.values.a); },
        function (kf) { return clamp01(kf.values.r2); },
        function (kf) { return clamp01(kf.values.g2); },
        function (kf) { return clamp01(kf.values.b2); }
      ]);
    } else if (pt === 'rgb2' && spine.RGB2Timeline) {
      tl = new spine.RGB2Timeline(n, bezFrames * 6, idx);
      for (i = 0; i < n; i++) {
        v = sorted[i].values;
        tl.setFrame(i, sorted[i].time, clamp01(v.r), clamp01(v.g), clamp01(v.b), clamp01(v.r2), clamp01(v.g2), clamp01(v.b2));
      }
      applyCurvesToTimeline(spine, tl, sorted, isV4, [
        function (kf) { return clamp01(kf.values.r); },
        function (kf) { return clamp01(kf.values.g); },
        function (kf) { return clamp01(kf.values.b); },
        function (kf) { return clamp01(kf.values.r2); },
        function (kf) { return clamp01(kf.values.g2); },
        function (kf) { return clamp01(kf.values.b2); }
      ]);
    } else if (pt === 'event') {
      tl = new spine.EventTimeline(n);
      for (i = 0; i < n; i++) {
        k = sorted[i];
        v = k.values || {};
        var evData = v.eventData || (this.skeletonData.findEvent && v.name ? this.skeletonData.findEvent(v.name) : null);
        if (!evData) {
          evData = new spine.EventData(v.name || 'ev_custom');
          if (this.skeletonData.events) this.skeletonData.events.push(evData);
        }
        var ev = new spine.Event(k.time, evData);
        ev.intValue = parseInt(v.intValue, 10) || 0;
        ev.floatValue = parseFloat(v.floatValue) || 0;
        ev.stringValue = v.stringValue != null ? String(v.stringValue) : '';
        if (typeof ev.volume === 'number' && typeof v.volume === 'number') ev.volume = v.volume;
        if (typeof ev.balance === 'number' && typeof v.balance === 'number') ev.balance = v.balance;
        tl.setFrame(i, ev);
      }
    } else if (pt === 'drawOrder') {
      tl = new spine.DrawOrderTimeline(n);
      for (i = 0; i < n; i++) {
        var arr = sorted[i].values && sorted[i].values.drawOrder ? sorted[i].values.drawOrder.slice() : null;
        tl.setFrame(i, sorted[i].time, arr);
      }
    } else if (pt === 'deform') {
      var defSlotIdx = (track.timeline && typeof track.timeline.slotIndex === 'number') ? track.timeline.slotIndex : idx;
      var defAtt = (track.timeline && track.timeline.attachment) || track.attachment;
      if (defAtt) {
        if (isV4) {
          tl = new spine.DeformTimeline(n, bezFrames, defSlotIdx, defAtt);
        } else {
          tl = new spine.DeformTimeline(n);
          tl.slotIndex = defSlotIdx;
          tl.attachment = defAtt;
        }
        for (i = 0; i < n; i++) {
          var vArr = sorted[i].values && sorted[i].values.vertices ? new Float32Array(sorted[i].values.vertices) : new Float32Array(0);
          tl.setFrame(i, sorted[i].time, vArr);
        }
        // In Spine 4.x DeformTimeline, curve interpolates progress 0 -> 1
        if (isV4 && tl.curves && n > 1) {
          var dBezIdx = 0;
          var dBezMeta = {};
          for (var di = 0; di < n - 1; di++) {
            var dk1 = sorted[di], dk2 = sorted[di + 1];
            if (dk1.curveType === 'stepped') {
              tl.setStepped(di);
            } else if (dk1.curveType === 'bezier') {
              var db = dk1.bezier || [0.25, 0.1, 0.25, 1];
              dBezMeta[di] = db.slice();
              var dt1 = dk1.time, dt2 = dk2.time, dSpan = dt2 - dt1;
              tl.setBezier(dBezIdx++, di, 0, dt1, 0, dt1 + db[0] * dSpan, db[1], dt1 + db[2] * dSpan, db[3], dt2, 1);
            } else {
              tl.setLinear(di);
            }
          }
          tl.__bezierMeta = dBezMeta;
          if (typeof tl.shrink === 'function') tl.shrink(dBezIdx);
        } else {
          applyCurvesToTimeline(spine, tl, sorted, false, null);
        }
      }
    } else if (track.timeline) {
      // Generic clone-and-update for constraints / sequence / other timelines so re-timing & deletion work seamlessly!
      tl = this._cloneGenericTimelineWithKeys(track.timeline, track.entries, sorted, isV4);
    }

    return tl;
  };

  Engine.prototype._cloneGenericTimelineWithKeys = function (origTl, entries, sorted, isV4) {
    if (!origTl || !sorted.length) return null;
    var spine = this.spine;
    var n = sorted.length;
    var clone = Object.create(Object.getPrototypeOf(origTl));
    var propKeys = Object.keys(origTl);
    for (var p = 0; p < propKeys.length; p++) {
      clone[propKeys[p]] = origTl[propKeys[p]];
    }
    var newFrames = new Float32Array(n * entries);
    for (var i = 0; i < n; i++) {
      var off = i * entries;
      newFrames[off] = sorted[i].time;
      var raw = (sorted[i].values && sorted[i].values.raw) || [];
      for (var r = 1; r < entries; r++) {
        newFrames[off + r] = (r - 1 < raw.length) ? raw[r - 1] : 0;
      }
    }
    clone.frames = newFrames;
    if (origTl.curves) {
      if (!isV4) {
        var BSIZE = (spine.CurveTimeline && spine.CurveTimeline.BEZIER_SIZE) || 19;
        clone.curves = new Float32Array(Math.max(0, (n - 1) * BSIZE));
        applyCurvesToTimeline(spine, clone, sorted, false, null);
      } else {
        var bez = countBezierFrames(sorted);
        var chCount = Math.max(1, entries - 1);
        clone.curves = new Float32Array(n + bez * chCount * 18);
        clone.curves[n - 1] = 1;
        var getters = [];
        for (var c = 0; c < chCount; c++) {
          (function (ci) {
            getters.push(function (kf) { return (kf.values && kf.values.raw && kf.values.raw[ci]) || 0; });
          })(c);
        }
        applyCurvesToTimeline(spine, clone, sorted, true, getters);
      }
    }
    return clone;
  };

  // =========================================================================
  // High-Level Animation Editing Operations
  // =========================================================================

  /**
   * Replaces a set of tracks by trackId (creating new timelines if track doesn't exist yet,
   * removing timelines if keys is empty) in one atomic update.
   */
  Engine.prototype.applyTrackMutations = function (animName, trackUpdates, options) {
    var name = animName || this.currentAnimation;
    var anim = this.getCurrentAnimationObject(name);
    if (!anim || !trackUpdates || trackUpdates.length === 0) return false;
    options = options || {};

    this._ensureOriginalAnimationSnapshot(name);

    var extracted = this.extractAnimationTracks(name);
    var trackById = {};
    for (var i = 0; i < extracted.tracks.length; i++) {
      trackById[extracted.tracks[i].id] = extracted.tracks[i];
    }

    var newTimelines = anim.timelines.slice();
    var removedIndices = {};
    var appendedTimelines = [];

    for (var u = 0; u < trackUpdates.length; u++) {
      var upd = trackUpdates[u];
      var existing = trackById[upd.trackId] || upd.track;
      if (!existing) continue;
      var rebuilt = this._buildRuntimeTimelineFromTrack(existing, upd.keys);
      if (typeof existing.timelineIndex === 'number' && existing.timelineIndex >= 0 && existing.timelineIndex < newTimelines.length) {
        if (rebuilt) {
          newTimelines[existing.timelineIndex] = rebuilt;
        } else {
          removedIndices[existing.timelineIndex] = true;
        }
      } else if (rebuilt) {
        appendedTimelines.push(rebuilt);
      }
      this._markAnimationEdited(name, existing.id, !!options.isGlobal);
    }

    var compact = [];
    for (var j = 0; j < newTimelines.length; j++) {
      if (!removedIndices[j]) compact.push(newTimelines[j]);
    }
    for (var a = 0; a < appendedTimelines.length; a++) {
      compact.push(appendedTimelines[a]);
    }

    var maxDur = this._computeTimelinesMaxDuration(compact);
    var finalDur = typeof options.explicitDuration === 'number'
      ? Math.max(maxDur, options.explicitDuration)
      : maxDur;

    this._setAnimationTimelinesSafe(anim, compact, finalDur);
    this._refreshAfterAnimationMutation(name);
    return true;
  };

  /**
   * Builds a synthetic track descriptor for adding a brand-new track to an animation.
   */
  Engine.prototype.createTrackDescriptor = function (category, ownerIndex, propType) {
    var bones = (this.skeletonData && this.skeletonData.bones) || [];
    var slots = (this.skeletonData && this.skeletonData.slots) || [];
    var isV4 = this.isV4Runtime();
    var normalizedProp = propType;
    if (propType === 'color' && isV4) normalizedProp = 'rgba';
    if (propType === 'rgba' && !isV4) normalizedProp = 'color';

    var ownerName = 'Animation';
    if (category === 'bone') ownerName = (bones[ownerIndex] && bones[ownerIndex].name) || ('bone_' + ownerIndex);
    else if (category === 'slot') ownerName = (slots[ownerIndex] && slots[ownerIndex].name) || ('slot_' + ownerIndex);
    else if (normalizedProp === 'event') ownerName = 'Events';
    else if (normalizedProp === 'drawOrder') ownerName = 'Draw Order';

    var id = category === 'global'
      ? ('global:' + normalizedProp)
      : (category + ':' + ownerIndex + ':' + normalizedProp);

    return {
      id: id,
      timelineIndex: -1,
      timeline: null,
      category: category,
      ownerIndex: ownerIndex,
      ownerName: ownerName,
      propType: normalizedProp,
      label: TRACK_LABELS[normalizedProp] || normalizedProp,
      color: TRACK_COLORS[normalizedProp] || TRACK_COLORS.other,
      hasCurves: normalizedProp !== 'attachment' && normalizedProp !== 'event' && normalizedProp !== 'drawOrder' && normalizedProp !== 'inherit',
      editableValues: true,
      keys: []
    };
  };

  /**
   * Inserts or updates a Bone keyframe at `time` using ABSOLUTE local pose values
   * (automatically converts relative to Setup Pose for rotate/translate/shear & ratio for scale).
   */
  Engine.prototype.upsertBoneKeyframe = function (animName, boneIndex, propType, time, absLocalPose) {
    var name = animName || this.currentAnimation;
    if (!this.skeleton || !this.skeleton.bones[boneIndex] || !name) return false;

    var bone = this.skeleton.bones[boneIndex];
    var setup = this.getBoneSetupPose(bone);
    var lp = absLocalPose || this.getBoneLocalPose(bone);
    if (!setup || !lp) return false;

    var t = Math.max(0, r4(time));
    var extracted = this.extractAnimationTracks(name);

    // Check if skeleton already uses split 4.x X/Y timelines (e.g. translatex/translatey)
    var findTrack = function (pt) {
      var id = 'bone:' + boneIndex + ':' + pt;
      for (var i = 0; i < extracted.tracks.length; i++) {
        if (extracted.tracks[i].id === id) return extracted.tracks[i];
      }
      return null;
    };

    var updates = [];
    var upsertOnTrack = function (track, valObj) {
      var keys = track.keys ? track.keys.map(function (k) {
        return {
          frameIndex: k.frameIndex,
          time: k.time,
          values: Object.assign({}, k.values),
          curveType: k.curveType,
          bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
          rawCurve: k.rawCurve
        };
      }) : [];

      var existingIdx = -1;
      for (var i = 0; i < keys.length; i++) {
        if (Math.abs(keys[i].time - t) <= TIME_EPS) {
          existingIdx = i;
          break;
        }
      }
      if (existingIdx >= 0) {
        keys[existingIdx].values = Object.assign({}, keys[existingIdx].values, valObj);
        keys[existingIdx].valueDirty = true;
      } else {
        keys.push({
          frameIndex: keys.length,
          time: t,
          values: valObj,
          curveType: 'linear',
          bezier: [0.25, 0.25, 0.75, 0.75],
          rawCurve: null
        });
      }
      updates.push({ trackId: track.id, track: track, keys: keys });
    };

    if (propType === 'rotate') {
      var trR = findTrack('rotate') || this.createTrackDescriptor('bone', boneIndex, 'rotate');
      upsertOnTrack(trR, { angle: r4(lp.rotation - setup.rotation) });
    } else if (propType === 'translate') {
      var trTX = findTrack('translatex');
      var trTY = findTrack('translatey');
      var trT = findTrack('translate');
      if (!trT && (trTX || trTY)) {
        if (trTX) upsertOnTrack(trTX, { value: r4(lp.x - setup.x) });
        if (trTY) upsertOnTrack(trTY, { value: r4(lp.y - setup.y) });
      } else {
        upsertOnTrack(trT || this.createTrackDescriptor('bone', boneIndex, 'translate'), {
          x: r4(lp.x - setup.x),
          y: r4(lp.y - setup.y)
        });
      }
    } else if (propType === 'scale') {
      var sx = Math.abs(setup.scaleX) > 1e-6 ? (lp.scaleX / setup.scaleX) : lp.scaleX;
      var sy = Math.abs(setup.scaleY) > 1e-6 ? (lp.scaleY / setup.scaleY) : lp.scaleY;
      var trSX = findTrack('scalex');
      var trSY = findTrack('scaley');
      var trS = findTrack('scale');
      if (!trS && (trSX || trSY)) {
        if (trSX) upsertOnTrack(trSX, { value: r4(sx) });
        if (trSY) upsertOnTrack(trSY, { value: r4(sy) });
      } else {
        upsertOnTrack(trS || this.createTrackDescriptor('bone', boneIndex, 'scale'), {
          x: r4(sx),
          y: r4(sy)
        });
      }
    } else if (propType === 'shear') {
      var trShX = findTrack('shearx');
      var trShY = findTrack('sheary');
      var trSh = findTrack('shear');
      if (!trSh && (trShX || trShY)) {
        if (trShX) upsertOnTrack(trShX, { value: r4(lp.shearX - setup.shearX) });
        if (trShY) upsertOnTrack(trShY, { value: r4(lp.shearY - setup.shearY) });
      } else {
        upsertOnTrack(trSh || this.createTrackDescriptor('bone', boneIndex, 'shear'), {
          x: r4(lp.shearX - setup.shearX),
          y: r4(lp.shearY - setup.shearY)
        });
      }
    }

    if (updates.length === 0) return false;
    return this.applyTrackMutations(name, updates);
  };

  /**
   * Inserts or updates a Slot keyframe ('attachment' or 'color'/'rgba') at `time`.
   */
  Engine.prototype.upsertSlotKeyframe = function (animName, slotIndex, propType, time, value) {
    var name = animName || this.currentAnimation;
    if (!this.skeleton || !this.skeleton.slots[slotIndex] || !name) return false;
    var t = Math.max(0, r4(time));
    var extracted = this.extractAnimationTracks(name);

    var findTrack = function (pt) {
      var id = 'slot:' + slotIndex + ':' + pt;
      for (var i = 0; i < extracted.tracks.length; i++) {
        if (extracted.tracks[i].id === id) return extracted.tracks[i];
      }
      return null;
    };

    var targetTrack = null;
    var valObj = null;

    if (propType === 'attachment') {
      targetTrack = findTrack('attachment') || this.createTrackDescriptor('slot', slotIndex, 'attachment');
      valObj = { name: value || null };
    } else {
      // Color / RGBA / RGB / Alpha
      targetTrack = findTrack('rgba') || findTrack('color') || findTrack('rgb') || findTrack('alpha') ||
        this.createTrackDescriptor('slot', slotIndex, this.isV4Runtime() ? 'rgba' : 'color');
      var col = value || { r: 1, g: 1, b: 1, a: 1 };
      if (targetTrack.propType === 'rgb') {
        valObj = { r: r4(clamp01(col.r)), g: r4(clamp01(col.g)), b: r4(clamp01(col.b)) };
      } else if (targetTrack.propType === 'alpha') {
        valObj = { value: r4(clamp01(col.a)) };
      } else {
        valObj = { r: r4(clamp01(col.r)), g: r4(clamp01(col.g)), b: r4(clamp01(col.b)), a: r4(clamp01(col.a)) };
      }
    }

    var keys = targetTrack.keys ? targetTrack.keys.map(function (k) {
      return {
        frameIndex: k.frameIndex,
        time: k.time,
        values: Object.assign({}, k.values),
        curveType: k.curveType,
        bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
        rawCurve: k.rawCurve
      };
    }) : [];

    var existingIdx = -1;
    for (var i = 0; i < keys.length; i++) {
      if (Math.abs(keys[i].time - t) <= TIME_EPS) {
        existingIdx = i;
        break;
      }
    }
    if (existingIdx >= 0) {
      keys[existingIdx].values = Object.assign({}, keys[existingIdx].values, valObj);
      keys[existingIdx].valueDirty = true;
    } else {
      keys.push({
        frameIndex: keys.length,
        time: t,
        values: valObj,
        curveType: targetTrack.hasCurves ? 'linear' : 'stepped',
        bezier: [0.25, 0.25, 0.75, 0.75],
        rawCurve: null
      });
    }

    return this.applyTrackMutations(name, [{ trackId: targetTrack.id, track: targetTrack, keys: keys }]);
  };

  /**
   * Inserts or updates a Mesh Deform keyframe (`DeformTimeline`) at `time`.
   */
  Engine.prototype.upsertDeformKeyframe = function (animName, slotIndex, attachment, time, deformArray) {
    var name = animName || this.currentAnimation;
    if (!this.skeleton || !this.skeleton.slots[slotIndex] || !attachment || !name) return false;
    var deformAtt = this.getMeshDeformTargetAttachment(attachment);
    var t = Math.max(0, r4(time));
    var extracted = this.extractAnimationTracks(name);

    var targetTrack = null;
    for (var i = 0; i < extracted.tracks.length; i++) {
      var tr = extracted.tracks[i];
      if (tr.propType === 'deform' && tr.ownerIndex === slotIndex &&
          ((tr.timeline && tr.timeline.attachment === deformAtt) || tr.attachmentName === deformAtt.name)) {
        targetTrack = tr;
        break;
      }
    }

    if (!targetTrack) {
      var sData = this.skeletonData && this.skeletonData.slots && this.skeletonData.slots[slotIndex];
      targetTrack = {
        id: 'slot:' + slotIndex + ':deform:' + (deformAtt.name || 'mesh'),
        timelineIndex: -1,
        timeline: null,
        category: 'slot',
        ownerIndex: slotIndex,
        ownerName: (sData && sData.name) || ('slot_' + slotIndex),
        propType: 'deform',
        attachment: deformAtt,
        attachmentName: deformAtt.name || 'mesh',
        label: 'Deform (' + (deformAtt.name || 'mesh') + ')',
        color: TRACK_COLORS.deform,
        hasCurves: true,
        editableValues: true,
        jsonSection: 'deform',
        keys: []
      };
    }

    var vertsCopy = deformArray ? Array.from(deformArray) : this.getCurrentFullDeformArray(this.skeleton.slots[slotIndex], attachment);
    var keys = targetTrack.keys ? targetTrack.keys.map(function (k) {
      return {
        frameIndex: k.frameIndex,
        time: k.time,
        values: { vertices: k.values && k.values.vertices ? k.values.vertices.slice() : [] },
        curveType: k.curveType,
        bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
        rawCurve: k.rawCurve
      };
    }) : [];

    var existingIdx = -1;
    for (var j = 0; j < keys.length; j++) {
      if (Math.abs(keys[j].time - t) <= TIME_EPS) { existingIdx = j; break; }
    }
    if (existingIdx >= 0) {
      keys[existingIdx].values = { vertices: vertsCopy };
      keys[existingIdx].valueDirty = true;
    } else {
      keys.push({
        frameIndex: keys.length,
        time: t,
        values: { vertices: vertsCopy },
        curveType: 'linear',
        bezier: [0.25, 0.25, 0.75, 0.75],
        rawCurve: null
      });
    }

    return this.applyTrackMutations(name, [{ trackId: targetTrack.id, track: targetTrack, keys: keys }]);
  };

  /**
   * Inserts or updates a Draw Order keyframe (`DrawOrderTimeline`) at `time`.
   */
  Engine.prototype.upsertDrawOrderKeyframe = function (animName, time, orderIndices) {
    var name = animName || this.currentAnimation;
    if (!this.skeleton || !name) return false;
    var t = Math.max(0, r4(time));
    var order = Array.isArray(orderIndices) ? orderIndices.slice() : this.getDrawOrderIndices();

    // Check if order equals setup pose identity [0, 1, ..., N-1]
    var isSetup = true;
    for (var s = 0; s < order.length; s++) {
      if (order[s] !== s) { isSetup = false; break; }
    }

    var extracted = this.extractAnimationTracks(name);
    var targetTrack = null;
    for (var i = 0; i < extracted.tracks.length; i++) {
      if (extracted.tracks[i].propType === 'drawOrder') {
        targetTrack = extracted.tracks[i];
        break;
      }
    }
    if (!targetTrack) {
      targetTrack = this.createTrackDescriptor('global', -1, 'drawOrder');
    }

    var keys = targetTrack.keys ? targetTrack.keys.map(function (k) {
      return {
        frameIndex: k.frameIndex,
        time: k.time,
        values: { drawOrder: k.values && k.values.drawOrder ? k.values.drawOrder.slice() : null },
        curveType: 'stepped',
        bezier: [0, 0, 1, 1],
        rawCurve: null
      };
    }) : [];

    var existingIdx = -1;
    for (var j = 0; j < keys.length; j++) {
      if (Math.abs(keys[j].time - t) <= TIME_EPS) { existingIdx = j; break; }
    }
    var valObj = { drawOrder: isSetup ? null : order };
    if (existingIdx >= 0) {
      keys[existingIdx].values = valObj;
    } else {
      keys.push({
        frameIndex: keys.length,
        time: t,
        values: valObj,
        curveType: 'stepped',
        bezier: [0, 0, 1, 1],
        rawCurve: null
      });
    }

    return this.applyTrackMutations(name, [{ trackId: targetTrack.id, track: targetTrack, keys: keys }]);
  };

  /**
   * Stamps current Bone/Slot/Mesh/DrawOrder overrides (or selected node's current pose) into keyframes at `time`
   * and clears those static overrides so animation plays smoothly through the new keys.
   */
  Engine.prototype.keyOverridesOrSelectionAtTime = function (time, selectedNode) {
    var name = this.currentAnimation;
    if (!this.skeleton || !name) return { keyedCount: 0 };
    var t = Math.max(0, r4(typeof time === 'number' ? time : this.currentTime));
    var keyedCount = 0;

    var bKeys = Object.keys(this.boneOverrides || {});
    var sKeys = Object.keys(this.slotOverrides || {});
    var mKeys = Object.keys(this.meshOverrides || {});
    var hasOrder = Array.isArray(this.drawOrderOverride);

    if (bKeys.length > 0 || sKeys.length > 0 || mKeys.length > 0 || hasOrder) {
      // Capture current live bone poses and modified property flags BEFORE restoring setup overrides
      var liveBonePoses = {};
      var savedBoneOvs = {};
      for (var bi0 = 0; bi0 < bKeys.length; bi0++) {
        var bIdx0 = parseInt(bKeys[bi0], 10);
        var bObj0 = this.skeleton.bones[bIdx0];
        savedBoneOvs[bIdx0] = Object.assign({}, this.boneOverrides[bKeys[bi0]]);
        if (bObj0) {
          var lp0 = this.getBoneLocalPose(bObj0);
          if (lp0) liveBonePoses[bIdx0] = Object.assign({}, lp0);
        }
      }
      // Restore setup overrides back to original setup before upserting animation keyframes
      for (var bi1 = 0; bi1 < bKeys.length; bi1++) {
        delete this.boneOverrides[bKeys[bi1]];
      }
      this._syncBoneSetupOverridesToData();

      for (var i = 0; i < bKeys.length; i++) {
        var bIdx = parseInt(bKeys[i], 10);
        var ov = savedBoneOvs[bIdx];
        var lp = liveBonePoses[bIdx];
        if (!lp || !ov) continue;
        if (typeof ov.rotation === 'number') { this.upsertBoneKeyframe(name, bIdx, 'rotate', t, lp); keyedCount++; }
        if (typeof ov.x === 'number' || typeof ov.y === 'number') { this.upsertBoneKeyframe(name, bIdx, 'translate', t, lp); keyedCount++; }
        if (typeof ov.scaleX === 'number' || typeof ov.scaleY === 'number') { this.upsertBoneKeyframe(name, bIdx, 'scale', t, lp); keyedCount++; }
        if (typeof ov.shearX === 'number' || typeof ov.shearY === 'number') { this.upsertBoneKeyframe(name, bIdx, 'shear', t, lp); keyedCount++; }
      }
      for (var j = 0; j < sKeys.length; j++) {
        var sIdx = parseInt(sKeys[j], 10);
        var sov = this.slotOverrides[sKeys[j]];
        var slot = this.skeleton.slots[sIdx];
        if (!slot || !sov) continue;
        if (Object.prototype.hasOwnProperty.call(sov, 'attachmentName')) {
          this.upsertSlotKeyframe(name, sIdx, 'attachment', t, sov.attachmentName || null);
          keyedCount++;
        }
        if (sov.color) {
          this.upsertSlotKeyframe(name, sIdx, 'color', t, sov.color);
          keyedCount++;
        }
        delete this.slotOverrides[sKeys[j]];
      }
      for (var m = 0; m < mKeys.length; m++) {
        var mIdx = parseInt(mKeys[m], 10);
        var mov = this.meshOverrides[mKeys[m]];
        var mSlot = this.skeleton.slots[mIdx];
        if (mov && mov.attachment && mSlot) {
          var fullDef = this.getCurrentFullDeformArray(mSlot, mov.attachment);
          delete this.meshOverrides[mKeys[m]];
          this.upsertDeformKeyframe(name, mIdx, mov.attachment, t, fullDef);
          keyedCount++;
        } else {
          delete this.meshOverrides[mKeys[m]];
        }
      }
      if (hasOrder) {
        this.upsertDrawOrderKeyframe(name, t, this.drawOrderOverride);
        this.drawOrderOverride = null;
        keyedCount++;
      }
      this._reapplyCurrentPose();
      this._notifyChanges();
      return { keyedCount: keyedCount, source: 'overrides' };
    }

    // No static overrides -> key currently selected bone (all transform tracks) or slot (attachment + color)
    var sel = selectedNode || this.selectedNode;
    if (sel && sel.type === 'bone' && this.skeleton.bones[sel.index]) {
      var sb = this.skeleton.bones[sel.index];
      var slp = this.getBoneLocalPose(sb);
      this.upsertBoneKeyframe(name, sel.index, 'rotate', t, slp);
      this.upsertBoneKeyframe(name, sel.index, 'translate', t, slp);
      this.upsertBoneKeyframe(name, sel.index, 'scale', t, slp);
      keyedCount = 3;
      return { keyedCount: keyedCount, source: 'selectedBone' };
    }
    if (sel && sel.type === 'slot' && this.skeleton.slots[sel.index]) {
      var sl = this.skeleton.slots[sel.index];
      var att = this.getSlotAttachment(sl);
      var attKey = this.getSlotAttachmentPlaceholderName(sl, att);
      var sp = this.getSlotActivePose(sl);
      this.upsertSlotKeyframe(name, sel.index, 'attachment', t, attKey || null);
      if (sp && sp.color) this.upsertSlotKeyframe(name, sel.index, 'color', t, sp.color);
      keyedCount = 2;
      return { keyedCount: keyedCount, source: 'selectedSlot' };
    }

    return { keyedCount: 0 };
  };

  /**
   * Snaps all non-30fps sub-frame keyframe timestamps cleanly onto the exact 30fps grid,
   * deduplicating any keys that collapse onto the same frame.
   */
  Engine.prototype.quantizeAnimationToFps = function (animName) {
    var name = animName || this.currentAnimation;
    var extracted = this.extractAnimationTracks(name);
    if (!extracted.tracks.length) return false;

    var updates = [];
    for (var i = 0; i < extracted.tracks.length; i++) {
      var tr = extracted.tracks[i];
      var deduped = [];
      for (var j = 0; j < tr.keys.length; j++) {
        var k = tr.keys[j];
        var nt = Math.max(0, r4(Math.round(k.time * FPS) / FPS));
        var entry = {
          frameIndex: k.frameIndex,
          time: nt,
          values: k.values,
          curveType: k.curveType,
          bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
          rawCurve: k.rawCurve,
          timeDirty: Math.abs(nt - k.time) > TIME_EPS
        };
        if (deduped.length > 0 && Math.abs(nt - deduped[deduped.length - 1].time) <= TIME_EPS) {
          deduped[deduped.length - 1] = entry;
        } else {
          deduped.push(entry);
        }
      }
      updates.push({ trackId: tr.id, track: tr, keys: deduped });
    }
    var newDur = r4(Math.round((extracted.duration || 0) * FPS) / FPS);
    return this.applyTrackMutations(name, updates, { isGlobal: true, explicitDuration: newDur });
  };

  /**
   * Scales all keyframe times across an entire animation (e.g. 0.5x = 2x faster, 1.5x = slower).
   */
  Engine.prototype.scaleEntireAnimationTiming = function (animName, scaleFactor, snapToFps) {
    var name = animName || this.currentAnimation;
    var factor = parseFloat(scaleFactor);
    if (!isFinite(factor) || factor <= 0.02 || factor > 20) return false;
    var extracted = this.extractAnimationTracks(name);
    if (!extracted.tracks.length) return false;

    var updates = [];
    for (var i = 0; i < extracted.tracks.length; i++) {
      var tr = extracted.tracks[i];
      var newKeys = tr.keys.map(function (k) {
        var nt = k.time * factor;
        if (snapToFps) nt = Math.round(nt * FPS) / FPS;
        return {
          frameIndex: k.frameIndex,
          time: Math.max(0, r4(nt)),
          values: k.values,
          curveType: k.curveType,
          bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
          rawCurve: k.rawCurve,
          timeDirty: true
        };
      });
      updates.push({ trackId: tr.id, track: tr, keys: newKeys });
    }
    var newDur = r4((extracted.duration || 0) * factor);
    if (snapToFps) newDur = r4(Math.round(newDur * FPS) / FPS);
    return this.applyTrackMutations(name, updates, { isGlobal: true, explicitDuration: newDur });
  };

  /**
   * Shifts all keyframes in an animation by `deltaTime` seconds (clamped >= 0).
   */
  Engine.prototype.shiftEntireAnimationTiming = function (animName, deltaTime, snapToFps) {
    var name = animName || this.currentAnimation;
    var dt = parseFloat(deltaTime) || 0;
    if (Math.abs(dt) < 1e-6) return false;
    var extracted = this.extractAnimationTracks(name);
    if (!extracted.tracks.length) return false;

    var updates = [];
    for (var i = 0; i < extracted.tracks.length; i++) {
      var tr = extracted.tracks[i];
      var newKeys = tr.keys.map(function (k) {
        var nt = Math.max(0, k.time + dt);
        if (snapToFps) nt = Math.round(nt * FPS) / FPS;
        return {
          frameIndex: k.frameIndex,
          time: r4(nt),
          values: k.values,
          curveType: k.curveType,
          bezier: k.bezier ? k.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
          rawCurve: k.rawCurve,
          timeDirty: true
        };
      });
      updates.push({ trackId: tr.id, track: tr, keys: newKeys });
    }
    return this.applyTrackMutations(name, updates, { isGlobal: true });
  };

  /**
   * Reverses the entire animation in time (mirroring keys around duration/2).
   */
  Engine.prototype.reverseEntireAnimation = function (animName) {
    var name = animName || this.currentAnimation;
    var extracted = this.extractAnimationTracks(name);
    var dur = extracted.duration || 0;
    if (!extracted.tracks.length || dur <= 0) return false;

    var updates = [];
    for (var i = 0; i < extracted.tracks.length; i++) {
      var tr = extracted.tracks[i];
      var newKeys = tr.keys.map(function (k) {
        return {
          frameIndex: k.frameIndex,
          time: Math.max(0, r4(dur - k.time)),
          values: k.values,
          curveType: k.curveType,
          bezier: k.bezier ? [r4(1 - k.bezier[2]), r4(1 - k.bezier[3]), r4(1 - k.bezier[0]), r4(1 - k.bezier[1])] : [0.25, 0.25, 0.75, 0.75],
          rawCurve: null,
          timeDirty: true,
          curveDirty: true
        };
      });
      updates.push({ trackId: tr.id, track: tr, keys: newKeys });
    }
    if (this.modifiedAnimations[name]) {
      this.modifiedAnimations[name].reversedCount = (this.modifiedAnimations[name].reversedCount || 0) + 1;
    }
    var ok = this.applyTrackMutations(name, updates, { isGlobal: true, explicitDuration: dur });
    if (ok && this.modifiedAnimations[name]) {
      this.modifiedAnimations[name].reversed = !this.modifiedAnimations[name].reversed;
    }
    return ok;
  };

  // =========================================================================
  // Version-Accurate JSON Serialization (3.5–3.7 / 3.8 / 4.0–4.3)
  // =========================================================================

  function writeCurveToJsonKf(obj, k1, k2, versionMode, chGetters) {
    if (!k2 || k1.curveType === 'linear') return;
    if (k1.curveType === 'stepped') {
      obj.curve = 'stepped';
      return;
    }
    if (k1.curveType === 'bezier') {
      var nb = k1.bezier || [0.25, 0.1, 0.25, 1];
      if (versionMode === 'v38') {
        if (Math.abs(nb[0]) > 1e-4) obj.curve = r4(nb[0]);
        else obj.curve = 0;
        if (Math.abs(nb[1]) > 1e-4) obj.c2 = r4(nb[1]);
        if (Math.abs(nb[2] - 1) > 1e-4) obj.c3 = r4(nb[2]);
        if (Math.abs(nb[3] - 1) > 1e-4) obj.c4 = r4(nb[3]);
      } else if (versionMode === 'v37') {
        obj.curve = [r4(nb[0]), r4(nb[1]), r4(nb[2]), r4(nb[3])];
      } else {
        // Spine 4.x: preserve exact per-channel absolute Bezier handles if unmodified, else compute cleanly
        var getters = chGetters || [function () { return 0; }];
        if (k1.rawCurve && Array.isArray(k1.rawCurve.v4Abs) && k1.rawCurve.v4Abs.length >= getters.length * 4 &&
            !k1.curveDirty && !k1.timeDirty && !k1.valueDirty) {
          obj.curve = k1.rawCurve.v4Abs.slice(0, getters.length * 4).map(r4);
          return;
        }
        var arr = [];
        var t1 = k1.time;
        var dt = (k2.time - t1);
        for (var c = 0; c < getters.length; c++) {
          var v1 = getters[c](k1);
          var v2 = getters[c](k2);
          var dv = v2 - v1;
          arr.push(r4(t1 + nb[0] * dt), r4(v1 + nb[1] * dv), r4(t1 + nb[2] * dt), r4(v1 + nb[3] * dv));
        }
        obj.curve = arr;
      }
    }
  }

  function serializeTrackToJsonArray(track, versionMode, skeletonData) {
    var keys = track.keys || [];
    var pt = track.propType;
    var out = [];
    var i, k, next, o, v;

    for (i = 0; i < keys.length; i++) {
      k = keys[i];
      next = (i + 1 < keys.length) ? keys[i + 1] : null;
      v = k.values || {};
      o = {};
      if (k.time > 0 || versionMode === 'v37') o.time = r4(k.time);

      if (pt === 'rotate') {
        var angKey = (versionMode === 'v4') ? 'value' : 'angle';
        if (Math.abs(v.angle || 0) > 1e-4 || versionMode === 'v37') o[angKey] = r4(v.angle || 0);
        writeCurveToJsonKf(o, k, next, versionMode, [function (kf) { return kf.values.angle || 0; }]);
      } else if (pt === 'translate' || pt === 'shear') {
        if (Math.abs(v.x || 0) > 1e-4 || versionMode === 'v37') o.x = r4(v.x || 0);
        if (Math.abs(v.y || 0) > 1e-4 || versionMode === 'v37') o.y = r4(v.y || 0);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return kf.values.x || 0; },
          function (kf) { return kf.values.y || 0; }
        ]);
      } else if (pt === 'scale') {
        var sx = typeof v.x === 'number' ? v.x : 1;
        var sy = typeof v.y === 'number' ? v.y : 1;
        if (Math.abs(sx - 1) > 1e-4 || versionMode === 'v37') o.x = r4(sx);
        if (Math.abs(sy - 1) > 1e-4 || versionMode === 'v37') o.y = r4(sy);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return typeof kf.values.x === 'number' ? kf.values.x : 1; },
          function (kf) { return typeof kf.values.y === 'number' ? kf.values.y : 1; }
        ]);
      } else if (pt === 'translatex' || pt === 'translatey' || pt === 'shearx' || pt === 'sheary') {
        if (Math.abs(v.value || 0) > 1e-4) o.value = r4(v.value || 0);
        writeCurveToJsonKf(o, k, next, versionMode, [function (kf) { return kf.values.value || 0; }]);
      } else if (pt === 'scalex' || pt === 'scaley') {
        var sv = typeof v.value === 'number' ? v.value : 1;
        if (Math.abs(sv - 1) > 1e-4) o.value = r4(sv);
        writeCurveToJsonKf(o, k, next, versionMode, [function (kf) { return typeof kf.values.value === 'number' ? kf.values.value : 1; }]);
      } else if (pt === 'inherit') {
        var inhNames = ['Normal', 'OnlyTranslation', 'NoRotationOrReflection', 'NoScale', 'NoScaleOrReflection', 'NoFlip'];
        var inhVal = typeof v.inherit === 'string' ? v.inherit : (inhNames[v.inherit] || 'Normal');
        if (inhVal !== 'Normal') o.inherit = inhVal;
      } else if (pt === 'attachment') {
        o.name = v.name || null;
      } else if (pt === 'rgba' || pt === 'color') {
        o.color = rgbaToHex8(v.r, v.g, v.b, v.a);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return clamp01(kf.values.r); },
          function (kf) { return clamp01(kf.values.g); },
          function (kf) { return clamp01(kf.values.b); },
          function (kf) { return clamp01(kf.values.a); }
        ]);
      } else if (pt === 'rgb') {
        o.color = rgbToHex6(v.r, v.g, v.b);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return clamp01(kf.values.r); },
          function (kf) { return clamp01(kf.values.g); },
          function (kf) { return clamp01(kf.values.b); }
        ]);
      } else if (pt === 'alpha') {
        o.value = r4(clamp01(v.value));
        writeCurveToJsonKf(o, k, next, versionMode, [function (kf) { return clamp01(kf.values.value); }]);
      } else if (pt === 'rgba2' || pt === 'twocolor') {
        o.light = rgbaToHex8(v.r, v.g, v.b, v.a);
        o.dark = rgbToHex6(v.r2, v.g2, v.b2);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return clamp01(kf.values.r); },
          function (kf) { return clamp01(kf.values.g); },
          function (kf) { return clamp01(kf.values.b); },
          function (kf) { return clamp01(kf.values.a); },
          function (kf) { return clamp01(kf.values.r2); },
          function (kf) { return clamp01(kf.values.g2); },
          function (kf) { return clamp01(kf.values.b2); }
        ]);
      } else if (pt === 'rgb2') {
        o.light = rgbToHex6(v.r, v.g, v.b);
        o.dark = rgbToHex6(v.r2, v.g2, v.b2);
        writeCurveToJsonKf(o, k, next, versionMode, [
          function (kf) { return clamp01(kf.values.r); },
          function (kf) { return clamp01(kf.values.g); },
          function (kf) { return clamp01(kf.values.b); },
          function (kf) { return clamp01(kf.values.r2); },
          function (kf) { return clamp01(kf.values.g2); },
          function (kf) { return clamp01(kf.values.b2); }
        ]);
      } else if (pt === 'event') {
        o.name = v.name || '';
        if (v.intValue) o.int = v.intValue;
        if (v.floatValue) o.float = r4(v.floatValue);
        if (v.stringValue) o.string = v.stringValue;
      } else if (pt === 'drawOrder') {
        var order = v.drawOrder;
        if (order && skeletonData && skeletonData.slots) {
          var offsets = encodeDrawOrderOffsets(order, skeletonData.slots);
          if (offsets.length > 0) o.offsets = offsets;
        }
      } else if (pt === 'deform') {
        var defAtt = (track.timeline && track.timeline.attachment) || track.attachment;
        var verts = v.vertices || [];
        var isWeighted = !!(defAtt && defAtt.bones);
        var setupVerts = (!isWeighted && defAtt && defAtt.vertices) ? defAtt.vertices : null;
        var deltas = [];
        for (var vi = 0; vi < verts.length; vi++) {
          var dv = setupVerts ? ((verts[vi] || 0) - (setupVerts[vi] || 0)) : (verts[vi] || 0);
          deltas.push(r4(dv));
        }
        // Trim leading and trailing zero deltas (standard Spine compact deform JSON format)
        var firstNz = 0;
        while (firstNz < deltas.length && Math.abs(deltas[firstNz]) < 1e-4) firstNz++;
        var lastNz = deltas.length - 1;
        while (lastNz >= firstNz && Math.abs(deltas[lastNz]) < 1e-4) lastNz--;
        if (firstNz <= lastNz) {
          if (firstNz > 0) o.offset = firstNz;
          o.vertices = deltas.slice(firstNz, lastNz + 1);
        }
        writeCurveToJsonKf(o, k, next, versionMode, [function (kf) { return kf === k ? 0 : 1; }]);
      } else {
        return null;
      }

      out.push(o);
    }

    return out;
  }

  /**
   * Encodes an arbitrary slot permutation `order` (`order[targetPos] = setupSlotIndex`)
   * into minimal Spine-valid `offsets` sorted in ascending setup slot index order using LIS.
   */
  function encodeDrawOrderOffsets(order, slotsData) {
    var n = order.length;
    if (n === 0) return [];
    // Longest Increasing Subsequence over `order` gives the maximal set of unchanged slots
    var dp = new Array(n);
    var prev = new Array(n);
    var bestLen = 0, bestEnd = -1;
    for (var i = 0; i < n; i++) {
      dp[i] = 1;
      prev[i] = -1;
      for (var j = 0; j < i; j++) {
        if (order[j] < order[i] && dp[j] + 1 > dp[i]) {
          dp[i] = dp[j] + 1;
          prev[i] = j;
        }
      }
      if (dp[i] > bestLen) {
        bestLen = dp[i];
        bestEnd = i;
      }
    }
    var unchangedSet = {};
    var k = bestEnd;
    while (k >= 0) {
      unchangedSet[order[k]] = true;
      k = prev[k];
    }
    var posBySlot = {};
    for (var p = 0; p < n; p++) posBySlot[order[p]] = p;

    var offsets = [];
    for (var sIdx = 0; sIdx < slotsData.length; sIdx++) {
      if (unchangedSet[sIdx]) continue;
      if (posBySlot[sIdx] === undefined) continue;
      offsets.push({
        slot: slotsData[sIdx].name,
        offset: posBySlot[sIdx] - sIdx
      });
    }
    return offsets;
  }

  global.SpineEncodeDrawOrderOffsets = encodeDrawOrderOffsets;

  /**
   * Produces a version-accurate patched JSON object for a modified animation,
   * preserving untouched tracks (e.g. deform / ik / path / physics) losslessly.
   */
  Engine.prototype.serializeModifiedAnimationToJson = function (animName, origAnimJson) {
    var mod = this.modifiedAnimations[animName];
    if (!mod) return origAnimJson;

    var animJson = origAnimJson ? JSON.parse(JSON.stringify(origAnimJson)) : {};
    var extracted = this.extractAnimationTracks(animName);
    var versionMode = this.isV4Runtime()
      ? 'v4'
      : (this.runtimeVersion === '3.8' ? 'v38' : 'v37');

    var presentTrackIds = {};
    var i, tr, arr;
    for (i = 0; i < extracted.tracks.length; i++) {
      tr = extracted.tracks[i];
      presentTrackIds[tr.id] = true;

      if (!mod.globalRetimed && !mod.editedTrackIds[tr.id]) continue;

      arr = serializeTrackToJsonArray(tr, versionMode, this.skeletonData);
      if (!arr) continue;

      if (tr.category === 'bone') {
        if (!animJson.bones) animJson.bones = {};
        if (!animJson.bones[tr.ownerName]) animJson.bones[tr.ownerName] = {};
        var bProp = tr.jsonProp || tr.propType;
        animJson.bones[tr.ownerName][bProp] = arr;
      } else if (tr.category === 'slot' && tr.propType !== 'deform') {
        if (!animJson.slots) animJson.slots = {};
        if (!animJson.slots[tr.ownerName]) animJson.slots[tr.ownerName] = {};
        var sProp = tr.jsonProp || (tr.propType === 'rgba' ? 'rgba' : (tr.propType === 'color' ? 'color' : tr.propType));
        animJson.slots[tr.ownerName][sProp] = arr;
      } else if (tr.propType === 'event') {
        animJson.events = arr;
      } else if (tr.propType === 'drawOrder') {
        animJson.drawOrder = arr;
      }
    }

    // Remove deleted tracks that were explicitly edited to empty
    var editedIds = Object.keys(mod.editedTrackIds || {});
    for (var e = 0; e < editedIds.length; e++) {
      var eid = editedIds[e];
      if (presentTrackIds[eid]) continue;
      var parts = eid.split(':');
      if (parts[0] === 'bone' && animJson.bones) {
        var bData = this.skeletonData && this.skeletonData.bones[parseInt(parts[1], 10)];
        if (bData && animJson.bones[bData.name]) {
          delete animJson.bones[bData.name][parts[2]];
          if (Object.keys(animJson.bones[bData.name]).length === 0) delete animJson.bones[bData.name];
        }
      } else if (parts[0] === 'slot' && parts[2] === 'deform') {
        var dsData = this.skeletonData && this.skeletonData.slots[parseInt(parts[1], 10)];
        var delAttName = parts.slice(3).join(':');
        if (dsData) {
          if (animJson.deform) {
            var dk3 = Object.keys(animJson.deform);
            for (var d3 = 0; d3 < dk3.length; d3++) {
              var sm3 = animJson.deform[dk3[d3]];
              if (sm3 && sm3[dsData.name] && delAttName) {
                delete sm3[dsData.name][delAttName];
                if (Object.keys(sm3[dsData.name]).length === 0) delete sm3[dsData.name];
              }
            }
          }
          if (animJson.attachments) {
            var dk4 = Object.keys(animJson.attachments);
            for (var d4 = 0; d4 < dk4.length; d4++) {
              var sm4 = animJson.attachments[dk4[d4]];
              if (sm4 && sm4[dsData.name] && delAttName && sm4[dsData.name][delAttName]) {
                delete sm4[dsData.name][delAttName].deform;
                if (Object.keys(sm4[dsData.name][delAttName]).length === 0) delete sm4[dsData.name][delAttName];
                if (Object.keys(sm4[dsData.name]).length === 0) delete sm4[dsData.name];
              }
            }
          }
        }
      } else if (parts[0] === 'slot' && animJson.slots) {
        var sData = this.skeletonData && this.skeletonData.slots[parseInt(parts[1], 10)];
        if (sData && animJson.slots[sData.name]) {
          var delProp = parts[2] === 'twocolor' ? 'twoColor' : parts[2];
          delete animJson.slots[sData.name][delProp];
          if (Object.keys(animJson.slots[sData.name]).length === 0) delete animJson.slots[sData.name];
        }
      } else if (eid === 'global:event') {
        delete animJson.events;
      } else if (eid === 'global:drawOrder') {
        delete animJson.drawOrder;
      }
    }

    // Sync times/deletions/reversals for complex tracks (deform, attachments, ik, transform, path, physics)
    var syncArrayTimesFromTrack = function (arr, tk) {
      if (!Array.isArray(arr) || !tk) return;
      if (mod.reversed) arr.reverse();
      if (arr.length === tk.keys.length) {
        for (var ki = 0; ki < tk.keys.length; ki++) {
          if (tk.keys[ki].time > 0 || versionMode === 'v37') arr[ki].time = r4(tk.keys[ki].time);
          else delete arr[ki].time;
        }
      } else if (tk.keys.length < arr.length) {
        // Keyframes were deleted: match closest remaining keys by order
        var trimmed = [];
        for (var kj = 0; kj < tk.keys.length && kj < arr.length; kj++) {
          var item = Object.assign({}, arr[kj]);
          if (tk.keys[kj].time > 0 || versionMode === 'v37') item.time = r4(tk.keys[kj].time);
          else delete item.time;
          trimmed.push(item);
        }
        arr.length = 0;
        for (var km = 0; km < trimmed.length; km++) arr.push(trimmed[km]);
      }
    };

    var syncComplexTracks = function () {
      var skelData = this.skeletonData;
      var findSkinNameForAttachment = function (slotIndex, attObj, attName) {
        var skins = (skelData && skelData.skins) || [];
        for (var si = 0; si < skins.length; si++) {
          var sk = skins[si];
          if (!sk || !sk.attachments || !sk.attachments[slotIndex]) continue;
          var map = sk.attachments[slotIndex];
          var keys = Object.keys(map);
          for (var ki = 0; ki < keys.length; ki++) {
            if (map[keys[ki]] === attObj || keys[ki] === attName) {
              return { skinName: sk.name, attKey: keys[ki] };
            }
          }
        }
        return { skinName: 'default', attKey: attName || 'mesh' };
      };

      // Serialize all edited or globally retimed Deform timelines cleanly for BOTH Spine 3.x and 4.x!
      var deformTracks = extracted.tracks.filter(function (x) { return x.propType === 'deform'; });
      for (var di = 0; di < deformTracks.length; di++) {
        var dt = deformTracks[di];
        if (!mod.globalRetimed && !mod.editedTrackIds[dt.id]) continue;
        var defArr = serializeTrackToJsonArray(dt, versionMode, skelData);
        if (!defArr) continue;
        var attRef = (dt.timeline && dt.timeline.attachment) || dt.attachment;
        var loc = findSkinNameForAttachment(dt.ownerIndex, attRef, dt.attachmentName);
        if (versionMode === 'v4') {
          if (!animJson.attachments) animJson.attachments = {};
          if (!animJson.attachments[loc.skinName]) animJson.attachments[loc.skinName] = {};
          if (!animJson.attachments[loc.skinName][dt.ownerName]) animJson.attachments[loc.skinName][dt.ownerName] = {};
          if (!animJson.attachments[loc.skinName][dt.ownerName][loc.attKey]) animJson.attachments[loc.skinName][dt.ownerName][loc.attKey] = {};
          animJson.attachments[loc.skinName][dt.ownerName][loc.attKey].deform = defArr;
        } else {
          if (!animJson.deform) animJson.deform = {};
          if (!animJson.deform[loc.skinName]) animJson.deform[loc.skinName] = {};
          if (!animJson.deform[loc.skinName][dt.ownerName]) animJson.deform[loc.skinName][dt.ownerName] = {};
          animJson.deform[loc.skinName][dt.ownerName][loc.attKey] = defArr;
        }
      }

      // IK, Transform, Path, Physics constraints
      var cTracks = extracted.tracks.filter(function (x) { return x.category === 'constraint'; });
      for (var ci = 0; ci < cTracks.length; ci++) {
        var ct = cTracks[ci];
        if (!mod.globalRetimed && !mod.editedTrackIds[ct.id]) continue;
        if (ct.propType === 'ik' && animJson.ik && animJson.ik[ct.ownerName]) {
          syncArrayTimesFromTrack(animJson.ik[ct.ownerName], ct);
        } else if (ct.propType === 'transform' && animJson.transform && animJson.transform[ct.ownerName]) {
          syncArrayTimesFromTrack(animJson.transform[ct.ownerName], ct);
        } else if (animJson.path && animJson.path[ct.ownerName]) {
          var pKey = ct.propType === 'pathPos' ? 'position' : (ct.propType === 'pathSpace' ? 'spacing' : 'mix');
          if (animJson.path[ct.ownerName][pKey]) {
            syncArrayTimesFromTrack(animJson.path[ct.ownerName][pKey], ct);
          }
        } else if (ct.propType === 'physics' && animJson.physics && animJson.physics[ct.ownerName]) {
          var phMap = animJson.physics[ct.ownerName];
          var phSub = (ct.label || '').toLowerCase();
          if (phMap[phSub]) syncArrayTimesFromTrack(phMap[phSub], ct);
        }
      }
    };
    syncComplexTracks.call(this);

    return animJson;
  };

  Engine.prototype.getModifiedAnimationsSummary = function () {
    var names = this.getModifiedAnimationNames();
    var out = [];
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var mod = this.modifiedAnimations[name];
      var anim = this.getCurrentAnimationObject(name);
      var editedIds = Object.keys(mod.editedTrackIds || {});
      out.push({
        name: name,
        editCount: mod.editCount || editedIds.length,
        editedTracks: editedIds,
        globalRetimed: !!mod.globalRetimed,
        originalDuration: r4(mod.originalDuration || 0),
        currentDuration: r4(anim ? (anim.duration || 0) : 0),
        timelinesCount: anim && anim.timelines ? anim.timelines.length : 0
      });
    }
    return out;
  };

  global.SpineTimelineConstants = {
    FPS: FPS,
    TRACK_COLORS: TRACK_COLORS,
    TRACK_LABELS: TRACK_LABELS,
    CURVE_PRESETS: CURVE_PRESETS
  };
})(window);

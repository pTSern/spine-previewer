/**
 * Cocos Creator 2.4.x scene-script for pts-spine-preview.
 * Pure functions ONLY (required by Creator 2.4.x Editor.Scene.callSceneScript).
 */
'use strict';

module.exports = {
  'query-node-spine': function (event, nodeUuid) {
    try {
      if (!nodeUuid || typeof cc === 'undefined' || !cc.engine) {
        if (event.reply) event.reply(null, null);
        return;
      }
      var node = cc.engine.getInstanceById(nodeUuid);
      if (!node) {
        if (event.reply) event.reply(null, null);
        return;
      }
      var skel = node.getComponent && (node.getComponent('sp.Skeleton') || (typeof sp !== 'undefined' && sp.Skeleton && node.getComponent(sp.Skeleton)));
      if (!skel || !skel.skeletonData || !skel.skeletonData._uuid) {
        if (event.reply) event.reply(null, null);
        return;
      }
      if (event.reply) {
        event.reply(null, {
          assetUuid: skel.skeletonData._uuid,
          animation: skel.animation || null,
          skin: skel.defaultSkin || null,
          nodeName: node.name || ''
        });
      }
    } catch (err) {
      if (event.reply) event.reply(err);
    }
  }
};

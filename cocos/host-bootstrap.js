/**
 * Synchronous pre-boot adapter loaded inside index.html BEFORE file-loader.js / app.js.
 * When hosted inside Cocos Creator 2.4.x's dockable panel iframe, attaches the parent
 * panel's native Electron IPC host bridge onto window.__SPINE_HOST_BRIDGE__ with zero
 * timing races and zero HTTP server requirement.
 */
(function (global) {
  'use strict';
  try {
    if (global.parent && global.parent !== global && global.parent.__PTS_SPINE_PANEL_BRIDGE__) {
      global.__SPINE_HOST_BRIDGE__ = global.parent.__PTS_SPINE_PANEL_BRIDGE__;
      document.documentElement.classList.add('host-cocos24x');
    }
  } catch (_) {}
})(window);

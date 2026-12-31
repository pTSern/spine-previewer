/**
 * SpinePreview SharedWorker Bridge Multiplexer
 *
 * Shares ONE single EventSource (/api/bridge/events?multiplex=1) across ALL open
 * Spine Preview browser tabs on the same origin, eliminating Chromium/Firefox's
 * 6-connection-per-origin HTTP/1.1 starvation AND guaranteeing globally unique
 * per-tab clientIds even when the user uses Browser "Duplicate Tab".
 */
'use strict';

var workerId = 'sw-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
var tabs = new Map(); // clientId -> { port, tabNonce, windowIndex, lastPing, connectedInfo }
var es = null;
var streamConnected = false;
var reconnectTimer = null;

function mintClientId() {
  return 'tab-' + Math.random().toString(36).slice(2, 8) + '-' + Date.now().toString(36);
}

function safePost(port, msg) {
  try {
    port.postMessage(msg);
    return true;
  } catch (_) {
    return false;
  }
}

function broadcastToTabs(msg) {
  var dead = [];
  tabs.forEach(function (entry, cid) {
    if (!safePost(entry.port, msg)) {
      dead.push(cid);
    }
  });
  for (var i = 0; i < dead.length; i++) {
    removeTab(dead[i], true);
  }
}

function registerTabWithServer(cid, entry) {
  if (!entry) return;
  fetch('/api/bridge/register-tab', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workerId: workerId,
      clientId: cid,
      tabNonce: entry.tabNonce || ''
    })
  }).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (info) {
    if (!info || !info.ok) return;
    // If server reassigned clientId (e.g. another browser profile had same ID), remap cleanly
    if (info.clientId && info.clientId !== cid && tabs.get(cid) === entry) {
      tabs.delete(cid);
      tabs.set(info.clientId, entry);
      cid = info.clientId;
    }
    entry.windowIndex = info.windowIndex;
    entry.connectedInfo = info;
    safePost(entry.port, {
      type: 'connected',
      data: info
    });
  }).catch(function () {});
}

function disconnectTabOnServer(cid) {
  fetch('/api/bridge/disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workerId: workerId,
      clientId: cid
    })
  }).catch(function () {});
}

function removeTab(cid, notifyServer) {
  var entry = tabs.get(cid);
  if (!entry) return;
  tabs.delete(cid);
  if (notifyServer) {
    disconnectTabOnServer(cid);
  }
  if (tabs.size === 0 && es) {
    try { es.close(); } catch (_) {}
    es = null;
    streamConnected = false;
  }
}

function ensureEventSource() {
  if (es && es.readyState !== 2) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  es = new EventSource('/api/bridge/events?multiplex=1&workerId=' + encodeURIComponent(workerId));

  es.addEventListener('multiplex-ready', function () {
    streamConnected = true;
    tabs.forEach(function (entry, cid) {
      registerTabWithServer(cid, entry);
    });
  });

  es.addEventListener('file-changed', function (e) {
    try {
      var data = JSON.parse(e.data || '{}');
      broadcastToTabs({ type: 'file-changed', data: data });
    } catch (_) {}
  });

  es.addEventListener('mcp-activity', function (e) {
    try {
      var data = JSON.parse(e.data || '{}');
      broadcastToTabs({ type: 'mcp-activity', data: data });
    } catch (_) {}
  });

  es.addEventListener('roster-update', function (e) {
    try {
      var data = JSON.parse(e.data || '{}');
      broadcastToTabs({ type: 'roster-update', data: data });
    } catch (_) {}
  });

  es.addEventListener('command', function (e) {
    var cmd;
    try {
      cmd = JSON.parse(e.data || '{}');
    } catch (_) {
      return;
    }
    var targetId = cmd.targetClientId;
    var target = targetId ? tabs.get(targetId) : null;
    if (!target || !safePost(target.port, { type: 'command', data: cmd })) {
      if (targetId) removeTab(targetId, true);
      if (cmd.requestId) {
        fetch('/api/bridge/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: cmd.requestId,
            ok: false,
            error: 'Target browser tab is no longer open.'
          })
        }).catch(function () {});
      }
    }
  });

  es.onerror = function () {
    streamConnected = false;
    broadcastToTabs({ type: 'status', status: 'reconnecting' });
  };
}

// Sweep unresponsive tabs (e.g. crashed tab that never fired beforeunload)
setInterval(function () {
  var now = Date.now();
  var stale = [];
  tabs.forEach(function (entry, cid) {
    if (now - entry.lastPing > 25000) {
      stale.push(cid);
    }
  });
  for (var i = 0; i < stale.length; i++) {
    removeTab(stale[i], true);
  }
}, 8000);

self.onconnect = function (ev) {
  var port = ev.ports[0];
  var assignedId = null;

  port.onmessage = function (msgEvent) {
    var msg = msgEvent.data || {};
    if (msg.type === 'hello') {
      var preferred = typeof msg.preferredClientId === 'string' ? msg.preferredClientId.trim() : '';
      // If preferredClientId is already owned by another LIVE tab (Duplicate Tab!), mint a fresh ID
      if (!preferred || tabs.has(preferred)) {
        assignedId = mintClientId();
        while (tabs.has(assignedId)) assignedId = mintClientId();
      } else {
        assignedId = preferred;
      }

      var entry = {
        port: port,
        tabNonce: msg.tabNonce || '',
        windowIndex: null,
        lastPing: Date.now(),
        connectedInfo: null
      };
      tabs.set(assignedId, entry);
      safePost(port, {
        type: 'assigned',
        clientId: assignedId,
        reassigned: !!preferred && preferred !== assignedId
      });

      ensureEventSource();
      if (streamConnected) {
        registerTabWithServer(assignedId, entry);
      }
      return;
    }

    if (msg.type === 'ping') {
      var cur = assignedId ? tabs.get(assignedId) : null;
      if (cur) cur.lastPing = Date.now();
      return;
    }

    if (msg.type === 'bye') {
      if (assignedId) {
        removeTab(assignedId, true);
        assignedId = null;
      }
    }
  };

  port.start();
};

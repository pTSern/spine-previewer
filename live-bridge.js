/**
 * SpineLiveBridge — Browser <-> server.js Live Sync & MCP Command Executor
 *
 * Responsibilities:
 *  1. Connects via EventSource (/api/bridge/events) when hosted by tools/spine-preview/server.js.
 *  2. Registers active workspace Spine files for live watching -> auto hot-reloads in-place
 *     (preserving animation, time, skins, camera, selection, debug toggles) whenever an AI agent
 *     or external tool modifies .json / .atlas / .png on disk.
 *  3. Pushes live session state & user changes count so MCP `get_session_state` & `get_user_changes`
 *     are always fresh.
 *  4. Executes incoming MCP commands (`inspectSkeleton`, `inspectAnimation`, `getUserChanges`,
 *     `controlViewer`, `quickEdit`, `captureViewport`, `reloadFromDisk`).
 *  5. Drives the topbar Live Sync / MCP status pill + Connection Info modal.
 */
(function (global) {
  'use strict';

  function $(id) { return document.getElementById(id); }

  function r4(v) {
    if (typeof v !== 'number' || !isFinite(v)) return 0;
    var n = Math.round(v * 10000) / 10000;
    return Object.is(n, -0) ? 0 : n;
  }

  function hexToRgba01(hex) {
    var clean = String(hex || '#ffffff').replace('#', '').trim();
    if (clean.length === 3) clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2] + 'ff';
    else if (clean.length === 6) clean = clean + 'ff';
    if (clean.length !== 8) return { r: 1, g: 1, b: 1, a: 1 };
    return {
      r: parseInt(clean.slice(0, 2), 16) / 255,
      g: parseInt(clean.slice(2, 4), 16) / 255,
      b: parseInt(clean.slice(4, 6), 16) / 255,
      a: parseInt(clean.slice(6, 8), 16) / 255
    };
  }

  function rgbaToHex8(c) {
    if (!c) return 'ffffffff';
    var h = function (f) {
      var n = Math.round(Math.max(0, Math.min(1, isFinite(f) ? f : 0)) * 255);
      return (n < 16 ? '0' : '') + n.toString(16);
    };
    return (h(c.r) + h(c.g) + h(c.b) + h(c.a)).toLowerCase();
  }

  function mintFreshId(prefix) {
    return (prefix || 'tab') + '-' + Math.random().toString(36).slice(2, 8) + '-' + Date.now().toString(36);
  }

  function getOrCreateTabClientId() {
    var key = 'spine_preview_client_id';
    try {
      var existing = window.sessionStorage && window.sessionStorage.getItem(key);
      if (existing) return existing;
      var fresh = mintFreshId('tab');
      if (window.sessionStorage) window.sessionStorage.setItem(key, fresh);
      return fresh;
    } catch (_) {
      return mintFreshId('tab');
    }
  }

  function persistTabClientId(cid) {
    try {
      if (window.sessionStorage && cid) window.sessionStorage.setItem('spine_preview_client_id', cid);
    } catch (_) {}
  }

  function SpineLiveBridge(appBridge) {
    this.app = appBridge; // { state, loadWorkspaceItem, hotReloadActiveBundle, setViewMode, openDualMode, setTransformTool, switchTab, syncDebugCheckboxes, showToast }
    this.clientId = getOrCreateTabClientId();
    this.tabNonce = mintFreshId('nonce');
    this.windowIndex = null;
    this.identity = null;
    this.connected = false;
    this.autoReload = true;
    this.autoDualOnConflict = true;
    this.focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    this.lastActiveAt = Date.now();
    this.changeSeq = 0;
    this.mcpInfo = null;
    this._lastMcpSessions = 0;
    this._lastBrowserClients = 1;
    this._es = null;
    this._workerPort = null;
    this._workerPingTimer = 0;
    this._pushTimer = 0;
    this._pulseTimer = 0;
    this._toastTimer = 0;
    this._pendingExternalChange = null;
    this._reloading = false;
    this._lastInteractionPing = 0;
    this._hostBridge = global.__SPINE_HOST_BRIDGE__ || null;

    this._bindUi();
    this._bindFocusTracking();
  }

  SpineLiveBridge.prototype._bindFocusTracking = function () {
    var self = this;
    var sendFocus = function (isFocused) {
      self.focused = !!isFocused;
      if (isFocused) self.lastActiveAt = Date.now();
      if (!self.connected) return;
      var payload = {
        clientId: self.clientId,
        focused: self.focused,
        visibilityState: document.visibilityState || 'visible',
        lastActiveAt: self.lastActiveAt
      };
      if (self._hostBridge && typeof self._hostBridge.sendFocus === 'function') {
        self._hostBridge.sendFocus(payload);
        return;
      }
      fetch('/api/bridge/focus', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(function () {});
    };

    window.addEventListener('focus', function () { sendFocus(true); });
    window.addEventListener('blur', function () { sendFocus(false); });
    document.addEventListener('visibilitychange', function () {
      sendFocus(document.visibilityState === 'visible' && (typeof document.hasFocus !== 'function' || document.hasFocus()));
    });
    var bumpActivity = function () {
      var now = Date.now();
      self.lastActiveAt = now;
      if (!self.focused) {
        self.focused = true;
        sendFocus(true);
        self._lastInteractionPing = now;
      } else if (now - self._lastInteractionPing > 10000) {
        self._lastInteractionPing = now;
        sendFocus(true);
      }
    };
    window.addEventListener('pointerdown', bumpActivity, true);
    window.addEventListener('keydown', bumpActivity, true);
  };

  SpineLiveBridge.prototype.start = function () {
    this._hostBridge = global.__SPINE_HOST_BRIDGE__ || this._hostBridge;
    if (this._hostBridge && typeof this._hostBridge.connect === 'function') {
      this._connectHostBridge();
      return;
    }
    if (window.location.protocol === 'file:') return;
    this._connect();
    this._fetchMcpInfo();
  };

  SpineLiveBridge.prototype._onConnectedPayload = function (info) {
    this.connected = true;
    if (info && info.clientId && info.clientId !== this.clientId) {
      this.clientId = info.clientId;
      persistTabClientId(this.clientId);
    }
    if (info && typeof info.windowIndex === 'number') this.windowIndex = info.windowIndex;
    if (info && info.identity) this.identity = info.identity;
    var sessions = info && typeof info.mcpSessions === 'number' ? info.mcpSessions : 0;
    var clients = info && typeof info.browserClients === 'number' ? info.browserClients : 1;
    this._updatePill('connected', sessions, clients);
    this.pushStateNow();
  };

  SpineLiveBridge.prototype._connectHostBridge = function () {
    var self = this;
    this._hostBridge.connect({
      clientId: this.clientId,
      onEvent: function (eventName, data) {
        if (eventName === 'file-changed') self._onDiskFileChanged(data || {});
        else if (eventName === 'mcp-activity') self._pulsePill(data && data.tool ? data.tool : 'mcp', data && data.mcpSessions, data && data.browserClients);
        else if (eventName === 'roster-update') self._updatePill('connected', data && data.mcpSessions, data && data.browserClients);
        else if (eventName === 'host-status') {
          self._hostStatus = data || null;
          self._updatePill('connected', self._lastMcpSessions, self._lastBrowserClients);
        }
      },
      onCommand: function (action, payload) {
        return self._dispatchCommandAsync(action, payload || {});
      }
    }).then(function (info) {
      self._onConnectedPayload(info || {});
      return self._fetchMcpInfo();
    }).catch(function () {
      self._updatePill('reconnecting', 0, 1);
    });
  };

  SpineLiveBridge.prototype._connect = function () {
    var self = this;
    // Prefer SharedWorker multiplexer so 10+ tabs share 1 single HTTP/1.1 SSE connection
    // and duplicated tabs are guaranteed unique clientIds without colliding!
    if (typeof SharedWorker === 'function') {
      try {
        var worker = new SharedWorker('./bridge-worker.js?v=1', { name: 'spine-preview-bridge' });
        var port = worker.port;
        this._workerPort = port;
        var workerReady = false;
        var fallbackTimer = setTimeout(function () {
          if (!workerReady) {
            try { port.close(); } catch (_) {}
            self._workerPort = null;
            self._connectDirectSse();
          }
        }, 2000);

        port.onmessage = function (ev) {
          var msg = ev.data || {};
          if (msg.type === 'assigned') {
            workerReady = true;
            clearTimeout(fallbackTimer);
            if (msg.clientId && msg.clientId !== self.clientId) {
              self.clientId = msg.clientId;
              persistTabClientId(self.clientId);
            }
            return;
          }
          if (msg.type === 'connected') {
            workerReady = true;
            clearTimeout(fallbackTimer);
            self._onConnectedPayload(msg.data || {});
            return;
          }
          if (msg.type === 'file-changed') {
            self._onDiskFileChanged(msg.data || {});
            return;
          }
          if (msg.type === 'mcp-activity') {
            var act = msg.data || {};
            self._pulsePill(act.tool || 'mcp', act.mcpSessions, act.browserClients);
            return;
          }
          if (msg.type === 'roster-update') {
            var r = msg.data || {};
            self._updatePill(self.connected ? 'connected' : 'reconnecting', r.mcpSessions, r.browserClients);
            return;
          }
          if (msg.type === 'command') {
            self._handleCommand(msg.data || {});
            return;
          }
          if (msg.type === 'status' && msg.status === 'reconnecting') {
            self.connected = false;
            self._updatePill('reconnecting', 0, self._lastBrowserClients);
          }
        };

        worker.onerror = function () {
          if (!workerReady) {
            clearTimeout(fallbackTimer);
            self._workerPort = null;
            self._connectDirectSse();
          }
        };

        port.start();
        port.postMessage({
          type: 'hello',
          preferredClientId: this.clientId,
          tabNonce: this.tabNonce
        });

        clearInterval(this._workerPingTimer);
        this._workerPingTimer = setInterval(function () {
          if (self._workerPort) {
            try { self._workerPort.postMessage({ type: 'ping' }); } catch (_) {}
          }
        }, 7000);

        window.addEventListener('beforeunload', function () {
          try { if (self._workerPort) self._workerPort.postMessage({ type: 'bye' }); } catch (_) {}
        });
        return;
      } catch (_) {
        this._workerPort = null;
      }
    }
    this._connectDirectSse();
  };

  SpineLiveBridge.prototype._connectDirectSse = function () {
    var self = this;
    if (this._es) {
      try { this._es.close(); } catch (_) {}
      this._es = null;
    }

    var url = '/api/bridge/events?clientId=' + encodeURIComponent(this.clientId) + '&tabNonce=' + encodeURIComponent(this.tabNonce);
    var es = new EventSource(url);
    this._es = es;

    es.addEventListener('connected', function (e) {
      try {
        var info = JSON.parse(e.data || '{}');
        self._onConnectedPayload(info);
      } catch (_) {
        self._onConnectedPayload({});
      }
    });

    es.addEventListener('file-changed', function (e) {
      try {
        var data = JSON.parse(e.data || '{}');
        self._onDiskFileChanged(data);
      } catch (_) {}
    });

    es.addEventListener('mcp-activity', function (e) {
      try {
        var data = JSON.parse(e.data || '{}');
        self._pulsePill(data.tool || 'mcp', data.mcpSessions, data.browserClients);
      } catch (_) {}
    });

    es.addEventListener('roster-update', function (e) {
      try {
        var data = JSON.parse(e.data || '{}');
        self._updatePill(self.connected ? 'connected' : 'reconnecting', data.mcpSessions, data.browserClients);
      } catch (_) {}
    });

    es.addEventListener('command', function (e) {
      var cmd;
      try {
        cmd = JSON.parse(e.data || '{}');
      } catch (_) {
        return;
      }
      self._handleCommand(cmd);
    });

    es.onerror = function () {
      self.connected = false;
      self._updatePill('reconnecting', 0, self._lastBrowserClients);
    };

    window.addEventListener('beforeunload', function () {
      if (navigator.sendBeacon) {
        try {
          var blob = new Blob([JSON.stringify({ clientId: self.clientId })], { type: 'application/json' });
          navigator.sendBeacon('/api/bridge/disconnect', blob);
        } catch (_) {}
      }
    });
  };

  SpineLiveBridge.prototype._fetchMcpInfo = function () {
    var self = this;
    var req = (this._hostBridge && typeof this._hostBridge.getMcpInfo === 'function')
      ? this._hostBridge.getMcpInfo()
      : fetch('/api/mcp/info').then(function (r) { return r.ok ? r.json() : null; });
    return Promise.resolve(req)
      .then(function (data) {
        if (!data) return null;
        self.mcpInfo = data;
        if (data.identity) self.identity = data.identity;
        var pill = $('btnMcpStatus');
        if (pill) pill.classList.remove('hidden');
        self._updatePill(
          self.connected ? 'connected' : 'reconnecting',
          (data.status && typeof data.status.mcpSessions === 'number') ? data.status.mcpSessions : self._lastMcpSessions,
          (data.status && typeof data.status.browserClients === 'number') ? data.status.browserClients : self._lastBrowserClients
        );
        return data;
      })
      .catch(function () { return null; });
  };

  SpineLiveBridge.prototype._bindUi = function () {
    var self = this;

    var btnPill = $('btnMcpStatus');
    if (btnPill) {
      btnPill.addEventListener('click', function () {
        self.openMcpModal();
      });
    }

    var modal = $('mcpModal');
    if (modal) {
      modal.addEventListener('click', function (e) {
        if (e.target === modal) self.closeMcpModal();
      });
    }
    var btnClose = $('btnCloseMcpModal');
    if (btnClose) btnClose.addEventListener('click', function () { self.closeMcpModal(); });

    var chkAuto = $('chkMcpAutoReload');
    if (chkAuto) {
      chkAuto.checked = this.autoReload;
      chkAuto.addEventListener('change', function (e) {
        self.autoReload = !!e.target.checked;
      });
    }

    var chkAutoDual = $('chkMcpAutoDual');
    if (chkAutoDual) {
      chkAutoDual.checked = this.autoDualOnConflict;
      chkAutoDual.addEventListener('change', function (e) {
        self.autoDualOnConflict = !!e.target.checked;
        var st = self.app.state;
        if (st && st.dualViewer) st.dualViewer.autoDualOnDiskChange = self.autoDualOnConflict;
      });
    }

    var btnMcpOpenDual = $('btnMcpOpenDual');
    if (btnMcpOpenDual) {
      btnMcpOpenDual.addEventListener('click', function () {
        self.closeMcpModal();
        if (self.app.openDualMode) self.app.openDualMode({ forceReloadDisk: true });
      });
    }

    var btnReloadNow = $('btnMcpReloadNow');
    if (btnReloadNow) {
      btnReloadNow.addEventListener('click', function () {
        self._triggerHotReload({ clearOverrides: false, reason: 'manual' });
      });
    }

    var btnCopyScopedHttp = $('btnCopyMcpScopedHttp');
    if (btnCopyScopedHttp) {
      btnCopyScopedHttp.addEventListener('click', function () {
        var url = $('mcpScopedHttpUrl') ? $('mcpScopedHttpUrl').textContent : '';
        copyText(url, btnCopyScopedHttp);
      });
    }
    var btnCopyHttp = $('btnCopyMcpHttp');
    if (btnCopyHttp) {
      btnCopyHttp.addEventListener('click', function () {
        var url = $('mcpHttpUrl') ? $('mcpHttpUrl').textContent : '';
        copyText(url, btnCopyHttp);
      });
    }
    var btnCopySse = $('btnCopyMcpSse');
    if (btnCopySse) {
      btnCopySse.addEventListener('click', function () {
        var url = $('mcpSseUrl') ? $('mcpSseUrl').textContent : '';
        copyText(url, btnCopySse);
      });
    }
    var btnCopyCfg = $('btnCopyMcpConfig');
    if (btnCopyCfg) {
      btnCopyCfg.addEventListener('click', function () {
        var txt = $('mcpConfigPre') ? $('mcpConfigPre').textContent : '';
        copyText(txt, btnCopyCfg);
      });
    }

    // External disk conflict banner buttons
    var btnDiskDual = $('btnDiskConflictDual');
    if (btnDiskDual) {
      btnDiskDual.addEventListener('click', function () {
        var pending = self._pendingExternalChange;
        self._hideDiskConflictBanner();
        if (self.app.openDualMode) {
          self.app.openDualMode({
            externalUpdate: true,
            changedFile: pending && pending.relPath,
            forceReloadDisk: true
          });
        }
      });
    }
    var btnDiskReload = $('btnDiskConflictReload');
    if (btnDiskReload) {
      btnDiskReload.addEventListener('click', function () {
        self._hideDiskConflictBanner();
        self._triggerHotReload({ clearOverrides: true, reason: 'user-accepted-disk' });
      });
    }
    var btnDiskKeep = $('btnDiskConflictKeep');
    if (btnDiskKeep) {
      btnDiskKeep.addEventListener('click', function () {
        self._hideDiskConflictBanner();
      });
    }
  };

  SpineLiveBridge.prototype._updatePill = function (status, mcpSessions, browserClients) {
    if (typeof mcpSessions === 'number') this._lastMcpSessions = mcpSessions;
    if (typeof browserClients === 'number' && browserClients >= 0) this._lastBrowserClients = browserClients;
    var sessions = this._lastMcpSessions;
    var clients = this._lastBrowserClients;

    var pill = $('btnMcpStatus');
    var dot = $('mcpStatusDot');
    var label = $('mcpStatusText');
    if (!pill) return;
    pill.classList.remove('hidden');

    if (this._hostBridge && typeof this._hostBridge.formatPillStatus === 'function') {
      var custom = this._hostBridge.formatPillStatus({
        connected: status === 'connected',
        mcpSessions: sessions,
        browserClients: clients,
        identity: this.identity,
        hostStatus: this._hostStatus
      });
      if (custom) {
        if (dot) dot.className = 'mcp-dot ' + (custom.dotClass || 'live');
        if (label) label.textContent = custom.label || 'MCP';
        if (custom.title) pill.title = custom.title;
        return;
      }
    }

    if (dot) {
      dot.className = 'mcp-dot ' + (status === 'connected' ? 'live' : 'warn');
    }
    if (label) {
      if (status !== 'connected') {
        label.textContent = 'Sync…';
      } else {
        var winTag = (typeof this.windowIndex === 'number' && clients > 1) ? (' · W#' + this.windowIndex) : '';
        label.textContent = (sessions > 0 ? ('Live · MCP (' + sessions + ')') : 'Live · MCP') + winTag;
      }
    }
    if (this.identity && this.identity.projectId) {
      pill.title = 'Project: ' + this.identity.projectId + (typeof this.windowIndex === 'number' ? (' · Window #' + this.windowIndex) : '');
    }
  };

  SpineLiveBridge.prototype._pulsePill = function (toolName, mcpSessions, browserClients) {
    var pill = $('btnMcpStatus');
    if (!pill) return;
    if (typeof mcpSessions === 'number' || typeof browserClients === 'number') {
      this._updatePill(this.connected ? 'connected' : 'reconnecting', mcpSessions, browserClients);
    }
    pill.classList.add('mcp-pulse');
    clearTimeout(this._pulseTimer);
    this._pulseTimer = setTimeout(function () {
      pill.classList.remove('mcp-pulse');
    }, 850);
  };

  SpineLiveBridge.prototype.showLiveToast = function (text) {
    var toast = $('liveSyncToast');
    if (!toast) return;
    toast.textContent = text;
    toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(function () {
      toast.classList.add('hidden');
    }, 2400);
  };

  SpineLiveBridge.prototype._showDiskConflictBanner = function (relPath, pendingCount) {
    var banner = $('diskConflictBanner');
    var txt = $('diskConflictText');
    if (!banner || !txt) return;
    var shortName = String(relPath || 'file').split('/').pop();
    txt.textContent = 'Disk updated (' + shortName + ') while you have ' + pendingCount + ' unsaved edit(s).';
    banner.classList.remove('hidden');
  };

  SpineLiveBridge.prototype._hideDiskConflictBanner = function () {
    var banner = $('diskConflictBanner');
    if (banner) banner.classList.add('hidden');
    this._pendingExternalChange = null;
  };

  SpineLiveBridge.prototype.openMcpModal = function () {
    var modal = $('mcpModal');
    if (!modal) return;
    var self = this;
    var infoPromise = (this._hostBridge && typeof this._hostBridge.getMcpInfo === 'function')
      ? Promise.resolve(this._hostBridge.getMcpInfo())
      : fetch('/api/mcp/info').then(function (r) { return r.ok ? r.json() : self.mcpInfo; });

    infoPromise
      .then(function (info) {
        if (!info) return;
        self.mcpInfo = info;
        if (info.identity) self.identity = info.identity;
        var eps = info.endpoints || {};
        if ($('mcpScopedHttpUrl')) $('mcpScopedHttpUrl').textContent = eps.mcpScopedHttp || eps.mcpStreamableHttp || '— (Inactive)';
        if ($('mcpHttpUrl')) $('mcpHttpUrl').textContent = eps.mcpStreamableHttp || '— (Inactive)';
        if ($('mcpSseUrl')) $('mcpSseUrl').textContent = eps.mcpLegacySse || '— (Inactive)';
        if ($('mcpCodeModeUrl')) $('mcpCodeModeUrl').textContent = eps.codeModeHttp || '— (Inactive)';
        if ($('mcpConfigPre')) {
          var snippet = info.clientConfigSnippets && info.clientConfigSnippets.antigravityOrCursor;
          $('mcpConfigPre').textContent = snippet
            ? JSON.stringify(snippet, null, 2)
            : '// Standalone HTTP MCP server is currently inactive.\n// Connect via pts-cc-mcp Hub or activate Standalone MCP.';
        }
        if ($('mcpProjectIdentity')) {
          var id = info.identity || self.identity;
          $('mcpProjectIdentity').textContent = id
            ? (id.projectId + ' [' + id.hostMode + '] · ' + id.workspaceRoot)
            : '—';
        }
        if ($('mcpThisWindow')) {
          $('mcpThisWindow').textContent = (typeof self.windowIndex === 'number' ? ('#' + self.windowIndex + ' · ') : '') + self.clientId;
        }
        if ($('mcpOtherInstancesSection') && $('mcpOtherInstancesList')) {
          var others = Array.isArray(info.otherInstances) ? info.otherInstances : [];
          if (others.length > 0) {
            $('mcpOtherInstancesSection').classList.remove('hidden');
            var ow = $('mcpOtherInstancesList');
            ow.innerHTML = '';
            for (var oi = 0; oi < others.length; oi++) {
              var inst = others[oi];
              var oRow = document.createElement('div');
              oRow.className = 'mcp-window-row';
              oRow.innerHTML = '<div class="mcp-win-left"><span class="mcp-win-id">' + inst.projectId + '</span><span class="mcp-win-path">' + (inst.scopedMcpUrl || inst.mcpUrl || '') + '</span></div><div class="mcp-win-right"><span>' + (inst.hostMode || '') + '</span></div>';
              ow.appendChild(oRow);
            }
          } else {
            $('mcpOtherInstancesSection').classList.add('hidden');
          }
        }
        if ($('mcpWatchedList')) {
          var watched = (info.status && info.status.watchedFiles) || [];
          $('mcpWatchedList').textContent = watched.length > 0
            ? watched.join(', ')
            : 'None (open a Workspace Spine to enable live disk hot-reload)';
        }
        if ($('mcpWindowsList')) {
          var wins = (info.status && info.status.windows) || [];
          var wrap = $('mcpWindowsList');
          wrap.innerHTML = '';
          if (wins.length === 0) {
            wrap.innerHTML = '<div class="muted">No connected viewer windows</div>';
          } else {
            for (var wi = 0; wi < wins.length; wi++) {
              var w = wins[wi];
              var row = document.createElement('div');
              var isSelf = w.clientId === self.clientId;
              row.className = 'mcp-window-row' + (isSelf ? ' is-self' : '');
              var left = document.createElement('div');
              left.className = 'mcp-win-left';
              var idSpan = document.createElement('span');
              idSpan.className = 'mcp-win-id';
              idSpan.textContent = '#' + w.windowIndex;
              var pathSpan = document.createElement('span');
              pathSpan.className = 'mcp-win-path';
              pathSpan.textContent = (w.skeletonPath || w.skeletonName || 'empty') + (w.animation ? (' [' + w.animation + ']') : '');
              pathSpan.title = w.clientId;
              left.appendChild(idSpan);
              left.appendChild(pathSpan);

              var right = document.createElement('div');
              right.className = 'mcp-win-right';
              if (w.pendingChangesCount > 0) {
                var ed = document.createElement('span');
                ed.className = 'mcp-win-edits';
                ed.textContent = w.pendingChangesCount + ' edit' + (w.pendingChangesCount === 1 ? '' : 's');
                right.appendChild(ed);
              }
              if (w.dualMode) {
                var dm = document.createElement('span');
                dm.textContent = 'DUAL';
                right.appendChild(dm);
              }
              if (isSelf) {
                var sf = document.createElement('span');
                sf.className = 'mcp-win-self-tag';
                sf.textContent = 'THIS';
                right.appendChild(sf);
              } else if (w.focused) {
                var fc = document.createElement('span');
                fc.textContent = 'ACTIVE';
                right.appendChild(fc);
              }
              row.appendChild(left);
              row.appendChild(right);
              wrap.appendChild(row);
            }
          }
        }
        if ($('mcpToolsSummary')) {
          $('mcpToolsSummary').textContent = (info.tools || []).map(function (t) { return t.name; }).join(' · ');
        }
        if ($('chkMcpAutoReload')) $('chkMcpAutoReload').checked = self.autoReload;
        if ($('chkMcpAutoDual')) $('chkMcpAutoDual').checked = self.autoDualOnConflict;
        if (self._hostBridge && typeof self._hostBridge.onRenderMcpModal === 'function') {
          self._hostBridge.onRenderMcpModal(info);
        }
      })
      .catch(function () {});
    modal.classList.remove('hidden');
  };

  SpineLiveBridge.prototype.closeMcpModal = function () {
    var modal = $('mcpModal');
    if (modal) modal.classList.add('hidden');
  };

  // =========================================================================
  // State Push & Disk Hot-Reload
  // =========================================================================

  SpineLiveBridge.prototype.notifyChangesUpdated = function () {
    this.changeSeq++;
    this.scheduleStatePush();
  };

  SpineLiveBridge.prototype.scheduleStatePush = function () {
    if (!this.connected) return;
    var self = this;
    clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(function () {
      self.pushStateNow();
    }, 120);
  };

  SpineLiveBridge.prototype._collectWatchedFiles = function () {
    var st = this.app.state;
    var b = st && st.activeBundle;
    if (!b || !b._workspaceItem) return [];
    var item = b._workspaceItem;
    var out = [];
    if (item.relPath) out.push(item.relPath);
    if (item.atlasRelPath) out.push(item.atlasRelPath);
    if (Array.isArray(item.textures)) {
      for (var i = 0; i < item.textures.length; i++) {
        if (item.textures[i] && item.textures[i].relPath) {
          out.push(item.textures[i].relPath);
        }
      }
    }
    return out;
  };

  SpineLiveBridge.prototype.buildSessionSnapshot = function () {
    var st = this.app.state;
    var engine = st && st.engine;
    var bundle = st && st.activeBundle;
    var exporter = st && st.exporter;
    var sum = exporter ? exporter.getChangesSummary() : null;

    return {
      clientId: this.clientId,
      windowIndex: this.windowIndex,
      focused: this.focused,
      lastActiveAt: this.lastActiveAt,
      loaded: !!(bundle && engine && engine.skeleton),
      skeleton: bundle ? {
        id: bundle.id,
        name: bundle.name,
        skeletonName: bundle.skeletonName,
        relPath: bundle._workspaceItem ? bundle._workspaceItem.relPath : null,
        atlasName: bundle.atlasName,
        atlasRelPath: bundle._workspaceItem ? bundle._workspaceItem.atlasRelPath : null,
        folder: bundle.folder || null,
        skeletonType: bundle.skeletonType,
        rawVersion: bundle.rawVersion,
        runtimeVersion: engine ? engine.runtimeVersion : bundle.runtimeVersion,
        isWorkspaceAsset: !!bundle._workspaceItem
      } : null,
      playback: engine ? {
        animation: engine.currentAnimation || null,
        time: r4(engine.currentTime || 0),
        frame: Math.round((engine.currentTime || 0) * 30),
        duration: r4(engine.duration || 0),
        playing: !!engine.playing,
        loop: !!(engine.options && engine.options.loop),
        timeScale: engine.options ? engine.options.timeScale : 1
      } : null,
      skins: {
        active: engine ? (engine.selectedSkins || []).slice() : [],
        available: st ? (st.skins || []).slice() : []
      },
      animationsCount: st && st.animations ? st.animations.length : 0,
      modifiedAnimations: (engine && typeof engine.getModifiedAnimationNames === 'function')
        ? engine.getModifiedAnimationNames()
        : [],
      selectedNode: engine ? engine.selectedNode : null,
      viewMode: st ? st.viewMode : 'animation',
      dualMode: st && st.dualViewer ? st.dualViewer.getSnapshot() : null,
      transformTool: st ? st.transformTool : 'select',
      dopeSheetOpen: !!(st && st.dopeSheet && st.dopeSheet.isOpen),
      autoKey: !!(st && st.dopeSheet && st.dopeSheet.autoKey),
      camera: engine ? {
        viewScale: r4(engine.viewScale),
        panX: r4(engine.panX),
        panY: r4(engine.panY)
      } : null,
      debug: engine && engine.options ? {
        drawGrid: !!engine.options.drawGrid,
        drawBones: !!engine.options.drawBones,
        drawMeshTriangles: !!engine.options.drawMeshTriangles,
        drawBoundingBoxes: !!engine.options.drawBoundingBoxes,
        drawPaths: !!engine.options.drawPaths,
        drawClipping: !!engine.options.drawClipping
      } : null,
      pendingChangesCount: sum ? sum.totalChanges : 0,
      autoReload: this.autoReload,
      autoDualOnConflict: this.autoDualOnConflict
    };
  };

  SpineLiveBridge.prototype.pushStateNow = function () {
    if (!this.connected) return;
    var self = this;
    var st = this.app.state;
    var exporter = st && st.exporter;
    var body = {
      clientId: this.clientId,
      focused: this.focused,
      lastActiveAt: this.lastActiveAt,
      session: this.buildSessionSnapshot(),
      watchedFiles: this._collectWatchedFiles(),
      changesSummary: exporter ? exporter.getChangesSummary() : null,
      changeSeq: this.changeSeq
    };
    var req = (this._hostBridge && typeof this._hostBridge.pushState === 'function')
      ? Promise.resolve(this._hostBridge.pushState(body))
      : fetch('/api/bridge/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (r) { return r.ok ? r.json() : null; });
    req.then(function (res) {
      if (res && typeof res.browserClients === 'number') {
        self._updatePill('connected', res.mcpSessions || 0, res.browserClients);
      }
    }).catch(function () {});
  };

  SpineLiveBridge.prototype.saveToolToDisk = function () {
    var self = this;
    var st = this.app.state;
    var bundle = st && st.activeBundle;
    var exporter = st && st.exporter;
    if (!bundle || !bundle._workspaceItem || bundle.skeletonType !== 'json' || !exporter) {
      return Promise.reject(new Error('Direct disk save requires a Workspace Spine .json loaded from project.'));
    }
    var detailed = exporter.getDetailedChangesForAI({
      includePatchedJson: true,
      includeAnimationJson: false,
      patchMode: 'overrides',
      applyAnimEdits: true,
      syncOverridesToAnimations: true
    });
    if (!detailed || !detailed.patchedSkeletonJson) {
      return Promise.reject(new Error('Could not build patched skeleton JSON.'));
    }
    var payload = {
      clientId: this.clientId,
      targetPath: bundle._workspaceItem.relPath,
      patchedSkeletonJson: detailed.patchedSkeletonJson,
      backup: true
    };
    var saveReq = (this._hostBridge && typeof this._hostBridge.saveToDisk === 'function')
      ? Promise.resolve(this._hostBridge.saveToDisk(payload))
      : fetch('/api/bridge/save-to-disk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (r) {
        return r.json().then(function (data) {
          if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
          return data;
        });
      });

    return saveReq.then(function (data) {
      if (!data || !data.applied) {
        throw new Error((data && data.error) || 'Failed saving to disk');
      }
      self._hideDiskConflictBanner();
      return self._triggerHotReload({ clearOverrides: true, reason: 'ui-save-to-disk', changedFile: bundle._workspaceItem.relPath }).then(function () {
        self.showLiveToast('✓ Saved Tool edits → Disk (.bak created)');
        return data;
      });
    });
  };

  SpineLiveBridge.prototype._onDiskFileChanged = function (data) {
    var watched = this._collectWatchedFiles();
    if (!watched.length) return;
    var changedRel = String(data.relPath || '').replace(/\\/g, '/').toLowerCase();
    var relevant = watched.some(function (w) { return w.replace(/\\/g, '/').toLowerCase() === changedRel; });
    if (!relevant) return;

    var st = this.app.state;
    var sum = st && st.exporter ? st.exporter.getChangesSummary() : null;
    var pending = sum ? sum.totalChanges : 0;
    var shortFile = String(data.relPath || 'file').split('/').pop();

    var isSelfOriginSave = (data.source === 'mcp-apply' || data.source === 'ui-save-to-disk') &&
      (!data.originClientId || data.originClientId === this.clientId);
    if (isSelfOriginSave) {
      // If we just reloaded via saveToolToDisk() or mcp reloadFromDisk command within 1.5s, skip duplicate reload
      if (this._lastDirectReloadAt && (Date.now() - this._lastDirectReloadAt) < 1500) {
        return;
      }
      this._hideDiskConflictBanner();
      this._triggerHotReload({ clearOverrides: true, reason: data.source, changedFile: data.relPath });
      return;
    }

    // Always notify Dual Viewer so its Disk pane reflects the latest disk file
    if (st && st.dualViewer) {
      st.dualViewer.onDiskFileChanged(data);
    }

    // If Dual Mode is ALREADY active, keep Tool edits intact and let the Disk pane show the fresh file!
    if (st && st.dualViewer && st.dualViewer.active) {
      this._pendingExternalChange = data;
      this._hideDiskConflictBanner();
      this._pulsePill('disk-dual');
      this.showLiveToast('⚡ Disk updated (' + shortFile + ') — Dual Disk pane refreshed');
      this.scheduleStatePush();
      return;
    }

    // If user has edits in the Tool and an external AI/process modified disk -> auto-spawn Dual Mode!
    if (pending > 0) {
      this._pendingExternalChange = data;
      if (this.autoDualOnConflict && this.app.openDualMode) {
        this._hideDiskConflictBanner();
        this.app.openDualMode({
          externalUpdate: true,
          changedFile: data.relPath,
          forceReloadDisk: true
        });
        this._pulsePill('dual-spawn');
        this.showLiveToast('⚡ Disk updated (' + shortFile + ') — Dual Compare spawned');
        this.scheduleStatePush();
        return;
      }
      this._showDiskConflictBanner(data.relPath, pending);
      return;
    }

    if (!this.autoReload) {
      this._pendingExternalChange = data;
      this._showDiskConflictBanner(data.relPath, pending);
      return;
    }

    this._triggerHotReload({ clearOverrides: true, reason: 'disk-watch', changedFile: data.relPath });
  };

  SpineLiveBridge.prototype._triggerHotReload = function (opts) {
    var self = this;
    if (this._reloading) return Promise.resolve({ reloaded: false, busy: true });
    var st = this.app.state;
    if (!st || !st.activeBundle || !st.activeBundle._workspaceItem) {
      return Promise.resolve({ reloaded: false, reason: 'Not a workspace Spine bundle' });
    }
    this._reloading = true;
    this._lastDirectReloadAt = Date.now();
    return this.app.hotReloadActiveBundle(opts || {}).then(function (res) {
      self._reloading = false;
      var shortFile = opts && opts.changedFile ? String(opts.changedFile).split('/').pop() : st.activeBundle.skeletonName;
      self._pulsePill('reload');
      self.showLiveToast('↻ Live reloaded ' + shortFile + ' from disk');
      self.pushStateNow();
      return res;
    }).catch(function (err) {
      self._reloading = false;
      self.showLiveToast('⚠ Reload error: ' + (err && err.message ? err.message : String(err)));
      throw err;
    });
  };

  // =========================================================================
  // MCP Incoming Command Dispatcher
  // =========================================================================

  SpineLiveBridge.prototype._reply = function (requestId, ok, resultOrError) {
    var body = ok
      ? { requestId: requestId, ok: true, result: resultOrError }
      : { requestId: requestId, ok: false, error: String(resultOrError && resultOrError.message ? resultOrError.message : resultOrError) };
    return fetch('/api/bridge/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).catch(function () {});
  };

  SpineLiveBridge.prototype._dispatchCommandAsync = function (action, payload) {
    var self = this;
    return Promise.resolve().then(function () {
      if (action === 'getState') return self.buildSessionSnapshot();
      if (action === 'inspectSkeleton') return self._cmdInspectSkeleton(payload);
      if (action === 'inspectAnimation') return self._cmdInspectAnimation(payload);
      if (action === 'getUserChanges') return self._cmdGetUserChanges(payload);
      if (action === 'reloadFromDisk') return self._triggerHotReload(payload);
      if (action === 'controlViewer') return self._cmdControlViewer(payload);
      if (action === 'quickEdit') return self._cmdQuickEdit(payload);
      if (action === 'captureViewport') return self._cmdCaptureViewport(payload);
      throw new Error('Unsupported viewer command: ' + action);
    });
  };

  SpineLiveBridge.prototype._handleCommand = function (cmd) {
    var self = this;
    var reqId = cmd.requestId;
    var action = cmd.action;
    var payload = cmd.payload || {};

    this._dispatchCommandAsync(action, payload).then(function (result) {
      self._reply(reqId, true, result);
    }).catch(function (err) {
      self._reply(reqId, false, err);
    });
  };

  SpineLiveBridge.prototype._cmdInspectSkeleton = function (p) {
    var st = this.app.state;
    var engine = st.engine;
    var skel = engine && engine.skeleton;
    var data = engine && engine.skeletonData;
    var bundle = st.activeBundle;
    if (!skel || !data || !bundle) {
      throw new Error('No Spine skeleton currently loaded in the browser viewer.');
    }

    var sections = Array.isArray(p.sections) && p.sections.length > 0 ? p.sections : ['summary', 'animations', 'skins'];
    var filter = p.filter ? String(p.filter).toLowerCase() : '';
    var limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 200;
    var match = function (s) { return !filter || String(s || '').toLowerCase().indexOf(filter) !== -1; };

    var out = {
      source: 'live-browser',
      skeleton: {
        name: bundle.name,
        skeletonName: bundle.skeletonName,
        relPath: bundle._workspaceItem ? bundle._workspaceItem.relPath : null,
        rawVersion: bundle.rawVersion,
        runtimeVersion: engine.runtimeVersion,
        activeAnimation: engine.currentAnimation || null,
        currentTime: r4(engine.currentTime || 0),
        activeSkins: (engine.selectedSkins || []).slice()
      },
      counts: {
        bones: (skel.bones || []).length,
        slots: (skel.slots || []).length,
        skins: (data.skins || []).length,
        animations: (data.animations || []).length,
        events: (data.events || []).length,
        ik: (data.ikConstraints || []).length,
        transform: (data.transformConstraints || []).length,
        path: (data.pathConstraints || []).length,
        physics: (data.physicsConstraints || []).length
      }
    };

    var RAD_DEG = 180 / Math.PI;
    if (sections.indexOf('bones') !== -1 || sections.indexOf('livePose') !== -1) {
      var wantLive = !!p.includeLivePose || sections.indexOf('livePose') !== -1;
      var bonesOut = [];
      for (var bi = 0; bi < skel.bones.length && bonesOut.length < limit; bi++) {
        var b = skel.bones[bi];
        var bd = b.data;
        var parentName = b.parent && b.parent.data ? b.parent.data.name : null;
        if (!match(bd.name) && !match(parentName)) continue;
        var setup = engine.getBoneSetupPose(b) || bd;
        var item = {
          index: bi,
          name: bd.name,
          parent: parentName,
          length: r4(bd.length || 0),
          overridden: !!engine.boneOverrides[bi],
          setup: {
            x: r4(setup.x), y: r4(setup.y), rotation: r4(setup.rotation),
            scaleX: r4(setup.scaleX), scaleY: r4(setup.scaleY),
            shearX: r4(setup.shearX), shearY: r4(setup.shearY)
          }
        };
        if (wantLive) {
          var lp = engine.getBoneLocalPose(b) || b;
          var wp = engine.getBoneWorldPose(b) || b;
          item.liveLocal = {
            x: r4(lp.x), y: r4(lp.y), rotation: r4(lp.rotation),
            scaleX: r4(lp.scaleX), scaleY: r4(lp.scaleY),
            shearX: r4(lp.shearX), shearY: r4(lp.shearY)
          };
          item.liveWorld = {
            x: r4(wp.worldX), y: r4(wp.worldY),
            rotationX: r4(Math.atan2(wp.c, wp.a) * RAD_DEG),
            scaleX: r4(Math.sqrt(wp.a * wp.a + wp.c * wp.c)),
            scaleY: r4(Math.sqrt(wp.b * wp.b + wp.d * wp.d))
          };
        }
        bonesOut.push(item);
      }
      out.bones = bonesOut;
    }

    if (sections.indexOf('slots') !== -1) {
      var slotsOut = [];
      var drawOrderList = engine.getDrawOrderSlots();
      for (var si = 0; si < skel.slots.length && slotsOut.length < limit; si++) {
        var sl = skel.slots[si];
        var att = engine.getSlotAttachment(sl);
        var placeholder = engine.getSlotAttachmentPlaceholderName(sl, att);
        var bName = sl.bone && sl.bone.data ? sl.bone.data.name : null;
        if (!match(sl.data.name) && !match(bName) && !match(placeholder) && !match(att && att.name)) continue;
        var sp = engine.getSlotActivePose(sl);
        slotsOut.push({
          index: si,
          drawIndex: drawOrderList.indexOf(sl),
          name: sl.data.name,
          bone: bName,
          visible: engine.isSlotVisible(si),
          setupAttachment: sl.data.attachmentName || null,
          activeAttachmentKey: placeholder,
          activeAttachmentName: att ? att.name : null,
          color: sp && sp.color ? rgbaToHex8(sp.color) : 'ffffffff',
          overridden: !!(engine.slotOverrides[si] || engine.meshOverrides[si])
        });
      }
      out.slots = slotsOut;
    }

    if (sections.indexOf('drawOrder') !== -1) {
      var ord = engine.getDrawOrderIndices();
      out.drawOrder = ord.map(function (slotIdx, pos) {
        return { drawIndex: pos, slotIndex: slotIdx, name: skel.slots[slotIdx] ? skel.slots[slotIdx].data.name : '' };
      }).filter(function (row) { return match(row.name); }).slice(0, limit);
    }

    if (sections.indexOf('skins') !== -1) {
      out.skins = (data.skins || [])
        .map(function (sk) { return { name: sk.name, active: engine.selectedSkins.indexOf(sk.name) !== -1 }; })
        .filter(function (s) { return match(s.name); })
        .slice(0, limit);
    }

    if (sections.indexOf('animations') !== -1) {
      out.animations = (data.animations || [])
        .map(function (a) {
          return {
            name: a.name,
            duration: r4(a.duration || 0),
            frames30fps: Math.round((a.duration || 0) * 30),
            timelinesCount: a.timelines ? a.timelines.length : 0,
            active: engine.currentAnimation === a.name,
            modified: engine.isAnimationModified(a.name)
          };
        })
        .filter(function (a) { return match(a.name); })
        .slice(0, limit);
    }

    if (sections.indexOf('events') !== -1) {
      out.events = (data.events || []).map(function (ev) {
        return { name: ev.name, intValue: ev.intValue, floatValue: ev.floatValue, stringValue: ev.stringValue };
      });
    }

    if (sections.indexOf('constraints') !== -1) {
      out.constraints = {
        ik: (data.ikConstraints || []).map(function (c) { return { name: c.name, order: c.order }; }),
        transform: (data.transformConstraints || []).map(function (c) { return { name: c.name, order: c.order }; }),
        path: (data.pathConstraints || []).map(function (c) { return { name: c.name, order: c.order }; }),
        physics: (data.physicsConstraints || []).map(function (c) { return { name: c.name, order: c.order }; })
      };
    }

    return out;
  };

  SpineLiveBridge.prototype._cmdInspectAnimation = function (p) {
    var st = this.app.state;
    var engine = st.engine;
    if (!engine || !engine.skeleton) {
      throw new Error('No Spine skeleton currently loaded in the browser viewer.');
    }
    var animName = p.animation || engine.currentAnimation;
    if (!animName) throw new Error('No animation specified and none active.');
    var extracted = engine.extractAnimationTracks(animName);
    var filter = p.filter ? String(p.filter).toLowerCase() : '';
    var includeKeys = p.includeKeys !== false;

    var tracks = extracted.tracks.filter(function (tr) {
      if (!filter) return true;
      return (tr.ownerName || '').toLowerCase().indexOf(filter) !== -1 ||
        (tr.propType || '').toLowerCase().indexOf(filter) !== -1 ||
        (tr.label || '').toLowerCase().indexOf(filter) !== -1;
    }).map(function (tr) {
      var item = {
        id: tr.id,
        category: tr.category,
        ownerName: tr.ownerName,
        ownerIndex: tr.ownerIndex,
        propType: tr.propType,
        keyCount: tr.keys.length
      };
      if (includeKeys) {
        item.keys = tr.keys.map(function (k) {
          return {
            time: k.time,
            frame: Math.round(k.time * 30),
            values: k.values,
            curveType: k.curveType,
            bezier: k.curveType === 'bezier' ? k.bezier : undefined
          };
        });
      }
      return item;
    });

    return {
      source: 'live-browser',
      animation: extracted.animName,
      duration: r4(extracted.duration),
      modified: engine.isAnimationModified(animName),
      trackCount: tracks.length,
      tracks: tracks
    };
  };

  SpineLiveBridge.prototype._cmdGetUserChanges = function (p) {
    var st = this.app.state;
    if (!st || !st.exporter || !st.engine || !st.engine.skeleton) {
      return { loaded: false, totalChanges: 0, changes: { bones: [], slots: [], hiddenSlots: [], meshes: [], drawOrder: null, animations: [] } };
    }
    return st.exporter.getDetailedChangesForAI(p || {});
  };

  SpineLiveBridge.prototype._cmdControlViewer = function (p) {
    var self = this;
    var st = this.app.state;
    var engine = st.engine;
    var chain = Promise.resolve();

    if (p._workspaceItem) {
      chain = chain.then(function () {
        return self.app.loadWorkspaceItem(p._workspaceItem);
      });
    } else if (p.reload) {
      chain = chain.then(function () {
        return self._triggerHotReload({ clearOverrides: false, reason: 'mcp-reload' });
      });
    }

    return chain.then(function () {
      if (p.viewMode) self.app.setViewMode(p.viewMode);
      if (p.dualOptions && typeof p.dualOptions === 'object' && st.dualViewer) {
        if (p.dualOptions.layout) st.dualViewer.setLayout(p.dualOptions.layout);
        if (typeof p.dualOptions.swapped === 'boolean') st.dualViewer.setSwapped(p.dualOptions.swapped);
        if (typeof p.dualOptions.syncCamera === 'boolean') st.dualViewer.setSyncCamera(p.dualOptions.syncCamera);
        if (typeof p.dualOptions.syncPlayback === 'boolean') st.dualViewer.setSyncPlayback(p.dualOptions.syncPlayback);
        if (p.dualOptions.reloadDisk) st.dualViewer.reloadDiskFromSource({ manual: true });
      }
      if (p.transformTool) self.app.setTransformTool(p.transformTool);
      if (typeof p.openDopeSheet === 'boolean' && st.dopeSheet) {
        st.dopeSheet.toggle(p.openDopeSheet);
      }

      if (engine && engine.skeleton) {
        if (Array.isArray(p.skins) && p.skins.length > 0) {
          var validSkins = p.skins.filter(function (s) { return st.skins.indexOf(s) !== -1; });
          if (validSkins.length > 0) {
            st.selectedSkins = validSkins.slice();
            engine.setSkins(validSkins);
            self.app.refreshSkinsUi();
          }
        }
        if (typeof p.loop === 'boolean') {
          engine.setOption('loop', p.loop);
          var btnLoop = $('btnLoopToggle');
          if (btnLoop) btnLoop.classList.toggle('active', p.loop);
        }
        if (typeof p.timeScale === 'number') {
          self.app.setSpeed(p.timeScale);
        }
        if (p.animation) {
          engine.playAnimation(p.animation, false);
          self.app.refreshAnimationsUi();
          if (st.dopeSheet) st.dopeSheet.onAnimationChanged();
        }
        if (typeof p.frame === 'number') {
          engine.setPlaying(false);
          engine.seek(Math.max(0, p.frame / 30));
          self.app.updatePlayIcon(false);
        } else if (typeof p.time === 'number') {
          engine.setPlaying(false);
          engine.seek(Math.max(0, p.time));
          self.app.updatePlayIcon(false);
        }
        if (typeof p.playing === 'boolean') {
          engine.setPlaying(p.playing);
          self.app.updatePlayIcon(p.playing);
        }
        if (p.debug && typeof p.debug === 'object') {
          var dbgMap = {
            drawGrid: 'chkGrid',
            drawBones: 'chkBones',
            drawMeshTriangles: 'chkMesh',
            drawBoundingBoxes: 'chkBounds',
            drawPaths: 'chkPaths',
            drawClipping: 'chkClipping'
          };
          for (var dk in dbgMap) {
            if (typeof p.debug[dk] === 'boolean') {
              engine.setOption(dk, p.debug[dk]);
              if (st.dualViewer) st.dualViewer.onToolOptionChanged(dk, p.debug[dk]);
              var cb = $(dbgMap[dk]);
              if (cb) cb.checked = p.debug[dk];
            }
          }
        }
        if (p.selectNode && st.inspector) {
          if (p.selectNode.type === 'bone' && p.selectNode.name) {
            st.inspector.selectBoneByName(p.selectNode.name, { openProperties: true, scrollIntoView: true });
          } else if (p.selectNode.type === 'slot' && p.selectNode.name) {
            st.inspector.selectSlotByName(p.selectNode.name, { openProperties: true, scrollIntoView: true });
          } else if (p.selectNode === null) {
            st.inspector.selectNode(null, { openProperties: false });
          }
        }
        if (p.camera && typeof p.camera === 'object') {
          if (p.camera.reset) engine.resetCamera();
          if (p.camera.focusSelected && engine.selectedNode) engine.focusOnNode(engine.selectedNode);
          if (typeof p.camera.viewScale === 'number') engine.setViewScale(p.camera.viewScale);
          if (typeof p.camera.panX === 'number') engine.panX = p.camera.panX;
          if (typeof p.camera.panY === 'number') engine.panY = p.camera.panY;
        }
      }

      self.pushStateNow();
      return self.buildSessionSnapshot();
    });
  };

  SpineLiveBridge.prototype._cmdQuickEdit = function (p) {
    var st = this.app.state;
    var engine = st.engine;
    var skel = engine && engine.skeleton;
    if (!skel) throw new Error('No Spine skeleton loaded in browser viewer.');

    var report = { bonesEdited: 0, slotsEdited: 0, drawOrderEdited: false, keyframesEdited: 0 };

    if (p.resetAll) {
      engine.resetAllOverrides();
      engine.resetSlotVisibility();
    }

    // 1. Bones
    if (Array.isArray(p.bones)) {
      for (var i = 0; i < p.bones.length; i++) {
        var bSpec = p.bones[i];
        var bIdx = -1;
        for (var bi = 0; bi < skel.bones.length; bi++) {
          if (skel.bones[bi].data.name === bSpec.name) { bIdx = bi; break; }
        }
        if (bIdx < 0) continue;
        var mode = bSpec.mode || 'setup';
        if (mode === 'reset') {
          engine.resetBoneOverride(bIdx);
          report.bonesEdited++;
          continue;
        }
        var props = ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'shearX', 'shearY'];
        var curSetup = engine.getBoneSetupPose(skel.bones[bIdx]);
        for (var pi = 0; pi < props.length; pi++) {
          var prop = props[pi];
          if (typeof bSpec[prop] !== 'number') continue;
          if (mode === 'live') {
            engine.setBoneOverride(bIdx, prop, bSpec[prop]);
          } else if (mode === 'delta') {
            var nextVal = (prop === 'scaleX' || prop === 'scaleY')
              ? (curSetup[prop] * bSpec[prop])
              : (curSetup[prop] + bSpec[prop]);
            engine.setBoneSetupOverride(bIdx, prop, r4(nextVal));
          } else {
            engine.setBoneSetupOverride(bIdx, prop, bSpec[prop]);
          }
        }
        report.bonesEdited++;
      }
    }

    // 2. Slots
    if (Array.isArray(p.slots)) {
      for (var s = 0; s < p.slots.length; s++) {
        var sSpec = p.slots[s];
        var sIdx = -1;
        for (var si = 0; si < skel.slots.length; si++) {
          if (skel.slots[si].data.name === sSpec.name) { sIdx = si; break; }
        }
        if (sIdx < 0) continue;
        if (sSpec.reset) {
          engine.resetSlotOverride(sIdx);
          engine.setSlotHidden(sIdx, false);
          report.slotsEdited++;
          continue;
        }
        var patch = {};
        if (Object.prototype.hasOwnProperty.call(sSpec, 'attachment')) {
          patch.attachmentName = sSpec.attachment || null;
        }
        if (typeof sSpec.color === 'string') {
          patch.color = hexToRgba01(sSpec.color);
        }
        if (Object.keys(patch).length > 0) {
          engine.setSlotOverride(sIdx, patch);
        }
        if (typeof sSpec.hidden === 'boolean') {
          engine.setSlotHidden(sIdx, sSpec.hidden);
        }
        report.slotsEdited++;
      }
    }

    // 3. Draw Order
    if (p.drawOrder && typeof p.drawOrder === 'object') {
      if (p.drawOrder.reset) {
        engine.resetDrawOrderOverride();
        report.drawOrderEdited = true;
      } else if (Array.isArray(p.drawOrder.order)) {
        var ordIndices = [];
        for (var oi = 0; oi < p.drawOrder.order.length; oi++) {
          var targetName = p.drawOrder.order[oi];
          for (var si2 = 0; si2 < skel.slots.length; si2++) {
            if (skel.slots[si2].data.name === targetName) { ordIndices.push(si2); break; }
          }
        }
        if (ordIndices.length === skel.slots.length) {
          engine.setDrawOrderOverride(ordIndices);
          report.drawOrderEdited = true;
        }
      } else if (Array.isArray(p.drawOrder.moves)) {
        for (var mi = 0; mi < p.drawOrder.moves.length; mi++) {
          var mv = p.drawOrder.moves[mi];
          var mvIdx = -1;
          for (var si3 = 0; si3 < skel.slots.length; si3++) {
            if (skel.slots[si3].data.name === mv.slot) { mvIdx = si3; break; }
          }
          if (mvIdx >= 0) {
            var moved = engine.computeMovedDrawOrder(mvIdx, mv.toIndex);
            if (moved && moved.changed) {
              engine.setDrawOrderOverride(moved.order);
              report.drawOrderEdited = true;
            }
          }
        }
      }
    }

    // 4. Keyframes (Dope Sheet timeline mutations)
    if (Array.isArray(p.keyframes)) {
      for (var k = 0; k < p.keyframes.length; k++) {
        var kf = p.keyframes[k];
        var animName = kf.animation || engine.currentAnimation;
        if (!animName) continue;
        var category = kf.bone ? 'bone' : (kf.slot ? 'slot' : 'global');
        var ownerIndex = -1;
        if (category === 'bone') {
          for (var bk = 0; bk < skel.bones.length; bk++) {
            if (skel.bones[bk].data.name === kf.bone) { ownerIndex = bk; break; }
          }
          if (ownerIndex < 0) continue;
        } else if (category === 'slot') {
          for (var sk = 0; sk < skel.slots.length; sk++) {
            if (skel.slots[sk].data.name === kf.slot) { ownerIndex = sk; break; }
          }
          if (ownerIndex < 0) continue;
        }

        var propType = kf.property;
        if (propType === 'color' && engine.isV4Runtime()) propType = 'rgba';
        if (propType === 'rgba' && !engine.isV4Runtime()) propType = 'color';

        var extracted = engine.extractAnimationTracks(animName);
        var expectedId = category === 'global'
          ? ('global:' + propType)
          : (category + ':' + ownerIndex + ':' + propType);
        var tr = null;
        for (var ti = 0; ti < extracted.tracks.length; ti++) {
          if (extracted.tracks[ti].id === expectedId) { tr = extracted.tracks[ti]; break; }
        }
        if (!tr) tr = engine.createTrackDescriptor(category, ownerIndex, propType);

        var tVal = Math.max(0, r4(kf.time || 0));
        var keys = (tr.keys || []).map(function (orig) {
          return {
            frameIndex: orig.frameIndex,
            time: orig.time,
            values: Object.assign({}, orig.values),
            curveType: orig.curveType,
            bezier: orig.bezier ? orig.bezier.slice() : [0.25, 0.25, 0.75, 0.75],
            rawCurve: orig.rawCurve
          };
        });

        var matchIdx = -1;
        for (var ki = 0; ki < keys.length; ki++) {
          if (Math.abs(keys[ki].time - tVal) <= 0.0005) { matchIdx = ki; break; }
        }

        if (kf.delete) {
          if (matchIdx >= 0) keys.splice(matchIdx, 1);
        } else {
          var vals = Object.assign({}, kf.values || {});
          if (typeof vals.color === 'string' && (propType === 'color' || propType === 'rgba')) {
            var cObj = hexToRgba01(vals.color);
            vals = { r: r4(cObj.r), g: r4(cObj.g), b: r4(cObj.b), a: r4(cObj.a) };
          }
          var entry = {
            frameIndex: matchIdx >= 0 ? matchIdx : keys.length,
            time: tVal,
            values: vals,
            curveType: kf.curveType || (matchIdx >= 0 ? keys[matchIdx].curveType : (tr.hasCurves ? 'linear' : 'stepped')),
            bezier: Array.isArray(kf.bezier) && kf.bezier.length >= 4
              ? kf.bezier.slice(0, 4)
              : (matchIdx >= 0 && keys[matchIdx].bezier ? keys[matchIdx].bezier.slice() : [0.25, 0.25, 0.75, 0.75]),
            rawCurve: null,
            valueDirty: true,
            curveDirty: !!kf.curveType || !!kf.bezier
          };
          if (matchIdx >= 0) keys[matchIdx] = entry;
          else keys.push(entry);
        }

        engine.applyTrackMutations(animName, [{ trackId: tr.id, track: tr, keys: keys }]);
        report.keyframesEdited++;
      }
    }

    if (st.inspector) {
      st.inspector.renderTree();
      st.inspector.renderProperties();
    }
    if (st.dopeSheet) st.dopeSheet.refreshFromEngine(false);
    if (st.exporter) st.exporter.updateTopbarBadge();
    this.notifyChangesUpdated();

    return {
      report: report,
      totalChanges: st.exporter ? st.exporter.getChangesSummary().totalChanges : 0
    };
  };

  SpineLiveBridge.prototype._cmdCaptureViewport = function (p) {
    var st = this.app.state;
    var engine = st.engine;
    if (!engine || !engine.skeleton) {
      throw new Error('No Spine skeleton loaded in browser viewer.');
    }

    var target = p.target || 'auto'; // 'auto' | 'tool' | 'disk' | 'dual'
    var wantDual = target === 'dual' || (target === 'auto' && st.viewMode === 'dual');
    var desiredViewMode = (target === 'dual' || target === 'disk')
      ? 'dual'
      : (st.viewMode === 'dual' ? 'dual' : 'animation');

    var preApply = Promise.resolve();
    if (p.animation || typeof p.time === 'number' || typeof p.frame === 'number' || p.skins || p.debug ||
        (desiredViewMode !== st.viewMode)) {
      preApply = this._cmdControlViewer({
        animation: p.animation,
        time: p.time,
        frame: p.frame,
        skins: p.skins,
        debug: p.debug,
        viewMode: desiredViewMode
      });
    }

    return preApply.then(function () {
      // If capturing disk or dual and disk pane isn't loaded yet, load it first
      var ensureDisk = Promise.resolve();
      if ((wantDual || target === 'disk') && st.dualViewer && (!st.dualViewer.diskEngine || !st.dualViewer.diskEngine.skeleton)) {
        ensureDisk = st.dualViewer.reloadDiskFromSource({ manual: false });
      }
      return ensureDisk;
    }).then(function () {
      return new Promise(function (resolve) {
        requestAnimationFrame(function () {
          var dataUrl;
          var capTarget = wantDual ? 'dual' : (target === 'disk' ? 'disk' : 'tool');
          if ((capTarget === 'dual' || capTarget === 'disk') && st.dualViewer) {
            dataUrl = st.dualViewer.captureCompositePngDataUrl(capTarget);
          } else {
            dataUrl = engine.capturePngDataUrl();
          }
          var base64 = dataUrl.split(',')[1] || '';
          resolve({
            clientId: st.liveBridge ? st.liveBridge.clientId : null,
            target: capTarget,
            width: engine.canvas ? engine.canvas.width : 0,
            height: engine.canvas ? engine.canvas.height : 0,
            animation: engine.currentAnimation || null,
            time: r4(engine.currentTime || 0),
            skins: (engine.selectedSkins || []).slice(),
            base64Png: base64
          });
        });
      });
    });
  };

  function copyText(str, btn) {
    if (!str || !navigator.clipboard || !navigator.clipboard.writeText) return;
    var orig = btn ? btn.textContent : '';
    navigator.clipboard.writeText(str).then(function () {
      if (btn) {
        btn.textContent = 'Copied!';
        setTimeout(function () { btn.textContent = orig; }, 1100);
      }
    }).catch(function () {});
  }

  global.SpineLiveBridge = SpineLiveBridge;
})(window);

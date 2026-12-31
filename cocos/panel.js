/**
 * Cocos Creator 2.4.x Dockable Panel for `pts-spine-preview`.
 *
 * Hosts the full Spine Previewer UI (`index.html`) inside a full-bleed same-origin `<iframe>`,
 * bridging workspace scanning, local file reading (as Blob URLs -> zero CORS / zero HTTP server),
 * live file watching, disk saving, Asset panel drag-and-drop, and MCP/Hub controls over Electron IPC.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');
const scanner = require('./workspace-scanner');

const PKG_NAME = 'pts-spine-preview';
const DEFAULT_STANDALONE_PORT = 4177;

function getPackageRoot() {
  try {
    if (typeof Editor !== 'undefined' && typeof Editor.url === 'function') {
      const resolved = Editor.url(`packages://${PKG_NAME}`);
      if (resolved && fs.existsSync(resolved)) return resolved;
    }
  } catch (_) {}
  return path.resolve(__dirname, '..');
}

function getProjectRoot() {
  try {
    if (typeof Editor !== 'undefined') {
      if (Editor.Project && Editor.Project.path) return String(Editor.Project.path);
      if (Editor.projectInfo && Editor.projectInfo.path) return String(Editor.projectInfo.path);
    }
  } catch (_) {}
  return path.resolve(getPackageRoot(), '..', '..');
}

function toFileUrl(absPath) {
  let norm = path.resolve(absPath).replace(/\\/g, '/');
  if (!norm.startsWith('/')) norm = '/' + norm;
  return 'file://' + encodeURI(norm).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function sendMainAsync(action, payload) {
  return new Promise((resolve, reject) => {
    try {
      const cb = (err, res) => {
        if (err) reject(err instanceof Error ? err : new Error(String(err.message || err)));
        else resolve(res);
      };
      if (payload !== undefined) {
        Editor.Ipc.sendToMain(`${PKG_NAME}:${action}`, payload, cb);
      } else {
        Editor.Ipc.sendToMain(`${PKG_NAME}:${action}`, cb);
      }
    } catch (err) {
      reject(err);
    }
  });
}

function setEditorFocusGuard(focused) {
  try {
    if (typeof Editor !== 'undefined' && Editor.UI && Editor.UI.FocusMgr) {
      Editor.UI.FocusMgr.disabled = !!focused;
    }
  } catch (_) {}
  try {
    Editor.Ipc.sendToMain(`${PKG_NAME}:panel-keyboard-focus`, !!focused);
  } catch (_) {}
}

Editor.Panel.extend({
  style: `
    :host {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 0;
      overflow: hidden;
      background: #14171f;
    }
    .spine-panel-wrap {
      position: relative;
      flex: 1 1 auto;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    #spineFrame {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
      background: #14171f;
    }
    .cocos-drop-veil {
      position: absolute;
      inset: 0;
      display: none;
      align-items: center;
      justify-content: center;
      background: rgba(15, 20, 32, 0.78);
      border: 2px dashed #5e8eff;
      color: #e8eefc;
      font: 600 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      pointer-events: none;
      z-index: 9999;
    }
    .cocos-drop-veil.visible {
      display: flex;
    }
  `,

  template: `
    <div id="wrap" class="spine-panel-wrap">
      <iframe id="spineFrame" allow="clipboard-read; clipboard-write"></iframe>
      <div id="dropVeil" class="cocos-drop-veil">Drop Cocos Spine Asset to Open in pTS Spine Preview</div>
    </div>
  `,

  $: {
    wrap: '#wrap',
    frame: '#spineFrame',
    dropVeil: '#dropVeil'
  },

  ready() {
    const pkgRoot = getPackageRoot();
    const projectRoot = getProjectRoot();
    const frame = this.$frame || (this.$ && this.$.frame) || this.shadowRoot.querySelector('#spineFrame');
    const wrap = this.$wrap || (this.$ && this.$.wrap) || this.shadowRoot.querySelector('#wrap');
    const dropVeil = this.$dropVeil || (this.$ && this.$.dropVeil) || this.shadowRoot.querySelector('#dropVeil');

    this._clientId = null;
    this._onEventCb = null;
    this._onCommandCb = null;
    this._onOpenItemCb = null;
    this._onWorkspaceChangedCb = null;
    this._latestHostStatus = null;
    this._ipcListeners = [];

    const registerIpc = (channel, handler) => {
      ipcRenderer.on(channel, handler);
      this._ipcListeners.push({ channel, handler });
    };

    registerIpc(`${PKG_NAME}:panel-command`, (_ev, cmd) => {
      if (!cmd) return;
      if (cmd.clientId && this._clientId && cmd.clientId !== this._clientId) return;
      if (typeof this._onCommandCb !== 'function') {
        Editor.Ipc.sendToMain(`${PKG_NAME}:panel-reply`, {
          requestId: cmd.requestId,
          ok: false,
          error: 'Spine Preview UI is still initializing.'
        });
        return;
      }
      Promise.resolve()
        .then(() => this._onCommandCb(cmd.action, cmd.payload || {}))
        .then((result) => {
          Editor.Ipc.sendToMain(`${PKG_NAME}:panel-reply`, {
            requestId: cmd.requestId,
            ok: true,
            result
          });
        })
        .catch((err) => {
          Editor.Ipc.sendToMain(`${PKG_NAME}:panel-reply`, {
            requestId: cmd.requestId,
            ok: false,
            error: String(err && err.message ? err.message : err)
          });
        });
    });

    registerIpc(`${PKG_NAME}:panel-event`, (_ev, msg) => {
      if (!msg) return;
      if (msg.eventName === 'host-status' && msg.data) {
        this._latestHostStatus = msg.data;
        this._syncModalHostControls(msg.data);
      }
      if (typeof this._onEventCb === 'function') {
        this._onEventCb(msg.eventName, msg.data);
      }
    });

    registerIpc(`${PKG_NAME}:open-spine-item`, (_ev, item) => {
      if (item && typeof this._onOpenItemCb === 'function') {
        this._onOpenItemCb(item);
      }
    });

    registerIpc(`${PKG_NAME}:workspace-changed`, (_ev, info) => {
      if (typeof this._onWorkspaceChangedCb === 'function') {
        this._onWorkspaceChangedCb(info);
      }
    });

    registerIpc(`${PKG_NAME}:forwarded-shortcut`, (_ev, sc) => {
      if (!frame || !frame.contentWindow || !sc) return;
      try {
        const win = frame.contentWindow;
        const ev = new win.KeyboardEvent('keydown', {
          key: sc.key,
          ctrlKey: !!sc.ctrl,
          metaKey: !!sc.meta,
          shiftKey: !!sc.shift,
          altKey: !!sc.alt,
          bubbles: true,
          cancelable: true
        });
        (win.document.activeElement || win.document.body || win).dispatchEvent(ev);
      } catch (_) {}
    });

    const self = this;

    // Build native host bridge exposed synchronously to iframe via cocos/host-bootstrap.js
    const hostBridge = {
      isCocos24x: true,
      packageName: PKG_NAME,
      projectRoot: projectRoot,

      connect(opts) {
        self._onEventCb = opts && opts.onEvent;
        self._onCommandCb = opts && opts.onCommand;
        const preferred = (opts && opts.clientId) || ('cocos-panel-' + Date.now().toString(36));
        return sendMainAsync('panel-connect', { clientId: preferred }).then((info) => {
          self._clientId = info && info.clientId ? info.clientId : preferred;
          if (info && info.hostStatus) {
            self._latestHostStatus = info.hostStatus;
          }
          return info;
        });
      },

      pushState(body) {
        return sendMainAsync('panel-state', body);
      },

      sendFocus(body) {
        return sendMainAsync('panel-focus', body);
      },

      saveToDisk(body) {
        return sendMainAsync('panel-save-to-disk', body);
      },

      listWorkspaceSpines() {
        return sendMainAsync('list-workspace-spines');
      },

      /**
       * Reads a workspace file directly from disk (no HTTP server required!).
       * mode: 'text' | 'arrayBuffer' | 'blob'
       */
      readWorkspaceFile(relPath, mode) {
        return new Promise((resolve, reject) => {
          let resolved;
          try {
            resolved = scanner.resolveSafeWorkspaceFile(projectRoot, relPath);
          } catch (err) {
            reject(err);
            return;
          }
          fs.readFile(resolved, (err, buf) => {
            if (err) {
              reject(err);
              return;
            }
            if (mode === 'text') {
              resolve(buf.toString('utf8'));
              return;
            }
            const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            if (mode === 'arrayBuffer') {
              resolve(ab);
              return;
            }
            const BlobCtor = (frame && frame.contentWindow && frame.contentWindow.Blob) || window.Blob;
            resolve(new BlobCtor([new Uint8Array(ab)], { type: scanner.getMimeType(resolved) }));
          });
        });
      },

      getMcpInfo() {
        return sendMainAsync('get-mcp-info').then((info) => {
          if (info && info.cocosHost) {
            self._latestHostStatus = info.cocosHost;
          }
          return info;
        });
      },

      getHostStatus() {
        return sendMainAsync('get-host-status').then((st) => {
          self._latestHostStatus = st;
          return st;
        });
      },

      setStandaloneMcp(opts) {
        return sendMainAsync('set-standalone-mcp', opts).then((st) => {
          self._latestHostStatus = st;
          self._syncModalHostControls(st);
          return st;
        });
      },

      setFollowSelection(enabled) {
        return sendMainAsync('set-follow-selection', !!enabled).then((st) => {
          self._latestHostStatus = st;
          return st;
        });
      },

      onOpenWorkspaceItem(cb) {
        self._onOpenItemCb = cb;
      },

      onWorkspaceChanged(cb) {
        self._onWorkspaceChangedCb = cb;
      },

      formatPillStatus(ctx) {
        const hs = (ctx && ctx.hostStatus) || self._latestHostStatus;
        if (!hs) {
          return { dotClass: ctx && ctx.connected ? 'live' : 'warn', label: 'Cocos · Sync…', title: 'pTS Spine Preview' };
        }
        const pid = (hs.identity && hs.identity.projectId) || '';
        const hubOn = !!(hs.ptsCcMcp && hs.ptsCcMcp.connected);
        const stOn = !!(hs.standalone && hs.standalone.active);
        const stPort = hs.standalone && hs.standalone.port;

        if (hubOn && stOn) {
          return {
            dotClass: 'live',
            label: `Hub + MCP :${stPort}`,
            title: `Connected via pts-cc-mcp Hub (${pid}) + Standalone MCP on :${stPort}`
          };
        }
        if (hubOn) {
          return {
            dotClass: 'live',
            label: pid ? `Hub · ${pid}` : 'Hub · MCP',
            title: `Routed via pts-cc-mcp Hub (${hs.ptsCcMcp.scopedUrl || hs.ptsCcMcp.baseUrl || ''}) — Standalone MCP OFF (saving resources)`
          };
        }
        if (stOn) {
          return {
            dotClass: 'live',
            label: `MCP :${stPort}`,
            title: `Standalone MCP active on :${stPort} (${pid})`
          };
        }
        return {
          dotClass: 'warn',
          label: 'MCP Off',
          title: 'Neither pts-cc-mcp Hub nor Standalone MCP is active. Click to configure.'
        };
      },

      onRenderMcpModal(info) {
        const hs = (info && info.cocosHost) || self._latestHostStatus;
        if (hs) self._syncModalHostControls(hs);
      }
    };

    this._syncModalHostControls = (hs) => {
      if (!hs || !frame || !frame.contentDocument) return;
      const doc = frame.contentDocument;
      const section = doc.getElementById('cocosHostSection');
      if (!section) return;
      section.classList.remove('hidden');

      const hubBadge = doc.getElementById('cocosPtsHubBadge');
      const hubDetail = doc.getElementById('cocosPtsHubDetail');
      const chkStandalone = doc.getElementById('chkCocosStandaloneMcp');
      const inpPort = doc.getElementById('inpCocosStandalonePort');
      const standaloneStatus = doc.getElementById('cocosStandaloneStatus');
      const chkFollow = doc.getElementById('chkCocosFollowSelection');

      if (hubBadge) {
        if (hs.ptsCcMcp && hs.ptsCcMcp.connected) {
          hubBadge.textContent = 'Connected via pts-cc-mcp Hub';
          hubBadge.className = 'cocos-badge cocos-badge-live';
        } else if (hs.ptsCcMcp && hs.ptsCcMcp.installed) {
          hubBadge.textContent = 'pts-cc-mcp Installed (Waiting / Fallback)';
          hubBadge.className = 'cocos-badge cocos-badge-warn';
        } else {
          hubBadge.textContent = 'pts-cc-mcp Not Installed';
          hubBadge.className = 'cocos-badge cocos-badge-muted';
        }
      }

      if (hubDetail) {
        if (hs.ptsCcMcp && hs.ptsCcMcp.connected) {
          const url = hs.ptsCcMcp.scopedUrl || hs.ptsCcMcp.baseUrl || '127.0.0.1:3122/mcp';
          const tools = (hs.ptsCcMcp.registeredTools || []).join(', ');
          hubDetail.textContent = `Hub: ${url} · Tools: ${tools} · Multi-editor routing handled by pts-cc-mcp`;
        } else if (hs.ptsCcMcp && hs.ptsCcMcp.error) {
          hubDetail.textContent = hs.ptsCcMcp.error;
        } else {
          hubDetail.textContent = 'Standalone MCP server auto-activates when pts-cc-mcp is absent.';
        }
      }

      if (chkStandalone) chkStandalone.checked = !!(hs.standalone && hs.standalone.active);
      if (inpPort && doc.activeElement !== inpPort) {
        inpPort.value = String((hs.standalone && hs.standalone.port) || DEFAULT_STANDALONE_PORT);
      }
      if (standaloneStatus) {
        if (hs.standalone && hs.standalone.active) {
          standaloneStatus.textContent = `Active at ${hs.standalone.scopedMcpUrl || hs.standalone.mcpUrl}`;
        } else if (hs.ptsCcMcp && hs.ptsCcMcp.connected) {
          standaloneStatus.textContent = 'Inactive (resource-saving mode — AI routes through pts-cc-mcp Hub). Toggle ON to host a separate MCP server.';
        } else {
          standaloneStatus.textContent = hs.standalone && hs.standalone.error
            ? ('Error: ' + hs.standalone.error)
            : 'Inactive';
        }
      }
      if (chkFollow) chkFollow.checked = !!(hs.settings && hs.settings.followEditorSelection);

      // Refresh endpoint URLs in modal when standalone toggles
      const epsScoped = doc.getElementById('mcpScopedHttpUrl');
      const epsHttp = doc.getElementById('mcpHttpUrl');
      const epsSse = doc.getElementById('mcpSseUrl');
      const epsCm = doc.getElementById('mcpCodeModeUrl');
      if (hs.standalone && hs.standalone.active) {
        if (epsScoped) epsScoped.textContent = hs.standalone.scopedMcpUrl || hs.standalone.mcpUrl;
        if (epsHttp) epsHttp.textContent = hs.standalone.mcpUrl;
        if (epsSse) epsSse.textContent = hs.standalone.sseUrl;
        if (epsCm) epsCm.textContent = hs.standalone.codeModeUrl;
      } else if (hs.ptsCcMcp && hs.ptsCcMcp.connected) {
        const hubUrl = hs.ptsCcMcp.scopedUrl || hs.ptsCcMcp.baseUrl || 'http://127.0.0.1:3122/mcp';
        if (epsScoped) epsScoped.textContent = hubUrl + ' (via pts-cc-mcp Hub)';
        if (epsHttp) epsHttp.textContent = (hs.ptsCcMcp.baseUrl || 'http://127.0.0.1:3122/mcp') + ' (via pts-cc-mcp Hub)';
        if (epsSse) epsSse.textContent = '— (Standalone OFF · Use pts-cc-mcp Hub)';
        if (epsCm) epsCm.textContent = (hs.ptsCcMcp.baseUrl ? hs.ptsCcMcp.baseUrl.replace(/\/mcp$/, '') : 'http://127.0.0.1:3122') + `/api/p/${encodeURIComponent(hs.identity.projectId)}/spine_preview/code_mode`;
      }
    };

    // Expose on panel window BEFORE setting iframe.src so host-bootstrap.js sees it synchronously!
    window.__PTS_SPINE_PANEL_BRIDGE__ = hostBridge;

    // Cocos Assets panel Drag-and-Drop helper
    const handleCocosAssetDragOver = (e) => {
      try {
        if (typeof Editor !== 'undefined' && Editor.UI && Editor.UI.DragDrop && Editor.UI.DragDrop.type(e.dataTransfer) === 'asset') {
          e.preventDefault();
          e.stopPropagation();
          Editor.UI.DragDrop.updateDropEffect(e.dataTransfer, 'copy');
          if (dropVeil) dropVeil.classList.add('visible');
        }
      } catch (_) {}
    };

    const handleCocosAssetDragLeave = () => {
      if (dropVeil) dropVeil.classList.remove('visible');
    };

    const handleCocosAssetDrop = (e) => {
      if (dropVeil) dropVeil.classList.remove('visible');
      try {
        if (typeof Editor !== 'undefined' && Editor.UI && Editor.UI.DragDrop && Editor.UI.DragDrop.type(e.dataTransfer) === 'asset') {
          e.preventDefault();
          e.stopPropagation();
          const items = Editor.UI.DragDrop.items(e.dataTransfer) || [];
          const uuids = items.map((it) => it && (it.id || it.uuid)).filter(Boolean);
          if (uuids.length > 0) {
            sendMainAsync('resolve-asset-uuids', uuids).then((bundle) => {
              if (bundle && typeof self._onOpenItemCb === 'function') {
                self._onOpenItemCb(bundle);
              }
            }).catch(() => {});
          }
        }
      } catch (_) {}
    };

    if (wrap) {
      wrap.addEventListener('dragover', handleCocosAssetDragOver, true);
      wrap.addEventListener('dragleave', handleCocosAssetDragLeave, true);
      wrap.addEventListener('drop', handleCocosAssetDrop, true);
    }

    frame.addEventListener('load', () => {
      try {
        const win = frame.contentWindow;
        const doc = frame.contentDocument;
        if (!win || !doc) return;
        win.addEventListener('focus', () => setEditorFocusGuard(true));
        win.addEventListener('blur', () => setEditorFocusGuard(false));
        doc.addEventListener('pointerdown', () => setEditorFocusGuard(true), true);
        doc.addEventListener('dragover', handleCocosAssetDragOver, true);
        doc.addEventListener('dragleave', handleCocosAssetDragLeave, true);
        doc.addEventListener('drop', handleCocosAssetDrop, true);

        // Wire Cocos Extension controls inside #mcpModal
        const chkStandalone = doc.getElementById('chkCocosStandaloneMcp');
        const btnApplyPort = doc.getElementById('btnCocosApplyStandalonePort');
        const inpPort = doc.getElementById('inpCocosStandalonePort');
        const btnAutoMode = doc.getElementById('btnCocosStandaloneAuto');
        const chkFollow = doc.getElementById('chkCocosFollowSelection');

        if (chkStandalone) {
          chkStandalone.addEventListener('change', (ev) => {
            const portVal = inpPort ? parseInt(inpPort.value, 10) : undefined;
            hostBridge.setStandaloneMcp({ enabled: !!ev.target.checked, port: portVal }).catch(() => {});
          });
        }
        if (btnApplyPort) {
          btnApplyPort.addEventListener('click', () => {
            const portVal = inpPort ? parseInt(inpPort.value, 10) : DEFAULT_STANDALONE_PORT;
            const enabled = chkStandalone ? !!chkStandalone.checked : true;
            hostBridge.setStandaloneMcp({ enabled, port: portVal }).catch(() => {});
          });
        }
        if (btnAutoMode) {
          btnAutoMode.addEventListener('click', () => {
            hostBridge.setStandaloneMcp({ standaloneMode: 'auto' }).catch(() => {});
          });
        }
        if (chkFollow) {
          chkFollow.addEventListener('change', (ev) => {
            hostBridge.setFollowSelection(!!ev.target.checked).catch(() => {});
          });
        }

        if (self._latestHostStatus) {
          self._syncModalHostControls(self._latestHostStatus);
        }
      } catch (_) {}
    });

    const indexPath = path.join(pkgRoot, 'index.html');
    frame.src = toFileUrl(indexPath) + '?host=cocos24x';
  },

  close() {
    setEditorFocusGuard(false);
    if (this._clientId) {
      try {
        Editor.Ipc.sendToMain(`${PKG_NAME}:panel-disconnect`, { clientId: this._clientId });
      } catch (_) {}
      this._clientId = null;
    }
    if (Array.isArray(this._ipcListeners)) {
      for (let i = 0; i < this._ipcListeners.length; i++) {
        const it = this._ipcListeners[i];
        try { ipcRenderer.removeListener(it.channel, it.handler); } catch (_) {}
      }
      this._ipcListeners = [];
    }
    if (window.__PTS_SPINE_PANEL_BRIDGE__) {
      delete window.__PTS_SPINE_PANEL_BRIDGE__;
    }
  }
});

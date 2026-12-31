# Spine Preview (Universal 3.x & 4.x Web Viewer)

Standalone web-based Spine animation previewer supporting **Spine 3.5, 3.6, 3.7, 3.8, 4.0, 4.1, 4.2, and 4.3** with automatic version detection from `.json` and binary `.skel` headers.

## Quick Start

### Option 1: Zero-Setup Direct Browser Open (Drag & Drop)
Double-click `tools/spine-preview/index.html` in any modern browser (Chrome, Edge, Firefox) and drag Spine files or an entire folder onto the window.

### Option 2: Local Server + Workspace Browser + Built-in AI MCP Server
Run from the project root (or double-click `tools/spine-preview/start.bat`):
```powershell
node tools/spine-preview/server.js
```
Hosting `server.js` alone serves everything with **zero external dependencies** and **no separate MCP process**:
- **Web UI**: `http://127.0.0.1:4177/` (Drag & Drop + Workspace Browser + Live Sync)
- **Standard MCP (Streamable HTTP)**: `http://127.0.0.1:4177/mcp`
- **Standard MCP (Legacy SSE)**: `http://127.0.0.1:4177/sse` (+ `/messages`)
- **Direct Code-Mode HTTP API**: `POST http://127.0.0.1:4177/api/code-mode`

#### Connecting an AI Agent (Antigravity / Cursor / Claude Code)
```json
{
  "mcpServers": {
    "spine-preview": {
      "serverUrl": "http://127.0.0.1:4177/mcp"
    }
  }
}
```
Click the green **`Live · MCP`** pill in the top bar anytime to inspect endpoints, toggle auto-reload, or copy client config snippets.

#### Built-in MCP Tools & Live AI ↔ User Workflow
1. **Live Tracking**: `list_workspace_spines`, `get_session_state` (also lists all open browser windows `#1, #2, ...`), `inspect_skeleton`, `inspect_animation`, `capture_viewport` (supports `target: "auto" | "tool" | "disk" | "dual"`).
2. **AI Edits Disk Files → Instant Live Preview or Dual Compare Mode (`4`)**: Edit `.json`, `.atlas`, or `.png` on disk with *any* tool (`spine-studio`, Python, scripts). If the browser has no unsaved edits, it hot-reloads in-place preserving animation, time, skins, and camera. If you have active edits in the tool, **Dual Screen Mode** spawns automatically side-by-side showing **Disk Version** vs **Editing (Tool)** with linked camera, linked frame playback, Split H/V, Swap, `Reload Disk`, `Use Disk`, and `Save Tool → Disk` (`.bak` backup).
3. **Multi-Window Routing (10+ Open Browser Windows)**: Every open tab/window gets a persistent `clientId` and short `#N` window tag (`W#1`, `W#2`, ...), tracks window focus, and reports its loaded `skeletonPath` + active/modified `animation`. Agents can inspect all windows via `get_session_state` or `get_user_changes({ allWindows: true })`, and target any specific window deterministically via `clientId`, `path`, and/or `animation` tie-breaker (`apply_user_changes` fails closed if multiple windows have edits and no selector is provided).
4. **User Edits Visually → AI Reads & Applies**: Modify bones, slots, hidden slots, draw order, meshes, or Dope Sheet keyframes in the browser, then let AI call `get_user_changes` (structured diff + serialized animation JSON + optional full patched JSON) and optionally `apply_user_changes` (atomic write + automatic `.bak` backup + browser reload).
5. **Quick Live Viewer Control & Edits**: `control_viewer` (load Spine, switch to `viewMode: "dual"` + `dualOptions`, switch anim/skin, scrub frame, toggle debug overlays) and `quick_edit` (live non-destructive bone/slot/drawOrder/keyframe tweaks).
6. **Code-Mode (`code_mode`)**: Execute sandboxed async JavaScript against the injected `spine` API (`spine.listSpines`, `spine.listWindows`, `spine.getState`, `spine.inspectSkeleton`, `spine.getUserChanges`, `spine.applyUserChanges`, `spine.control`, `spine.quickEdit`, `spine.captureViewport`, `spine.readJson`, `spine.writeJson`) to batch multi-step inspection or edits in a single round-trip.

## Features
- **Auto Version Detection**: Reads `"skeleton": { "spine": "..." }` in `.json` (with structural heuristic fallback) and binary headers in `.skel`, then dynamically loads the matching isolated WebGL runtime (`3.5`–`4.3`).
- **Manual Runtime Override**: Top-right `Runtime` selector allows switching between `Auto` and any bundled version (`3.5`–`4.3`) on the fly without reloading the page.
- **Node Tree & Live Property Inspector (Cocos / Spine Editor Style)**:
  - Resizable, collapsible left **Node Tree** (`T`) with **Hierarchy** (Bones → Slots → Constraints) and interactive **Draw Order** views, live search, expand/collapse all, and per-slot visibility / Alt+Click **Solo**.
  - **Interactive Draw Order Reordering (2 Ways)**:
    - Click any `#number` z-order badge in the **Draw Order** panel to enter a new order index and automatically re-sort all slots' z-order.
    - Drag any slot row up/down via pointer drag (with floating ghost preview, insertion guide, auto-scroll, `Ctrl+Z` undo, Auto-Key `DrawOrderTimeline`, `Reset Order`, and JSON export patching).
  - **Live Properties Panel** showing real-time **Position (X, Y)**, **Rotation**, **Scale (X, Y)**, **Shear (X, Y)**, animated Setup-Pose deltas (`Δ`), **World Transform & 2×2 Matrix**, inherit/transform mode, bone length, and clickable parent/children/slot links.
  - **Interactive Live Overrides**: Edit any Bone transform, Slot attachment / RGBA color, Draw Order, or Mesh vertices live to test poses, with 1-click per-node or global reset.
  - **Interactive Cocos-Style Transform Gizmos, Mesh Vertex Editor & Mouse Controls**:
    - **Middle Mouse Drag** grips/pans the camera across Animation, Atlas, and Contact Sheet views.
    - Floating viewport toolbar switches Left-Mouse edit modes: **Select (`Q`)**, **Position (`W`)**, **Rotate (`E`)**, **Scale (`S`)**, **Shear (`H`)**, and **Mesh (`V`)** with interactive X/Y/center WebGL gizmos, live drag readout, `Shift` snapping, and `Ctrl+Z` undo.
    - **Interactive Mesh Editor (`V`)**: Supports unweighted and weighted (skinned) `MeshAttachment` / `LinkedMesh` editing across Spine `3.5`–`4.3` — direct vertex dragging, `Shift`/`Ctrl+Click` and marquee box multi-selection, **Soft Brush** proportional falloff sculpting, exact single-vertex World X/Y editing, batch `Move Δ` / `Scale` / `Rotate` / `Smooth` / `Reset Sel`, 1-click **Convert Region → Editable Mesh** (`2×2`/`3×3`/`4×4`), **`Key Deform`** / Auto-Key into real Dope Sheet `DeformTimeline` tracks, and full JSON export patching.
- **Spine Dope Sheet Bottom Panel (`D`)**:
  - Toggleable, drag-resizable bottom dock mirroring the Spine Editor **Dope Sheet** (top bar icon, transport bar `Dope Sheet` pill with live key count badge, or shortcut `D`).
  - **Compact Bone + Direct Child Slots Focus Mode (Default ON)**: Clicking a bone in the Node Tree or Viewport while inspecting an animation compactly focuses the Dope Sheet on **that bone and its direct child slots only** (excluding child bones and unrelated nodes), with a scoped Summary row, nested `└` child slot hierarchy, 1-click `All` clear button, `Focus` toggle, and `Lock` pin.
  - **Track Hierarchy & Live Property Tracking**: Displays the top **Animation Summary** row, collapsible **Bone** (`Rotate`, `Translate`, `Scale`, `Shear`, `Inherit`), **Slot** (`Attachment`, `Color`/`RGBA`, `TwoColor`, `Deform`), **Draw Order**, **Events**, and **Constraint** tracks with real-time live value badges, red/amber Spine key dots (`◆`), search, category pills, `Focus` filter, and `Lock`.
  - **High-DPI Canvas Timeline & Direct Editing**: Scrub on the 30 FPS ruler, inspect hover tooltips, drag individual keys / group diamonds / Summary columns to retime, box-select (`Marquee`), **box-scale** multi-key spans via edge brackets, double-click track rows to insert keys, and copy/paste/delete (`Ctrl+C`/`Ctrl+V`/`Del`) with 60-step Undo/Redo (`Ctrl+Z`/`Ctrl+Y`) and per-animation `Reset`.
  - **Auto-Key, Quick Inspector & Retiming**: Enable red **Auto Key** so viewport gizmo drags & Properties edits automatically insert/update keyframes at the playhead; press `K` (`+ Key`) to stamp modified overrides into keyframes; use the inline Keyframe Inspector to edit Frame/Time, Angle/XY/Scale/Shear, Slot Attachment, RGBA Color, Event payloads, and Curves (`Linear`, `Stepped`, `Ease In-Out`, `Ease Out`, `Ease In`, `Overshoot`, custom Bezier); or use `+ Track` and `Retime` (`0.5×–2×`, target frame count, shift, reverse).
- **Atlas Image Preview & Spine Parts Baker**:
  - **Atlas View (`2`)**: Interactive multi-page atlas texture viewer with cursor zoom, drag pan, region bounding boxes, labels, rotation indicators, unused-region detection, hover tooltips, and clickable upright region detail card.
  - **Baked Parts (`3`) & Background Pre-Baking**: Automatically pre-bakes lightweight (`<=144px` WebP/PNG) part thumbnails in idle background slices (`<=5ms/tick`) after loading a skeleton so switching to `Baked Parts` is instant and crash-free even on 800-part atlases; un-rotates `90°`/`180°`/`270°` regions, supports `Trimmed` vs `Original` bounds, `Un-PMA`, and **Skeleton Slots** mode with **Mesh UV Cutout** & **Slot Tint**.
  - View as a progressive lazy-loaded **Parts Grid** (click-to-zoom full-res lightbox & on-demand PNG export) or an async-chunked **Baked Contact Sheet** (auto-clamped to GPU-safe limits + `Sheet PNG` export + async non-blocking **`All Parts (.zip)`** batch export).
- **Export Changes as `.zip` (`Ctrl+S` / Topbar `Export`)**:
  - Live pending-changes badge on the topbar `Export` button tracks modified bones, slots, hidden/soloed slots, and Dope Sheet animation edits.
  - Opens an Export dialog displaying exact before → after diffs (`BONE`, `SLOT`, `HIDE`, `ANIM`), with JSON patching modes (**Apply Overrides to Setup Pose** or **Bake Current Live Pose to Setup Pose**) plus version-accurate Spine `3.5–3.7` / `3.8` / `4.0–4.3` animation JSON serialization.
  - Packages a ready-to-use `.zip` containing the patched `<name>.json` (or original `.skel`), `.atlas` + original lossless texture pages, structured `changes.json` diff manifest, optional `preview.png` viewport snapshot, and optional `parts/*.png` baked sprites.
- **Flexible Drag & Drop & Playback**:
  - Drop `.json`/`.skel` + `.atlas`/`.atlas.txt`/`.txt` + single/multi-page textures, entire folders, or files one-by-one.
  - Play/Pause (`Space`), Frame Step (`←`/`→` @ 30fps), Timeline Scrubber, Loop, Speed Presets (`0.25×`–`2×`), Crossfade Mix, Multi-Skin Combiner (`Ctrl+Click`), Debug Overlays (`B`, `M`, Bounds, Paths, Clipping), Live Spine Events log, and PNG screenshot export.

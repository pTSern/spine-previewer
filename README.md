# pTS Spine Preview (`cc24x` — Cocos Creator 2.4.x Extension)

In-editor Spine 2D previewer, Dope Sheet editor, Dual Compare viewer, Atlas/Part Baker, and AI MCP / Code-Mode extension for **Cocos Creator 2.4.x** (`2.4.5+`), supporting **Spine 3.5 – 4.3** with automatic version detection and zero external npm dependencies.

> For the standalone browser tool (`server.js` + `start.bat`), see the `master` branch.

## Installation & Quick Start

1. Place this package inside your Cocos Creator 2.4.x project at `packages/pts-spine-preview/`.
2. Open or reload Cocos Creator 2.4.x.
3. Open the dockable panel from the top menu:
   **`Packages → pTS Spine Preview → Open Spine Preview`**
4. Preview Spine assets by:
   - Clicking any bundle in the **Workspace** tab (`assets/` & `temp/` scanned directly via local `fs`, no HTTP server required).
   - Dragging a Spine asset directly from Cocos Creator's **Assets** panel onto the Spine Preview panel.
   - Enabling **Follow Cocos Asset / Scene Node selection** inside the MCP modal to auto-preview clicked Spine assets or `sp.Skeleton` nodes.
   - Dragging external OS files/folders onto the viewport.

## Cross-Extension `pts-cc-mcp` Hub Integration & Standalone MCP

- **When `pts-cc-mcp` IS installed (default — resource-saving mode):**
  - `pts-spine-preview` automatically registers two consolidated tools into `pts-cc-mcp`'s shared multi-project 2x Hub (`http://127.0.0.1:3122/mcp/<projectId>`):
    - `spine_preview` (`open_panel`, `get_host_status`, `list_workspace_spines`, `get_session_state`, `inspect_skeleton`, `inspect_animation`, `get_user_changes`, `apply_user_changes`, `control_viewer`, `quick_edit`, `capture_viewport`)
    - `spine_preview_code_mode` (sandboxed async JS with injected `spine` API; also reachable at `POST http://127.0.0.1:3122/api/p/<projectId>/spine_preview/code_mode`)
  - Its own standalone HTTP MCP server stays **OFF** by default to save RAM, CPU, and ports.
  - To host a separate standalone MCP server alongside `pts-cc-mcp`, click the topbar status pill (`Hub · <projectId>`) and toggle **Activate Standalone MCP Server**, or use **`Packages → pTS Spine Preview → Toggle Standalone MCP Server`**.
- **When `pts-cc-mcp` is NOT installed:**
  - `pts-spine-preview` automatically activates its standalone HTTP MCP server (`http://127.0.0.1:4177/mcp/<projectId>`, auto-incrementing on port conflict) and registers in `~/.spine-preview/instances.json` so AI agents can identify and target the exact Cocos project across multiple open editors.

Settings persist in `<projectRoot>/settings/pts-spine-preview.json`.

## Features
- **Universal Multi-Version WebGL Renderer (`3.5` – `4.3`)** with automatic header detection and runtime override.
- **Node Tree, Draw Order & Live Property Inspector** with Cocos-style Transform Gizmos (`Q/W/E/S/H/V`) and interactive weighted/unweighted Mesh Vertex Editor.
- **Spine Dope Sheet (`D`)** with Focus Mode, Auto-Key, Curve Inspector, 60-step Undo/Redo, and version-accurate Spine JSON serialization.
- **Dual Compare Mode (`4`)** comparing Disk vs Editing Tool side-by-side with `Save Tool → Disk` (atomic write + `.bak` + automatic Cocos `Editor.assetdb.refresh`).
- **Atlas Viewer (`2`) & Baked Parts (`3`)** with background thumbnail pre-baking, Contact Sheet, and `.zip` export.

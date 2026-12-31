# OpenTV Reference Architecture & Ecosystem Parity

OpenTV synthesizes the strongest architectural patterns across open-source AI canvas, short-drama, motion-comic, and dual-mode gateway projects while introducing a clean local-first, Agent-native foundation.

---

## 1. Ecosystem Reference Matrix

| Reference | Category | Key Strengths Adopted in OpenTV | OpenTV Enhancements |
| --- | --- | --- | --- |
| **LibTV** | Infinite AI TV Studio | Dark cinema aesthetic, Row-1 project tabs + Row-2 canvas sub-bar, 5-tab Left Tool Rail (`节点列表`/`素材广场`/`资产库`/`添加节点`/`全部功能`), empty-canvas 4-card onboarding, floating Node Param Dock, Storyboard view, docked/floating Agent panel with `@` mentions | Fully open-source, local-folder backed, BYOK + OpenDesign dual-mode, 1/10-cost models, native MCP + local CLI agents |
| **OpenGame** | Local-First Agentic Studio | Dual-mode gateway (OpenDesign `vela` login + BYOK), `atlascloud` / `fal` / `wavespeed` / `openai-compatible` adapters, Electron sidecar + hiddenInset titlebar, Stdio + HTTP MCP + Client configs, local CLI agent discovery (`codex`, `agy`, `claude`) | Specialized for node-based video/drama DAG execution, FFmpeg timeline stitching, and Storyboard mode |
| **BeefTV** | AI Short Video & TV | End-to-end episode generation, viral short-drama templates, and cost transparency | Interactive infinite canvas + per-shot regeneration + `UsageAnalyticsSummary` (`积分与成本`) |
| **Nomi** | Character-Driven AI Video | Persistent character identity (`StoryEntity`), voice casting, and visual/style lock | Explicit `ConsistencyLock` injection into downstream `image`/`video` runs + `nano-banana-3/edit` & `Ref2V` |
| **open-ai-canvas** | Node-Based AI Canvas | Visual node wiring for Text -> Image -> Video prompt chaining and reusable templates | `WorkflowTemplate` library (`创作精选` One-Click Remix + `存为模板`), 7 node types, persistent local folders |
| **infinite-canvas** | Spatial Workspace UX | Pan/zoom spatial graph ergonomics, multi-step undo/redo, A/B branching | `@xyflow/react` v12 DAG runner, 50-step Undo/Redo (`Cmd/Ctrl+Z`), A/B parallel edge-preserving branching |
| **Toonflow-app** | Motion Comic (漫剧) Pipeline | Novel/script-to-entity extraction, comic panel decomposition, character consistency | Dedicated `extract-entities` API/MCP tool, `gpt-image-2.5-flare` / `nano-banana-3` presets, and local Agent orchestration |
| **waoowaoo** | AI Drama & Film Pipeline | Structured storyboard shots, multi-take versioning, multi-track timeline + subtitles | `NodeTake` (`v1 / v2`) switcher, Storyboard inline shot/voice editor, multi-track timeline + muxed `mov_text` SRT subtitles |
| **video-canvas** | Video Workflow Graph | Clip chaining, first/last frame, lip-sync, upscaling, and video extension | Extended AtlasCloud modes (`veed/lipsync`, `atlascloud/*-upscaler`, `happywan/video-extend`, `flux-3/first-last-frame`) + FFmpeg `stitchClips` |
| **Freefall** | Voice & Screen-Control Agent | Instant commands without model inference, one-command-per-line streaming parser, compact UI element table, read-only Guide mode and a safety gate for destructive actions | OpenSkydive voice control for the canvas, local pointer targeting with Dexter-1, offline Qwen2.5-VL vision and local streaming speech recognition |

---

## 2. LibTV UI Parity Checklist

1. **Global Chrome**:
   - Row 1 (`ProjectTabBar`): Home (resets to Home Dashboard), multi-project tabs with close button, `+` new project, theme toggle (`Dark` / `Light`).
   - Row 2 (`CanvasSubBar`): Inline-editable project title, multi-canvas tabs, Undo/Redo (`Cmd/Ctrl+Z`), `存为模板`, sync indicator, active job queue with Cancel (`×`), `1/10价模型` & cost display, `分享项目包`, `导出成片`.
2. **Home Dashboard**:
   - Left nav (`首页`, `项目`, `资产`, `插件扩展`, `学院`, `创作精选`, `创作者挑战赛`, `积分与成本`, `会员中心`, User Avatar).
   - Central Agent Creation Composer with model/agent picker and 4 quick-start pills.
   - `创作精选` live `WorkflowTemplate` cards with One-Click Remix (`一键复用`).
   - `积分与成本` (`UsageView`) real spend, Seedance 2.5 savings, and per-project/modality/model analytics.
3. **Left Rail & Drawers**:
   - `节点列表`, `素材广场` (`角色`, `风格`, `配色`, `构图`, `节奏`, `相机`), `资产库`, `添加节点`, `全部功能` (incl. `口型同步`, `视频续写`, and Saved Templates).
4. **Canvas, Node Dock & Storyboard**:
   - Empty state (`双击画布 ▷ 创建节点` + 4 cards).
   - `NodeFrame` (`v1 / v2` Take History switcher + A/B Branch Compare action) + `ScriptNode`/`DirectorNode` (`提取角色与场景`).
   - Floating `NodeParamDock` below selected node (`Esc` dismissible popovers, extended video modes, audio track kind & speaker voice).
   - Bottom-left bar with Select/Pan, `节点画布 ↔ 故事板` switcher, Auto-Layout, Fit View, Zoom `%`.
   - `StoryboardView` with Consistency Lock strip, Multi-Track Timeline Bar, SRT toggle, inline shot editing, and FFmpeg stitcher.
5. **Agent Panel**:
   - Docked Right Sidebar ↔ Draggable Floating Window, multi-session history, Agent/Model selectors, `@` mention autocomplete (`模型`, `节点`, `资源`), tool-call execution cards, and `自动` mode selector.

---

## 3. v2 8-Reference Parity & Scenario Coverage (`SC-01`..`SC-12`)

See [`docs/TEST_CASES.md`](TEST_CASES.md) for the exact `SC-01`..`SC-12` acceptance criteria automated in `tests/reference-scenarios.test.ts` (`npm run test:scenarios`) and `scripts/browser-e2e.mjs` (`npm run test:e2e`).

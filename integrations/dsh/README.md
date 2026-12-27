# OpenTV × DeepSeek Harness (DSH) Plugin (`opentv-dsh`)

将 **OpenTV**（AI 影视、短剧、漫剧、3D 镜头调度与广告视频工业化生产流水线）以原生 Cordis 插件的形式深度接入 **DeepSeek Harness (`@deepseek-ai/dsh`)**，在 DSH Web 工作台中获得真正的原生双屏 IDE 体验：

- **左侧一级导航入口 + 全屏创意工作台**（`sidebar.panellist` + `main`）：左侧导航栏直达 **OpenTV Studio** 首页，展示 `Local OpenTV Studio` 实时连接状态、本地项目列表、四大爆款模板（短剧 / 漫剧 / 3D Blocking Stage / Game+TV 买量广告）以及「一句话开拍短漫剧」Director Prompt 启动栏。
- **右侧原生分屏无限画布**（`sidebarRightTabs` + `sidebar.right.pane.tab`）：在任意 Agent 对话右侧打开原生 `opentv-studio` 分屏 Tab，由 DSH 宿主统一管理拖拽调宽、全屏与多 Tab 切换；内嵌 `?hostChrome=1&theme=...` 画布，自动通过 `MutationObserver` + `postMessage` 同步深浅色主题，并在就绪后派发 `opentv:studio-ready`。
- **对话顶栏一键分屏开关**（`conversation.session.header.actions`）：每条 DSH 会话顶部常驻 `🎬 OpenTV` 按钮，一键打开或切回右侧无限画布。
- **对话内嵌模板推荐 Action Card**（`actionCards`）：对话中自动弹出带画幅标签、预估成本标签（如 `$0.30 · Local H3 Free`）与节点流水线预览的模板卡片，点击「一键复刻并在右屏打开画布」直接呼出右侧分屏画布。
- **22+ `opentv_*` MCP 工具**（通过 `@deepseek-ai/dsh-mcp-client` stdio 桥接自动挂载为 `mcp__opentv__*`，支持建项、分镜拆解、3D 镜头调度、关键帧/视频/TTS 生成、FFmpeg 混音成片与模板复用）。
- **自动拉起与健康探测**：自动探测 `127.0.0.1:41730/api/health`，未启动时自动托管启动 OpenTV 服务端，并在 DSH 退出时优雅回收。

> **English Summary**: `opentv-dsh` is a native DeepSeek Harness (DSH) Cordis plugin integrating all 5 native DSH UI slots (`sidebar.panellist`, `main`, `sidebar.right.pane.tab` + `sidebarRightTabs`, `conversation.session.header.actions`, and `actionCards`), alongside 22+ stdio MCP tools (`mcp__opentv__*`) and loopback proxy routes for projects and templates.

---

## 1. 原生 DSH UI 集成一览 / Native DSH UI Integrations

| DSH Cordis Slot / Service | 标识 / Key | 体验说明 / Behavior |
| --- | --- | --- |
| `sidebar.panellist` | `id: "opentv"`, `order: -90` | 左侧一级导航栏 OpenTV 图标入口 |
| `main` | `key: "opentv"` | 全屏 **OpenTV Studio Creative Dashboard**（实时连接徽章、Director Prompt 一句话开拍、本地项目列表、四大爆款模板卡片） |
| `sidebarRightTabs` + `sidebar.right.pane.tab` | `id: "opentv.studio"`, `kind: "opentv-studio"` | 原生右侧分屏画布（读取 `useTabInfo()` 的 `projectId` / `templateId` / `page` / `clone` 参数，同步主题并支持刷新与独立标签页打开） |
| `conversation.session.header.actions` | `id: "opentv.studio.toggle"` | 对话顶栏 `🎬 OpenTV` 一键分屏按钮 |
| `actionCards` | `action: "opentv-template-recommendation"` | 对话内嵌模板推荐卡，点击「一键复刻并在右屏打开画布」直达右侧原生画布 |

---

## 2. 前置准备 / Prerequisites

1. 从源码运行 OpenTV 需要 **Node.js >= 22.19.0**
2. **DeepSeek Harness CLI (`dsh`)** 已安装并在 `PATH` 中可用（验证：`dsh --version`）
3. 在 OpenTV 仓库根目录完成依赖安装与前端构建：

```bash
npm ci && npm run build
```

---

## 3. 本地构建与打包 / Local Build & Pack

在仓库根目录执行（`build.ts` 可直接复用根 `node_modules` 中的 `esbuild`，无需私有源认证）：

```bash
# 仅构建 dist/plugin (lib/index.js + lib/client.js + style.css + package.json)
node --experimental-strip-types integrations/dsh/build.ts

# 或安装子包依赖并打包为可分发 .tgz（产出：integrations/dsh/dist/opentv-dsh-0.1.0.tgz）
npm ci --prefix integrations/dsh
npm run pack --prefix integrations/dsh
```

打包完成后会生成：

- `integrations/dsh/dist/plugin/` — 解包后的 Cordis 插件目录（供本地 `--patch` 开发调试）
- `integrations/dsh/dist/opentv-dsh-0.1.0.tgz` — 可安装到任意 DSH profile 的 npm tarball

---

## 4. 安装到 DSH / Install into DSH

使用 `dsh plugin` 将打包好的 tarball 安装到 `web` profile：

```bash
dsh plugin --profile web add /abs/path/to/opentv/integrations/dsh/dist/opentv-dsh-0.1.0.tgz
```

然后在你的 DSH profile `cordis.patch.yml`（或通过 `--patch` 传入的覆盖文件）中添加以下片段：

```yaml
- insert:
    # 若当前 DSH profile 已包含 action-cards，可省略以下两项避免重复挂载
    - id: action-cards
      name: '@deepseek-ai/dsh-action-cards'
    - id: client-ui-action-cards
      name: '@deepseek-ai/dsh-client-ui-action-cards'
    - id: opentv-workspace
      name: opentv-dsh
      config:
        root: /abs/path/to/opentv
        executable: /abs/path/to/node
        host: 127.0.0.1
        port: 41730
        studioOrigin: http://127.0.0.1:41730
```

省略 `projectsDir` 时，插件每次启动都会按 `OPENTV_PROJECTS_DIR`、`projects-location.json`、`~/OpenTVProjects` 的顺序选择项目目录。已有 YAML 中的 `projectsDir` 仍会固定目录，删除这一行即可跟随偏好设置。

内嵌 Studio 允许来自 `http://127.0.0.1` 或 `http://localhost` 的 DSH Web 工作台，端口默认为 `3085`。自定义端口时，请在启动 Studio 和 DSH 时设置相同的 `OPENTV_DSH_PORT`。

DSH 桌面版使用 `dsh-app://app`。如果插件复用单独启动的 Studio，而该进程没有设置 `OPENTV_HOST=dsh`，即使端口一致，桌面面板也会被浏览器的内容安全策略拦截。请设置 `OPENTV_HOST=dsh` 后重启该 Studio，或停止它并让插件启动 Studio。OpenTV 桌面应用（`OPENTV_DESKTOP_APP=1`）不允许该来源。

安装后访问 `http://127.0.0.1:3085/opentv-dsh/status` 即可检查 OpenTV 服务健康状态与已挂载的 `mcp__opentv__*` 工具数量。

---

## 5. 一键开发启动 / 1-Command Dev Launch

无需手动安装 tarball，一条命令完成插件编译、生成 `~/.opentv-dsh/opentv.patch.yml` 并启动 `dsh --profile web`：

```bash
node --experimental-strip-types integrations/dsh/start.ts
```

常用环境变量 / Environment Variables：

| 变量 / Variable | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `OPENTV_PORT` | `41730` | OpenTV 服务端监听端口（仅允许回环地址） |
| `OPENTV_DSH_PORT` | `3085` | DSH Web 工作台监听端口 |
| `OPENTV_PROJECTS_DIR` | 未设置 | 未指定 `projectsDir` 时覆盖本地项目目录偏好 |
| `OPENTV_DSH_HOME` | `~/.opentv-dsh` | 生成 `opentv.patch.yml` 的目录 |
| `OPENTV_DSH_PROFILE` | `headless` | OpenTV 调用 `dsh` headless 模式时使用的 profile 名称 |
| `OPENTV_DSH_PATCH` | *(empty)* | OpenTV 调用 `dsh` headless 模式时附加的 `--patch` 路径 |

---

## 6. OpenGame + OpenTV 双分屏联动工作流 / Dual-Tab Combo Workflow

你可以在同一个 DSH Web profile 中同时启用 **`opengame-dsh`** 与 **`opentv-dsh`**，并搭配 **`DeepSeek-V4.1-Flash-1214`** 实现「做游戏 + 做买量广告 / 宣发短剧」原生双分屏一体化生产：

1. 在 `cordis.patch.yml` 中并排挂载 `opengame-dsh` 与 `opentv-dsh`；
2. 左侧导航栏同时出现 **OpenGame** 与 **OpenTV** 一级应用入口；
3. 在同一条 DSH 会话中，右侧原生分屏栏可同时开启 **OpenGame** Tab（实时游玩与立绘/实机资产预览）和 **OpenTV** Tab（无限画布分镜与成片剪辑），无缝切换不丢画布状态；
4. 在对话中直接调用 `mcp__opentv__*`（如 `opentv_create_project`、`opentv_batch_build_workflow`、`opentv_run_workflow`、`opentv_stitch_video`）或点击 **Template Recommendation Card（「一键复刻并在右屏打开画布」）**，将 OpenGame 角色立绘与实机片段做成 9:16 买量广告或 16:9 游戏预告短剧并一键导出成片。

---

## 7. 诊断与代理接口 / Diagnostics & Proxy Endpoints

- `GET /opentv-dsh/status` — 返回 OpenTV 服务端 URL、`/api/health` 探测结果、是否托管进程及当前 `ctx.tools` 中注册的 `mcp__opentv__*` 工具清单与计数。
- `GET /opentv-dsh/config` — 返回经过回环校验的 `studioOrigin` 与前端各接口路径。
- `GET /opentv-dsh/projects` — 代理回环 OpenTV 服务端 `GET /api/projects`，免跨域向 `OpenTvDashboard` 提供实时本地项目列表。
- `GET /opentv-dsh/templates?q=...&limit=4` — 代理并按意图排序推荐模板列表（支持短剧 / 漫剧 / 3D Blocking Stage / Game+TV 买量广告）。

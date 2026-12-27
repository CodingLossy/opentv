import { BRAND } from '../../../../shared/brand.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { requireProjectsLocation } from '../../../../server/projects/location.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { embeddedOrigin, waitForHealth } from './studio-health.ts';
import { studioOrigin } from '../../config.ts';
import { DEFAULT_OPENTV_PORT } from '../../../../shared/ports.ts';

async function loadDshMcpClient(): Promise<{
  apply: (ctx: any, config: Record<string, unknown>) => Promise<unknown> | unknown;
}> {
  try {
    return (await import('@deepseek-ai/dsh-mcp-client')) as any;
  } catch {
    const candidates: string[] = [];
    if (process.env.OPENTV_DSH_MCP_CLIENT_PATH) {
      candidates.push(process.env.OPENTV_DSH_MCP_CLIENT_PATH);
    }
    const entryArg = process.argv[1];
    if (entryArg) {
      try {
        const realEntry = realpathSync(entryArg);
        const dshPkgRoot = path.resolve(path.dirname(realEntry), '..');
        candidates.push(
          path.join(dshPkgRoot, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib', 'index.js'),
        );
      } catch {
        // Ignore realpath failure.
      }
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) return (await import(pathToFileURL(candidate).href)) as any;
    }
    throw new Error(
      'Unable to resolve @deepseek-ai/dsh-mcp-client from DSH host runtime.',
    );
  }
}

async function loadDshToolsDefineTool(): Promise<((def: any) => any) | null> {
  try {
    const mod = (await import('@deepseek-ai/dsh-tools')) as { defineTool?: (def: any) => any };
    if (typeof mod?.defineTool === 'function') return mod.defineTool;
  } catch {
    const candidates: string[] = [];
    const entryArg = process.argv[1];
    if (entryArg) {
      try {
        const realEntry = realpathSync(entryArg);
        const dshPkgRoot = path.resolve(path.dirname(realEntry), '..');
        candidates.push(
          path.join(dshPkgRoot, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
        );
      } catch {
        // Ignore realpath failure.
      }
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        try {
          const mod = (await import(pathToFileURL(candidate).href)) as { defineTool?: (def: any) => any };
          if (typeof mod?.defineTool === 'function') return mod.defineTool;
        } catch {
          // Try next candidate
        }
      }
    }
  }
  return null;
}

export const name = 'opentv-dsh';
export const inject = ['webServer', 'tools'];
export const OPENTV_TEMPLATE_ACTION = 'opentv-template-recommendation';

export interface OpenTvPluginConfig {
  root: string;
  executable?: string;
  host?: string;
  port?: number;
  projectsDir?: string;
  studioOrigin?: string;
  toolCallTimeoutMs?: number;
  startupTimeoutMs?: number;
}

interface WebRouteLike {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

interface WebServerLike {
  register?: (route: WebRouteLike) => () => void;
  get?: (
    routePath: string,
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ) => (() => void) | void;
}

interface ToolEntryLike {
  name?: string;
  id?: string;
}

interface ToolsServiceLike {
  list?: () => Iterable<ToolEntryLike | string>;
  getAll?: () => Iterable<ToolEntryLike | string>;
  schemas?: () => Iterable<ToolEntryLike>;
  names?: () => Iterable<string>;
  register?: (definition: any) => (() => void) | void;
}

export interface TemplateRecommendation {
  id: string;
  name: string;
  description: string;
  category: string;
  aspectRatio: string;
  estimatedCost?: string;
  promptStarter?: string;
  tags: string[];
  nodeCount: number;
  pipeline: string[];
  cloneUrl: string;
}

export interface ProjectSummaryItem {
  id: string;
  name: string;
  description?: string;
  kind: string;
  aspectRatio: string;
  canvasCount: number;
  totalCostUsd: number;
  tags: string[];
  updatedAt: string;
  coverUrl?: string;
}

export interface ActionCardPayload {
  kind: 'opentv-template-recommendation';
  title: string;
  subtitle: string;
  studioOrigin: string;
  templates: TemplateRecommendation[];
}

interface ActionCardsServiceLike {
  register?: (provider: {
    id: string;
    kind: string;
    match?: (input: { text?: string; prompt?: string }) => boolean;
    resolve: (input?: { text?: string; prompt?: string; limit?: number }) => Promise<ActionCardPayload>;
  }) => (() => void) | void;
  registerProvider?: (
    id: string,
    provider: {
      kind: string;
      match?: (input: { text?: string; prompt?: string }) => boolean;
      resolve: (input?: { text?: string; prompt?: string; limit?: number }) => Promise<ActionCardPayload>;
    },
  ) => (() => void) | void;
}

export interface DshContextLike {
  webServer?: WebServerLike;
  tools?: ToolsServiceLike;
  actionCards?: ActionCardsServiceLike;
  on?: (event: string, listener: () => void | Promise<void>) => (() => void) | void;
  inject?: (
    deps: string[],
    callback: (ctx: DshContextLike) => void | (() => void),
  ) => (() => void) | void;
  logger?: (name: string) => {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
}

const FALLBACK_TEMPLATES: Omit<TemplateRecommendation, 'cloneUrl'>[] = [
  {
    id: 'tpl-short-drama-9x16',
    name: '9:16 都市悬疑短剧模板',
    description:
      '从一句话梗概自动拆解 3 幕分镜，串联 Nano Banana 3 关键帧、MiniMax H3 1/10 价视频、Gemini TTS 对白与竖屏成片。',
    category: 'short-drama',
    aspectRatio: '9:16',
    estimatedCost: '$0.30 · Local H3 Free',
    promptStarter:
      `使用 ${BRAND.displayName} 9:16 都市悬疑短剧模板：雨夜便利店里失忆外卖员收到一封来自明天自己的语音，拆解 3 幕高能反转分镜并在画布生成关键帧、视频与配音成片。`,
    tags: ['短剧', 'AI导演', '1/10成本'],
    nodeCount: 6,
    pipeline: ['剧情梗概', 'AI 导演台', '关键帧', 'H3 视频', 'TTS 配音', '竖屏成片'],
  },
  {
    id: 'tpl-motion-comic-16x9',
    name: '16:9 赛博漫剧 / 预告片模板',
    description:
      '适用于游戏宣发、漫剧 PV 与高燃预告：角色定妆图 → 批量关键帧 → 多镜头视频生成 → 混音字幕导出。',
    category: 'motion-comic',
    aspectRatio: '16:9',
    estimatedCost: '$0.35 · MiniMax H3',
    promptStarter:
      `使用 ${BRAND.displayName} 16:9 赛博漫剧模板：霓虹雨城中的机甲少女唤醒沉睡的地下都市，建立角色一致性锁定并批量生成 4 镜头预告片分镜与混音成片。`,
    tags: ['漫剧', '角色锁定', '横屏成片'],
    nodeCount: 6,
    pipeline: ['脚本拆解', '角色一致性', '分镜关键帧', '批量视频', '旁白配音', '成片剪辑'],
  },
  {
    id: 'tpl-3d-blocking-stage-16x9',
    name: '16:9 3D 镜头调度与分镜预演模板',
    description:
      '在 3D 场景中布置机位并设计运镜，先锁定空间透视和运镜轨迹，再图生视频直出电影级质感。',
    category: '3d-stage',
    aspectRatio: '16:9',
    estimatedCost: '$0.18 · 3D Stage + H3',
    promptStarter:
      `使用 ${BRAND.displayName} 3D Blocking Stage 模板：在雨夜天台搭建双人对峙 3D 机位调度（推轨+过肩反打），导出 3D 深度参考帧并生成电影感实拍视频。`,
    tags: ['3D Stage', '机位运镜', '电影预演'],
    nodeCount: 5,
    pipeline: ['3D 场景摆拍', '多机位渲染', '风格转绘', '图生视频', '成片剪辑'],
  },
  {
    id: 'tpl-game-ua-ad-9x16',
    name: '9:16 游戏买量广告快剪模板',
    description:
      'Game + TV 联动专属：接入 OpenGame 实机画面或角色立绘，3 秒黄金钩子 + 核心卖点分镜 + 竖屏口播广告导出。',
    category: 'commercial',
    aspectRatio: '9:16',
    estimatedCost: '$0.22 · Game+TV Combo',
    promptStarter:
      `使用 ${BRAND.displayName} Game+TV 9:16 买量广告模板：结合我刚做的 OpenGame 实机演示和主角立绘，制作 15 秒高转化竖屏买量广告（3 秒强钩子 + 卖点演示 + 口播 CTA）。`,
    tags: ['Game+TV', '买量广告', '竖屏'],
    nodeCount: 5,
    pipeline: ['卖点脚本', '实机/角色参考', '钩子分镜', '口播 TTS', '买量成片'],
  },
];

const TEMPLATE_INTENT_RE =
  /(?:短剧|漫剧|分镜|广告|预告片|视频模板|成片|opentv|storyboard|short\s*drama|motion\s*comic|trailer|commercial|video\s*workflow|ugc\s*ad)/i;

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown> | null> {
  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function registerExactRoute(
  webServer: WebServerLike | undefined,
  routePath: string,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): (() => void) | undefined {
  if (!webServer) return undefined;
  if (typeof webServer.register === 'function') {
    return webServer.register({ kind: 'exact', path: routePath, handler });
  }
  if (typeof webServer.get === 'function') {
    const disposer = webServer.get(routePath, handler);
    return typeof disposer === 'function' ? disposer : undefined;
  }
  return undefined;
}

function collectPassthroughEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      out[key] = value;
    }
  }
  return out;
}

async function probeHealth(
  projectsDir: string, origin: string,
  timeoutMs = 1500,
): Promise<{ ok: boolean; occupied?: boolean; status?: number; data?: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${origin}/api/health`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (res.headers.get('X-OpenTV-Auth') === 'required') return { ok: false, occupied: true };
    if (!res.ok) {
      return { ok: false, occupied: true, status: res.status };
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (data?.ok !== true || typeof data.projectsDir !== 'string' || !path.isAbsolute(data.projectsDir) ||
        path.relative(projectsDir, data.projectsDir)) return { ok: false, occupied: true };
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

function listRegisteredOpenTvTools(toolsService: ToolsServiceLike | undefined): string[] {
  if (!toolsService) return [];
  const names = new Set<string>();

  const collect = (iterable: Iterable<ToolEntryLike | string> | undefined) => {
    if (!iterable) return;
    for (const item of iterable) {
      const toolName =
        typeof item === 'string'
          ? item
          : typeof item?.name === 'string'
            ? item.name
            : typeof item?.id === 'string'
              ? item.id
              : '';
      if (toolName.startsWith('mcp__opentv__')) {
        names.add(toolName);
      }
    }
  };

  try {
    if (typeof toolsService.names === 'function') collect(toolsService.names());
    if (typeof toolsService.list === 'function') collect(toolsService.list());
    if (typeof toolsService.getAll === 'function') collect(toolsService.getAll());
    if (typeof toolsService.schemas === 'function') collect(toolsService.schemas());
  } catch {
    // Ignore reflection errors across DSH runtime versions.
  }

  return Array.from(names).sort();
}

function buildCloneUrl(origin: string, templateId: string): string {
  const url = new URL(origin);
  url.searchParams.set('hostChrome', '1');
  url.searchParams.set('templateId', templateId);
  url.searchParams.set('clone', '1');
  return url.toString();
}

async function fetchTemplateRecommendations(
  origin: string,
  query?: string,
  limit = 3,
): Promise<TemplateRecommendation[]> {
  let rawTemplates: Omit<TemplateRecommendation, 'cloneUrl'>[] = [];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    timer.unref?.();
    try {
      const res = await fetch(`${origin}/api/templates`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const body = (await res.json()) as
          | { templates?: Record<string, unknown>[] }
          | Record<string, unknown>[];
        const items = Array.isArray(body)
          ? body
          : Array.isArray(body?.templates)
            ? body.templates
            : [];
        rawTemplates = items
          .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
          .map((item) => {
            const nodes = Array.isArray(item.nodes) ? item.nodes : [];
            const pipeline = nodes
              .slice(0, 6)
              .map((n) => {
                if (typeof n === 'object' && n !== null) {
                  const data = (n as Record<string, unknown>).data as Record<string, unknown> | undefined;
                  if (typeof data?.label === 'string' && data.label.trim()) return data.label.trim();
                  if (typeof (n as Record<string, unknown>).type === 'string') {
                    return String((n as Record<string, unknown>).type);
                  }
                }
                return '';
              })
              .filter(Boolean);
            const category = String(item.category || 'short-drama');
            const fallbackMatch = FALLBACK_TEMPLATES.find(
              (f) => f.id === String(item.id || '') || f.category === category,
            );
            return {
              id: String(item.id || 'tpl-custom'),
              name: String(item.name || `${BRAND.displayName} Workflow Template`),
              description: String(item.description || ''),
              category,
              aspectRatio: String(item.aspectRatio || '9:16'),
              estimatedCost:
                typeof item.estimatedCost === 'string' && item.estimatedCost.trim()
                  ? item.estimatedCost.trim()
                  : fallbackMatch?.estimatedCost ?? '$0.30 · Local H3 Free',
              promptStarter:
                typeof item.promptStarter === 'string' && item.promptStarter.trim()
                  ? item.promptStarter.trim()
                  : fallbackMatch?.promptStarter ??
                    `基于 ${BRAND.displayName} 模板「${String(item.name || `${BRAND.displayName} Workflow`)}」新建项目，自动拆解分镜并在画布生成关键帧与成片。`,
              tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
              nodeCount: nodes.length,
              pipeline,
            };
          });
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fall back to curated defaults below.
  }

  const pool = rawTemplates.length > 0 ? rawTemplates : FALLBACK_TEMPLATES;
  const q = query?.trim().toLowerCase() ?? '';
  const scored = pool.map((tpl) => {
    if (!q) return { tpl, score: 0 };
    const haystack = `${tpl.name} ${tpl.description} ${tpl.category} ${tpl.aspectRatio} ${tpl.tags.join(' ')}`.toLowerCase();
    let score = 0;
    for (const token of q.split(/[\s,，。/]+/).filter((t) => t.length >= 2)) {
      if (haystack.includes(token)) score += 2;
    }
    if ((q.includes('3d') || q.includes('stage') || q.includes('运镜') || q.includes('机位') || q.includes('blocking')) && tpl.category === '3d-stage') {
      score += 3;
    }
    if ((q.includes('游戏') || q.includes('广告') || q.includes('game') || q.includes('ad')) && tpl.category === 'commercial') {
      score += 3;
    }
    if ((q.includes('漫剧') || q.includes('16:9') || q.includes('comic')) && tpl.category === 'motion-comic') {
      score += 3;
    }
    if ((q.includes('短剧') || q.includes('9:16') || q.includes('drama')) && tpl.category === 'short-drama') {
      score += 3;
    }
    return { tpl, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map(({ tpl }) => ({
    ...tpl,
    cloneUrl: buildCloneUrl(origin, tpl.id),
  }));
}

async function fetchStudioProjects(
  origin: string,
  timeoutMs = 2500,
): Promise<{ ok: boolean; projects: ProjectSummaryItem[]; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${origin}/api/projects`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return { ok: false, projects: [], error: `Upstream HTTP ${res.status}` };
    }
    const body = (await res.json().catch(() => ({}))) as
      | { projects?: Record<string, unknown>[] }
      | Record<string, unknown>[];
    const items = Array.isArray(body)
      ? body
      : Array.isArray(body?.projects)
        ? body.projects
        : [];
    const projects: ProjectSummaryItem[] = items
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => {
        const id = String(item.id || '');
        const canvases = Array.isArray(item.canvases) ? item.canvases : [];
        const coverAssetPath =
          typeof item.coverAssetPath === 'string' && item.coverAssetPath.trim()
            ? item.coverAssetPath.trim()
            : undefined;
        return {
          id,
          name: String(item.name || id || 'Untitled Project'),
          description:
            typeof item.description === 'string' && item.description.trim()
              ? item.description.trim()
              : undefined,
          kind: String(item.kind || 'short-drama'),
          aspectRatio: String(item.aspectRatio || '9:16'),
          canvasCount: canvases.length,
          totalCostUsd: typeof item.totalCostUsd === 'number' && Number.isFinite(item.totalCostUsd) ? item.totalCostUsd : 0,
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          updatedAt: String(item.updatedAt || item.createdAt || ''),
          coverUrl:
            id && coverAssetPath
              ? `${origin}/api/projects/${encodeURIComponent(id)}/assets/file?path=${encodeURIComponent(coverAssetPath)}`
              : undefined,
        };
      })
      .filter((project) => Boolean(project.id));
    return { ok: true, projects };
  } catch (err) {
    return {
      ok: false,
      projects: [],
      error: err instanceof Error ? err.message : `Failed to reach ${BRAND.displayName} server`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function stopChildGracefully(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const forceKill = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill race
      }
    }
  }, 4000);
  forceKill.unref?.();
}

export async function apply(ctx: DshContextLike, config: OpenTvPluginConfig): Promise<void> {
  if (!config || typeof config.root !== 'string' || !config.root.trim()) {
    throw new Error(`opentv-dsh plugin requires a non-empty \`config.root\` pointing to the ${BRAND.displayName} repository.`);
  }

  const root = path.resolve(config.root);
  const serverEntry = path.join(root, 'server', 'index.ts');
  const mcpEntry = path.join(root, 'mcp', 'index.ts');

  if (!existsSync(serverEntry)) {
    throw new Error(`opentv-dsh: ${BRAND.displayName} server entry not found at ${serverEntry}`);
  }
  if (!existsSync(mcpEntry)) {
    throw new Error(`opentv-dsh: ${BRAND.displayName} MCP entry not found at ${mcpEntry}`);
  }

  const host = config.host?.trim() || '127.0.0.1';
  let port = Number.isInteger(config.port) && (config.port ?? 0) > 0 ? Number(config.port) : DEFAULT_OPENTV_PORT;
  let origin = studioOrigin(config.studioOrigin ?? `http://${host}:${port}`);
  const { dir: projectsDir, source } = requireProjectsLocation(process.env, { projectsRoot: config.projectsDir?.trim() || undefined });
  const executable = config.executable?.trim() || process.execPath;
  const startupTimeoutMs = config.startupTimeoutMs ?? 30_000;
  const toolCallTimeoutMs = config.toolCallTimeoutMs ?? 180_000;

  const disposers: Array<() => void> = [];
  let managedChild: ChildProcess | null = null;
  let serverStderr = '';

  const log = ctx.logger?.('opentv-dsh');

  // 1. Ensure the local OpenTV HTTP server is listening on loopback.
  const initialHealth = await probeHealth(projectsDir, origin, 1500);
  if (!initialHealth.ok) {
    // Never attach the iframe or tools to a protected or unrelated workspace.
    if (initialHealth.occupied) {
      port = 0;
      origin = 'http://127.0.0.1:0';
    }
    log?.info?.(`Starting OpenTV server at ${origin} from ${serverEntry}`);
    managedChild = spawn(executable, ['--experimental-strip-types', serverEntry], {
      cwd: root,
      stdio: port ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env: {
        ...collectPassthroughEnv(process.env),
        HOST: host,
        OPENTV_HOST: 'dsh',
        OPENTV_PORT: String(port),
        PORT: String(port),
        OPENTV_PROJECTS_DIR: projectsDir, OPENTV_PROJECTS_DIR_SOURCE: source,
      },
    });

    managedChild.stderr?.setEncoding('utf8');
    managedChild.stderr?.on('data', (chunk: string) => {
      serverStderr = (serverStderr + chunk).slice(-4000);
    });

    const childRef = managedChild;
    disposers.push(() => stopChildGracefully(childRef));

    try {
      if (!port) {
        origin = await embeddedOrigin(childRef, startupTimeoutMs);
        port = Number(new URL(origin).port);
      }
      await waitForHealth(probeHealth.bind(null, projectsDir), origin, childRef, startupTimeoutMs, () => serverStderr);
    } catch (error) {
      stopChildGracefully(childRef);
      throw error;
    }
  }

  // 2. Attach OpenTV's stdio MCP server (exposing 22+ opentv_* tools as mcp__opentv__*).
  const mcpClient = await loadDshMcpClient();
  await mcpClient.apply(ctx, {
    serverName: 'opentv',
    transport: 'stdio',
    command: executable,
    args: ['--experimental-strip-types', mcpEntry],
    cwd: root,
    env: {
      ...collectPassthroughEnv(process.env),
      OPENTV_PROJECTS_DIR: projectsDir, OPENTV_PROJECTS_DIR_SOURCE: source,
      OPENTV_SERVER_URL: origin,
      OPENTV_HOST: 'dsh',
      OPENTV_PORT: String(port),
      PORT: String(port),
    },
    failOnStartupError: true,
    toolCallTimeoutMs,
  });

  // 2B. Host-scoped UI SSE bridge + DSH-native UI control tool (`opentv_dsh_open_panel`).
  // Keeps UI presentation control inside the DSH host plugin rather than polluting external CLI agents.
  const uiEventClients = new Set<ServerResponse>();
  const uiHeartbeat = setInterval(() => {
    for (const client of uiEventClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        uiEventClients.delete(client);
      }
    }
  }, 20_000);
  uiHeartbeat.unref?.();
  disposers.push(() => {
    clearInterval(uiHeartbeat);
    for (const client of uiEventClients) {
      try {
        client.end();
      } catch {
        // Ignore close error
      }
    }
    uiEventClients.clear();
  });

  const emitDshUiCommand = (cmd: {
    action: 'open' | 'close';
    view?: string;
    projectId?: string;
    canvasId?: string;
  }): number => {
    const payload = `event: ui\ndata: ${JSON.stringify(cmd)}\n\n`;
    let delivered = 0;
    for (const client of uiEventClients) {
      try {
        client.write(payload);
        delivered += 1;
      } catch {
        uiEventClients.delete(client);
      }
    }
    return delivered;
  };

  const buildTargetStudioUrl = (opts: {
    view?: string;
    projectId?: string;
    canvasId?: string;
  }): string => {
    if (opts.projectId) {
      const base = `${origin}/projects/${encodeURIComponent(opts.projectId)}/canvas`;
      return opts.canvasId ? `${base}?canvasId=${encodeURIComponent(opts.canvasId)}` : base;
    }
    const viewMap: Record<string, string> = {
      home: '/',
      projects: '/projects',
      assets: '/assets',
      plugins: '/plugins',
      featured: '/community/featured',
      usage: '/usage',
      settings: '/settings/providers',
      canvas: '/',
    };
    return `${origin}${viewMap[opts.view ?? 'canvas'] ?? '/'}`;
  };

  const uiEventsDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/ui-events',
    (req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, studioOrigin: origin })}\n\n`);
      uiEventClients.add(res);
      req.on('close', () => {
        uiEventClients.delete(res);
      });
    },
  );
  if (uiEventsDisposer) disposers.push(uiEventsDisposer);

  if (typeof ctx.tools?.register === 'function') {
    const defineTool = await loadDshToolsDefineTool();
    if (defineTool) {
      try {
        const unregisterUiTool = ctx.tools.register(
          defineTool({
            name: 'opentv_dsh_open_panel',
            description:
              `Open, focus, or close the built-in ${BRAND.displayName} Studio split-screen panel inside DeepSeek Harness. Call this after creating or generating an ${BRAND.displayName} project/video so the user can view the live canvas immediately in the right pane, or whenever the user asks to open a specific ${BRAND.displayName} project, assets/3D library, plugins, billing, or settings page. Controls only the embedded DSH panel and never opens an external OS browser.`,
            parameters: {
              action: {
                type: 'string',
                enum: ['open', 'close'],
                description: `Whether to open/focus or close the built-in ${BRAND.displayName} panel (default: "open").`,
              },
              view: {
                type: 'string',
                enum: ['canvas', 'projects', 'assets', 'plugins', 'featured', 'usage', 'settings', 'home'],
                description:
                  `Which ${BRAND.displayName} view to show (defaults to "canvas" when projectId is provided).`,
              },
              projectId: {
                type: 'string',
                description: `Optional ${BRAND.displayName} project ID (e.g. "proj-3782c741") to open directly on the canvas.`,
              },
              canvasId: {
                type: 'string',
                description: 'Optional canvas ID within the project.',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean', required: true },
                  action: { type: 'string', required: true },
                  view: { type: 'string' },
                  projectId: { type: 'string' },
                  canvasId: { type: 'string' },
                  studioUrl: { type: 'string', required: true },
                  notifiedClients: { type: 'integer', required: true },
                },
              },
              render: (_args: any, value: any) => [
                {
                  type: 'text',
                  text:
                    value.action === 'close'
                      ? `Closed built-in ${BRAND.displayName} Studio panel (notified ${value.notifiedClients} DSH window(s)).`
                      : `Opened built-in ${BRAND.displayName} Studio panel (${value.projectId ? `project ${value.projectId}` : value.view || 'canvas'}) -> ${value.studioUrl} (notified ${value.notifiedClients} DSH window(s)).`,
                },
              ],
            },
            async execute(args: {
              action?: 'open' | 'close';
              view?: string;
              projectId?: string;
              canvasId?: string;
            }) {
              const action = args.action === 'close' ? 'close' : 'open';
              const view = args.view || (args.projectId ? 'canvas' : 'canvas');
              const projectId = args.projectId?.trim() || undefined;
              const canvasId = args.canvasId?.trim() || undefined;
              const notifiedClients = emitDshUiCommand({ action, view, projectId, canvasId });
              return {
                ok: true,
                action,
                view,
                ...(projectId ? { projectId } : {}),
                ...(canvasId ? { canvasId } : {}),
                studioUrl: buildTargetStudioUrl({ view, projectId, canvasId }),
                notifiedClients,
              };
            },
            presentCall: (args: { action?: string; view?: string; projectId?: string }) => ({
              card: 'generic',
              title:
                args.action === 'close'
                  ? `收起 ${BRAND.displayName} 侧栏面板`
                  : args.projectId
                    ? `在右屏打开 ${BRAND.displayName} 项目 (${args.projectId})`
                    : `在右屏打开 ${BRAND.displayName} (${args.view || 'canvas'})`,
              kind: 'other',
              rawInput: args,
            }),
          }),
        );
        if (typeof unregisterUiTool === 'function') {
          disposers.push(unregisterUiTool);
        }
      } catch (err) {
        log?.warn?.('Failed to register DSH UI tool opentv_dsh_open_panel:', err);
      }

      // Interactive inline chat card registry (human-in-the-loop approval & selection cards)
      interface PendingCardInteraction {
        id: string;
        toolName: string;
        createdAt: number;
        resolve: (value: { cancelled?: boolean; payload?: Record<string, unknown> }) => void;
      }
      const pendingCards = new Map<string, PendingCardInteraction>();
      const INTERACTIVE_CARD_TIMEOUT_MS = 10 * 60 * 1000;

      const waitForCardInteraction = (
        toolName: string,
        exec?: { callId?: string; signal?: AbortSignal },
      ): Promise<{ cancelled?: boolean; payload?: Record<string, unknown> }> =>
        new Promise((resolve) => {
          const id = exec?.callId?.trim() || `${toolName}-${randomUUID()}`;
          let settled = false;
          const finish = (res: { cancelled?: boolean; payload?: Record<string, unknown> }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            exec?.signal?.removeEventListener('abort', onAbort);
            pendingCards.delete(id);
            resolve(res);
          };
          const onAbort = () => finish({ cancelled: true });
          const timer = setTimeout(() => finish({ cancelled: true }), INTERACTIVE_CARD_TIMEOUT_MS);
          if (exec?.signal?.aborted) {
            finish({ cancelled: true });
            return;
          }
          exec?.signal?.addEventListener('abort', onAbort, { once: true });
          pendingCards.set(id, {
            id,
            toolName,
            createdAt: Date.now(),
            resolve: finish,
          });
        });

      const resolveCardInteraction = (input: {
        callId?: string;
        toolName?: string;
        cancelled?: boolean;
        payload?: Record<string, unknown>;
      }): string | null => {
        const directId = input.callId?.trim();
        let entry = directId ? pendingCards.get(directId) : undefined;
        if (!entry && input.toolName) {
          const matches = Array.from(pendingCards.values())
            .filter((item) => item.toolName === input.toolName)
            .sort((a, b) => b.createdAt - a.createdAt);
          entry = matches[0];
        }
        if (!entry) return null;
        entry.resolve({ cancelled: Boolean(input.cancelled), payload: input.payload ?? {} });
        return entry.id;
      };

      disposers.push(() => {
        for (const entry of Array.from(pendingCards.values())) {
          entry.resolve({ cancelled: true });
        }
        pendingCards.clear();
      });

      const cardSubmitDisposer = registerExactRoute(
        ctx.webServer,
        '/opentv-dsh/card-submit',
        async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Method not allowed' });
            return;
          }
          const body = await readJsonBody(req);
          if (!body) {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
            return;
          }
          const resolvedId = resolveCardInteraction({
            callId: typeof body.callId === 'string' ? body.callId : undefined,
            toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
            cancelled: Boolean(body.cancelled),
            payload:
              body.payload && typeof body.payload === 'object'
                ? (body.payload as Record<string, unknown>)
                : {},
          });
          if (!resolvedId) {
            sendJson(res, 404, { ok: false, error: 'No matching pending card interaction found' });
            return;
          }
          sendJson(res, 200, { ok: true, resolvedId });
        },
      );
      if (cardSubmitDisposer) disposers.push(cardSubmitDisposer);

      const cardPendingDisposer = registerExactRoute(
        ctx.webServer,
        '/opentv-dsh/card-pending',
        (_req, res) => {
          sendJson(res, 200, {
            ok: true,
            pending: Array.from(pendingCards.values()).map((item) => ({
              id: item.id,
              toolName: item.toolName,
              createdAt: item.createdAt,
            })),
          });
        },
      );
      if (cardPendingDisposer) disposers.push(cardPendingDisposer);

      const registerInteractiveTool = (toolDef: Record<string, unknown>) => {
        try {
          const unreg = ctx.tools?.register?.(defineTool(toolDef));
          if (typeof unreg === 'function') disposers.push(unreg);
        } catch (err) {
          log?.warn?.(`Failed to register DSH UI tool ${String(toolDef.name)}:`, err);
        }
      };

      // Tool A: 10s Quick Brief Form Card (aspect ratio, visual style, compute route)
      registerInteractiveTool({
        name: 'opentv_dsh_quick_brief',
        description:
          'Show a sleek interactive 10-second setup card inside the DSH chat so the user can click to pick aspect ratio (9:16 or 16:9), visual mood, and compute route (local $0 MiniMax H3 vs cloud fast/pro) instead of answering multi-turn text questions. Pauses until the user clicks Confirm, then returns structured choices.',
        timeoutMs: INTERACTIVE_CARD_TIMEOUT_MS,
        parameters: {
          title: {
            type: 'string',
            description: 'Short title for the brief card (e.g. "开拍设定 · 赛博短剧").',
          },
          defaultAspectRatio: {
            type: 'string',
            enum: ['9:16', '16:9'],
            description: 'Recommended default aspect ratio (default: "9:16").',
          },
          defaultStyle: {
            type: 'string',
            enum: ['cyber', 'guofeng', 'noir', 'stage3d'],
            description: 'Recommended default visual mood preset.',
          },
          defaultRoute: {
            type: 'string',
            enum: ['local-h3', 'cloud-fast', 'cloud-pro'],
            description: 'Recommended compute route (default: "local-h3").',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              cancelled: { type: 'boolean', required: true },
              aspectRatio: { type: 'string', required: true },
              style: { type: 'string', required: true },
              styleLabel: { type: 'string', required: true },
              computeRoute: { type: 'string', required: true },
              openPanel: { type: 'boolean', required: true },
            },
          },
          render: (_args: any, value: any) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(
          args: {
            title?: string;
            defaultAspectRatio?: string;
            defaultStyle?: string;
            defaultRoute?: string;
          },
          exec?: { callId?: string; signal?: AbortSignal },
        ) {
          const reply = await waitForCardInteraction('opentv_dsh_quick_brief', exec);
          const p = reply.payload ?? {};
          const aspectRatio =
            p.aspectRatio === '16:9' || p.aspectRatio === '9:16'
              ? p.aspectRatio
              : args.defaultAspectRatio === '16:9'
                ? '16:9'
                : '9:16';
          const style = typeof p.style === 'string' && p.style ? p.style : args.defaultStyle || 'cyber';
          const styleLabel = typeof p.styleLabel === 'string' && p.styleLabel ? p.styleLabel : style;
          const computeRoute =
            typeof p.computeRoute === 'string' && p.computeRoute
              ? p.computeRoute
              : args.defaultRoute || 'local-h3';
          const openPanel = p.openPanel !== false && !reply.cancelled;
          if (openPanel) {
            emitDshUiCommand({ action: 'open', view: 'canvas' });
          }
          return {
            ok: !reply.cancelled,
            cancelled: Boolean(reply.cancelled),
            aspectRatio,
            style,
            styleLabel,
            computeRoute,
            openPanel,
          };
        },
        presentCall: (args: { title?: string }) => ({
          card: 'generic',
          title: args.title || '开拍设定 · 10 秒点选单',
          kind: 'other',
          rawInput: args,
        }),
      });

      // Tool B: Storyboard Contact Sheet Approval Card
      registerInteractiveTool({
        name: 'opentv_dsh_storyboard_review',
        description:
          'Render an interactive 35mm filmstrip Storyboard Contact Sheet inside DSH chat before running expensive video nodes. Users can toggle shots on/off, see live estimated duration and cost, open the right-hand canvas to fine-tune, or click Approve to proceed.',
        timeoutMs: INTERACTIVE_CARD_TIMEOUT_MS,
        parameters: {
          title: {
            type: 'string',
            description: 'Project or episode title shown in the storyboard header.',
          },
          projectId: {
            type: 'string',
            description: `${BRAND.displayName} project ID so the user can jump straight to the right split canvas.`,
          },
          canvasId: {
            type: 'string',
            description: 'Optional canvas ID within the project.',
          },
          aspectRatio: {
            type: 'string',
            description: 'Aspect ratio label (e.g. "9:16" or "16:9").',
          },
          shots: {
            type: 'array',
            required: true,
            description: 'Ordered storyboard shots to review.',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                dialogue: { type: 'string' },
                camera: { type: 'string' },
                durationSec: { type: 'number' },
                estimatedCostUsd: { type: 'number' },
                thumbnailUrl: { type: 'string' },
              },
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              approved: { type: 'boolean', required: true },
              cancelled: { type: 'boolean', required: true },
              selectedShotIds: { type: 'array', required: true, items: { type: 'string' } },
              totalDurationSec: { type: 'number', required: true },
              estimatedCostUsd: { type: 'number', required: true },
              note: { type: 'string' },
              openCanvas: { type: 'boolean', required: true },
            },
          },
          render: (_args: any, value: any) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(
          args: {
            title?: string;
            projectId?: string;
            canvasId?: string;
            aspectRatio?: string;
            shots: Array<{
              id: string;
              title: string;
              dialogue?: string;
              camera?: string;
              durationSec?: number;
              estimatedCostUsd?: number;
              thumbnailUrl?: string;
            }>;
          },
          exec?: { callId?: string; signal?: AbortSignal },
        ) {
          const reply = await waitForCardInteraction('opentv_dsh_storyboard_review', exec);
          const p = reply.payload ?? {};
          const rawIds = Array.isArray(p.selectedShotIds)
            ? p.selectedShotIds.filter((id): id is string => typeof id === 'string')
            : args.shots.map((s) => s.id);
          const selectedSet = new Set(rawIds);
          const chosen = args.shots.filter((s) => selectedSet.has(s.id));
          const totalDurationSec = Number(
            chosen.reduce((sum, s) => sum + (Number(s.durationSec) || 5), 0).toFixed(1),
          );
          const estimatedCostUsd = Number(
            chosen.reduce((sum, s) => sum + (Number(s.estimatedCostUsd) || 0), 0).toFixed(3),
          );
          const openCanvas = Boolean(p.openCanvas);
          if (openCanvas && args.projectId) {
            emitDshUiCommand({
              action: 'open',
              view: 'canvas',
              projectId: args.projectId,
              canvasId: args.canvasId,
            });
          }
          const approved = !reply.cancelled && p.approved !== false && chosen.length > 0;
          const note = typeof p.note === 'string' && p.note.trim() ? p.note.trim() : undefined;
          return {
            ok: !reply.cancelled,
            approved,
            cancelled: Boolean(reply.cancelled),
            selectedShotIds: chosen.map((s) => s.id),
            totalDurationSec,
            estimatedCostUsd,
            ...(note ? { note } : {}),
            openCanvas,
          };
        },
        presentCall: (args: { title?: string; shots?: unknown[] }) => ({
          card: 'generic',
          title: args.title
            ? `分镜胶片条审批 · ${args.title}`
            : `分镜胶片条审批 (${Array.isArray(args.shots) ? args.shots.length : 0} 镜)`,
          kind: 'other',
          rawInput: args,
        }),
      });

      // Tool C: 2x2 Take / Cast / 3D Camera Picker Card
      registerInteractiveTool({
        name: 'opentv_dsh_pick_take',
        description:
          'Display a 2x2 visual picker card inside DSH chat so the user can visually compare and lock a character look, multiple generation takes, or 3D Stage3D camera angles with one click.',
        timeoutMs: INTERACTIVE_CARD_TIMEOUT_MS,
        parameters: {
          title: {
            type: 'string',
            description: 'Short card header (e.g. "多机位 / Take 对比挑选").',
          },
          subtitle: {
            type: 'string',
            description: 'Optional subtitle or guidance.',
          },
          projectId: { type: 'string' },
          canvasId: { type: 'string' },
          nodeId: { type: 'string' },
          options: {
            type: 'array',
            required: true,
            description: 'Visual choices to compare (typically 2 to 4 items).',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                id: { type: 'string', required: true },
                label: { type: 'string', required: true },
                badge: { type: 'string' },
                subtitle: { type: 'string' },
                previewUrl: { type: 'string' },
              },
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              cancelled: { type: 'boolean', required: true },
              selectedId: { type: 'string', required: true },
              selectedLabel: { type: 'string', required: true },
              selectedIndex: { type: 'integer', required: true },
            },
          },
          render: (_args: any, value: any) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(
          args: {
            title?: string;
            options: Array<{ id: string; label: string; badge?: string; subtitle?: string; previewUrl?: string }>;
          },
          exec?: { callId?: string; signal?: AbortSignal },
        ) {
          const reply = await waitForCardInteraction('opentv_dsh_pick_take', exec);
          const p = reply.payload ?? {};
          const selectedId =
            typeof p.selectedId === 'string' && args.options.some((o) => o.id === p.selectedId)
              ? p.selectedId
              : args.options[0]?.id || '';
          const idx = Math.max(0, args.options.findIndex((o) => o.id === selectedId));
          const chosen = args.options[idx];
          return {
            ok: !reply.cancelled && Boolean(chosen),
            cancelled: Boolean(reply.cancelled),
            selectedId: chosen?.id || selectedId,
            selectedLabel: chosen?.label || selectedId,
            selectedIndex: idx,
          };
        },
        presentCall: (args: { title?: string }) => ({
          card: 'generic',
          title: args.title || '多 Take / 机位对比挑选',
          kind: 'other',
          rawInput: args,
        }),
      });
    }
  }

  // 2c. Inject concise DSH system prompt guidance so agents smoothly use inline cards & right split panel.
  if (typeof ctx.inject === 'function') {
    const promptDisposer = ctx.inject(['systemPrompt'], (spCtx: any) => {
      if (typeof spCtx?.systemPrompt?.section !== 'function') return;
      const unreg = spCtx.systemPrompt.section({
        name: 'ui:opentv-dsh-studio-cards',
        order: 195,
        text: [
          `${BRAND.displayName} Studio is embedded directly in DeepSeek Harness with interactive chat cards and a right-hand split canvas:`,
          '- For open-ended video/short-drama requests missing ratio/style/compute preferences, call `opentv_dsh_quick_brief` once instead of asking multi-turn text questions.',
          '- Before running expensive multi-shot video generations, call `opentv_dsh_storyboard_review` with the planned shots so the user can approve them visually.',
          '- When the user requests a 3D build with a canvas link, resolve the project, canvas and target node from /projects/{projectId}/canvas/{canvasId}#node={nodeId}. Use opentv_build_3d_sculta for the GLB and opentv_stage_update for the model and Three.js Y-up cameras.',
          '- When comparing multiple takes, character designs, or 3D camera angles (e.g. after `opentv_render_3d_views`), call `opentv_dsh_pick_take`.',
          `- After creating or generating an ${BRAND.displayName} project/video, call \`opentv_dsh_open_panel\` with \`projectId\` to open the built-in right split panel (never open an external browser).`,
        ].join('\n'),
      });
      if (typeof unreg === 'function') disposers.push(unreg);
    });
    if (typeof promptDisposer === 'function') disposers.push(promptDisposer);
  }

  // 3. Register HTTP status & client config endpoints on DSH webServer.
  const statusDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/status',
    async (_req, res) => {
      const health = await probeHealth(projectsDir, origin, 1500);
      const registeredTools = listRegisteredOpenTvTools(ctx.tools);
      sendJson(res, health.ok ? 200 : 503, {
        ok: health.ok,
        plugin: name,
        serverUrl: origin,
        studioOrigin: origin,
        projectsDir,
        managedServer: managedChild !== null && managedChild.exitCode === null,
        health: health.data ?? null,
        mcpServerName: 'opentv',
        toolCount: registeredTools.length,
        tools: registeredTools,
      });
    },
  );
  if (statusDisposer) disposers.push(statusDisposer);

  const configDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/config',
    (_req, res) => {
      sendJson(res, 200, {
        pluginId: name,
        studioOrigin: origin,
        statusUrl: '/opentv-dsh/status',
        projectsUrl: '/opentv-dsh/projects',
        templatesUrl: '/opentv-dsh/templates',
        uiEventsUrl: '/opentv-dsh/ui-events',
        cardSubmitUrl: '/opentv-dsh/card-submit',
        cardPendingUrl: '/opentv-dsh/card-pending',
        liveProgressUrl: '/opentv-dsh/live-progress',
      });
    },
  );
  if (configDisposer) disposers.push(configDisposer);

  const liveProgressDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/live-progress',
    async (_req, res) => {
      try {
        const [jobsRes, h3LogsRes] = await Promise.all([
          fetch(`${origin}/api/jobs?limit=6`, { signal: AbortSignal.timeout(2000) }).catch(() => null),
          fetch(`${origin}/api/local-h3/logs`, { signal: AbortSignal.timeout(2000) }).catch(() => null),
        ]);
        const jobs = jobsRes?.ok ? await jobsRes.json().catch(() => null) : null;
        const h3Launch = h3LogsRes?.ok ? await h3LogsRes.json().catch(() => null) : null;
        sendJson(res, 200, { ok: true, studioOrigin: origin, jobs, h3Launch });
      } catch {
        sendJson(res, 200, { ok: false, studioOrigin: origin, jobs: null, h3Launch: null });
      }
    },
  );
  if (liveProgressDisposer) disposers.push(liveProgressDisposer);

  const projectsDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/projects',
    async (_req, res) => {
      const result = await fetchStudioProjects(origin, 2500);
      sendJson(res, result.ok ? 200 : 503, {
        ok: result.ok,
        studioOrigin: origin,
        projects: result.projects,
        ...(result.error ? { error: result.error } : {}),
      });
    },
  );
  if (projectsDisposer) disposers.push(projectsDisposer);

  const templatesDisposer = registerExactRoute(
    ctx.webServer,
    '/opentv-dsh/templates',
    async (req, res) => {
      const reqUrl = new URL(req.url || '/opentv-dsh/templates', 'http://127.0.0.1');
      const query = reqUrl.searchParams.get('q') ?? undefined;
      const limitParam = Number(reqUrl.searchParams.get('limit') || '4');
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 12) : 4;
      const templates = await fetchTemplateRecommendations(origin, query, limit);
      sendJson(res, 200, { studioOrigin: origin, templates });
    },
  );
  if (templatesDisposer) disposers.push(templatesDisposer);

  // 4. Hook optional actionCards service for 1-click OpenTV template recommendations.
  if (typeof ctx.inject === 'function') {
    const acDisposer = ctx.inject(['actionCards'], (acCtx) => {
      const registry = acCtx.actionCards;
      if (!registry) return;

      const provider = {
        id: 'opentv-template-recommendation',
        kind: 'opentv-template-recommendation',
        match: (input: { text?: string; prompt?: string }) => {
          const text = input.text ?? input.prompt ?? '';
          return TEMPLATE_INTENT_RE.test(text);
        },
        resolve: async (input?: {
          text?: string;
          prompt?: string;
          limit?: number;
        }): Promise<ActionCardPayload> => {
          const templates = await fetchTemplateRecommendations(
            origin,
            input?.text ?? input?.prompt,
            input?.limit ?? 3,
          );
          return {
            kind: 'opentv-template-recommendation',
            title: `${BRAND.displayName} 工业化视频模板推荐`,
            subtitle: `一键复刻到 ${BRAND.displayName} 无限画布，立即生成关键帧、视频、配音与成片`,
            studioOrigin: origin,
            templates,
          };
        },
      };

      const unregister =
        typeof registry.register === 'function'
          ? registry.register(provider)
          : typeof registry.registerProvider === 'function'
            ? registry.registerProvider(provider.id, provider)
            : undefined;

      if (typeof unregister === 'function') {
        disposers.push(unregister);
      }
    });
    if (typeof acDisposer === 'function') {
      disposers.push(acDisposer);
    }
  }

  // 5. Cleanup routes and managed child process when Cordis disposes the plugin.
  ctx.on?.('dispose', () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose?.();
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
  });
}

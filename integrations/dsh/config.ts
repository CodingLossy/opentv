import { requireProjectsLocation, type ProjectsLocation } from '../../server/projects/location.ts';
import { BRAND } from '../../shared/brand.ts';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DSH_PORT, DEFAULT_OPENTV_PORT } from '../../shared/ports.ts';

export interface IntegrationConfig {
  root: string;
  home: string;
  host: '127.0.0.1' | 'localhost' | '[::1]';
  port: number;
  dshPort: number;
  projectsDir: string;
  projectsSource?: ProjectsLocation['source'];
  studioOrigin: string;
  plugin: string;
  patch: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function parsePort(raw: string | undefined, fallback: number, envName: string): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid ${envName} "${raw}": expected an integer TCP port between 1 and 65535.`);
  }
  return parsed;
}

function resolveLoopbackHost(raw: string | undefined): '127.0.0.1' | 'localhost' | '[::1]' {
  const host = (raw?.trim() || '127.0.0.1').toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') {
    return host;
  }
  if (host === '::1') {
    return '[::1]';
  }
  throw new Error(
    `Invalid loopback host "${raw}": ${BRAND.displayName} DSH integration only binds to 127.0.0.1, localhost, or [::1].`,
  );
}

/**
 * Strictly validate an OpenTV studio origin for loopback-only HTTP iframe / health access.
 * Rejects non-HTTP protocols, remote hosts, embedded credentials, paths, query strings, and hashes.
 */
export function studioOrigin(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error('studioOrigin must be a non-empty loopback HTTP origin.');
  }

  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`studioOrigin "${trimmed}" must not include query parameters or hash fragments.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`studioOrigin "${trimmed}" is not a valid URL.`);
  }

  if (parsed.protocol !== 'http:') {
    throw new Error(`studioOrigin "${trimmed}" must use the http: scheme.`);
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`studioOrigin "${trimmed}" must not contain embedded credentials.`);
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostLower)) {
    throw new Error(
      `studioOrigin "${trimmed}" must target a loopback host (127.0.0.1, localhost, or [::1]).`,
    );
  }

  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`studioOrigin "${trimmed}" must be a bare origin without a path, query, or hash.`);
  }

  // Reject explicit trailing slashes after authority (e.g. `http://127.0.0.1:41730/`).
  const authorityEnd = trimmed.indexOf('://') + 3;
  const slashAfterHost = trimmed.indexOf('/', authorityEnd);
  if (slashAfterHost !== -1) {
    throw new Error(`studioOrigin "${trimmed}" must not include a trailing path or slash.`);
  }

  return parsed.origin;
}

/**
 * Compute resolved paths, ports, and loopback origin for the OpenTV DSH integration.
 */
export function integrationConfig(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): IntegrationConfig {
  const resolvedRoot = path.resolve(root);
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const home = path.resolve(env.OPENTV_DSH_HOME?.trim() || path.join(homeDir, '.opentv-dsh'));
  const host = resolveLoopbackHost(env.OPENTV_HOST);
  const port = parsePort(env.OPENTV_PORT ?? env.PORT, DEFAULT_OPENTV_PORT, 'OPENTV_PORT');
  const dshPort = parsePort(env.OPENTV_DSH_PORT, DEFAULT_DSH_PORT, 'OPENTV_DSH_PORT');
  const { dir: projectsDir, source: projectsSource } = requireProjectsLocation(env, { homeDir });
  const rawOrigin = env.OPENTV_STUDIO_ORIGIN?.trim() || `http://${host}:${port}`;
  const origin = studioOrigin(rawOrigin);
  const plugin = path.join(resolvedRoot, 'integrations', 'dsh', 'dist', 'plugin');
  const patch = path.join(home, 'opentv.patch.yml');

  return {
    root: resolvedRoot,
    home,
    host,
    port,
    dshPort,
    projectsDir,
    projectsSource,
    studioOrigin: origin,
    plugin,
    patch,
  };
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

/**
 * Generate a DSH `cordis.patch.yml` overlay mounting `opentv-workspace` and optional
 * action-card modules without duplicating entries already present in `modules`.
 */
export function integrationPatch(
  config: IntegrationConfig,
  executable: string = process.execPath,
  modules?: Iterable<string>,
  pluginSpecifier?: string,
): string {
  const existing = new Set<string>();
  if (modules) {
    for (const item of modules) {
      const normalized = item.trim();
      if (normalized) {
        existing.add(normalized);
      }
    }
  }

  const origin = studioOrigin(config.studioOrigin);
  const hasActionCards =
    existing.has('action-cards') || existing.has('@deepseek-ai/dsh-action-cards');
  const hasClientActionCards =
    existing.has('client-ui-action-cards') ||
    existing.has('@deepseek-ai/dsh-client-ui-action-cards');

  const lines: string[] = [
    `# Generated by ${BRAND.displayName} DSH integration (integrations/dsh/config.ts)`,
    '- insert:',
  ];

  if (!hasActionCards) {
    lines.push(
      '    - id: action-cards',
      "      name: '@deepseek-ai/dsh-action-cards'",
    );
  }

  if (!hasClientActionCards) {
    lines.push(
      '    - id: client-ui-action-cards',
      "      name: '@deepseek-ai/dsh-client-ui-action-cards'",
    );
  }

  const targetPlugin = pluginSpecifier?.trim() || path.join(config.plugin, 'lib', 'index.js');
  lines.push(
    '    - id: opentv-workspace',
    `      name: ${yamlScalar(targetPlugin)}`,
    '      config:',
    `        root: ${yamlScalar(config.root)}`,
    `        executable: ${yamlScalar(executable)}`,
    `        host: ${yamlScalar(config.host)}`,
    `        port: ${config.port}`,
    // Older hand-written configs provide projectsDir directly. Generated patches defer to the plugin.
    ...(!config.projectsSource || config.projectsSource === 'explicit'
      ? [`        projectsDir: ${yamlScalar(config.projectsDir)}`] : []),
    `        studioOrigin: ${yamlScalar(origin)}`,
  );

  return `${lines.join('\n')}\n`;
}

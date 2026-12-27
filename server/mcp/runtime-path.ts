import os from 'node:os';
import path from 'node:path';
import { desktopEnvironment } from '../../shared/api-environment.ts';
import { resolveIsolatedDesktopHome } from '../config-path.ts';

export function resolveOpenTvHome(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  const custom = env.OPENTV_HOME?.trim();
  return custom ? path.resolve(custom) : path.resolve(homeDir ?? os.homedir(), '.opentv');
}

export function resolveRuntimeStatePath(env: NodeJS.ProcessEnv = process.env): string {
  // Both the packaged sidecar and stdio MCP have the same compile-time channel.
  const isolatedHome = resolveIsolatedDesktopHome(desktopEnvironment, undefined, env);
  if (isolatedHome) return path.join(isolatedHome, 'runtime.json');
  const override = env.OPENTV_RUNTIME_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveOpenTvHome(env), 'runtime.json');
}

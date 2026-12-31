import { checkHttpMcpEndpoint, type McpCheckResult } from './doctor.ts';
import type { InspectMcpHostsResult } from './client-settings.ts';
import { McpSetupError } from './hosts.ts';
import type { McpSession } from './session.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface SavedHttpEndpointRecord {
  transport?: 'stdio' | 'http';
  endpoint?: string;
  desktopEndpoint?: string;
  chosenEndpoint?: boolean;
}

export function normalizeMcpEndpoint(value?: string): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (
    parsed &&
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) &&
    parsed.pathname === '/mcp' &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  ) {
    return `${parsed.origin}${parsed.pathname}`;
  }
  return trimmed;
}

export function validateLoopbackMcpEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpSetupError('MCP_ENDPOINT_INVALID', `Invalid MCP endpoint URL: ${rawUrl}`, 400);
  }
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.pathname !== '/mcp' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new McpSetupError(
      'MCP_ENDPOINT_INVALID',
      'Only loopback http://127.0.0.1:<port>/mcp or http://localhost:<port>/mcp endpoints are allowed.',
      400,
    );
  }
  return `${parsed.origin}${parsed.pathname}`;
}

export function parseOptionalLoopbackMcpEndpoint(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new McpSetupError('MCP_ENDPOINT_INVALID', 'endpoint must be a string', 400);
  }
  return raw.trim() ? validateLoopbackMcpEndpoint(raw.trim()) : undefined;
}

export function resolveSetupEndpoint(options: {
  transport: 'stdio' | 'http';
  endpoint?: string;
  studioEndpoint?: string;
  sessionEndpoint?: string;
  defaultEndpoint: string;
  saved?: SavedHttpEndpointRecord;
}): { endpoint: string; chosen: boolean } {
  const requested = normalizeMcpEndpoint(options.endpoint);
  const sessionEndpoint = normalizeMcpEndpoint(options.sessionEndpoint);
  const automatic = sessionEndpoint ?? normalizeMcpEndpoint(options.studioEndpoint) ?? options.defaultEndpoint;
  if (options.transport !== 'http') {
    return { endpoint: requested ?? automatic, chosen: false };
  }
  if (requested) {
    return { endpoint: requested, chosen: requested !== sessionEndpoint };
  }
  const savedEndpoint = options.saved?.transport === 'http' && options.saved.chosenEndpoint
    ? normalizeMcpEndpoint(options.saved.endpoint)
    : undefined;
  if (savedEndpoint) {
    return { endpoint: savedEndpoint, chosen: true };
  }
  return { endpoint: automatic, chosen: false };
}

export async function verifyHttpMcpEndpoint(
  endpoint: string,
  session?: McpSession,
): Promise<McpCheckResult> {
  let target: string;
  try {
    target = validateLoopbackMcpEndpoint(endpoint);
  } catch (error) {
    const setupError = error instanceof McpSetupError ? error : null;
    return {
      ok: false,
      transport: 'http',
      target: endpoint,
      latencyMs: 0,
      code: setupError?.code ?? 'MCP_ENDPOINT_INVALID',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return checkHttpMcpEndpoint(target, { session });
}

interface StoredVerificationFailure {
  transport: 'stdio' | 'http';
  endpoint: string;
  configFile?: string;
  updatedAt?: string;
  reason: string;
}

export function createVerificationFailureTracker() {
  const failures = new Map<string, StoredVerificationFailure>();

  const matches = (
    failure: StoredVerificationFailure,
    current: { transport?: 'stdio' | 'http'; endpoint?: string; configFile?: string; updatedAt?: string },
  ) =>
    current.transport === failure.transport &&
    (!failure.configFile || current.configFile === failure.configFile) &&
    current.updatedAt === failure.updatedAt &&
    (failure.transport !== 'http' || !current.endpoint || current.endpoint === failure.endpoint);

  return {
    record(
      setup: { host: string; transport: 'stdio' | 'http'; endpoint: string; configFile?: string; updatedAt?: string; launcherOnly?: boolean },
      verification: McpCheckResult | null,
    ) {
      const existing = failures.get(setup.host);
      if (setup.launcherOnly) {
        // Launcher preparation preserves the installation but omits its config path.
        if (verification?.ok && existing && matches(existing, {
          ...setup, configFile: setup.configFile ?? existing.configFile,
        })) {
          failures.delete(setup.host);
        }
        return;
      }
      if (!verification) {
        if (existing && !matches(existing, setup)) failures.delete(setup.host);
        return;
      }
      if (verification.ok) {
        failures.delete(setup.host);
        return;
      }
      failures.set(setup.host, {
        transport: setup.transport,
        endpoint: setup.endpoint,
        configFile: setup.configFile,
        updatedAt: setup.updatedAt,
        reason: verification.error || `Verification failed for ${verification.target || setup.endpoint}.`,
      });
    },
    clear(host: string) {
      failures.delete(host);
    },
    clearAll() {
      failures.clear();
    },
    clearEndpoint(endpoint: string) {
      const normalized = normalizeMcpEndpoint(endpoint);
      if (!normalized) return;
      for (const [host, failure] of failures) {
        if (failure.transport === 'http' && failure.endpoint === normalized) failures.delete(host);
      }
    },
    apply(report: InspectMcpHostsResult): string[] {
      const active: string[] = [];
      for (const [host, failure] of failures) {
        const summary = report.hosts[host];
        const currentEndpoint = report.clientEndpoints?.[host];
        if (
          !summary ||
          summary.status === 'not_installed' ||
          summary.status === 'external_conflict' ||
          !matches(failure, {
            transport: summary.transport,
            endpoint: currentEndpoint,
            configFile: summary.configFile,
            updatedAt: summary.updatedAt,
          })
        ) {
          failures.delete(host);
          continue;
        }
        if (summary.status === 'connected' || summary.status === 'handoff_ready') {
          summary.status = 'outdated';
        }
        if (!summary.reason?.includes(failure.reason)) {
          summary.reason = summary.reason ? `${summary.reason} ${failure.reason}` : failure.reason;
        }
        active.push(host);
      }
      return active;
    },
  };
}

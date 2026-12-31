import { defaultAgentId, normalizeAgentId } from '@shared/agent-selection';

export interface RememberedAgentSelection {
  agentId: string;
  modelId?: string;
  reasoning?: string;
}

const LAST_AGENT_SELECTION_KEY = 'opentv.agent.lastSelection.v1';

function trimmed(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeRememberedSelection(raw: unknown): RememberedAgentSelection | null {
  const rec = raw as Record<string, unknown> | null;
  const trimmedAgent = trimmed(rec?.agentId);
  if (!rec || !trimmedAgent) return null;
  const agentId = trimmedAgent === 'native' ? 'opentv-native' : normalizeAgentId(trimmedAgent);
  if (defaultAgentId(agentId) !== agentId) return null;
  const modelId = trimmed(rec.modelId);
  const reasoning = trimmed(rec.reasoning);
  return {
    agentId,
    ...(modelId ? { modelId } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
}

export function readLastAgentSelection(): RememberedAgentSelection | null {
  try {
    const raw = globalThis.localStorage?.getItem(LAST_AGENT_SELECTION_KEY);
    if (!raw) return null;
    return normalizeRememberedSelection(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeLastAgentSelection(
  selection: RememberedAgentSelection,
): RememberedAgentSelection | null {
  const normalized = normalizeRememberedSelection(selection);
  if (!normalized) return null;
  try {
    globalThis.localStorage?.setItem(LAST_AGENT_SELECTION_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota or private-mode errors
  }
  return normalized;
}

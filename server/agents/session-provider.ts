import { agentModelRequest } from '../../shared/agent-model-id.ts';
import type { AgentSession } from '../../shared/types.ts';
import { resolveAgentIdAlias } from './discovery.ts';
import type { SendAgentMessageInput } from './runtime.ts';

export const NATIVE_AGENT_ID = 'opentv-native';

export class SessionProviderMismatchError extends Error {
  constructor() {
    super('Select the new model and open a blank conversation before sending.');
  }
}

// The composer persists explicit selections with PATCH. A turn must not
// silently hand the saved conversation to another endpoint. Legacy bare IDs
// carry no provider identity, so only an exact match is safe for those.
export function textProviderId(modelId: string) {
  return modelId.startsWith('opendesign:') ? 'opendesign-account' : agentModelRequest(modelId).providerId;
}

export function checkSessionProvider(session: Pick<AgentSession, 'agentId' | 'modelId'>, input: SendAgentMessageInput) {
  const agent = input.agentId ? resolveAgentIdAlias(input.agentId) : session.agentId;
  if (session.agentId !== NATIVE_AGENT_ID && agent !== NATIVE_AGENT_ID) return input;
  if (agent !== session.agentId) throw new SessionProviderMismatchError();
  const { modelId: saved } = session;
  const { modelId: requested } = input;
  if (!saved || saved === 'default' || saved === requested) return input;
  if (requested === undefined) return { ...input, modelId: saved };
  if (typeof requested === 'string') {
    if (saved.startsWith('opendesign:') && requested.startsWith('opendesign:')) return input;
    const provider = /^byok:([^:]+):.+$/.exec(saved)?.[1];
    if (provider && /^byok:([^:]+):.+$/.exec(requested)?.[1] === provider) return input;
  }
  throw new SessionProviderMismatchError();
}

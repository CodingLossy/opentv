import { useEffect, useMemo, useState } from 'react';
import { selectCliModels } from '@shared/agent-selection';
import { isModelAvailable } from '@shared/model-capabilities';
import type { LocalAgentInfo, ModelDescriptor } from '@shared/types';
import { getTranslations } from '../i18n';
import { agentSelection, modelKey, selectTextModels } from '../platform/models';
import { useAppStore } from './useAppStore';

// A live, empty catalog blocks sending. Otherwise only "default" may
// fall back to another model, since some CLIs use it as a placeholder.
export function selectChatCliModels(
  agent: LocalAgentInfo | undefined, selected: string | undefined, saved: string | undefined,
  useSaved: boolean, bound?: string,
) {
  const pinned = bound && bound !== 'default' ? bound : undefined;
  const fallback = pinned ?? (useSaved || bound ? saved : undefined);
  const cli = selectCliModels(agent, selected, saved, fallback);
  if (pinned && cli.textModels.length) cli.selectedModelId = pinned;
  return cli;
}

export function canonicalAgentId(raw?: string): string {
  if (!raw || raw === 'builtin' || raw === 'native') return 'opentv-native';
  return raw;
}

export function useAgentTextModels(agentId: "opentv-native", selected?: string, choice?: string, scope?: 'session'): ReturnType<typeof selectTextModels> & { defaultId: string; canUseModel: () => boolean };
export function useAgentTextModels(agentId: string, selected?: string, choice?: string, scope?: 'session'): { textModels: (Pick<ModelDescriptor, 'id' | 'displayName'> & Partial<ModelDescriptor>)[]; defaultId: string; selectedKey: string; selectedModelId: string; canUseModel: () => boolean };
export function useAgentTextModels(agentId: string, selected?: string, choice?: string, scope?: 'session') {
  const agent = useAppStore(s => (s.allLocalAgents.length ? s.allLocalAgents : s.localAgents).find(a => a.id === agentId));
  const defaultAgent = useAppStore(s => s.lastAgentSelection ?? s.userSettings.defaultAgent);
  const useSaved = useAppStore(s => s.restoringAgents || s.runtimeConfig.killSwitches?.localAgentsAutoDetect === false);
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const signedIn = useAppStore((s) => s.accountStatus?.signedIn);
  const preferred = useAppStore((s) => s.userSettings.defaultModels?.text);
  const native = agentId === 'opentv-native';
  const standalone = useAppStore((s) => s.standalone);
  const defaults = useAppStore((s) => s.modelDefaults);
  const ready = useAppStore(s => s.bootstrapped && s.modelsLoaded);
  const initial = useMemo(
    () => selectTextModels(models, providers, signedIn && native, preferred, selected, undefined, {
      native, agentSession: native && scope === 'session', hostDefaults: standalone ? undefined : defaults,
    }),
    [models, providers, signedIn, preferred, selected, native, standalone, defaults, scope],
  );

  // Keep the first live provider for this composer. Presets are only placeholders.
  // An explicit choice or a changed preference takes precedence over this snapshot.
  const [implicit, setImplicit] = useState<{
    key: string;
    id: string;
    providerKind: ModelDescriptor['providerKind'];
    preferred?: string;
  }>();
  const implicitAllowed = native && !selected && !choice;
  // Keyless AtlasCloud presets remain selectable for setup, but aren't a billing source.
  const candidate = initial.textModels.find(m => modelKey(m) === initial.selectedKey);
  const configured = candidate?.providerKind !== 'atlascloud' ||
    providers.some(p => p.id === candidate.providerId && p.enabled && p.hasApiKey);
  // An account transition invalidates the catalog until the new workspace loads.
  // Keep an existing BYOK selection across that gap, never a stale cloud model.
  const held = implicitAllowed && implicit && implicit.preferred === preferred && (
    (signedIn && implicit.providerKind !== 'opendesign-account') ||
    (ready && initial.textModels.some(m => modelKey(m) === implicit.key && isModelAvailable(m)))
  ) ? implicit : undefined;
  useEffect(() => {
    if (held) return;
    if (implicitAllowed && ready && configured && candidate && !initial.unavailable) {
      setImplicit({ key: modelKey(candidate), id: candidate.id, providerKind: candidate.providerKind, preferred });
    } else {
      setImplicit(undefined);
    }
  }, [implicitAllowed, ready, held, configured, candidate, initial.unavailable, preferred]);
  const selection = choice || held
    ? agentSelection(initial.textModels, choice ?? held?.key, held?.id ?? initial.selectedModelId)
    : initial;

  function canUseModel() {
    if (!native || !selection.unavailable) return true;
    const { pushToast, locale } = useAppStore.getState();
    pushToast(getTranslations(locale).app.modelSelectionUnavailable, 'error');
    return false;
  }
  if (!native) {
    const saved = defaultAgent?.agentId === agentId ? defaultAgent.modelId : undefined;
    const bound = scope === 'session' ? selected : undefined;
    const cli = selectChatCliModels(agent, choice ?? selected, saved, useSaved, bound);
    const defaultId = choice ? selectChatCliModels(agent, selected, saved, useSaved, bound).selectedModelId : cli.selectedModelId;
    return { ...cli, defaultId, selectedKey: cli.selectedModelId, unavailable: false, canUseModel };
  }
  return { ...selection, defaultId: initial.selectedKey, canUseModel };
}

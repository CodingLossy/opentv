import { agentDraftScope, homeDraftKey, useAppStore } from '../../store/useAppStore';

// The locally stored identity owns the draft until the account status arrives.
export function useHomeDraftScope() {
  const account = useAppStore(s => s.accountStatus);
  const drafts = useAppStore(s => s.preferences);
  const scope = useAppStore(s => s.startupDraftScope);
  const startup = useAppStore(s => s.startupHomePrompt);
  if (account || !scope) {
    return { drafts, scope: agentDraftScope(account), storageKey: homeDraftKey(account), startup: account ? undefined : startup };
  }
  return { drafts, scope, storageKey: scope === 'local' ? 'homeDraft' : 'homeDraft.' + scope };
}

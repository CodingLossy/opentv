import { agentDraftScope, homeDraftKey, useAppStore } from '../../store/useAppStore';

// The locally stored identity owns the draft until the account status arrives.
export function useHomeDraftScope() {
  const account = useAppStore(s => s.accountStatus);
  const drafts = useAppStore(s => s.preferences);
  const startup = useAppStore(s => s.startupDraftScope);
  if (account || !startup) return { drafts, scope: agentDraftScope(account), storageKey: homeDraftKey(account) };
  return { drafts, scope: startup, storageKey: startup === 'local' ? 'homeDraft' : 'homeDraft.' + startup };
}

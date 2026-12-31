import { useState } from 'react';
import { agentDraftScope, homeDraftKey, homeDraftSlot } from '../../store/draftScope';
import { useAppStore } from '../../store/useAppStore';

// The locally stored identity owns the draft until the account status arrives.
export function useHomeDraftScope() {
  const account = useAppStore(s => s.accountStatus);
  const drafts = useAppStore(s => s.preferences);
  const hint = useAppStore(s => s.startupDraftScope);
  const startup = useAppStore(s => s.startupHomePrompt);
  const [initial] = useState(startup);
  const local = !account && hint;
  const storageKey = local ? (local === 'local' ? 'homeDraft' : 'homeDraft.' + local) : homeDraftKey(account);
  const promptScope = homeDraftSlot(local || agentDraftScope(account), storageKey);
  const pending = !account && !hint;
  // Keep callbacks from in-flight submissions pointing at the same collections.
  const scope = pending || initial.resolved?.slot === promptScope ? 'startup' : promptScope;
  return { drafts, scope, promptScope, storageKey, startup: pending ? startup : undefined };
}

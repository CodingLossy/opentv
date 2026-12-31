import { useCallback, useMemo, useRef, useState } from 'react';
import type { AccountStatus } from '@shared/types';
import { agentDraftScope, homeDraftKey } from '../../store/draftScope';
import type { Preferences } from '../../store/preferences';

// Only shadow storage while a write is unavailable. A successful write lets
// subsequent mounts pick up edits made in other tabs again.
const pending = new WeakMap<Preferences, Map<string, string>>();

export interface StartupHomePrompt {
  peerChange?: boolean;
  value?: string;
  saved?: (key: string) => string | null;
  save?: (owner: AccountStatus | string) => void;
  resolved?: ReturnType<typeof homePrompt>;
}

export function useHomePrompt(preferences: Preferences, scope: string, key?: string, startup?: StartupHomePrompt) {
  const draft = useMemo(() => startup ? startupHomePrompt(preferences, startup) : homePrompt(preferences, scope, key),
    [preferences, scope, key, startup]);
  const [edited, setEdited] = useState<{ draft: typeof draft; value: string }>();
  const editVersion = useRef(0);
  const prompt = useMemo(() => edited?.draft === draft ? edited.value : draft.read(), [draft, edited]);
  const setPrompt = useCallback((next: React.SetStateAction<string>) => {
    const value = typeof next === 'function' ? next(prompt) : next;
    editVersion.current++;
    draft.write(value);
    setEdited({ draft, value });
  }, [draft, prompt]);

  function captureSubmission() {
    const version = editVersion.current;
    return () => {
      // A later edit can have the same text. A different tab can also change storage.
      if (editVersion.current !== version || draft.read() !== prompt) return false;
      // An untouched startup prompt is only a placeholder. An explicit clear has value ''.
      if (!startup || startup.value !== undefined) setPrompt('');
      return true;
    };
  }
  return { prompt, setPrompt, captureSubmission };
}

// A launch can outlive startup. Its callback must still see the original draft after handoff.
export function startupHomePrompt(preferences: Preferences, startup: StartupHomePrompt) {
  return {
    read: () => startup.resolved?.read() ?? startup.value ?? '',
    write(value: string) {
      if (startup.resolved) return startup.resolved.write(value);
      if (startup.value === undefined) {
        try { startup.saved = preferences.snapshotDrafts?.(); }
        catch { /* fail-open: Without a snapshot the draft counts as unchanged. */ }
      }
      startup.value = value;
      startup.save = owner => {
        // After an account change in another tab, only a signed-out result may take this text.
        if (startup.peerChange && (typeof owner === 'string' ? owner !== 'local' : owner.signedIn)) return;
        // A later account response must not reassign an edit already bound to a local workspace.
        startup.save = undefined;
        const [scope, key] = typeof owner === 'string'
          ? [owner, owner === 'local' ? 'homeDraft' : 'homeDraft.' + owner]
          : [agentDraftScope(owner), homeDraftKey(owner)];
        startup.resolved = homePrompt(preferences, scope, key);
        startup.resolved.write(withNewerDraft(preferences, startup, value, key));
      };
    },
  };
}

// Another tab may have saved a draft since this one was first edited. Keep both.
function withNewerDraft(preferences: Preferences, { saved }: StartupHomePrompt, value: string, key?: string) {
  if (!saved || !key) return value;
  try {
    const current = preferences.get(key) ?? '';
    if (current === (saved(key) ?? '')) return value;
    return [...new Set([current, value])].filter(Boolean).join('\n\n');
  } catch { // fail-open: An unreadable draft counts as unchanged.
    return value;
  }
}

export function homePrompt(preferences: Preferences, scope: string, key?: string) {
  return {
    read() {
      const value = pending.get(preferences)?.get(scope);
      if (value !== undefined || !key) return value ?? '';
      try { return preferences.get(key) ?? ''; }
      catch { // fail-open: Disabled storage must not block a new draft.
        return '';
      }
    },
    write(value: string) {
      if (key) {
        try {
          preferences.set(key, value);
          pending.get(preferences)?.delete(scope);
          return;
        } catch { /* fail-open: Keep the latest edit until storage accepts a write. */ }
      }
      const drafts = pending.get(preferences) ?? new Map<string, string>();
      drafts.set(scope, value);
      pending.set(preferences, drafts);
    },
  };
}

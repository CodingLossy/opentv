import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssetRef, MentionItem } from '../../../../shared/types.ts';

export const PENDING_DRAFT_SCOPE = 'pending';

export function resolveComposerScope(
  hasAccountStatus: boolean,
  fallbackScope: string,
  sessionOwner?: string,
  originScope?: string,
): string {
  return originScope ?? sessionOwner ?? (hasAccountStatus ? fallbackScope : PENDING_DRAFT_SCOPE);
}

// Move every draft entered before account status arrived into the first resolved
// scope at once, including inactive conversations, so later accounts never inherit them.
export function adoptAllPendingDrafts<T>(
  fields: Record<string, T>,
  resolvedScope: string,
): Record<string, T> {
  if (resolvedScope === PENDING_DRAFT_SCOPE) return fields;
  let next: Record<string, T> | undefined;
  for (const key of Object.keys(fields)) {
    if (!key.startsWith(PENDING_DRAFT_SCOPE)) continue;
    next ??= { ...fields };
    const suffix = key.slice(PENDING_DRAFT_SCOPE.length);
    next[resolvedScope + suffix] = fields[key];
    delete next[key];
  }
  return next ?? fields;
}

// Move a single pending draft into the resolved scope once.
export function adoptPendingDraft<T>(
  fields: Record<string, T>,
  scope: string,
  suffix: string,
): Record<string, T> {
  if (scope === PENDING_DRAFT_SCOPE) return fields;
  const pendingKey = PENDING_DRAFT_SCOPE + suffix;
  if (!Object.hasOwn(fields, pendingKey)) return fields;
  const next = { ...fields, [scope + suffix]: fields[pendingKey] };
  delete next[pendingKey];
  return next;
}

// Redirect captured pending-scope updaters to the first resolved scope once
// account status arrives so late clears/uploads operate on the live draft.
export function updateDraftField<T>(
  fields: Record<string, T>,
  scope: string,
  suffix: string,
  initial: T,
  next: React.SetStateAction<T>,
  startupResolvedScope: string | null,
): Record<string, T> {
  const adopted = startupResolvedScope !== null ? adoptAllPendingDrafts(fields, startupResolvedScope) : fields;
  const effectiveScope = scope === PENDING_DRAFT_SCOPE && startupResolvedScope !== null
    ? startupResolvedScope
    : scope;
  const target = effectiveScope + suffix;
  const base = Object.hasOwn(adopted, target) ? adopted[target] : initial;
  return {
    ...adopted,
    [target]: typeof next === 'function' ? (next as (prev: T) => T)(base) : next,
  };
}

// Keep the original destination even when an upload finishes after a tab switch.
export function useCanvasDraftField<T extends string | MentionItem[] | AssetRef[]>(
  scope: string,
  suffix: string,
  initial: T,
  accountScope: string | null,
) {
  const startupResolvedScopeRef = useRef<string | null>(null);
  if (startupResolvedScopeRef.current === null && accountScope !== null) {
    startupResolvedScopeRef.current = accountScope;
  }
  const startupResolvedScope = startupResolvedScopeRef.current;
  const key = scope + suffix;
  const pendingKey = PENDING_DRAFT_SCOPE + suffix;
  const [fields, setFields] = useState<Record<string, T>>({});
  const hasAnyPending = startupResolvedScope !== null &&
    Object.keys(fields).some((entry) => entry.startsWith(PENDING_DRAFT_SCOPE));
  useEffect(() => {
    if (!hasAnyPending || startupResolvedScope === null) return;
    setFields((prev) => adoptAllPendingDrafts(prev, startupResolvedScope));
  }, [hasAnyPending, startupResolvedScope]);
  const current = Object.hasOwn(fields, key)
    ? fields[key]
    : startupResolvedScope !== null && scope === startupResolvedScope && Object.hasOwn(fields, pendingKey)
      ? fields[pendingKey]
      : initial;
  const update = useCallback(
    (next: React.SetStateAction<T>) => {
      setFields((prev) => updateDraftField(prev, scope, suffix, initial, next, startupResolvedScopeRef.current));
    },
    [scope, suffix, initial],
  );
  return [current, update] as const;
}

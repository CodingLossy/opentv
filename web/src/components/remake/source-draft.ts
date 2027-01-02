import { createStore, type StoreApi } from 'zustand/vanilla';
import type { AccountStatus } from '../../../../shared/types.ts';
import { agentDraftScope, homeDraftKey } from '../../store/draftScope.ts';
import type { Preferences } from '../../store/preferences.ts';

export type SourceTab = 'link' | 'story' | 'upload';

interface SourceDraft {
  sourceTab: SourceTab;
  videoUrl: string;
  storyTitle: string;
  storyText: string;
}

type DraftStore = StoreApi<SourceDraft>;
type DraftField = keyof SourceDraft;

function parseDraft(raw: string | null): SourceDraft {
  let saved: Partial<SourceDraft> | null = null;
  try {
    saved = JSON.parse(raw ?? 'null');
  } catch { /* fail-open: Storage can contain an invalid draft. */ }
  const tab = saved?.sourceTab;
  return {
    sourceTab: tab === 'story' || tab === 'upload' ? tab : 'link',
    videoUrl: typeof saved?.videoUrl === 'string' ? saved.videoUrl : '',
    storyTitle: typeof saved?.storyTitle === 'string' ? saved.storyTitle : '',
    storyText: typeof saved?.storyText === 'string' ? saved.storyText : '',
  };
}

export const PENDING_SOURCE_SCOPE = 'pending';
const PENDING_SLOT = 'memory.' + PENDING_SOURCE_SCOPE;

// restoredTitle is the title that adoption showed in place of the untouched pending one.
interface Adoption { target: DraftStore; restoredTitle?: string }

// A store is tracked while its saved draft is unseen: before the account resolves,
// or while storage reads fail. Only edited fields may then replace saved ones.
interface Tracker {
  key?: string;
  edited: Set<DraftField>;
  rawSet: DraftStore['setState'];
  adoptions: Adoption[];
}

// Share the live draft across route mounts, including when storage is unavailable
// or a pending analysis completes after the user has returned to the composer.
const stores = new WeakMap<Preferences, Map<string, DraftStore>>();
const trackers = new WeakMap<DraftStore, Tracker>();
const adopted = new WeakMap<DraftStore, Adoption>();

function trackEdits(store: DraftStore, key?: string) {
  const rawSet = store.setState;
  const edited = new Set<DraftField>();
  trackers.set(store, { key, edited, rawSet, adoptions: [] });
  store.setState = (partial: Parameters<typeof rawSet>[0]) => {
    const patch = typeof partial === 'function' ? partial(store.getState()) : partial;
    for (const field of Object.keys(patch) as DraftField[]) edited.add(field);
    rawSet(patch);
  };
}

function editedPatch(store: DraftStore, { edited }: Tracker): Partial<SourceDraft> {
  return Object.fromEntries(Object.entries(store.getState()).filter(([field]) => edited.has(field as DraftField)));
}

function recoverSavedDraft(preferences: Preferences, store: DraftStore) {
  const tracker = trackers.get(store);
  if (!tracker?.key) return;
  let saved: SourceDraft;
  try {
    saved = parseDraft(preferences.get(tracker.key));
  } catch { return; /* fail-open: Keep tracking edits until storage can be read. */ }
  trackers.delete(store);
  if (!tracker.edited.has('storyTitle')) {
    for (const adoption of tracker.adoptions) {
      if (adoption.restoredTitle !== undefined) adoption.restoredTitle = saved.storyTitle;
    }
  }
  // The store's subscriber persists the merged draft.
  tracker.rawSet({ ...saved, ...editedPatch(store, tracker) });
}

export function storyExampleUndo(store: DraftStore) {
  return {
    capture: (): ReadonlySet<DraftField> => new Set(trackers.get(store)?.edited),
    restore: (before: ReadonlySet<DraftField>, { title, text }: { title: string; text: string }) => {
      const tracker = trackers.get(store);
      for (const field of ['storyTitle', 'storyText'] as const) {
        if (!before.has(field)) tracker?.edited.delete(field);
      }
      (tracker?.rawSet ?? store.setState)({ storyTitle: title, storyText: text });
    },
  };
}

export function sourceDraftStore(preferences: Preferences, scope: string, persist: boolean) {
  let scopes = stores.get(preferences);
  if (!scopes) {
    scopes = new Map();
    stores.set(preferences, scopes);
  }
  const slot = persist ? 'homeDraft.adapt.' + scope : 'memory.' + scope;
  let store = scopes.get(slot);
  if (store) {
    recoverSavedDraft(preferences, store);
  } else {
    // Both standalone and hosted preferences reserve homeDraft.* for scoped draft slots.
    const key = persist ? slot : undefined;
    let raw: string | null = null;
    let unread = scope === PENDING_SOURCE_SCOPE;
    try {
      if (key) raw = preferences.get(key);
    } catch { unread = true; /* fail-open: Storage can be disabled. */ }
    const created = store = createStore<SourceDraft>(() => parseDraft(raw));
    scopes.set(slot, created);
    if (unread) trackEdits(created, key);
    created.subscribe(value => {
      if (trackers.has(created)) return recoverSavedDraft(preferences, created);
      try { if (key) preferences.set(key, JSON.stringify(value)); }
      catch { /* fail-open: Keep the in-memory draft when storage is full. */ }
    });
  }
  const pending = scopes.get(PENDING_SLOT);
  const tracker = pending && trackers.get(pending);
  if (tracker && pending !== store) {
    scopes.delete(PENDING_SLOT);
    trackers.delete(pending);
    const adoption: Adoption = {
      target: store,
      restoredTitle: tracker.edited.has('storyTitle') ? undefined : store.getState().storyTitle,
    };
    adopted.set(pending, adoption);
    trackers.get(store)?.adoptions.push(adoption);
    if (tracker.edited.size) store.setState(editedPatch(pending, tracker));
  }
  return store;
}

// Bind a pending draft to the first resolved account, even if the composer has unmounted
// by then. Subscribing from here keeps this module out of the startup bundle.
export function accountSourceDraftStore(
  preferences: Preferences,
  account: AccountStatus | null,
  app: Pick<StoreApi<{ accountStatus: AccountStatus | null }>, 'subscribe'>,
) {
  if (account) return sourceDraftStore(preferences, agentDraftScope(account), Boolean(homeDraftKey(account)));
  const subscribed = stores.get(preferences)?.has(PENDING_SLOT);
  const pending = sourceDraftStore(preferences, PENDING_SOURCE_SCOPE, false);
  if (!subscribed) {
    const stop = app.subscribe(({ accountStatus }) => {
      if (!accountStatus) return;
      stop();
      if (trackers.has(pending)) accountSourceDraftStore(preferences, accountStatus, app);
    });
  }
  return pending;
}

// A late success must not discard edits made while the request was in flight.
export function clearSourceDraft(store: DraftStore, submitted: SourceDraft) {
  const adoption = adopted.get(store);
  const target = adoption?.target ?? store;
  const current = target.getState();
  let cleared: Partial<SourceDraft>;
  if (submitted.sourceTab === 'link' && current.videoUrl === submitted.videoUrl) {
    cleared = { videoUrl: '' };
  } else if (submitted.sourceTab === 'story' && current.storyText === submitted.storyText) {
    if (current.storyTitle === submitted.storyTitle) cleared = { storyTitle: '', storyText: '' };
    else if (!submitted.storyTitle && current.storyTitle === adoption?.restoredTitle) cleared = { storyText: '' };
    else return;
  } else return;
  // Untrack first: writing can recover the saved draft synchronously.
  const tracker = trackers.get(target);
  for (const field of Object.keys(cleared) as DraftField[]) tracker?.edited.delete(field);
  (tracker?.rawSet ?? target.setState)(cleared);
}

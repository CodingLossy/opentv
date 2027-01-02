import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createStore } from 'zustand/vanilla';
import {
  accountSourceDraftStore,
  clearSourceDraft,
  PENDING_SOURCE_SCOPE,
  sourceDraftStore,
  storyExampleUndo,
} from '../web/src/components/remake/source-draft.ts';
import { agentDraftScope } from '../web/src/store/draftScope.ts';
import type { AccountStatus } from '../shared/types.ts';
import type { Preferences } from '../web/src/store/preferences.ts';

function memoryPrefs(backing = new Map<string, string>()): Preferences {
  return {
    get: (key: string) => backing.get(key) ?? null,
    set: (key: string, value: string) => { backing.set(key, value); },
    remove: (key: string) => { backing.delete(key); },
  } as Preferences;
}

test('story draft entered before account loads is adopted and persisted on sign-in', () => {
  const backing = new Map<string, string>();
  const prefs = memoryPrefs(backing);
  const signedIn = '["user-1","ws-1"]';

  // User opens /remake while accountStatus is still null and enters a story draft.
  const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
  pending.setState({ sourceTab: 'story', storyTitle: 'Pilot', storyText: 'Opening scene.' });

  // Account resolves to signed-in workspace -> pending draft moves and persists.
  const resolved = sourceDraftStore(prefs, signedIn, true);
  assert.deepEqual(resolved.getState(), {
    sourceTab: 'story',
    videoUrl: '',
    storyTitle: 'Pilot',
    storyText: 'Opening scene.',
  });

  // Simulate app reopen with a fresh Preferences wrapper over the same storage.
  const reopened = sourceDraftStore(memoryPrefs(backing), signedIn, true);
  assert.deepEqual(reopened.getState(), resolved.getState());

  // Another account must never see or inherit the adopted draft.
  const other = sourceDraftStore(prefs, '["user-2","ws-2"]', true);
  assert.equal(other.getState().storyTitle, '');
  assert.equal(other.getState().storyText, '');
});

test('no startup edit preserves existing saved draft and intentional clear persists', () => {
  const backing = new Map<string, string>();
  const signedIn = '["user-1","ws-1"]';
  backing.set('homeDraft.adapt.' + signedIn, JSON.stringify({
    sourceTab: 'story',
    videoUrl: 'https://example.com/saved.mp4',
    storyTitle: 'Saved Title',
    storyText: 'Saved Body',
  }));

  const prefs = memoryPrefs(backing);
  // Open during startup without making any edit.
  sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
  const resolved = sourceDraftStore(prefs, signedIn, true);
  assert.equal(resolved.getState().storyTitle, 'Saved Title');
  assert.equal(resolved.getState().storyText, 'Saved Body');
  assert.equal(resolved.getState().videoUrl, 'https://example.com/saved.mp4');

  // Intentional clear of story fields clears only those fields and preserves videoUrl.
  const prefs2 = memoryPrefs(backing);
  const pending2 = sourceDraftStore(prefs2, PENDING_SOURCE_SCOPE, false);
  pending2.setState({ sourceTab: 'story', storyTitle: '', storyText: '' });
  const cleared = sourceDraftStore(prefs2, signedIn, true);
  assert.equal(cleared.getState().storyTitle, '');
  assert.equal(cleared.getState().storyText, '');
  assert.equal(cleared.getState().videoUrl, 'https://example.com/saved.mp4');
  const reopened = sourceDraftStore(memoryPrefs(backing), signedIn, true);
  assert.equal(reopened.getState().storyTitle, '');
  assert.equal(reopened.getState().storyText, '');
  assert.equal(reopened.getState().videoUrl, 'https://example.com/saved.mp4');
});

test('tab-only and title-only startup edits preserve untouched saved fields', () => {
  const signedIn = '["user-1","ws-1"]';
  const saved = {
    sourceTab: 'link' as const,
    videoUrl: 'https://example.com/video.mp4',
    storyTitle: 'Saved Title',
    storyText: 'Saved Body',
  };

  // Tab-only switch to Story preserves title, body, and URL.
  const storyBacking = new Map<string, string>([['homeDraft.adapt.' + signedIn, JSON.stringify(saved)]]);
  const storyPrefs = memoryPrefs(storyBacking);
  const storyPending = sourceDraftStore(storyPrefs, PENDING_SOURCE_SCOPE, false);
  storyPending.setState({ sourceTab: 'story' });
  sourceDraftStore(storyPrefs, signedIn, true);
  assert.deepEqual(sourceDraftStore(memoryPrefs(storyBacking), signedIn, true).getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/video.mp4',
    storyTitle: 'Saved Title',
    storyText: 'Saved Body',
  });

  // Tab-only switch to Upload preserves title, body, and URL.
  const uploadBacking = new Map<string, string>([['homeDraft.adapt.' + signedIn, JSON.stringify(saved)]]);
  const uploadPrefs = memoryPrefs(uploadBacking);
  const uploadPending = sourceDraftStore(uploadPrefs, PENDING_SOURCE_SCOPE, false);
  uploadPending.setState({ sourceTab: 'upload' });
  sourceDraftStore(uploadPrefs, signedIn, true);
  assert.deepEqual(sourceDraftStore(memoryPrefs(uploadBacking), signedIn, true).getState(), {
    sourceTab: 'upload',
    videoUrl: 'https://example.com/video.mp4',
    storyTitle: 'Saved Title',
    storyText: 'Saved Body',
  });

  // Title-only edit preserves saved storyText and videoUrl.
  const titleBacking = new Map<string, string>([['homeDraft.adapt.' + signedIn, JSON.stringify(saved)]]);
  const titlePrefs = memoryPrefs(titleBacking);
  const titlePending = sourceDraftStore(titlePrefs, PENDING_SOURCE_SCOPE, false);
  titlePending.setState({ sourceTab: 'story', storyTitle: 'New Title' });
  sourceDraftStore(titlePrefs, signedIn, true);
  assert.deepEqual(sourceDraftStore(memoryPrefs(titleBacking), signedIn, true).getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/video.mp4',
    storyTitle: 'New Title',
    storyText: 'Saved Body',
  });
});

test('pending draft binds to first resolved account even when composer is unmounted', () => {
  const accountA = { signedIn: true, userId: 'user-a', workspaceId: 'ws-a' } as AccountStatus;
  const scopeA = agentDraftScope(accountA);
  const accountB = { signedIn: true, userId: 'user-b', workspaceId: 'ws-b' } as AccountStatus;
  const scopeB = agentDraftScope(accountB);
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scopeA, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/a.mp4',
      storyTitle: 'A Saved',
      storyText: 'A Body',
    })],
    ['homeDraft.adapt.' + scopeB, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/b.mp4',
      storyTitle: 'B Saved',
      storyText: 'B Body',
    })],
  ]);
  const prefs = memoryPrefs(backing);

  // User types while account A loads, then leaves Drama Adaptation.
  const app = createStore<{ accountStatus: AccountStatus | null }>(() => ({ accountStatus: null }));
  const pending = accountSourceDraftStore(prefs, null, app);
  assert.equal(accountSourceDraftStore(prefs, null, app), pending);
  pending.setState({ storyText: 'A Startup Edit' });

  // Account A resolves while composer is unmounted.
  app.setState({ accountStatus: accountA });

  // User switches to account B and opens Drama Adaptation -> B keeps its own saved draft.
  app.setState({ accountStatus: accountB });
  const storeB = accountSourceDraftStore(prefs, accountB, app);
  assert.deepEqual(storeB.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/b.mp4',
    storyTitle: 'B Saved',
    storyText: 'B Body',
  });

  // Account A later reopens and recovers its startup edit merged with untouched saved fields.
  const reopenedA = sourceDraftStore(memoryPrefs(backing), scopeA, true);
  assert.deepEqual(reopenedA.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/a.mp4',
    storyTitle: 'A Saved',
    storyText: 'A Startup Edit',
  });

  // Static guard: the composer passes the app store whose account the draft waits for.
  assert.match(
    readFileSync(new URL('../web/src/components/remake/AdaptStudio.tsx', import.meta.url), 'utf8'),
    /accountSourceDraftStore\(storage, account, useAppStore\)/,
  );
});

test('clearSourceDraft targets adopted store and preserves edits made during analysis', () => {
  const signedIn = '["user-1","ws-1"]';

  // Unchanged story submitted from pending clears the adopted store on reopen.
  const backing1 = new Map<string, string>([
    ['homeDraft.adapt.' + signedIn, JSON.stringify({
      sourceTab: 'link',
      videoUrl: 'https://example.com/keep.mp4',
      storyTitle: '',
      storyText: '',
    })],
  ]);
  const prefs1 = memoryPrefs(backing1);
  const pending1 = sourceDraftStore(prefs1, PENDING_SOURCE_SCOPE, false);
  pending1.setState({ sourceTab: 'story', storyTitle: 'Submitted Title', storyText: 'Submitted Body' });
  const submitted1 = { ...pending1.getState() };
  // Account resolves while analysis is in flight.
  sourceDraftStore(prefs1, signedIn, true);
  // Analysis succeeds and clears via the captured pending store reference.
  clearSourceDraft(pending1, submitted1);
  assert.deepEqual(sourceDraftStore(memoryPrefs(backing1), signedIn, true).getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/keep.mp4',
    storyTitle: '',
    storyText: '',
  });

  // Edited after adoption -> clearSourceDraft keeps the newer edit on reopen.
  const backing2 = new Map<string, string>();
  const prefs2 = memoryPrefs(backing2);
  const pending2 = sourceDraftStore(prefs2, PENDING_SOURCE_SCOPE, false);
  pending2.setState({ sourceTab: 'story', storyTitle: 'Submitted', storyText: 'Original' });
  const submitted2 = { ...pending2.getState() };
  const resolved2 = sourceDraftStore(prefs2, signedIn, true);
  resolved2.setState({ storyText: 'Edited after adoption' });
  clearSourceDraft(pending2, submitted2);
  assert.deepEqual(sourceDraftStore(memoryPrefs(backing2), signedIn, true).getState(), {
    sourceTab: 'story',
    videoUrl: '',
    storyTitle: 'Submitted',
    storyText: 'Edited after adoption',
  });
});

test('confirmed local scope stays separate and clearSourceDraft keeps in-flight edits', () => {
  const prefs = memoryPrefs();
  const local = sourceDraftStore(prefs, 'local', true);
  local.setState({ sourceTab: 'story', storyTitle: 'Local Draft', storyText: 'Offline' });
  const signedIn = sourceDraftStore(prefs, '["user-1","ws-1"]', true);
  assert.equal(signedIn.getState().storyTitle, '');

  const submitted = { ...local.getState() };
  local.setState({ storyText: 'Edited while in flight' });
  clearSourceDraft(local, submitted);
  assert.equal(local.getState().storyText, 'Edited while in flight');
});

test('undoing a startup example preserves saved story while intentional clear still persists', () => {
  const longBody = 'A'.repeat(15_000);
  for (const scope of ['["user-1","ws-1"]', 'local']) {
    const backing = new Map<string, string>([
      ['homeDraft.adapt.' + scope, JSON.stringify({
        sourceTab: 'story',
        videoUrl: 'https://example.com/saved.mp4',
        storyTitle: 'Saved Title',
        storyText: longBody,
      })],
    ]);
    const prefs = memoryPrefs(backing);
    const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
    const undoMeta = storyExampleUndo(pending);
    const before = undoMeta.capture();
    pending.setState({ storyTitle: 'Example Title', storyText: 'Example Body' });
    // Undo restores the empty fields and previous pending edit tracking.
    undoMeta.restore(before, { title: '', text: '' });

    sourceDraftStore(prefs, scope, true);
    const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
    assert.deepEqual(reopened.getState(), {
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Saved Title',
      storyText: longBody,
    });

    // Intentional clear without undo still clears and persists.
    const prefs2 = memoryPrefs(backing);
    const pending2 = sourceDraftStore(prefs2, PENDING_SOURCE_SCOPE, false);
    pending2.setState({ storyTitle: '', storyText: '' });
    sourceDraftStore(prefs2, scope, true);
    const reopened2 = sourceDraftStore(memoryPrefs(backing), scope, true);
    assert.equal(reopened2.getState().storyTitle, '');
    assert.equal(reopened2.getState().storyText, '');
    assert.equal(reopened2.getState().videoUrl, 'https://example.com/saved.mp4');
  }
});

test('temporary storage read failure defers persistence and merges pending edits on retry', () => {
  const longBody = 'B'.repeat(15_000);
  const scope = '["user-1","ws-1"]';
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scope, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Saved Title',
      storyText: longBody,
    })],
  ]);

  let failReads = true;
  const flakyPrefs: Preferences = {
    get: (key: string) => {
      if (failReads) throw new Error('temporary storage error');
      return backing.get(key) ?? null;
    },
    set: (key: string, value: string) => { backing.set(key, value); },
    remove: (key: string) => { backing.delete(key); },
  } as Preferences;

  const store = sourceDraftStore(flakyPrefs, scope, true);
  // While reads still fail, changing tab must not overwrite saved data.
  store.setState({ sourceTab: 'upload' });
  const untouched = sourceDraftStore(memoryPrefs(backing), scope, true);
  assert.deepEqual(untouched.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/saved.mp4',
    storyTitle: 'Saved Title',
    storyText: longBody,
  });

  // Once storage recovers, retrying applies the user's pending tab change and keeps untouched fields.
  failReads = false;
  const recovered = sourceDraftStore(flakyPrefs, scope, true);
  assert.deepEqual(recovered.getState(), {
    sourceTab: 'upload',
    videoUrl: 'https://example.com/saved.mp4',
    storyTitle: 'Saved Title',
    storyText: longBody,
  });
  const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
  assert.deepEqual(reopened.getState(), recovered.getState());
});

test('early analysis completion before account resolution leaves unseen saved draft intact', () => {
  const longBody = 'C'.repeat(15_000);
  for (const scope of ['["user-1","ws-1"]', 'local']) {
    for (const storyTitle of ['', 'Startup Title']) {
      const backing = new Map<string, string>([
        ['homeDraft.adapt.' + scope, JSON.stringify({
          sourceTab: 'story',
          videoUrl: 'https://example.com/saved.mp4',
          storyTitle: 'Saved Title',
          storyText: longBody,
        })],
      ]);
      const prefs = memoryPrefs(backing);
      const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
      pending.setState({ sourceTab: 'story', storyTitle, storyText: 'Draft submitted early' });
      const submitted = { ...pending.getState() };

      // Analysis finishes while still on the pending store (before account resolves).
      clearSourceDraft(pending, submitted);

      // Account resolves afterward -> saved title and body must remain intact.
      sourceDraftStore(prefs, scope, true);
      const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
      assert.deepEqual(reopened.getState(), {
        sourceTab: 'story',
        videoUrl: 'https://example.com/saved.mp4',
        storyTitle: 'Saved Title',
        storyText: longBody,
      });
    }
  }
});

test('untitled startup submission clears body while preserving restored title on mid-flight resolution', () => {
  const scope = '["user-1","ws-1"]';
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scope, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Restored Title',
      storyText: 'Old body',
    })],
  ]);
  const prefs = memoryPrefs(backing);
  const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
  pending.setState({ sourceTab: 'story', storyText: 'Untitled submitted body' });
  const submitted = { ...pending.getState() };

  // Account resolves mid-analysis, restoring storyTitle while keeping submitted storyText.
  const resolved = sourceDraftStore(prefs, scope, true);
  assert.equal(resolved.getState().storyTitle, 'Restored Title');
  assert.equal(resolved.getState().storyText, 'Untitled submitted body');

  clearSourceDraft(pending, submitted);
  const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
  assert.deepEqual(reopened.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/saved.mp4',
    storyTitle: 'Restored Title',
    storyText: '',
  });
});

test('untitled startup submission keeps user edits made to restored title or body in flight', () => {
  const scope = '["user-1","ws-1"]';
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scope, JSON.stringify({
      sourceTab: 'story',
      videoUrl: '',
      storyTitle: 'Restored Title',
      storyText: '',
    })],
  ]);
  const prefs = memoryPrefs(backing);
  const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
  pending.setState({ sourceTab: 'story', storyText: 'Submitted body' });
  const submitted = { ...pending.getState() };

  const resolved = sourceDraftStore(prefs, scope, true);
  resolved.setState({ storyTitle: 'Edited Title' });

  clearSourceDraft(pending, submitted);
  assert.equal(resolved.getState().storyTitle, 'Edited Title');
  assert.equal(resolved.getState().storyText, 'Submitted body');
});

test('analysis finishing during storage outage preserves unseen saved story after recovery', () => {
  const longBody = 'D'.repeat(15_000);
  for (const scope of ['["user-1","ws-1"]', 'local']) {
    const backing = new Map<string, string>([
      ['homeDraft.adapt.' + scope, JSON.stringify({
        sourceTab: 'story',
        videoUrl: 'https://example.com/saved.mp4',
        storyTitle: 'Saved Title',
        storyText: longBody,
      })],
    ]);
    let failReads = true;
    const flakyPrefs: Preferences = {
      get: (key: string) => {
        if (failReads) throw new Error('storage outage');
        return backing.get(key) ?? null;
      },
      set: (key: string, value: string) => { backing.set(key, value); },
      remove: (key: string) => { backing.delete(key); },
    } as Preferences;

    const pending = sourceDraftStore(flakyPrefs, PENDING_SOURCE_SCOPE, false);
    pending.setState({ sourceTab: 'story', storyText: 'Startup untitled body' });
    const submitted = { ...pending.getState() };

    // Account resolves while storage reads fail.
    sourceDraftStore(flakyPrefs, scope, true);
    // Analysis completes before storage access recovers.
    clearSourceDraft(pending, submitted);

    // Storage recovers and user reopens -> saved title and body survive.
    failReads = false;
    sourceDraftStore(flakyPrefs, scope, true);
    const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
    assert.deepEqual(reopened.getState(), {
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Saved Title',
      storyText: longBody,
    });
  }
});

test('undoing an example during storage outage preserves saved story in both scopes', () => {
  const longBody = 'E'.repeat(15_000);
  for (const scope of ['["user-1","ws-1"]', 'local']) {
    const backing = new Map<string, string>([
      ['homeDraft.adapt.' + scope, JSON.stringify({
        sourceTab: 'story',
        videoUrl: 'https://example.com/saved.mp4',
        storyTitle: 'Saved Title',
        storyText: longBody,
      })],
    ]);
    let failReads = true;
    const flakyPrefs: Preferences = {
      get: (key: string) => {
        if (failReads) throw new Error('storage outage');
        return backing.get(key) ?? null;
      },
      set: (key: string, value: string) => { backing.set(key, value); },
      remove: (key: string) => { backing.delete(key); },
    } as Preferences;

    const resolved = sourceDraftStore(flakyPrefs, scope, true);
    const undoMeta = storyExampleUndo(resolved);
    const beforeMeta = undoMeta.capture();
    const before = { title: resolved.getState().storyTitle, text: resolved.getState().storyText };
    resolved.setState({ storyTitle: 'Example Title', storyText: 'Example Body' });
    undoMeta.restore(beforeMeta, before);

    failReads = false;
    sourceDraftStore(flakyPrefs, scope, true);
    const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
    assert.deepEqual(reopened.getState(), {
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Saved Title',
      storyText: longBody,
    });
  }
});

test('intervening link URL edit survives story example undo', () => {
  const scope = '["user-1","ws-1"]';
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scope, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/old.mp4',
      storyTitle: 'Saved Title',
      storyText: 'Saved Body',
    })],
  ]);
  const prefs = memoryPrefs(backing);
  const pending = sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false);
  const undoMeta = storyExampleUndo(pending);
  const beforeMeta = undoMeta.capture();
  const before = { title: pending.getState().storyTitle, text: pending.getState().storyText };
  pending.setState({ storyTitle: 'Example Title', storyText: 'Example Body' });
  pending.setState({ sourceTab: 'link', videoUrl: 'https://example.com/new.mp4' });
  pending.setState({ sourceTab: 'story' });
  undoMeta.restore(beforeMeta, before);

  sourceDraftStore(prefs, scope, true);
  const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
  assert.deepEqual(reopened.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/new.mp4',
    storyTitle: 'Saved Title',
    storyText: 'Saved Body',
  });
});

test('untitled submission clears body after storage recovery while preserving restored title', () => {
  const scope = '["user-1","ws-1"]';
  const backing = new Map<string, string>([
    ['homeDraft.adapt.' + scope, JSON.stringify({
      sourceTab: 'story',
      videoUrl: 'https://example.com/saved.mp4',
      storyTitle: 'Restored Title',
      storyText: '',
    })],
  ]);
  let failOnce = true;
  const flakyPrefs: Preferences = {
    get: (key: string) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient outage');
      }
      return backing.get(key) ?? null;
    },
    set: (key: string, value: string) => { backing.set(key, value); },
    remove: (key: string) => { backing.delete(key); },
  } as Preferences;

  const pending = sourceDraftStore(flakyPrefs, PENDING_SOURCE_SCOPE, false);
  pending.setState({ sourceTab: 'story', storyText: 'Untitled body' });
  const submitted = { ...pending.getState() };

  // First read fails during resolution, subsequent read succeeds and recovers baseline.
  const resolved = sourceDraftStore(flakyPrefs, scope, true);
  resolved.setState({ sourceTab: 'story' });
  clearSourceDraft(pending, submitted);

  const reopened = sourceDraftStore(memoryPrefs(backing), scope, true);
  assert.deepEqual(reopened.getState(), {
    sourceTab: 'story',
    videoUrl: 'https://example.com/saved.mp4',
    storyTitle: 'Restored Title',
    storyText: '',
  });
});

for (const [kind, submission] of [
  ['untitled story', { sourceTab: 'story', storyText: 'Submitted body' }],
  ['titled story', { sourceTab: 'story', storyTitle: 'Submitted title', storyText: 'Submitted body' }],
  ['link', { sourceTab: 'link', videoUrl: 'https://example.com/submitted.mp4' }],
] as const) {
  test(`cleanup of a submitted ${kind} that triggers the first successful read keeps the saved draft`, () => {
    for (const scope of ['["user-1","ws-1"]', 'local']) {
      for (const storyText of ['F', 'F'.repeat(15_000)]) {
        for (const startup of [true, false]) {
          const saved = {
            sourceTab: 'story',
            videoUrl: 'https://example.com/saved.mp4',
            storyTitle: 'Saved Title',
            storyText,
          };
          const backing = new Map([['homeDraft.adapt.' + scope, JSON.stringify(saved)]]);
          const prefs = memoryPrefs(backing);
          const read = prefs.get;
          prefs.get = () => { throw new Error('storage outage'); };

          // Submit either before the account resolves or directly in the resolved scope.
          const source = startup
            ? sourceDraftStore(prefs, PENDING_SOURCE_SCOPE, false)
            : sourceDraftStore(prefs, scope, true);
          source.setState(submission);
          const submitted = { ...source.getState() };
          const resolved = sourceDraftStore(prefs, scope, true);

          prefs.get = read;
          clearSourceDraft(source, submitted);

          const expected = { ...saved, sourceTab: submission.sourceTab };
          assert.deepEqual(resolved.getState(), expected);
          assert.deepEqual(sourceDraftStore(memoryPrefs(backing), scope, true).getState(), expected);
        }
      }
    }
  });
}

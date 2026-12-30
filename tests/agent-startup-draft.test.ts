import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  adoptAllPendingDrafts,
  adoptPendingDraft,
  PENDING_DRAFT_SCOPE,
  resolveComposerScope,
  updateDraftField,
} from '../web/src/components/agent/useCanvasDraftField.ts';

test('resolveComposerScope uses pending only while account status is unloaded without owner', () => {
  assert.equal(resolveComposerScope(false, 'local'), PENDING_DRAFT_SCOPE);
  assert.equal(resolveComposerScope(true, 'local'), 'local');
  assert.equal(resolveComposerScope(true, '["user-1","ws-1"]'), '["user-1","ws-1"]');
  assert.equal(resolveComposerScope(false, 'local', '["user-1","ws-1"]'), '["user-1","ws-1"]');
  assert.equal(resolveComposerScope(false, 'local', '["user-1","ws-1"]', 'origin'), 'origin');
});

test('adoptPendingDraft migrates startup draft text, mentions, and attachments once into resolved workspace', () => {
  const suffix = ':proj:canvas:sess';
  const signedIn = '["user-1","ws-1"]';
  const otherAccount = '["user-2","ws-2"]';

  const textFields = adoptPendingDraft({ [PENDING_DRAFT_SCOPE + suffix]: 'unsent prompt' }, signedIn, suffix);
  assert.equal(textFields[signedIn + suffix], 'unsent prompt');
  assert.equal(Object.hasOwn(textFields, PENDING_DRAFT_SCOPE + suffix), false);

  // Reopening under another account must not see the migrated draft.
  const isolated = adoptPendingDraft(textFields, otherAccount, suffix);
  assert.equal(isolated[otherAccount + suffix], undefined);
  assert.equal(isolated[signedIn + suffix], 'unsent prompt');

  const mentions = [{ kind: 'node', value: '@node:1', label: 'Shot 1' }];
  const mentionFields = adoptPendingDraft({ [PENDING_DRAFT_SCOPE + suffix]: mentions }, signedIn, suffix);
  assert.deepEqual(mentionFields[signedIn + suffix], mentions);
  assert.equal(Object.hasOwn(mentionFields, PENDING_DRAFT_SCOPE + suffix), false);
});

test('adoptPendingDraft preserves existing draft when no startup edit occurred and respects intentional clear', () => {
  const suffix = ':proj:canvas:sess';
  const signedIn = '["user-1","ws-1"]';

  // No pending edit: existing signed-in draft stays intact.
  const existing = { [signedIn + suffix]: 'keep me' };
  assert.equal(adoptPendingDraft(existing, signedIn, suffix), existing);

  // Intentional clear during startup: empty string overrides on adopt.
  const cleared = adoptPendingDraft(
    { [signedIn + suffix]: 'old', [PENDING_DRAFT_SCOPE + suffix]: '' },
    signedIn,
    suffix,
  );
  assert.equal(cleared[signedIn + suffix], '');
  assert.equal(Object.hasOwn(cleared, PENDING_DRAFT_SCOPE + suffix), false);

  // Confirmed local draft is never migrated into signed-in scope.
  const localOnly = { ['local' + suffix]: 'local secret' };
  const afterSignIn = adoptPendingDraft(localOnly, signedIn, suffix);
  assert.equal(afterSignIn[signedIn + suffix], undefined);
  assert.equal(afterSignIn['local' + suffix], 'local secret');
});

test('adoptAllPendingDrafts binds inactive startup drafts to the first resolved account', () => {
  const conv1 = ':proj:c1:s1';
  const conv2 = ':proj:c2:s2';
  const accountA = '["user-a","ws-a"]';
  const accountB = '["user-b","ws-b"]';

  // User types in conv1 before account A resolves, then switches to conv2.
  const startup = {
    [PENDING_DRAFT_SCOPE + conv1]: 'A unsent draft',
    [PENDING_DRAFT_SCOPE + conv2]: 'A second draft',
  };
  const boundToA = adoptAllPendingDrafts(startup, accountA);
  assert.equal(boundToA[accountA + conv1], 'A unsent draft');
  assert.equal(boundToA[accountA + conv2], 'A second draft');
  assert.equal(Object.hasOwn(boundToA, PENDING_DRAFT_SCOPE + conv1), false);
  assert.equal(Object.hasOwn(boundToA, PENDING_DRAFT_SCOPE + conv2), false);

  // Switching to account B must expose none of A's drafts.
  const underB = adoptAllPendingDrafts(boundToA, accountB);
  assert.equal(underB[accountB + conv1], undefined);
  assert.equal(underB[accountB + conv2], undefined);
  // Returning to A restores conv1's draft.
  assert.equal(underB[accountA + conv1], 'A unsent draft');
});

test('captured pending-scope updaters redirect to resolved scope for delayed clears and late uploads', () => {
  const suffix = ':proj:c1:s1';
  const sent = 'first message';
  let fields: Record<string, string> = { [PENDING_DRAFT_SCOPE + suffix]: 'second message' };

  // Delayed clear captured during startup runs after resolving to 'local': must preserve second message.
  fields = updateDraftField(
    fields,
    PENDING_DRAFT_SCOPE,
    suffix,
    '',
    (prev) => (prev === sent ? '' : prev),
    'local',
  );
  assert.equal(fields['local' + suffix], 'second message');
  assert.equal(Object.hasOwn(fields, PENDING_DRAFT_SCOPE + suffix), false);

  // Late attachment upload captured under 'pending' merges into the live resolved attachments array.
  let attachments: Record<string, Array<{ relativePath: string }>> = {
    local_other: [],
    [PENDING_DRAFT_SCOPE + suffix]: [{ relativePath: 'first.png' }],
  };
  attachments = adoptAllPendingDrafts(attachments, 'local');
  attachments = updateDraftField(
    attachments,
    PENDING_DRAFT_SCOPE,
    suffix,
    [],
    (prev) => [...prev, { relativePath: 'second.png' }],
    'local',
  );
  assert.deepEqual(attachments['local' + suffix], [
    { relativePath: 'first.png' },
    { relativePath: 'second.png' },
  ]);
  assert.equal(Object.hasOwn(attachments, PENDING_DRAFT_SCOPE + suffix), false);
});

test('uploads after switching conversations deliver only to the conversation where upload started', () => {
  const convA = ':proj:cA:sA';
  const convB = ':proj:cB:sB';
  const convC = ':proj:cC:sC';
  const accountA = '["user-a","ws-a"]';

  // Open convA during startup, then account A resolves.
  let attachments: Record<string, Array<{ relativePath: string }>> = {};
  attachments = adoptAllPendingDrafts(attachments, accountA);

  // Switch to convB and capture convB's attachment setter when upload starts.
  const uploadScope = accountA;
  const uploadSuffix = convB;

  // Switch to convC before the upload completes.
  const _activeBeforeFinish = convC;
  attachments = updateDraftField(
    attachments,
    uploadScope,
    uploadSuffix,
    [],
    (prev) => [...prev, { relativePath: 'b-upload.png' }],
    accountA,
  );

  assert.equal(attachments[accountA + convA], undefined);
  assert.deepEqual(attachments[accountA + convB], [{ relativePath: 'b-upload.png' }]);
  assert.equal(attachments[accountA + _activeBeforeFinish], undefined);
});

test('uploads started after sign-out deliver only to the signed-out draft and leave previous account untouched', () => {
  const convA = ':proj:cA:sA';
  const convB = ':proj:cB:sB';
  const accountA = '["user-a","ws-a"]';

  // User had an attachment in accountA, signs out (scope becomes 'local'), and starts an upload in convA.
  let attachments: Record<string, Array<{ relativePath: string }>> = {
    [accountA + convA]: [{ relativePath: 'existing-a.png' }],
  };
  const uploadScope = 'local';
  const uploadSuffix = convA;

  // Switch to another conversation before the upload resolves.
  attachments = updateDraftField(
    attachments,
    uploadScope,
    uploadSuffix,
    [],
    (prev) => [...prev, { relativePath: 'local-upload.png' }],
    'local',
  );

  assert.deepEqual(attachments[accountA + convA], [{ relativePath: 'existing-a.png' }]);
  assert.deepEqual(attachments['local' + convA], [{ relativePath: 'local-upload.png' }]);
  assert.equal(attachments['local' + convB], undefined);
});

test('handleFilesUpload updates attachments through ctx.setAttachments rather than a stale closure', () => {
  const source = readFileSync(new URL('../web/src/components/agent/AgentPanel.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('const handleFilesUpload = useCallback');
  assert.notEqual(start, -1, 'handleFilesUpload should exist');
  const end = source.indexOf('const handleSendText = useCallback', start);
  assert.notEqual(end, -1, 'handleSendText should follow handleFilesUpload');
  const body = source.slice(start, end);
  assert.match(body, /ctx\.setAttachments\(/);
  assert.doesNotMatch(body, /(?<!ctx\.)setAttachments\(/);
});

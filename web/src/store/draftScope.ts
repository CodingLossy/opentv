import type { AccountStatus } from '../../../shared/types.ts';

// A re-authorization restores the same person's draft, but never resumes the send.
export function agentDraftScope(account: AccountStatus | null) {
  if (!account?.signedIn) return 'local';
  return JSON.stringify([account.userId || account.email || account.accountScope, account.workspaceId]);
}

// The hosted shell stores these logical draft slots in one session-only record.
export function homeDraftKey(account: AccountStatus | null) {
  if (!account) return;
  if (!account.signedIn) return 'homeDraft';
  return account.userId || account.email ? 'homeDraft.' + agentDraftScope(account) : undefined;
}

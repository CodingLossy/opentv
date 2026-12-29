// Only cancelJob creates this reason. Shutdown, timeouts and sibling failures also
// abort signals, but must not request cancellation of an accepted cloud task.
export class UserJobCancellation extends Error {}

// A job can stop while the submit response is still in flight or after polling,
// during download. Remember the dispatch for the lifetime of its own signal.
const submitted = new WeakSet<AbortSignal>();

export function markRemoteSubmission(signal?: AbortSignal) {
  if (signal) submitted.add(signal);
}

export function hasRemoteSubmission(signal?: AbortSignal) {
  return !!signal && submitted.has(signal);
}

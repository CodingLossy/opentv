import { VideoRecoveryAccessError } from './errors.ts';

// A retrieval may follow at most five validated same-origin hops. The same
// deadline and credentials policy apply throughout; never use this for writes.
export async function sameOriginGet(start: URL, init: Omit<RequestInit, 'body' | 'method' | 'redirect'>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const seen = new Set<string>();
  let url = start;
  for (let hops = 0; ; hops++) {
    init.signal?.throwIfAborted();
    if (!['http:', 'https:'].includes(url.protocol) || url.protocol !== start.protocol || url.origin !== start.origin ||
        url.username || url.password || url.href.includes('#') || seen.has(url.href)) throw new VideoRecoveryAccessError(403);
    seen.add(url.href);
    const response = await request(url.href, { ...init, method: 'GET', redirect: 'manual', credentials: 'omit' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    const next = location && URL.parse(location, url);
    if (hops >= 5 || !next) throw new VideoRecoveryAccessError(403);
    url = next;
  }
}

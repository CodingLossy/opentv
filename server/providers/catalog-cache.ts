import type { ModelCatalogWarning, ModelDescriptor } from '../../shared/types.ts';
import type { CatalogQuery } from './catalog-query.ts';

const MODEL_CATALOG_CACHE_TTL_MS = 30_000;

export type ModelCatalog = { models: ModelDescriptor[]; warnings: ModelCatalogWarning[] };

type CatalogSnapshot = { fetchedAt: number; result: ModelCatalog; retries: Array<() => number>; request: number };

export function catalogFresh(snapshot: CatalogSnapshot, now: number, background = false) {
  return now - snapshot.fetchedAt < MODEL_CATALOG_CACHE_TTL_MS &&
    (background || snapshot.retries.every(deadline => now < deadline()));
}

type CatalogEntry = {
  providerId?: string;
  snapshot?: CatalogSnapshot;
  active?: Promise<ModelCatalog>;
  hidden?: Promise<ModelCatalog>;
  pending: number;
};

export class CatalogCache {
  private readonly entries = new Map<string, CatalogEntry>();
  private readonly refreshing = new Map<string, Set<CatalogEntry>>();
  private request = 0;

  clear() {
    this.entries.clear();
    this.refreshing.clear();
  }

  get(key: string) {
    return this.entries.get(key)?.snapshot;
  }

  async load(opts: CatalogQuery, collect: (retries: Array<() => number>) => Promise<ModelCatalog>) {
    const { providerId } = opts;
    const refreshingProvider = opts.refresh && providerId;
    if (refreshingProvider) {
      // Detach both kinds of in-flight lookup along with every affected filtered snapshot.
      for (const [key, entry] of this.entries) {
        if (!entry.providerId || entry.providerId === providerId) this.entries.delete(key);
      }
    } else if (providerId ? this.refreshing.has(providerId) : this.refreshing.size) {
      // A lookup started mid-refresh may see old rows even if it finishes after the refresh.
      return collect([]);
    }

    const key = [opts.modality, providerId, opts.query?.trim().toLowerCase()].join('|');
    const flight = opts.retry === 'background' ? 'hidden' : 'active';
    const reuse = !opts.refresh && !opts.signal;
    const entry: CatalogEntry = this.entries.get(key) ?? { providerId, pending: 0 };
    if (reuse) {
      const cached = entry.snapshot;
      if (cached && catalogFresh(cached, Date.now(), opts.retry === 'background')) return cached.result;
      if (entry[flight]) return entry[flight];
    }

    this.entries.set(key, entry);
    if (refreshingProvider) {
      const active = this.refreshing.get(refreshingProvider) ?? new Set<CatalogEntry>();
      active.add(entry);
      this.refreshing.set(refreshingProvider, active);
    }
    const request = ++this.request;
    const retries: Array<() => number> = [];
    entry.pending++;
    let pending: Promise<ModelCatalog> | undefined;
    try {
      pending = collect(retries);
      if (reuse) entry[flight] = pending;
      const result = await pending;
      if (this.entries.get(key) !== entry || (entry.snapshot?.request ?? 0) > request) return result;
      if (!result.warnings.some(w => w.code === 'KEYCHAIN_UNAVAILABLE' || w.code === 'API_KEY_UNREADABLE')) {
        entry.snapshot = { request, fetchedAt: Date.now(), result, retries };
      }
      return result;
    } finally {
      if (refreshingProvider) {
        const active = this.refreshing.get(refreshingProvider);
        if (active?.delete(entry) && !active.size) this.refreshing.delete(refreshingProvider);
      }
      if (entry[flight] === pending) delete entry[flight];
      entry.pending--;
      if (!entry.pending && !entry.snapshot && this.entries.get(key) === entry) this.entries.delete(key);
    }
  }
}

export function consistencyCatalogAccess(service: Pick<import('./store.ts').ProviderService,
  'alternativeCatalog' | 'listModelsWithWarnings' | 'listProviders'>) {
  return {
    consistencyModels: () => {
      const cached = service.alternativeCatalog?.();
      return cached?.warnings?.some(w => w.code.endsWith('_catalog_failed')) ? undefined : cached?.models;
    },
    async consistencyCatalog(query: { modality: 'image' | 'video'; signal?: AbortSignal }) {
      const result = await service.listModelsWithWarnings(query);
      return result.warnings.some(w => w.code.endsWith('_catalog_failed') && (!w.modality || w.modality === query.modality))
        ? [] : result.models;
    },
    consistencyProviders: () => service.listProviders(),
  };
}

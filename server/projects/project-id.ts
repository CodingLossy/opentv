export function sanitizeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!cleaned || cleaned.includes('..')) {
    throw new Error(`Invalid identifier: ${raw}`);
  }
  return cleaned;
}

// Check untrusted IDs before authorization. resolveProjectRoot normalizes aliases with sanitizeId.
export function isCanonicalProjectId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && sanitizeId(id) === id;
}

export class ProjectNotFoundError extends Error {
  readonly projectId: string;

  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.projectId = projectId;
  }
}

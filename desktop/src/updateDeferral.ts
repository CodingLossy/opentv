import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const file = 'deferred-update.txt';

export function readDeferral(profile: string) {
  try {
    const target = join(profile, file);
    const stat = lstatSync(target);
    if (stat.isFile() && stat.size <= 64) return readFileSync(target, 'utf8');
  } catch {
    // fail-open: only an exact match with a validated offer can suppress installation.
    return undefined;
  }
}

export function saveDeferral(profile: string, version: string) {
  const target = join(profile, file);
  writeFileSync(target + '.tmp', version, { mode: 0o600 });
  renameSync(target + '.tmp', target);
}

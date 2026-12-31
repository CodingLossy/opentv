import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export function buildResolverSources(temp: string, env: NodeJS.ProcessEnv) {
  const archive = join(temp, 'resolver-sources.tar');
  execFileSync('python3', ['scripts/release/resolver-sources.py', archive], {
    stdio: 'inherit', env: { PATH: env.PATH },
  });
  return archive;
}

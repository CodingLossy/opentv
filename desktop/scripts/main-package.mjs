import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// esbuild embeds default-imported JSON objects in full. Project the root
// package.json to its version so shared modules (such as server/tracking.ts)
// do not bundle dependency lists, scripts, or keywords into Electron startup.
export const mainPackageVersion = {
  name: 'main-package-version',
  setup(builder) {
    const source = fileURLToPath(new URL('../../package.json', import.meta.url));
    builder.onLoad({ filter: /[\\/]package\.json$/ }, async ({ path }) => {
      if (path !== source) return;
      const pkg = JSON.parse(await readFile(path, 'utf8'));
      if (typeof pkg?.version !== 'string' || !pkg.version.trim()) {
        throw new Error('Expected string version in root package.json');
      }
      return {
        contents: JSON.stringify({ version: pkg.version }),
        loader: 'json',
      };
    });
  },
};
